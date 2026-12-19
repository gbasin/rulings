// Pure Node.js, zero-dependency MCP core (JSON-RPC 2.0 over stdio) for a rulings repository.
// Decoupled from any organization-specific paths: pass `repoRoot` (or RULINGS_REPO / DECISIONS_REPO / cwd).
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as L from './rulings.mjs';
import * as Rec from './record.mjs';
import * as S from './search.mjs';
import { readPartialSupersessions } from './partials.mjs';
import { captureReviewData } from './capture-review.mjs';
import { audit } from './audit.mjs';

const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
})();
export const SERVER_INFO = { name: 'rulings-mcp', version: PKG_VERSION };
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26']);
const DEFAULT_PROTOCOL = '2025-03-26';

export const TOOL_DEFINITIONS = [
  {
    name: 'rulings_search',
    description: 'Search standing rulings across all topics. Uses semantic search by default (or fast local word matching when no_model is true). Keeps the search index warm in RAM across calls.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Subject or question to search for.' },
        approach: { type: 'string', description: 'Optional search approach override (e.g. local-hybrid, jev-hybrid, anthropic-hybrid, openai-hybrid, jev-triple).' },
        no_model: { type: 'boolean', description: 'If true, run fast local BM25 word matching only (no model calls).', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 300, description: 'Maximum candidate hits for word-matching search.', default: 60 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'rulings_show',
    description: 'Read a single ruling or proposal by canonical ID or alias, including any linked capture correction and partial-supersession excerpts.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Ruling or proposal ID (e.g. r-20260115-a1b2c3) or alias.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'rulings_record',
    description: 'Record a binding ruling straight to the decisions repository. Enforces verbatim words, exact question, provenance pointers, and the one-time approval guard. Returns structured captureReview leads so potential supersessions are reviewed immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Date ruled (YYYY-MM-DD).' },
        decider: { type: 'string', description: 'Optional name or handle of the decision-maker.' },
        session: { type: 'string', description: 'Conversation or session ID.' },
        message: { type: 'string', description: 'Stable message ID or transcript line pointer.' },
        kind: { type: 'string', enum: ['typed', 'picked'], description: 'Whether the decision-maker typed the answer or picked an agent-written option.' },
        words: { type: 'string', description: 'Exact verbatim words or picked option label.' },
        question: { type: 'string', description: 'Exact question answered.' },
        options: {
          type: 'array',
          description: 'All options shown when kind is "picked".',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              description: { type: 'string' },
              picked: { type: 'boolean' },
              recommended: { type: 'boolean' },
            },
            required: ['label'],
          },
        },
        aliases: { type: 'array', items: { type: 'string' }, description: 'Optional alias identifiers.' },
        reading: { type: 'string', description: 'Optional agent reading (kept separate from verbatim words).' },
        note: { type: 'string', description: 'Optional recording agent note.' },
        supersedes: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional ruling ID(s) explicitly reversed by this ruling (atomically updated to superseded).',
        },
        consulted: { type: 'array', items: { type: 'string' }, description: 'Canonical IDs already read to omit from captureReview leads.' },
        allow_one_time: { type: 'boolean', description: 'Override the one-time approval guard only when a standing ruling legitimately uses those words.', default: false },
        force: { type: 'boolean', description: 'Allow superseding a non-binding ruling target.', default: false },
        no_push: { type: 'boolean', description: 'Commit locally without pushing to remote.', default: false },
        remote: { type: 'string', description: 'Git remote name (default: origin).', default: 'origin' },
      },
      required: ['date', 'session', 'message', 'kind', 'words', 'question'],
      additionalProperties: false,
    },
  },
  {
    name: 'rulings_lean',
    description: 'File a non-binding lean, question back, or unverified quote under proposals/. Never binds and cannot supersede binding rulings.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Date captured (YYYY-MM-DD).' },
        decider: { type: 'string', description: 'Optional name or handle of the decision-maker.' },
        session: { type: 'string', description: 'Optional session ID.' },
        message: { type: 'string', description: 'Optional message pointer.' },
        kind: { type: 'string', enum: ['typed', 'picked'], description: 'Optional capture kind.' },
        words: { type: 'string', description: 'Exact verbatim words.' },
        question: { type: 'string', description: 'Optional question text.' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              description: { type: 'string' },
              picked: { type: 'boolean' },
              recommended: { type: 'boolean' },
            },
            required: ['label'],
          },
        },
        reading: { type: 'string' },
        note: { type: 'string' },
        unverified: { type: 'boolean', description: 'File under proposals/unverified-quote instead of proposals/leans.', default: false },
        no_push: { type: 'boolean', description: 'Commit locally without pushing to remote.', default: false },
        remote: { type: 'string', description: 'Git remote name (default: origin).', default: 'origin' },
      },
      required: ['date', 'words'],
      additionalProperties: false,
    },
  },
  {
    name: 'rulings_status',
    description: 'Update the status header of an existing ruling (e.g. "superseded by <id>", "withdrawn", "in force"), commit, and push.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Canonical ruling ID or alias.' },
        status: { type: 'string', description: 'New valid status value.' },
        no_push: { type: 'boolean', description: 'Commit locally without pushing to remote.', default: false },
        remote: { type: 'string', description: 'Git remote name (default: origin).', default: 'origin' },
      },
      required: ['id', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'rulings_audit',
    description: 'Run deterministic maintenance audit on rulings (supersession chains, holds, conflict flags, possible one-time approvals, and optional stale gold-doc references).',
    inputSchema: {
      type: 'object',
      properties: {
        gold_repo: { type: 'string', description: 'Path to a git repo whose origin/main gold docs should be scanned.' },
        gold_root: { type: 'string', description: 'Path to a directory tree whose working-copy gold docs should be scanned.' },
      },
      additionalProperties: false,
    },
  },
];

// Cheap repo freshness fingerprint: avoids statSync on thousands of ruling files or spawning git on every warm call.
function resolveGitDirs(root) {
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

function repoFingerprint(r, gitDirs) {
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

const DEFAULT_IDLE_UNLOAD_MS = 5 * 60 * 1000;

function parseIdleUnloadMs(val) {
  if (val === undefined || val === null) return DEFAULT_IDLE_UNLOAD_MS;
  const s = String(val).trim();
  if (!s) return DEFAULT_IDLE_UNLOAD_MS;
  const n = Number(s);
  return Number.isFinite(n) ? n : DEFAULT_IDLE_UNLOAD_MS;
}

export function createMcpServer({
  repoRoot,
  writeFrame,
  idleUnloadMs: rawIdleUnloadMs = undefined,
  disposePipelines = null,
} = {}) {
  const idleUnloadMs = rawIdleUnloadMs !== undefined ? rawIdleUnloadMs : parseIdleUnloadMs(process.env.RULINGS_MCP_IDLE_UNLOAD_MS);
  const r = L.repo(repoRoot);
  const gitDirs = resolveGitDirs(r.root);
  let cachedIndex = null;
  let cachedFingerprint = null;
  let inFlightSearches = 0;
  let idleTimer = null;
  let closed = false;

  const unloadPipelines = async () => {
    if (disposePipelines) {
      if (inFlightSearches > 0 || closed) return;
      await disposePipelines();
      return;
    }
    const { disposePipelineCache } = await import('./embed.mjs');
    if (inFlightSearches > 0 || closed) return;
    await disposePipelineCache();
  };

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleUnload() {
    clearIdleTimer();
    if (closed || !Number.isFinite(idleUnloadMs) || idleUnloadMs <= 0) return;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (inFlightSearches > 0 || closed) return;
      try {
        await unloadPipelines();
      } catch {}
    }, idleUnloadMs);
    idleTimer.unref?.();
  }

  function ensureRepo() {
    if (!existsSync(r.rulings)) {
      throw new Error(`${r.root} is not a decisions repository (missing rulings/ directory)`);
    }
  }

  function invalidateIndex() {
    cachedIndex = null;
    cachedFingerprint = null;
  }

  // Lazy-loaded warm in-RAM search index; refreshes only when HEAD / git index / dir signatures change.
  function getWarmIndex() {
    const fp = repoFingerprint(r, gitDirs);
    if (cachedIndex && cachedFingerprint === fp && !fp.startsWith('no-git::')) {
      return cachedIndex;
    }
    cachedIndex = S.loadIndex(r);
    cachedFingerprint = fp;
    return cachedIndex;
  }

  async function handleSearch(args) {
    ensureRepo();
    const query = String(args?.query || '').trim();
    if (!query) throw new Error('query must be a non-empty string');
    const noModel = Boolean(args?.no_model);
    const limit = args?.limit != null ? Number(args.limit) : 60;
    if (!Number.isInteger(limit) || limit < 1 || limit > 300) {
      throw new Error('limit must be an integer between 1 and 300');
    }

    inFlightSearches++;
    clearIdleTimer();
    try {
      if (noModel) {
        const t0 = Date.now();
        const idx = getWarmIndex();
        const t1 = Date.now();
        const cands = S.bm25(idx, query, { limit });
        const t2 = Date.now();
        const groups = S.GROUPS
          .map(([g, label]) => ({ group: g, label, hits: cands.filter((c) => c.group === g).slice(0, 10) }))
          .filter((g) => g.hits.length);
        const res = {
          query,
          groups,
          ordered: groups.flatMap((g) => g.hits.map((h) => h.name)),
          timing: { load_ms: t1 - t0, query_ms: t2 - t1, total_ms: Date.now() - t0 },
          model: null,
          index: { docs: idx.n, terms: Object.keys(idx.post).length },
        };
        return {
          text: JSON.stringify({
            query: res.query,
            mode: 'word-match',
            ordered: res.ordered,
            groups: res.groups,
            timing: res.timing,
            index: res.index,
            formatted: S.formatResult(res),
          }, null, 2),
        };
      }

      const explicitApproach = Boolean(args?.approach) || Boolean(process.env.RULINGS_SEARCH_APPROACH || process.env.LAW_SEARCH_APPROACH);
      const approach = args?.approach ? String(args.approach) : S.defaultApproach(r);
      try {
        const res = await S.deepSearch(r, query, { approach, explicitApproach });
        const payload = {
          query: res.query,
          approach: res.approach,
          ...(res.exactId ? { exactId: res.exactId } : {}),
          ...(res.cached !== undefined ? { cached: res.cached } : {}),
          ...(res.fallbackFrom ? { fallbackFrom: res.fallbackFrom } : {}),
          ...(res.stage0 ? { stage0: res.stage0 } : {}),
          ordered: res.ordered,
          heldIds: res.heldIds,
          candidates: res.candidates,
          candidatesCapped: res.candidatesCapped,
          ranking: res.ranking || null,
          wordMatches: res.wordMatches || [],
          groups: res.groups.map((g) => ({
            label: g.label,
            conflict: g.conflict,
            ids: g.ids,
            decides: Object.fromEntries(g.hits.map((h) => [h.name, h.decides])),
            partials: g.hits.flatMap((h) => h.partials || []),
          })),
          formatted: S.formatDeep(res),
        };
        return { text: JSON.stringify(payload, null, 2) };
      } catch (e) {
        if (!e.failures) throw e;
        return {
          isError: true,
          text: JSON.stringify({
            query,
            error: e.message,
            failures: e.failures,
            wordMatches: e.partial?.wordMatches || [],
            formatted: S.formatIncomplete(e),
          }, null, 2),
        };
      }
    } finally {
      inFlightSearches = Math.max(0, inFlightSearches - 1);
      if (inFlightSearches === 0) scheduleIdleUnload();
    }
  }

  function handleShow(args) {
    ensureRepo();
    const rawId = String(args?.id || '').trim();
    if (!rawId) throw new Error('id must be a non-empty string');
    const direct = /^[\w.-]+$/.test(rawId) && rawId !== '.' && rawId !== '..' ? join(r.rulings, `${rawId}.md`) : null;
    const p = direct && existsSync(direct) ? direct : Rec.findRecord(r, rawId);
    if (!p) throw new Error(`no ruling or proposal ${rawId}`);
    const original = readFileSync(p, 'utf8');
    const id = basename(p, '.md');
    const correction = L.captureCorrectionPath(id);
    const corrected = correction && existsSync(join(r.root, correction))
      ? readFileSync(join(r.root, correction), 'utf8')
      : null;
    const partials = readPartialSupersessions(r).filter(({ source, replacement }) => source === id || replacement === id);
    const excerpts = partials.map(({ source, replacement, excerpts: lines, active }) => [
      `## Partial supersession: ${source} → ${replacement} (${active ? 'active' : 'historical'})`,
      ...lines.map((excerpt) => `> ${excerpt}`),
    ].join('\n\n'));
    return {
      text: [original, corrected, ...excerpts].filter(Boolean).map((part) => part.trimEnd()).join('\n\n---\n\n'),
    };
  }

  async function handleRecord(args) {
    ensureRepo();
    const rec = {
      date: args?.date,
      ...(args?.decider !== undefined ? { decider: args.decider } : {}),
      session: args?.session,
      message: args?.message,
      kind: args?.kind,
      words: args?.words,
      question: args?.question,
      ...(args?.options !== undefined ? { options: args.options } : {}),
      ...(args?.aliases !== undefined ? { aliases: args.aliases } : {}),
      ...(args?.reading !== undefined ? { reading: args.reading } : {}),
      ...(args?.note !== undefined ? { note: args.note } : {}),
      ...(args?.supersedes !== undefined ? { supersedes: args.supersedes } : {}),
    };
    const allowOneTime = Boolean(args?.allow_one_time);
    const force = Boolean(args?.force);
    const noPush = Boolean(args?.no_push);
    const remote = args?.remote ? String(args.remote) : 'origin';
    const consulted = Array.isArray(args?.consulted) ? args.consulted.map((s) => String(s).trim()).filter(Boolean) : [];

    const optErr = Rec.validateOptions(rec);
    if (optErr) throw new Error(optErr);
    const missing = Rec.validate(rec, { allowOneTime });
    if (missing.length) {
      throw new Error(`not recorded: missing ${missing.join('; ')}\n${Rec.LEAN_HINT}`);
    }
    if (!allowOneTime) {
      const { checkOneTimeGate } = await import('./gate.mjs');
      const gate = await checkOneTimeGate(rec, { repo: r });
      if (gate.oneTime) {
        throw new Error(`not recorded: one-time approval belongs on the PR, Issue, or transcript, not in standing rulings (${gate.reason}; pass allow_one_time: true to override)\n${Rec.LEAN_HINT}`);
      }
    }

    const rawSupersedes = Array.isArray(rec.supersedes) ? rec.supersedes : rec.supersedes ? [rec.supersedes] : [];
    const targetIds = [];
    const targetPaths = [];
    for (const rawId of new Set(rawSupersedes.map((s) => String(s).trim()).filter(Boolean))) {
      const tp = Rec.findRecord(r, rawId);
      if (!tp || !tp.startsWith(r.rulings + sep)) {
        throw new Error(`cannot supersede unknown ruling ${rawId}`);
      }
      targetIds.push(basename(tp, '.md'));
      targetPaths.push(tp);
    }

    let pushed = 'not pushed (--no-push)';
    const { id, path } = Rec.withRepoLock(r, () => {
      const nextId = Rec.rulingId(rec);
      const snapshots = new Map();
      for (let i = 0; i < targetIds.length; i++) {
        const tid = targetIds[i];
        const tp = targetPaths[i];
        if (tid === nextId) throw new Error(`ruling ${nextId} cannot supersede itself`);
        const orig = readFileSync(tp, 'utf8');
        const { header } = L.splitRuling(orig);
        const curStatus = header.split('\n')[0].replace(/^status:\s*/, '');
        if (!force && !L.isBinding(curStatus)) {
          throw new Error(`cannot supersede ${tid}: current status is "${curStatus}" (only "in force" or "conditional" rulings may be superseded without force)`);
        }
        snapshots.set(tp, orig);
      }
      let w = null;
      try {
        w = Rec.writeRecord(r, rec, {});
        for (const tid of targetIds) L.setRulingStatus(r, tid, `superseded by ${w.id}`);
        const msg = targetIds.length
          ? `Ruling ${w.id} (supersedes ${targetIds.join(', ')})`
          : `Ruling ${w.id}`;
        Rec.commitPaths(r, [w.path, ...targetPaths], msg);
      } catch (err) {
        if (w?.path) { try { unlinkSync(w.path); } catch {} }
        for (const [tp, orig] of snapshots) { try { L.atomicWrite(tp, orig); } catch {} }
        try { execFileSync('git', ['-C', r.root, 'reset', '-q', '--', ...(w?.path ? [w.path] : []), ...targetPaths], { stdio: 'ignore' }); } catch {}
        throw err;
      }
      if (!noPush) {
        try {
          const p = Rec.pushWithRetry(r, { remote, verify: () => targetIds.forEach((tid) => L.assertSupersession(r, tid)) });
          pushed = p.noRemote ? `not pushed (no "${remote}" remote; local only)` : `pushed to ${remote} (${p.attempts} attempt${p.attempts > 1 ? 's' : ''})`;
        } catch (err) {
          throw new Error(`ruling ${w.id} committed locally, push failed: ${err.message}`);
        }
      }
      return w;
    });

    invalidateIndex();

    let reviewData = null;
    try {
      const active = S.buildIndex(r, undefined, { captureDate: rec.date });
      reviewData = captureReviewData(active, id, consulted);
    } catch (error) {
      reviewData = { error: error.message, leads: [] };
    }

    return {
      text: JSON.stringify({
        id,
        path: relative(r.root, path),
        superseded: targetIds,
        pushed,
        captureReview: reviewData,
      }, null, 2),
    };
  }

  function handleLean(args) {
    ensureRepo();
    if (args?.supersedes) throw new Error('a lean cannot supersede a binding ruling');
    const rec = {
      date: args?.date,
      ...(args?.decider !== undefined ? { decider: args.decider } : {}),
      session: args?.session,
      message: args?.message,
      kind: args?.kind,
      words: args?.words,
      question: args?.question,
      ...(args?.options !== undefined ? { options: args.options } : {}),
      ...(args?.reading !== undefined ? { reading: args.reading } : {}),
      ...(args?.note !== undefined ? { note: args.note } : {}),
    };
    const optErr = Rec.validateOptions(rec);
    if (optErr) throw new Error(optErr);
    if (!String(rec.words || '').trim()) throw new Error('a lean still needs verbatim words');

    const unverified = Boolean(args?.unverified);
    const noPush = Boolean(args?.no_push);
    const remote = args?.remote ? String(args.remote) : 'origin';

    let pushed = 'not pushed (--no-push)';
    const { id, path } = Rec.withRepoLock(r, () => {
      let w = null;
      try {
        w = Rec.writeRecord(
          r,
          rec,
          unverified
            ? { dir: join(r.root, 'proposals', 'unverified-quote'), lean: true, unverified: true }
            : { dir: join(r.root, 'proposals', 'leans'), lean: true }
        );
        Rec.commitPaths(r, [w.path], `Lean ${w.id}`);
      } catch (err) {
        if (w?.path) { try { unlinkSync(w.path); } catch {} }
        try { execFileSync('git', ['-C', r.root, 'reset', '-q', '--', ...(w?.path ? [w.path] : [])], { stdio: 'ignore' }); } catch {}
        throw err;
      }
      if (!noPush) {
        try {
          const p = Rec.pushWithRetry(r, { remote });
          pushed = p.noRemote ? `not pushed (no "${remote}" remote; local only)` : `pushed to ${remote} (${p.attempts} attempt${p.attempts > 1 ? 's' : ''})`;
        } catch (err) {
          throw new Error(`lean ${w.id} committed locally, push failed: ${err.message}`);
        }
      }
      return w;
    });

    invalidateIndex();
    return {
      text: JSON.stringify({
        id,
        path: relative(r.root, path),
        pushed,
      }, null, 2),
    };
  }

  function handleStatus(args) {
    ensureRepo();
    const rawId = String(args?.id || '').trim();
    const status = String(args?.status || '').trim();
    if (!rawId) throw new Error('id must be a non-empty string');
    if (!status) throw new Error('status must be a non-empty string');
    const noPush = Boolean(args?.no_push);
    const remote = args?.remote ? String(args.remote) : 'origin';

    const p = Rec.findRecord(r, rawId);
    if (!p || !p.startsWith(r.rulings + sep)) throw new Error(`no ruling ${rawId}`);
    const id = basename(p, '.md');
    let outcome = 'unchanged';
    Rec.withRepoLock(r, () => {
      L.setRulingStatus(r, id, status);
      const committed = Rec.commitPaths(r, [p], `Status ${id}: ${status}`);
      if (committed) {
        if (noPush) outcome = 'committed, not pushed (--no-push)';
        else {
          try {
            const push = Rec.pushWithRetry(r, { remote, verify: () => L.assertSupersession(r, id) });
            outcome = push.noRemote ? `committed, not pushed (no "${remote}" remote; local only)` : `committed, pushed to ${remote} (${push.attempts} attempt${push.attempts > 1 ? 's' : ''})`;
          } catch (err) {
            throw new Error(`ruling ${id} status committed locally, push failed: ${err.message}`);
          }
        }
      }
    });

    invalidateIndex();
    return {
      text: JSON.stringify({ id, status, outcome }, null, 2),
    };
  }

  function handleAudit(args) {
    ensureRepo();
    const goldRepo = args?.gold_repo ? String(args.gold_repo) : undefined;
    const goldRoot = args?.gold_root ? String(args.gold_root) : undefined;
    const report = audit(r, { goldRepo, goldRoot });
    return { text: JSON.stringify(report, null, 2) };
  }

  async function callTool(name, args) {
    switch (name) {
      case 'rulings_search': return await handleSearch(args || {});
      case 'rulings_show': return handleShow(args || {});
      case 'rulings_record': return await handleRecord(args || {});
      case 'rulings_lean': return handleLean(args || {});
      case 'rulings_status': return handleStatus(args || {});
      case 'rulings_audit': return handleAudit(args || {});
      default: return null;
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const { id, method, params } = msg;

    // Notifications (no id) require no response.
    if (!hasId || (typeof method === 'string' && method.startsWith('notifications/'))) {
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: SERVER_INFO,
            },
          };
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
        case 'tools/call': {
          const name = params?.name;
          if (typeof name !== 'string') {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: missing tool name' } };
          }
          if (!TOOL_DEFINITIONS.some((t) => t.name === name)) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
          }
          try {
            const out = await callTool(name, params?.arguments);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: out.text }],
                ...(out.isError ? { isError: true } : {}),
              },
            };
          } catch (err) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: String(err?.message || err) }],
                isError: true,
              },
            };
          }
        }
        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
      }
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } };
    }
  }

  async function handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      const errResp = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
      if (writeFrame) writeFrame(errResp);
      return errResp;
    }
    const resp = await handleMessage(msg);
    if (resp && writeFrame) writeFrame(resp);
    return resp;
  }

  return {
    handleMessage,
    handleLine,
    get isIndexLoaded() { return cachedIndex !== null; },
    invalidateIndex,
    shutdown: async () => {
      closed = true;
      clearIdleTimer();
      try {
        if (disposePipelines) await disposePipelines();
        else {
          const { disposePipelineCache } = await import('./embed.mjs');
          await disposePipelineCache();
        }
      } catch {}
    },
  };
}
