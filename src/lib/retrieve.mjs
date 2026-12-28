// Retrieval for rulings search that does not depend on shared words.
//
//   jevflag   Jev scores every binding ruling (0.3+ sent to confirmation, ranked descending)
//   fullread  the model reads a one-line digest of every binding ruling, in parallel chunks
//   expand    the model rewrites the subject into many alternative phrasings for BM25
//   fanout    every binding ruling gets its own small relevance judgment in batches
//
// The model is named by RULINGS_SEARCH_MODEL / LAW_SEARCH_MODEL (default: haiku).
// RULINGS_SEARCH_CALL / LAW_SEARCH_CALL may name a .mjs module whose default export
// (prompt, {model}) => {parsed, cost, ms} replaces the CLI call, for tests. Concurrency is capped
// (RULINGS_SEARCH_CONCURRENCY / LAW_SEARCH_CONCURRENCY, default 8).
import { partialQuoteLines } from './partials.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, appendFileSync, readFileSync, existsSync, openSync, readSync, writeSync, closeSync, renameSync, unlinkSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFileSync as execFileSyncQuiet } from 'node:child_process';
import { bm25 } from './search.mjs';

export const MODEL = () => process.env.RULINGS_SEARCH_MODEL || process.env.LAW_SEARCH_MODEL || 'haiku';
const CONC = () => Math.min(8, Number(process.env.RULINGS_SEARCH_CONCURRENCY || process.env.LAW_SEARCH_CONCURRENCY || 8));
const one = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const oneHeadTail = (s, max = 600, head = 360, tail = 220) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, head).trimEnd()} … ${t.slice(-tail).trimStart()}`;
};

let defaultLedgerPath = null;
export function setDefaultLedger(path) { defaultLedgerPath = path; }
export function resolveLedgerPath(override = null) {
  const env = process.env.RULINGS_SEARCH_LEDGER ?? process.env.LAW_SEARCH_LEDGER;
  if (env === 'off' || env === '0') return null;
  return env || override || defaultLedgerPath || null;
}
async function appendLedgerAsync(entry, ledgerPath = resolveLedgerPath()) {
  if (!ledgerPath || !entry) return;
  await withBudgetLockAsync(ledgerPath, () => appendEntriesAndUpdateSummary(ledgerPath, [entry]));
}

const syncSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RESERVATION_TTL_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 30 * 1000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

function dailySummaryPath(ledgerPath) {
  return `${ledgerPath}.daily.json`;
}

function readDailySummary(ledgerPath, dayUtc) {
  const sp = dailySummaryPath(ledgerPath);
  if (!existsSync(sp)) return null;
  try {
    const s = JSON.parse(readFileSync(sp, 'utf8'));
    if (
      s &&
      s.version === 1 &&
      s.day === dayUtc &&
      Number.isFinite(s.totalUsd) &&
      s.totalUsd >= 0 &&
      Number.isInteger(s.size) &&
      s.size >= 0 &&
      Number.isFinite(s.mtimeMs)
    ) {
      return s;
    }
  } catch {}
  return null;
}

function writeDailySummary(ledgerPath, dayUtc, totalUsd, size, mtimeMs) {
  try {
    const sp = dailySummaryPath(ledgerPath);
    const tmp = `${sp}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, day: dayUtc, totalUsd, size, mtimeMs }), { flag: 'wx' });
    renameSync(tmp, sp);
  } catch {}
}

function sumJsonlChunk(text, dayUtc) {
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (String(row.at || '').startsWith(dayUtc)) total += Number(row.cost || 0);
    } catch {}
  }
  return total;
}

function tryAcquireLock(lock) {
  try {
    const fd = openSync(lock, 'wx');
    writeSync(fd, `${process.pid}\n${Date.now()}\n`);
    closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try {
      const raw = readFileSync(lock, 'utf8').trim().split('\n');
      const pid = Number(raw[0]);
      const at = Number(raw[1]) || statSync(lock).mtimeMs;
      if ((pid && !isPidAlive(pid)) || (Date.now() - at > LOCK_STALE_MS)) {
        try { unlinkSync(lock); } catch {}
        return false;
      }
    } catch {}
    return false;
  }
}

function withBudgetLock(ledgerPath, fn, { waitMs = 15000 } = {}) {
  if (!ledgerPath) return fn();
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lock = `${ledgerPath}.lock`;
  const t0 = Date.now();
  while (!tryAcquireLock(lock)) {
    if (Date.now() - t0 > waitMs) throw new Error(`budget lock timeout on ${lock}`);
    syncSleep(20 + Math.floor(Math.random() * 40));
  }
  try { return fn(); }
  finally { try { unlinkSync(lock); } catch {} }
}

async function withBudgetLockAsync(ledgerPath, fn, { waitMs = 15000 } = {}) {
  if (!ledgerPath) return fn();
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lock = `${ledgerPath}.lock`;
  const t0 = Date.now();
  while (!tryAcquireLock(lock)) {
    if (Date.now() - t0 > waitMs) throw new Error(`budget lock timeout on ${lock}`);
    await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
  }
  // fn must be synchronous so no microtask yield occurs while the lock file is held.
  try { return fn(); }
  finally { try { unlinkSync(lock); } catch {} }
}

function appendEntriesAndUpdateSummary(ledgerPath, entries) {
  const list = (Array.isArray(entries) ? entries : entries ? [entries] : []).filter(Boolean);
  if (!list.length) return;
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const todayUtc = new Date().toISOString().slice(0, 10);
  const existingTotal = existsSync(ledgerPath) ? dailySpend(ledgerPath, todayUtc) : 0;
  const payload = list.map((e) => JSON.stringify(e)).join('\n') + '\n';
  appendFileSync(ledgerPath, payload);
  let delta = 0;
  for (const e of list) {
    if (String(e.at || '').startsWith(todayUtc)) delta += Number(e.cost || 0);
  }
  try {
    const st = statSync(ledgerPath);
    writeDailySummary(ledgerPath, todayUtc, existingTotal + delta, st.size, st.mtimeMs);
  } catch {}
}

function reservationsPath(ledgerPath) {
  return `${ledgerPath}.reservations.json`;
}

function readActiveReservations(ledgerPath) {
  const p = reservationsPath(ledgerPath);
  if (!existsSync(p)) return [];
  try {
    const rows = JSON.parse(readFileSync(p, 'utf8'));
    if (!Array.isArray(rows)) return [];
    const now = Date.now();
    return rows.filter((row) =>
      row &&
      typeof row.day === 'string' &&
      Number.isFinite(row.usd) &&
      row.usd >= 0 &&
      now - Number(row.at || 0) < RESERVATION_TTL_MS &&
      isPidAlive(Number(row.pid))
    );
  } catch {
    return [];
  }
}

function sumInflightForDay(rows, dayUtc) {
  let total = 0;
  for (const row of rows) {
    if (row.day === dayUtc) total += row.usd;
  }
  return total;
}

function writeReservations(ledgerPath, rows) {
  const p = reservationsPath(ledgerPath);
  if (!rows.length) {
    try { unlinkSync(p); } catch {}
    return;
  }
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx' });
  renameSync(tmp, p);
}

function resolveCap() {
  const rawCap = process.env.RULINGS_DAILY_CAP_USD ?? '5';
  if (rawCap === '0' || rawCap === 'off') return { enforced: false, cap: Infinity };
  if ((process.env.RULINGS_SEARCH_CALL || process.env.LAW_SEARCH_CALL) && process.env.RULINGS_ENFORCE_CAP_IN_TEST !== '1') {
    return { enforced: false, cap: Number(rawCap) };
  }
  return { enforced: true, cap: Number(rawCap) };
}

function budgetExceededError(spent, inflight, cap, ledgerPath) {
  const total = spent + inflight;
  const detail = inflight > 0 ? `$${spent.toFixed(4)} spent + $${inflight.toFixed(4)} reserved` : `$${total.toFixed(4)}`;
  const err = new Error(`daily spend cap reached (${detail} / $${cap.toFixed(2)} UTC in ${ledgerPath}; override with RULINGS_DAILY_CAP_USD)`);
  err.code = 'BUDGET_EXCEEDED';
  return err;
}

export function dailySpend(ledgerPath, dayUtc = new Date().toISOString().slice(0, 10)) {
  if (!ledgerPath || !existsSync(ledgerPath)) return 0;
  const st = statSync(ledgerPath);
  const summary = readDailySummary(ledgerPath, dayUtc);
  if (summary) {
    if (st.size === summary.size && st.mtimeMs === summary.mtimeMs) {
      return summary.totalUsd;
    }
    if (st.size > summary.size) {
      const len = st.size - summary.size;
      const buf = Buffer.allocUnsafe(len);
      const fd = openSync(ledgerPath, 'r');
      let bytesRead = 0;
      try {
        while (bytesRead < len) {
          const n = readSync(fd, buf, bytesRead, len - bytesRead, summary.size + bytesRead);
          if (n <= 0) break;
          bytesRead += n;
        }
      } finally {
        closeSync(fd);
      }
      const chunk = buf.subarray(0, bytesRead);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        const completeText = chunk.subarray(0, lastNl + 1).toString('utf8');
        const tailText = lastNl + 1 < chunk.length ? chunk.subarray(lastNl + 1).toString('utf8') : '';
        const completeTotal = summary.totalUsd + sumJsonlChunk(completeText, dayUtc);
        const fullTotal = tailText ? completeTotal + sumJsonlChunk(tailText, dayUtc) : completeTotal;
        if (lastNl + 1 === chunk.length && bytesRead === len) {
          writeDailySummary(ledgerPath, dayUtc, completeTotal, st.size, st.mtimeMs);
        } else {
          writeDailySummary(ledgerPath, dayUtc, completeTotal, summary.size + lastNl + 1, st.mtimeMs);
        }
        return fullTotal;
      }
      // Incomplete trailing line only; don't advance summary.size past it.
      const tailTotal = sumJsonlChunk(chunk.toString('utf8'), dayUtc);
      return summary.totalUsd + tailTotal;
    }
  }
  const text = readFileSync(ledgerPath, 'utf8');
  const total = sumJsonlChunk(text, dayUtc);
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (dayUtc === todayUtc) {
    // Only index up to the last complete newline so a partial trailing write isn't skipped later.
    const rawBuf = Buffer.from(text, 'utf8');
    const lastNl = rawBuf.lastIndexOf(0x0a);
    if (lastNl + 1 === rawBuf.length) {
      writeDailySummary(ledgerPath, dayUtc, total, st.size, st.mtimeMs);
    } else if (lastNl >= 0) {
      const completeTotal = sumJsonlChunk(rawBuf.subarray(0, lastNl + 1).toString('utf8'), dayUtc);
      writeDailySummary(ledgerPath, dayUtc, completeTotal, lastNl + 1, st.mtimeMs);
    }
  }
  return total;
}

export function checkBudget(ledgerPath = resolveLedgerPath()) {
  const { enforced, cap } = resolveCap();
  if (!enforced) return { ok: true, spent: 0, inflight: 0, cap };
  const dayUtc = new Date().toISOString().slice(0, 10);
  return withBudgetLock(ledgerPath, () => {
    const spent = dailySpend(ledgerPath, dayUtc);
    const active = ledgerPath ? readActiveReservations(ledgerPath) : [];
    const inflight = sumInflightForDay(active, dayUtc);
    if (Number.isFinite(cap) && spent + inflight >= cap) {
      throw budgetExceededError(spent, inflight, cap, ledgerPath);
    }
    return { ok: true, spent, inflight, cap };
  });
}

function reserveBudgetLocked(ledgerPath, est, cap, dayUtc) {
  const spent = dailySpend(ledgerPath, dayUtc);
  const active = readActiveReservations(ledgerPath);
  const inflight = sumInflightForDay(active, dayUtc);
  if (Number.isFinite(cap) && (spent + inflight >= cap || (est > 0 && spent + inflight + est > cap))) {
    throw budgetExceededError(spent, inflight, cap, ledgerPath);
  }
  const id = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  active.push({ id, pid: process.pid, day: dayUtc, usd: est, at: Date.now() });
  writeReservations(ledgerPath, active);
  return { id, ledgerPath, dayUtc, usd: est };
}

function settleBudgetLocked(ledgerPath, reservation, ledgerEntries) {
  appendEntriesAndUpdateSummary(ledgerPath, ledgerEntries);
  if (reservation?.id) {
    const active = readActiveReservations(ledgerPath);
    const next = active.filter((r) => r.id !== reservation.id);
    writeReservations(ledgerPath, next);
  }
}

// Atomically reserve estimated spend under the budget lock before launching a remote API request.
// Prevents concurrent search processes from racing past the daily UTC spend cap.
export function reserveBudget(estimatedUsd = 0, ledgerPath = resolveLedgerPath()) {
  const { enforced, cap } = resolveCap();
  if (!enforced || !ledgerPath) return null;
  const est = Math.max(0, Number(estimatedUsd) || 0);
  const dayUtc = new Date().toISOString().slice(0, 10);
  return withBudgetLock(ledgerPath, () => reserveBudgetLocked(ledgerPath, est, cap, dayUtc));
}

export async function reserveBudgetAsync(estimatedUsd = 0, ledgerPath = resolveLedgerPath()) {
  const { enforced, cap } = resolveCap();
  if (!enforced || !ledgerPath) return null;
  const est = Math.max(0, Number(estimatedUsd) || 0);
  const dayUtc = new Date().toISOString().slice(0, 10);
  return withBudgetLockAsync(ledgerPath, () => reserveBudgetLocked(ledgerPath, est, cap, dayUtc));
}

// Atomically settle a reservation and append the real spend entry under the same lock so
// `spent + inflight` never drops transiently between releasing a reservation and writing the ledger.
export function settleBudget(reservation, ledgerEntry = null, ledgerPath = reservation?.ledgerPath || resolveLedgerPath()) {
  if (!ledgerPath) return;
  withBudgetLock(ledgerPath, () => settleBudgetLocked(ledgerPath, reservation, ledgerEntry));
}

export async function settleBudgetAsync(reservation, ledgerEntries = null, ledgerPath = reservation?.ledgerPath || resolveLedgerPath()) {
  if (!ledgerPath) return;
  await withBudgetLockAsync(ledgerPath, () => settleBudgetLocked(ledgerPath, reservation, ledgerEntries));
}

export function estimateJevCost(state, questions) {
  let chars = String(state || '').length;
  for (const q of Object.values(questions || {})) chars += String(q?.instructions || '').length;
  const estTokens = Math.ceil(chars / 4);
  const floor = Number(process.env.RULINGS_JEV_RESERVE_FLOOR_USD || 0);
  return Math.max(floor, estTokens * 0.042e-6);
}

let active = 0; const waiting = [];
async function slot() { if (active < CONC()) { active++; return; } await new Promise((r) => waiting.push(r)); active++; }
function release() { active--; const n = waiting.shift(); if (n) n(); }

export const ledger = { calls: 0, cost: 0, ms: 0 };
let injected = null;
async function modelCallOnce(prompt, { model = MODEL(), timeout = 180000 } = {}) {
  const callPath = process.env.RULINGS_SEARCH_CALL || process.env.LAW_SEARCH_CALL;
  if (injected === null) injected = callPath ? (await import(callPath)).default : false;
  await slot();
  const ledgerPath = resolveLedgerPath();
  const estModelUsd = Math.max(Number(process.env.RULINGS_MODEL_RESERVE_FLOOR_USD || 0.002), Math.ceil(String(prompt || '').length / 4) * 1e-6);
  let reservation = null;
  let settled = false;
  const t0 = Date.now();
  try {
    reservation = await reserveBudgetAsync(estModelUsd, ledgerPath);
    let res;
    if (injected) res = await injected(prompt, { model });
    else res = await new Promise((resolve) => {
      const dir = join(tmpdir(), 'rulings-search'); mkdirSync(dir, { recursive: true });
      const p = spawn('claude', ['-p', '--model', model, '--tools', '', '--setting-sources', 'project', '--no-session-persistence', '--strict-mcp-config', '--output-format', 'json'], { cwd: dir, env: { ...process.env, DECISIONS_NESTED: '1' } });
      let out = ''; let err = '';
      const timer = setTimeout(() => p.kill('SIGKILL'), timeout);
      p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
      p.on('close', () => {
        clearTimeout(timer);
        let env = null; try { env = JSON.parse(out); } catch {}
        const m = String(env?.result || '').match(/\{[\s\S]*\}/);
        let parsed = null; try { parsed = JSON.parse(m[0]); } catch {}
        resolve({ parsed, cost: env?.total_cost_usd || 0, error: parsed ? null : (err || String(env?.result || out)).slice(0, 300) });
      });
      p.stdin.end(prompt);
    });
    res.ms = Date.now() - t0;
    ledger.calls++; ledger.cost += res.cost || 0; ledger.ms += res.ms;
    await settleBudgetAsync(reservation, { at: new Date().toISOString(), model, cost: res.cost || 0, ms: res.ms, ok: !!res.parsed }, ledgerPath);
    settled = true;
    return res;
  } finally {
    if (reservation && !settled) await settleBudgetAsync(reservation, null, ledgerPath);
    release();
  }
}

// A call counts only when it returns the JSON key its caller expects. A failed call (usage limit,
// auth, timeout, an unparseable reply) is retried with backoff; one that still fails is returned
// with failed: true, and the caller must not treat it as "nothing found".
const RETRIES = () => Number(process.env.RULINGS_SEARCH_RETRIES ?? process.env.LAW_SEARCH_RETRIES ?? 3);
const BACKOFF = () => Number(process.env.RULINGS_SEARCH_BACKOFF_MS ?? process.env.LAW_SEARCH_BACKOFF_MS ?? 2000);
export async function modelCall(prompt, { model = MODEL(), timeout = 180000, expect = null } = {}) {
  let last = null;
  for (let attempt = 0; attempt <= RETRIES(); attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, BACKOFF() * 2 ** (attempt - 1)));
    let res;
    try { res = await modelCallOnce(prompt, { model, timeout }); }
    catch (e) {
      if (e?.code === 'BUDGET_EXCEEDED') {
        return { parsed: null, failed: true, budgetExceeded: true, error: String(e.message || e).slice(0, 300), attempts: attempt + 1 };
      }
      res = { parsed: null, error: String(e.message || e).slice(0, 300) };
    }
    const ok = res.parsed && (!expect || expect in res.parsed);
    if (ok) return { ...res, attempts: attempt + 1 };
    last = { ...res, error: res.error || (res.parsed ? `reply lacks "${expect}"` : 'unparseable reply') };
  }
  return { ...last, parsed: null, failed: true, attempts: RETRIES() + 1 };
}
export class SearchIncomplete extends Error {
  constructor(failures, partial) { super(`INCOMPLETE: ${failures.map((f) => `${f.pass} ${f.failed} of ${f.total} batches failed`).join('; ')}`); this.failures = failures; this.partial = partial; }
}
const failure = (pass, res) => ({
  pass: res.some((x) => x.budgetExceeded) ? 'budget' : pass,
  total: res.length,
  failed: res.filter((x) => x.failed).length,
  errors: [...new Set(res.filter((x) => x.failed).map((x) => x.error))].slice(0, 3),
});

export const digest = (d) => {
  const words = one(d.words, 160);
  const parts = [d.name, d.topic || '', oneHeadTail(d.statement || d.question, 600), `answer: ${words}`];
  if (d.pickedOption) {
    const picked = one(d.pickedOption, 240);
    if (picked !== words) parts.push(`picked: ${picked}`);
  }
  if (d.correctionSummary) parts.push(`correction: ${one(d.correctionSummary, 200)}`);
  return [...parts, ...partialQuoteLines(d.partials)].join(' | ');
};
export const bindingDocs = (idx) => idx.docs.filter((d) => ['binding', 'conflict', 'held'].includes(d.group));
const chunks = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const ids = (res) => (res?.parsed?.ids || []).map(String);

const FULLREAD_HEAD = `You help someone who is about to ask a decision-maker a question. Before asking, they must find EVERY earlier ruling on record that bears on the subject. Each line below is one ruling: id | topic | what was decided | answer. A ruling bears on the subject when it decides the subject or part of it, decides it differently, narrows or conditions it, or settles a point the subject depends on. The subject may be worded nothing like the rulings: judge by meaning, not by shared words. Most rulings will not bear on it; it is normal to return none.

RULINGS:
`;
export async function fullread(idx, query, { chunk = 300 } = {}) {
  const docs = bindingDocs(idx);
  const parts = chunks(docs, chunk);
  const res = await Promise.all(parts.map((p) => modelCall(`${FULLREAD_HEAD}${p.map(digest).join('\n')}\n\nSUBJECT: ${query}\n\nReply with JSON only: {"ids":["every id above that bears on the subject"]}`, { expect: 'ids' })));
  const known = new Set(docs.map((d) => d.name));
  return { ids: [...new Set(res.flatMap(ids))].filter((x) => known.has(x)), calls: res.length, failed: res.filter((r) => r.failed).length, failure: failure('full read', res) };
}

export async function expand(idx, query, { per = 12 } = {}) {
  const res = await modelCall(`Someone will search a record of standing product and team rulings by keyword. The subject below may be worded nothing like the rulings. Write 12 short alternative search phrasings that together cover every way the rulings might word it: synonyms, likely domain terms, the sub-subjects and neighbouring decisions the subject depends on.\n\nSUBJECT: ${query}\n\nReply with JSON only: {"queries":["..."]}`, { expect: 'queries' });
  const qs = [query, ...((res.parsed?.queries) || [])];
  const hits = new Map();
  for (const q of qs) for (const h of bm25(idx, q, { limit: per })) if (['binding', 'conflict', 'held'].includes(h.group)) hits.set(h.name, h);
  return { ids: [...hits.keys()], calls: 1, failed: res.failed ? 1 : 0, failure: failure('expansion', [res]), queries: qs };
}

const FAN_HEAD = (n) => `You judge relevance for someone about to ask a decision-maker a question. They need every earlier ruling on record that bears on the subject: one that decides it or part of it, decides it differently, narrows or conditions it, or settles a point it depends on. Judge by meaning; the wording may differ completely. Below ${n === 1 ? 'is one ruling' : `are ${n} rulings`} (id | topic | what was decided | answer).

`;
export async function fanout(idx, query, { batch = 25, docs = null } = {}) {
  const pool = docs || bindingDocs(idx);
  const parts = chunks(pool, batch);
  const res = await Promise.all(parts.map((p) => modelCall(batch === 1
    ? `${FAN_HEAD(1)}${digest(p[0])}\n\nSUBJECT: ${query}\n\nReply with JSON only: {"relevant":true or false,"sentence":"the words of the ruling you relied on, or empty"}`
    : `${FAN_HEAD(p.length)}${p.map(digest).join('\n')}\n\nSUBJECT: ${query}\n\nReply with JSON only: {"relevant":[{"id":"...","sentence":"the words of that ruling you relied on"}]} listing only the rulings that bear on the subject (often none).`, { expect: 'relevant' })));
  const out = [];
  res.forEach((r, i) => {
    if (batch === 1) { if (r.parsed?.relevant === true) out.push({ id: parts[i][0].name, sentence: r.parsed.sentence || '' }); return; }
    const known = new Set(parts[i].map((d) => d.name));
    for (const x of r.parsed?.relevant || []) if (known.has(String(x.id))) out.push({ id: String(x.id), sentence: x.sentence || '' });
  });
  return { ids: [...new Set(out.map((x) => x.id))], why: out, calls: res.length, failed: res.filter((r) => r.failed).length, failure: failure('batch judgment', res) };
}

// One last pass groups what was found by sub-subject. Nothing found is dropped: an id the model
// leaves out of every group lands under "Also bears on it".
export async function group(idx, query, found) {
  if (!found.length) return [];
  const byName = new Map(idx.docs.map((d) => [d.name, d]));
  const lines = found.map((id) => byName.get(id)).filter(Boolean).map(digest);
  const res = await modelCall(`Group these rulings by sub-subject for someone asking about: ${query}\nUse short plain labels (3 to 8 words). Put rulings that conflict with or narrow each other on the subject in the same group, and mark that group "conflict": true. Every id must appear in exactly one group.\n\n${lines.join('\n')}\n\nReply with JSON only: {"groups":[{"label":"...","conflict":false,"ids":["..."]}]}`, { expect: 'groups' });
  const seen = new Set(); const groups = [];
  for (const g of res.parsed?.groups || []) { const gi = (g.ids || []).map(String).filter((x) => found.includes(x) && !seen.has(x)); gi.forEach((x) => seen.add(x)); if (gi.length) groups.push({ label: String(g.label || 'Related'), conflict: g.conflict === true, ids: gi }); }
  const rest = found.filter((x) => !seen.has(x));
  if (rest.length) groups.push({ label: res.failed ? 'Ungrouped (the grouping call failed; every ruling found is listed)' : 'Also bears on it', conflict: false, ids: rest });
  return groups;
}

// ---------- Jev (TypeSafe AI): one typed probability per ruling ----------
// The subject is the request's state and each ruling is one question; batches run in parallel.
// Key lookup reads TYPESAFE_API_KEY, or macOS keychain only when explicitly opted in via RULINGS_TYPESAFE_KEYCHAIN=1.
let jevKey = null;
let jevKeyChecked = false;
function key({ allowKeychain = process.env.RULINGS_TYPESAFE_KEYCHAIN === '1' } = {}) {
  if (jevKey) return jevKey;
  if (process.env.TYPESAFE_API_KEY) return (jevKey = process.env.TYPESAFE_API_KEY);
  if (allowKeychain && process.platform === 'darwin') {
    try {
      const k = execFileSyncQuiet('security', ['find-generic-password', '-s', 'typesafe-api-key', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (k) jevKey = k;
    } catch {}
    jevKeyChecked = true;
  }
  if (!jevKey) {
    const err = new Error('Jev API key unavailable (set TYPESAFE_API_KEY)');
    err.code = 'ERR_NO_API_KEY';
    throw err;
  }
  return jevKey;
}
/** Return true if a Jev API key is available from env (or macOS keychain when opted in). */
export function hasJevKey({ allowKeychain = false } = {}) {
  if (jevKey || process.env.TYPESAFE_API_KEY) return true;
  if (process.env.RULINGS_JEV_CALL && process.env.RULINGS_GATE_ALLOW_MOCK_JEV === '1') return true;
  if (!(allowKeychain || process.env.RULINGS_TYPESAFE_KEYCHAIN === '1')) return false;
  if (jevKeyChecked) return false;
  try {
    key({ allowKeychain: true });
    return Boolean(jevKey);
  } catch {
    return false;
  }
}
export const jevLedger = { requests: 0, input_tokens: 0, ms: 0 };
let jevInjected = null;
export async function jevRequest(state, questions, { timeoutMs = 60_000, ledgerPath: optLedgerPath = undefined, preReserved = false, onLedgerEntry = null } = {}) {
  // tests (and dry runs) name a module standing in for the API: RULINGS_JEV_CALL / LAW_JEV_CALL=<path>.mjs
  const jevCallPath = process.env.RULINGS_JEV_CALL || process.env.LAW_JEV_CALL;
  if (jevInjected === null) jevInjected = jevCallPath ? (await import(jevCallPath)).default : false;
  const ledgerPath = optLedgerPath === null ? null : resolveLedgerPath(optLedgerPath);
  const reservation = preReserved ? null : await reserveBudgetAsync(estimateJevCost(state, questions), ledgerPath);
  let settled = false;
  const recordEntry = async (entry) => {
    if (preReserved) {
      if (onLedgerEntry) await onLedgerEntry(entry);
      else await appendLedgerAsync(entry, ledgerPath);
      return;
    }
    await settleBudgetAsync(reservation, entry, ledgerPath);
    settled = true;
  };
  const t0 = Date.now();
  try {
    if (jevInjected) {
      const j = await jevInjected(state, questions);
      const inTok = j?.usage?.input_tokens || 0;
      jevLedger.requests++; jevLedger.input_tokens += inTok; jevLedger.ms += Date.now() - t0;
      await recordEntry({ at: new Date().toISOString(), model: 'jev', status: 200, input_tokens: inTok, cost: inTok * 0.042e-6, ms: Date.now() - t0 });
      return j;
    }
    let apiKey = key();
    for (let attempt = 0; ; attempt++) {
      let res;
      try { res = await fetch('https://api.typesafe.ai/v1/systemone', { method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'jev-latest', state, questions }) }); }
      catch (e) { if (attempt < 4) { await new Promise((r) => setTimeout(r, BACKOFF() * 2 ** attempt)); continue; } throw new Error(`jev: ${e.message}`); }
      if (res.status === 429 && attempt < 5) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
      const j = await res.json().catch(() => null);
      const inTok = j?.usage?.input_tokens || 0;
      jevLedger.requests++; jevLedger.input_tokens += inTok; jevLedger.ms += Date.now() - t0;
      const entry = { at: new Date().toISOString(), model: 'jev', status: res.status, input_tokens: inTok, cost: inTok * 0.042e-6, ms: Date.now() - t0 };
      if (!res.ok) {
        if (preReserved && onLedgerEntry) await onLedgerEntry(entry);
        else await appendLedgerAsync(entry, ledgerPath);
        if (res.status === 401) {
          jevKey = null;
          jevKeyChecked = false;
          try { apiKey = key(); } catch {}
        }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, BACKOFF() * 2 ** attempt)); continue; }
        throw new Error(`jev: HTTP ${res.status}`);
      }
      await recordEntry(entry);
      return j;
    }
  } finally {
    if (reservation && !settled) await settleBudgetAsync(reservation, null, ledgerPath);
  }
}
const JEV_Q = (d) => `This ruling bears on the subject described in the state (it decides the subject or part of it, decides it differently, narrows it, or settles a point the subject depends on): ${digest(d)}`;
// Returns every binding ruling with its probability plus batch-level integrity metadata.
export async function jevScoresChecked(idx, query, { perRequest = 250, docs = null, question = JEV_Q, state = `Subject someone is about to ask a decision-maker about: ${query}`, ledgerPath: optLedgerPath = undefined } = {}) {
  const pool = docs || bindingDocs(idx);
  const parts = chunks(pool, perRequest);
  if (!parts.length) {
    return { scores: [], failure: { pass: 'jev', total: 0, failed: 0, errors: [] }, usage: { calls: 0, inputTokens: 0, cost: 0 } };
  }
  const partQuestions = parts.map((p) => Object.fromEntries(p.map((d, i) => [`q${i}`, { type: 'noul', instructions: question(d) }])));
  const ledgerPath = optLedgerPath === null ? null : resolveLedgerPath(optLedgerPath);
  const totalEst = partQuestions.reduce((sum, qs) => sum + estimateJevCost(state, qs), 0);
  let reservation = null;
  try {
    reservation = await reserveBudgetAsync(totalEst, ledgerPath);
  } catch (error) {
    const budgetHit = error?.code === 'BUDGET_EXCEEDED';
    return {
      scores: [],
      failure: { pass: budgetHit ? 'budget' : 'jev', total: parts.length, failed: parts.length, errors: [String(error.message || error).slice(0, 200)] },
      usage: { calls: 0, inputTokens: 0, cost: 0 },
    };
  }
  let reqCount = 0;
  let inputTokens = 0;
  let costUsd = 0;
  const batchErrors = [];
  let failedBatches = 0;
  let budgetHit = false;
  const recordBatchEntry = async (entry) => {
    reqCount++;
    inputTokens += entry.input_tokens || 0;
    costUsd += entry.cost || 0;
    try {
      await appendLedgerAsync(entry, ledgerPath);
    } catch (error) {
      failedBatches++;
      batchErrors.push(String(error.message || error).slice(0, 200));
    }
  };
  let out;
  try {
    out = await Promise.all(parts.map(async (p, partIdx) => {
      const qs = partQuestions[partIdx];
      let j;
      try { j = await jevRequest(state, qs, { ledgerPath, preReserved: true, onLedgerEntry: recordBatchEntry }); }
      catch (error) {
        failedBatches++;
        if (error?.code === 'BUDGET_EXCEEDED') budgetHit = true;
        batchErrors.push(String(error.message || error).slice(0, 200));
        return [];
      }
      const answers = j?.answers;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
        failedBatches++;
        batchErrors.push('jev reply missing answers object');
        return [];
      }
      const rows = [];
      let batchMissing = 0;
      for (let i = 0; i < p.length; i++) {
        const raw = answers[`q${i}`]?.noul;
        const n = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : NaN;
        if (!Number.isFinite(n)) {
          batchMissing++;
          continue;
        }
        rows.push({ id: p[i].name, p: n });
      }
      if (batchMissing > 0) {
        failedBatches++;
        batchErrors.push(`jev reply missing ${batchMissing} of ${p.length} scores`);
      }
      return rows;
    }));
  } finally {
    try {
      await settleBudgetAsync(reservation, null, ledgerPath);
    } catch (error) {
      failedBatches++;
      batchErrors.push(String(error.message || error).slice(0, 200));
    }
  }
  return {
    scores: out.flat(),
    failure: { pass: budgetHit ? 'budget' : 'jev', total: parts.length, failed: failedBatches, errors: [...new Set(batchErrors)].slice(0, 3) },
    usage: { calls: reqCount, inputTokens, cost: costUsd },
  };
}
export async function jevScores(idx, query, opts = {}) {
  const res = await jevScoresChecked(idx, query, opts);
  if (res.failure.failed) throw new Error(res.failure.errors.join('; ') || 'jev scoring incomplete');
  return res.scores;
}
// The inverse framing, for a sample: the ruling is the state, the subject is the one question.
export async function jevInverse(idx, query, docs) {
  return Promise.all(docs.map(async (d) => {
    const j = await jevRequest(`A ruling on record: ${digest(d)}`, { q: { type: 'noul', instructions: `This ruling bears on this subject (decides it or part of it, decides it differently, narrows it, or settles a point it depends on): ${query}` } });
    return { id: d.name, p: Number(j?.answers?.q?.noul ?? 0) };
  }));
}
export async function jev(idx, query, { threshold = 0.5, band = null, batch = 25 } = {}) {
  const { scores, failure: jevFailure, usage } = await jevScoresChecked(idx, query);
  let ids = scores.filter((s) => s.p >= threshold).map((s) => s.id);
  let second = 0;
  let fanFailure = null;
  if (band) {
    // the uncertain band goes to the small model, judged in batches as in fanout
    const byName = new Map(idx.docs.map((d) => [d.name, d]));
    const unsure = scores.filter((s) => s.p >= band[0] && s.p < band[1]).map((s) => byName.get(s.id));
    const sure = scores.filter((s) => s.p >= band[1]).map((s) => s.id);
    const f = unsure.length ? await fanout(idx, query, { batch, docs: unsure }) : { ids: [], calls: 0, failure: { failed: 0, total: 0, errors: [] } };
    ids = [...new Set([...sure, ...f.ids])]; second = f.calls;
    if (f.failure?.failed) fanFailure = f.failure;
  }
  const fail = jevFailure.failed
    ? jevFailure
    : (fanFailure || { pass: 'jev band check', total: 1, failed: 0, errors: [] });
  return { ids, scores, calls: second, failure: fail, usage };
}
// Jev-first: every binding ruling Jev scores at or above the threshold, sorted highest-first for confirmation.
export async function jevFlag(idx, query, { threshold = 0.3 } = {}) {
  const { scores, failure, usage } = await jevScoresChecked(idx, query);
  const kept = scores.filter((x) => x.p >= threshold).sort((a, b) => b.p - a.p);
  return { ids: kept.map((x) => x.id), scores, calls: 0, failure, usage };
}

export async function rankCandidates(idx, query, docs, ledgerPath, { evidenceTopN = Number(process.env.RULINGS_EVIDENCE_TOP_N || 32) } = {}) {
  const zeroUsage = () => ({ calls: 0, inputTokens: 0, cost: 0 });
  const addUsage = (a, b) => ({
    calls: (a?.calls || 0) + (b?.calls || 0),
    inputTokens: (a?.inputTokens || 0) + (b?.inputTokens || 0),
    cost: (a?.cost || 0) + (b?.cost || 0),
  });
  const judge = async (pass, pool, prompt) => {
    if (!pool.length) return { values: new Map(), usage: zeroUsage() };
    try { checkBudget(ledgerPath); }
    catch (e) { return { failure: { pass: 'budget', failed: 1, total: 1, errors: [e.message] }, usage: zeroUsage() }; }
    const { scores, failure, usage } = await jevScoresChecked(idx, query, {
      docs: pool, perRequest: 150, state: `Question being researched: ${query}`,
      question: (doc) => prompt + digest(doc),
    });
    if (failure.failed) return { failure: { ...failure, pass: failure.pass === 'budget' ? 'budget' : pass }, usage };
    return { values: new Map(scores.map(({ id, p }) => [id, p])), usage };
  };
  const omission = await judge('omission', docs, 'Would omitting this ruling leave out a concrete answer, constraint, exception, or required step for this specific question? A shared topic alone is not enough. Ruling: ');
  if (omission.failure) return omission;
  const ranked = [...docs].sort((a, b) => omission.values.get(b.name) - omission.values.get(a.name));
  const top = ranked.slice(0, Math.max(1, evidenceTopN));
  const evidence = await judge('evidence', top, 'Does this decision actually answer the question or explicitly settle a necessary part of the answer? Require the same actor, action and circumstances, allowing paraphrases. Reject topic overlap and similar language about a different situation. Decision: ');
  if (evidence.failure) return evidence;
  const combined = (doc) => omission.values.get(doc.name) + evidence.values.get(doc.name);
  top.sort((a, b) => combined(b) - combined(a));
  return { ids: [...top, ...ranked.slice(top.length)].map((doc) => doc.name), evidence: evidence.values, omission: omission.values, usage: addUsage(omission.usage, evidence.usage) };
}

// Hybrid Stage-1 + Stage-2 reranker over the Stage-0 candidate pool:
//   Pass 1 (relevance): Jev relevance score over Stage-0 binding + held docs (same pool, 0 extra tokens)
//   Pass 2 (evidence):  Jev strict evidence score over the top 150 binding docs by relevance (1 Jev call),
//                       sorted by evidence descending with relevance as tie-breaker
// When `parallelPasses` is true (RULINGS_JEV_PARALLEL=1), Pass 1 and Pass 2 run concurrently in 1 round-trip
// and Pass 2 results are filtered back to the exact top-`evidenceTopN` by relevance for bit-identical output.
function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || val === false || val === true) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

const EVIDENCE_Q = (doc) => 'Does this decision actually answer the question or explicitly settle a necessary part of the answer? Require the same actor, action and circumstances, allowing paraphrases. Reject topic overlap and similar language about a different situation. Decision: ' + digest(doc);

export async function rankHybridCandidates(idx, query, docs, ledgerPath, {
  evidenceTopN: rawTopN = process.env.RULINGS_EVIDENCE_TOP_N,
  heldDocs = [],
  heldThreshold: rawHeld = process.env.RULINGS_JEV_T ?? process.env.LAW_JEV_T,
  perRequest: rawPerRequest = process.env.RULINGS_JEV_PER_REQUEST,
  parallelPasses: rawParallel = process.env.RULINGS_JEV_PARALLEL,
} = {}) {
  const nTop = rawTopN !== undefined && String(rawTopN).trim() !== '' ? Number(rawTopN) : NaN;
  const evidenceTopN = Number.isFinite(nTop) ? nTop : 150;
  const nHeld = rawHeld !== undefined && String(rawHeld).trim() !== '' ? Number(rawHeld) : NaN;
  const heldThreshold = Number.isFinite(nHeld) ? nHeld : 0.3;
  const perRequest = Math.min(500, parsePositiveInt(rawPerRequest, 200));
  const parallelPasses = rawParallel === true || rawParallel === '1' || rawParallel === 'true';
  const pool = [...docs, ...heldDocs];
  if (!pool.length) return { ids: [], evidence: new Map(), relevance: new Map(), heldIds: [], usage: { calls: 0, inputTokens: 0, cost: 0 } };
  const addUsage = (a, b) => ({
    calls: (a?.calls || 0) + (b?.calls || 0),
    inputTokens: (a?.inputTokens || 0) + (b?.inputTokens || 0),
    cost: (a?.cost || 0) + (b?.cost || 0),
  });

  const relOpts = {
    docs: pool,
    perRequest,
    ledgerPath,
    state: `Subject someone is about to ask a decision-maker about: ${query}`,
    question: JEV_Q,
  };
  const evOptsFor = (evDocs) => ({
    docs: evDocs,
    perRequest,
    ledgerPath,
    state: `Question being researched: ${query}`,
    question: EVIDENCE_Q,
  });

  if (parallelPasses && docs.length) {
    const [relRes, evRes] = await Promise.all([
      jevScoresChecked(idx, query, relOpts),
      jevScoresChecked(idx, query, evOptsFor(docs)),
    ]);
    if (relRes.failure.failed) return { failure: { ...relRes.failure, pass: relRes.failure.pass === 'budget' ? 'budget' : 'relevance' }, usage: addUsage(relRes.usage, evRes.usage) };
    if (evRes.failure.failed) return { failure: { ...evRes.failure, pass: evRes.failure.pass === 'budget' ? 'budget' : 'evidence' }, usage: addUsage(relRes.usage, evRes.usage) };
    const relevance = new Map(relRes.scores.map(({ id, p }) => [id, p]));
    const heldIds = heldDocs
      .filter((d) => (relevance.get(d.name) ?? 0) >= heldThreshold)
      .sort((a, b) => (relevance.get(b.name) ?? 0) - (relevance.get(a.name) ?? 0))
      .map((d) => d.name);
    const ranked = [...docs].sort((a, b) => (relevance.get(b.name) ?? 0) - (relevance.get(a.name) ?? 0));
    const top = ranked.slice(0, Math.max(1, evidenceTopN));
    const allEvidence = new Map(evRes.scores.map(({ id, p }) => [id, p]));
    const evidence = new Map();
    for (const d of top) {
      if (allEvidence.has(d.name)) evidence.set(d.name, allEvidence.get(d.name));
    }
    top.sort((a, b) => ((evidence.get(b.name) ?? 0) - (evidence.get(a.name) ?? 0)) || ((relevance.get(b.name) ?? 0) - (relevance.get(a.name) ?? 0)));
    return { ids: [...top, ...ranked.slice(top.length)].map((doc) => doc.name), evidence, relevance, heldIds, usage: addUsage(relRes.usage, evRes.usage) };
  }

  const relRes = await jevScoresChecked(idx, query, relOpts);
  if (relRes.failure.failed) return { failure: { ...relRes.failure, pass: relRes.failure.pass === 'budget' ? 'budget' : 'relevance' }, usage: relRes.usage };
  const relevance = new Map(relRes.scores.map(({ id, p }) => [id, p]));
  const heldIds = heldDocs
    .filter((d) => (relevance.get(d.name) ?? 0) >= heldThreshold)
    .sort((a, b) => (relevance.get(b.name) ?? 0) - (relevance.get(a.name) ?? 0))
    .map((d) => d.name);

  if (!docs.length) return { ids: [], evidence: new Map(), relevance, heldIds, usage: relRes.usage };

  const ranked = [...docs].sort((a, b) => (relevance.get(b.name) ?? 0) - (relevance.get(a.name) ?? 0));
  const top = ranked.slice(0, Math.max(1, evidenceTopN));

  const evRes = await jevScoresChecked(idx, query, evOptsFor(top));
  if (evRes.failure.failed) return { failure: { ...evRes.failure, pass: evRes.failure.pass === 'budget' ? 'budget' : 'evidence' }, usage: addUsage(relRes.usage, evRes.usage) };
  const evidence = new Map(evRes.scores.map(({ id, p }) => [id, p]));
  top.sort((a, b) => ((evidence.get(b.name) ?? 0) - (evidence.get(a.name) ?? 0)) || ((relevance.get(b.name) ?? 0) - (relevance.get(a.name) ?? 0)));
  return { ids: [...top, ...ranked.slice(top.length)].map((doc) => doc.name), evidence, relevance, heldIds, usage: addUsage(relRes.usage, evRes.usage) };
}

// ---------- confirmation: one line per kept ruling saying what it decides about the subject ----------
const CONFIRM_HEAD = `Someone is about to ask a decision-maker about the subject below. For each candidate ruling, decide whether it actually decides something about this subject (the subject itself, a part of it, a condition on it, or a point it depends on). If it does, write ONE plain line saying what it decides about the subject. If it does not, reject it. Judge by meaning, not shared words.`;
export async function confirm(idx, query, ids, { batch = 16 } = {}) {
  const byName = new Map(idx.docs.map((d) => [d.name, d]));
  const docs = ids.map((x) => byName.get(x)).filter(Boolean);
  const parts = chunks(docs, batch);
  const line = (d) => {
    const words = one(d.words, 200);
    const partsOut = [d.name, `decided: ${one(d.statement || '', 220)}`, `answer: ${words}`, `question answered: ${oneHeadTail(d.question, 600)}`];
    if (d.pickedOption) {
      const picked = one(d.pickedOption, 240);
      if (picked !== words) partsOut.push(`picked option: ${picked}`);
    }
    if (d.correctionSummary) partsOut.push(`correction: ${one(d.correctionSummary, 200)}`);
    return [...partsOut, ...partialQuoteLines(d.partials)].join(' | ');
  };
  // lenient (the default): reject only what is clearly about something else
  const strict = (process.env.RULINGS_CONFIRM_STRICT || process.env.LAW_CONFIRM_STRICT) === '1';
  const head = CONFIRM_HEAD + (strict ? '' : ' Keep a ruling when it plausibly bears on the subject or on a part of it (an asker would want to see it); reject only rulings clearly about something else.');
  const res = await Promise.all(parts.map((p) => modelCall(`${head}\n\nSUBJECT: ${query}\n\nCANDIDATES:\n${p.map(line).join('\n')}\n\nAlso grade each kept ruling: "direct" when it decides this subject itself (an asker could quote it as the answer), "related" when it only bears on it (a part, a condition, a neighbouring point it depends on).\n\nReply with JSON only: {"results":[{"id":"...","decides":"one line, or null to reject","grade":"direct or related"}]}`, { expect: 'results' })));
  const kept = [];
  res.forEach((r, i) => {
    const known = new Set(parts[i].map((d) => d.name));
    for (const x of r.parsed?.results || []) if (known.has(String(x.id)) && x.decides && String(x.decides).trim() && !/^(null|reject)/i.test(String(x.decides).trim())) kept.push({ id: String(x.id), decides: String(x.decides).trim(), grade: /^direct/i.test(String(x.grade || '')) ? 'direct' : 'related' });
  });
  return { kept, calls: res.length, failed: res.filter((r) => r.failed).length, failure: failure('confirmation', res) };
}
