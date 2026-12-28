// Auto-starting, idle-timeout local Unix-socket search worker (Tier 2).
// Keeps one warm index, one incremental Float32 embedding store, one ONNX pipeline,
// and warm HTTP keep-alive connections shared across CLI and MCP processes for a repo.
// Falls back silently to in-process deepSearch() on any transport, version, or env mismatch.
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from './rulings.mjs';
import * as S from './search.mjs';
import * as T from './retrieve.mjs';
import * as E from './embed.mjs';
import { isCacheEnabled, resolveExactId } from './search-cache.mjs';

export const DEFAULT_DAEMON_IDLE_MS = 30 * 60 * 1000;
const START_LOCK_STALE_MS = 15 * 1000;
const START_WAIT_MS = 3000;
const SHUTDOWN_DEADLINE_MS = 5000;
const UPGRADE_DRAIN_MS = 180 * 1000;
const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const IDLE_SOCKET_TIMEOUT_MS = 10 * 1000;
const SPAWN_FAIL_COOLDOWN_MS = 10 * 1000;
const MAX_LINE_BYTES = 1024 * 1024;
const SEARCHD_BIN = fileURLToPath(new URL('../../bin/rulings-searchd.mjs', import.meta.url));
const LIB_DIR = fileURLToPath(new URL('.', import.meta.url));
const PKG_PATH = fileURLToPath(new URL('../../package.json', import.meta.url));
const spawnFailUntil = new Map();

const SUPPORTED_APPROACHES = new Set([
  'local-hybrid',
  'jev-hybrid',
  'anthropic-hybrid',
  'openai-hybrid',
  'jev-triple',
]);

const HYBRID_APPROACHES = new Set([
  'local-hybrid',
  'jev-hybrid',
  'anthropic-hybrid',
  'openai-hybrid',
]);

const TEST_BYPASS_VARS = [
  'RULINGS_EMBED_CALL',
  'RULINGS_JEV_CALL',
  'LAW_JEV_CALL',
  'RULINGS_SEARCH_CALL',
  'LAW_SEARCH_CALL',
  'RULINGS_ANTHROPIC_CALL',
  'RULINGS_OPENAI_CALL',
  'RULINGS_EMBED_SIMULATE_MISSING_DEPS',
  'RULINGS_ENFORCE_CAP_IN_TEST',
];

const ENV_SIG_PLAIN_VARS = [
  'RULINGS_EMBED_MODEL',
  'RULINGS_EMBED_DTYPE',
  'RULINGS_MODEL_CACHE_DIR',
  'RULINGS_EMBED_THREADS',
  'RULINGS_EMBED_LOCAL_ONLY',
  'RULINGS_TYPESAFE_KEYCHAIN',
  'RULINGS_OPENAI_BASE_URL',
  'RULINGS_DAILY_CAP_USD',
  'RULINGS_ANTHROPIC_MODEL',
  'RULINGS_OPENAI_MODEL',
  'RULINGS_JEV_PER_REQUEST',
  'RULINGS_JEV_PARALLEL',
  'RULINGS_STAGE0_K',
  'RULINGS_EVIDENCE_TOP_N',
  'RULINGS_JEV_T',
  'LAW_JEV_T',
  'RULINGS_LOCAL_HELD_MIN',
  'RULINGS_LOCAL_LOW_CONFIDENCE',
  'RULINGS_SEARCH_CONFIRM',
  'LAW_SEARCH_CONFIRM',
  'RULINGS_SEARCH_CONFIRM_BATCH',
  'LAW_SEARCH_CONFIRM_BATCH',
  'RULINGS_SEARCH_MODEL',
  'LAW_SEARCH_MODEL',
  'RULINGS_SEARCH_MAX_CANDIDATES',
  'RULINGS_DAEMON_ALLOW_TEST',
  'RULINGS_EMBED_CALL',
  'RULINGS_JEV_CALL',
  'LAW_JEV_CALL',
  'RULINGS_ANTHROPIC_CALL',
  'RULINGS_OPENAI_CALL',
  'RULINGS_SEARCH_LEDGER',
  'LAW_SEARCH_LEDGER',
  'RULINGS_ENFORCE_CAP_IN_TEST',
  'RULINGS_JEV_RESERVE_FLOOR_USD',
  'RULINGS_SEARCH_RETRIES',
  'LAW_SEARCH_RETRIES',
  'RULINGS_SEARCH_BACKOFF_MS',
  'LAW_SEARCH_BACKOFF_MS',
  'RULINGS_LLM_BATCH_SIZE',
  'RULINGS_LLM_MAX_CONCURRENCY',
  'RULINGS_SEARCH_CACHE_MAX',
];

const ENV_SIG_SECRET_VARS = [
  'TYPESAFE_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
];

function hashHex(input, len = 16) {
  return createHash('sha256').update(String(input ?? '')).digest('hex').slice(0, len);
}

function isSafeOwnedDir(dir, uid) {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== uid) return false;
    if ((st.mode & 0o002) !== 0) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function validateSockDir(dir, { isOverride = false, create = false } = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  if (existsSync(dir)) {
    if (!isSafeOwnedDir(dir, uid)) return false;
    if (!isOverride) {
      try { chmodSync(dir, 0o700); } catch {}
    }
    return true;
  }
  if (!create) return false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSafeOwnedDir(dir, uid)) return false;
    if (!isOverride) {
      try { chmodSync(dir, 0o700); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultSockDir(repoHash) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  if (process.platform !== 'win32') {
    const fixedTmp = join('/tmp', `rulings-searchd-${uid}`);
    if (existsSync(fixedTmp)) {
      if (isSafeOwnedDir(fixedTmp, uid)) return fixedTmp;
    } else {
      try {
        accessSync('/tmp', constants.W_OK | constants.X_OK);
        return fixedTmp;
      } catch {}
    }
    const homeRun = join(homedir(), '.cache', 'rulings', 'run');
    if (Buffer.byteLength(join(homeRun, `${repoHash}.9999999.ffffff.sock`)) < 96) {
      if (!existsSync(homeRun) || isSafeOwnedDir(homeRun, uid)) return homeRun;
    }
  }
  return join(tmpdir(), `rulings-searchd-${uid}`);
}

export function daemonPaths(repoRoot, { sockDir = process.env.RULINGS_DAEMON_SOCK_DIR } = {}) {
  let canonical = repoRoot;
  try { canonical = realpathSync(repoRoot); } catch {}
  const repoHash = hashHex(canonical, 16);
  const isOverride = Boolean(sockDir);
  const dir = sockDir || resolveDefaultSockDir(repoHash);
  return {
    sockDir: dir,
    isOverride,
    repoRoot: canonical,
    repoHash,
    sockPath: join(dir, `${repoHash}.sock`),
    metaPath: join(dir, `${repoHash}.json`),
    lockPath: join(dir, `${repoHash}.start.lock`),
  };
}

function uniqueSockPath(sockDir, repoHash) {
  return join(sockDir, `${repoHash}.${process.pid}.${randomBytes(3).toString('hex')}.sock`);
}

function resolveMetaSock(paths, meta) {
  if (!meta || typeof meta.sockPath !== 'string' || !meta.sockPath) return null;
  if (resolve(dirname(meta.sockPath)) !== resolve(paths.sockDir)) return null;
  const base = basename(meta.sockPath);
  if (!base.startsWith(`${paths.repoHash}.`) || !base.endsWith('.sock')) return null;
  try {
    const st = lstatSync(meta.sockPath);
    if (!st.isSocket() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    return meta.sockPath;
  } catch {
    return null;
  }
}

export function codeStamp() {
  const hash = createHash('sha256');
  try {
    hash.update(readFileSync(PKG_PATH));
  } catch {
    hash.update('pkg:missing');
  }
  const files = [
    'search.mjs',
    'retrieve.mjs',
    'embed.mjs',
    'rerankers.mjs',
    'search-cache.mjs',
    'search-daemon.mjs',
    'providers.mjs',
    'record.mjs',
    'partials.mjs',
    'relevance.mjs',
    'config.mjs',
    'rulings.mjs',
  ];
  for (const name of files) {
    hash.update(`\0${name}\0`);
    try {
      hash.update(readFileSync(join(LIB_DIR, name)));
    } catch {
      hash.update('missing');
    }
  }
  return hash.digest('hex').slice(0, 16);
}

export function envSig(env = process.env) {
  const payload = {};
  for (const k of ENV_SIG_PLAIN_VARS) {
    payload[k] = env[k] ?? '';
  }
  for (const k of ENV_SIG_SECRET_VARS) {
    payload[`hash:${k}`] = env[k] ? hashHex(env[k], 32) : '';
  }
  return hashHex(JSON.stringify(payload), 32);
}

export function shouldUseDaemon(approach, env = process.env) {
  if (process.platform === 'win32') return false;
  const flag = String(env.RULINGS_SEARCH_DAEMON ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'off' || flag === 'false') return false;
  if (!SUPPORTED_APPROACHES.has(approach)) return false;
  if (env.RULINGS_DAEMON_ALLOW_TEST !== '1') {
    for (const k of TEST_BYPASS_VARS) {
      if (env[k]) return false;
    }
  }
  return true;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

function ensureSockDir(dir, { isOverride = false } = {}) {
  return validateSockDir(dir, { isOverride, create: true });
}

function safeUnlink(p) {
  try { unlinkSync(p); } catch {}
}

function writeJsonAtomic(p, obj) {
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600, flag: 'wx' });
  try {
    renameSync(tmp, p);
  } catch {
    safeUnlink(tmp);
  }
}

function readMeta(metaPath) {
  if (!existsSync(metaPath)) return null;
  try { return JSON.parse(readFileSync(metaPath, 'utf8')); }
  catch { return null; }
}

function sweepDeadSockets(sockDir, repoHash) {
  try {
    const prefix = `${repoHash}.`;
    for (const name of readdirSync(sockDir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.sock')) continue;
      const parts = name.slice(prefix.length, -5).split('.');
      const pid = parts.length >= 1 && /^\d+$/.test(parts[0]) ? Number(parts[0]) : 0;
      if (pid && !isPidAlive(pid)) {
        safeUnlink(join(sockDir, name));
      }
    }
  } catch {}
}

function tryAcquireStartLock(lockPath, retried = false) {
  try {
    const fd = openSync(lockPath, 'wx');
    writeSync(fd, `${process.pid}\n${Date.now()}\n`);
    closeSync(fd);
    return 'acquired';
  } catch (e) {
    if (e.code !== 'EEXIST') return 'denied';
    let removedStale = false;
    try {
      const raw = readFileSync(lockPath, 'utf8').trim().split('\n');
      const pid = Number(raw[0]);
      const at = Number(raw[1]) || statSync(lockPath).mtimeMs;
      if ((pid && !isPidAlive(pid)) || Date.now() - at > START_LOCK_STALE_MS) {
        safeUnlink(lockPath);
        removedStale = true;
      }
    } catch {}
    if (removedStale && !retried) {
      return tryAcquireStartLock(lockPath, true);
    }
    return 'busy';
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function requestDaemon(sockPath, payload, { timeoutMs = 120_000, expectStream = false } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let accepted = false;
    let buf = '';
    const sock = createConnection(sockPath);
    let timer = null;
    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const err = new Error('daemon request timeout');
        err.code = 'DAEMON_TIMEOUT';
        err.accepted = accepted;
        finish(err);
      }, timeoutMs);
      timer.unref?.();
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) {
        if (err && typeof err === 'object' && err.accepted === undefined) err.accepted = accepted;
        reject(err);
      } else {
        resolve(val);
      }
    };
    resetTimer();
    sock.setEncoding('utf8');
    sock.on('error', (err) => finish(err));
    sock.on('connect', () => {
      sock.write(JSON.stringify(payload) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          finish(err);
          return;
        }
        if (expectStream && msg?.type === 'accepted') {
          accepted = true;
          resetTimer();
          continue;
        }
        if (expectStream && msg?.type === 'heartbeat') {
          resetTimer();
          continue;
        }
        finish(null, msg);
        return;
      }
      if (buf.length > MAX_LINE_BYTES * 8) {
        finish(new Error('daemon response too large'));
      }
    });
    sock.on('end', () => {
      if (!settled) {
        const line = buf.trim();
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (!expectStream || (msg?.type !== 'accepted' && msg?.type !== 'heartbeat')) {
              finish(null, msg);
              return;
            }
          } catch {}
        }
        const err = new Error('daemon closed connection unexpectedly');
        err.accepted = accepted;
        finish(err);
      }
    });
  });
}

function parseIdleMs(val, fallback = DEFAULT_DAEMON_IDLE_MS) {
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createSearchDaemonServer({
  repoRoot,
  sockDir = undefined,
  sockPath = undefined,
  metaPath = undefined,
  idleMs: rawIdleMs = undefined,
  shutdownDeadlineMs = SHUTDOWN_DEADLINE_MS,
  upgradeDrainMs = UPGRADE_DRAIN_MS,
  onExit = null,
} = {}) {
  const idleMs = rawIdleMs !== undefined ? rawIdleMs : parseIdleMs(process.env.RULINGS_DAEMON_IDLE_MS);
  const paths = daemonPaths(repoRoot, { sockDir });
  const finalSock = sockPath || uniqueSockPath(paths.sockDir, paths.repoHash);
  const finalMeta = metaPath || paths.metaPath;
  const r = L.repo(paths.repoRoot);
  const stamp = codeStamp();
  const sig = envSig(process.env);

  let warmIdx = null;
  let syncedIdx = null;
  const embedStoreRef = { current: null };
  let embedSyncPromise = null;
  let inFlight = 0;
  let idleTimer = null;
  let closing = false;
  let cleaned = false;
  let bound = false;
  const activeSockets = new Set();

  const cleanupFiles = () => {
    if (cleaned) return;
    cleaned = true;
    if (bound) safeUnlink(finalSock);
    const meta = readMeta(finalMeta);
    if (meta && meta.pid === process.pid && meta.sockPath === finalSock) {
      safeUnlink(finalMeta);
    }
  };

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleExit() {
    clearIdleTimer();
    if (closing || inFlight > 0 || idleMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!closing && inFlight === 0) {
        void shutdown();
      }
    }, idleMs);
    idleTimer.unref?.();
  }

  function ensureFreshIndex() {
    // Always stat files via loadIndex so in-place edits and nested dirs are caught,
    // while unchanged records avoid JSON reloads and file reparses.
    const nextIdx = S.loadIndex(r, { current: warmIdx });
    warmIdx = nextIdx;
    return nextIdx;
  }

  async function ensureFreshStore(idx) {
    while (embedSyncPromise) {
      try { await embedSyncPromise; } catch {}
      if (syncedIdx === idx && embedStoreRef.current) return embedStoreRef.current;
    }
    if (syncedIdx === idx && embedStoreRef.current) return embedStoreRef.current;
    const targetIdx = idx;
    const eligible = T.bindingDocs(targetIdx);
    const p = E.syncEmbeddings(eligible, {
      cacheDir: r.cache,
      existingStore: embedStoreRef.current,
    }).then((nextStore) => {
      embedStoreRef.current = nextStore;
      syncedIdx = targetIdx;
      return nextStore;
    });
    embedSyncPromise = p;
    p.finally(() => {
      if (embedSyncPromise === p) embedSyncPromise = null;
    }).catch(() => {});
    return p;
  }

  async function warmInBackground() {
    try {
      const idx = ensureFreshIndex();
      await ensureFreshStore(idx);
    } catch {}
  }

  const server = createServer((socket) => {
    let buf = '';
    let handled = false;
    let clientClosed = false;
    socket._handling = false;
    activeSockets.add(socket);
    socket.setEncoding('utf8');
    socket.setTimeout(IDLE_SOCKET_TIMEOUT_MS, () => {
      if (!socket._handling) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clientClosed = true;
      activeSockets.delete(socket);
    });

    const writeLine = (obj) => {
      if (clientClosed || socket.destroyed) return false;
      try { socket.write(JSON.stringify(obj) + '\n'); return true; }
      catch { return false; }
    };
    const send = (obj) => {
      try { socket.end(JSON.stringify(obj) + '\n'); } catch {}
    };

    socket.on('data', (chunk) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > MAX_LINE_BYTES) {
        handled = true;
        socket.setTimeout(0);
        send({ ok: false, error: 'request too large' });
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      socket._handling = true;
      socket.setTimeout(0);
      const rawLine = buf.slice(0, nl).trim();
      let req;
      try { req = JSON.parse(rawLine); }
      catch {
        send({ ok: false, error: 'invalid json' });
        return;
      }
      if (!req || typeof req !== 'object' || Array.isArray(req)) {
        send({ ok: false, error: 'invalid request' });
        return;
      }

      void (async () => {
        try {
          if (req.op === 'ping') {
            send({
              ok: true,
              pid: process.pid,
              sockPath: finalSock,
              repoRoot: r.root,
              codeStamp: stamp,
              envSig: sig,
              inFlight,
              hasIndex: warmIdx !== null,
              hasStore: embedStoreRef.current !== null,
            });
            return;
          }
          if (req.op === 'shutdown') {
            send({ ok: true, pid: process.pid });
            setImmediate(() => { void shutdown({ drainMs: upgradeDrainMs }); });
            return;
          }
          if (closing) {
            send({ ok: false, code: 'CLOSING', error: 'daemon shutting down' });
            return;
          }
          if (req.codeStamp && req.codeStamp !== stamp) {
            send({ ok: false, code: 'CODE_MISMATCH', error: 'daemon code version mismatch' });
            return;
          }
          if (req.envSig && req.envSig !== sig) {
            send({ ok: false, code: 'ENV_MISMATCH', error: 'daemon environment mismatch' });
            return;
          }
          if (req.op === 'warm') {
            clearIdleTimer();
            inFlight++;
            send({ ok: true });
            try {
              await warmInBackground();
            } finally {
              inFlight = Math.max(0, inFlight - 1);
              if (inFlight === 0) scheduleIdleExit();
            }
            return;
          }
          if (req.op === 'search') {
            clearIdleTimer();
            inFlight++;
            writeLine({ type: 'accepted' });
            const hb = setInterval(() => {
              writeLine({ type: 'heartbeat' });
            }, HEARTBEAT_INTERVAL_MS);
            hb.unref?.();
            try {
              const idx = ensureFreshIndex();
              const reqApproach = req.opts?.approach || S.defaultApproach(r);
              if (HYBRID_APPROACHES.has(reqApproach) && !resolveExactId(idx.docs, String(req.query || ''))) {
                try { await ensureFreshStore(idx); } catch {}
              }
              if (clientClosed) return;
              const res = await S.deepSearch(r, String(req.query || ''), {
                ...(req.opts || {}),
                idx,
                embedStoreRef,
              });
              send({ type: 'result', ok: true, result: res });
            } catch (err) {
              if (err?.failures) {
                send({
                  type: 'result',
                  ok: false,
                  incomplete: {
                    message: err.message,
                    failures: err.failures,
                    partial: err.partial,
                  },
                });
              } else {
                send({ type: 'result', ok: false, code: 'APP_ERROR', error: String(err?.message || err) });
              }
            } finally {
              clearInterval(hb);
              inFlight = Math.max(0, inFlight - 1);
              if (inFlight === 0) scheduleIdleExit();
            }
            return;
          }
          send({ ok: false, error: `unknown op: ${String(req.op)}` });
        } catch (err) {
          send({ ok: false, code: 'APP_ERROR', error: String(err?.message || err) });
        }
      })();
    });
  });

  async function shutdown({ drainMs = shutdownDeadlineMs } = {}) {
    if (closing) return;
    closing = true;
    clearIdleTimer();
    const deadline = Date.now() + drainMs;
    for (const s of activeSockets) {
      if (!s._handling) {
        try { s.destroy(); } catch {}
      }
    }
    const closePromise = new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    while (inFlight > 0 && Date.now() < deadline) {
      await sleep(25);
    }
    for (const s of activeSockets) {
      try { s.destroy(); } catch {}
    }
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining > 0) {
      await Promise.race([closePromise, sleep(remaining)]);
    }
    try { await E.disposePipelineCache(); } catch {}
    cleanupFiles();
    if (onExit) onExit();
  }

  async function start() {
    if (!ensureSockDir(dirname(finalSock), { isOverride: paths.isOverride })) {
      throw new Error(`unsafe or unwritable daemon socket directory: ${dirname(finalSock)}`);
    }
    if (sockPath) safeUnlink(finalSock);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(finalSock, () => {
        server.off('error', reject);
        resolve();
      });
    });
    bound = true;
    try { chmodSync(finalSock, 0o600); } catch {}
    writeJsonAtomic(finalMeta, {
      pid: process.pid,
      sockPath: finalSock,
      repoRoot: r.root,
      codeStamp: stamp,
      envSig: sig,
      startedAt: new Date().toISOString(),
    });
    scheduleIdleExit();
    return { sockPath: finalSock, metaPath: finalMeta, pid: process.pid, codeStamp: stamp, envSig: sig };
  }

  return {
    start,
    shutdown,
    cleanupFiles,
    get sockPath() { return finalSock; },
    get inFlight() { return inFlight; },
    get hasIndex() { return warmIdx !== null; },
    get hasStore() { return embedStoreRef.current !== null; },
  };
}

async function pingDaemon(sockPath, timeoutMs = 400) {
  return requestDaemon(sockPath, { op: 'ping' }, { timeoutMs });
}

async function waitForReady(paths, { expectedPid = null, avoidPid = null, stamp, sig, shouldAbort = () => false, timeoutMs = START_WAIT_MS } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (shouldAbort()) return null;
    const meta = readMeta(paths.metaPath);
    const liveSock = resolveMetaSock(paths, meta);
    if (liveSock && meta && (!avoidPid || meta.pid !== avoidPid) && (!expectedPid || meta.pid === expectedPid)) {
      try {
        const pong = await pingDaemon(liveSock, 250);
        if (pong?.ok) {
          return { pong, sockPath: liveSock };
        }
      } catch (err) {
        if (err?.code === 'DAEMON_TIMEOUT' && isPidAlive(meta.pid) && meta.envSig === sig && meta.codeStamp === stamp) {
          return { pong: { ok: true, pid: meta.pid, envSig: meta.envSig, codeStamp: meta.codeStamp }, sockPath: liveSock };
        }
      }
    }
    await sleep(40);
  }
  return null;
}

async function checkExistingDaemon(paths, stamp, sig) {
  const meta = readMeta(paths.metaPath);
  const liveSock = resolveMetaSock(paths, meta);
  if (!liveSock || !meta) return { action: 'spawn' };
  try {
    const pong = await pingDaemon(liveSock, 350);
    if (pong?.ok) {
      if (pong.envSig !== sig) return { action: 'bypass' };
      if (pong.codeStamp === stamp) return { action: 'ready', sockPath: liveSock };
      try { await requestDaemon(liveSock, { op: 'shutdown' }, { timeoutMs: 400 }); } catch {}
      return { action: 'spawn', upgradingFrom: meta.pid };
    }
  } catch (err) {
    if (err?.code === 'DAEMON_TIMEOUT' && isPidAlive(meta.pid)) {
      // Healthy daemon is busy (e.g. synchronous ONNX load/inference); never replace it.
      if (meta.envSig !== sig) return { action: 'bypass' };
      if (meta.codeStamp === stamp) return { action: 'ready', sockPath: liveSock };
      // Different codeStamp: ask old daemon to shut down once free and start replacement on a new unique socket.
      try {
        const s = createConnection(liveSock);
        s.unref?.();
        s.on('error', () => {});
        s.on('connect', () => { try { s.end(JSON.stringify({ op: 'shutdown' }) + '\n'); } catch {} });
      } catch {}
      return { action: 'spawn', upgradingFrom: meta.pid };
    }
  }
  return { action: 'spawn' };
}

async function ensureDaemonRunning(r, paths, stamp, sig) {
  // Always validate socket dir ownership/safety BEFORE reading metadata or connecting to any socket.
  if (!ensureSockDir(paths.sockDir, { isOverride: paths.isOverride })) {
    return { status: 'bypass' };
  }

  // Fast path: already running (or busy on matching codeStamp).
  const initial = await checkExistingDaemon(paths, stamp, sig);
  if (initial.action === 'ready') return { status: 'ready', sockPath: initial.sockPath };
  if (initial.action === 'bypass') return { status: 'bypass' };

  if (process.env.RULINGS_DAEMON_ALLOW_TEST !== '1') {
    const until = spawnFailUntil.get(paths.sockDir) || 0;
    if (Date.now() < until) return { status: 'bypass' };
  }

  const lockState = tryAcquireStartLock(paths.lockPath);
  if (lockState === 'denied') return { status: 'bypass' };
  if (lockState === 'acquired') {
    try {
      // Double-check after acquiring lock so we don't duplicate a live or busy daemon.
      const recheck = await checkExistingDaemon(paths, stamp, sig);
      if (recheck.action === 'ready') return { status: 'ready', sockPath: recheck.sockPath };
      if (recheck.action === 'bypass') return { status: 'bypass' };
      const avoidPid = recheck.upgradingFrom || initial.upgradingFrom || null;

      sweepDeadSockets(paths.sockDir, paths.repoHash);

      let spawnErr = null;
      let childExited = false;
      const child = spawn(
        process.execPath,
        [SEARCHD_BIN, '--repo', r.root, '--sock-dir', paths.sockDir, '--meta', paths.metaPath],
        {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env },
        },
      );
      child.on('error', (err) => { spawnErr = err; });
      child.on('exit', () => { childExited = true; });
      child.unref();

      const ready = await waitForReady(paths, {
        expectedPid: child.pid,
        avoidPid,
        stamp,
        sig,
        shouldAbort: () => Boolean(spawnErr || childExited),
        timeoutMs: START_WAIT_MS,
      });
      if (!ready?.pong?.ok) {
        if (process.env.RULINGS_DAEMON_ALLOW_TEST !== '1') {
          spawnFailUntil.set(paths.sockDir, Date.now() + SPAWN_FAIL_COOLDOWN_MS);
        }
        return { status: 'bypass' };
      }
      spawnFailUntil.delete(paths.sockDir);
      if (ready.pong.envSig !== sig) return { status: 'bypass' };
      if (ready.pong.codeStamp !== stamp) return { status: 'bypass' };
      return { status: 'ready', sockPath: ready.sockPath };
    } catch {
      if (process.env.RULINGS_DAEMON_ALLOW_TEST !== '1') {
        spawnFailUntil.set(paths.sockDir, Date.now() + SPAWN_FAIL_COOLDOWN_MS);
      }
      return { status: 'bypass' };
    } finally {
      safeUnlink(paths.lockPath);
    }
  }

  // Another process is starting the daemon; wait briefly for it to become ready.
  const ready = await waitForReady(paths, {
    avoidPid: initial.upgradingFrom || null,
    stamp,
    sig,
    timeoutMs: START_WAIT_MS,
  });
  if (!ready?.pong?.ok || ready.pong.envSig !== sig || ready.pong.codeStamp !== stamp) {
    return { status: 'bypass' };
  }
  return { status: 'ready', sockPath: ready.sockPath };
}

export async function searchViaDaemonOrLocal(r, query, opts = {}) {
  const approach = opts.approach || S.defaultApproach(r);
  const runLocal = () => S.deepSearch(r, query, {
    ...opts,
    approach,
    idx: opts.idx ?? opts.getWarmIndex?.(),
  });

  if (!shouldUseDaemon(approach, process.env)) {
    return runLocal();
  }

  const paths = daemonPaths(r.root);
  const stamp = codeStamp();
  const sig = envSig(process.env);
  const state = await ensureDaemonRunning(r, paths, stamp, sig);
  if (state.status !== 'ready' || !state.sockPath) {
    return runLocal();
  }

  const serializableOpts = {
    approach,
    ...(opts.explicitApproach !== undefined ? { explicitApproach: opts.explicitApproach } : {}),
    ...(opts.batch !== undefined ? { batch: opts.batch } : {}),
    ...(opts.chunk !== undefined ? { chunk: opts.chunk } : {}),
    ...(opts.confirmPass !== undefined ? { confirmPass: opts.confirmPass } : {}),
    ...(opts.confirmBatch !== undefined ? { confirmBatch: opts.confirmBatch } : {}),
    ...(opts.maxCandidates !== undefined ? { maxCandidates: opts.maxCandidates } : {}),
    noCache: opts.noCache ?? !isCacheEnabled(),
    ...(opts.perRequest !== undefined ? { perRequest: opts.perRequest } : {}),
    ...(opts.parallelPasses !== undefined ? { parallelPasses: opts.parallelPasses } : {}),
  };

  let resp;
  try {
    resp = await requestDaemon(state.sockPath, {
      op: 'search',
      query,
      opts: serializableOpts,
      codeStamp: stamp,
      envSig: sig,
    }, { timeoutMs: 180_000, expectStream: true });
  } catch (err) {
    if (err?.accepted && approach !== 'local-hybrid') {
      const failures = [{
        pass: 'daemon',
        total: 1,
        failed: 1,
        errors: ['search daemon disconnected after accepting request; skipped automatic retry to avoid double billing'],
      }];
      throw new T.SearchIncomplete(failures, {
        query,
        approach,
        confirmed: false,
        candidates: 0,
        groups: [],
        held: [],
        nonBinding: [],
        ordered: [],
        heldIds: [],
        directCount: 0,
        calls: 0,
        cost: 0,
        ms: 0,
        index: { docs: 0 },
        failures,
      });
    }
    return runLocal();
  }

  if (resp?.ok) {
    return resp.result;
  }
  if (resp?.incomplete) {
    throw new T.SearchIncomplete(resp.incomplete.failures, resp.incomplete.partial);
  }
  if (resp?.code === 'APP_ERROR') {
    throw new Error(resp.error);
  }
  // MISMATCH, CLOSING, or unexpected error -> transparent in-process fallback.
  return runLocal();
}

export function notifyDaemonWarm(r) {
  if (process.platform === 'win32') return;
  const flag = String(process.env.RULINGS_SEARCH_DAEMON ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'off' || flag === 'false') return;
  const paths = daemonPaths(r.root);
  if (!validateSockDir(paths.sockDir, { isOverride: paths.isOverride, create: false })) return;
  const meta = readMeta(paths.metaPath);
  const liveSock = resolveMetaSock(paths, meta);
  if (!liveSock) return;
  try {
    const sock = createConnection(liveSock);
    sock.unref?.();
    sock.on('error', () => {});
    sock.on('connect', () => {
      try {
        sock.end(JSON.stringify({ op: 'warm', codeStamp: codeStamp(), envSig: envSig(process.env) }) + '\n');
      } catch {}
    });
  } catch {}
}
