import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { citingReview, formatCitingReviewSummary, formatShow, retiredCitations } from '../src/lib/citations.mjs';
import { renderRecord } from '../src/lib/record.mjs';
import { createMcpServer } from '../src/lib/mcp-core.mjs';

const tool = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
const env = { ...process.env, RULINGS_ONE_TIME_GATE: 'off', RULINGS_SEARCH_DAEMON: '0' };
const run = (repo, args, input) => spawnSync(process.execPath, [tool, '--repo', repo, ...args], { encoding: 'utf8', env, input });
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const A = 'r-20260101-aaaaaa';
const B = 'r-20260102-bbbbbb';
const C = 'r-20260103-cccccc';
const D = 'r-20260104-dddddd';
const doc = (status, body) => `---\nstatus: ${status}\n---\n# Ruling\n\n${body}\n`;
const cite = (body, statuses, status = 'in force') => retiredCitations(D, doc(status, body), (id) => statuses[id]);

function ledger(t, files) {
  const repo = mkdtempSync(join(tmpdir(), 'rulings-citations-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'rulings'));
  for (const [id, text] of Object.entries(files)) writeFileSync(join(repo, 'rulings', `${id}.md`), text);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, '.gitignore'), '.cache/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixtures');
  return repo;
}
const record = { date: '2026-01-05', session: 's1', message: 'm1', kind: 'typed', words: 'Redis is fine for queues now', question: 'Can we add Redis for the job queue?' };

test('a citation reports the current replacement at the end of the chain', () => {
  const [hit, ...rest] = cite(`## Reading (the agent's)\n\nQueues stay in Postgres (${A}).`, { [A]: `superseded by ${B}`, [B]: `superseded by ${C}`, [C]: 'in force' });
  assert.deepEqual(rest, []);
  assert.deepEqual([hit.id, hit.status, hit.current, hit.section], [A, `superseded by ${B}`, C, 'Reading']);
  assert.match(hit.excerpt, /Queues stay in Postgres/);
});

test('citations that need no review are left out', () => {
  const gone = { [A]: `superseded by ${B}`, [B]: 'in force' };
  assert.deepEqual(cite(`## Note\n\nFollows ${A}.`, { [A]: 'in force' }), [], 'cited ruling in force');
  assert.deepEqual(cite(`## Note\n\nReplaces ${A}.`, { [A]: `superseded by ${D}`, [D]: 'in force' }), [], 'is the replacement');
  assert.deepEqual(cite(`## Options shown\n\n- Keep ${A}\n- Drop it **(picked)**`, gone), [], 'option nobody picked');
  assert.deepEqual(cite(`## Note\n\nFollows ${A}.`, gone, 'withdrawn'), [], 'citing ruling is itself retired');
  assert.deepEqual(cite(`## Note\n\nSee ${A}-draft and p-${A}.`, gone), [], 'a longer id is a different id');
  assert.deepEqual(cite('## Note\n\nFollows ADR-1.2.', { 'ADR-1': 'withdrawn' }), [], 'a dotted id is a different id');
  assert.deepEqual(cite(`## Record\n\n- supersedes: ${A}\n- related-existing: ${A}`, gone), [], 'fields the importer derived');
});

test('a picked option, a withdrawn ruling and a disclaimer still count, and the strongest section wins', () => {
  assert.equal(cite(`## Options shown\n\n- Extend ${A} **(picked)**`, { [A]: 'withdrawn' })[0].current, null);
  assert.equal(cite(`## Note\n\nDoes not claim to supersede ${A}.`, { [A]: 'withdrawn' }).length, 1);
  assert.equal(cite(`## Record\n\n- bears-on: ${A}\n\n## Reading (x)\n\nExtends ${A}.`, { [A]: 'withdrawn' })[0].section, 'Reading');
});

test('a ruling that also names the replacement still counts, because the cited ruling may have been retired later', () => {
  assert.equal(cite(`## Note\n\nExtends ${A}; unlike ${B}.`, { [A]: `superseded by ${B}`, [B]: 'in force' })[0].current, B);
});

test('a replacement that does not bind is not offered as current', () => {
  assert.equal(cite(`## Note\n\nFollows ${A}.`, { [A]: `superseded by ${B}`, [B]: 'withdrawn' })[0].current, null);
});

test('options over several lines are judged as a whole, in both ruling formats', () => {
  const retired = { [A]: 'withdrawn', [B]: 'withdrawn' };
  const rec = { ...record, kind: 'picked', words: 'Extend', options: [{ label: 'Extend', description: `builds on ${A}\nand keeps it`, picked: true }, { label: 'Drop', description: `forget it\nand ${B} too` }] };
  assert.deepEqual(retiredCitations(D, renderRecord(D, rec), (id) => retired[id]).map((c) => c.id), [A]);
  const older = `## Question\n\n> Which?\n\n- Keep: as in\n${B}\n- Extend: as in\n${A} (picked)\n\nAsked again after ${C}.`;
  assert.deepEqual(cite(older, { ...retired, [C]: 'withdrawn' }).map((c) => c.id).sort(), [A, C]);
  const lastRejected = `## Question\n\n- Keep: as in\n${B}\n\nAsked again after ${C}.`;
  assert.deepEqual(cite(lastRejected, { ...retired, [C]: 'withdrawn' }).map((c) => c.id), [C]);
  assert.equal(cite(`## Reading (x)\n\n## Options considered\n\n- Builds on ${A}`, retired).length, 1);
});

test('the lookup covers only the retired ids, sorts by weight, and ignores user git settings, in a ledger inside a larger repo', (t) => {
  const E = 'r-20260105-eeeeee';
  const outer = ledger(t, {});
  const root = join(outer, 'decisions');
  mkdirSync(join(root, 'rulings', 'nested'), { recursive: true });
  const put = (path, text) => writeFileSync(join(root, 'rulings', path), text);
  put(`${A}.md`, doc('withdrawn', 'x'));
  put(`${B}.md`, doc('withdrawn', 'x'));
  put(`nested/${C}.md`, doc('in force', `## Reading (x)\n\nExtends ${A} and ${B}.`));
  put(`${D}.md`, doc('in force', `## Reading (x)\n\nExtends ${A}.`));
  put(`${E}.md`, doc('in force', `## Record\n\n- bears-on: ${A}`));
  git(outer, 'add', '.');
  git(outer, 'commit', '-qm', 'ledger');
  git(outer, 'config', 'color.ui', 'always');
  git(outer, 'config', 'grep.fullName', 'true');
  const review = citingReview({ root, rulings: join(root, 'rulings') }, [A]);
  assert.equal(review.error, undefined);
  assert.deepEqual(review.rulings.map(({ id, cites }) => [id, cites.map((c) => c.id)]), [[D, [A]], [C, [A]], [E, [A]]]);
});

test('cyclic, missing and malformed targets do not throw', (t) => {
  assert.equal(cite(`## Note\n\n${A}`, { [A]: `superseded by ${B}`, [B]: `superseded by ${A}` })[0].current, null);
  assert.equal(cite(`## Note\n\n${A}`, { [A]: `superseded by ${B}` })[0].current, null);
  assert.deepEqual(retiredCitations(D, 'no header', () => 'withdrawn'), []);
  const repo = ledger(t, { [A]: 'no header', [D]: doc('in force', `## Note\n\nFollows ${A}.`) });
  assert.equal(run(repo, ['show', D]).status, 0);
});

test('superseding a ruling lists the rulings that cite it, in the CLI and over MCP, and changes none of them', async (t) => {
  const files = { [A]: doc('in force', '## Words\n\n> Postgres only'), [C]: doc('in force', '## Words\n\n> Unrelated'), [D]: doc('in force', `## Reading (x)\n\nJobs stay in Postgres (${A}).`) };
  const cli = ledger(t, files);
  const text = run(cli, ['record', '-', '--supersedes', A, '--no-push'], JSON.stringify(record));
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stderr, new RegExp(`${D} cites ${A} in Reading: Jobs stay in Postgres`));
  assert.doesNotMatch(text.stderr, new RegExp(`${C} cites`));
  const cliShown = run(cli, ['show', D]).stdout;
  assert.match(cliShown, /status: in force[\s\S]*## Cites rulings no longer in force[\s\S]*## Reading/);
  assert.ok(cliShown.split('\n').slice(0, 15).some((line) => line.startsWith('## Cites rulings no longer in force')));
  assert.doesNotMatch(run(cli, ['show', C]).stdout, /no longer in force/);
  const report = JSON.parse(run(cli, ['audit', '--json']).stdout);
  assert.deepEqual(report.citations.map(({ id, cites }) => [id, cites[0].id]), [[D, A]]);
  assert.match(run(cli, ['audit']).stdout, new RegExp(`1 rulings in force that cite a ruling no longer in force\\n  ${D} cites ${A}`));

  const saved = process.env.RULINGS_ONE_TIME_GATE;
  process.env.RULINGS_ONE_TIME_GATE = 'off';
  t.after(() => { if (saved === undefined) delete process.env.RULINGS_ONE_TIME_GATE; else process.env.RULINGS_ONE_TIME_GATE = saved; });
  const call = async (repo, name, args) => {
    const server = createMcpServer({ repoRoot: repo });
    const res = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    await server.close?.();
    return res.result.content[0].text;
  };
  const mcp = ledger(t, files);
  const recorded = JSON.parse(await call(mcp, 'rulings_record', { ...record, supersedes: [A], no_push: true }));
  assert.deepEqual(recorded.citingReview.rulings.map((x) => x.id), [D]);
  const mcpShown = await call(mcp, 'rulings_show', { id: D });
  assert.match(mcpShown, /status: in force[\s\S]*## Cites rulings no longer in force[\s\S]*## Reading/);
  assert.ok(mcpShown.split('\n').slice(0, 15).some((line) => line.startsWith('## Cites rulings no longer in force')));
  const other = JSON.parse(await call(mcp, 'rulings_status', { id: C, status: 'withdrawn', no_push: true }));
  assert.equal('citingReview' in other, false, 'silent when nothing cites it');
});

test('record --json emits a one-line stderr alert only when citingReview is non-empty, and keeps corrections at the bottom', (t) => {
  const files = { [A]: doc('in force', '## Words\n\n> Postgres only'), [C]: doc('in force', '## Words\n\n> Unrelated'), [D]: doc('in force', `## Reading (x)\n\nJobs stay in Postgres (${A}).`) };
  const repo = ledger(t, files);
  const withHit = run(repo, ['record', '-', '--supersedes', A, '--json', '--no-push'], JSON.stringify(record));
  assert.equal(withHit.status, 0, withHit.stderr);
  const parsedHit = JSON.parse(withHit.stdout);
  assert.deepEqual(parsedHit.citingReview.rulings.map((x) => x.id), [D]);
  assert.equal(withHit.stderr.trim().split('\n').length, 1);
  assert.match(withHit.stderr, new RegExp(`^citingReview: 1 ruling in force cites a retired ruling: ${D} \\(cites ${A} in Reading\\)\\. Read with show <id>\\.\n$`));

  const withoutHit = run(repo, ['record', '-', '--supersedes', C, '--json', '--no-push'], JSON.stringify({ ...record, message: 'm2', words: 'Unrelated replacement' }));
  assert.equal(withoutHit.status, 0, withoutHit.stderr);
  const parsedMiss = JSON.parse(withoutHit.stdout);
  assert.equal('citingReview' in parsedMiss, false);
  assert.equal(withoutHit.stderr, '');

  const many = Array.from({ length: 7 }, (_, i) => ({ id: `r-2026010${i + 1}-00000${i + 1}`, cites: [{ id: A, section: 'Reading' }] }));
  assert.match(formatCitingReviewSummary({ rulings: many }), /^citingReview: 7 rulings in force cite a retired ruling: .*, \+2 more\. Read with show <id>\.$/);
  assert.equal(formatCitingReviewSummary({ error: 'boom', rulings: [] }), 'citingReview: could not be checked (boom)');
  assert.equal(formatCitingReviewSummary({ error: 'Command failed: git\nfatal: bad dir\n', rulings: [] }), 'citingReview: could not be checked (Command failed: git fatal: bad dir)');

  mkdirSync(join(repo, 'corrections'));
  writeFileSync(join(repo, 'corrections', `${D}.md`), '# Capture correction\n\nFixed pointer.\n');
  const shown = run(repo, ['show', D]).stdout;
  const noticePos = shown.indexOf('## Cites rulings no longer in force');
  const readingPos = shown.indexOf('## Reading');
  const correctionPos = shown.indexOf('# Capture correction');
  assert.ok(noticePos >= 0 && readingPos > noticePos && correctionPos > readingPos);
});

test('withdrawing through status lists citing rulings; a non-retiring status does not', (t) => {
  const repo = ledger(t, { [A]: doc('in force', '## Words\n\n> x'), [D]: doc('conditional', `## Note\n\nNarrows ${A}.`) });
  assert.equal(run(repo, ['status', A, 'held by open question 1', '--no-push']).stderr, '');
  assert.match(run(repo, ['status', A, 'withdrawn', '--no-push']).stderr, new RegExp(`${D} cites ${A} in Note`));
});

test('a failed lookup is reported, not thrown, because the ruling is already committed', () => {
  const missing = join(tmpdir(), 'rulings-no-such-ledger');
  const review = citingReview({ root: missing, rulings: join(missing, 'rulings') }, [A]);
  assert.ok(review.error);
  assert.deepEqual(review.rulings, []);
});

test('formatShow handles empty preamble, no section heading, missing frontmatter, and excerpts with a notice together', () => {
  const notice = '## Cites rulings no longer in force\n\n- old';
  const excerpt = '## Partial supersession: old → new\n\n> kept';

  const emptyPreamble = formatShow('---\nstatus: in force\n---\n\n## Words\n\n> hi\n', { notice });
  assert.match(emptyPreamble, /^---\nstatus: in force\n---\n\n## Cites rulings no longer in force[\s\S]*\n\n---\n\n## Words\n\n> hi$/);

  const noHeading = formatShow('---\nstatus: in force\n---\nJust a line.\n', { notice });
  assert.equal(noHeading, `---\nstatus: in force\n---\nJust a line.\n\n---\n\n${notice}`);

  const noFrontmatter = formatShow('Plain text without header\n', { notice });
  assert.equal(noFrontmatter, `Plain text without header\n\n---\n\n${notice}`);

  const combined = formatShow('---\nstatus: in force\n---\n# Ruling\n\n## Words\n\n> new\n', {
    excerpts: [excerpt],
    notice,
    corrected: '# Capture correction\n\nFixed pointer.\n',
  });
  const partialPos = combined.indexOf('## Partial supersession:');
  const noticePos = combined.indexOf('## Cites rulings no longer in force');
  const wordsPos = combined.indexOf('## Words');
  const correctionPos = combined.indexOf('# Capture correction');
  assert.ok(partialPos >= 0 && partialPos < noticePos && noticePos < wordsPos && wordsPos < correctionPos);
});

test('MCP rulings_show orders partial-supersession excerpts and citation notices before body sections and corrections at the bottom', async (t) => {
  const repo = ledger(t, {
    [A]: doc(`superseded by ${B}`, '## Words\n\n> drop old part, keep surviving rule\n\n## Record\n\n- format: record-v1'),
    [B]: doc('in force', `## Words\n\n> new rule\n\n## Reading (x)\n\nBuilds on ${C}.\n\n## Record\n\n- format: record-v1`),
    [C]: doc('withdrawn', '## Words\n\n> gone'),
  });
  mkdirSync(join(repo, 'partial-supersessions'));
  writeFileSync(join(repo, 'partial-supersessions', `${A}.json`), JSON.stringify({ replacement: B, excerpts: ['keep surviving rule'] }));
  mkdirSync(join(repo, 'corrections'));
  writeFileSync(join(repo, 'corrections', `${B}.md`), '# Capture correction\n\nFixed pointer.\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'partial and correction');

  const server = createMcpServer({ repoRoot: repo });
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rulings_show', arguments: { id: B } } });
  await server.close?.();
  const shown = res.result.content[0].text;
  const partialPos = shown.indexOf('## Partial supersession:');
  const noticePos = shown.indexOf('## Cites rulings no longer in force');
  const readingPos = shown.indexOf('## Reading');
  const correctionPos = shown.indexOf('# Capture correction');
  assert.ok(partialPos >= 0 && partialPos < noticePos && noticePos < readingPos && readingPos < correctionPos);
});
