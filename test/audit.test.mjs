import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
const run = (repo, ...args) => spawnSync(process.execPath, [tool, '--repo', repo, ...args], { encoding: 'utf8' });
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempDir(t) {
  const path = mkdtempSync(join(tmpdir(), 'rulings-audit-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function init(path) {
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.name', 'Test');
  git(path, 'config', 'user.email', 'test@example.invalid');
}

function ruling(repo, id, status, body = '') {
  writeFileSync(join(repo, 'rulings', `${id}.md`), `---\nstatus: ${status}\n---\n\n# Ruling ${id}\n\n${body}\n`);
}

test('status rejects missing targets, self-links, and longer cycles before writing', (t) => {
  const repo = tempDir(t);
  mkdirSync(join(repo, 'rulings'));
  init(repo);
  ruling(repo, '10', 'superseded by 20');
  ruling(repo, '20', 'superseded by 30');
  ruling(repo, '30', 'in force');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');
  const head = git(repo, 'rev-parse', 'HEAD');

  for (const [target, error] of [
    ['999', /missing ruling target 999/],
    ['30', /cyclic supersession \(30 -> 30\)/],
    ['10', /cyclic supersession \(30 -> 10 -> 20 -> 30\)/],
  ]) {
    const result = run(repo, 'status', '30', 'superseded by ' + target, '--no-push');
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, error);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  }

  ruling(repo, '20', 'superseded by 10');
  ruling(repo, '30', 'superseded by 999');
  const result = run(repo, 'check');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /cyclic supersession \(10 -> 20 -> 10\)/);
  assert.match(result.stderr, /superseded by 999, which is neither/);
});

test('concurrent status writes cannot publish a cycle after a clean rebase', (t) => {
  const repo = tempDir(t);
  mkdirSync(join(repo, 'rulings'));
  init(repo);
  ruling(repo, '1', 'in force');
  ruling(repo, '2', 'in force');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');

  const remote = tempDir(t);
  git(remote, 'init', '--bare', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-u', 'origin', 'main');
  const other = tempDir(t);
  git(repo, 'clone', remote, other);
  git(other, 'config', 'user.name', 'Test');
  git(other, 'config', 'user.email', 'test@example.invalid');

  const first = run(repo, 'status', '1', 'superseded by 2');
  assert.equal(first.status, 0, first.stderr);
  const second = run(other, 'status', '2', 'superseded by 1');
  assert.equal(second.status, 2, second.stderr);
  assert.match(second.stderr, /push failed: 2: cyclic supersession/);
  assert.match(git(remote, 'show', 'main:rulings/2.md'), /^---\nstatus: in force\n/);
});

test('audit is advisory and reports inactive chains, imported flags, and possible one-time approvals', (t) => {
  const repo = tempDir(t);
  mkdirSync(join(repo, 'rulings'));
  ruling(repo, '10', 'superseded by 20');
  ruling(repo, '20', 'superseded by 30');
  ruling(repo, '30', 'held by open question 4', '## Flags (set by the importer)\n\n- possible-conflict-q4: old text');
  ruling(repo, '40', 'in force', '## Words\n\n> Land it\n\n## Question\n\n> Merge PR #6789?');

  const result = run(repo, 'audit', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.rulingCount, 4);
  assert.deepEqual(report.supersession[0], { id: '10', kind: 'inactive-terminal', chain: ['10', '20', '30'], target: '30', status: 'held by open question 4' });
  assert.deepEqual(report.holds, [{ id: '30', question: 4 }]);
  assert.deepEqual(report.conflicts[0].flags, ['possible-conflict-q4']);
  assert.deepEqual(report.possibleOneTime, [{ id: '40', status: 'in force' }]);
  assert.equal(report.goldDocs.source, null);
  assert.match(readFileSync(join(repo, 'rulings', '40.md'), 'utf8'), /status: in force/);
});

test('gold-doc scan labels historical wording and can read origin/main without using working copy edits', (t) => {
  const repo = tempDir(t);
  mkdirSync(join(repo, 'rulings'));
  ruling(repo, 'r-20260112-abcdef', 'withdrawn');
  ruling(repo, 'r-20260112-bcdefa', 'conditional');

  const gold = tempDir(t);
  init(gold);
  const line = 'See r-20260112-abcdef, r-20260112-bcdefa and r-20260112-defabc.';
  writeFileSync(join(gold, 'current.md'), `---\nstatus: gold\n---\n${line}\nPreviously: r-20260112-abcdef.\n`);
  writeFileSync(join(gold, 'old.md'), `---\nstatus: log\n---\n${line}\n`);
  git(gold, 'add', '.');
  git(gold, 'commit', '-qm', 'docs');
  const sha = git(gold, 'rev-parse', 'HEAD');
  git(gold, 'update-ref', 'refs/remotes/origin/main', sha);
  writeFileSync(join(gold, 'current.md'), 'working copy only\n');

  const fromRef = run(repo, 'audit', '--json', '--gold-repo', gold);
  assert.equal(fromRef.status, 0, fromRef.stderr);
  const docs = JSON.parse(fromRef.stdout).goldDocs;
  assert.equal(docs.source.revision, sha);
  assert.deepEqual(docs.references, [
    { path: 'current.md', line: 4, id: 'r-20260112-abcdef', status: 'withdrawn', context: 'review reference' },
    { path: 'current.md', line: 4, id: 'r-20260112-defabc', status: 'unknown', context: 'review reference' },
    { path: 'current.md', line: 5, id: 'r-20260112-abcdef', status: 'withdrawn', context: 'historical wording' },
  ]);

  // Forced color puts escape codes in the paths that git grep lists, which hid every reference.
  git(gold, 'config', 'color.ui', 'always');
  const withColor = run(repo, 'audit', '--json', '--gold-repo', gold);
  assert.equal(withColor.status, 0, withColor.stderr);
  assert.deepEqual(JSON.parse(withColor.stdout).goldDocs, docs);

  const fromRoot = run(repo, 'audit', '--json', '--gold-root', gold);
  assert.equal(fromRoot.status, 0, fromRoot.stderr);
  assert.deepEqual(JSON.parse(fromRoot.stdout).goldDocs, { source: { root: gold, revision: null }, references: [] });
});

test('gold-doc scan reads a subdirectory and skips submodules', (t) => {
  const repo = tempDir(t);
  mkdirSync(join(repo, 'rulings'));
  ruling(repo, 'r-20260112-abcdef', 'withdrawn');
  const doc = '---\nstatus: gold\n---\nSee r-20260112-abcdef.\n';

  const other = tempDir(t);
  init(other);
  writeFileSync(join(other, 'theirs.md'), doc);
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'docs');

  const gold = tempDir(t);
  init(gold);
  mkdirSync(join(gold, 'docs'));
  writeFileSync(join(gold, 'docs', 'in.md'), doc);
  writeFileSync(join(gold, 'out.md'), doc);
  git(gold, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other, 'sub');
  git(gold, 'add', '.');
  git(gold, 'commit', '-qm', 'docs');
  git(gold, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(gold, 'config', 'submodule.recurse', 'true');

  const paths = (dir) => {
    const result = run(repo, 'audit', '--json', '--gold-repo', dir);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).goldDocs.references.map((reference) => reference.path);
  };
  assert.deepEqual(paths(gold), ['docs/in.md', 'out.md']);
  assert.deepEqual(paths(join(gold, 'docs')), ['docs/in.md']);
});
