// rulings search: find what has already been ruled on a subject, across every topic.
// Stage 1 (always): a local full-text index (BM25) over verbatim words, the question, the option
// text and the register's statement of every ruling and proposal. It gathers candidates widely
// and never filters by topic. Stage 2 (optional): one small-model pass reads the candidates and
// picks and orders the relevant ones. Results are grouped by binding status, binding first.
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join, relative } from 'node:path';
import { tokens as baseTokens } from './relevance.mjs';
import { loadConfig } from './config.mjs';
import { aliasFiles, allRecordFiles, clearAliasCache, parseRulingFile } from './record.mjs';
import { partialQuoteLines, readPartialSupersessions } from './partials.mjs';
import {
  cacheKey,
  compactSearchResult,
  corpusFingerprint,
  getCachedResult,
  hydrateSearchResult,
  resolveExactId,
  setCachedResult,
} from './search-cache.mjs';

export function tokens(text) {
  return baseTokens(text);
}

// Binding groups, in the order search shows them.
export const GROUPS = [
  ['binding', 'In force (binding)'],
  ['conflict', 'In force but flagged in conflict with another ruling (binding until settled)'],
  ['held', 'Held by an open question (not binding until answered)'],
  ['proposal', 'Proposals and leans (never binding)'],
  ['earlier', 'Earlier product version (not binding)'],
  ['superseded', 'Superseded or withdrawn (not binding)'],
];
export function groupOf(x) {
  if (x.path.includes('/proposals/') || /^proposal/.test(x.status)) return 'proposal';
  if (x.status === 'earlier product version' || x.flags.includes('earlier-product-version')) return /^superseded/.test(x.status) ? 'superseded' : 'earlier';
  if (/^superseded|^withdrawn/.test(x.status)) return 'superseded';
  if (/^held/.test(x.status)) return 'held';
  if (x.flags.includes('in-conflict')) return 'conflict';
  if (x.status === 'in force' || x.status === 'conditional') return 'binding';
  return 'proposal';
}

const INDEX_VERSION = 8;
const INCREMENTAL_MAX_CHANGES = 500;
const W = { words: 2.0, question: 1.0, options: 0.6, statement: 1.4, excerpts: 2.0 };
function correctionFiles(r) {
  const dir = join(r.root, 'corrections');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => join(dir, e.name)).sort();
}
function groupPartialsByReplacement(partials) {
  const map = new Map();
  for (const partial of partials.filter((item) => item.active)) {
    const matches = map.get(partial.replacement) || [];
    matches.push(partial);
    map.set(partial.replacement, matches);
  }
  return map;
}
function indexDoc(r, p, partialsByReplacement, { captureDate } = {}) {
  const x = parseRulingFile(p, { root: r.root });
  const group = groupOf(x);
  if (captureDate && (!['binding', 'conflict'].includes(group) || x.date > captureDate)) return null;
  const linked = x.path === join(r.rulings, `${x.name}.md`) ? (partialsByReplacement.get(x.name) || []) : [];
  const fields = { words: x.words, question: x.question, options: x.options.join('\n'), statement: x.statement, excerpts: linked.flatMap((part) => part.excerpts).join('\n') };
  const tf = new Map(); let len = 0;
  for (const [f, text] of Object.entries(fields)) for (const t of tokens(text)) { tf.set(t, (tf.get(t) || 0) + W[f]); len += W[f]; }
  const doc = { name: x.name, path: relative(r.root, p), status: x.status, disposition: x.disposition, group, date: x.date, topic: x.topic, words: x.words, question: x.question, ...(captureDate ? { fullQuestion: x.fullQuestion } : {}), pickedOption: x.pickedOption, correctionSummary: x.correctionSummary, statement: x.statement, partials: linked, aliases: x.aliases, len };
  return { doc, tf };
}
function statMeta(absPaths, keyFn) {
  const meta = {};
  for (const p of absPaths) {
    const st = statSync(p);
    meta[keyFn(p)] = [st.mtimeMs, st.size];
  }
  return meta;
}
function sameStat(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];
}
function sameMetaMap(a, b) {
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || !sameStat(a[k], b[k])) return false;
  }
  return true;
}
function saveIndexAtomically(r, idx) {
  const p = join(r.cache, 'search-index.json');
  mkdirSync(r.cache, { recursive: true });
  // Write to a temporary file, then rename, so a concurrent reader never sees part of the file.
  const tmp = `${p}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  writeFileSync(tmp, JSON.stringify(idx), { flag: 'wx' });
  renameSync(tmp, p);
}
export function buildIndex(r, partials = readPartialSupersessions(r), { captureDate } = {}) {
  const files = allRecordFiles(r);
  const corrFiles = correctionFiles(r);
  const aFiles = aliasFiles(r);
  // Stat BEFORE parsing so an edit racing with buildIndex cannot stamp new (mtime, size) onto stale content.
  const fileMeta = captureDate ? undefined : statMeta(files, (p) => relative(r.root, p));
  const corrMeta = captureDate ? undefined : statMeta(corrFiles, (p) => basename(p, '.md'));
  const aliasMeta = captureDate ? undefined : statMeta(aFiles, (p) => relative(r.root, p));
  const partialsByReplacement = groupPartialsByReplacement(partials);
  const docs = []; const post = new Map(); let totalLen = 0;
  for (const p of files) {
    const entry = indexDoc(r, p, partialsByReplacement, { captureDate });
    if (!entry) continue;
    const d = docs.length;
    docs.push(entry.doc);
    totalLen += entry.doc.len;
    for (const [t, w] of entry.tf) { if (!post.has(t)) post.set(t, []); post.get(t).push([d, w]); }
  }
  const postObj = Object.create(null);
  for (const [t, pl] of post) postObj[t] = pl;
  return {
    version: INDEX_VERSION,
    built: new Date().toISOString(),
    n: docs.length,
    corrCount: corrFiles.length,
    partials,
    avg: totalLen / Math.max(1, docs.length),
    docs,
    post: postObj,
    ...(captureDate ? {} : { fileMeta, corrMeta, aliasMeta }),
  };
}

// Cached under .cache; incrementally refreshes only added, modified, or removed records.
export function loadIndex(r, { current = null } = {}) {
  const p = join(r.cache, 'search-index.json');
  const partials = readPartialSupersessions(r);
  const files = allRecordFiles(r);
  const corrFiles = correctionFiles(r);
  const aFiles = aliasFiles(r);
  let base = current && current.version === INDEX_VERSION && current.fileMeta && current.corrMeta && current.aliasMeta ? current : null;
  if (!base && existsSync(p)) {
    // Another process may be writing the file, or may have died while writing it. Rebuild then.
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed && parsed.version === INDEX_VERSION && parsed.fileMeta && parsed.corrMeta && parsed.aliasMeta && Array.isArray(parsed.docs) && parsed.post && typeof parsed.post === 'object') {
        base = parsed;
      }
    } catch {}
  }

  const aliasMeta = statMeta(aFiles, (f) => relative(r.root, f));
  if (base && !sameMetaMap(base.aliasMeta, aliasMeta)) {
    clearAliasCache(r.root);
    base = null;
  }

  if (base) {
    const fileMeta = statMeta(files, (f) => relative(r.root, f));
    const corrMeta = statMeta(corrFiles, (f) => basename(f, '.md'));
    const partialsChanged = JSON.stringify(base.partials) !== JSON.stringify(partials);
    const changedCorrNames = new Set();
    for (const [name, st] of Object.entries(corrMeta)) {
      if (!Object.hasOwn(base.corrMeta, name) || !sameStat(base.corrMeta[name], st)) changedCorrNames.add(name);
    }
    for (const name of Object.keys(base.corrMeta)) {
      if (!Object.hasOwn(corrMeta, name)) changedCorrNames.add(name);
    }
    const changedPartialsNames = new Set();
    if (partialsChanged) {
      const oldMap = groupPartialsByReplacement(Array.isArray(base.partials) ? base.partials : []);
      const newMap = groupPartialsByReplacement(partials);
      for (const name of new Set([...oldMap.keys(), ...newMap.keys()])) {
        if (JSON.stringify(oldMap.get(name) || []) !== JSON.stringify(newMap.get(name) || [])) {
          changedPartialsNames.add(name);
        }
      }
    }

    const removedRelPaths = [];
    for (const rel of Object.keys(base.fileMeta)) {
      if (!Object.hasOwn(fileMeta, rel)) removedRelPaths.push(rel);
    }
    const changedRelPaths = [];
    const relToAbs = new Map();
    for (const abs of files) {
      const rel = relative(r.root, abs);
      relToAbs.set(rel, abs);
      const stem = basename(abs, '.md');
      if (
        !Object.hasOwn(base.fileMeta, rel) ||
        !sameStat(base.fileMeta[rel], fileMeta[rel]) ||
        changedCorrNames.has(stem) ||
        (changedPartialsNames.has(stem) && abs === join(r.rulings, `${stem}.md`))
      ) {
        changedRelPaths.push(rel);
      }
    }

    if (removedRelPaths.length === 0 && changedRelPaths.length === 0 && !partialsChanged) {
      return base;
    }

    if (removedRelPaths.length + changedRelPaths.length <= INCREMENTAL_MAX_CHANGES) {
      const partialsByReplacement = groupPartialsByReplacement(partials);
      const pathToOldIdx = new Map();
      for (let i = 0; i < base.docs.length; i++) pathToOldIdx.set(base.docs[i].path, i);
      const removedSet = new Set(removedRelPaths);
      const modifiedOldIdx = new Set();
      for (const rel of removedRelPaths) {
        const oldIdx = pathToOldIdx.get(rel);
        if (oldIdx !== undefined) modifiedOldIdx.add(oldIdx);
      }
      const parsedByRel = new Map();
      const parsedChanged = [];
      for (const rel of changedRelPaths) {
        const oldIdx = pathToOldIdx.get(rel);
        if (oldIdx !== undefined) modifiedOldIdx.add(oldIdx);
        const entry = indexDoc(r, relToAbs.get(rel), partialsByReplacement);
        if (entry) {
          parsedByRel.set(rel, entry);
          parsedChanged.push(entry);
        }
      }

      const lastExistingPath = base.docs.length > 0 ? base.docs[base.docs.length - 1].path : '';
      const strictlyAppended =
        removedSet.size === 0 &&
        modifiedOldIdx.size === 0 &&
        changedRelPaths.every((rel) => rel > lastExistingPath);

      let docs;
      let post;
      let totalLen = 0;
      if (strictlyAppended) {
        // Pure append fast path: copy-on-write only touched posting arrays, preserving sorted path order.
        docs = [...base.docs];
        post = Object.assign(Object.create(null), base.post);
        const clonedTerms = new Set();
        for (const doc of docs) totalLen += doc.len;
        for (const entry of parsedChanged) {
          const d = docs.length;
          docs.push(entry.doc);
          totalLen += entry.doc.len;
          for (const [t, w] of entry.tf) {
            if (!Object.hasOwn(post, t)) {
              post[t] = [[d, w]];
              clonedTerms.add(t);
            } else {
              if (!clonedTerms.has(t)) {
                post[t] = post[t].slice();
                clonedTerms.add(t);
              }
              post[t].push([d, w]);
            }
          }
        }
      } else {
        // Edit/delete/out-of-order insert path: preserve exact sorted `files` order so duplicate-alias precedence matches buildIndex.
        docs = [];
        const indexMap = new Int32Array(base.docs.length).fill(-1);
        const insertedEntries = [];
        for (const abs of files) {
          const rel = relative(r.root, abs);
          if (parsedByRel.has(rel)) {
            const entry = parsedByRel.get(rel);
            const d = docs.length;
            docs.push(entry.doc);
            totalLen += entry.doc.len;
            insertedEntries.push([d, entry]);
          } else {
            const oldIdx = pathToOldIdx.get(rel);
            if (oldIdx !== undefined && !modifiedOldIdx.has(oldIdx)) {
              const d = docs.length;
              indexMap[oldIdx] = d;
              docs.push(base.docs[oldIdx]);
              totalLen += base.docs[oldIdx].len;
            }
          }
        }
        post = Object.create(null);
        for (const [term, pl] of Object.entries(base.post)) {
          const nextPl = [];
          for (let i = 0; i < pl.length; i++) {
            const pair = pl[i];
            const mapped = indexMap[pair[0]];
            if (mapped >= 0) nextPl.push([mapped, pair[1]]);
          }
          if (nextPl.length) post[term] = nextPl;
        }
        for (const [d, entry] of insertedEntries) {
          for (const [t, w] of entry.tf) {
            if (!Object.hasOwn(post, t)) post[t] = [];
            post[t].push([d, w]);
          }
        }
      }

      const updated = {
        version: INDEX_VERSION,
        built: new Date().toISOString(),
        n: docs.length,
        corrCount: corrFiles.length,
        partials,
        avg: totalLen / Math.max(1, docs.length),
        docs,
        post,
        fileMeta,
        corrMeta,
        aliasMeta,
      };
      saveIndexAtomically(r, updated);
      return updated;
    }
  }

  const idx = buildIndex(r, partials);
  saveIndexAtomically(r, idx);
  return idx;
}

// Fast O(1) repo freshness fingerprint shared by MCP server and local search worker.
export function resolveGitDirs(root) {
  try {
    const gitDir = execFileSync('git', ['-C', root, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const commonDir = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

function readGitHeadSig(gitDirs) {
  if (!gitDirs) return 'no-git';
  const { gitDir, commonDir } = gitDirs;
  try {
    const headRaw = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    let refSig = headRaw;
    if (headRaw.startsWith('ref: ')) {
      const refRel = headRaw.slice(5).trim();
      const looseRef = join(commonDir, refRel);
      if (existsSync(looseRef)) {
        refSig = `${refRel}:${readFileSync(looseRef, 'utf8').trim()}`;
      } else {
        const packed = join(commonDir, 'packed-refs');
        refSig = existsSync(packed) ? `${refRel}:packed:${statSync(packed).mtimeMs}` : `${refRel}:missing`;
      }
    }
    const idxPath = join(gitDir, 'index');
    const idxMtime = existsSync(idxPath) ? statSync(idxPath).mtimeMs : 0;
    return `${refSig}@${idxMtime}`;
  } catch {
    return 'git-err';
  }
}

function dirSig(dir, { statChildren = false } = {}) {
  if (!existsSync(dir)) return '-';
  try {
    const st = statSync(dir);
    if (!statChildren) return String(st.mtimeMs);
    const entries = readdirSync(dir);
    let maxMtime = st.mtimeMs;
    for (const name of entries) {
      try {
        const m = statSync(join(dir, name)).mtimeMs;
        if (m > maxMtime) maxMtime = m;
      } catch {}
    }
    return `${st.mtimeMs}:${entries.length}:${maxMtime}`;
  } catch {
    return '!';
  }
}

export function repoFingerprint(r, gitDirs) {
  const headSig = readGitHeadSig(gitDirs);
  const dirs = [
    dirSig(r.rulings),
    dirSig(r.proposals),
    dirSig(join(r.proposals, 'leans')),
    dirSig(join(r.proposals, 'unverified-quote')),
    dirSig(join(r.root, 'corrections')),
    dirSig(join(r.root, 'partial-supersessions'), { statChildren: true }),
  ];
  return `${headSig}::${dirs.join('|')}`;
}

export function bm25(idx, query, { k1 = 1.2, b = 0.75, limit = 60 } = {}) {
  const q = [...new Set(tokens(query))];
  const score = new Map();
  for (const t of q) {
    const pl = Object.hasOwn(idx.post, t) ? idx.post[t] : null;
    if (!Array.isArray(pl)) continue;
    const idf = Math.log(1 + (idx.n - pl.length + 0.5) / (pl.length + 0.5));
    for (const [d, f] of pl) {
      const len = idx.docs[d].len;
      score.set(d, (score.get(d) || 0) + idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * len / idx.avg)));
    }
  }
  return [...score.entries()]
    .sort((a, b2) => (b2[1] - a[1]) || idx.docs[a[0]].name.localeCompare(idx.docs[b2[0]].name))
    .slice(0, limit)
    .map(([d, s]) => ({ ...idx.docs[d], score: Math.round(s * 100) / 100 }));
}

// ---------- the small-model pass ----------
const one = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
export function pickPrompt(query, cands) {
  return `Someone is about to ask a decision-maker a question. Before asking, they must find every earlier ruling on record on the same subject, in any topic. Below is the subject, then candidate records found by keyword search. Pick every candidate that is about the subject (including ones that decide it differently, or that settle a neighbouring point the question depends on), and order them most relevant first. Leave out candidates about other subjects.

SUBJECT: ${query}

CANDIDATES:
${cands.map((c, i) => `[${i + 1}] ${c.name} (${c.date}): words "${one(c.words, 220)}"; question "${one(c.question, 220)}"${c.statement ? `; reading "${one(c.statement, 200)}"` : ''}${partialQuoteLines(c.partials).map((line) => `; ${line}`).join('')}`).join('\n')}

Reply with JSON only: {"pick":[candidate numbers, most relevant first]}`;
}

export async function search(r, query, { model = null, limit = 60, perGroup = 10 } = {}) {
  const t0 = Date.now();
  const idx = loadIndex(r);
  const t1 = Date.now();
  let cands = bm25(idx, query, { limit });
  const t2 = Date.now();
  let modelInfo = null;
  if (model) {
    const res = await model(pickPrompt(query, cands));
    const pick = (res?.parsed?.pick || []).map((n) => cands[n - 1]).filter(Boolean);
    modelInfo = { ok: !!res?.parsed, ms: res?.ms ?? null, cost: res?.cost ?? null, picked: pick.length, of: cands.length };
    if (res?.parsed) cands = pick.filter((c, i) => pick.indexOf(c) === i);
  }
  const groups = GROUPS.map(([g, label]) => ({ group: g, label, hits: cands.filter((c) => c.group === g).slice(0, perGroup) })).filter((g) => g.hits.length);
  return { query, groups, ordered: groups.flatMap((g) => g.hits.map((h) => h.name)), timing: { load_ms: t1 - t0, query_ms: t2 - t1, total_ms: Date.now() - t0 }, model: modelInfo, index: { docs: idx.n, terms: Object.keys(idx.post).length } };
}

const disposition = (hit) => hit.disposition ? ` | ${hit.disposition}` : '';

export function formatResult(res) {
  const out = [`Search: "${res.query}" (${res.index.docs} records, every topic${res.model ? `; model picked ${res.model.picked} of ${res.model.of}` : '; WORD MATCHING ONLY: rulings worded differently from the query are missed. Run without --no-model for a full search.'})`];
  if (!res.groups.length) out.push('No earlier ruling found. Say so in the question.');
  for (const g of res.groups) {
    out.push('', `== ${g.label} ==`);
    for (const h of g.hits) out.push(`- ${h.name} | ${h.date} | status: ${h.status}${disposition(h)}${h.topic ? ` | ${h.topic}` : ''}`, `  words: "${one(h.words, 240)}"`, `  question: ${one(h.question, 200) || '(none recorded)'}`, ...partialQuoteLines(h.partials).map((line) => `  ${line}`));
  }
  return out.join('\n');
}

const HYBRID_APPROACHES = new Set(['local-hybrid', 'jev-hybrid', 'anthropic-hybrid', 'openai-hybrid']);

// ---------- the full search: every binding ruling on a subject, by meaning ----------
export function defaultApproach(repoInput = null) {
  const env = process.env.RULINGS_SEARCH_APPROACH || process.env.LAW_SEARCH_APPROACH;
  if (env) return env;
  const root = repoInput && typeof repoInput === 'object' ? repoInput.root : repoInput;
  const config = loadConfig(root);
  return config.approach || 'local-hybrid';
}

export async function deepSearch(r, query, opts = {}) {
  const config = loadConfig(r?.root);
  const {
    approach = defaultApproach(r),
    explicitApproach = null,
    batch = 25,
    chunk = 300,
    confirmPass: rawConfirmPass = (process.env.RULINGS_SEARCH_CONFIRM ?? process.env.LAW_SEARCH_CONFIRM) !== '0',
    confirmBatch = Number(process.env.RULINGS_SEARCH_CONFIRM_BATCH || process.env.LAW_SEARCH_CONFIRM_BATCH || 16),
    maxCandidates: rawMaxCandidates = null,
    idx: preloadedIdx = null,
    embedStoreRef = null,
    noCache = undefined,
    perRequest = undefined,
    parallelPasses = undefined,
  } = opts;
  const isExplicit = explicitApproach ?? (opts.approach !== undefined || Boolean(process.env.RULINGS_SEARCH_APPROACH || process.env.LAW_SEARCH_APPROACH));
  let confirmPass = rawConfirmPass;
  let maxCandidates = rawMaxCandidates;
  const T = await import('./retrieve.mjs');
  const runs = approach.split('+');
  const triple = approach === 'jev-triple';
  const hybrid = HYBRID_APPROACHES.has(approach);
  const rankedMode = triple || hybrid;
  if (!rankedMode && runs.some((name) => !['fanout', 'expand', 'jev', 'jevflag', 'fullread'].includes(name))) {
    throw new Error(`Unknown search approach: ${approach}`);
  }
  const envMax = process.env.RULINGS_SEARCH_MAX_CANDIDATES ? Number(process.env.RULINGS_SEARCH_MAX_CANDIDATES) : null;
  if (triple) {
    confirmPass = false;
    maxCandidates = maxCandidates ?? envMax ?? 300;
    if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 300) {
      throw new Error('jev-triple requires a candidate limit from 1 to 300');
    }
  } else if (hybrid) {
    confirmPass = false;
    const envStage0 = process.env.RULINGS_STAGE0_K ? Number(process.env.RULINGS_STAGE0_K) : null;
    maxCandidates = maxCandidates ?? envStage0 ?? envMax ?? 400;
    if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 500) {
      throw new Error(`${approach} requires a candidate limit from 1 to 500`);
    }
  } else {
    maxCandidates = maxCandidates ?? envMax ?? 300;
  }
  const requests = T.jevLedger.requests;
  const tokens = T.jevLedger.input_tokens;
  const t0 = Date.now(); const c0 = T.ledger.cost; const n0 = T.ledger.calls;
  const idx = preloadedIdx || loadIndex(r);
  const byName = new Map(idx.docs.map((d) => [d.name, d]));

  // Exact-ID fast path: resolve exact ruling IDs or aliases locally in ~5ms for $0.
  const exactDoc = resolveExactId(idx.docs, query);
  if (exactDoc) {
    const hitDoc = (d) => ({ ...d, decides: null, grade: 'direct' });
    const groups = [];
    const heldGroups = [];
    const heldIds = [];
    const nonBinding = [];
    if (['binding', 'conflict'].includes(exactDoc.group)) {
      groups.push({ label: 'Exact ruling match', grade: 'direct', ids: [exactDoc.name], hits: [hitDoc(exactDoc)] });
    } else if (exactDoc.group === 'held') {
      heldIds.push(exactDoc.name);
      heldGroups.push({
        label: `${exactDoc.status.replace(/^held by open question (\d+)$/, 'Held under open question $1')}: not binding`,
        ids: [exactDoc.name],
        hits: [hitDoc(exactDoc)],
      });
    } else {
      const grpMeta = GROUPS.find(([g]) => g === exactDoc.group);
      nonBinding.push({ group: exactDoc.group, label: grpMeta ? grpMeta[1] : exactDoc.group, hits: [exactDoc] });
      // Follow supersession chain to surface an active binding replacement if one exists.
      let cur = exactDoc;
      const seen = new Set([cur.name]);
      while (cur && /^superseded by ([\w.-]+)$/.test(cur.status || '')) {
        const nextId = cur.status.match(/^superseded by ([\w.-]+)$/)[1];
        if (seen.has(nextId)) break;
        seen.add(nextId);
        cur = byName.get(nextId) || null;
      }
      if (cur && cur.name !== exactDoc.name && ['binding', 'conflict'].includes(cur.group)) {
        groups.push({ label: `Active replacement for ${exactDoc.name}`, grade: 'direct', ids: [cur.name], hits: [hitDoc(cur)] });
      }
    }
    const ordered = groups.flatMap((g) => g.ids);
    const out = {
      query,
      approach,
      exactId: true,
      cached: false,
      confirmed: false,
      candidates: ordered.length + heldIds.length,
      candidatesCapped: 0,
      maxCandidates,
      groups,
      held: heldGroups,
      nonBinding,
      ordered,
      heldIds,
      directCount: rankedMode ? 0 : ordered.length,
      calls: 0,
      cost: 0,
      ms: Date.now() - t0,
      index: { docs: idx.n },
      failures: [],
    };
    if (rankedMode) {
      const conflicts = ordered.filter((id) => byName.get(id)?.group === 'conflict');
      out.ranking = {
        strongest: ordered.length ? 1 : 0,
        strongestId: ordered[0] || null,
        conflicts,
        evidence: Object.fromEntries(ordered.map((id) => [id, 1])),
        needsReview: !!conflicts.length,
        lowConfidence: false,
        exactMatch: true,
      };
      out.wordMatches = [];
    }
    return out;
  }

  // Content-addressed disk query cache (auto-invalidates on any corpus/env change).
  const cacheExtra = [
    confirmPass ? '1' : '0',
    process.env.RULINGS_EMBED_MODEL || '',
    process.env.RULINGS_EMBED_DTYPE || '',
    process.env.RULINGS_EMBED_CALL || '',
    process.env.RULINGS_JEV_CALL || process.env.LAW_JEV_CALL || '',
    process.env.RULINGS_SEARCH_CALL || process.env.LAW_SEARCH_CALL || '',
    process.env.RULINGS_ANTHROPIC_CALL || '',
    process.env.RULINGS_OPENAI_CALL || '',
    process.env.RULINGS_ANTHROPIC_MODEL || config.anthropicModel || '',
    process.env.RULINGS_OPENAI_MODEL || config.openaiModel || '',
    process.env.RULINGS_OPENAI_BASE_URL || '',
    process.env.RULINGS_LOCAL_HELD_MIN || '',
    process.env.RULINGS_LOCAL_LOW_CONFIDENCE || '',
    process.env.RULINGS_EVIDENCE_TOP_N || '',
    process.env.RULINGS_JEV_T || process.env.LAW_JEV_T || '',
    process.env.RULINGS_SEARCH_MODEL || process.env.LAW_SEARCH_MODEL || '',
  ].join('|');
  const fingerprint = corpusFingerprint(idx);
  const qCacheKey = cacheKey({ fingerprint, query, approach, maxCandidates, extra: cacheExtra });
  const cachedRaw = noCache ? null : getCachedResult(r.cache, qCacheKey, { force: noCache === false });
  const cachedHit = cachedRaw ? hydrateSearchResult(cachedRaw, byName) : null;
  if (cachedHit) {
    return { ...cachedHit, cached: true, calls: 0, cost: 0, ms: Date.now() - t0 };
  }

  const ledgerPath = T.resolveLedgerPath(join(r.cache, 'spend.jsonl'));
  T.setDefaultLedger(ledgerPath);
  const failBudget = (e) => {
    const failures = [{ pass: 'budget', total: 1, failed: 1, errors: [String(e.message || e).slice(0, 200)] }];
    throw new T.SearchIncomplete(failures, { query, approach, confirmed: confirmPass, candidates: 0, groups: [], held: [], nonBinding: [], ordered: [], heldIds: [], directCount: 0, calls: T.ledger.calls - n0, cost: +(T.ledger.cost - c0).toFixed(4), ms: Date.now() - t0, index: { docs: idx.n }, failures });
  };
  const isLocalOnly = approach === 'local-hybrid';
  if (!isLocalOnly) {
    try { T.checkBudget(ledgerPath); } catch (e) { failBudget(e); }
  }
  const failures = [];
  const words = bm25(idx, query, { limit: rankedMode ? idx.n : 60 });

  let ids = [];
  let candidates = 0;
  let candidatesCapped = 0;
  let stage0Info = null;
  let stage0Result = null;
  let llmCalls = 0;
  let llmCost = 0;
  let jevUsage = { calls: 0, inputTokens: 0, cost: 0 };
  let hasJevUsage = false;
  const addJevUsage = (u) => {
    if (!u) return;
    hasJevUsage = true;
    jevUsage.calls += u.calls || 0;
    jevUsage.inputTokens += u.inputTokens || 0;
    jevUsage.cost += u.cost || 0;
  };

  if (hybrid) {
    const E = await import('./embed.mjs');
    const eligible = T.bindingDocs(idx);
    const eligibleSet = new Set(eligible.map((d) => d.name));
    const bm25Eligible = words.filter((d) => eligibleSet.has(d.name));
    try {
      const s0 = await E.stage0Retrieve(eligible, query, bm25Eligible, {
        cacheDir: r.cache,
        limit: maxCandidates,
        existingStore: embedStoreRef?.current || null,
      });
      if (embedStoreRef && s0.store) embedStoreRef.current = s0.store;
      stage0Result = s0;
      ids = s0.pool.map((x) => x.id);
      candidates = eligible.length;
      candidatesCapped = Math.max(0, eligible.length - ids.length);
      stage0Info = {
        model: s0.store.model,
        dtype: s0.store.dtype,
        poolSize: ids.length,
        embedded: s0.store.stats.embedded,
        reused: s0.store.stats.reused,
        ms: s0.timing.total_ms,
      };
    } catch (e) {
      const fallbackTarget = config.fallbackApproach || (approach === 'jev-hybrid' ? 'jev-triple' : null);
      if (!isExplicit && fallbackTarget && E.isMissingTransformersError(e)) {
        console.error(`${approach} unavailable (@huggingface/transformers not installed; run npm install). Falling back to ${fallbackTarget}.`);
        const fallbackRes = await deepSearch(r, query, {
          ...opts,
          approach: fallbackTarget,
          explicitApproach: true,
          maxCandidates: Math.min(300, maxCandidates || 300),
        });
        return { ...fallbackRes, fallbackFrom: approach };
      }
      failures.push({ pass: 'stage0', total: 1, failed: 1, errors: [String(e.message || e).slice(0, 200)] });
    }
  } else {
    // jev: Jev scores every binding ruling, and the small model judges all at or above RULINGS_JEV_LO.
    // jevflag: Jev at a low threshold (RULINGS_JEV_T, default 0.3) feeds the confirmation pass directly.
    const jevBand = [Number(process.env.RULINGS_JEV_LO || process.env.LAW_JEV_LO || 0.2), Number(process.env.RULINGS_JEV_HI || process.env.LAW_JEV_HI || 1.01)];
    const pass = async (a) => {
      try {
        return a === 'fanout' ? await T.fanout(idx, query, { batch }) : a === 'expand' ? await T.expand(idx, query) : a === 'jev' ? await T.jev(idx, query, { band: jevBand, batch })
          : a === 'jevflag' || triple ? await T.jevFlag(idx, query, { threshold: Number(process.env.RULINGS_JEV_T || process.env.LAW_JEV_T || 0.3) }) : await T.fullread(idx, query, { chunk });
      } catch (e) { return { ids: [], failure: { pass: a, total: 1, failed: 1, errors: [String(e.message || e).slice(0, 200)] } }; }
    };
    // the passes run at once, sharing the call pool (at most 8 calls in flight)
    const results = await Promise.all(runs.map(pass));
    const found = new Set();
    const scoreMap = new Map();
    for (const res of results) {
      res.ids.forEach((x) => found.add(x));
      for (const s of res.scores || []) scoreMap.set(s.id, Math.max(scoreMap.get(s.id) ?? -1, s.p));
      if (res.usage) addJevUsage(res.usage);
      if (res.failure?.failed) failures.push(res.failure);
    }
    ids = [...found];
    if (scoreMap.size) ids.sort((a, b) => (scoreMap.get(b) ?? -1) - (scoreMap.get(a) ?? -1));
    candidates = ids.length;
    if (maxCandidates > 0 && ids.length > maxCandidates) {
      candidatesCapped = ids.length - maxCandidates;
      ids = ids.slice(0, maxCandidates);
    }
  }

  let decides = new Map(); let grade = new Map();
  if (confirmPass && ids.length) {
    try { T.checkBudget(ledgerPath); } catch (e) { failBudget(e); }
    const c = await T.confirm(idx, query, ids, { batch: confirmBatch });
    if (c.failure.failed) failures.push(c.failure);
    decides = new Map(c.kept.map((x) => [x.id, x.decides])); grade = new Map(c.kept.map((x) => [x.id, x.grade]));
    ids = ids.filter((x) => decides.has(x));
  }
  // Only rulings in force bind (conflict-flagged ones too, both sides, until settled).
  // Entries held under an open question are found by the same passes but kept apart: not binding.
  let held = ids.filter((x) => byName.get(x)?.group === 'held');
  let binding = ids.filter((x) => ['binding', 'conflict'].includes(byName.get(x)?.group));
  let ranking;
  if (rankedMode && !failures.length) {
    const rankDocs = binding.map((id) => byName.get(id));
    const heldDocs = held.map((id) => byName.get(id)).filter(Boolean);
    let result;
    if (approach === 'local-hybrid') {
      const { rankLocalHybrid } = await import('./rerankers.mjs');
      result = rankLocalHybrid(stage0Result, rankDocs, heldDocs);
    } else if (approach === 'anthropic-hybrid') {
      const { rankAnthropicHybrid } = await import('./rerankers.mjs');
      result = await rankAnthropicHybrid(idx, query, rankDocs, ledgerPath, { heldDocs, model: process.env.RULINGS_ANTHROPIC_MODEL || config.anthropicModel });
      llmCalls += result.calls || 0;
      llmCost += result.cost || 0;
    } else if (approach === 'openai-hybrid') {
      const { rankOpenAiHybrid } = await import('./rerankers.mjs');
      result = await rankOpenAiHybrid(idx, query, rankDocs, ledgerPath, { heldDocs, model: process.env.RULINGS_OPENAI_MODEL || config.openaiModel });
      llmCalls += result.calls || 0;
      llmCost += result.cost || 0;
    } else if (hybrid) {
      result = await T.rankHybridCandidates(idx, query, rankDocs, ledgerPath, { heldDocs, perRequest, parallelPasses });
      addJevUsage(result.usage);
    } else {
      result = await T.rankCandidates(idx, query, rankDocs, ledgerPath);
      addJevUsage(result.usage);
    }
    if (result.failure) failures.push(result.failure);
    else {
      binding = result.ids;
      if (hybrid && Array.isArray(result.heldIds)) held = result.heldIds;
      const conflicts = binding.filter((id) => byName.get(id).group === 'conflict');
      const strongest = result.evidence.size ? Math.max(0, ...result.evidence.values()) : 0;
      const strongestId = binding.find((id) => result.evidence.get(id) === strongest) || null;
      const rawLocalLow = process.env.RULINGS_LOCAL_LOW_CONFIDENCE;
      const parsedLocalLow = rawLocalLow !== undefined && String(rawLocalLow).trim() !== '' ? Number(rawLocalLow) : NaN;
      const lowThreshold = approach === 'local-hybrid' ? (Number.isFinite(parsedLocalLow) ? parsedLocalLow : 0.50) : 0.6;
      const lowConfidence = strongest < lowThreshold;
      ranking = { strongest, strongestId, conflicts, evidence: Object.fromEntries(result.evidence), needsReview: lowConfidence || !!conflicts.length, lowConfidence, threshold: lowThreshold };
    }
  }
  // Direct rulings (they decide the subject) lead, conflicts and narrowings first among them;
  // then related ones. Without confirmation every ruling counts as direct.
  const isDirect = (x) => !rankedMode && (!confirmPass || grade.get(x) === 'direct');
  const direct = binding.filter(isDirect); const related = binding.filter((x) => !isDirect(x));
  const hit = (x) => ({ ...byName.get(x), decides: decides.get(x) || null, grade: grade.get(x) || null });
  const [dg, rg] = rankedMode ? [[], []] : await Promise.all([groupFound(T, idx, query, direct, byName), groupFound(T, idx, query, related, byName)]);
  const groups = [...orderGroups(dg, byName).map((g) => ({ ...g, grade: 'direct' })), ...orderGroups(rg, byName).map((g) => ({ ...g, grade: 'related' }))].map((g) => ({ ...g, hits: g.ids.map(hit) }));
  if (rankedMode && binding.length) groups.push({ label: ranking?.lowConfidence ? 'Nearest leads (low confidence)' : 'Ranked candidates for review', grade: 'candidate', ids: binding, hits: binding.map(hit) });
  const heldGroups = [...new Set(held.map((x) => byName.get(x).status))].map((st) => ({ label: `${st.replace(/^held by open question (\d+)$/, 'Held under open question $1')}: not binding`, ids: held.filter((x) => byName.get(x).status === st), hits: held.filter((x) => byName.get(x).status === st).map(hit) }));
  const nonBinding = GROUPS.filter(([g]) => !['binding', 'conflict', 'held'].includes(g)).map(([g, label]) => ({ group: g, label, hits: words.slice(0, 60).filter((h) => h.group === g).slice(0, 8) })).filter((g) => g.hits.length);
  if (!hybrid && candidatesCapped > 0 && groups.length === 0) {
    failures.push({
      pass: 'candidate cap',
      total: candidates,
      failed: candidatesCapped,
      errors: [`top ${maxCandidates} of ${candidates} candidates returned 0 binding hits; ${candidatesCapped} tail candidates were not checked`],
    });
  }
  const out = { query, approach, cached: false, confirmed: confirmPass, candidates, candidatesCapped, maxCandidates, groups, held: heldGroups, nonBinding, ordered: groups.flatMap((g) => g.ids), heldIds: held, directCount: direct.length, calls: T.ledger.calls - n0, cost: +(T.ledger.cost - c0).toFixed(4), ms: Date.now() - t0, index: { docs: idx.n }, failures };
  if (rankedMode) {
    out.ranking = ranking;
    const wmLimit = ranking?.lowConfidence ? 5 : 2;
    out.wordMatches = words.filter((d) => ['binding', 'conflict'].includes(d.group)).slice(0, wmLimit).map((d) => d.name);
    if (approach === 'local-hybrid') {
      out.calls = 0;
      out.cost = 0;
    } else if (approach === 'anthropic-hybrid' || approach === 'openai-hybrid') {
      out.calls = llmCalls;
      out.cost = +llmCost.toFixed(6);
    } else {
      out.calls = hasJevUsage ? jevUsage.calls : (T.jevLedger.requests - requests);
      out.cost = hasJevUsage ? jevUsage.cost : ((T.jevLedger.input_tokens - tokens) * 0.042e-6);
    }
    if (stage0Info) out.stage0 = stage0Info;
  }
  if (failures.length) throw new T.SearchIncomplete(failures, out);
  if (!noCache) setCachedResult(r.cache, qCacheKey, compactSearchResult(out), { fingerprint, force: noCache === false });
  return out;
}

// Up to 40 rulings, one model pass groups them by sub-subject and marks the groups whose rulings
// conflict with or narrow each other. Beyond that, or if that call fails, they are grouped by their
// register sub-heading, with rulings flagged in conflict or held by an open question first.
export async function groupFound(T, idx, query, ids, byName) {
  if (!ids.length) return [];
  if (ids.length <= 40) { const g = await T.group(idx, query, ids); if (!g.some((x) => /grouping call failed/.test(x.label))) return g; }
  const flagged = ids.filter((x) => ['conflict', 'held'].includes(byName.get(x)?.group));
  const m = new Map();
  for (const x of ids.filter((y) => !flagged.includes(y))) { const t = byName.get(x)?.topic || 'Uncategorized'; if (!m.has(t)) m.set(t, []); m.get(t).push(x); }
  return [...(flagged.length ? [{ label: 'Flagged in conflict, or held by an open question', conflict: true, ids: flagged }] : []), ...[...m.entries()].sort((a, b) => b[1].length - a[1].length).map(([label, gi]) => ({ label, conflict: false, ids: gi }))];
}
// Conflicting or narrowing groups first; newest first within every group.
export function orderGroups(groups, byName) {
  const date = (x) => byName.get(x)?.date || '';
  return groups.map((g) => ({ ...g, ids: [...g.ids].sort((a, b) => date(b).localeCompare(date(a))) })).sort((a, b) => (b.conflict === true) - (a.conflict === true));
}

export function formatDeep(res) {
  const status = (h) => (h.group === 'conflict' ? `${h.status}, in conflict with another ruling` : h.status);
  const isHybrid = HYBRID_APPROACHES.has(res.approach);
  const capped = res.candidatesCapped && !isHybrid ? `; top ${res.maxCandidates} of ${res.candidates} candidates checked` : '';
  const rerankLabel = res.approach === 'local-hybrid'
    ? 'zero-key local hybrid Stage 0 (ONNX + BM25)'
    : res.approach === 'anthropic-hybrid'
      ? `local hybrid Stage 0 (${res.stage0?.poolSize ?? res.maxCandidates} candidates) + Anthropic rerank`
      : res.approach === 'openai-hybrid'
        ? `local hybrid Stage 0 (${res.stage0?.poolSize ?? res.maxCandidates} candidates) + OpenAI rerank`
        : `local hybrid Stage 0 (${res.stage0?.poolSize ?? res.maxCandidates} candidates) + Jev rerank`;
  const modeDesc = res.exactId
    ? 'exact ID match, local'
    : res.cached
      ? `cached ${res.approach}`
      : isHybrid
        ? rerankLabel
        : 'every binding ruling read by the model';
  const out = [`Search: "${res.query}" (${modeDesc}, ${res.index.docs} records, all topics; ${res.calls} calls, ${(res.ms / 1000).toFixed(0)} s${capped})`];
  const displayLimit = res.ranking?.lowConfidence ? 5 : 10;
  const lowThresh = Number(res.ranking?.threshold ?? 0.60);
  if (res.ranking) {
    if (res.ranking.lowConfidence) {
      out.push(`LOW CONFIDENCE (strongest evidence ${res.ranking.strongest.toFixed(2)} < ${lowThresh.toFixed(2)} - likely no direct ruling on record, or rephrase once if worded narrowly).`);
    } else if (!res.exactId) {
      const rankerName = res.approach === 'local-hybrid' ? 'Local hybrid' : res.approach === 'anthropic-hybrid' ? 'Anthropic' : res.approach === 'openai-hybrid' ? 'OpenAI' : 'Jev';
      out.push(`${rankerName} ranking only. Read the records with show <id> before relying on them.`);
    }
    if (res.ranking.conflicts.length) out.push(`CONFLICT OR NARROWING: ${res.ranking.conflicts.join(', ')}. Review before relying on these results.`);
    if (res.ranking.strongestId && !res.ordered.slice(0, displayLimit).includes(res.ranking.strongestId)) {
      out.push(`Strongest evidence outside the first ${displayLimit === 5 ? 'five' : 'ten'}: show ${res.ranking.strongestId}`);
    }
    if (res.wordMatches?.length) out.push(`Independent word matches for review: ${res.wordMatches.join(', ')}`);
    if (!res.exactId && res.ordered.length) {
      out.push(`Showing the first ${Math.min(displayLimit, res.ordered.length)} of ${res.ordered.length} candidates. Use --json for all ranks.`);
    }
  }
  if (!res.groups.length && !res.ranking?.lowConfidence) out.push('', 'Nothing binding found on this subject. Say so in the question.');
  else if (res.confirmed && !res.directCount) out.push('', 'No ruling decides this subject directly. Related rulings:');
  let shown = null;
  for (const g of res.groups) {
    if (res.confirmed && res.directCount && g.grade !== shown) { out.push('', g.grade === 'direct' ? '#### Rulings that decide this subject' : '#### Related rulings (they bear on it but do not decide it)'); shown = g.grade; }
    out.push('', `== ${g.conflict ? 'CONFLICT OR NARROWING: ' : ''}${g.label} ==`);
    for (const h of (res.ranking ? g.hits.slice(0, displayLimit) : g.hits).filter(Boolean)) out.push(`- ${h.name} | ${h.date} | status: ${status(h)}${disposition(h)}${h.topic ? ` | ${h.topic}` : ''}`, ...(h.decides ? [`  decides: ${h.decides}`] : []), `  words: "${one(h.words, 240)}"`, `  question: ${one(h.question, 200) || '(none recorded)'}`, ...partialQuoteLines(h.partials).map((line) => `  ${line}`));
  }
  for (const g of res.held || []) { out.push('', `== ${g.label} ==`); for (const h of g.hits) out.push(`- ${h.name} | ${h.date} | status: ${h.status}${disposition(h)}`, ...(h.decides ? [`  decides: ${h.decides}`] : []), `  words: "${one(h.words, 200)}"`); }
  for (const g of res.nonBinding) { out.push('', `== ${g.label} (word matches only) ==`); for (const h of g.hits) out.push(`- ${h.name} | ${h.date} | status: ${h.status}${disposition(h)} | "${one(h.words, 160)}"`); }
  return out.join('\n');
}

// A search with a failed pass is never shown as a normal result, and never as "nothing found".
export function formatIncomplete(err) {
  const fmtFail = (f) => f.pass === 'candidate cap'
    ? `${f.failed} of ${f.total} candidates unchecked (candidate cap)`
    : f.pass === 'stage0'
      ? 'stage0 local retrieval failed'
      : `${f.failed} of ${f.total} ${f.pass} batch${f.total === 1 ? '' : 'es'} failed`;
  const lines = [`INCOMPLETE: ${err.failures.map(fmtFail).join('; ')}.`,
    `Reason: ${[...new Set(err.failures.flatMap((f) => f.errors))].filter(Boolean).join(' | ') || 'unknown'}`,
    'This is NOT a finding that nothing is on record. Do not ask the decision-maker on the strength of it; fix the cause and search again.'];
  const p = err.partial;
  if (p?.wordMatches?.length) lines.push(`Independent word matches only: ${p.wordMatches.join(', ')}`);
  if (p?.ordered?.length) lines.push('', `Partial result, from the batches that did complete (${p.ordered.length} ruling(s)); rulings may be missing:`, ...(HYBRID_APPROACHES.has(p.approach) || p.approach === 'jev-triple' ? p.ordered.slice(0, 10) : p.ordered).map((x) => `- ${x}`));
  return lines.join('\n');
}
