import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function mockedCli(t, repoSource, searchSource) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'rulings-search-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'src', 'lib'), { recursive: true });
  copyFileSync(new URL('../bin/rulings.mjs', import.meta.url), join(dir, 'bin/rulings.mjs'));
  writeFileSync(join(dir, 'src/lib/rulings.mjs'), repoSource);
  writeFileSync(join(dir, 'src/lib/record.mjs'), '');
  writeFileSync(join(dir, 'src/lib/search.mjs'), searchSource);
  writeFileSync(join(dir, 'src/lib/search-daemon.mjs'), `
    import { deepSearch } from './search.mjs';
    export function notifyDaemonWarm() {}
    export function searchViaDaemonOrLocal(repo, query, opts) { return deepSearch(repo, query, opts); }
  `);
  const [maj, min] = process.versions.node.split('.').map(Number);
  const permFlag = (maj > 22 || (maj === 22 && min >= 13)) ? '--permission' : '--experimental-permission';
  return (...args) => spawnSync(process.execPath, [permFlag, '--no-warnings', '--allow-fs-read=' + dir, join(dir, 'bin/rulings.mjs'), ...args], {
    cwd: dir, env: {}, encoding: 'utf8'
  });
}

test('search help exits before repository or search initialization', (t) => {
  const forbidden = 'throw new Error("unexpected search");';
  const run = mockedCli(t, `export function repo() { ${forbidden} }`,
    `export function search() { ${forbidden} } export function deepSearch() { ${forbidden} }`);
  for (const args of [['--help'], ['-h'], ['--json', '--help']]) {
    const res = run('search', ...args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage:.*search "<subject>"/);
    assert.match(res.stdout, /local-hybrid/);
    assert.match(res.stdout, /jev-hybrid/);
    assert.match(res.stdout, /jev-triple/);
    assert.equal(res.stderr, '');
  }
});

test('search still dispatches ordinary subjects to the selected search mode', (t) => {
  const run = mockedCli(t, 'export function repo() { return { rulings: process.cwd() }; }', `
    export function defaultApproach() { return 'jev-hybrid'; }
    export function search(repo, query) { return { mode: 'index', query }; }
    export function deepSearch(repo, query, { approach }) { return { mode: approach, query, groups: [] }; }
  `);
  const subject = 'When is --help useful?';
  for (const [mode, flags] of [['jev-hybrid', []], ['jev-triple', ['--approach', 'jev-triple']], ['jevflag', ['--approach', 'jevflag']], ['index', ['--no-model']]]) {
    const res = run('search', subject, '--json', ...flags);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).mode, mode);
    assert.equal(JSON.parse(res.stdout).query, subject);
  }
});
