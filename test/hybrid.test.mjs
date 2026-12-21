import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailySpend, modelCall, reserveBudget, settleBudget } from '../src/lib/retrieve.mjs';

const cli = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));

function makeFixture(t, { count = 45, slowMs = 0, jevTokens = 1000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hybrid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'rulings'));
  for (let i = 0; i < count; i++) {
    const status = i === 0 ? 'withdrawn'
      : i === 1 ? 'held by open question 3'
      : i === 2 ? 'superseded by r-20260110-abcdef'
      : 'in force';
    const name = i === 3 ? 'r-20260110-abcdef' : i === 6 ? 'ADR-42' : String(i);
    const aliases = i === 6 ? '- aliases: #ADR:42' : '- aliases: none';
    writeFileSync(join(root, 'rulings', `${name}.md`), [
      '---',
      `status: ${status}`,
      '---',
      '- format: record-v1',
      aliases,
      i === 4 ? '- flags: in-conflict' : '',
      '## Words',
      '',
      `> Rule ${i}${i === 44 ? ' nebula' : ''}${i === 5 ? ' special-target' : ''}`,
      '',
      '## The question',
      '',
      `> Question for rule ${i}?`,
      '',
    ].join('\n'));
  }

  const embedStub = join(root, 'embed-stub.mjs');
  const embedLog = join(root, 'embed-log');
  writeFileSync(embedStub, `
    import { appendFileSync } from 'node:fs';
    export default async (texts, { role }) => {
      appendFileSync(process.env.EMBED_LOG, role + ' ' + texts.length + '\\n');
      if (process.env.EMBED_FAIL === '1') throw new Error('onnx session failed');
      return texts.map((text) => {
        const v = new Float32Array(4);
        v[0] = /Rule 5\\b|special-target|subject/i.test(text) ? 1.0 : /Rule 4\\b|conflict/i.test(text) ? 0.95 : /Rule 1\\b/i.test(text) ? 0.9 : 0.1;
        v[1] = /Rule 4\\b|conflict/i.test(text) ? 0.2 : 0.6;
        v[2] = /Rule 1\\b/i.test(text) ? 0.2 : 0.6;
        v[3] = 0.5;
        return v;
      });
    };
  `);

  const jevStub = join(root, 'jev-stub.mjs');
  const jevLog = join(root, 'jev-log');
  writeFileSync(jevStub, `
    import { appendFileSync } from 'node:fs';
    export default async (state, qs) => {
      const first = qs.q0?.instructions || '';
      const stage = first.startsWith('Does this decision') ? 'evidence'
        : first.startsWith('Would omitting') ? 'omission' : 'relevance';
      appendFileSync(process.env.JEV_LOG, stage + ' ' + Object.keys(qs).length + '\\n');
      if (${slowMs} > 0) await new Promise((r) => setTimeout(r, ${slowMs}));
      if (state.endsWith('bad-' + stage)) return { answers: {} };
      if (state.endsWith('error-' + stage)) throw new Error('provider down');
      return {
        usage: { input_tokens: ${jevTokens} },
        answers: Object.fromEntries(Object.entries(qs).map(([k, q]) => {
          const m = q.instructions.match(/Rule (\\d+)/);
          const id = m ? Number(m[1]) : 99;
          const p = stage === 'relevance' ? (id === 5 ? 0.95 : id === 4 ? 0.8 : 0.4)
            : stage === 'omission' ? (id === 5 ? 0.9 : 0.5)
            : state.endsWith('weak') ? 0.42 : id === 5 ? 0.92 : 0.3;
          return [k, { noul: p }];
        })),
      };
    };
  `);

  const haikuStub = join(root, 'haiku-stub.mjs');
  writeFileSync(haikuStub, 'process.exit(88);');

  const baseEnv = {
    RULINGS_EMBED_CALL: embedStub,
    RULINGS_JEV_CALL: jevStub,
    RULINGS_SEARCH_CALL: haikuStub,
    EMBED_LOG: embedLog,
    JEV_LOG: jevLog,
    RULINGS_ENFORCE_CAP_IN_TEST: '1',
    RULINGS_SEARCH_RETRIES: '0',
    RULINGS_SEARCH_BACKOFF_MS: '1',
  };

  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, '--repo', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...baseEnv, ...extra },
  });

  const runAsync = (args, extra = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, '--repo', root, ...args], {
      env: { ...process.env, ...baseEnv, ...extra },
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  const readLog = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : []);
  return {
    root,
    run,
    runAsync,
    embedCalls: () => readLog(embedLog),
    jevCalls: () => readLog(jevLog),
  };
}

test('jev-hybrid runs Stage 0 + Jev relevance + Jev evidence without Haiku and fails loud on Stage-0 errors', (t) => {
  const { run, embedCalls, jevCalls } = makeFixture(t);
  const res = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json'], { RULINGS_STAGE0_K: '20' });
  assert.equal(res.status, 0, res.stderr);
  const row = JSON.parse(res.stdout);
  assert.equal(row.approach, 'jev-hybrid');
  assert.equal(row.ordered[0], '5');
  assert.equal(row.ranking.lowConfidence, false);
  assert.deepEqual(row.ranking.conflicts, ['4']);
  assert.deepEqual(row.heldIds, ['1']);
  assert.equal(row.stage0.poolSize, 20);
  assert.equal(row.calls, 2); // 1 relevance + 1 evidence
  assert.deepEqual(jevCalls(), ['relevance 20', 'evidence 19']);
  assert.equal(embedCalls().length, 2); // doc batch + 1 query

  // Unrelated held rulings scoring < 0.30 on Pass 1 relevance are filtered out of heldIds.
  const lowHeld = run(['search', 'conflict subject', '--approach', 'jev-hybrid', '--json'], { RULINGS_STAGE0_K: '20', RULINGS_SEARCH_CACHE: '0' });
  assert.equal(lowHeld.status, 0, lowHeld.stderr);
  assert.deepEqual(JSON.parse(lowHeld.stdout).heldIds, ['1']); // Rule 1 got 0.40 >= 0.30 in stub; verify held exclusion below with threshold=0.50
  const strictHeld = run(['search', 'conflict subject', '--approach', 'jev-hybrid', '--json'], { RULINGS_STAGE0_K: '20', RULINGS_JEV_T: '0.5', RULINGS_SEARCH_CACHE: '0' });
  assert.equal(strictHeld.status, 0, strictHeld.stderr);
  assert.deepEqual(JSON.parse(strictHeld.stdout).heldIds, []);

  // Default jev-hybrid Stage-0 K is 400 (accepts up to 500), while jev-triple rejects > 300.
  const defRes = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json'], { RULINGS_SEARCH_CACHE: '0' });
  assert.equal(defRes.status, 0, defRes.stderr);
  assert.equal(JSON.parse(defRes.stdout).maxCandidates, 400);
  const badTriple = run(['search', 'special-target', '--approach', 'jev-triple'], { RULINGS_SEARCH_MAX_CANDIDATES: '400' });
  assert.equal(badTriple.status, 2);
  assert.match(badTriple.stderr, /jev-triple requires a candidate limit from 1 to 300/);

  // Stage-0 failure fails loud with exit 4 and is never treated as "nothing found".
  const failRes = run(['search', 'another subject', '--approach', 'jev-hybrid'], { EMBED_FAIL: '1', RULINGS_SEARCH_CACHE: '0' });
  assert.equal(failRes.status, 4);
  assert.match(failRes.stderr, /INCOMPLETE: stage0 local retrieval failed/);
  assert.match(failRes.stderr, /onnx session failed/);
  assert.doesNotMatch(failRes.stdout + failRes.stderr, /Nothing binding found/);
});

test('exact-ID fast path resolves canonical IDs, aliases, held, and superseded records locally for $0', (t) => {
  const { run, embedCalls, jevCalls } = makeFixture(t);

  // Canonical r-YYYYMMDD-xxxxxx ID
  const r1 = run(['search', 'r-20260110-abcdef', '--approach', 'jev-hybrid', '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.exactId, true);
  assert.equal(j1.calls, 0);
  assert.equal(j1.cost, 0);
  assert.deepEqual(j1.ordered, ['r-20260110-abcdef']);

  // Alias #ADR:42 -> ADR-42
  const r2 = run(['search', '#ADR:42', '--approach', 'jev-hybrid', '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.exactId, true);
  assert.deepEqual(j2.ordered, ['ADR-42']);

  // Superseded record '2' surfaces its active binding replacement r-20260110-abcdef
  const r3 = run(['search', '2', '--approach', 'jev-hybrid', '--json']);
  assert.equal(r3.status, 0, r3.stderr);
  const j3 = JSON.parse(r3.stdout);
  assert.equal(j3.exactId, true);
  assert.deepEqual(j3.ordered, ['r-20260110-abcdef']);
  assert.equal(j3.nonBinding.length, 1);

  // Held record '1' stays in heldIds
  const r4 = run(['search', '1', '--approach', 'jev-hybrid', '--json']);
  assert.equal(r4.status, 0, r4.stderr);
  const j4 = JSON.parse(r4.stdout);
  assert.equal(j4.exactId, true);
  assert.deepEqual(j4.heldIds, ['1']);
  assert.deepEqual(j4.ordered, []);

  // Zero Jev calls and zero embedder calls across all 4 exact-ID lookups!
  assert.deepEqual(jevCalls(), []);
  assert.deepEqual(embedCalls(), []);
});

test('disk query cache serves normalized repeats for $0 and auto-invalidates when corpus changes', (t) => {
  const { root, run, jevCalls } = makeFixture(t);

  const first = run(['search', '  Special-Target  ', '--approach', 'jev-hybrid', '--json']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).cached, false);
  const callsAfterFirst = jevCalls().length;
  assert.equal(callsAfterFirst, 2);

  // Normalized repeat hits cache with 0 Jev calls and $0 cost, and preserves full hydrated hit fields.
  const cacheJson = JSON.parse(readFileSync(join(root, '.cache', 'search-cache.json'), 'utf8'));
  const entrySizes = Object.values(cacheJson.entries).map((e) => JSON.stringify(e).length);
  assert.ok(entrySizes[0] < 10000, `expected compact cache entry <10KB, got ${entrySizes[0]}`);
  const second = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json']);
  assert.equal(second.status, 0, second.stderr);
  const j2 = JSON.parse(second.stdout);
  assert.equal(j2.cached, true);
  assert.equal(j2.calls, 0);
  assert.equal(j2.cost, 0);
  assert.equal(j2.ordered[0], '5');
  assert.equal(jevCalls().length, callsAfterFirst);
  const secondText = run(['search', 'special-target', '--approach', 'jev-hybrid']);
  assert.equal(secondText.status, 0, secondText.stderr);
  assert.match(secondText.stdout, /Rule 5.*special-target/);

  // Adding a new ruling changes corpus fingerprint and invalidates cache automatically.
  writeFileSync(join(root, 'rulings', 'r-20260117-123456.md'), [
    '---',
    'status: in force',
    '---',
    '- format: record-v1',
    '## Words',
    '',
    '> Brand new ruling',
    '',
    '## The question',
    '',
    '> New question?',
    '',
  ].join('\n'));
  const third = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json']);
  assert.equal(third.status, 0, third.stderr);
  assert.equal(JSON.parse(third.stdout).cached, false);
  assert.equal(jevCalls().length, callsAfterFirst + 2);
});

test('low-confidence clean runs exit 0 with LOW CONFIDENCE banner, top 5 leads, BM25 matches, and no jevflag nudge', (t) => {
  const { run } = makeFixture(t);
  for (const approach of ['jev-hybrid', 'jev-triple']) {
    const text = run(['search', 'nebula weak', '--approach', approach], { RULINGS_SEARCH_CACHE: '0' });
    assert.equal(text.status, 0, `${approach} low-confidence must exit 0: ${text.stderr}`);
    assert.match(text.stdout, /LOW CONFIDENCE \(strongest evidence 0\.42 < 0\.60/);
    assert.match(text.stdout, /Independent word matches for review: 44/);
    assert.match(text.stdout, /Showing the first 5 of/);
    assert.doesNotMatch(text.stdout, /--approach jevflag/);
    assert.doesNotMatch(text.stderr, /INCOMPLETE/);

    const json = run(['search', 'nebula weak', '--approach', approach, '--json'], { RULINGS_SEARCH_CACHE: '0' });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.ranking.lowConfidence, true);
    assert.equal(parsed.ranking.strongest, 0.42);
  }
});

test('a half-written search index is rebuilt instead of crashing the search', (t) => {
  // Another process can be part-way through writing the index when this one reads it.
  const { root, run } = makeFixture(t, { count: 12 });
  const first = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const index = join(root, '.cache', 'search-index.json');
  const whole = readFileSync(index, 'utf8');
  writeFileSync(index, whole.slice(0, Math.floor(whole.length / 2)));
  const second = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json'], { RULINGS_SEARCH_CACHE: '0' });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout).ordered, JSON.parse(first.stdout).ordered);
  assert.doesNotThrow(() => JSON.parse(readFileSync(index, 'utf8')));
});

test('concurrent search processes cannot race past RULINGS_DAILY_CAP_USD', async (t) => {
  // Each stubbed Jev call costs 25,000 tokens * $0.042e-6 = $0.00105, and sleeps 150ms.
  // Cap is $0.0030 (room for at most 2 calls = $0.00210; a 3rd call would push to $0.00315 > $0.0030).
  const { root, runAsync } = makeFixture(t, { count: 12, slowMs: 150, jevTokens: 25000 });
  const ledger = join(root, '.cache', 'concurrent-spend.jsonl');

  // Launch 6 parallel searches simultaneously!
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      runAsync(['search', `concurrent query ${i}`, '--approach', 'jev-hybrid', '--json'], {
        RULINGS_SEARCH_LEDGER: ledger,
        RULINGS_DAILY_CAP_USD: '0.003',
        RULINGS_JEV_RESERVE_FLOOR_USD: '0.00105',
        RULINGS_SEARCH_CACHE: '0',
      })
    )
  );

  const succeeded = results.filter((r) => r.status === 0);
  const capped = results.filter((r) => r.status === 4 && /daily spend cap reached/.test(r.stderr));
  const totalSpent = dailySpend(ledger);
  const outcomes = results.map((r) => `${r.status}: ${r.stderr.trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`).join('\n');

  assert.ok(capped.length >= 4, `expected at least 4 concurrent callers to be blocked by cap, got ${capped.length} (succeeded=${succeeded.length})\n${outcomes}`);
  assert.ok(succeeded.length <= 1, `at most 1 full 2-call search fits inside $0.003 cap, got ${succeeded.length}`);
  assert.ok(totalSpent <= 0.003 + 1e-9, `concurrent spend $${totalSpent.toFixed(5)} exceeded $0.003 cap`);
  assert.equal(existsSync(`${ledger}.reservations.json`), false, 'all reservations cleaned up after settlement');
});

test('unconfigured repos default to local-hybrid ($0); configured jev-hybrid falls back to jev-triple only when @huggingface/transformers is missing on an implicit default run', (t) => {
  const { root, run, jevCalls } = makeFixture(t);

  // 1. Without rulings.config.json, default is zero-key local-hybrid ($0, 0 Jev calls).
  const unconfiguredRes = run(['search', 'special-target', '--json'], { RULINGS_SEARCH_CACHE: '0' });
  assert.equal(unconfiguredRes.status, 0, unconfiguredRes.stderr);
  const unconfiguredRow = JSON.parse(unconfiguredRes.stdout);
  assert.equal(unconfiguredRow.approach, 'local-hybrid');
  assert.equal(unconfiguredRow.calls, 0);
  assert.equal(unconfiguredRow.cost, 0);
  assert.equal(unconfiguredRow.ordered[0], '5');
  assert.deepEqual(jevCalls(), []);

  // Configure repo as jev-hybrid with jev-triple fallback.
  writeFileSync(join(root, 'rulings.config.json'), JSON.stringify({
    approach: 'jev-hybrid',
    fallbackApproach: 'jev-triple',
  }) + '\n');

  // 2. Implicit default runs jev-hybrid with K=400 when embedder is available.
  const defRes = run(['search', 'special-target', '--json'], { RULINGS_SEARCH_CACHE: '0' });
  assert.equal(defRes.status, 0, defRes.stderr);
  const defRow = JSON.parse(defRes.stdout);
  assert.equal(defRow.approach, 'jev-hybrid');
  assert.equal(defRow.maxCandidates, 400);
  assert.equal(defRow.fallbackFrom, undefined);
  assert.equal(defRow.ordered[0], '5');

  // 3. Implicit default falls back cleanly to jev-triple when @huggingface/transformers is not installed.
  const callsBeforeFallback = jevCalls().length;
  const fbRes = run(['search', 'special-target', '--json'], {
    RULINGS_EMBED_SIMULATE_MISSING_DEPS: '1',
    RULINGS_SEARCH_CACHE: '0',
  });
  assert.equal(fbRes.status, 0, fbRes.stderr);
  assert.match(fbRes.stderr, /jev-hybrid unavailable \(@huggingface\/transformers not installed; run npm install\)\. Falling back to jev-triple\./);
  const fbRow = JSON.parse(fbRes.stdout);
  assert.equal(fbRow.approach, 'jev-triple');
  assert.equal(fbRow.fallbackFrom, 'jev-hybrid');
  assert.equal(fbRow.ordered[0], '5');
  assert.deepEqual(jevCalls().slice(callsBeforeFallback), ['relevance 43', 'omission 42', 'evidence 32']);

  // 4. Explicit --approach jev-hybrid fails loud with exit 4 when @huggingface/transformers is missing.
  const expFlag = run(['search', 'special-target', '--approach', 'jev-hybrid', '--json'], {
    RULINGS_EMBED_SIMULATE_MISSING_DEPS: '1',
    RULINGS_SEARCH_CACHE: '0',
  });
  assert.equal(expFlag.status, 4);
  assert.match(expFlag.stderr, /INCOMPLETE: stage0 local retrieval failed/);
  assert.doesNotMatch(expFlag.stderr, /Falling back to jev-triple/);

  // 5. Explicit RULINGS_SEARCH_APPROACH=jev-hybrid also fails loud with exit 4 when missing.
  const expEnv = run(['search', 'special-target', '--json'], {
    RULINGS_SEARCH_APPROACH: 'jev-hybrid',
    RULINGS_EMBED_SIMULATE_MISSING_DEPS: '1',
    RULINGS_SEARCH_CACHE: '0',
  });
  assert.equal(expEnv.status, 4);
  assert.match(expEnv.stderr, /INCOMPLETE: stage0 local retrieval failed/);
  assert.doesNotMatch(expEnv.stderr, /Falling back to jev-triple/);

  // 6. Real ONNX/embed runtime errors on an implicit default run still fail loud with exit 4 (no fallback).
  const runtimeErr = run(['search', 'special-target', '--json'], {
    EMBED_FAIL: '1',
    RULINGS_SEARCH_CACHE: '0',
  });
  assert.equal(runtimeErr.status, 4);
  assert.match(runtimeErr.stderr, /INCOMPLETE: stage0 local retrieval failed/);
  assert.match(runtimeErr.stderr, /onnx session failed/);
  assert.doesNotMatch(runtimeErr.stderr, /Falling back to jev-triple/);
});

test('settleBudget preserves cross-day reservations and modelCall fails immediately on BUDGET_EXCEEDED without retrying', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'budget-edge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'spend.jsonl');
  const resFile = `${ledger}.reservations.json`;

  // Simulate an active reservation from yesterday alongside today's reservation; settling yesterday's must not drop today's.
  const today = new Date().toISOString().slice(0, 10);
  const prevCap = process.env.RULINGS_DAILY_CAP_USD;
  const prevEnf = process.env.RULINGS_ENFORCE_CAP_IN_TEST;
  process.env.RULINGS_DAILY_CAP_USD = '1.0';
  process.env.RULINGS_ENFORCE_CAP_IN_TEST = '1';
  t.after(() => {
    if (prevCap === undefined) delete process.env.RULINGS_DAILY_CAP_USD; else process.env.RULINGS_DAILY_CAP_USD = prevCap;
    if (prevEnf === undefined) delete process.env.RULINGS_ENFORCE_CAP_IN_TEST; else process.env.RULINGS_ENFORCE_CAP_IN_TEST = prevEnf;
  });

  writeFileSync(resFile, JSON.stringify([
    { id: 'old-day-res', pid: process.pid, day: '2000-01-01', usd: 0.5, at: Date.now() },
  ]));
  const todayRes = reserveBudget(0.4, ledger);
  assert.ok(todayRes && todayRes.dayUtc === today);
  settleBudget({ id: 'old-day-res', ledgerPath: ledger, dayUtc: '2000-01-01', usd: 0.5 }, null, ledger);
  const remaining = JSON.parse(readFileSync(resFile, 'utf8'));
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, todayRes.id);
  settleBudget(todayRes, null, ledger);
  assert.equal(existsSync(resFile), false);

  // modelCall with exhausted cap returns budgetExceeded immediately (attempts=1, even with RETRIES=3).
  const prevLedger = process.env.RULINGS_SEARCH_LEDGER;
  const prevRetries = process.env.RULINGS_SEARCH_RETRIES;
  const prevBackoff = process.env.RULINGS_SEARCH_BACKOFF_MS;
  process.env.RULINGS_SEARCH_LEDGER = ledger;
  process.env.RULINGS_DAILY_CAP_USD = '0.001';
  process.env.RULINGS_SEARCH_RETRIES = '3';
  process.env.RULINGS_SEARCH_BACKOFF_MS = '5000';
  t.after(() => {
    if (prevLedger === undefined) delete process.env.RULINGS_SEARCH_LEDGER; else process.env.RULINGS_SEARCH_LEDGER = prevLedger;
    if (prevRetries === undefined) delete process.env.RULINGS_SEARCH_RETRIES; else process.env.RULINGS_SEARCH_RETRIES = prevRetries;
    if (prevBackoff === undefined) delete process.env.RULINGS_SEARCH_BACKOFF_MS; else process.env.RULINGS_SEARCH_BACKOFF_MS = prevBackoff;
  });
  const t0 = Date.now();
  const mc = await modelCall('test prompt', { expect: 'ok' });
  const elapsed = Date.now() - t0;
  assert.equal(mc.failed, true);
  assert.equal(mc.budgetExceeded, true);
  assert.equal(mc.attempts, 1);
  assert.ok(elapsed < 1000, `expected immediate return without retry backoff, took ${elapsed}ms`);
});
