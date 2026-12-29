// Recording a ruling or lean at capture. Plain Node, no dependencies.
//
// A ruling counts at capture with two required fields: verbatim words, and the exact question
// they answered (with every option shown, when it was a multiple-choice question). Recording
// writes one file, commits it, and pushes with a fetch-rebase-retry loop straight to main.
import { readFileSync, existsSync, mkdirSync, readdirSync, openSync, writeSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { join, basename, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as L from './rulings.mjs';

export const FORMAT = 'record-v1';
const git = (r, args, opts = {}) => execFileSync('git', ['-C', r.root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------- ids ----------
// r-YYYYMMDD-xxxxxx: decision date, then six hex digits of a hash of what makes the record
// unique (verbatim words, question, session and message). Two writers recording different
// answers get different ids; the same answer recorded twice gets the same id and is refused as a
// duplicate. Legacy custom prefixes or aliases resolve alongside canonical r-* IDs.
export function rulingId(rec) {
  const day = String(rec.date || '').slice(0, 10).replace(/-/g, '');
  if (!/^\d{8}$/.test(day)) throw new Error('record needs a date (YYYY-MM-DD)');
  const h = createHash('sha256').update([norm(rec.words), norm(rec.question), rec.session || '', rec.message || ''].join('\u0000')).digest('hex');
  return `r-${day}-${h.slice(0, 6)}`;
}

// ---------- validation ----------
const stripRecommended = (s) => s
  .replace(/^\(recommended\)\s*/i, '')
  .replace(/\s*\(recommended\)[.!?]*$/i, '')
  .trim();

// Unambiguous standalone one-time execution commands (bare PR/branch/worktree/issue/deploy actions).
// Generic policy verbs ("Drop it", "Remove it", "Retire it") are intentionally excluded so standing
// product/architecture decisions pass cleanly; nuanced cases are handled by the semantic write gate.
const ONE_TIME_CMD_RE = /^(?:(?:yes|yep|yeah|ya|ok|okay|sure|approved?)[,!\s]+)?(?:(?:land|merge|rebase|cherry-pick)\s+(?:it|them|both|this|that|as\s+is|now|here|when\s+(?:green|clean|ready)|at\s+head|at\s+landing|(?:the\s+)?(?:pair|set|stack|batch|group|pr|pull\s+request|branch|worktree)|all(?:\s+(?:of\s+(?:it|them)|two|three|four|five|\d+))?|(?:pr|pull\s+request)\s*#?\d+|#\d{3,}|this\s+(?:pr|pull\s+request|branch|worktree|stack|batch|pair))(?:\s+(?:now|as\s+is|when\s+(?:green|clean|ready)|after\s+(?:the\s+)?(?:tests?|fixes?|review|ci)))?|(?:ship|deploy|delete|purge|force-remove)\s+(?:it|them|this|that|now|all(?:\s+\w+)?|(?:this|the)\s+(?:pr|issue|branch|worktree|migration|transition|worker)|worktree\s+\S+|branch\s+\S+)(?:\s+now)?|(?:close|drop|archive|remove)\s+(?:(?:this|the)\s+(?:pr|issue|worktree|branch)|(?:pr|issue)\s*#?\d+|#\d{3,}|worktree\s+\S+|branch\s+\S+)(?:\s+now)?|(?:run|apply)\s+(?:this|the)\s+(?:one\s+)?(?:db\s+|database\s+)?(?:migration|transition)(?:\s+now)?)[.!]?$/i;

// Short tactical assents that only indicate a one-time approval when paired with an explicit execution question.
const SHORT_ASSENT_RE = /^(?:yes|yep|yeah|ya|ok|okay|sure|approve|approved|go\s+ahead|go\s+for\s+it|do\s+it|yes,?\s+do\s+it|ship\s+it|sgtm|lgtm|delete\s+now|close\s+it|drop\s+it|archive\s+it)[\s.!?,]*$/i;
const ONE_OFF_EXEC_Q_RE = /\b(?:(?:merge|land|rebase)\s+(?:pr\b|pull\s+request|#\d+|it\b|them\b)|(?:delete|remove|drop|archive|clean\s+up)\s+(?:(?:this|the|scratch|stale)\s+)?(?:worktree|branch|issue|pr|file|log)s?|(?:run|apply)\s+(?:this|the)\s+(?:one\s+)?(?:db\s+|database\s+)?(?:migration|transition)|deploy\s+(?:the\s+[\w-]+\s+)?(?:worker|now|this|it)|close\s+(?:#\d+|(?:this|the)\s+(?:pr|issue)|it\s+without\s+merging))\b/i;

export function validateOptions(rec) {
  if (rec.options != null && (!Array.isArray(rec.options) || rec.options.some((option) => typeof option?.label !== 'string' || !option.label.trim()))) {
    return 'every option shown needs a non-empty string label';
  }
  return null;
}

export function looksLikeOneTimeApproval(rec) {
  const words = stripRecommended(norm(rec.words));
  const question = norm(rec.question);
  if (!words) return false;
  if (ONE_TIME_CMD_RE.test(words)) return true;
  if (question && SHORT_ASSENT_RE.test(words) && ONE_OFF_EXEC_Q_RE.test(question)) return true;
  return false;
}

export function validate(rec, { requirePointers = true, allowOneTime = false } = {}) {
  const missing = [];
  if (!norm(rec.words)) missing.push('words (verbatim words, or the label of the picked option)');
  if (!norm(rec.question)) missing.push('question (the exact question answered)');
  if (rec.decider != null && typeof rec.decider !== 'string') missing.push('decider must be a string');
  const optErr = validateOptions(rec);
  if (optErr) missing.push(optErr);
  if (rec.kind === 'picked' && !(rec.options || []).length) missing.push('options (every option shown, for a picked answer)');
  if (rec.kind && !['typed', 'picked'].includes(rec.kind)) missing.push('kind must be typed or picked');
  if (rec.kind === 'picked' && (rec.options || []).length && !Array.from(rec.options || []).some((o) => o?.picked)) missing.push('options: mark the picked option with "picked": true');
  if (requirePointers) {
    if (!norm(rec.session)) missing.push('session (the conversation or session ID)');
    if (!norm(rec.message)) missing.push('message (a stable message ID or transcript line pointer)');
  }
  if (!allowOneTime && norm(rec.words) && norm(rec.question) && looksLikeOneTimeApproval(rec)) {
    missing.push('one-time approval belongs on the PR, Issue, or transcript, not in standing rulings; pass --allow-one-time to override');
  }
  return missing;
}
export const LEAN_HINT = 'Without both verbatim words and the exact question answered, this is not a ruling. File what you have as a lean, which never binds: rulings lean <file|->  (same JSON; the question may be left out). Then ask again with the record quoted.';

// ---------- rendering ----------
const bq = (s) => String(s).split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
const recommended = (o) => o.recommended ?? /\(Recommended\)/i.test(o.label || '');
export function renderRecord(id, rec, { status = 'in force' } = {}) {
  const opts = (rec.options || []).map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ''}${o.picked ? ' **(picked)**' : ''}${recommended(o) ? ' (marked recommended)' : ''}`);
  const decider = norm(rec.decider);
  const top = [
    `---\nstatus: ${status}\n---`,
    `<!-- Ruling ${id}. Everything below the status header is immutable; check refuses any change to it. -->`,
    `# Ruling ${id}`, '',
    `Ruled ${rec.date}${decider ? ` by ${decider}` : ''}${rec.kind === 'picked' ? ', by picking an option an agent wrote' : ', in typed words'}.`, '',
    '## Words', '', bq(rec.words), '',
    '## The question', '', bq(rec.question), '',
    ...(opts.length ? ['## Options shown', '', ...opts, ''] : []),
  ];
  const machine = [
    '## Record', '',
    `- id: ${id}`,
    `- format: ${FORMAT}`,
    `- date: ${rec.date}`,
    ...(decider ? [`- decider: ${decider}`] : []),
    `- kind: ${rec.kind || 'typed'}`,
    `- aliases: ${(rec.aliases || []).join(', ') || 'none'}`,
    `- session: ${rec.session || ''}`,
    `- message: ${rec.message || ''}`,
    ...(rec.bears_on?.length ? [`- bears-on: ${rec.bears_on.join(', ')}`] : []),
    ...(rec.flags?.length ? [`- flags: ${rec.flags.join(', ')}`] : []),
    ...(rec.withdrawn ? [`- withdrawn: ${rec.withdrawn}`] : []),
    '',
  ];
  if (rec.reading) machine.push("## Reading (the agent's, not the verbatim words)", '', rec.reading, '');
  if (rec.context?.length) machine.push('## Context (kept out of git: hash, caption, pointer)', '', ...rec.context.map((c) => `- ${c.hash || 'no hash'}: ${c.caption || ''}${c.pointer ? ` (${c.pointer})` : ''}`), '');
  if (rec.note) machine.push("## Note (the recording agent's)", '', rec.note, '');
  return [...top, ...machine].join('\n');
}

// ---------- parsing any ruling or proposal file ----------
const section = (body, name) => { const m = body.match(new RegExp(`\\n## ${name}[^\\n]*\\n([\\s\\S]*?)(?=\\n## |$)`)); return m ? m[1] : ''; };
const quotes = (s) => s.split('\n').filter((l) => l.startsWith('>')).map((l) => l.replace(/^> ?/, '')).join('\n').trim();
// Aliases added after a ruling was written (its file is immutable) live in import/*/aliases.jsonl.
export function aliasFiles(r) {
  const root = typeof r === 'string' ? r : r.root;
  const dir = join(root, 'import');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const d of readdirSync(dir)) {
    const f = join(dir, d, 'aliases.jsonl');
    if (existsSync(f)) out.push(f);
  }
  return out.sort();
}
const aliasCache = new Map();
export function clearAliasCache(root = null) {
  if (root) aliasCache.delete(root);
  else aliasCache.clear();
}
function aliasFilesSig(files) {
  const parts = [];
  for (const f of files) {
    try {
      const st = statSync(f);
      parts.push(`${f}:${st.mtimeMs}:${st.size}`);
    } catch {}
  }
  return parts.join('|');
}
function deriveRepoRoot(filePath, explicitRoot = null) {
  if (explicitRoot) return explicitRoot;
  return filePath.replace(/^(.*)\/(?:rulings|proposals)\/(?:[^/]+\/)*[^/]+\.md$/, '$1');
}
function laterAliases(path, explicitRoot = null) {
  const root = deriveRepoRoot(path, explicitRoot);
  const files = aliasFiles(root);
  const sig = aliasFilesSig(files);
  const cached = aliasCache.get(root);
  if (!cached || cached.sig !== sig) {
    const m = new Map();
    for (const f of files) {
      for (const l of readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
        const x = JSON.parse(l);
        if (!m.has(x.id)) m.set(x.id, []);
        m.get(x.id).push(x.alias);
      }
    }
    aliasCache.set(root, { sig, map: m });
  }
  return aliasCache.get(root).map.get(basename(path, '.md')) || [];
}
function correctionSummaryFor(path, name, explicitRoot = null) {
  const root = deriveRepoRoot(path, explicitRoot);
  const corrPath = join(root, 'corrections', `${name}.md`);
  if (!existsSync(corrPath)) return null;
  const body = readFileSync(corrPath, 'utf8');
  const sec = section('\n' + body, 'Search summary');
  if (!sec) return null;
  const text = sec.split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
  return text || null;
}

export function parseRulingFile(path, opts = {}) {
  const explicitRoot = opts && typeof opts === 'object' ? (opts.root || null) : null;
  const src = readFileSync(path, 'utf8');
  const head = (src.match(/^---\n([\s\S]*?)\n---\n/) || [])[1] || '';
  const status = (head.match(/^status: (.*)$/m) || [])[1] || '';
  const disposition = (head.match(/^disposition: (.*)$/m) || [])[1] || null;
  const body = '\n' + src.slice(head.length + 8);
  const field = (k) => (body.match(new RegExp(`^- ${k}: (.*)$`, 'm')) || [])[1] || '';
  const isNew = field('format') === FORMAT;
  const name = basename(path, '.md');
  const words = isNew ? (quotes(section(body, 'Words')) || quotes(section(body, 'His words'))) : quotes(section(body, 'Words'));
  const qsec = isNew ? section(body, 'The question') : section(body, 'Question');
  const question = quotes(qsec.split(/\n\n(?=[A-Z(])/).find((p) => p.includes('\n>') || p.startsWith('>')) || qsec) || (qsec.match(/^\(missing[^)]*\)/m) || [''])[0];
  const options = (isNew ? section(body, 'Options shown') : qsec).split('\n').filter((l) => /^- /.test(l)).map((l) => l.slice(2));
  const pickedOptions = options
    .filter((o) => /\*\*\(picked\)\*\*/.test(o) || /\(picked\)\s*(?:\(marked recommended\))?$/.test(o))
    .map((o) => o.replace(/\s*\*\*\(picked\)\*\*/g, '').replace(/\s*\(picked\)(?=\s*(?:\(marked recommended\))?$)/g, '').replace(/\s*\(marked recommended\)/g, '').trim())
    .filter(Boolean);
  const pickedOption = pickedOptions.length ? pickedOptions.join('; ') : null;
  const correctionSummary = correctionSummaryFor(path, name, explicitRoot);
  const statement = (body.match(/The register's statement: (.*)/) || [])[1] || '';
  const flags = [...section(body, 'Flags \\(set by the importer\\)').split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).split(/[: ]/)[0]), ...(isNew && field('flags') ? field('flags').split(/,\s*/) : [])];
  const topic = field('topic');
  const aliases = [...(field('aliases') && field('aliases') !== 'none' ? field('aliases').split(/,\s*/) : []), ...(field('series-numbers') && field('series-numbers') !== 'none' ? field('series-numbers').split(/,\s*/) : [])];
  aliases.push(...laterAliases(path, explicitRoot));
  const regKey = (field('id').match(/entry (\S+)/) || [])[1] || null;
  const date = field('date').slice(0, 10) || (src.match(/Ruled (\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  return { name, path, status, disposition, isNew, words, question, fullQuestion: quotes(qsec) || question, options, pickedOption, correctionSummary, statement, flags, topic, aliases, regKey, date, decider: field('decider') || null, kind: field('kind'), src };
}

export function allRecordFiles(r) {
  const out = [];
  const walk = (d) => { if (!existsSync(d)) return; for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.md')) out.push(p); } };
  walk(r.rulings); walk(join(r.root, 'proposals'));
  return out.sort();
}

export function findRecord(r, id) {
  const raw = String(id || '').trim();
  if (!raw) return null;
  const rawLower = raw.toLowerCase();
  const all = allRecordFiles(r);
  const rulingsPrefix = `${r.rulings}${sep}`;
  const files = [
    ...all.filter((p) => p.startsWith(rulingsPrefix)),
    ...all.filter((p) => !p.startsWith(rulingsPrefix)),
  ];

  // 1. Exact-case filename, then case-insensitive filename.
  for (const p of files) if (basename(p, '.md') === raw) return p;
  for (const p of files) if (basename(p, '.md').toLowerCase() === rawLower) return p;

  const parsed = files.map((p) => [p, parseRulingFile(p, { root: r.root })]);
  // 2. Exact-case regKey / alias, then case-insensitive regKey / alias.
  for (const [p, x] of parsed) {
    if (x.regKey === raw || x.aliases.includes(raw)) return p;
  }
  for (const [p, x] of parsed) {
    if (x.regKey?.toLowerCase() === rawLower || x.aliases.some((a) => a.toLowerCase() === rawLower)) return p;
  }

  // 3. Delimiter/prefix normalization (#series:id <-> series:id <-> series-id).
  const norm = new Set();
  if (raw.includes(':')) {
    const bareColon = raw.replace(/^#/, '');
    const colonHyphen = bareColon.replace(/:/g, '-');
    for (const v of [colonHyphen, `#${bareColon}`, bareColon]) {
      if (v !== raw) { norm.add(v); norm.add(v.toLowerCase()); }
    }
  } else {
    const m = raw.match(/^([^:#-]+)-(.+)$/);
    if (m) {
      for (const v of [`#${m[1]}:${m[2]}`, `${m[1]}:${m[2]}`]) {
        norm.add(v); norm.add(v.toLowerCase());
      }
    }
  }
  if (!norm.size) return null;
  for (const [p, x] of parsed) {
    if (norm.has(x.name) || norm.has(x.name.toLowerCase())) return p;
    if (x.regKey && (norm.has(x.regKey) || norm.has(x.regKey.toLowerCase()))) return p;
    if (x.aliases.some((a) => norm.has(a) || norm.has(a.toLowerCase()))) return p;
  }
  return null;
}

// ---------- git: commit and push with fetch-rebase-retry ----------
export function commitPaths(r, paths, message) {
  for (let i = 0; ; i++) {
    try {
      git(r, ['add', '--', ...paths]);
      git(r, ['commit', '-q', '-m', message, '--', ...paths]);
      return true;
    } catch (e) {
      const msg = String(e.stderr || e.message);
      if (/\.lock\b|cannot lock ref|Unable to create/.test(msg) && i < 40) { sleep(100 + Math.random() * 200); continue; } // another writer in this clone
      if (/nothing to commit|no changes added/.test(msg + (e.stdout || ''))) return false;
      throw e;
    }
  }
}

// Push the current branch; on rejection fetch, rebase onto the remote and try again.
// Injectable: tests pass a local bare remote, or a stub `run`.
const SAFE_REMOTE_RE = /^[A-Za-z0-9._/@:+-]+$/;

export function pushWithRetry(r, { remote = 'origin', branch, tries = 10, verify, run = (args) => git(r, args) } = {}) {
  const cleanRemote = String(remote || '').trim();
  if (!cleanRemote || cleanRemote.startsWith('-') || !SAFE_REMOTE_RE.test(cleanRemote)) {
    throw new Error(`invalid git remote: ${remote}`);
  }
  // A ledger with no "origin" remote is local-only: commit, skip the push, and say so.
  if (cleanRemote === 'origin') {
    let remotes = null;
    try { remotes = run(['remote']); } catch {}
    if (typeof remotes === 'string' && !remotes.split('\n').map((l) => l.trim()).includes('origin')) {
      return { pushed: false, attempts: 0, noRemote: true };
    }
  }
  const br = branch || run(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  let last;
  for (let i = 0; i < tries; i++) {
    verify?.();
    try { run(['push', '-q', cleanRemote, `HEAD:${br}`]); return { pushed: true, attempts: i + 1 }; }
    catch (e) {
      last = e;
      try { run(['fetch', '-q', cleanRemote, br]); run(['rebase', '-q', `${cleanRemote}/${br}`]); }
      catch (e2) { try { run(['rebase', '--abort']); } catch {} throw new Error(`push: rebase onto ${cleanRemote}/${br} failed: ${String(e2.stderr || e2.message).slice(0, 300)}`); }
      sleep(50 * (i + 1) + Math.random() * 100);
    }
  }
  throw new Error(`push: gave up after ${tries} attempts: ${String(last?.stderr || last?.message).slice(0, 300)}`);
}

// One writer at a time per clone: sessions often share one checkout, and a rebase in the push
// loop must not run while another session commits. Cross-clone races are the push loop's job.
export function withRepoLock(r, fn, { waitMs = 120000 } = {}) {
  const gitDir = git(r, ['rev-parse', '--absolute-git-dir']).trim();
  const lock = join(gitDir, 'rulings-record.lock');
  const t0 = Date.now();
  for (;;) {
    try { const fd = openSync(lock, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // a lock left by a dead process is taken over
      try { const pid = Number(readFileSync(lock, 'utf8')); if (pid) process.kill(pid, 0); } catch (k) { if (k.code === 'ESRCH') { try { unlinkSync(lock); } catch {} continue; } }
      if (Date.now() - t0 > waitMs) throw new Error(`another rulings writer holds ${lock}`);
      sleep(50 + Math.random() * 100);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lock); } catch {} }
}

// ---------- record ----------
export function writeRecord(r, rec, { dir = r.rulings, status, lean = false, unverified = false } = {}) {
  if (rec.decider != null && typeof rec.decider !== 'string') throw new Error('decider must be a string');
  const optErr = validateOptions(rec);
  if (optErr) throw new Error(optErr);
  const id = rulingId(rec);
  const name = lean ? `p-${id}` : id;
  const text = lean ? renderLean(name, rec, { unverified }) : renderRecord(id, rec, { status: status || (rec.withdrawn ? 'withdrawn' : 'in force') });
  const hits = L.scanSecrets(L.stripPointers(text));
  if (hits.length) throw new Error(`refused at write time: looks like ${hits.join(', ')}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.md`);
  let fd;
  try { fd = openSync(path, 'wx'); } catch (e) { if (e.code === 'EEXIST') throw new Error(`already recorded as ${name} (same words, question, session and message)`); throw e; }
  writeSync(fd, text); closeSync(fd);
  return { id: name, path };
}
function renderLean(name, rec, { unverified = false } = {}) {
  const decider = norm(rec.decider);
  return [unverified ? `---\nstatus: proposal, quote not verified\n---` : `---\nstatus: proposal, lean or question back\n---`,
    unverified ? `<!-- NOT A RULING. A capture whose quote did not verify against its transcript, or that lacks the question. It never binds. -->` : `<!-- NOT A RULING. Verbatim words, but a lean or a question back, or a capture missing the question. It never binds; ask again. -->`, `# Proposal ${name} (not a ruling)`, '',
    '## Words', '', bq(rec.words || '(none)'), '', '## The question', '', rec.question ? bq(rec.question) : '(missing)', '',
    ...((rec.options || []).length ? ['## Options shown', '', ...rec.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ''}${o.picked ? ' **(picked)**' : ''}`), ''] : []),
    '## Record', '', `- id: ${name}`, `- format: ${FORMAT}`, `- date: ${rec.date}`, ...(decider ? [`- decider: ${decider}`] : []), `- aliases: ${(rec.aliases || []).join(', ') || 'none'}`, `- session: ${rec.session || ''}`, `- message: ${rec.message || ''}`, '',
    ...(rec.reading ? ["## Reading (the agent's, not the verbatim words)", '', rec.reading, ''] : []), ...(rec.note ? ['## Note', '', rec.note, ''] : [])].join('\n');
}
