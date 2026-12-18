// Tests of rulings record, rulings search, and compatibility shim. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as L from '../src/lib/rulings.mjs';
import * as Rec from '../src/lib/record.mjs';
import * as S from '../src/lib/search.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const TOOL = join(ROOT, 'bin/rulings.mjs');
const OFF = { ...process.env, RULINGS_ONE_TIME_GATE: 'off' };
const g = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function seedRepo() {
  const base = mkdtempSync(join(tmpdir(), 'rulings-record-'));
  const bare = join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const seed = join(base, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  mkdirSync(join(seed, 'rulings')); writeFileSync(join(seed, 'rulings', '.gitkeep'), '');
  writeFileSync(join(seed, '.gitignore'), '.cache/\n');
  for (const d of [seed]) { g(d, 'config', 'user.email', 't@example.invalid'); g(d, 'config', 'user.name', 't'); }
  g(seed, 'add', '-A'); g(seed, 'commit', '-q', '-m', 'seed'); g(seed, 'remote', 'add', 'origin', bare); g(seed, 'push', '-q', 'origin', 'main');
  const clone = (name) => { const d = join(base, name); execFileSync('git', ['clone', '-q', bare, d]); g(d, 'config', 'user.email', `${name}@example.invalid`); g(d, 'config', 'user.name', name); return d; };
  return { base, bare, clone };
}
let seq = 0;
const rec = (over = {}) => ({ date: '2026-11-17', session: 's-test', message: `m-${++seq}`, kind: 'picked', words: 'Approve on mobile app',
  question: 'How does the user sign on the web?', options: [{ label: 'Approve on mobile app', picked: true }, { label: 'A texted code' }], ...over });
const runRecord = (repo, r, extra = [], env = OFF) => {
  const f = join(mkdtempSync(join(tmpdir(), 'rec-')), 'r.json'); writeFileSync(f, JSON.stringify(r));
  return spawnSync('node', [TOOL, '--repo', repo, 'record', f, ...extra], { encoding: 'utf8', env });
};

test('record refuses a capture missing words or the question, and points to rulings lean', () => {
  const { clone } = seedRepo(); const a = clone('a');
  for (const bad of [rec({ words: '' }), rec({ question: '  ' })]) {
    const res = runRecord(a, bad, ['--no-push']);
    assert.equal(res.status, 3);
    assert.match(res.stderr, /not recorded: missing/);
    assert.match(res.stderr, /rulings lean/);
  }
  assert.deepEqual(readdirSync(join(a, 'rulings')).filter((f) => f.endsWith('.md')), []);
});

test('two clones recording at the same moment both land on the remote', async () => {
  const { bare, clone } = seedRepo(); const a = clone('a'); const b = clone('b');
  const go = (repo, r) => new Promise((res) => {
    const f = join(mkdtempSync(join(tmpdir(), 'rec-')), 'r.json'); writeFileSync(f, JSON.stringify(r));
    const p = spawn('node', [TOOL, '--repo', repo, 'record', f], { env: OFF });
    let err = ''; p.stderr.on('data', (d) => (err += d)); p.on('close', (code) => res({ code, err }));
  });
  // three writers in each clone at once: sessions share a checkout, and two clones race on the remote
  const results = await Promise.all([1, 2, 3].flatMap((i) => [go(a, rec({ words: `A${i}`, message: `a${i}` })), go(b, rec({ words: `B${i}`, message: `b${i}` }))]));
  for (const x of results) assert.equal(x.code, 0, x.err);
  const files = execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main', 'rulings'], { encoding: 'utf8' }).split('\n').filter((f) => /^rulings\/r-/.test(f));
  assert.equal(files.length, 6, files.join(','));
});

test('ids: date plus content hash, no collisions, a duplicate is refused, no clash with old series', () => {
  const ids = new Set();
  for (let i = 0; i < 3000; i++) ids.add(Rec.rulingId(rec({ words: `w${i}`, message: `m${i}` })));
  assert.equal(ids.size, 3000);
  for (const id of ids) assert.match(id, /^r-20261117-[0-9a-f]{6}$/);
  const { clone } = seedRepo(); const a = clone('a');
  const one = rec({ message: 'fixed' });
  assert.equal(runRecord(a, one, ['--no-push']).status, 0);
  const again = runRecord(a, one, ['--no-push']);
  assert.notEqual(again.status, 0); assert.match(again.stderr, /already recorded/);
});

test('a recorded ruling\'s words and question are immutable; its status is not', () => {
  const { clone } = seedRepo(); const a = clone('a');
  assert.equal(runRecord(a, rec({ message: 'imm' }), ['--no-push']).status, 0);
  const r = L.repo(a);
  const f = readdirSync(r.rulings).find((x) => x.startsWith('r-')); const p = join(r.rulings, f);
  const orig = readFileSync(p, 'utf8');
  assert.deepEqual(L.check(r), []);
  writeFileSync(p, orig.replace('> Approve on mobile app', '> A texted code'));
  assert.ok(L.check(r).some((e) => /words or context changed/.test(e)), 'words edit not refused');
  writeFileSync(p, orig.replace('> How does the user sign on the web?', '> How does signing work?'));
  assert.ok(L.check(r).some((e) => /words or context changed/.test(e)), 'question edit not refused');
  writeFileSync(p, orig);
  const target = runRecord(a, rec({ message: 'imm2', words: 'Another pick' }), ['--no-push']);
  assert.equal(target.status, 0);
  const targetId = target.stdout.match(/ruling (r-\S+)/)[1];
  L.setRulingStatus(r, f.slice(0, -3), `superseded by ${targetId}`);
  assert.match(readFileSync(p, 'utf8'), new RegExp(`^---\\nstatus: superseded by ${targetId}\\n---\\n`));
  assert.deepEqual(L.check(r), []);
});

test('bin/rulings.mjs accepts legacy --no-check flag on record', () => {
  const { clone } = seedRepo(); const a = clone('a');
  const f = join(mkdtempSync(join(tmpdir(), 'nocheck-')), 'r.json'); writeFileSync(f, JSON.stringify(rec({ message: 'nocheck' })));
  const r1 = spawnSync('node', [TOOL, '--repo', a, 'record', f, '--no-push', '--no-check'], { encoding: 'utf8', env: OFF });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /ruling r-\S+ recorded/);
});

function seedSearchFixture() {
  const root = mkdtempSync(join(tmpdir(), 'rulings-search-fix-'));
  mkdirSync(join(root, 'rulings'), { recursive: true });
  mkdirSync(join(root, 'proposals'), { recursive: true });
  const write = (dir, name, status, topic, words, question) => {
    writeFileSync(join(root, dir, `${name}.md`), [
      '---',
      `status: ${status}`,
      '---',
      '- format: record-v1',
      `- topic: ${topic}`,
      '## Words',
      '',
      `> ${words}`,
      '',
      '## The question',
      '',
      `> ${question}`,
      '',
    ].join('\n'));
  };
  write('rulings', 'ADR-101', 'held by open question 2', 'Auth / Browser', 'Browser sign-in waits on passkey question', 'How does signing work in a browser?');
  write('rulings', 'ADR-102', 'held by open question 5', 'Security / Sessions', 'Web sign-in waits on session review', 'How should web sign-in handle session lifetime?');
  write('rulings', 'ADR-103', 'in force', 'Auth / Devices', 'Use hardware security keys on laptops', 'How should users sign from a laptop or browser?');
  write('proposals', 'p-33', 'proposal, lean or question back', 'Auth / Draft', 'Draft sign proposal', 'Should browser sign use magic links?');
  return L.repo(root);
}

test('search spans topics across distinct modules and never shows a proposal as binding', async () => {
  const r = seedSearchFixture();
  const res = await S.search(r, 'sign browser web', {});
  const want = ['ADR-101', 'ADR-102'];
  for (const w of want) assert.ok(res.ordered.includes(w), `${w} missing`);
  const topics = new Set(res.groups.flatMap((gp) => gp.hits).filter((h) => want.includes(h.name)).map((h) => h.topic.split(' /')[0]));
  assert.ok(topics.size >= 2, `one topic only: ${[...topics]}`);

  for (const gp of res.groups) for (const h of gp.hits) {
    const isProposal = h.path.startsWith('proposals/') || /^proposal/.test(h.status);
    if (isProposal) assert.equal(gp.group, 'proposal', `${h.name} shown in ${gp.group}`);
    if (['binding', 'conflict'].includes(gp.group)) assert.ok(!isProposal && /^(in force|conditional)$/.test(h.status), `${h.name} (${h.status}) shown as binding`);
  }
  assert.match(S.formatResult(res), /status: /);
});

test('deep search: every binding ruling the model names comes back, grouped, with status; nothing found says so; proposals never binding', async () => {
  const stub = join(mkdtempSync(join(tmpdir(), 'stub-')), 'call.mjs');
  writeFileSync(stub, `export default async (prompt) => {
    const subject = (prompt.match(/SUBJECT: (.*)/) || [])[1] || prompt.slice(0, 200);
    const sign = /sign|mark/i.test(subject);
    if (/^Group these rulings/.test(prompt)) return { parsed: { groups: [{ label: 'Signing on a computer', ids: ['ADR-102'] }] }, cost: 0 };
    if (/CANDIDATES:/.test(prompt)) return { parsed: { results: ['ADR-102', 'ADR-101', 'ADR-103'].filter((x) => prompt.includes(x + ' |')).map((id) => ({ id, decides: 'how signing works from a computer', grade: id === 'ADR-103' ? 'related' : 'direct' })) }, cost: 0 };
    const ids = sign ? ['ADR-102', 'ADR-101', 'ADR-103', 'p-33'].filter((x) => prompt.includes(x + ' |')) : [];
    return { parsed: { ids, relevant: ids.map((id) => ({ id, sentence: 'x' })) }, cost: 0 };
  };\n`);
  process.env.RULINGS_SEARCH_CALL = stub;
  const r = seedSearchFixture();
  const res = await S.deepSearch(r, 'how does signing work on a laptop', { approach: 'fanout+fullread' });
  assert.deepEqual(res.ordered, ['ADR-103']);
  assert.deepEqual(res.heldIds.sort(), ['ADR-101', 'ADR-102']);
  assert.ok(res.groups.every((g) => g.hits.every((h) => /^(in force|conditional)$/.test(h.status))), 'a non-binding entry in the binding list');
  assert.ok(res.groups.every((g) => g.hits.every((h) => h.decides)), 'every kept ruling carries its confirmation line');
  assert.ok(!res.ordered.includes('p-33'), 'a proposal came back as binding');
  const text = S.formatDeep(res);
  assert.match(text, /== Held under open question \d+: not binding ==/);
  assert.match(text, /No ruling decides this subject directly\. Related rulings:/);
  const none = await S.deepSearch(r, 'office dog policy', { approach: 'fanout+fullread' });
  assert.equal(none.ordered.length, 0);
  assert.match(S.formatDeep(none), /Nothing binding found on this subject/);
  const qf = join(mkdtempSync(join(tmpdir(), 'qb-')), 'q.jsonl'); writeFileSync(qf, '{"id":"w","query":"how does signing work on a laptop"}\n');
  const om = qf + '.model'; const oi = qf + '.index';
  const b = spawnSync('node', [TOOL, '--repo', r.root, 'search-batch', qf, '--out-index', oi, '--out-model', om], { encoding: 'utf8', env: { ...process.env, RULINGS_SEARCH_CALL: stub, RULINGS_SEARCH_APPROACH: 'fanout+fullread' } });
  assert.equal(b.status, 0, b.stderr);
  const row = JSON.parse(readFileSync(om, 'utf8').trim());
  assert.deepEqual(row.hits, ['ADR-103']); assert.deepEqual(row.held.sort(), ['ADR-101', 'ADR-102']);
  delete process.env.RULINGS_SEARCH_CALL;
  const words = await S.search(r, 'office dog policy', {});
  assert.match(S.formatResult(words), /WORD MATCHING ONLY/);
});

test('search fails loud: a model that keeps failing gives INCOMPLETE and a non-zero exit, never "nothing binding found"', async () => {
  const r = seedSearchFixture();
  const dir = mkdtempSync(join(tmpdir(), 'stub-fail-'));
  const fail = join(dir, 'fail.mjs');
  writeFileSync(fail, 'export default async () => ({ parsed: null, error: "You have hit your usage limit", cost: 0 });\n');
  const jevStub = join(dir, 'jev.mjs'); writeFileSync(jevStub, 'export default async (state, qs) => ({ answers: Object.fromEntries(Object.keys(qs).map((k) => [k, { noul: 0.9 }])), usage: { input_tokens: 0 } });\n');
  const env = { ...process.env, RULINGS_SEARCH_APPROACH: 'jevflag', RULINGS_SEARCH_CALL: fail, RULINGS_JEV_CALL: jevStub, RULINGS_SEARCH_LEDGER: 'off', RULINGS_SEARCH_BACKOFF_MS: '1', RULINGS_SEARCH_RETRIES: '2' };
  const res = spawnSync('node', [TOOL, '--repo', r.root, 'search', 'office dog policy'], { encoding: 'utf8', env });
  assert.equal(res.status, 4);
  assert.match(res.stderr, /INCOMPLETE: .*failed/);
  assert.match(res.stderr, /usage limit/);
  assert.doesNotMatch(res.stdout + res.stderr, /Nothing binding found/);
  const q = join(dir, 'q.jsonl'); writeFileSync(q, '{"id":"a","query":"office dog policy"}\n');
  const outI = join(dir, 'i.jsonl'); const outM = join(dir, 'm.jsonl');
  const b = spawnSync('node', [TOOL, '--repo', r.root, 'search-batch', q, '--out-index', outI, '--out-model', outM], { encoding: 'utf8', env });
  assert.equal(b.status, 4);
  const row = JSON.parse(readFileSync(outM, 'utf8').trim());
  assert.equal(row.id, 'a'); assert.match(row.error, /INCOMPLETE/); assert.ok(!('hits' in row), 'a failed query must not carry an empty hits list');
});

test('a model call that fails twice and then answers is retried, and the search completes', async () => {
  const r = seedSearchFixture();
  const dir = mkdtempSync(join(tmpdir(), 'stub-flaky-'));
  const flaky = join(dir, 'flaky.mjs');
  writeFileSync(flaky, `const seen = new Map();\nexport default async (prompt) => { const n = (seen.get(prompt) || 0) + 1; seen.set(prompt, n); if (n < 3) return { parsed: null, error: 'timeout' }; if (/^Group/.test(prompt)) return { parsed: { groups: [] } }; if (/CANDIDATES:/.test(prompt)) return { parsed: { results: [] } }; return { parsed: { ids: [], relevant: [] } }; };\n`);
  const jevStub = join(dir, 'jev.mjs'); writeFileSync(jevStub, 'export default async (state, qs) => ({ answers: Object.fromEntries(Object.keys(qs).map((k, i) => [k, { noul: i === 0 ? 0.9 : 0.01 }])), usage: { input_tokens: 0 } });\n');
  const res = spawnSync('node', [TOOL, '--repo', r.root, 'search', 'office dog policy'], { encoding: 'utf8', env: { ...process.env, RULINGS_SEARCH_APPROACH: 'jevflag', RULINGS_SEARCH_CALL: flaky, RULINGS_JEV_CALL: jevStub, RULINGS_SEARCH_LEDGER: 'off', RULINGS_SEARCH_BACKOFF_MS: '1', RULINGS_SEARCH_RETRIES: '3' } });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Nothing binding found/);
});

test('explicit jevflag search ranks candidates, caps at maxCandidates, logs to .cache/spend.jsonl, and fails loud over daily cap', async () => {
  const { clone } = seedRepo(); const a = clone('a');
  for (let i = 1; i <= 4; i++) assert.equal(runRecord(a, rec({ words: `W${i}`, message: `cap-${i}` }), ['--no-push']).status, 0);
  const dir = mkdtempSync(join(tmpdir(), 'stub-cap-'));
  const jevStub = join(dir, 'jev.mjs');
  writeFileSync(jevStub, `export default async (state, qs) => ({ answers: Object.fromEntries(Object.keys(qs).map((k, i) => [k, { noul: 0.4 + i * 0.1 }])), usage: { input_tokens: 100000 } });\n`);
  const capLog = join(dir, 'confirm-batches.jsonl');
  const callStub = join(dir, 'call.mjs');
  writeFileSync(callStub, `import { appendFileSync } from 'node:fs';\nexport default async (prompt) => { if (/CANDIDATES:/.test(prompt)) { appendFileSync(${JSON.stringify(capLog)}, JSON.stringify(prompt) + '\\n'); const first = (prompt.match(/^(r-\\d{8}-\\w+)/m) || [])[1]; return { parsed: { results: first ? [{ id: first, decides: 'kept candidate', grade: 'direct' }] : [] }, cost: 0.02 }; } if (/^Group these rulings/.test(prompt)) { const id = (prompt.match(/^(r-\\d{8}-\\w+)/m) || [])[1]; return { parsed: { groups: id ? [{ label: 'Matched', conflict: false, ids: [id] }] : [] }, cost: 0.02 }; } return { parsed: { results: [], groups: [] }, cost: 0.02 }; };\n`);
  const res = spawnSync('node', [TOOL, '--repo', a, 'search', 'W', '--approach', 'jevflag'], {
    encoding: 'utf8',
    env: { ...process.env, RULINGS_SEARCH_CALL: callStub, RULINGS_JEV_CALL: jevStub, RULINGS_SEARCH_MAX_CANDIDATES: '2', RULINGS_ENFORCE_CAP_IN_TEST: '1', RULINGS_DAILY_CAP_USD: '5' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /top 2 of 4 candidates checked/);
  const batchPrompts = readFileSync(capLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(batchPrompts.length, 1);
  assert.equal(batchPrompts[0].match(/^r-\d{8}-/gm)?.length, 2);
  const spendPath = join(a, '.cache', 'spend.jsonl');
  const spendRows = readFileSync(spendPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(spendRows.some((x) => x.model === 'jev') && spendRows.some((x) => x.model === 'haiku'));
  const capped = spawnSync('node', [TOOL, '--repo', a, 'search', 'W', '--approach', 'jevflag'], {
    encoding: 'utf8',
    env: { ...process.env, RULINGS_SEARCH_CALL: callStub, RULINGS_JEV_CALL: jevStub, RULINGS_ENFORCE_CAP_IN_TEST: '1', RULINGS_DAILY_CAP_USD: '0.01' },
  });
  assert.equal(capped.status, 4);
  assert.match(capped.stderr, /INCOMPLETE: .*budget/);
  assert.match(capped.stderr, /daily spend cap reached/);
});

test('rulings status commits and pushes straight to remote main', () => {
  const { bare, clone } = seedRepo(); const a = clone('a'); const b = clone('b');
  const r1 = runRecord(a, rec({ words: 'Old rule', message: 'st1' }));
  const r2 = runRecord(a, rec({ words: 'New rule', message: 'st2' }));
  assert.equal(r1.status, 0, r1.stderr); assert.equal(r2.status, 0, r2.stderr);
  const id1 = r1.stdout.match(/ruling (r-\S+)/)[1];
  const id2 = r2.stdout.match(/ruling (r-\S+)/)[1];
  const st = spawnSync('node', [TOOL, '--repo', a, 'status', id1, `superseded by ${id2}`], { encoding: 'utf8' });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /committed, pushed to origin/);
  g(b, 'pull', '--ff-only', 'origin', 'main');
  assert.match(readFileSync(join(b, 'rulings', `${id1}.md`), 'utf8'), new RegExp(`^---\\nstatus: superseded by ${id2}\\n---\\n`));
  assert.deepEqual(L.check(L.repo(b)), []);
  assert.ok(g(bare, 'log', '-n', '1', '--format=%s', 'main').includes(`Status ${id1}`));
});

test('capture shows advisory leads without retiring them or including explicitly superseded ones', () => {
  const a = seedRepo().clone('capture');
  const question = 'Which mailbox handles expired invitation reminders?';
  const first = runRecord(a, rec({ question }), ['--no-push']);
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, /Local review/);
  const id = first.stdout.match(/ruling (r-\S+)/)[1];
  const second = runRecord(a, rec({ question: 'Which mailbox handles expired invitation reminders today?' }), ['--no-push']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, new RegExp(id + ' 2026-11-17 Q Which mailbox.* A Approve on mobile app'));
  assert.match(readFileSync(join(a, 'rulings', id + '.md'), 'utf8'), /status: in force/);
  const secondId = second.stdout.match(/ruling (r-\S+)/)[1];
  assert.doesNotMatch(second.stderr, new RegExp(secondId));
  assert.match(second.stderr, /show <id>/);
  const replacement = runRecord(a, rec({ question }), ['--no-push', '--supersedes', id, '--supersedes', secondId]);
  assert.equal(replacement.status, 0, replacement.stderr);
  assert.doesNotMatch(replacement.stderr, /Local review|unavailable/);
});

test('capture leaves out later, withdrawn and already consulted records and keeps the review off stdout', () => {
  const a = seedRepo().clone('consulted');
  function record(overrides, flags = []) {
    const result = runRecord(a, rec(overrides), ['--no-push', ...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Local review/);
    assert.doesNotMatch(result.stderr, /unavailable/);
    return { id: result.stdout.match(/ruling (r-\S+)/)[1], review: result.stderr };
  }
  const later = record({ date: '2026-11-18' });
  const old = record({});
  const withdrawn = record({ withdrawn: 'retracted' });
  assert.equal(withdrawn.review, '');
  const active = record({ question: 'How does the agent sign?\n\nOn the web or phone?' });
  const next = record({}, ['--consulted', old.id]);
  for (const { id } of [old, later, withdrawn]) assert.ok(!next.review.includes(id));
  assert.ok(next.review.includes(active.id));
  assert.match(next.review, /sign\? On the web or phone/);
});

test('a failed advisory does not turn a committed capture into a failed write', () => {
  const a = seedRepo().clone('unavailable');
  mkdirSync(join(a, 'partial-supersessions'));
  writeFileSync(join(a, 'partial-supersessions', 'bad.json'), '{');
  const result = runRecord(a, rec(), ['--no-push']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Ruling recorded. Local review unavailable/);
  assert.match(result.stdout, /committed/);
});

test('structural one-time guard blocks bare tactical execution commands and short assents while sparing standing rules', () => {
  const blocked = [
    // Unambiguous standalone tactical commands
    { words: 'Land it', question: '#101 is reviewed. Ready?' },
    { words: 'Merge PR #101 now', question: 'Ready?' },
    { words: 'Ship it now', question: 'Deploy?' },
    { words: 'Delete worktree wt-old-feature', question: 'Clean up?' },
    { words: 'Drop branch feat/legacy-sync', question: 'Should I delete branch feat/legacy-sync?' },
    { words: 'Remove worktree wt-old-feature', question: 'Should I clean up wt-old-feature?' },
    { words: 'Apply this migration now', question: 'Apply migration 0042 on staging?' },
    { words: 'Deploy it now', question: 'Deploy the worker now?' },
    { words: 'Close Issue #104', question: 'Should we archive Issue #104?' },
    { words: 'Archive Issue #104', question: 'Should we archive Issue #104?' },
    // Short tactical assents paired with explicit execution questions
    { words: 'Delete now', question: 'Delete scratch worktree wt-old now?' },
    { words: 'yes do it', question: 'Delete scratch worktree wt-temp-check?' },
    { words: 'go ahead', question: 'Run this DB transition on staging now?' },
    { words: 'yes', question: 'Deploy the staging worker now?' },
    { words: 'Close it (Recommended)', question: 'Close #105 without merging once #106 lands?' },
    { words: 'go ahead', question: 'Rebase PR #107 on commit a1b2c3d4?' },
  ];
  for (const c of blocked) {
    assert.equal(Rec.looksLikeOneTimeApproval(c), true, `expected block: ${JSON.stringify(c)}`);
  }

  const allowed = [
    // Standing product / UX / architecture decisions that use similar verbs
    { words: 'Drop it', question: 'Should the modal ask for confirmation again after pressing Save?' },
    { words: 'Remove it (Recommended)', question: 'A read-only member sees status text only. What happens to the edit toggle?' },
    { words: 'Retire it (Recommended)', question: 'PR #201 retires the legacy CSV importer. Keep or retire?' },
    { words: 'Close it (Recommended)', question: 'The schema linter misses column defaults until CI. #202 closed part of it. Close the rest?' },
    { words: 'Ship it with conditional exports (Recommended)', question: 'The package import rewrite adds conditional package exports for native/web builds. Ship it?' },
    { words: 'All of it now', question: 'Should the client layering refactor proceed before launch, replacing the earlier post-launch deferral?' },
    { words: 'Fix now: omit debug headers (Recommended)', question: 'Found in staging: API includes internal debug header in error responses (#203). Fix now or later?' },
  ];
  for (const c of allowed) {
    assert.equal(Rec.looksLikeOneTimeApproval(c), false, `unexpected block: ${JSON.stringify(c)}`);
  }

  // CLI override still works with --allow-one-time
  const a = seedRepo().clone('one-time-override');
  const blockedRes = runRecord(a, rec({ kind: 'typed', options: undefined, words: 'Delete now', question: 'Delete scratch worktree wt-old?' }), ['--no-push']);
  assert.equal(blockedRes.status, 3);
  assert.match(blockedRes.stderr, /one-time approval belongs on the PR, Issue, or transcript/);
  assert.match(blockedRes.stderr, /--allow-one-time/);
  const allowedRes = runRecord(a, rec({ kind: 'typed', options: undefined, words: 'Delete now', question: 'Delete scratch worktree wt-old?' }), ['--no-push', '--allow-one-time']);
  assert.equal(allowedRes.status, 0, allowedRes.stderr);
});

test('record --json returns structured captureReview and text mode emits confirmation before review leads', async () => {
  const { captureReviewData } = await import('../src/lib/capture-review.mjs');
  const a = seedRepo().clone('record-json');
  const q1 = 'Which mailbox handles expired invitation reminders?';
  const first = runRecord(a, rec({ question: q1, message: 'rj-1' }), ['--no-push', '--json']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');
  const j1 = JSON.parse(first.stdout);
  assert.match(j1.id, /^r-20261117-[0-9a-f]{6}$/);
  assert.equal(j1.path, `rulings/${j1.id}.md`);
  assert.deepEqual(j1.superseded, []);
  assert.match(j1.pushed, /not pushed/);
  assert.deepEqual(j1.captureReview.leads, []);
  assert.match(j1.captureReview.instructions, /Local review only/);

  const second = runRecord(a, rec({ question: 'Which mailbox handles expired invitation reminders today?', message: 'rj-2' }), ['--no-push', '--json']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, '');
  const j2 = JSON.parse(second.stdout);
  assert.equal(j2.captureReview.leads.length, 1);
  assert.equal(j2.captureReview.leads[0].id, j1.id);
  assert.equal(j2.captureReview.leads[0].date, '2026-11-17');
  assert.equal(j2.captureReview.leads[0].status, 'in force');
  assert.equal(j2.captureReview.leads[0].group, 'binding');
  assert.equal(j2.captureReview.leads[0].hasExcerpts, false);
  assert.match(j2.captureReview.leads[0].snippet, new RegExp(j1.id));

  // Verify captureReviewData directly
  const idx = S.buildIndex(L.repo(a), undefined, { captureDate: '2026-11-17' });
  const direct = captureReviewData(idx, j2.id, []);
  assert.equal(direct.leads[0].id, j1.id);

  // Verify text mode prints confirmation BEFORE capture review when stdout+stderr are merged
  const f = join(mkdtempSync(join(tmpdir(), 'rec-order-')), 'r.json');
  writeFileSync(f, JSON.stringify(rec({ question: 'Which mailbox handles expired invitation reminders now?', message: 'rj-3' })));
  const merged = spawnSync('sh', ['-c', `node "${TOOL}" --repo "${a}" record "${f}" --no-push 2>&1`], { encoding: 'utf8' });
  assert.equal(merged.status, 0, merged.stdout);
  const confirmPos = merged.stdout.indexOf('recorded at rulings/');
  const reviewPos = merged.stdout.indexOf('Local review only.');
  assert.ok(confirmPos >= 0, 'missing confirmation');
  assert.ok(reviewPos > confirmPos, `expected review after confirmation, got:\n${merged.stdout}`);
});
