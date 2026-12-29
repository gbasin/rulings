// Core of the decisions rulings store: status headers, immutability, secret scan, and checks.
// Plain Node, no dependencies.
import { readFileSync, writeFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readPartialSupersessions } from './partials.mjs';

export function repo(root = process.env.RULINGS_REPO || process.env.DECISIONS_REPO || process.cwd()) {
  const abs = resolve(root);
  return { root: abs, rulings: join(abs, 'rulings'), proposals: join(abs, 'proposals'), cache: join(abs, '.cache') };
}

export function atomicWrite(path, content) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { flag: 'wx' });
  renameSync(tmp, path);
}

// ---------- write-time refusal scan ----------
const SECRET_PATTERNS = [
  ['ssn', /\b\d{3}-\d{2}-\d{4}\b/],
  ['nine-digit number', /(?<![\w.-])\d{9}(?![\w.-])/],
  ['card number', /\b(?:\d[ -]?){15,16}\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws key', /\bAKIA[0-9A-Z]{16}\b/],
  ['api token', /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abpr]-[A-Za-z0-9-]{10,})\b/],
  ['credential assignment', /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i],
  ['counsel material', /\b(?:attorney[- ]client privilege|privileged (?:and|&) confidential)\b/i],
];
// Pointers (URLs, transcript paths, uuids, session ordinals) are not human text and gave false
// positives (a nine-digit ordinal reads as an identifier); they are removed before the scan.
export function stripPointers(text) {
  return String(text)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:\/Users|\/home|~)\/\S+/g, ' ')
    .replace(/\b[A-Z][A-Za-z0-9_-]* [\w-]+\/\d+\b/g, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, ' ')
    .replace(/\b(?:msg|session|uuid|ordinal)[=: ]\S+/g, ' ');
}
export function scanSecrets(text) {
  return SECRET_PATTERNS.filter(([, re]) => re.test(text)).map(([k]) => k);
}

// ---------- rulings ----------
// A ruling is in force, superseded (by a named ruling or proposal when the record names one), or withdrawn.
// Held: in an open question, not binding until resolved. Conditional: binds only under the condition it quotes.
// Earlier product version: deprecated historical ruling kept and searchable, never binding.
const STATUS_RE = /^status: (in force|superseded by [\w.-]+|superseded|withdrawn|held by open question \d+|conditional|earlier product version)$/;
const PROPOSAL_STATUS_RE = /^status: proposal(?:, quote not verified|, lean or question back| \(proposed by agent, unconfirmed\))$/;
export function captureCorrectionPath(id) {
  return /^[\w.-]+$/.test(id) && id !== '.' && id !== '..' ? `corrections/${id}.md` : null;
}

const LEGACY_IMPORT_RE = /^- kind: imported\b/m;

export function splitRuling(src) {
  const m = src.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error('ruling has no status header');
  return { header: m[1], body: src.slice(m[0].length) };
}

export const isBinding = (status) => status === 'in force' || status === 'conditional';
export const isRetired = (status) => /^(?:superseded|withdrawn)\b/.test(status || '');
export const supersessionTarget = (status) => status?.match(/^superseded by ([\w.-]+)$/)?.[1];

export function followSupersession(id, statusFor) {
  const seen = new Set([id]);
  while (true) {
    const status = statusFor(id);
    if (status == null) return { kind: 'missing-target', chain: [...seen], target: id };
    const target = supersessionTarget(status);
    if (!target) return { kind: 'terminal', chain: [...seen], target: id, status };
    if (seen.has(target)) return { kind: 'cycle', chain: [...seen, target], target };
    seen.add(target);
    id = target;
  }
}

export function supersessionError({ kind, chain, target }) {
  if (kind === 'missing-target') return `${chain[0]}: supersession has missing ruling target ${target} (${chain.join(' -> ')})`;
  if (kind === 'cycle') return `${chain[0]}: cyclic supersession (${chain.join(' -> ')})`;
  return null;
}

export function readStatus(r, id) {
  const path = join(r.rulings, `${id}.md`);
  if (!existsSync(path)) return undefined;
  return splitRuling(readFileSync(path, 'utf8')).header.split('\n')[0].slice('status: '.length);
}

export function assertSupersession(r, id, status = readStatus(r, id)) {
  if (!supersessionTarget(status)) return;
  const error = supersessionError(followSupersession(id, (target) => target === id ? status : readStatus(r, target)));
  if (error) throw new Error(error);
}

export function setRulingStatus(r, n, status) {
  if (!STATUS_RE.test(`status: ${status}`)) throw new Error(`bad status ${status}`);
  const p = join(r.rulings, `${n}.md`);
  const { header, body } = splitRuling(readFileSync(p, 'utf8'));
  assertSupersession(r, n, status);
  const disp = header.split('\n').filter((l) => l.startsWith('disposition: '));
  atomicWrite(p, `---\n${['status: ' + status, ...disp].join('\n')}\n---\n${body}`);
}

// ---------- check ----------
// What a later pass may change in a ruling besides its status header: the importer's annotations.
// Derived fields (supersession links, condition, flag count, related files), the flags section, and in
// the Question section only a question recovered from a transcript or the note that it is missing.
// Verbatim words, extracted questions, agent write-ups, register notes and pointers never change.
export function stripAnnotations(body) {
  const out = []; let section = ''; let skipQuote = false;
  for (const line of body.split('\n')) {
    if (line.startsWith('## ')) { section = line; skipQuote = false; }
    if (section.startsWith('## Flags (set by the importer)')) continue;
    if (/^- (supersedes|superseded-by|condition|flags|related-existing): /.test(line)) continue;
    if (section === '## Question') {
      if (/question-source: recovered-from-transcript/.test(line)) { skipQuote = true; continue; }
      if (/^\(missing: /.test(line)) continue;
      if (skipQuote) { if (line.startsWith('>') || line === '') continue; skipQuote = false; }
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '\n');
}

function git(r, args) { return execFileSync('git', ['-C', r.root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }

export function proposalFiles(r) {
  const base = join(r.root, 'proposals'); if (!existsSync(base)) return [];
  const out = [];
  const walk = (d, rel) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name), `${rel}/${e.name}`); else if (e.name.endsWith('.md')) out.push(`${rel}/${e.name}`); } };
  walk(base, 'proposals');
  return out.sort();
}

// Read many blobs in one git process: spec -> content (null when missing).
function catFileBatch(r, specs) {
  const out = new Map(); if (!specs.length) return out;
  const buf = execFileSync('git', ['-C', r.root, 'cat-file', '--batch'], { input: specs.join('\n') + '\n', maxBuffer: 1 << 30 });
  let i = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(10, i); const head = buf.subarray(i, nl).toString('utf8'); i = nl + 1;
    if (/ missing$/.test(head) || / ambiguous$/.test(head)) { out.set(spec, null); continue; }
    const size = Number(head.split(' ')[2]);
    out.set(spec, buf.subarray(i, i + size).toString('utf8')); i += size + 1;
  }
  return out;
}

export function check(r) {
  const errors = [];
  // rulings: only the status header may change after the file is first committed
  const proposals = proposalFiles(r);
  const proposalStems = new Set(proposals.map((p) => basename(p, '.md')));
  const seenCorrections = new Set();
  if (existsSync(r.rulings)) {
    let isGit = true; try { git(r, ['rev-parse', '--git-dir']); } catch { isGit = false; }
    const files = readdirSync(r.rulings).filter((x) => /^[\w.-]+\.md$/.test(x)).sort();
    const stems = new Set(files.map((f) => f.slice(0, -3)));
    const statuses = new Map();
    const firstAdd = new Map(); let orig = new Map(); let staged = new Map();
    if (isGit) {
      try {
        // newest first: the last commit listed for a path is the one that first added it
        let cur = null;
        for (const line of git(r, ['log', '--diff-filter=A', '--format=%x00%H', '--name-only', '--', 'rulings']).split('\n')) {
          if (line.startsWith('\0')) cur = line.slice(1); else if (line.trim() && cur) firstAdd.set(line.trim(), cur);
        }
      } catch {}
      const rels = files.map((f) => `rulings/${f}`).filter((rel) => firstAdd.has(rel));
      orig = catFileBatch(r, rels.map((rel) => `${firstAdd.get(rel)}:${rel}`));
      staged = catFileBatch(r, rels.map((rel) => `:${rel}`));
    }
    for (const f of files) {
      const rel = `rulings/${f}`; const cur = readFileSync(join(r.rulings, f), 'utf8');
      let header, body; try { ({ header, body } = splitRuling(cur)); } catch (e) { errors.push(`${rel}: ${e.message}`); continue; }
      // the header is the status line, then optionally one legacy tool-written disposition line
      const [statusLine, ...extra] = header.split('\n');
      if (extra.some((l) => !/^disposition: \S.*$/.test(l)) || extra.length > 1) errors.push(`${rel}: the status header holds the status and at most one "disposition: <reason>" line`);
      const correction = captureCorrectionPath(f.slice(0, -3));
      if (extra.some((line) => line.startsWith('disposition: Verified capture correction'))) {
        const path = join(r.root, correction);
        if (!extra[0].endsWith(` in ${correction}`) || !existsSync(path)) {
          errors.push(`${rel}: capture correction needs its evidence file at ${correction}`);
        } else {
          seenCorrections.add(correction);
          const sec = scanSecrets(stripPointers(readFileSync(path, 'utf8')));
          if (sec.length) errors.push(`${correction}: refused, looks like ${sec.join(', ')}`);
        }
      }
      header = statusLine;
      if (!STATUS_RE.test(header)) errors.push(`${rel}: status header may hold only "status: in force|superseded by <ruling>|superseded|withdrawn|held by open question N|conditional|earlier product version"`);
      statuses.set(f.slice(0, -3), header.slice('status: '.length));
      if (proposalStems.has(f.slice(0, -3))) errors.push(`${rel}: the same name is also a proposal`);
      const sec = scanSecrets(stripPointers(body)); if (sec.length) errors.push(`${rel}: refused, looks like ${sec.join(', ')}`);
      if (/^- format: record-v1$/m.test(body)) {
        // a ruling recorded at capture: verbatim words and the question are both required
        const sectionBody = (n) => ((body.split(`\n## ${n}\n`)[1] || '').split('\n## ')[0]);
        if (!/^> \S/m.test(sectionBody('Words')) && !/^> \S/m.test(sectionBody('His words'))) errors.push(`${rel}: a recorded ruling needs verbatim words`);
        if (!/^> \S/m.test(sectionBody('The question'))) errors.push(`${rel}: a recorded ruling needs the question it answered`);
      }
      if (!/^- format: record-v1$/m.test(body) && LEGACY_IMPORT_RE.test(body)) {
        // an imported ruling stands only on verified words, kept apart from any agent's reading
        if (!/^- quote-verified: yes$/m.test(body)) errors.push(`${rel}: an imported ruling needs quote-verified: yes; an unverified one belongs in proposals/unverified-quote`);
        const words = (body.split('\n## Words\n')[1] || '').split('\n## ')[0];
        if (!/^> \S/m.test(words)) errors.push(`${rel}: an imported ruling needs verbatim words under ## Words`);
        if (/\n## Flags \(set by the importer\)\n[\s\S]*^- earlier-product-version: /m.test(body) && !/^status: (earlier product version|superseded)/.test(header)) errors.push(`${rel}: flagged earlier-product-version, so its status must read "earlier product version" (or superseded), never binding`);
        if (/^status: conditional$/.test(header) && !/^- condition: ".+"$/m.test(body)) errors.push(`${rel}: a conditional ruling quotes its condition in a - condition: field`);
        if (!body.includes('\n## Question\n')) errors.push(`${rel}: an imported ruling needs a ## Question section (it may say the question is missing)`);
        if (!/\n## Agent write-up(?:\s*\([^\n]*\))?\n/.test(body)) errors.push(`${rel}: an imported ruling keeps the agent write-up in its own labelled section`);
      }
      const first = firstAdd.get(rel);
      if (!first) continue; // not yet committed: this is its first write
      const o = orig.get(`${first}:${rel}`);
      if (o == null) continue;
      const ob = splitRuling(o).body;
      if (stripAnnotations(ob) !== stripAnnotations(body)) errors.push(`${rel}: words or context changed since ${first.slice(0, 10)}; a ruling is never rewritten (only its status header may change)`);
      const st = staged.get(`:${rel}`); if (st != null && stripAnnotations(splitRuling(st).body) !== stripAnnotations(ob)) errors.push(`${rel}: staged copy changes the ruling body`);
    }
    for (const [id, status] of statuses) {
      if (!supersessionTarget(status)) continue;
      const trace = followSupersession(id, (target) => statuses.get(target));
      if (trace.kind === 'missing-target') {
        if (trace.target.startsWith('p-r-')) {
          errors.push(`rulings/${id}.md: superseded by ${trace.target}, which is a non-binding lean/proposal (only a binding ruling may supersede a ruling)`);
        } else if (!proposalStems.has(trace.target)) {
          errors.push(`rulings/${id}.md: superseded by ${trace.target}, which is neither a ruling nor a proposal (${trace.chain.join(' -> ')})`);
        }
      } else if (trace.kind === 'cycle') {
        errors.push(`rulings/${id}.md: ${supersessionError(trace)}`);
      }
    }
    for (const p of proposals) if (stems.has(basename(p, '.md'))) errors.push(`${p}: a proposal may not share a ruling's name`);
  }
  const correctionsDir = join(r.root, 'corrections');
  if (existsSync(correctionsDir)) {
    for (const entry of readdirSync(correctionsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.DS_Store') continue;
      const rel = `corrections/${entry.name}`;
      if (!entry.isFile() || !entry.name.endsWith('.md')) {
        errors.push(`${rel}: unexpected non-markdown entry in corrections/`);
        continue;
      }
      if (!seenCorrections.has(rel)) {
        errors.push(`${rel}: orphan or unlinked correction file (no ruling links to it with disposition: Verified capture correction ... in ${rel})`);
        const sec = scanSecrets(stripPointers(readFileSync(join(correctionsDir, entry.name), 'utf8')));
        if (sec.length) errors.push(`${rel}: refused, looks like ${sec.join(', ')}`);
      }
    }
  }
  try { readPartialSupersessions(r); } catch (err) { errors.push(err.message); }
  // proposals: never binding, never mistakable for a ruling
  for (const rel of proposals) {
    const name = basename(rel);
    const src = readFileSync(join(r.root, rel), 'utf8');
    const m = src.match(/^---\n([\s\S]*?)\n---\n/);
    if (!m || !PROPOSAL_STATUS_RE.test(m[1])) errors.push(`${rel}: a proposal's header reads "status: proposal (proposed by agent, unconfirmed)" or "status: proposal, quote not verified"`);
    if (!name.startsWith('p-')) errors.push(`${rel}: a proposal's name starts with p-`);
    if (!/<!-- NOT A RULING\./.test(src) || !/^# Proposal .* \(not a ruling\)$/m.test(src)) errors.push(`${rel}: a proposal says NOT A RULING in its banner and title`);
    if (/^status: (in force|superseded|withdrawn)/m.test(m?.[1] || '')) errors.push(`${rel}: a proposal cannot be in force`);
    const sec = scanSecrets(stripPointers(src)); if (sec.length) errors.push(`${rel}: refused, looks like ${sec.join(', ')}`);
  }
  return errors;
}

export function commit(r, message) {
  try { git(r, ['rev-parse', '--git-dir']); } catch { return false; }
  git(r, ['add', '-A', ...['rulings', 'proposals'].filter((d) => existsSync(join(r.root, d)))]);
  try { git(r, ['diff', '--cached', '--quiet']); return false; } catch {}
  execFileSync('git', ['-C', r.root, 'commit', '-q', '-m', message], { stdio: 'ignore' });
  return true;
}
