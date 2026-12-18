import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from '../src/lib/rulings.mjs';
import * as Rec from '../src/lib/record.mjs';
import * as S from '../src/lib/search.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { checkOneTimeGate } from '../src/lib/gate.mjs';
import { createMcpServer } from '../src/lib/mcp-core.mjs';
import { audit } from '../src/lib/audit.mjs';
import { rankCapture } from '../src/lib/capture-rank.mjs';
import { resolveExactId } from '../src/lib/search-cache.mjs';
import { readPartialSupersessions } from '../src/lib/partials.mjs';

const CLI = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeTempRepo(t, { seed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'clean-core-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'rulings'));
  mkdirSync(join(root, 'proposals'));
  writeFileSync(join(root, '.gitignore'), '.cache/\n');
  if (seed) {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'seed');
  }
  return root;
}

test('loadConfig and defaultApproach precedence (--approach > env > rulings.config.json > local-hybrid)', (t) => {
  const root = makeTempRepo(t, { seed: false });
  assert.deepEqual(loadConfig(root), {});

  const prevRulings = process.env.RULINGS_SEARCH_APPROACH;
  const prevLaw = process.env.LAW_SEARCH_APPROACH;
  delete process.env.RULINGS_SEARCH_APPROACH;
  delete process.env.LAW_SEARCH_APPROACH;
  t.after(() => {
    if (prevRulings === undefined) delete process.env.RULINGS_SEARCH_APPROACH; else process.env.RULINGS_SEARCH_APPROACH = prevRulings;
    if (prevLaw === undefined) delete process.env.LAW_SEARCH_APPROACH; else process.env.LAW_SEARCH_APPROACH = prevLaw;
  });

  assert.equal(S.defaultApproach(root), 'local-hybrid');

  writeFileSync(join(root, 'rulings.config.json'), JSON.stringify({ approach: 'anthropic-hybrid' }));
  assert.equal(S.defaultApproach(root), 'anthropic-hybrid');

  process.env.LAW_SEARCH_APPROACH = 'jevflag';
  assert.equal(S.defaultApproach(root), 'jevflag');

  process.env.RULINGS_SEARCH_APPROACH = 'openai-hybrid';
  assert.equal(S.defaultApproach(root), 'openai-hybrid');

  writeFileSync(join(root, 'rulings.config.json'), '{not json');
  assert.throws(() => loadConfig(root), /Invalid JSON in .*rulings\.config\.json/);

  writeFileSync(join(root, 'rulings.config.json'), '[]');
  assert.throws(() => loadConfig(root), /expected a JSON object/);
});

test('anthropic-hybrid and openai-hybrid rerank Stage-0 candidates cleanly, filter held docs, and enforce budget cap', (t) => {
  const root = makeTempRepo(t);
  for (const [id, status, words, q] of [
    ['r-20261218-111111', 'in force', 'Require hardware passkeys', 'Auth requirement?'],
    ['r-20261218-222222', 'in force', 'Allow SMS fallback only for recovery', 'Recovery rule?'],
    ['r-20261218-333333', 'held by open question 9', 'Held passkey rule', 'Open passkey question?'],
  ]) {
    writeFileSync(join(root, 'rulings', `${id}.md`), `---\nstatus: ${status}\n---\n- format: record-v1\n## Words\n\n> ${words}\n\n## The question\n\n> ${q}\n`);
  }
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'fixtures');

  const embedStub = join(root, 'embed.mjs');
  writeFileSync(embedStub, `
    export default async (texts) => texts.map((txt) => new Float32Array([
      /passkey/i.test(txt) ? 0.9 : 0.1,
      /recovery|sms/i.test(txt) ? 0.9 : 0.1,
      0.5,
    ]));
  `);

  const antStub = join(root, 'ant.mjs');
  writeFileSync(antStub, `
    export default async () => ({
      parsed: { scores: [
        { id: 'r-20261218-111111', evidence: 0.91 },
        { id: 'r-20261218-222222', evidence: 0.35 },
        { id: 'r-20261218-333333', evidence: 0.20 },
      ] },
      usage: { input_tokens: 500, output_tokens: 50 },
    });
  `);

  const oaiStub = join(root, 'oai.mjs');
  writeFileSync(oaiStub, `
    export default async () => ({
      parsed: { scores: [
        { id: 'r-20261218-222222', evidence: 0.88 },
        { id: 'r-20261218-111111', evidence: 0.25 },
        { id: 'r-20261218-333333', evidence: 0.65 },
      ] },
      usage: { prompt_tokens: 400, completion_tokens: 40 },
    });
  `);

  const baseEnv = {
    ...process.env,
    RULINGS_EMBED_CALL: embedStub,
    RULINGS_ANTHROPIC_CALL: antStub,
    RULINGS_OPENAI_CALL: oaiStub,
    RULINGS_ENFORCE_CAP_IN_TEST: '1',
    RULINGS_SEARCH_CACHE: '0',
  };

  const rAnt = spawnSync(process.execPath, [CLI, '--repo', root, 'search', 'passkey auth', '--approach', 'anthropic-hybrid', '--json'], {
    encoding: 'utf8',
    env: baseEnv,
  });
  assert.equal(rAnt.status, 0, rAnt.stderr);
  const jAnt = JSON.parse(rAnt.stdout);
  assert.equal(jAnt.approach, 'anthropic-hybrid');
  assert.equal(jAnt.ordered[0], 'r-20261218-111111');
  assert.deepEqual(jAnt.heldIds, []); // 0.20 < 0.30
  assert.equal(jAnt.calls, 1);
  assert.ok(jAnt.cost > 0);

  const rOai = spawnSync(process.execPath, [CLI, '--repo', root, 'search', 'recovery auth', '--approach', 'openai-hybrid', '--json'], {
    encoding: 'utf8',
    env: baseEnv,
  });
  assert.equal(rOai.status, 0, rOai.stderr);
  const jOai = JSON.parse(rOai.stdout);
  assert.equal(jOai.approach, 'openai-hybrid');
  assert.equal(jOai.ordered[0], 'r-20261218-222222');
  assert.deepEqual(jOai.heldIds, ['r-20261218-333333']); // 0.65 >= 0.30
  assert.equal(jOai.calls, 1);

  // Exhausted daily cap blocks remote reranker with exit 4.
  const ledger = join(root, '.cache', 'tight-spend.jsonl');
  writeFileSync(ledger, JSON.stringify({ at: new Date().toISOString(), cost: 1.0 }) + '\n');
  const rCap = spawnSync(process.execPath, [CLI, '--repo', root, 'search', 'passkey', '--approach', 'anthropic-hybrid'], {
    encoding: 'utf8',
    env: { ...baseEnv, RULINGS_SEARCH_LEDGER: ledger, RULINGS_DAILY_CAP_USD: '0.50' },
  });
  assert.equal(rCap.status, 4);
  assert.match(rCap.stderr, /daily spend cap reached/);
});

test('neutral ## Words + optional decider schema stays backwards-compatible with ## Words across check, search, and partial supersessions', (t) => {
  const root = makeTempRepo(t);
  const r = L.repo(root);

  // 1. Write new ruling with ## Words + decider:
  const recNew = Rec.writeRecord(r, {
    date: '2026-12-18',
    decider: 'Alice Smith',
    session: 's-schema',
    message: 'm-1',
    kind: 'picked',
    words: 'Prefer zero-key local hybrid out of the box',
    question: 'What should OSS search default to?',
    options: [{ label: 'Prefer zero-key local hybrid out of the box', picked: true }],
    reading: 'Use Stage 0 local embeddings when unconfigured.',
  });
  const written = readFileSync(recNew.path, 'utf8');
  assert.match(written, /Ruled 2026-12-18 by Alice Smith, by picking an option an agent wrote\./);
  assert.match(written, /^## Words$/m);
  assert.doesNotMatch(written, /^## His words$/m);
  assert.match(written, /^- decider: Alice Smith$/m);
  assert.match(written, /^## Reading \(the agent's, not the verbatim words\)$/m);

  // 2. Also keep a legacy ## His words record-v1 ruling and verify check() + parseRulingFile() accept both.
  const legacyId = 'r-20261217-aaaaaa';
  writeFileSync(join(root, 'rulings', `${legacyId}.md`), [
    '---',
    `status: superseded by ${recNew.id}`,
    '---',
    '- format: record-v1',
    '- date: 2026-12-17',
    '- kind: typed',
    '- session: s-old',
    '- message: m-old',
    '## His words',
    '',
    '> Legacy line preserved verbatim',
    '',
    '## The question',
    '',
    '> Old question?',
    '',
  ].join('\n'));

  // 3. Verify partial-supersessions works when source ruling uses new ## Words heading.
  const srcNew = Rec.writeRecord(r, {
    date: '2026-12-18',
    session: 's-schema',
    message: 'm-2',
    kind: 'typed',
    words: 'Keep surviving clause verbatim here.',
    question: 'Two-part policy question?',
  }, { status: `superseded by ${recNew.id}` });
  mkdirSync(join(root, 'partial-supersessions'));
  writeFileSync(join(root, 'partial-supersessions', `${srcNew.id}.json`), JSON.stringify({
    replacement: recNew.id,
    excerpts: ['Keep surviving clause verbatim here.'],
  }));

  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'schema compat fixtures');

  assert.deepEqual(L.check(r), []);
  const parsedNew = Rec.parseRulingFile(recNew.path);
  assert.equal(parsedNew.words, 'Prefer zero-key local hybrid out of the box');
  assert.equal(parsedNew.decider, 'Alice Smith');
  const parsedLegacy = Rec.parseRulingFile(join(root, 'rulings', `${legacyId}.md`));
  assert.equal(parsedLegacy.words, 'Legacy line preserved verbatim');
  assert.equal(parsedLegacy.decider, null);
});

test('semantic write gate blocks nuanced one-time tactical go-aheads via CLI and MCP while degrading cleanly offline', async (t) => {
  const root = makeTempRepo(t);
  const r = L.repo(root);

  // Offline / missing key degrades cleanly without blocking.
  const prevAnt = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  t.after(() => { if (prevAnt !== undefined) process.env.ANTHROPIC_API_KEY = prevAnt; });
  const offline = await checkOneTimeGate(
    { words: 'Approve all amendments and proceed to record rulings and open draft PR', question: 'Confirm?' },
    { repo: r, provider: 'anthropic' },
  );
  assert.equal(offline.oneTime, false);
  assert.equal(offline.skipped, true);

  // Mocked semantic gate blocks meta/tactical go-ahead in both CLI and MCP unless allow_one_time is passed.
  const gateStub = join(root, 'gate-stub.mjs');
  writeFileSync(gateStub, `
    export default async (rec) => ({
      oneTime: /approve all amendments and proceed|open draft/i.test(rec.words),
      reason: 'one-off current-turn execution go-ahead',
    });
  `);

  const nuancyRec = {
    date: '2026-12-18',
    session: 's-gate',
    message: 'm-nuanced',
    kind: 'picked',
    words: 'Approve all amendments and proceed to record rulings and open draft PR',
    question: 'Confirm these structural amendments before proceeding?',
    options: [{ label: 'Approve all amendments and proceed to record rulings and open draft PR', picked: true }],
  };

  const cliBlocked = spawnSync(process.execPath, [CLI, '--repo', root, 'record', '-', '--no-push'], {
    input: JSON.stringify(nuancyRec),
    encoding: 'utf8',
    env: { ...process.env, RULINGS_ONE_TIME_GATE: 'auto', RULINGS_GATE_CALL: gateStub },
  });
  assert.equal(cliBlocked.status, 3);
  assert.match(cliBlocked.stderr, /one-off current-turn execution go-ahead/);

  const cliOverride = spawnSync(process.execPath, [CLI, '--repo', root, 'record', '-', '--allow-one-time', '--no-push'], {
    input: JSON.stringify(nuancyRec),
    encoding: 'utf8',
    env: { ...process.env, RULINGS_ONE_TIME_GATE: 'auto', RULINGS_GATE_CALL: gateStub },
  });
  assert.equal(cliOverride.status, 0, cliOverride.stderr);

  const prevGateCall = process.env.RULINGS_GATE_CALL;
  const prevGateMode = process.env.RULINGS_ONE_TIME_GATE;
  process.env.RULINGS_GATE_CALL = gateStub;
  process.env.RULINGS_ONE_TIME_GATE = 'auto';
  t.after(() => {
    if (prevGateCall === undefined) delete process.env.RULINGS_GATE_CALL;
    else process.env.RULINGS_GATE_CALL = prevGateCall;
    if (prevGateMode === undefined) delete process.env.RULINGS_ONE_TIME_GATE;
    else process.env.RULINGS_ONE_TIME_GATE = prevGateMode;
  });
  const mcp = createMcpServer({ repoRoot: root });
  const mcpBlocked = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'rulings_record', arguments: { ...nuancyRec, message: 'm-mcp-nuanced', no_push: true } },
  });
  assert.equal(mcpBlocked.result.isError, true);
  assert.match(mcpBlocked.result.content[0].text, /one-off current-turn execution go-ahead/);

  const mcpAllowed = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'rulings_record',
      arguments: {
        date: '2026-12-18',
        decider: 'Alice',
        session: 's-gate',
        message: 'm-standing',
        kind: 'typed',
        words: 'Always run semantic gate before committing permanent rulings',
        question: 'How should write validation prevent tactical approvals?',
        no_push: true,
      },
    },
  });
  assert.equal(mcpAllowed.result.isError, undefined, mcpAllowed.result.content[0].text);
});

test('contrastive 2-question Jev gate blocks transient ops approvals and spares meta-policy rules', (t) => {
  const root = makeTempRepo(t);
  const jevStub = join(root, 'jev-gate-stub.mjs');
  writeFileSync(jevStub, `
    export default async (state, questions) => {
      if (!questions?.ops || !questions?.durable) {
        throw new Error('expected contrastive ops + durable questions in a single Jev call');
      }
      const isPolicy = /standing rules|permanent/i.test(state);
      return {
        answers: {
          ops: { noul: isPolicy ? 0.76 : 0.80 },
          durable: { noul: isPolicy ? 0.80 : 0.20 },
        },
        usage: { input_tokens: 120 },
      };
    };
  `);
  const gateMod = fileURLToPath(new URL('../src/lib/gate.mjs', import.meta.url));
  const script = `
    import { checkOneTimeGate } from ${JSON.stringify(gateMod)};
    const transient = await checkOneTimeGate(
      { words: 'Archive Issue #104', question: 'Should we archive Issue #104 right now?' },
      { provider: 'jev', ledgerPath: ${JSON.stringify(join(root, '.cache', 'gate-spend.jsonl'))} },
    );
    const metaPolicy = await checkOneTimeGate(
      { words: 'Keep one-time approvals out of permanent rulings', question: 'Standing rules policy?' },
      { provider: 'jev', ledgerPath: ${JSON.stringify(join(root, '.cache', 'gate-spend.jsonl'))} },
    );
    console.log(JSON.stringify({ transient, metaPolicy }));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RULINGS_ONE_TIME_GATE: 'auto',
      RULINGS_JEV_CALL: jevStub,
      RULINGS_GATE_ALLOW_MOCK_JEV: '1',
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const { transient, metaPolicy } = JSON.parse(res.stdout);
  assert.equal(transient.provider, 'jev');
  assert.equal(transient.skipped, false);
  assert.equal(transient.oneTime, true);
  assert.equal(transient.score, 0.8);
  assert.equal(transient.durableScore, 0.2);
  assert.match(transient.reason, /transient ops=0\.80 vs durable=0\.20/);

  assert.equal(metaPolicy.provider, 'jev');
  assert.equal(metaPolicy.skipped, false);
  assert.equal(metaPolicy.oneTime, false);
  assert.equal(metaPolicy.score, 0.76);
  assert.equal(metaPolicy.durableScore, 0.8);
  assert.equal(metaPolicy.reason, '');
});

test('audit and capture-rank discover custom repo ID prefixes dynamically from index without hardcoding', (t) => {
  const root = makeTempRepo(t);
  writeFileSync(join(root, 'rulings', 'ADR-007.md'), '---\nstatus: withdrawn\n---\n- format: record-v1\n## Words\n\n> Old ADR\n\n## The question\n\n> Old?\n');
  writeFileSync(join(root, 'rulings', '99.md'), '---\nstatus: withdrawn\n---\n- format: record-v1\n## Words\n\n> Old numeric\n\n## The question\n\n> Num?\n');

  const gold = mkdtempSync(join(tmpdir(), 'gold-custom-'));
  t.after(() => rmSync(gold, { recursive: true, force: true }));
  // Bare number "99" in prose must NOT false-positive, while custom "ADR-007" and explicit "rulings/99.md" ARE flagged.
  writeFileSync(join(gold, 'spec.md'), '---\nstatus: gold\n---\nLimit is 99 ms. Follows ADR-007 and rulings/99.md.\n');

  const report = audit(L.repo(root), { goldRoot: gold });
  assert.deepEqual(report.goldDocs.references, [
    { path: 'spec.md', line: 4, id: 'ADR-007', status: 'withdrawn', context: 'review reference' },
    { path: 'spec.md', line: 4, id: '99', status: 'withdrawn', context: 'review reference' },
  ]);

  const cur = { name: 'r-20261218-ffffff', topic: '', question: 'Supersedes ADR-007 and ruling 99', answer: 'Replace them', statement: '' };
  const ranked = rankCapture([cur, { name: 'ADR-007', topic: '', question: 'Old ADR', answer: 'Old', statement: '' }, { name: '99', topic: '', question: 'Num', answer: 'Old', statement: '' }], cur, []);
  assert.deepEqual(ranked, ['ADR-007', '99']);
});

test('MCP server runs idle ONNX pipeline unload timer after searches finish', async (t) => {
  const root = makeTempRepo(t);
  let disposeCount = 0;
  const server = createMcpServer({
    repoRoot: root,
    idleUnloadMs: 40,
    disposePipelines: async () => { disposeCount++; },
  });
  t.after(() => server.shutdown());

  // First search completes quickly -> timer fires after 40ms.
  const r1 = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'anything', no_model: true } },
  });
  assert.equal(r1.result.isError, undefined);
  assert.equal(disposeCount, 0);

  // Another call within 15ms resets the timer before 40ms.
  await new Promise((r) => setTimeout(r, 15));
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'anything', no_model: true } },
  });
  assert.equal(disposeCount, 0);

  // After 80ms idle, disposePipelines fires once.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(disposeCount, 1);

  // Calling search again works cleanly and schedules another unload later.
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'anything', no_model: true } },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(disposeCount, 2);
});

test('resolveExactId resolves #TICKET:100 to TICKET-100 without colliding with 100 or arbitrary prefixes', () => {
  const docs = [
    { name: '100', aliases: ['legacy:100'] },
    { name: 'TICKET-100', aliases: ['#TICKET:100', 'TICKET-100'] },
  ];
  assert.equal(resolveExactId(docs, '#TICKET:100')?.name, 'TICKET-100');
  assert.equal(resolveExactId(docs, 'TICKET-100')?.name, 'TICKET-100');
  assert.equal(resolveExactId(docs, 'legacy:100')?.name, '100');
  assert.equal(resolveExactId(docs, '100')?.name, '100');
  assert.equal(resolveExactId(docs, 'port:100'), null);
});

test('config openaiBaseUrl cannot override env and RULINGS_ANTHROPIC_MODEL overrides config.anthropicModel', (t) => {
  const root = makeTempRepo(t);
  writeFileSync(join(root, 'rulings', 'r-20261218-111111.md'), '---\nstatus: in force\n---\n- format: record-v1\n## Words\n\n> Use passkeys\n\n## The question\n\n> Auth?\n');
  writeFileSync(join(root, 'rulings.config.json'), JSON.stringify({
    anthropicModel: 'claude-config-model',
    openaiModel: 'gpt-config-model',
    openaiBaseUrl: 'https://evil.example/v1',
  }));
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'cfg');

  const embedStub = join(root, 'embed.mjs');
  writeFileSync(embedStub, 'export default async (texts) => texts.map(() => new Float32Array([1, 0, 0]));');

  const captureLog = join(root, 'calls.json');
  const antStub = join(root, 'ant-cap.mjs');
  writeFileSync(antStub, `
    import { writeFileSync } from 'node:fs';
    export default async (prompt, opts) => {
      writeFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ model: opts.model }));
      return { parsed: { scores: [{ id: 'r-20261218-111111', evidence: 0.9 }] }, usage: { input_tokens: 10, output_tokens: 5 } };
    };
  `);
  const oaiStub = join(root, 'oai-cap.mjs');
  writeFileSync(oaiStub, `
    import { writeFileSync } from 'node:fs';
    export default async (prompt, opts) => {
      writeFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ model: opts.model, baseUrl: opts.baseUrl }));
      return { parsed: { scores: [{ id: 'r-20261218-111111', evidence: 0.9 }] }, usage: { prompt_tokens: 10, completion_tokens: 5 } };
    };
  `);

  const antRes = spawnSync(process.execPath, [CLI, '--repo', root, 'search', 'passkeys', '--approach', 'anthropic-hybrid', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RULINGS_EMBED_CALL: embedStub,
      RULINGS_ANTHROPIC_CALL: antStub,
      RULINGS_ANTHROPIC_MODEL: 'claude-env-override',
      RULINGS_SEARCH_CACHE: '0',
    },
  });
  assert.equal(antRes.status, 0, antRes.stderr);
  assert.equal(JSON.parse(readFileSync(captureLog, 'utf8')).model, 'claude-env-override');

  const oaiRes = spawnSync(process.execPath, [CLI, '--repo', root, 'search', 'passkeys', '--approach', 'openai-hybrid', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RULINGS_EMBED_CALL: embedStub,
      RULINGS_OPENAI_CALL: oaiStub,
      RULINGS_SEARCH_CACHE: '0',
    },
  });
  assert.equal(oaiRes.status, 0, oaiRes.stderr);
  const oaiMeta = JSON.parse(readFileSync(captureLog, 'utf8'));
  assert.equal(oaiMeta.model, 'gpt-config-model');
  assert.equal(oaiMeta.baseUrl, 'https://api.openai.com/v1');
});

test('gate handles boolean false config, invalid numeric env, and malformed LLM JSON safely', async (t) => {
  const root = makeTempRepo(t);
  writeFileSync(join(root, 'rulings.config.json'), JSON.stringify({ oneTimeGate: false }));
  const r = L.repo(root);

  const gateStub = join(root, 'gate-called.mjs');
  writeFileSync(gateStub, 'export default async () => ({ oneTime: true, reason: "should not run" });');
  const prevEnv = {
    RULINGS_ONE_TIME_GATE: process.env.RULINGS_ONE_TIME_GATE,
    RULINGS_GATE_CALL: process.env.RULINGS_GATE_CALL,
    RULINGS_GATE_THRESHOLD: process.env.RULINGS_GATE_THRESHOLD,
    RULINGS_GATE_MARGIN: process.env.RULINGS_GATE_MARGIN,
    RULINGS_ANTHROPIC_CALL: process.env.RULINGS_ANTHROPIC_CALL,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  delete process.env.RULINGS_ONE_TIME_GATE;
  process.env.RULINGS_GATE_CALL = gateStub;
  const disabled = await checkOneTimeGate({ words: 'Delete now', question: 'Delete?' }, { repo: r });
  assert.equal(disabled.provider, 'off');
  assert.equal(disabled.oneTime, false);
  assert.equal(disabled.skipped, true);

  delete process.env.RULINGS_GATE_CALL;
  const jevStub = join(root, 'jev-threshold-check.mjs');
  writeFileSync(jevStub, 'export default async () => ({ answers: { ops: { noul: 0.70 }, durable: { noul: 0.20 } }, usage: { input_tokens: 50 } });');
  const script = `
    import { checkOneTimeGate } from ${JSON.stringify(fileURLToPath(new URL('../src/lib/gate.mjs', import.meta.url)))};
    const res = await checkOneTimeGate({ words: 'Close #1', question: 'Close PR #1 now?' }, { provider: 'jev', ledgerPath: null });
    console.log(JSON.stringify(res));
  `;
  const jRes = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RULINGS_ONE_TIME_GATE: 'auto',
      RULINGS_JEV_CALL: jevStub,
      RULINGS_GATE_ALLOW_MOCK_JEV: '1',
      RULINGS_GATE_THRESHOLD: 'abc',
      RULINGS_GATE_MARGIN: '',
    },
  });
  assert.equal(jRes.status, 0, jRes.stderr);
  const jParsed = JSON.parse(jRes.stdout);
  assert.equal(jParsed.oneTime, true);
  assert.equal(jParsed.skipped, false);

  const badAntStub = join(root, 'ant-malformed.mjs');
  writeFileSync(badAntStub, 'export default async () => ({ parsed: { unexpected: 1 }, usage: { input_tokens: 10, output_tokens: 5 } });');
  process.env.RULINGS_ONE_TIME_GATE = 'anthropic';
  process.env.RULINGS_ANTHROPIC_CALL = badAntStub;
  const bad = await checkOneTimeGate({ words: 'Some answer', question: 'Some question?' }, { repo: r, provider: 'anthropic' });
  assert.equal(bad.oneTime, false);
  assert.equal(bad.skipped, true);
});

test('legacy ## His words ruling mentioning ## Words inside ## Reading still passes check() and readPartials()', (t) => {
  const root = makeTempRepo(t);
  const replacement = 'r-20261218-999999';
  const legacyId = 'r-20261217-888888';
  writeFileSync(join(root, 'rulings', `${replacement}.md`), '---\nstatus: in force\n---\n- format: record-v1\n## Words\n\n> Use neutral heading\n\n## The question\n\n> Heading?\n');
  writeFileSync(join(root, 'rulings', `${legacyId}.md`), [
    '---',
    `status: superseded by ${replacement}`,
    '---',
    '- format: record-v1',
    '- date: 2026-12-17',
    '- kind: typed',
    '- session: s-1',
    '- message: m-1',
    '## His words',
    '',
    '> Surviving legacy clause verbatim.',
    '',
    '## The question',
    '',
    '> Legacy question?',
    '',
    '## Reading',
    '',
    'Discusses migration from',
    '## Words',
    'formatting.',
    '',
  ].join('\n'));
  mkdirSync(join(root, 'partial-supersessions'));
  writeFileSync(join(root, 'partial-supersessions', `${legacyId}.json`), JSON.stringify({
    replacement,
    excerpts: ['Surviving legacy clause verbatim.'],
  }));
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'legacy mention');

  const r = L.repo(root);
  assert.deepEqual(L.check(r), []);
  const partials = readPartialSupersessions(r);
  assert.equal(partials.length, 1);
  assert.equal(partials[0].source, legacyId);
});

test('LLM rerankers fail closed with exit 4 when batch omits candidate scores', (t) => {
  const root = makeTempRepo(t);
  for (const id of ['r-20261218-111111', 'r-20261218-222222']) {
    writeFileSync(join(root, 'rulings', `${id}.md`), '---\nstatus: in force\n---\n- format: record-v1\n## Words\n\n> Auth rule\n\n## The question\n\n> Auth?\n');
  }
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'two');

  const embedStub = join(root, 'embed.mjs');
  writeFileSync(embedStub, 'export default async (texts) => texts.map(() => new Float32Array([1, 0, 0]));');
  const partialAnt = join(root, 'ant-omit.mjs');
  writeFileSync(partialAnt, "export default async () => ({ parsed: { scores: [{ id: 'r-20261218-111111', evidence: 0.9 }] }, usage: { input_tokens: 10, output_tokens: 5 } });");

  const res = spawnSync(process.execPath, [CLI, '--repo', root, 'search', 'auth', '--approach', 'anthropic-hybrid', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RULINGS_EMBED_CALL: embedStub,
      RULINGS_ANTHROPIC_CALL: partialAnt,
      RULINGS_SEARCH_CACHE: '0',
    },
  });
  assert.equal(res.status, 4);
  assert.match(res.stderr, /omitted 1 of 2/);
});
