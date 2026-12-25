import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
const MCP_BIN = fileURLToPath(new URL('../bin/rulings-mcp.mjs', import.meta.url));
const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('CLI --version and --help work cleanly outside a rulings repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rulings-cli-'));
  try {
    const ver = spawnSync(process.execPath, [BIN, '--version'], { cwd: dir, encoding: 'utf8' });
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), PKG.version);

    const help = spawnSync(process.execPath, [BIN, '--help'], { cwd: dir, encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /init \[dir\]/);
    assert.match(help.stdout, /record/);
    assert.match(help.stdout, /search/);
    assert.doesNotMatch(help.stdout, /^import /m);

    const initHelp = spawnSync(process.execPath, [BIN, 'init', '--help'], { cwd: dir, encoding: 'utf8' });
    assert.equal(initHelp.status, 0, initHelp.stderr);
    assert.match(initHelp.stdout, /Usage: rulings init/);
    assert.equal(existsSync(join(dir, 'rulings')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rulings init scaffolds a new repo idempotently without clobbering existing files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rulings-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '.gitignore'), 'dist/\n');

  const initRes = spawnSync(process.execPath, [BIN, 'init', dir, '--no-model'], { encoding: 'utf8' });
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.match(initRes.stdout, /Initialized rulings repository/);
  assert.ok(existsSync(join(dir, 'rulings')));
  assert.ok(existsSync(join(dir, 'proposals')));
  assert.ok(existsSync(join(dir, '.git')));
  const gi = readFileSync(join(dir, '.gitignore'), 'utf8');
  assert.match(gi, /^dist\/$/m);
  assert.match(gi, /^\.cache\/$/m);

  // Re-running init preserves existing .gitignore without duplicating .cache/
  const initAgain = spawnSync(process.execPath, [BIN, 'init', dir, '--no-model'], { encoding: 'utf8' });
  assert.equal(initAgain.status, 0, initAgain.stderr);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8').match(/^\.cache\/$/gm)?.length, 1);

  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  const recRes = spawnSync(process.execPath, [BIN, '--repo', dir, 'record', '-', '--no-push'], {
    input: JSON.stringify({ date: '2026-01-15', decider: 'Alice', session: 's1', message: 'm1', kind: 'typed', words: 'Use immutable rulings', question: 'Decision format?' }),
    encoding: 'utf8',
    env: { ...process.env, RULINGS_ONE_TIME_GATE: 'off' },
  });
  assert.equal(recRes.status, 0, recRes.stderr);

  const checkRes = spawnSync(process.execPath, [BIN, '--repo', dir, 'check'], { encoding: 'utf8' });
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(checkRes.stdout.trim(), 'check: ok');
});

test('rulings-mcp bin responds to initialize via stdio', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rulings-mcp-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  spawnSync(process.execPath, [BIN, 'init', dir, '--no-model'], { encoding: 'utf8' });

  const child = spawn(process.execPath, [MCP_BIN, '--repo', dir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, RULINGS_ONE_TIME_GATE: 'off' },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  const resp = JSON.parse(out.trim());
  assert.equal(resp.result.serverInfo.name, 'rulings-mcp');
  assert.equal(resp.result.serverInfo.version, PKG.version);
});

test('rulings mcp starts the same server as rulings-mcp', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rulings-mcp-sub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  spawnSync(process.execPath, [BIN, 'init', dir, '--no-model'], { encoding: 'utf8' });

  for (const args of [['mcp', '--repo', dir], ['--repo', dir, 'mcp']]) {
    const child = spawn(process.execPath, [BIN, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, RULINGS_ONE_TIME_GATE: 'off' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    child.stdin.end();
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, args.join(' '));
    const [init, tools] = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(init.result.serverInfo.name, 'rulings-mcp');
    assert.equal(tools.result.tools.length, 6);
  }
});

test('server.json matches package.json', () => {
  const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  assert.equal(server.name, PKG.mcpName);
  assert.equal(server.version, PKG.version);
  assert.equal(server.packages[0].version, PKG.version);
  assert.ok(server.description.length <= 100);
});

test('rulings init avoids nested .git in existing repos, --repo trailing slash works, and bad --remote fails safely', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'rulings-parent-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  execFileSync('git', ['-C', parent, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', parent, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', parent, 'config', 'user.name', 'Test']);

  const sub = join(parent, 'decisions');
  const subInit = spawnSync(process.execPath, [BIN, 'init', sub, '--no-model'], { encoding: 'utf8' });
  assert.equal(subInit.status, 0, subInit.stderr);
  assert.equal(existsSync(join(sub, '.git')), false, 'must not create nested .git inside parent repo');

  const rec = spawnSync(process.execPath, [BIN, '--repo', `${sub}/`, 'record', '-', '--no-push', '--json'], {
    input: JSON.stringify({ date: '2026-01-15', session: 's1', message: 'm1', kind: 'typed', words: 'Trailing slash safe', question: 'Path formatting?' }),
    encoding: 'utf8',
    env: { ...process.env, RULINGS_ONE_TIME_GATE: 'off' },
  });
  assert.equal(rec.status, 0, rec.stderr);
  const parsed = JSON.parse(rec.stdout);
  assert.match(parsed.path, /^rulings\/r-/);

  const badRemote = spawnSync(process.execPath, [BIN, '--repo', sub, 'record', '-', '--remote', '--upload-pack=evil'], {
    input: JSON.stringify({ date: '2026-01-15', session: 's1', message: 'm2', kind: 'typed', words: 'Test remote guard', question: 'Remote validation?' }),
    encoding: 'utf8',
    env: { ...process.env, RULINGS_ONE_TIME_GATE: 'off' },
  });
  assert.equal(badRemote.status, 2);
  assert.match(badRemote.stderr, /requires a value/);
});

test('rulings instructions prints the agent block and init points to it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rulings-instr-'));
  try {
    const out = spawnSync(process.execPath, [BIN, 'instructions'], { cwd: dir, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /^## Decisions/);
    assert.match(out.stdout, /rulings_search/);
    assert.match(out.stdout, /rulings_record/);
    assert.match(out.stdout, /One-time approvals/);

    // RULINGS_EMBED_LOCAL_ONLY=1 skips the model download without --no-model.
    const initRes = spawnSync(process.execPath, [BIN, 'init', dir], { encoding: 'utf8', env: { ...process.env, RULINGS_EMBED_LOCAL_ONLY: '1' } });
    assert.equal(initRes.status, 0, initRes.stderr);
    assert.match(initRes.stdout, /rulings instructions >> AGENTS\.md/);
    assert.match(initRes.stdout, /claude mcp add rulings/);
    assert.match(initRes.stdout, /Optional: .*Jev reranking \(needs a TypeSafe key\)/);
    assert.doesNotMatch(initRes.stdout + initRes.stderr, /Embedding model|Downloading/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
