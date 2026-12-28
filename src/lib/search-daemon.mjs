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
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
const SHUTDOWN_WAIT_MS = 1500;
const MAX_LINE_BYTES = 1024 * 1024;
const SEARCHD_BIN = fileURLToPath(new URL('../../bin/rulings-searchd.mjs', import.meta.url));
const LIB_DIR = fileURLToPath(new URL('.', import.meta.url));
const PKG_PATH = fileURLToPath(new URL('../../package.json', import.meta.url));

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
  'RULINGS_SEARCH_LEDGER',
  'LAW_SEARCH_LEDGER',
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
  'RULINGS_SEARCH_BACKOFF_MS',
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
    accessSync(dir, constants.W_OK | constants.X_OK);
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
    if (Buffer.byteLength(join(homeRun, `${repoHash}.sock`)) < 96) {
      if (!existsSync(homeRun) || isSafeOwnedDir(homeRun, uid)) return homeRun;
    }
  }
  return join(tmpdir(), `rulings-searchd-${uid}`);
}

export function daemonPaths(repoRoot, { sockDir = process.env.RULINGS_DAEMON_SOCK_DIR } = {}) {
  let canonical = repoRoot;
  try { canonical = realpathSync(repoRoot); } catch {}
  const repoHash = hashHex(canonical, 16);
  const dir = sockDir || resolveDefaultSockDir(repoHash);
  return {
    sockDir: dir,
    repoRoot: canonical,
    repoHash,
    sockPath: join(dir, `${repoHash}.sock`),
    metaPath: join(dir, `${repoHash}.json`),
    lockPath: join(dir, `${repoHash}.start.lock`),
  };
}

export function codeStamp() {
  let pkgVer = '0.0.0';
  try { pkgVer = JSON.parse(readFileSync(PKG_PATH, 'utf8')).version || '0.0.0'; } catch {}
  const files = [
    'search.mjs',
    'retrieve.mjs',
    'embed.mjs',
    'rerankers.mjs',
    'search-cache.mjs',
    'search-daemon.mjs',
  ];
  const parts = [pkgVer];
  for (const name of files) {
    try {
      const st = statSync(join(LIB_DIR, name));
      parts.push(`${name}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${name}:missing`);
    }
  }
  return hashHex(parts.join('|'), 16);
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

function ensureSockDir(dir) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  if (existsSync(dir)) {
    if (!isSafeOwnedDir(dir, uid)) return false;
    try { chmodSync(dir, 0o700); } catch {}
    return true;
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSafeOwnedDir(dir, uid)) return false;
    try { chmodSync(dir, 0o700); } catch {}
    return true;
  } catch {
    return false;
  }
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

function tryAcquireStartLock(lockPath) {
  try {
    const fd = openSync(lockPath, 'wx');
    writeSync(fd, `${process.pid}\n${Date.now()}\n`);
    closeSync(fd);
    return 'acquired';
  } catch (e) {
    if (e.code !== 'EEXIST') return 'denied';
    try {
      const raw = readFileSync(lockPath, 'utf8').trim().split('\n');
      const pid = Number(raw[0]);
      const at = Number(raw[1]) || statSync(lockPath).mtimeMs;
      if ((pid && !isPidAlive(pid)) || Date.now() - at > START_LOCK_STALE_MS) {
        safeUnlink(lockPath);
      }
    } catch {}
    return 'busy';
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function requestDaemon(sockPath, payload, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const sock = createConnection(sockPath);
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('daemon request timeout')), timeoutMs);
    timer.unref?.();
    sock.setEncoding('utf8');
    sock.on('error', (err) => finish(err));
    sock.on('connect', () => {
      sock.write(JSON.stringify(payload) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(err);
        }
      } else if (buf.length > MAX_LINE_BYTES * 8) {
        finish(new Error('daemon response too large'));
      }
    });
    sock.on('end', () => {
      if (!settled) {
        const line = buf.trim();
        if (line) {
          try { finish(null, JSON.parse(line)); return; } catch {}
        }
        finish(new Error('daemon closed connection unexpectedly'));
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
  sockPath,
  metaPath,
  idleMs: rawIdleMs = undefined,
  onExit = null,
} = {}) {
  const idleMs = rawIdleMs !== undefined ? rawIdleMs : parseIdleMs(process.env.RULINGS_DAEMON_IDLE_MS);
  const paths = daemonPaths(repoRoot);
  const finalSock = sockPath || paths.sockPath;
  const finalMeta = metaPath || paths.metaPath;
  const r = L.repo(paths.repoRoot);
  const gitDirs = S.resolveGitDirs(r.root);
  const stamp = codeStamp();
  const sig = envSig(process.env);

  let warmIdx = null;
  let warmFp = null;
  let syncedIdx = null;
  const embedStoreRef = { current: null };
  let embedSyncPromise = null;
  let inFlight = 0;
  let idleTimer = null;
  let closing = false;
  let cleaned = false;

  const cleanupFiles = () => {
    if (cleaned) return;
    cleaned = true;
    safeUnlink(finalSock);
    const meta = readMeta(finalMeta);
    if (!meta || meta.pid === process.pid) {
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

  function ensureFreshIndex({ force = false } = {}) {
    const fp = S.repoFingerprint(r, gitDirs);
    if (!force && warmIdx && warmFp === fp && !fp.startsWith('no-git::')) {
      return warmIdx;
    }
    const nextIdx = S.loadIndex(r, { current: warmIdx });
    warmIdx = nextIdx;
    warmFp = fp;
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
    });
    return p;
  }

  async function warmInBackground() {
    try {
      const idx = ensureFreshIndex({ force: true });
      await ensureFreshStore(idx);
    } catch {}
  }

  const server = createServer((socket) => {
    let buf = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.on('error', () => {});

    const send = (obj) => {
      try { socket.end(JSON.stringify(obj) + '\n'); } catch {}
    };

    socket.on('data', (chunk) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > MAX_LINE_BYTES) {
        handled = true;
        send({ ok: false, error: 'request too large' });
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      const rawLine = buf.slice(0, nl).trim();
      let req;
      try { req = JSON.parse(rawLine); }
      catch {
        send({ ok: false, error: 'invalid json' });
        return;
      }

      void (async () => {
        if (req.op === 'ping') {
          send({
            ok: true,
            pid: process.pid,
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
          setImmediate(() => { void shutdown(); });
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
          try {
            const idx = ensureFreshIndex();
            const reqApproach = req.opts?.approach || S.defaultApproach(r);
            if (HYBRID_APPROACHES.has(reqApproach) && !resolveExactId(idx.docs, String(req.query || ''))) {
              try { await ensureFreshStore(idx); } catch {}
            }
            const res = await S.deepSearch(r, String(req.query || ''), {
              ...(req.opts || {}),
              idx,
              embedStoreRef,
            });
            send({ ok: true, result: res });
          } catch (err) {
            if (err?.failures) {
              send({
                ok: false,
                incomplete: {
                  message: err.message,
                  failures: err.failures,
                  partial: err.partial,
                },
              });
            } else {
              send({ ok: false, code: 'APP_ERROR', error: String(err?.message || err) });
            }
          } finally {
            inFlight = Math.max(0, inFlight - 1);
            if (inFlight === 0) scheduleIdleExit();
          }
          return;
        }
        send({ ok: false, error: `unknown op: ${req.op}` });
      })();
    });
  });

  async function shutdown() {
    if (closing) return;
    closing = true;
    clearIdleTimer();
    await new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    const waitStart = Date.now();
    while (inFlight > 0 && Date.now() - waitStart < 5000) {
      await sleep(25);
    }
    try { await E.disposePipelineCache(); } catch {}
    cleanupFiles();
    if (onExit) onExit();
  }

  async function start() {
    if (!ensureSockDir(dirname(finalSock))) {
      throw new Error(`unsafe or unwritable daemon socket directory: ${dirname(finalSock)}`);
    }
    safeUnlink(finalSock);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(finalSock, () => {
        server.off('error', reject);
        resolve();
      });
    });
    try { chmodSync(finalSock, 0o600); } catch {}
    writeJsonAtomic(finalMeta, {
      pid: process.pid,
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
    get inFlight() { return inFlight; },
    get hasIndex() { return warmIdx !== null; },
    get hasStore() { return embedStoreRef.current !== null; },
  };
}

async function pingDaemon(sockPath, timeoutMs = 400) {
  return requestDaemon(sockPath, { op: 'ping' }, { timeoutMs });
}

async function waitForExit(sockPath, pid, timeoutMs = SHUTDOWN_WAIT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((!pid || !isPidAlive(pid)) && !existsSync(sockPath)) return true;
    try {
      await pingDaemon(sockPath, 150);
    } catch {
      if (!pid || !isPidAlive(pid)) return true;
    }
    await sleep(30);
  }
  return false;
}

async function waitForReady(sockPath, timeoutMs = START_WAIT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const pong = await pingDaemon(sockPath, 250);
      if (pong?.ok) return pong;
    } catch {}
    await sleep(40);
  }
  return null;
}

async function ensureDaemonRunning(r, paths, stamp, sig) {
  // Fast path: already running.
  try {
    const pong = await pingDaemon(paths.sockPath, 350);
    if (pong?.ok) {
      if (pong.envSig !== sig) return { status: 'bypass' };
      if (pong.codeStamp === stamp) return { status: 'ready' };
      try { await requestDaemon(paths.sockPath, { op: 'shutdown' }, { timeoutMs: 400 }); } catch {}
      await waitForExit(paths.sockPath, pong.pid);
    }
  } catch {}

  if (!ensureSockDir(paths.sockDir)) return { status: 'bypass' };
  const lockState = tryAcquireStartLock(paths.lockPath);
  if (lockState === 'denied') return { status: 'bypass' };
  if (lockState === 'acquired') {
    try {
      // Double-check after acquiring lock.
      try {
        const pong = await pingDaemon(paths.sockPath, 250);
        if (pong?.ok) {
          if (pong.envSig !== sig) return { status: 'bypass' };
          if (pong.codeStamp === stamp) return { status: 'ready' };
        }
      } catch {}

      const meta = readMeta(paths.metaPath);
      if (!meta || !isPidAlive(meta.pid)) {
        safeUnlink(paths.sockPath);
        safeUnlink(paths.metaPath);
      }

      const child = spawn(
        process.execPath,
        [SEARCHD_BIN, '--repo', r.root, '--sock', paths.sockPath, '--meta', paths.metaPath],
        {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env },
        },
      );
      child.unref();

      const pong = await waitForReady(paths.sockPath, START_WAIT_MS);
      if (!pong?.ok) return { status: 'bypass' };
      if (pong.envSig !== sig) return { status: 'bypass' };
      if (pong.codeStamp !== stamp) return { status: 'bypass' };
      return { status: 'ready' };
    } catch {
      return { status: 'bypass' };
    } finally {
      safeUnlink(paths.lockPath);
    }
  }

  // Another process is starting the daemon; wait briefly for it to become ready.
  const pong = await waitForReady(paths.sockPath, START_WAIT_MS);
  if (!pong?.ok || pong.envSig !== sig || pong.codeStamp !== stamp) {
    return { status: 'bypass' };
  }
  return { status: 'ready' };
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

  // In-process `ensureDaemonRunning` could see `sockPath` created by `createSearchDaemonServer` while `sockDir` came from opts.
  const paths = daemonPaths(r.root);
  const stamp = codeStamp();
  const sig = envSig(process.env);
  const state = await ensureDaemonRunning(r, paths, stamp, sig);
  if (state.status !== 'ready') {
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
    resp = await requestDaemon(paths.sockPath, {
      op: 'search',
      query,
      opts: serializableOpts,
      codeStamp: stamp,
      envSig: sig,
    }, { timeoutMs: 120_000 });
  } catch {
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
  if (!existsSync(paths.sockPath)) return;
  try {
    const sock = createConnection(paths.sockPath);
    sock.unref?.();
    sock.on('error', () => {});
    sock.on('connect', () => {
      try {
        sock.end(JSON.stringify({ op: 'warm', codeStamp: codeStamp(), envSig: envSig(process.env) }) + '\n');
      } catch {}
    });
  } catch {}
}
