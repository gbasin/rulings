import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerParts, collect, draftToRecord, dropRepeats, fittingDays, normalizeRemote, parseSince, VOLUNTEERED } from '../src/lib/bootstrap.mjs';

const BIN = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rulings-boot-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, 'app'); const ledger = join(base, 'ledger');
  const claudeHome = join(base, 'claude'); const codexHome = join(base, 'codex');
  mkdirSync(project);
  spawnSync(process.execPath, [BIN, 'init', ledger, '--no-model']);
  execFileSync('git', ['-C', ledger, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', ledger, 'config', 'user.name', 'Test']);
  const claude = (file, rows, { cwd = project, folder = cwd, extra = {} } = {}) => {
    const dir = join(claudeHome, 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${file}.jsonl`), jsonl(rows.map((r, i) => ({ sessionId: file, cwd, entrypoint: 'cli', uuid: `${file}-${i}`, timestamp: `2026-01-08T00:00:${String(i).padStart(2, '0')}.000Z`, ...extra, ...r }))));
  };
  const codex = (file, meta, rows) => {
    const dir = join(codexHome, 'sessions', '2026', '01', '08');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${file}.jsonl`), jsonl([{ type: 'session_meta', payload: { id: file, cwd: project, source: 'cli', ...meta } }, ...rows.map((payload, i) => ({ type: 'response_item', timestamp: `2026-01-09T00:00:${String(i).padStart(2, '0')}.000Z`, payload }))]));
  };
  const cli = (args, opts = {}) => spawnSync(process.execPath, [BIN, '--repo', ledger, 'bootstrap', ...args], { encoding: 'utf8', cwd: project, env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome }, ...opts });
  return { base, project, ledger, claudeHome, codexHome, claude, codex, cli, scan: (o = {}) => collect({ dirs: [project], claudeHome, codexHome, ...o }) };
}
const says = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const types = (content, extra = {}) => ({ type: 'user', message: { content }, ...extra });
const DB_ASK = { question: 'Which database do we build on?', options: [{ label: 'Postgres only', description: 'One datastore.' }, { label: 'Add Redis' }] };
const words = (entries) => entries.map((e) => e.words).sort();

test('bootstrap keeps what the person typed or picked in Claude Code and drops everything a program wrote', async (t) => {
  const f = fixture(t);
  f.claude('s1', [
    says('How should we name branches?'),
    types('Use feat/ and fix/ prefixes.', { origin: { kind: 'human' }, promptSource: 'typed' }),
    types([{ type: 'tool_result', content: 'x' }], { toolUseResult: { questions: [DB_ASK], answers: { [DB_ASK.question]: 'Postgres only' } } }),
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Never use an ORM.', origin: { kind: 'human' } } },
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: 'agent finished' } },
    types('go for it'),
    types('<command-name>/model</command-name>'),
    types('meta text', { isMeta: true }),
    types('summary text', { isCompactSummary: true }),
    types('subagent text', { isSidechain: true }),
    types('notification text', { origin: { kind: 'task-notification' }, promptSource: 'system' }),
    types([{ type: 'tool_result', content: 'tool output' }]),
  ]);
  f.claude('script', [types('Prompt from a script.')], { extra: { entrypoint: 'sdk-cli' } });
  const entries = await f.scan();
  assert.deepEqual(words(entries), ['Never use an ORM.', 'Postgres only', 'Use feat/ and fix/ prefixes.']);
  const picked = entries.find((e) => e.kind === 'picked');
  assert.equal(picked.question, DB_ASK.question);
  assert.deepEqual(picked.options, [{ label: 'Postgres only', description: 'One datastore.', picked: true }, { label: 'Add Redis' }]);
  assert.equal(entries.find((e) => e.words.startsWith('Use feat')).before, 'How should we name branches?');
});

test('bootstrap reads Codex answers and skips exec runs, subagents and injected context', async (t) => {
  const f = fixture(t);
  const user = (text, kinds) => ({ type: 'message', role: 'user', id: `m-${text}`, content: [{ type: 'input_text', text }], ...(kinds ? { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } } : {}) });
  f.codex('c1', {}, [
    user('Injected.', ['agents_md.instructions']),
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tabs or spaces?' }] },
    user('Two spaces everywhere.', ['user.text']),
    { type: 'function_call', name: 'request_user_input', call_id: 'k1', arguments: JSON.stringify({ questions: [{ id: 'db', ...DB_ASK }, { id: 'q', question: 'Queue?', options: [{ label: 'SQS' }] }] }) },
    { type: 'function_call_output', call_id: 'k1', output: JSON.stringify({ answers: { db: { answers: ['Postgres only'] }, q: { answers: ['None of the above', 'user_note: Use a Postgres table as the queue.'] } } }) },
  ]);
  f.codex('exec', { source: 'exec' }, [user('Prompt from another agent.')]);
  f.codex('sub', { source: { subagent: {} } }, [user('Subagent prompt.')]);
  f.codex('elsewhere', { cwd: join(f.base, 'other') }, [user('Another project.')]);
  const entries = await f.scan();
  assert.deepEqual(words(entries), ['Postgres only', 'Two spaces everywhere.', 'Use a Postgres table as the queue.']);
  assert.equal(entries.find((e) => e.kind === 'picked').message, 'k1');
});

test('bootstrap scopes sessions to the project, including one whose home folder was renamed', async (t) => {
  const f = fixture(t);
  f.claude('sub', [types('In a subfolder.')], { cwd: join(f.project, 'web') });
  f.claude('sibling', [types('In app-two.')], { cwd: `${f.project}-two` });
  f.claude('moved', [types('Before the move.')], { cwd: '/Users/old/app', folder: f.project });
  assert.deepEqual(words(await f.scan()), ['Before the move.', 'In a subfolder.']);
  // a repeated message from a resumed session counts once
  f.claude('resumed', [types('In a subfolder.', { uuid: 'sub-0' })]);
  assert.equal((await f.scan()).length, 2);
  // a repository's other checkouts are found by remote
  execFileSync('git', ['-C', f.project, 'init', '-q']);
  execFileSync('git', ['-C', f.project, 'remote', 'add', 'origin', 'git@example.com:me/app.git']);
  f.codex('wt', { cwd: '/gone/worktree', git: { repository_url: 'https://example.com/me/app.git' } }, [{ type: 'message', role: 'user', id: 'w', content: [{ type: 'input_text', text: 'From a removed worktree.' }] }]);
  assert.ok(words(await f.scan()).includes('From a removed worktree.'));
  assert.equal((await f.scan({ since: Date.parse('2026-01-09T00:00:00Z') })).length, 1);
});

test('bootstrap helpers parse look-back, remotes, multi-select answers and a fitting span', () => {
  const now = Date.parse('2026-03-01T00:00:00Z');
  assert.equal(parseSince('30d', now), now - 30 * 86400000);
  assert.equal(parseSince('2w', now), now - 14 * 86400000);
  assert.equal(parseSince('2026-01-31'), Date.parse('2026-01-31T00:00:00Z'));
  assert.throws(() => parseSince('soon'), /--since takes/);
  assert.equal(normalizeRemote('git@github.com:Me/App.git'), normalizeRemote('https://token@github.com/me/app'));
  const multi = answerParts({ multiSelect: true, options: [{ label: 'A' }, { label: 'B, with comma' }, { label: 'C' }] }, 'A, B, with comma, and also D');
  assert.deepEqual(multi.options.map((o) => Boolean(o.picked)), [true, true, false]);
  assert.equal(multi.typed, 'and also D');
  const big = Array.from({ length: 2000 }, (_, i) => ({ ref: 'x', date: '', agent: 'claude', kind: 'typed', words: 'w'.repeat(900), question: '', before: '', options: [], at: new Date(now - i * 3600000).toISOString() }));
  assert.ok(fittingDays(big, now) > 1);
  assert.equal(fittingDays(big.slice(0, 5), now), null);
});

test('a prompt typed again and again by a scheduler is kept once', () => {
  const e = (words, question = '') => ({ kind: 'typed', words, question });
  const tick = (n) => e(`Scheduled thirty-minute intake for the project, run ${n}`);
  assert.equal(dropRepeats([1, 2, 3, 4, 5, 6].map(tick)).length, 1);
  assert.equal(dropRepeats([1, 2, 3, 4].map(tick)).length, 4);
  assert.equal(dropRepeats(Array.from({ length: 6 }, () => e('Use tabs.'))).length, 6);
});

test('a draft may shorten the words or question but never change them', () => {
  const typed = { ref: 'a', date: '2026-01-08', session: 's', message: 'm', kind: 'typed', words: 'Never use an ORM.\nWrite SQL by hand.', question: '', before: 'Should we use Prisma for this?', options: [] };
  assert.equal(draftToRecord({ words: 'Never use an ORM.' }, typed).question, VOLUNTEERED);
  assert.equal(draftToRecord({ words: 'Never use an ORM. Write SQL', question: 'Should we use Prisma' }, typed).question, 'Should we use Prisma');
  assert.throws(() => draftToRecord({ words: 'Avoid ORMs.' }, typed), /word for word/);
  assert.throws(() => draftToRecord({ words: 'Never use an ORM.', question: 'ORM policy?' }, typed), /question does not appear/);
  assert.throws(() => draftToRecord({ words: 'x' }, undefined), /unknown ref/);
  assert.throws(() => draftToRecord({ words: 'merge it' }, { ...typed, words: 'merge it' }), /one-time approval/);
});

test('bootstrap runs scan, propose, accept and reject through the CLI, and only accepted decisions bind', (t) => {
  const f = fixture(t);
  f.claude('s1', [
    types([{ type: 'tool_result', content: 'x' }], { toolUseResult: { questions: [DB_ASK], answers: { [DB_ASK.question]: 'Postgres only' } } }),
    types('Never use an ORM.'), types('Name branches after the issue.'),
  ]);
  const none = f.cli(['--since', '1d']);
  assert.equal(none.status, 0); assert.match(none.stdout, /--all/);
  const scan = f.cli(['--all']);
  assert.equal(scan.status, 0, scan.stderr);
  assert.match(scan.stderr, /Found 3 answers in 1 session/);
  assert.match(scan.stdout, /Bootstrap the rulings ledger/);
  assert.doesNotMatch(scan.stdout, /\{\{/);
  const work = join(f.ledger, '.cache', 'bootstrap');
  const entries = readFileSync(join(work, 'entries.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ref = (w) => entries.find((e) => e.words.startsWith(w)).ref;
  assert.match(f.cli(['show', ref('Never')]).stdout, /Never use an ORM/);

  const drafts = join(work, 'drafts.jsonl');
  writeFileSync(drafts, jsonl([{ ref: ref('Postgres'), reading: 'Use one datastore.' }, { ref: ref('Never'), words: 'Never use an ORM.' }, { ref: ref('Name'), words: 'Name branches after the issue.' }, { ref: ref('Never'), words: 'Hand-write SQL.' }]));
  const prop = f.cli(['propose', drafts]);
  assert.equal(prop.status, 3);
  assert.match(prop.stdout, /3 proposed, 1 refused/);
  assert.match(prop.stderr, /word for word/);
  assert.equal(readdirSync(join(f.ledger, 'rulings')).length, 0);
  const check = () => spawnSync(process.execPath, [BIN, '--repo', f.ledger, 'check'], { encoding: 'utf8' });
  assert.equal(check().status, 0, check().stderr);

  const ids = f.cli(['pending']).stdout.trim().split('\n').map((l) => l.split(' ')[0]);
  assert.equal(ids.length, 3);
  assert.equal(f.cli(['accept', ids[0], 'p-r-20260101-ffffff']).status, 2);
  assert.equal(f.cli(['pending']).stdout.trim().split('\n').length, 3, 'a failed accept changes nothing');
  const acc = f.cli(['accept', ids[0], ids[1]]);
  assert.equal(acc.status, 0, acc.stderr);
  assert.match(acc.stdout, /2 confirmed/);
  assert.equal(f.cli(['reject', ids[2]]).status, 0);
  assert.match(f.cli(['pending']).stdout, /No unconfirmed/);
  const files = readdirSync(join(f.ledger, 'rulings'));
  assert.equal(files.length, 2);
  const pg = files.map((x) => readFileSync(join(f.ledger, 'rulings', x), 'utf8')).find((x) => x.includes('Postgres only'));
  assert.match(pg, /^status: in force$/m); assert.match(pg, /confirmed on \d{4}-/); assert.match(pg, /Use one datastore\./);
  assert.equal(check().status, 0, check().stderr);
  assert.equal(execFileSync('git', ['-C', f.ledger, 'status', '--porcelain', '--', 'rulings', 'proposals'], { encoding: 'utf8' }), '');
  assert.match(f.cli(['propose', drafts]).stderr, /already on record/);
  assert.ok(existsSync(join(work, '.gitignore')));
});
