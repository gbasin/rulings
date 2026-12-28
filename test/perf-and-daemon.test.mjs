import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from '../src/lib/rulings.mjs';
import * as Rec from '../src/lib/record.mjs';
import * as S from '../src/lib/search.mjs';
import * as T from '../src/lib/retrieve.mjs';
import * as C from '../src/lib/search-cache.mjs';
import {
  codeStamp,
  createSearchDaemonServer,
  daemonPaths,
  envSig,
  notifyDaemonWarm,
  searchViaDaemonOrLocal,
  shouldUseDaemon,
} from '../src/lib/search-daemon.mjs';

const CLI = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeTempRepo(t, { count = 8 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rulings-perf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'rulings'), { recursive: true });
  mkdirSync(join(root, 'proposals'), { recursive: true });
  mkdirSync(join(root, 'corrections'), { recursive: true });
  mkdirSync(join(root, 'partial-supersessions'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.cache/\n');
  for (let i = 1; i <= count; i++) {
    writeFileSync(join(root, 'rulings', `r-2026010${Math.min(9, i)}-${String(i).padStart(6, '0')}.md`), [
      '---',
      'status: in force',
      '---',
      '- format: record-v1',
      `- date: 2026-01-0${Math.min(9, i)}`,
      '- kind: typed',
      '## Words',
      '',
      `> Standing ruling number ${i} about token${i}`,
      '',
      '## The question',
      '',
      `> What is rule ${i} for optionalpha${i}?`,
      '',
      '## Options shown',
      '',
      `- optword${i}: unique option description **(picked)**`,
      '',
    ].join('\n'));
  }
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'seed');
  return root;
}

function writeDaemonStubs(root, { jevDelayMs = 20, count = 20 } = {}) {
  mkdirSync(join(root, '.cache'), { recursive: true });
  const embedStub = join(root, '.cache', 'd-embed.mjs');
  const jevStub = join(root, '.cache', 'd-jev.mjs');
  const embedLog = join(root, '.cache', 'd-embed.log');
  writeFileSync(embedStub, `
    import { appendFileSync } from 'node:fs';
    export default async (texts, { role }) => {
      appendFileSync(${JSON.stringify(embedLog)}, role + ':' + texts.length + '\\n');
      return texts.map((t) => new Float32Array([
        /special|target/i.test(t) ? 0.95 : 0.2,
        /alpha/i.test(t) ? 0.8 : 0.3,
        0.5,
        0.1,
      ]));
    };
  `);
  writeFileSync(jevStub, `
    export default async (state, qs) => {
      if (${jevDelayMs} > 0) await new Promise((r) => setTimeout(r, ${jevDelayMs}));
      if (state.endsWith('fail-jev')) throw new Error('simulated jev failure');
      return {
        usage: { input_tokens: 100 },
        answers: Object.fromEntries(Object.entries(qs).map(([k, q]) => {
          const m = q.instructions.match(/number (\\d+)/);
          const id = m ? Number(m[1]) : 0;
          return [k, { noul: id === 2 ? 0.92 : Math.min(0.85, 0.2 + (id % ${count}) * 0.02) }];
        })),
      };
    };
  `);
  return { embedStub, jevStub, embedLog };
}

function bumpTime(path, offsetMs = 3000) {
  const future = new Date(Date.now() + offsetMs);
  utimesSync(path, future, future);
}

test('incremental loadIndex matches fresh buildIndex across add, edit, correction, partial supersession, and delete', (t) => {
  const root = makeTempRepo(t, { count: 6 });
  const r = L.repo(root);

  const checkEq = (label, incIdx) => {
    const freshIdx = S.buildIndex(r);
    assert.equal(incIdx.n, freshIdx.n, `${label}: doc count`);
    assert.equal(incIdx.corrCount, freshIdx.corrCount, `${label}: corrCount`);
    assert.ok(Math.abs(incIdx.avg - freshIdx.avg) < 1e-9, `${label}: avg len (${incIdx.avg} vs ${freshIdx.avg})`);
    assert.equal(C.corpusFingerprint(incIdx), C.corpusFingerprint(freshIdx), `${label}: corpusFingerprint`);
    const incTerms = Object.keys(incIdx.post).sort();
    const freshTerms = Object.keys(freshIdx.post).sort();
    assert.deepEqual(incTerms, freshTerms, `${label}: term vocabulary`);
    for (const q of ['token1', 'optword2', 'optword3', 'newaddedword', 'corrphrase', 'survivingclause', 'token6']) {
      const bInc = S.bm25(incIdx, q, { limit: 20 }).map((x) => [x.name, x.score]);
      const bFresh = S.bm25(freshIdx, q, { limit: 20 }).map((x) => [x.name, x.score]);
      assert.deepEqual(bInc, bFresh, `${label}: bm25(${q})`);
    }
  };

  // Initial build.
  let idx = S.loadIndex(r);
  checkEq('initial', idx);

  // Unchanged fast path returns same object reference.
  const sameIdx = S.loadIndex(r, { current: idx });
  assert.equal(sameIdx, idx);

  // 1. Add a new ruling (pure append fast path).
  const newPath = join(root, 'rulings', 'r-20260110-999999.md');
  writeFileSync(newPath, '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-10\n- kind: typed\n## Words\n\n> Brand newaddedword here\n\n## The question\n\n> Added?\n');
  bumpTime(newPath, 2000);
  idx = S.loadIndex(r, { current: idx });
  checkEq('after-add', idx);

  // 2. Edit an existing ruling status + add a correction summary.
  const editId = 'r-20260102-000002';
  const editPath = join(root, 'rulings', `${editId}.md`);
  writeFileSync(editPath, readFileSync(editPath, 'utf8').replace('status: in force', `status: in force\ndisposition: Verified capture correction in corrections/${editId}.md`));
  bumpTime(editPath, 4000);
  const corrPath = join(root, 'corrections', `${editId}.md`);
  writeFileSync(corrPath, `# Correction\n\n## Search summary\n\nClarified corrphrase rule.\n`);
  bumpTime(corrPath, 4000);
  idx = S.loadIndex(r, { current: idx });
  checkEq('after-edit-and-corr', idx);

  // 3. Add a partial supersession pointing to r-20260103-000003.
  const srcId = 'r-20260101-000001';
  const repId = 'r-20260103-000003';
  const srcPath = join(root, 'rulings', `${srcId}.md`);
  writeFileSync(srcPath, readFileSync(srcPath, 'utf8').replace('status: in force', `status: superseded by ${repId}`).replace('token1', 'survivingclause token1'));
  bumpTime(srcPath, 6000);
  writeFileSync(join(root, 'partial-supersessions', `${srcId}.json`), JSON.stringify({
    replacement: repId,
    excerpts: ['survivingclause'],
  }));
  idx = S.loadIndex(r, { current: idx });
  checkEq('after-partial', idx);

  // 4. Delete a ruling file and verify removed terms (including options term optword5) disappear.
  rmSync(join(root, 'rulings', 'r-20260105-000005.md'));
  idx = S.loadIndex(r, { current: idx });
  checkEq('after-delete', idx);
  assert.deepEqual(S.bm25(idx, 'optword5'), []);
});

test('dailySpend summary cache handles O(1) hits, tail appends, truncation recovery, and UTC day rollover', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'spend.jsonl');
  const summaryPath = `${ledger}.daily.json`;
  const today = new Date().toISOString().slice(0, 10);

  // Seed yesterday + today rows.
  writeFileSync(ledger, [
    JSON.stringify({ at: '2000-01-01T12:00:00.000Z', cost: 9.99 }),
    JSON.stringify({ at: `${today}T01:00:00.000Z`, cost: 0.25 }),
  ].join('\n') + '\n');

  // First call builds summary.
  assert.equal(T.dailySpend(ledger, today), 0.25);
  assert.equal(existsSync(summaryPath), true);
  const s1 = JSON.parse(readFileSync(summaryPath, 'utf8'));
  assert.equal(s1.day, today);
  assert.equal(s1.totalUsd, 0.25);

  // Second call hits summary directly (even matching value).
  assert.equal(T.dailySpend(ledger, today), 0.25);

  // Tail append updates incrementally.
  appendFileSync(ledger, JSON.stringify({ at: `${today}T02:00:00.000Z`, cost: 0.5 }) + '\n');
  assert.ok(Math.abs(T.dailySpend(ledger, today) - 0.75) < 1e-9);

  // Different day does NOT clobber today's summary.
  assert.equal(T.dailySpend(ledger, '2000-01-01'), 9.99);
  assert.equal(JSON.parse(readFileSync(summaryPath, 'utf8')).day, today);

  // Truncation / rewrite triggers clean full rescan.
  writeFileSync(ledger, JSON.stringify({ at: `${today}T03:00:00.000Z`, cost: 0.1 }) + '\n');
  assert.ok(Math.abs(T.dailySpend(ledger, today) - 0.1) < 1e-9);

  // Rollover: stale yesterday summary is replaced cleanly.
  writeFileSync(summaryPath, JSON.stringify({ version: 1, day: '1999-12-31', totalUsd: 123, size: 1, mtimeMs: 1 }));
  assert.ok(Math.abs(T.dailySpend(ledger, today) - 0.1) < 1e-9);
  assert.equal(JSON.parse(readFileSync(summaryPath, 'utf8')).day, today);
});

test('rankHybridCandidates produces bit-identical results across perRequest 150, 200, and parallelPasses with 1 Pass-1 budget reservation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-equiv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'spend.jsonl');
  const jevStub = join(dir, 'jev-stub.mjs');
  const jevLog = join(dir, 'jev.log');
  writeFileSync(jevStub, `
    import { appendFileSync } from 'node:fs';
    export default async (state, qs) => {
      const stage = (qs.q0?.instructions || '').startsWith('Does this decision') ? 'evidence' : 'relevance';
      appendFileSync(${JSON.stringify(jevLog)}, stage + ':' + Object.keys(qs).length + '\\n');
      return {
        usage: { input_tokens: 1000 },
        answers: Object.fromEntries(Object.entries(qs).map(([k, q]) => {
          const m = q.instructions.match(/doc-(\\d+)/);
          const id = m ? Number(m[1]) : 0;
          const rel = ((id * 37) % 100) / 100;
          const ev = ((id * 73) % 100) / 100;
          return [k, { noul: stage === 'relevance' ? rel : ev }];
        })),
      };
    };
  `);

  // Run in a clean child process so jevInjected picks up our stub cleanly.
  const retrieveMod = fileURLToPath(new URL('../src/lib/retrieve.mjs', import.meta.url));
  const script = `
    import { rankHybridCandidates } from ${JSON.stringify(retrieveMod)};
    const docs = Array.from({ length: 400 }, (_, i) => ({
      name: 'doc-' + i,
      topic: 't',
      question: 'Q ' + i,
      words: 'doc-' + i,
      statement: 'S ' + i,
      partials: [],
    }));
    const heldDocs = Array.from({ length: 12 }, (_, i) => ({
      name: 'held-' + i,
      topic: 't',
      question: 'HQ ' + i,
      words: 'doc-' + (400 + i),
      statement: 'HS ' + i,
      partials: [],
    }));
    const ser = (res) => ({
      ids: res.ids,
      heldIds: res.heldIds,
      evidence: [...res.evidence.entries()].sort((a,b) => a[0].localeCompare(b[0])),
      relevance: [...res.relevance.entries()].sort((a,b) => a[0].localeCompare(b[0])),
    });
    const r150 = await rankHybridCandidates({ docs }, 'test query', docs, ${JSON.stringify(ledger)}, { heldDocs, perRequest: 150, parallelPasses: false });
    const r200 = await rankHybridCandidates({ docs }, 'test query', docs, ${JSON.stringify(ledger)}, { heldDocs, perRequest: 200, parallelPasses: false });
    const rPar = await rankHybridCandidates({ docs }, 'test query', docs, ${JSON.stringify(ledger)}, { heldDocs, perRequest: 200, parallelPasses: true });
    console.log(JSON.stringify({ r150: ser(r150), r200: ser(r200), rPar: ser(rPar) }));
  `;
  const proc = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RULINGS_JEV_CALL: jevStub,
      RULINGS_SEARCH_LEDGER: ledger,
      RULINGS_ENFORCE_CAP_IN_TEST: '1',
      RULINGS_DAILY_CAP_USD: '5',
    },
  });
  const { r150, r200, rPar } = JSON.parse(proc);
  assert.deepEqual(r200, r150, 'perRequest=200 must be bit-identical to perRequest=150');
  assert.deepEqual(rPar, r150, 'parallelPasses=true must be bit-identical to 2-pass');
  assert.equal(r150.evidence.length, 150, 'evidence map stays scoped to top-150 by relevance');

  const logLines = readFileSync(jevLog, 'utf8').trim().split('\n');
  // r150: 412 -> 2x150+112 (3 calls) + 1x150 (1 call) = 4
  // r200: 412 -> 2x200+12 (3 calls) + 1x150 (1 call) = 4
  // rPar: rel(200,200,12) + ev(200,200) = 5
  assert.equal(logLines.length, 13);
});

test('daemon bypasses tests by default and handles auto-start, stampede, warm, stale socket, envSig bypass, exit 4, and idle exit', async (t) => {
  // Default shouldUseDaemon returns false when stub env is present.
  assert.equal(shouldUseDaemon('jev-hybrid', { RULINGS_EMBED_CALL: '/x.mjs' }), false);
  assert.equal(shouldUseDaemon('jev-hybrid', { RULINGS_SEARCH_DAEMON: '0' }), false);
  assert.equal(shouldUseDaemon('jevflag', {}), false);

  const root = makeTempRepo(t, { count: 10 });
  const r = L.repo(root);
  writeFileSync(join(root, 'rulings.config.json'), JSON.stringify({ approach: 'jev-hybrid' }) + '\n');
  git(root, 'add', 'rulings.config.json');
  git(root, 'commit', '-qm', 'cfg');
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const { embedStub, jevStub } = writeDaemonStubs(root);

  const savedEnv = {};
  const setEnv = (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  t.after(() => {
    // Shut down any daemon left in sockDir before deleting.
    try {
      const p = daemonPaths(root, { sockDir });
      if (existsSync(p.metaPath)) {
        const meta = JSON.parse(readFileSync(p.metaPath, 'utf8'));
        try { process.kill(meta.pid, 'SIGTERM'); } catch {}
      }
    } catch {}
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  setEnv({
    RULINGS_DAEMON_ALLOW_TEST: '1',
    RULINGS_DAEMON_SOCK_DIR: sockDir,
    RULINGS_DAEMON_IDLE_MS: '60000',
    RULINGS_EMBED_CALL: embedStub,
    RULINGS_JEV_CALL: jevStub,
    RULINGS_SEARCH_CACHE: '0',
    RULINGS_SEARCH_LEDGER: 'off',
  });

  const paths = daemonPaths(root, { sockDir });

  // 1. Startup stampede: 5 concurrent searches spawn exactly 1 daemon PID and all succeed.
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) => searchViaDaemonOrLocal(r, `stampede query ${i}`, { approach: 'jev-hybrid' })),
  );
  for (const res of results) {
    assert.equal(res.approach, 'jev-hybrid');
    assert.equal(res.ordered[0], 'r-20260102-000002');
  }
  assert.equal(existsSync(paths.metaPath), true);
  const meta1 = JSON.parse(readFileSync(paths.metaPath, 'utf8'));
  assert.ok(meta1.pid > 0);
  assert.equal(typeof meta1.sockPath, 'string');
  assert.equal(existsSync(meta1.sockPath), true);
  const sockFilesAfterStampede = readdirSync(sockDir).filter((n) => n.endsWith('.sock'));
  assert.equal(sockFilesAfterStampede.length, 1, `expected exactly 1 daemon socket after stampede, got: ${sockFilesAfterStampede}`);

  // 2. SearchIncomplete faithfully propagates across IPC (maps to exit 4 in CLI).
  await assert.rejects(
    () => searchViaDaemonOrLocal(r, 'please fail-jev', { approach: 'jev-hybrid' }),
    (err) => err instanceof T.SearchIncomplete && err.failures.length > 0,
  );

  // 3. CLI search reuses the warm daemon (embedded === 0).
  const cliOut = execFileSync(process.execPath, [CLI, '--repo', root, 'search', 'special target', '--json'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.stage0.embedded, 0);
  assert.equal(cliJson.stage0.reused, 10);

  // 4. Add ruling + notifyDaemonWarm refreshes warm store before the next search runs.
  const { embedLog } = writeDaemonStubs(root, { count: 20 });
  const beforeWarmDocLines = existsSync(embedLog)
    ? readFileSync(embedLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('doc:')).length
    : 0;
  writeFileSync(join(root, 'rulings', 'r-20260120-abcdef.md'), '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-20\n- kind: typed\n## Words\n\n> Fresh warmed ruling\n\n## The question\n\n> Warmed?\n');
  notifyDaemonWarm(r);
  await new Promise((res) => setTimeout(res, 400));
  const afterWarmDocLines = existsSync(embedLog)
    ? readFileSync(embedLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('doc:')).length
    : 0;
  assert.equal(afterWarmDocLines - beforeWarmDocLines, 1, 'notifyDaemonWarm must trigger incremental embed before next search');
  const afterWarm = await searchViaDaemonOrLocal(r, 'fresh warmed ruling', { approach: 'jev-hybrid' });
  assert.equal(afterWarm.index.docs, 11);
  assert.equal(afterWarm.stage0.embedded, 0);

  // 5. envSig mismatch bypasses to in-process WITHOUT killing the existing daemon!
  const prevCap = process.env.RULINGS_DAILY_CAP_USD;
  process.env.RULINGS_DAILY_CAP_USD = '99';
  const bypassRes = await searchViaDaemonOrLocal(r, 'bypass env check', { approach: 'jev-hybrid' });
  assert.equal(bypassRes.approach, 'jev-hybrid');
  const metaStill = JSON.parse(readFileSync(paths.metaPath, 'utf8'));
  assert.equal(metaStill.pid, meta1.pid, 'envSig mismatch must not kill existing daemon');
  if (prevCap === undefined) delete process.env.RULINGS_DAILY_CAP_USD;
  else process.env.RULINGS_DAILY_CAP_USD = prevCap;

  // 6. Stale socket recovery after SIGKILL.
  process.kill(meta1.pid, 'SIGKILL');
  await new Promise((res) => setTimeout(res, 150));
  const recovered = await searchViaDaemonOrLocal(r, 'after sigkill', { approach: 'jev-hybrid' });
  assert.equal(recovered.approach, 'jev-hybrid');
  const meta2 = JSON.parse(readFileSync(paths.metaPath, 'utf8'));
  assert.notEqual(meta2.pid, meta1.pid, 'new daemon PID spawned after SIGKILL');
  process.kill(meta2.pid, 'SIGTERM');
  await new Promise((res) => setTimeout(res, 200));

  // 7. Idle exit cleans up socket and meta files automatically.
  const idleSockDir = mkdtempSync(join(tmpdir(), 'rsd-idle-'));
  t.after(() => rmSync(idleSockDir, { recursive: true, force: true }));
  const idlePaths = daemonPaths(root, { sockDir: idleSockDir });
  const server = createSearchDaemonServer({
    repoRoot: root,
    sockDir: idleSockDir,
    metaPath: idlePaths.metaPath,
    idleMs: 120,
  });
  const started = await server.start();
  assert.equal(existsSync(started.sockPath), true);
  assert.equal(existsSync(idlePaths.metaPath), true);
  await new Promise((res) => setTimeout(res, 350));
  assert.equal(existsSync(started.sockPath), false, 'idle exit must unlink .sock');
  assert.equal(existsSync(idlePaths.metaPath), false, 'idle exit must unlink .json');
});

test('codeStamp and envSig change on relevant env mutations without leaking secret values', () => {
  const s1 = codeStamp();
  assert.equal(typeof s1, 'string');
  assert.equal(s1.length, 16);
  const sig1 = envSig({ TYPESAFE_API_KEY: 'super-secret-value-1' });
  const sig2 = envSig({ TYPESAFE_API_KEY: 'super-secret-value-2' });
  assert.notEqual(sig1, sig2);
  assert.doesNotMatch(sig1, /super-secret/);
});

test('daemon single-flights concurrent embed sync, bypasses read-only socket dir immediately, and honors noCache=false after CACHE=0 spawn', async (t) => {
  const root = makeTempRepo(t, { count: 6 });
  const r = L.repo(root);
  writeFileSync(join(root, 'rulings.config.json'), JSON.stringify({ approach: 'jev-hybrid' }) + '\n');
  git(root, 'add', 'rulings.config.json');
  git(root, 'commit', '-qm', 'cfg');
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-sf-'));
  const roDir = mkdtempSync(join(tmpdir(), 'rsd-ro-'));
  chmodSync(roDir, 0o500);
  t.after(() => {
    try {
      const p = daemonPaths(root, { sockDir });
      if (existsSync(p.metaPath)) {
        try { process.kill(JSON.parse(readFileSync(p.metaPath, 'utf8')).pid, 'SIGTERM'); } catch {}
      }
    } catch {}
    try { chmodSync(roDir, 0o700); } catch {}
    rmSync(sockDir, { recursive: true, force: true });
    rmSync(roDir, { recursive: true, force: true });
  });

  const { embedStub, jevStub, embedLog } = writeDaemonStubs(root, { jevDelayMs: 40 });
  const saved = {};
  const setEnv = (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (!(k in saved)) saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // 1. Instant bypass when sockDir is read-only (must NOT wait 3000ms START_WAIT_MS).
  setEnv({
    RULINGS_DAEMON_ALLOW_TEST: '1',
    RULINGS_DAEMON_SOCK_DIR: roDir,
    RULINGS_DAEMON_IDLE_MS: '60000',
    RULINGS_EMBED_CALL: embedStub,
    RULINGS_JEV_CALL: jevStub,
    RULINGS_SEARCH_CACHE: '0',
    RULINGS_SEARCH_LEDGER: 'off',
  });
  const tRo = Date.now();
  const roRes = await searchViaDaemonOrLocal(r, 'readonly fallback', { approach: 'jev-hybrid' });
  const roElapsed = Date.now() - tRo;
  assert.equal(roRes.approach, 'jev-hybrid');
  assert.ok(roElapsed < 1500, `expected fast sandbox bypass (<1500ms), took ${roElapsed}ms`);

  // 2. Spawn daemon with RULINGS_SEARCH_CACHE=0, then verify explicit noCache: false still populates and hits cache.
  setEnv({ RULINGS_DAEMON_SOCK_DIR: sockDir, RULINGS_SEARCH_CACHE: '0' });
  const spawnRes = await searchViaDaemonOrLocal(r, 'initial cache zero', { approach: 'jev-hybrid', noCache: true });
  assert.equal(spawnRes.cached, false);
  const cFill = await searchViaDaemonOrLocal(r, 'cached repeat subject', { approach: 'jev-hybrid', noCache: false });
  assert.equal(cFill.cached, false);
  const cHit = await searchViaDaemonOrLocal(r, 'cached repeat subject', { approach: 'jev-hybrid', noCache: false });
  assert.equal(cHit.cached, true);
  assert.equal(cHit.calls, 0);

  // 3. Single-flight concurrent embed sync: add 1 ruling and fire 3 concurrent searches -> only 1 doc:1 embed call!
  const beforeDocLines = existsSync(embedLog)
    ? readFileSync(embedLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('doc:')).length
    : 0;
  writeFileSync(join(root, 'rulings', 'r-20260125-fedcba.md'), '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-25\n- kind: typed\n## Words\n\n> Single flight embedding check\n\n## The question\n\n> Single flight?\n');
  const [s1, s2, s3] = await Promise.all([
    searchViaDaemonOrLocal(r, 'single flight q1', { approach: 'jev-hybrid', noCache: true }),
    searchViaDaemonOrLocal(r, 'single flight q2', { approach: 'jev-hybrid', noCache: true }),
    searchViaDaemonOrLocal(r, 'single flight q3', { approach: 'jev-hybrid', noCache: true }),
  ]);
  for (const s of [s1, s2, s3]) assert.equal(s.index.docs, 7);
  const afterDocLines = readFileSync(embedLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('doc:'));
  assert.equal(afterDocLines.length - beforeDocLines, 1, `expected exactly 1 incremental doc embed batch, got: ${afterDocLines.slice(beforeDocLines)}`);
  assert.equal(afterDocLines.at(-1), 'doc:1');
});

test('constructor/toString prototype keys, duplicate-alias order, and later-added aliases in loadIndex', (t) => {
  const root = makeTempRepo(t, { count: 4 });
  const r = L.repo(root);

  let idx = S.buildIndex(r);
  // Querying unindexed prototype keys must not throw.
  assert.doesNotThrow(() => S.bm25(idx, 'constructor toString valueOf hasOwnProperty'));

  // Appending a ruling containing "constructor" and "toString" must not throw.
  const protoFile = join(root, 'rulings', 'r-20260115-aaaaaa.md');
  writeFileSync(protoFile, '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-15\n- kind: typed\n## Words\n\n> Use constructor injection and toString helpers\n\n## The question\n\n> Prototype key?\n');
  idx = S.loadIndex(r, { current: idx });
  assert.ok(S.bm25(idx, 'constructor').some((h) => h.name === 'r-20260115-aaaaaa'));

  // Editing that ruling must also work without prototype collision.
  bumpTime(protoFile, 3000);
  writeFileSync(protoFile, '---\nstatus: superseded by r-20260101-000001\n---\n- format: record-v1\n- date: 2026-01-15\n- kind: typed\n## Words\n\n> Use constructor injection and toString helpers\n\n## The question\n\n> Prototype key?\n');
  idx = S.loadIndex(r, { current: idx });
  assert.equal(idx.docs.find((d) => d.name === 'r-20260115-aaaaaa').group, 'superseded');

  // Duplicate alias precedence preserves sorted path order across edits.
  const aPath = join(root, 'rulings', 'r-20260101-000001.md');
  const bPath = join(root, 'rulings', 'r-20260102-000002.md');
  bumpTime(aPath, 4000);
  bumpTime(bPath, 4000);
  writeFileSync(aPath, '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-01\n- kind: typed\n- aliases: dup-alias\n## Words\n\n> Doc A edited\n\n## The question\n\n> Q A?\n');
  writeFileSync(bPath, '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-02\n- kind: typed\n- aliases: dup-alias\n## Words\n\n> Doc B\n\n## The question\n\n> Q B?\n');
  idx = S.loadIndex(r, { current: idx });
  assert.equal(C.resolveExactId(idx.docs, 'dup-alias').name, 'r-20260101-000001');
  bumpTime(aPath, 6000);
  writeFileSync(aPath, '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-01\n- kind: typed\n- aliases: dup-alias\n## Words\n\n> Doc A edited again\n\n## The question\n\n> Q A?\n');
  idx = S.loadIndex(r, { current: idx });
  assert.equal(C.resolveExactId(idx.docs, 'dup-alias').name, 'r-20260101-000001');

  // Later-added alias in import/*/aliases.jsonl is picked up by incremental loadIndex.
  mkdirSync(join(root, 'import', 'batch1'), { recursive: true });
  writeFileSync(join(root, 'import', 'batch1', 'aliases.jsonl'), JSON.stringify({ id: 'r-20260103-000003', alias: 'legacy-xyz' }) + '\n');
  idx = S.loadIndex(r, { current: idx });
  assert.equal(C.resolveExactId(idx.docs, 'legacy-xyz')?.name, 'r-20260103-000003');
});

test('mixed sync and async budget locks do not deadlock and concurrent searches isolate jev usage', async (t) => {
  const root = makeTempRepo(t, { count: 4 });
  const ledger = join(root, '.cache', 'spend.jsonl');
  mkdirSync(join(root, '.cache'), { recursive: true });
  const jevStub = join(root, '.cache', 'usage-jev.mjs');
  writeFileSync(jevStub, `
    export default async (state, qs) => {
      const slow = state.includes('slow-q');
      await new Promise((r) => setTimeout(r, slow ? 80 : 10));
      return {
        usage: { input_tokens: slow ? 2000 : 100 },
        answers: Object.fromEntries(Object.keys(qs).map((k) => [k, { noul: 0.7 }])),
      };
    };
  `);
  const script = `
    import { reserveBudget, settleBudget, reserveBudgetAsync, settleBudgetAsync, rankHybridCandidates } from './src/lib/retrieve.mjs';
    const ledger = ${JSON.stringify(ledger)};
    // Interleave async and sync reservations on the same ledger file without deadlocking.
    const rA = await reserveBudgetAsync(0.01, ledger);
    const rS = reserveBudget(0.01, ledger);
    settleBudget(rS, { at: new Date().toISOString(), model: 'jev', input_tokens: 10, cost: 0.0001, ms: 1 }, ledger);
    await settleBudgetAsync(rA, { at: new Date().toISOString(), model: 'jev', input_tokens: 20, cost: 0.0002, ms: 1 }, ledger);

    const docs = Array.from({ length: 5 }, (_, i) => ({
      name: 'r-20260101-00000' + i, group: 'binding', topic: 't',
      words: 'W ' + i, question: 'Q ' + i, statement: 'S ' + i, partials: [],
    }));
    const [slow, fast] = await Promise.all([
      rankHybridCandidates({ docs }, 'slow-q', docs, ledger, { perRequest: 10 }),
      rankHybridCandidates({ docs }, 'fast-q', docs, ledger, { perRequest: 10 }),
    ]);
    console.log(JSON.stringify({ slow: slow.usage, fast: fast.usage }));
  `;
  const proc = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      RULINGS_JEV_CALL: jevStub,
      RULINGS_SEARCH_LEDGER: ledger,
      RULINGS_ENFORCE_CAP_IN_TEST: '1',
      RULINGS_DAILY_CAP_USD: '5',
    },
  });
  const { slow, fast } = JSON.parse(proc);
  assert.equal(slow.calls, 2);
  assert.equal(slow.inputTokens, 4000);
  assert.equal(fast.calls, 2);
  assert.equal(fast.inputTokens, 200);
});

test('daemon handles null payload, idle socket shutdown, embed rejection, in-place edit, and ledger env does not bypass', async (t) => {
  assert.equal(shouldUseDaemon('jev-hybrid', { RULINGS_SEARCH_LEDGER: '/tmp/ledger.jsonl' }), true);
  assert.equal(shouldUseDaemon('jev-hybrid', { LAW_SEARCH_LEDGER: '/tmp/ledger.jsonl' }), true);

  const root = makeTempRepo(t, { count: 4 });
  const r = L.repo(root);
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-hard-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const paths = daemonPaths(root, { sockDir });

  // Stub embedder that always rejects so we verify daemon stays alive and handles it gracefully.
  const badEmbed = join(root, '.cache', 'bad-embed.mjs');
  mkdirSync(join(root, '.cache'), { recursive: true });
  writeFileSync(badEmbed, `export default async () => { throw new Error('boom embed'); };\n`);
  const prevEmbed = process.env.RULINGS_EMBED_CALL;
  process.env.RULINGS_EMBED_CALL = badEmbed;
  t.after(() => {
    if (prevEmbed === undefined) delete process.env.RULINGS_EMBED_CALL;
    else process.env.RULINGS_EMBED_CALL = prevEmbed;
  });

  const server = createSearchDaemonServer({
    repoRoot: root,
    sockDir,
    metaPath: paths.metaPath,
    idleMs: 60_000,
  });
  const started = await server.start();

  // 1. Sending `null\n` must return error JSON and keep the daemon alive.
  const nullResp = await new Promise((resolve, reject) => {
    const s = createConnection(started.sockPath);
    let buf = '';
    s.setEncoding('utf8');
    s.on('error', reject);
    s.on('connect', () => s.write('null\n'));
    s.on('data', (c) => { buf += c; });
    s.on('end', () => resolve(JSON.parse(buf.trim())));
  });
  assert.equal(nullResp.ok, false);

  // 2. Embed failure during warm must NOT trigger unhandledRejection or kill the daemon.
  const warmResp = await new Promise((resolve, reject) => {
    const s = createConnection(started.sockPath);
    let buf = '';
    s.setEncoding('utf8');
    s.on('error', reject);
    s.on('connect', () => s.write(JSON.stringify({ op: 'warm' }) + '\n'));
    s.on('data', (c) => { buf += c; });
    s.on('end', () => resolve(JSON.parse(buf.trim())));
  });
  assert.equal(warmResp.ok, true);
  await new Promise((res) => setTimeout(res, 150));

  // 3. In-place edit (no git commit) is detected on the next daemon search.
  const target = join(root, 'rulings', 'r-20260101-000001.md');
  bumpTime(target, 5000);
  writeFileSync(target, '---\nstatus: in force\n---\n- format: record-v1\n- date: 2026-01-01\n- kind: typed\n## Words\n\n> Updated in place zebraunicorn\n\n## The question\n\n> In place?\n');
  const searchResp = await new Promise((resolve, reject) => {
    const s = createConnection(started.sockPath);
    let buf = '';
    s.setEncoding('utf8');
    s.on('error', reject);
    s.on('connect', () => s.write(JSON.stringify({ op: 'search', query: 'zebraunicorn', opts: { approach: 'local-hybrid', noCache: true } }) + '\n'));
    s.on('data', (c) => { buf += c; });
    s.on('end', () => {
      const lines = buf.trim().split('\n').map((l) => JSON.parse(l));
      resolve(lines);
    });
  });
  assert.equal(searchResp[0].type, 'accepted');
  const finalMsg = searchResp.at(-1);
  assert.equal(finalMsg.type, 'result');
  assert.equal(finalMsg.ok, false, 'stage0 fails gracefully on bad embed instead of crashing daemon');
  assert.ok(finalMsg.incomplete);

  // 4. Open idle socket must NOT hang shutdown().
  const idleClient = createConnection(started.sockPath);
  idleClient.on('error', () => {});
  await new Promise((res) => idleClient.once('connect', res));
  const tShut = Date.now();
  await server.shutdown();
  idleClient.destroy();
  assert.ok(Date.now() - tShut < 2000, 'shutdown must destroy idle open sockets immediately');
  assert.equal(existsSync(started.sockPath), false);
});

test('daemon disconnect after accepted throws SearchIncomplete for paid approaches instead of double-billing', async (t) => {
  const root = makeTempRepo(t, { count: 4 });
  const r = L.repo(root);
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-disc-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const paths = daemonPaths(root, { sockDir });
  const fakeSock = join(sockDir, `${paths.repoHash}.${process.pid}.dead01.sock`);
  const stamp = codeStamp();
  const sig = envSig({
    ...process.env,
    RULINGS_DAEMON_ALLOW_TEST: '1',
    RULINGS_DAEMON_SOCK_DIR: sockDir,
    RULINGS_SEARCH_CACHE: '0',
    RULINGS_SEARCH_LEDGER: 'off',
  });

  const fakeServer = createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      if (req.op === 'ping') {
        socket.end(JSON.stringify({ ok: true, pid: process.pid, sockPath: fakeSock, codeStamp: stamp, envSig: sig }) + '\n');
      } else if (req.op === 'search') {
        socket.write(JSON.stringify({ type: 'accepted' }) + '\n');
        setTimeout(() => socket.destroy(), 30);
      }
    });
  });
  await new Promise((res) => fakeServer.listen(fakeSock, res));
  chmodSync(fakeSock, 0o600);
  writeFileSync(paths.metaPath, JSON.stringify({ pid: process.pid, sockPath: fakeSock, repoRoot: r.root, codeStamp: stamp, envSig: sig }));
  t.after(() => fakeServer.close());

  const saved = {};
  for (const [k, v] of Object.entries({
    RULINGS_DAEMON_ALLOW_TEST: '1',
    RULINGS_DAEMON_SOCK_DIR: sockDir,
    RULINGS_SEARCH_CACHE: '0',
    RULINGS_SEARCH_LEDGER: 'off',
  })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await assert.rejects(
    () => searchViaDaemonOrLocal(r, 'do not double bill', { approach: 'jev-hybrid' }),
    (err) => err instanceof T.SearchIncomplete && /double billing/i.test(err.message + JSON.stringify(err.failures)),
  );
});

test('overlapping daemon upgrade: old daemon exit does not unlink new daemon socket', async (t) => {
  const root = makeTempRepo(t, { count: 4 });
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-ovl-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const paths = daemonPaths(root, { sockDir });

  const d1 = createSearchDaemonServer({ repoRoot: root, sockDir, metaPath: paths.metaPath, idleMs: 60_000 });
  const s1 = await d1.start();
  const d2 = createSearchDaemonServer({ repoRoot: root, sockDir, metaPath: paths.metaPath, idleMs: 60_000 });
  const s2 = await d2.start();
  assert.notEqual(s1.sockPath, s2.sockPath);

  // Old daemon exits: must delete s1.sock ONLY, leaving s2.sock and meta.json untouched.
  await d1.shutdown();
  assert.equal(existsSync(s1.sockPath), false);
  assert.equal(existsSync(s2.sockPath), true);
  assert.equal(existsSync(paths.metaPath), true);
  const meta = JSON.parse(readFileSync(paths.metaPath, 'utf8'));
  assert.equal(meta.sockPath, s2.sockPath);

  await d2.shutdown();
  assert.equal(existsSync(s2.sockPath), false);
  assert.equal(existsSync(paths.metaPath), false);
});

test('busy daemon whose ping times out is reused without spawning a duplicate or unlinking its socket', async (t) => {
  const root = makeTempRepo(t, { count: 4 });
  const r = L.repo(root);
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-busy-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const paths = daemonPaths(root, { sockDir });
  const busySock = join(sockDir, `${paths.repoHash}.${process.pid}.b05101.sock`);
  const stamp = codeStamp();
  const saved = {};
  for (const [k, v] of Object.entries({
    RULINGS_DAEMON_ALLOW_TEST: '1',
    RULINGS_DAEMON_SOCK_DIR: sockDir,
    RULINGS_SEARCH_CACHE: '0',
    RULINGS_SEARCH_LEDGER: 'off',
  })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const sig = envSig(process.env);
  let pings = 0;
  let searches = 0;
  const fakeServer = createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      if (req.op === 'ping') {
        pings++;
        // Never answer ping within 350ms to simulate synchronous ONNX load/inference.
        setTimeout(() => {
          try { socket.end(JSON.stringify({ ok: true, pid: process.pid, sockPath: busySock, codeStamp: stamp, envSig: sig }) + '\n'); } catch {}
        }, 600);
      } else if (req.op === 'search') {
        searches++;
        socket.write(JSON.stringify({ type: 'accepted' }) + '\n');
        socket.end(JSON.stringify({ type: 'result', ok: true, result: { query: req.query, approach: 'jev-hybrid', ordered: ['r-20260101-000001'], groups: [], held: [], nonBinding: [], heldIds: [], index: { docs: 4 }, calls: 0, cost: 0, ms: 5 } }) + '\n');
      }
    });
  });
  await new Promise((res) => fakeServer.listen(busySock, res));
  chmodSync(busySock, 0o600);
  writeFileSync(paths.metaPath, JSON.stringify({ pid: process.pid, sockPath: busySock, repoRoot: r.root, codeStamp: stamp, envSig: sig }));
  t.after(() => fakeServer.close());

  const res = await searchViaDaemonOrLocal(r, 'busy test', { approach: 'jev-hybrid' });
  assert.equal(res.ordered[0], 'r-20260101-000001');
  assert.ok(pings >= 1, 'ping was attempted and timed out');
  assert.equal(searches, 1, 'search must be routed to the busy live daemon instead of spawning a replacement');
  assert.equal(existsSync(busySock), true, 'busy daemon socket must remain intact');
  assert.equal(readdirSync(sockDir).filter((n) => n.endsWith('.sock')).length, 1, 'no replacement daemon spawned');
});

test('parseRulingFile and loadIndex resolve imported aliases and corrections when repo lives under a parent named rulings', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rulings-nested-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'rulings', 'nested-repo');
  mkdirSync(join(root, 'rulings'), { recursive: true });
  mkdirSync(join(root, 'corrections'), { recursive: true });
  mkdirSync(join(root, 'import', 'batch1'), { recursive: true });
  const id = 'r-20260110-123456';
  const filePath = join(root, 'rulings', `${id}.md`);
  writeFileSync(filePath, [
    '---',
    'status: in force',
    '---',
    '- format: record-v1',
    '- date: 2026-01-10',
    '- kind: typed',
    '## Words',
    '',
    '> Nested repo ruling',
    '',
    '## The question',
    '',
    '> Does nested root resolution work?',
    '',
  ].join('\n'));
  writeFileSync(join(root, 'import', 'batch1', 'aliases.jsonl'), JSON.stringify({ id, alias: 'nested-alias-1' }) + '\n');
  writeFileSync(join(root, 'corrections', `${id}.md`), '## Search summary\n\nClarified nested summary\n');

  const parsedDirect = Rec.parseRulingFile(filePath);
  assert.ok(parsedDirect.aliases.includes('nested-alias-1'));
  assert.equal(parsedDirect.correctionSummary, 'Clarified nested summary');

  const r = L.repo(root);
  const idx = S.loadIndex(r);
  assert.equal(idx.docs[0].correctionSummary, 'Clarified nested summary');
  assert.ok(idx.docs[0].aliases.includes('nested-alias-1'));
});

test('daemon upgrade shutdown drains in-flight search past the signal deadline', async (t) => {
  const root = makeTempRepo(t, { count: 4 });
  const sockDir = mkdtempSync(join(tmpdir(), 'rsd-drain-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const paths = daemonPaths(root, { sockDir });
  const { embedStub, jevStub } = writeDaemonStubs(root, { jevDelayMs: 120 });

  const prevEmbed = process.env.RULINGS_EMBED_CALL;
  const prevJev = process.env.RULINGS_JEV_CALL;
  process.env.RULINGS_EMBED_CALL = embedStub;
  process.env.RULINGS_JEV_CALL = jevStub;
  t.after(() => {
    if (prevEmbed === undefined) delete process.env.RULINGS_EMBED_CALL;
    else process.env.RULINGS_EMBED_CALL = prevEmbed;
    if (prevJev === undefined) delete process.env.RULINGS_JEV_CALL;
    else process.env.RULINGS_JEV_CALL = prevJev;
  });

  const server = createSearchDaemonServer({
    repoRoot: root,
    sockDir,
    metaPath: paths.metaPath,
    idleMs: 60_000,
    shutdownDeadlineMs: 40,
    upgradeDrainMs: 3000,
  });
  const started = await server.start();

  const searchPromise = new Promise((resolve, reject) => {
    const s = createConnection(started.sockPath);
    let buf = '';
    s.setEncoding('utf8');
    s.on('error', reject);
    s.on('connect', () => {
      s.write(JSON.stringify({ op: 'search', query: 'drain me cleanly', opts: { approach: 'jev-hybrid', noCache: true } }) + '\n');
    });
    s.on('data', (c) => { buf += c; });
    s.on('end', () => {
      const msgs = buf.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      resolve(msgs.at(-1));
    });
  });

  await new Promise((res) => setTimeout(res, 60));
  const shutResp = await new Promise((resolve, reject) => {
    const s = createConnection(started.sockPath);
    let buf = '';
    s.setEncoding('utf8');
    s.on('error', reject);
    s.on('connect', () => s.write(JSON.stringify({ op: 'shutdown' }) + '\n'));
    s.on('data', (c) => { buf += c; });
    s.on('end', () => resolve(JSON.parse(buf.trim())));
  });
  assert.equal(shutResp.ok, true);

  const finalMsg = await searchPromise;
  assert.equal(finalMsg?.type, 'result');
  assert.equal(finalMsg?.ok, true, `expected in-flight search to finish during upgrade drain, got: ${JSON.stringify(finalMsg)}`);
  // Give shutdown a moment to clean up files.
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(existsSync(started.sockPath), false);
});
