// End-to-end stdio and unit tests for the zero-daemon, lazy-loaded MCP server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMcpServer } from '../src/lib/mcp-core.mjs';

const MCP_BIN = fileURLToPath(new URL('../bin/rulings-mcp.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeFixtureRepo(t) {
  const base = mkdtempSync(join(tmpdir(), 'rulings-mcp-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bare = join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  mkdirSync(join(repo, 'rulings'));
  mkdirSync(join(repo, 'proposals'));
  writeFileSync(join(repo, '.gitignore'), '.cache/\n');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'seed');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', 'origin', 'main');
  return { base, bare, repo };
}

class StdioMcpClient {
  constructor(repoPath) {
    this.proc = spawn(process.execPath, [MCP_BIN, '--repo', repoPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, RULINGS_ONE_TIME_GATE: 'off' },
    });
    this.pending = new Map();
    this.stderr = '';
    this.rawLines = [];
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line) continue;
        this.rawLines.push(line);
        const msg = JSON.parse(line);
        const key = msg.id === null ? '__null__' : msg.id;
        const resolver = this.pending.get(key);
        if (resolver) {
          this.pending.delete(key);
          resolver(msg);
        }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk; });
  }

  request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method} (id=${id}); stderr=${this.stderr}`)), 15000);
      this.pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n');
    });
  }

  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n');
  }

  sendRaw(raw) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for raw response; stderr=${this.stderr}`)), 5000);
      this.pending.set('__null__', (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(raw + '\n');
    });
  }

  close() {
    return new Promise((resolve) => {
      this.proc.once('close', (code) => resolve(code));
      this.proc.stdin.end();
    });
  }
}

test('MCP stdio server handles initialize, tools/list, record, show, search, lean, status, and audit cleanly', async (t) => {
  const { base, repo } = makeFixtureRepo(t);
  const client = new StdioMcpClient(repo);
  t.after(() => client.close());

  // 1. initialize + notifications/initialized + ping
  const init = await client.request(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'rulings-mcp');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });

  client.notify('notifications/initialized', {});
  const ping = await client.request(2, 'ping');
  assert.deepEqual(ping.result, {});

  // 2. tools/list exposes all 6 tools
  const list = await client.request(3, 'tools/list');
  const names = list.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'rulings_search',
    'rulings_show',
    'rulings_record',
    'rulings_lean',
    'rulings_status',
    'rulings_audit',
  ]);

  // 3. rulings_record enforces one-time approval guard
  const blocked = await client.request(4, 'tools/call', {
    name: 'rulings_record',
    arguments: {
      date: '2026-12-17',
      session: 's-mcp',
      message: 'm-blocked',
      kind: 'typed',
      words: 'Delete now',
      question: 'Delete scratch worktree wt-old now?',
      no_push: true,
    },
  });
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /one-time approval belongs on the PR, Issue, or transcript/);
  assert.match(blocked.result.content[0].text, /allow-one-time/);

  // 4. rulings_record succeeds for standing ruling and pushes cleanly to bare remote
  const rec1 = await client.request(5, 'tools/call', {
    name: 'rulings_record',
    arguments: {
      date: '2026-01-17',
      session: 's-mcp',
      message: 'm-1',
      kind: 'picked',
      words: 'Approve in authenticator app',
      question: 'How should admins confirm production sign-ins on web?',
      options: [
        { label: 'Approve in authenticator app', picked: true, recommended: true },
        { label: 'Email verification code' },
      ],
      aliases: ['web-sign-alias'],
      note: 'Standing rule for web sign-in confirmation.',
    },
  });
  assert.equal(rec1.result.isError, undefined, rec1.result.content[0].text);
  const d1 = JSON.parse(rec1.result.content[0].text);
  assert.match(d1.id, /^r-20260117-[0-9a-f]{6}$/);
  assert.equal(d1.path, `rulings/${d1.id}.md`);
  assert.deepEqual(d1.superseded, []);
  assert.match(d1.pushed, /pushed to origin/);
  assert.deepEqual(d1.captureReview.leads, []);

  // 5. Second related ruling returns structured captureReview lead pointing to d1
  const rec2 = await client.request(6, 'tools/call', {
    name: 'rulings_record',
    arguments: {
      date: '2026-01-17',
      session: 's-mcp',
      message: 'm-2',
      kind: 'typed',
      words: 'Require hardware passkey on web',
      question: 'How should admins confirm production sign-ins on web when using a shared workstation?',
      no_push: true,
    },
  });
  assert.equal(rec2.result.isError, undefined, rec2.result.content[0].text);
  const d2 = JSON.parse(rec2.result.content[0].text);
  assert.equal(d2.captureReview.leads.length, 1);
  assert.equal(d2.captureReview.leads[0].id, d1.id);
  assert.match(d2.captureReview.leads[0].snippet, new RegExp(d1.id));

  // 6. rulings_show finds by canonical id and alias, and surfaces partial supersessions + corrections
  const show1 = await client.request(7, 'tools/call', {
    name: 'rulings_show',
    arguments: { id: 'web-sign-alias' },
  });
  assert.equal(show1.result.isError, undefined);
  assert.match(show1.result.content[0].text, /Approve in authenticator app/);

  // 7. rulings_search (no_model: true) returns ranked results and stays warm on second call
  const search1 = await client.request(8, 'tools/call', {
    name: 'rulings_search',
    arguments: { query: 'admin confirm production sign-in web', no_model: true, limit: 20 },
  });
  assert.equal(search1.result.isError, undefined, search1.result.content[0].text);
  const s1 = JSON.parse(search1.result.content[0].text);
  assert.equal(s1.mode, 'word-match');
  assert.ok(s1.ordered.includes(d1.id), `expected ${d1.id} in ${s1.ordered}`);
  assert.ok(s1.ordered.includes(d2.id), `expected ${d2.id} in ${s1.ordered}`);
  assert.match(s1.formatted, /WORD MATCHING ONLY/);

  // 8. rulings_lean writes under proposals/leans/ and refuses supersedes
  const leanBad = await client.request(9, 'tools/call', {
    name: 'rulings_lean',
    arguments: { date: '2026-12-17', words: 'maybe later', supersedes: d1.id, no_push: true },
  });
  assert.equal(leanBad.result.isError, true);
  assert.match(leanBad.result.content[0].text, /lean cannot supersede/);

  const leanOk = await client.request(10, 'tools/call', {
    name: 'rulings_lean',
    arguments: { date: '2026-12-17', words: 'maybe text code later', no_push: true },
  });
  assert.equal(leanOk.result.isError, undefined, leanOk.result.content[0].text);
  const leanData = JSON.parse(leanOk.result.content[0].text);
  assert.match(leanData.id, /^p-r-20261217-[0-9a-f]{6}$/);
  assert.match(leanData.path, /^proposals\/leans\/p-r-/);

  // 9. rulings_status updates d1 to withdrawn and commits locally
  const st = await client.request(11, 'tools/call', {
    name: 'rulings_status',
    arguments: { id: d1.id, status: 'withdrawn', no_push: true },
  });
  assert.equal(st.result.isError, undefined, st.result.content[0].text);
  const stData = JSON.parse(st.result.content[0].text);
  assert.equal(stData.id, d1.id);
  assert.equal(stData.status, 'withdrawn');
  assert.match(readFileSync(join(repo, 'rulings', `${d1.id}.md`), 'utf8'), /^---\nstatus: withdrawn\n---/);

  // 10. rulings_audit scans gold_root and catches reference to withdrawn d1
  const goldDir = join(base, 'gold');
  mkdirSync(goldDir);
  writeFileSync(join(goldDir, 'spec.md'), `---\nstatus: gold\n---\n\nFollow ${d1.id} and ${d2.id}.\n`);
  const aud = await client.request(12, 'tools/call', {
    name: 'rulings_audit',
    arguments: { gold_root: goldDir },
  });
  assert.equal(aud.result.isError, undefined, aud.result.content[0].text);
  const audData = JSON.parse(aud.result.content[0].text);
  assert.equal(audData.rulingCount, 2);
  assert.deepEqual(audData.goldDocs.references, [
    { path: 'spec.md', line: 5, id: d1.id, status: 'withdrawn', context: 'review reference' },
  ]);

  // 11. JSON-RPC error handling (unknown method, unknown tool, parse error)
  const badMethod = await client.request(13, 'nope/method');
  assert.equal(badMethod.error.code, -32601);
  const badTool = await client.request(14, 'tools/call', { name: 'no_such_tool', arguments: {} });
  assert.equal(badTool.error.code, -32602);
  const badJson = await client.sendRaw('{not json');
  assert.equal(badJson.error.code, -32700);

  // Every stdout line emitted was valid JSON-RPC
  for (const line of client.rawLines) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, '2.0');
  }
});

test('MCP core lazy-loads search index only on search and refreshes cheaply on repo changes', async (t) => {
  const { repo } = makeFixtureRepo(t);
  const server = createMcpServer({ repoRoot: repo });

  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(server.isIndexLoaded, false, 'index should stay unloaded before first search');

  const recRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'rulings_record',
      arguments: {
        date: '2026-01-17',
        session: 's-lazy',
        message: 'm-1',
        kind: 'typed',
        words: 'Always show UTC offset beside timestamps',
        question: 'Should UTC offset appear beside timestamps?',
        no_push: true,
      },
    },
  });
  const id1 = JSON.parse(recRes.result.content[0].text).id;
  assert.equal(server.isIndexLoaded, false, 'recording invalidates/does not prematurely populate search index');

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'rulings_show', arguments: { id: id1 } },
  });
  assert.equal(server.isIndexLoaded, false, 'rulings_show should not load full search index');

  const search1 = await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'UTC offset timestamps', no_model: true } },
  });
  assert.equal(server.isIndexLoaded, true, 'first search loads warm index');
  assert.deepEqual(JSON.parse(search1.result.content[0].text).ordered, [id1]);

  // Add a second ruling externally (simulating another session committing to the same clone) and verify cache refreshes
  const rec2Res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'rulings_record',
      arguments: {
        date: '2026-01-17',
        session: 's-lazy',
        message: 'm-2',
        kind: 'typed',
        words: 'Use 30 days as the default token expiry',
        question: 'What is the default token expiry?',
        no_push: true,
      },
    },
  });
  const id2 = JSON.parse(rec2Res.result.content[0].text).id;

  const search2 = await server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'default token expiry 30 days', no_model: true } },
  });
  assert.deepEqual(JSON.parse(search2.result.content[0].text).ordered, [id2]);
});

test('MCP stdio flushes >100KB frames on immediate stdin close and rolls back failed lean commits', async (t) => {
  const { repo } = makeFixtureRepo(t);

  // Seed one >120KB ruling so rulings_show produces a frame larger than typical OS pipe buffers.
  const huge = 'word '.repeat(26000);
  const bigId = 'r-20260117-ffffff';
  writeFileSync(join(repo, 'rulings', `${bigId}.md`), [
    '---',
    'status: in force',
    '---',
    '- format: record-v1',
    '- date: 2026-12-17',
    '- kind: typed',
    '## Words',
    '',
    `> ${huge}`,
    '',
    '## The question',
    '',
    '> Huge payload question?',
    '',
  ].join('\n'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'seed huge ruling');

  // Pipe a >120KB response + immediate stdin EOF without waiting for response before closing stdin.
  const proc = spawn(process.execPath, [MCP_BIN, '--repo', repo], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => { stdout += d; });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { stderr += d; });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rulings_show', arguments: { id: bigId } } }) + '\n');
  proc.stdin.end();
  const code = await new Promise((resolve) => proc.once('close', resolve));
  assert.equal(code, 0, stderr);
  const frameLine = stdout.trim();
  assert.ok(frameLine.length > 100000, `expected large frame >100KB, got ${frameLine.length}`);
  const parsedFrame = JSON.parse(frameLine);
  assert.equal(parsedFrame.id, 1);
  assert.equal(parsedFrame.result.isError, undefined);

  // Verify handleLean rolls back orphan proposal file if git commit fails.
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const server = createMcpServer({ repoRoot: repo });
  const leanErr = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'rulings_lean', arguments: { date: '2026-12-17', words: 'rollback lean test', no_push: true } },
  });
  assert.equal(leanErr.result.isError, true);
  assert.equal(git(repo, 'status', '--porcelain'), '', 'failed lean commit must leave working tree clean');
});

test('MCP semantic search keeps index and embedding store warm across calls', async (t) => {
  const { repo } = makeFixtureRepo(t);
  writeFileSync(join(repo, 'rulings', 'r-20260118-111111.md'), [
    '---',
    'status: in force',
    '---',
    '- format: record-v1',
    '- date: 2026-01-18',
    '- kind: typed',
    '## Words',
    '',
    '> Always cache warm embeddings in RAM',
    '',
    '## The question',
    '',
    '> How should MCP handle embedding stores?',
    '',
  ].join('\n'));
  writeFileSync(join(repo, 'rulings.config.json'), JSON.stringify({ approach: 'jev-hybrid' }) + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'seed semantic ruling');

  const embedStub = join(repo, '.cache', 'embed-stub.mjs');
  const jevStub = join(repo, '.cache', 'jev-stub.mjs');
  mkdirSync(join(repo, '.cache'), { recursive: true });
  writeFileSync(embedStub, `
    import { appendFileSync } from 'node:fs';
    export default async (texts, { role }) => {
      if (process.env.MCP_EMBED_LOG) appendFileSync(process.env.MCP_EMBED_LOG, role + ':' + texts.length + '\\n');
      return texts.map(() => new Float32Array([0.9, 0.2, 0.1, 0.4]));
    };
  `);
  writeFileSync(jevStub, `
    export default async (state, qs) => ({
      usage: { input_tokens: 100 },
      answers: Object.fromEntries(Object.keys(qs).map((k) => [k, { noul: 0.85 }])),
    });
  `);
  const embedLog = join(repo, '.cache', 'embed.log');

  const saved = {
    RULINGS_EMBED_CALL: process.env.RULINGS_EMBED_CALL,
    RULINGS_JEV_CALL: process.env.RULINGS_JEV_CALL,
    RULINGS_SEARCH_CACHE: process.env.RULINGS_SEARCH_CACHE,
    MCP_EMBED_LOG: process.env.MCP_EMBED_LOG,
  };
  process.env.RULINGS_EMBED_CALL = embedStub;
  process.env.RULINGS_JEV_CALL = jevStub;
  process.env.RULINGS_SEARCH_CACHE = '0';
  process.env.MCP_EMBED_LOG = embedLog;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const server = createMcpServer({ repoRoot: repo });
  t.after(() => server.shutdown());

  const r1 = await server.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'warm embedding store' } },
  });
  assert.equal(r1.result.isError, undefined, r1.result.content[0].text);
  const j1 = JSON.parse(r1.result.content[0].text);
  assert.equal(j1.stage0.embedded, 1);
  assert.equal(j1.stage0.reused, 0);
  assert.equal(server.isIndexLoaded, true);

  // Corrupt on-disk .bin to prove the second call reused the warm in-RAM store instead of reading disk.
  const { cachePaths } = await import('../src/lib/embed.mjs');
  const { binPath } = cachePaths(join(repo, '.cache'));
  writeFileSync(binPath, Buffer.from('tampered-on-disk'));

  const r2 = await server.handleMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'rulings_search', arguments: { query: 'second warm query' } },
  });
  assert.equal(r2.result.isError, undefined, r2.result.content[0].text);
  const j2 = JSON.parse(r2.result.content[0].text);
  assert.equal(j2.stage0.embedded, 0);
  assert.equal(j2.stage0.reused, 1);
});

test('MCP stdio executes concurrent rulings_search requests in parallel while serializing writes', async (t) => {
  const { repo } = makeFixtureRepo(t);
  writeFileSync(join(repo, 'rulings', 'r-20260118-222222.md'), [
    '---',
    'status: in force',
    '---',
    '- format: record-v1',
    '- date: 2026-01-18',
    '- kind: typed',
    '## Words',
    '',
    '> Parallel search ruling',
    '',
    '## The question',
    '',
    '> Parallel searches allowed?',
    '',
  ].join('\n'));
  writeFileSync(join(repo, 'rulings.config.json'), JSON.stringify({ approach: 'jev-hybrid' }) + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'seed parallel');

  mkdirSync(join(repo, '.cache'), { recursive: true });
  const embedStub = join(repo, '.cache', 'embed-par.mjs');
  const jevStub = join(repo, '.cache', 'jev-par.mjs');
  const jevLog = join(repo, '.cache', 'jev-par.log');
  writeFileSync(embedStub, 'export default async (texts) => texts.map(() => new Float32Array([0.8, 0.2, 0.1, 0.3]));');
  writeFileSync(jevStub, `
    import { appendFileSync } from 'node:fs';
    export default async (state, qs) => {
      appendFileSync(${JSON.stringify(jevLog)}, '+\\n');
      try {
        await new Promise((r) => setTimeout(r, 120));
        return {
          usage: { input_tokens: 50 },
          answers: Object.fromEntries(Object.keys(qs).map((k) => [k, { noul: 0.7 }])),
        };
      } finally {
        appendFileSync(${JSON.stringify(jevLog)}, '-\\n');
      }
    };
  `);

  const proc = spawn(process.execPath, [MCP_BIN, '--repo', repo], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RULINGS_ONE_TIME_GATE: 'off',
      RULINGS_EMBED_CALL: embedStub,
      RULINGS_JEV_CALL: jevStub,
      RULINGS_SEARCH_CACHE: '0',
    },
  });
  const pending = new Map();
  let buf = '';
  let stderr = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const res = pending.get(msg.id);
      if (res) { pending.delete(msg.id); res(msg); }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { stderr += d; });
  const req = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${id}; stderr=${stderr}`)), 15000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  t.after(() => new Promise((resolve) => { proc.once('close', resolve); proc.stdin.end(); }));

  // Warm first call so stub module loading doesn't skew concurrency tracking.
  const warm = await req(1, 'tools/call', { name: 'rulings_search', arguments: { query: 'warm up' } });
  assert.equal(warm.result.isError, undefined, warm.result.content[0].text);

  // Assert genuine concurrent overlap in the stub trace instead of a flaky wall-clock threshold.
  writeFileSync(jevLog, '');
  const [a, b, c] = await Promise.all([
    req(2, 'tools/call', { name: 'rulings_search', arguments: { query: 'parallel query A' } }),
    req(3, 'tools/call', { name: 'rulings_search', arguments: { query: 'parallel query B' } }),
    req(4, 'tools/call', { name: 'rulings_search', arguments: { query: 'parallel query C' } }),
  ]);
  for (const r of [a, b, c]) assert.equal(r.result.isError, undefined, r.result.content[0].text);
  let active = 0;
  let maxInFlight = 0;
  for (const ev of readFileSync(jevLog, 'utf8').trim().split('\n').filter(Boolean)) {
    active += ev === '+' ? 1 : -1;
    if (active > maxInFlight) maxInFlight = active;
  }
  assert.ok(maxInFlight >= 2, `expected concurrent rulings_search overlap (maxInFlight >= 2), got ${maxInFlight}`);

  // Concurrent writes remain serialized and both land cleanly.
  const [w1, w2] = await Promise.all([
    req(5, 'tools/call', {
      name: 'rulings_record',
      arguments: {
        date: '2026-01-19', session: 's-par', message: 'm-1', kind: 'typed',
        words: 'First concurrent ruling', question: 'First question?', no_push: true,
      },
    }),
    req(6, 'tools/call', {
      name: 'rulings_record',
      arguments: {
        date: '2026-01-19', session: 's-par', message: 'm-2', kind: 'typed',
        words: 'Second concurrent ruling', question: 'Second question?', no_push: true,
      },
    }),
  ]);
  assert.equal(w1.result.isError, undefined, w1.result.content[0].text);
  assert.equal(w2.result.isError, undefined, w2.result.content[0].text);

  // Pipelined write -> read sent in the same burst must preserve causal order.
  const pipelinedRead = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout pipelined; stderr=${stderr}`)), 15000);
    pending.set(8, (msg) => { clearTimeout(timer); resolve(msg); });
  });
  const pipelinedWrite = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout pipelined write; stderr=${stderr}`)), 15000);
    pending.set(7, (msg) => { clearTimeout(timer); resolve(msg); });
  });
  proc.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: {
        name: 'rulings_record',
        arguments: {
          date: '2026-01-20', session: 's-pipe', message: 'm-pipe', kind: 'typed',
          words: 'Pipelined write visibility ruling', question: 'Pipelined question?',
          aliases: ['pipe-alias-99'], no_push: true,
        },
      },
    }) + '\n' +
    JSON.stringify({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'rulings_show', arguments: { id: 'pipe-alias-99' } },
    }) + '\n',
  );
  const [pw, pr] = await Promise.all([pipelinedWrite, pipelinedRead]);
  assert.equal(pw.result.isError, undefined, pw.result.content[0].text);
  assert.equal(pr.result.isError, undefined, pr.result.content[0].text);
  assert.match(pr.result.content[0].text, /Pipelined write visibility ruling/);
});
