// Bootstrap: find decisions a person already made in past agent sessions.
//
// scan     reads local Claude Code and Codex transcripts for one project and keeps only what the
//          person typed or picked, with the question before it.
// propose  checks each draft word for word against that extract and files it as a proposal.
// accept   turns confirmed proposals into rulings. Nothing binds before this step.
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import * as L from './rulings.mjs';
import * as Rec from './record.mjs';

export const AGENTS = ['claude', 'codex'];
export const VOLUNTEERED = '(No question. The person gave this instruction unprompted.)';
const PROPOSED_STATUS = 'proposal (proposed by agent, unconfirmed)';
const DAY = 86400000;
const BATCH_CHARS = 48000;
const SHOW_WORDS = 1000;
const SHOW_BEFORE = 500;
export const LARGE_CHARS = 600000; // about 150k tokens

const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const git = (dir, args) => { try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

// ---------- which sessions belong to the project ----------
export function normalizeRemote(url) {
  return String(url || '').trim().replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/i, '').replace(/^[^@/]+@([^:/]+):/, '$1/').replace(/\.git\/?$/, '').replace(/\/$/, '').toLowerCase();
}

export function projectScope(dirs) {
  const paths = new Set();
  const remotes = new Set();
  for (const dir of dirs) {
    paths.add(real(dir)); paths.add(resolve(dir));
    if (!existsSync(dir)) continue; // a project's old location, named to pick up sessions from before it moved
    // Only a repository root stands for its whole repository; a subfolder stands for itself.
    const top = git(dir, ['rev-parse', '--show-toplevel']);
    if (!top || real(top) !== real(dir)) continue;
    for (const m of git(dir, ['worktree', 'list', '--porcelain']).matchAll(/^worktree (.+)$/gm)) paths.add(m[1]);
    const remote = normalizeRemote(git(dir, ['remote', 'get-url', 'origin']));
    if (remote) remotes.add(remote);
  }
  const owns = (cwd) => Boolean(cwd) && [...paths].some((p) => cwd === p || cwd.startsWith(p + sep));
  // Claude Code names a session folder after the project path. An exact match with the same folder
  // name is this project even when the recorded cwd is from before a home folder was renamed.
  const slug = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  const ownsFolder = (name, cwd) => [...paths].some((p) => slug(p) === name && basename(p) === basename(cwd || ''));
  return { slugs: [...paths].map(slug), remotes, owns, ownsFolder };
}

export function parseSince(value, now = Date.now()) {
  const v = String(value).trim();
  const rel = v.match(/^(\d+)([dwm])$/i);
  if (rel) return now - Number(rel[1]) * { d: 1, w: 7, m: 30 }[rel[2].toLowerCase()] * DAY;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { const t = Date.parse(`${v}T00:00:00Z`); if (Number.isFinite(t)) return t; }
  throw new Error(`--since takes a number of days, weeks or months (30d, 8w, 6m) or a date (2026-01-31), not "${value}"`);
}

function firstLine(path) {
  const fd = openSync(path, 'r');
  try {
    let text = '';
    const buf = Buffer.alloc(65536);
    for (let n; text.length < 4e6 && (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
      text += buf.toString('latin1', 0, n);
      const nl = text.indexOf('\n');
      if (nl >= 0) return Buffer.from(text.slice(0, nl), 'latin1').toString('utf8');
    }
    return Buffer.from(text, 'latin1').toString('utf8');
  } finally { closeSync(fd); }
}
const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
const listDir = (d) => { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } };

function claudeFiles(scope, home) {
  const root = join(home, 'projects');
  const out = [];
  for (const e of listDir(root)) {
    // The folder name is lossy, so a prefix match is only a candidate; the cwd inside decides.
    if (!e.isDirectory() || !scope.slugs.some((s) => e.name === s || e.name.startsWith(`${s}-`))) continue;
    for (const f of listDir(join(root, e.name))) if (f.isFile() && f.name.endsWith('.jsonl')) out.push(join(root, e.name, f.name));
  }
  return out;
}
function codexFiles(home) {
  const out = [];
  const walk = (d) => { for (const e of listDir(d)) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) out.push(p); } };
  walk(join(home, 'sessions')); walk(join(home, 'archived_sessions'));
  return out;
}

// ---------- reading transcripts ----------
// Text a harness put under the user role. It is not something the person wrote.
const HARNESS_RE = /^\s*(?:<[a-z][\w-]*(?:\s[^>]*)?>|\[Request interrupted|Caveat: The messages below|# AGENTS\.md instructions|This session is being continued from a previous conversation|Here is a note offered by a side agent)/i;
// A bare assent carries no decision in the person's own words.
const ASSENT_RE = /^(?:(?:yes|yep|yeah|yea|ya|y|ok|okay|k|sure|go|go ahead|go for it|do it|do that|do both|try it|try that|let'?s try it|let'?s do it|continue|proceed|resume|keep going|sounds good|looks good|great|good|nice|cool|perfect|thanks|thank you|ty|please|pls|now|and|then|ship it|merge it|sgtm|lgtm|status|done|next|no|nope|stop|wait|hmm|both)[\s,.!?]*)+$/i;
function personText(raw) {
  const text = String(raw || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\[Image #\d+\]/g, '').trim();
  return !text || HARNESS_RE.test(text) || ASSENT_RE.test(text) ? '' : text;
}
const blocksText = (content, types) => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => types.includes(b?.type)).map((b) => b.text || '').join('\n') : '');

// One answer to a multiple-choice question: the labels picked, or typed words, or both.
export function answerParts(question, answer) {
  const options = (question.options || []).map((o) => (typeof o === 'string' ? { label: o } : { label: String(o?.label || ''), ...(o?.description ? { description: String(o.description) } : {}) })).filter((o) => o.label.trim());
  let left = flat(answer);
  const exact = options.find((o) => flat(o.label) === left);
  const picked = new Set();
  if (exact) { picked.add(exact); left = ''; }
  else if (question.multiSelect) {
    for (const o of [...options].sort((a, b) => b.label.length - a.label.length)) {
      const label = flat(o.label);
      const at = left.indexOf(label);
      if (at < 0) continue;
      const [pre, post] = [left.slice(0, at), left.slice(at + label.length)];
      if ((pre && !/, $/.test(pre)) || (post && !/^, /.test(post))) continue;
      picked.add(o);
      left = `${pre}${post.replace(/^, /, '')}`.replace(/, $/, '');
    }
  }
  return { options: options.map((o) => (picked.has(o) ? { ...o, picked: true } : o)), picked: [...picked].length > 0, typed: left };
}

function answerEntries(base, question, answer, notes) {
  const { options, picked, typed } = answerParts(question, answer);
  const shared = { ...base, question: String(question.question || question.title || '').trim(), before: '', options };
  const out = [];
  if (picked) out.push({ ...shared, kind: 'picked', words: options.filter((o) => o.picked).map((o) => o.label).join(', ') });
  for (const words of [typed, String(notes || '').trim()]) if (words && !/^(?:\[?(?:no preference|user declined)|\(notes only\)$)/i.test(words)) out.push({ ...shared, kind: 'typed', words });
  return out;
}

async function* lines(path) {
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of rl) yield line;
}

async function readClaude(path, scope) {
  const out = [];
  let before = '';
  let session = '';
  let owned = false;
  for await (const line of lines(path)) {
    if (!/"type":\s*"(?:user|assistant|attachment)"/.test(line)) continue;
    const o = parse(line);
    if (!o || o.isSidechain) continue;
    if (!owned && o.cwd) { if (!scope.owns(o.cwd) && !scope.ownsFolder(basename(dirname(path)), o.cwd)) return []; owned = true; }
    if (o.entrypoint && /^sdk/.test(o.entrypoint)) return []; // `claude -p` and SDK runs: the prompt came from a program
    session = o.sessionId || session;
    if (o.type === 'assistant') { const t = blocksText(o.message?.content, ['text']).trim(); if (t) before = t; continue; }
    const base = { agent: 'claude', session, message: o.uuid || '', at: o.timestamp || '' };
    if (o.type === 'attachment') {
      // a message typed while the agent was working
      const a = o.attachment;
      if (a?.type !== 'queued_command' || a.commandMode !== 'prompt' || (a.origin?.kind && a.origin.kind !== 'human')) continue;
      const words = personText(blocksText(a.prompt, ['text']));
      if (words) out.push({ ...base, kind: 'typed', words, question: '', before, options: [] });
      continue;
    }
    if (o.type !== 'user' || o.isMeta || o.isCompactSummary) continue;
    const res = o.toolUseResult;
    if (res && typeof res === 'object' && res.answers && Array.isArray(res.questions)) {
      for (const q of res.questions) {
        const answer = res.answers[q.question];
        if (typeof answer === 'string') out.push(...answerEntries(base, q, answer, res.annotations?.[q.question]?.notes));
      }
      continue;
    }
    if (o.origin?.kind && o.origin.kind !== 'human') continue;
    if (o.promptSource && !['typed', 'queued'].includes(o.promptSource)) continue;
    const words = personText(blocksText(o.message?.content, ['text']));
    if (words) { out.push({ ...base, kind: 'typed', words, question: '', before, options: [] }); before = ''; }
  }
  return out;
}

async function readCodex(path, meta) {
  const out = [];
  const asks = new Map();
  const session = meta.id || meta.session_id || '';
  let before = '';
  for await (const line of lines(path)) {
    if (!/"type":\s*"(?:message|function_call|function_call_output)"/.test(line)) continue;
    const o = parse(line);
    const p = o?.payload;
    if (o?.type !== 'response_item' || !p) continue;
    if (p.type === 'function_call' && /^request_user_input/.test(p.name || '')) {
      const questions = parse(p.arguments)?.questions || [];
      asks.set(p.call_id, questions);
      // The async form is answered by an ordinary message, so keep the question as its context.
      if (/async/.test(p.name)) before = questions.map((q) => [q.title || q.question, ...(q.options || []).map((x) => `- ${x?.label || x}`)].join('\n')).join('\n\n');
      continue;
    }
    const base = { agent: 'codex', session, at: o.timestamp || '' };
    if (p.type === 'function_call_output' && asks.has(p.call_id)) {
      const answers = parse(typeof p.output === 'string' ? p.output : blocksText(p.output, ['input_text', 'text']))?.answers || {};
      for (const q of asks.get(p.call_id)) {
        const given = (answers[q.id]?.answers || []).map(String);
        const notes = given.filter((a) => a.startsWith('user_note: ')).map((a) => a.slice(11)).join('\n');
        const picks = given.filter((a) => !a.startsWith('user_note: ') && a !== 'None of the above').join(', ');
        if (picks || notes) out.push(...answerEntries({ ...base, message: p.call_id }, { ...q, multiSelect: true }, picks, notes));
      }
      continue;
    }
    if (p.type !== 'message') continue;
    if (p.role === 'assistant') { const t = blocksText(p.content, ['output_text', 'text']).trim(); if (t) before = t; continue; }
    if (p.role !== 'user') continue;
    const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
    if (Array.isArray(kinds) && kinds.length && !kinds.some((k) => k.startsWith('user.'))) continue;
    const words = personText(blocksText(p.content, ['input_text', 'text']).replace(/<image name=[^>]*>|<\/image>/g, ''));
    if (words) { out.push({ ...base, message: p.id || o.timestamp || '', kind: 'typed', words, question: '', before, options: [] }); before = ''; }
  }
  return out;
}

const refOf = (e) => createHash('sha256').update([e.session, e.message, e.question, e.words].join('\0')).digest('hex').slice(0, 8);

// Schedulers and other tools type the same prompt into a session again and again. When five or more
// unprompted messages open the same way, keep only the newest.
export function dropRepeats(entries) {
  const opening = (e) => (e.kind === 'typed' && !e.question && e.words.length >= 40 ? e.words.slice(0, 40) : null);
  const count = new Map();
  for (const e of entries) { const k = opening(e); if (k) count.set(k, (count.get(k) || 0) + 1); }
  const kept = new Set();
  return entries.filter((e) => {
    const k = opening(e);
    if (!k || count.get(k) < 5) return true;
    if (kept.has(k)) return false;
    kept.add(k);
    return true;
  });
}

export async function collect({ dirs, since = 0, agents = AGENTS, claudeHome, codexHome }) {
  const scope = projectScope(dirs);
  claudeHome ||= process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  codexHome ||= process.env.CODEX_HOME || join(homedir(), '.codex');
  const recent = (f) => { try { return statSync(f).mtimeMs >= since; } catch { return false; } };
  const found = [];
  if (agents.includes('claude')) for (const f of claudeFiles(scope, claudeHome).filter(recent)) found.push(...await readClaude(f, scope));
  if (agents.includes('codex')) {
    for (const f of codexFiles(codexHome).filter(recent)) {
      const meta = parse(firstLine(f))?.payload;
      // Subagents and `codex exec` runs were prompted by an agent or a program, not by the person.
      if (!meta || typeof meta.source === 'object' || meta.source === 'exec') continue;
      if (!scope.owns(meta.cwd) && !scope.remotes.has(normalizeRemote(meta.git?.repository_url))) continue;
      found.push(...await readCodex(f, meta));
    }
  }
  // Resumed and forked sessions repeat earlier messages under the same id.
  const seen = new Set();
  const entries = [];
  for (const e of found.sort((a, b) => a.at.localeCompare(b.at))) {
    const at = Date.parse(e.at);
    const key = [e.message, e.question, e.words].join('\0');
    if (!(at >= since) || seen.has(key)) continue;
    seen.add(key);
    entries.push({ ref: refOf(e), date: e.at.slice(0, 10), ...e });
  }
  return dropRepeats(entries.reverse()); // newest first
}

// ---------- working files (never committed) ----------
export const workDir = (r) => join(r.cache, 'bootstrap');
const entriesPath = (r) => join(workDir(r), 'entries.jsonl');
const proposedPath = (r) => join(workDir(r), 'proposed.json');
export function readEntries(r) {
  if (!existsSync(entriesPath(r))) throw new Error('no scan found; run "rulings bootstrap" first');
  return readFileSync(entriesPath(r), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const readProposed = (r) => (existsSync(proposedPath(r)) ? JSON.parse(readFileSync(proposedPath(r), 'utf8')) : {});

const cut = (s, n, tail = false) => (s.length <= n ? s : tail ? `[...] ${s.slice(-n)}` : `${s.slice(0, n)} [... ${s.length - n} more characters]`);
export function renderEntry(e, { full = false } = {}) {
  const quote = (s) => s.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
  return [
    `### ${e.ref} | ${e.date} | ${e.agent} | ${e.kind}`, '',
    ...(e.question ? ['Question:', quote(e.question), ''] : e.before ? ['The agent had just said:', quote(full ? e.before : cut(e.before, SHOW_BEFORE, true)), ''] : []),
    ...(e.options.length ? ['Options:', ...e.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ''}${o.picked ? ' (picked)' : ''}`), ''] : []),
    'The person answered:', quote(full ? e.words : cut(e.words, SHOW_WORDS)), '',
  ].join('\n');
}

// The longest look-back, in days, whose extract an agent can read in one session.
export function fittingDays(entries, now = Date.now()) {
  let chars = 0;
  for (const e of entries) {
    chars += renderEntry(e).length + 1;
    if (chars > LARGE_CHARS) return Math.max(1, Math.floor((now - Date.parse(e.at)) / DAY));
  }
  return null;
}

export function writeScan(r, entries) {
  const dir = workDir(r);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '*\n'); // transcripts must not reach Git, whatever the ledger ignores
  for (const e of listDir(dir)) if (/^batch-\d+\.md$/.test(e.name)) rmSync(join(dir, e.name));
  writeFileSync(entriesPath(r), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), { mode: 0o600 });
  const batches = [];
  let text = '';
  const flush = () => {
    if (!text) return;
    const path = join(dir, `batch-${String(batches.length + 1).padStart(3, '0')}.md`);
    writeFileSync(path, text, { mode: 0o600 });
    batches.push({ path, chars: text.length });
    text = '';
  };
  for (const e of entries) {
    const block = renderEntry(e) + '\n';
    if (text && text.length + block.length > BATCH_CHARS) flush();
    text += block;
  }
  flush();
  return batches;
}

// ---------- drafts -> proposals ----------
// The draft may choose which part of the words and question to keep. It may not change them.
export function draftToRecord(draft, entry, { decider } = {}) {
  if (!entry) throw new Error('unknown ref');
  const within = (part, whole) => flat(whole).includes(flat(part));
  let words = String(draft.words || '').trim();
  if (entry.kind === 'picked') words ||= entry.words;
  if (!words) throw new Error('words is empty');
  const answer = entry.kind === 'picked' ? `${entry.words}\n${entry.options.filter((o) => o.picked).map((o) => o.description || '').join('\n')}` : entry.words;
  if (!within(words, answer)) throw new Error('words do not appear in the answer, word for word');
  let question = String(draft.question || '').trim();
  if (entry.question) {
    question ||= entry.question;
    if (!within(question, entry.question)) throw new Error('question does not appear in the question that was asked, word for word');
  } else if (question) {
    if (!within(question, entry.before)) throw new Error('question does not appear in the message before the answer, word for word; leave it out if the person was not asked');
  } else question = VOLUNTEERED;
  const rec = {
    date: entry.date, ...(decider ? { decider } : {}), session: entry.session, message: entry.message, kind: entry.kind,
    words, question, ...(entry.options.length ? { options: entry.options } : {}),
    ...(flat(draft.reading) ? { reading: flat(draft.reading) } : {}),
  };
  const missing = Rec.validate(rec);
  if (missing.length) throw new Error(missing.join('; '));
  return rec;
}

function renderProposal(id, rec) {
  return Rec.renderRecord(id, { ...rec, note: 'Found by `rulings bootstrap` in a past session. Not confirmed yet.' }, { status: PROPOSED_STATUS })
    .replace(/^<!-- Ruling .*$/m, '<!-- NOT A RULING. Proposed by an agent from a past session. It never binds until the person confirms it. -->')
    .replace(/^# Ruling (\S+)$/m, '# Proposal $1 (not a ruling)');
}

export function propose(r, drafts, { decider } = {}) {
  const entries = new Map(readEntries(r).map((e) => [e.ref, e]));
  const proposed = readProposed(r);
  const filed = [];
  const rejected = [];
  Rec.withRepoLock(r, () => {
    const dir = join(r.root, 'proposals', 'bootstrap');
    for (const [i, draft] of drafts.entries()) {
      const label = draft?.ref || `line ${i + 1}`;
      try {
        const rec = draftToRecord(draft || {}, entries.get(draft?.ref), { decider });
        const rid = Rec.rulingId(rec);
        const id = `p-${rid}`;
        if (existsSync(join(r.rulings, `${rid}.md`))) throw new Error(`already on record as ${rid}`);
        const path = join(dir, `${id}.md`);
        if (existsSync(path)) throw new Error(`already proposed as ${id}`);
        const text = renderProposal(id, rec);
        const secrets = L.scanSecrets(L.stripPointers(text));
        if (secrets.length) throw new Error(`refused, looks like ${secrets.join(', ')}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path, text, { flag: 'wx' });
        proposed[id] = rec;
        filed.push({ id, path, rec });
      } catch (e) { rejected.push({ ref: label, reason: e.message }); }
    }
    writeFileSync(proposedPath(r), JSON.stringify(proposed), { mode: 0o600 });
    if (filed.length) Rec.commitPaths(r, filed.map((f) => f.path), `Bootstrap: propose ${filed.length} decision${filed.length === 1 ? '' : 's'}`);
  });
  return { filed, rejected };
}

export function pending(r) {
  const proposed = readProposed(r);
  return Object.entries(proposed).filter(([id]) => existsSync(join(r.root, 'proposals', 'bootstrap', `${id}.md`))).map(([id, rec]) => ({ id, rec }));
}

// ---------- proposals -> rulings, or gone ----------
export function settle(r, ids, { accept, today = new Date().toISOString().slice(0, 10) }) {
  const proposed = readProposed(r);
  const wanted = [...new Set(ids)];
  const written = [];
  Rec.withRepoLock(r, () => {
    const items = wanted.map((id) => {
      const path = join(r.root, 'proposals', 'bootstrap', `${id}.md`);
      if (!existsSync(path)) throw new Error(`no bootstrap proposal ${id}`);
      if (accept && !proposed[id]) throw new Error(`${id} was proposed from another copy of this repository; run "rulings bootstrap" and propose it here first`);
      return { id, path, text: readFileSync(path, 'utf8') };
    });
    try {
      if (accept) for (const { id } of items) written.push(Rec.writeRecord(r, { ...proposed[id], note: `Found by \`rulings bootstrap\` in a past session and confirmed on ${today}.` }));
      for (const { path } of items) unlinkSync(path);
      Rec.commitPaths(r, [...written.map((w) => w.path), ...items.map((i) => i.path)], `Bootstrap: ${accept ? 'confirm' : 'drop'} ${items.length} decision${items.length === 1 ? '' : 's'}`);
    } catch (e) {
      for (const w of written) { try { unlinkSync(w.path); } catch {} }
      for (const i of items) if (!existsSync(i.path)) writeFileSync(i.path, i.text);
      try { execFileSync('git', ['-C', r.root, 'reset', '-q', '--', ...written.map((w) => w.path), ...items.map((i) => i.path)], { stdio: 'ignore' }); } catch {}
      throw e;
    }
    for (const { id } of items) delete proposed[id];
    writeFileSync(proposedPath(r), JSON.stringify(proposed), { mode: 0o600 });
  });
  return accept ? written.map((w) => ({ id: w.id, path: relative(r.root, w.path) })) : wanted.map((id) => ({ id }));
}
