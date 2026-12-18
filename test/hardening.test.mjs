// Regression tests for capture guardrails, atomic supersession, and fail-loud retrieval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import * as L from '../src/lib/rulings.mjs';
import * as Rec from '../src/lib/record.mjs';
import * as S from '../src/lib/search.mjs';
import * as T from '../src/lib/retrieve.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const TOOL = join(ROOT, 'bin/rulings.mjs');
const OFF = { ...process.env, RULINGS_ONE_TIME_GATE: 'off' };
const g = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function tmpRepo(withGit = true) {
  const d = mkdtempSync(join(tmpdir(), 'decisions-harden-'));
  mkdirSync(join(d, 'rulings'));
  mkdirSync(join(d, 'proposals'));
  if (withGit) {
    g(d, 'init', '-q', '-b', 'main');
    g(d, 'config', 'user.email', 'test@example.invalid');
    g(d, 'config', 'user.name', 'test');
    writeFileSync(join(d, '.gitignore'), '.cache/\n');
    g(d, 'add', '-A');
    g(d, 'commit', '-q', '-m', 'init');
  }
  return d;
}

test('check refuses orphan, unlinked, and non-markdown files in corrections/ (ignoring .DS_Store) and rejects p-r- supersession', () => {
  const d = tmpRepo(true);
  const r = L.repo(d);
  const w = Rec.writeRecord(r, { date: '2026-12-10', session: 's1', message: 'm1', kind: 'typed', words: 'Keep it', question: 'Keep?' });
  const lean = Rec.writeRecord(r, { date: '2026-12-10', session: 's1', message: 'm2', kind: 'typed', words: 'maybe not', question: 'Keep?' }, { dir: join(d, 'proposals', 'leans'), lean: true });
  L.commit(r, 'ruling and lean');
  mkdirSync(join(d, 'corrections'));

  writeFileSync(join(d, 'corrections', '.DS_Store'), 'junk');
  writeFileSync(join(d, 'corrections', 'r-20261210-000000.md'), 'Orphan correction\n');
  assert.ok(L.check(r).some((e) => /orphan or unlinked correction file/.test(e)));

  execFileSync('rm', [join(d, 'corrections', 'r-20261210-000000.md')]);
  writeFileSync(join(d, 'corrections', `${w.id}.md`), 'Unlinked correction\n');
  assert.ok(L.check(r).some((e) => /orphan or unlinked correction file/.test(e)));

  writeFileSync(join(d, 'corrections', 'notes.txt'), 'stray\n');
  assert.ok(L.check(r).some((e) => /unexpected non-markdown entry/.test(e)));

  execFileSync('rm', [join(d, 'corrections', 'notes.txt')]);
  const orig = readFileSync(w.path, 'utf8');
  writeFileSync(w.path, orig.replace('status: in force', `status: superseded by ${lean.id}`));
  assert.ok(L.check(r).some((e) => /non-binding lean\/proposal/.test(e)));

  writeFileSync(w.path, orig.replace('status: in force', `status: withdrawn\ndisposition: Verified capture correction in corrections/${w.id}.md`));
  assert.deepEqual(L.check(r), []);
});

test('record requires session and message pointers while lean allows omitting them and refuses supersedes', () => {
  const d = tmpRepo(true);
  const r = L.repo(d);
  const existing = Rec.writeRecord(r, { date: '2026-12-10', session: 's0', message: 'm0', kind: 'typed', words: 'Prior rule', question: 'Prior?' });
  L.commit(r, 'prior');

  const base = { date: '2026-12-10', kind: 'typed', words: 'Require pointers', question: 'Should pointers be required?' };
  for (const drop of [{ session: '', message: 'm1' }, { session: 's1', message: '' }]) {
    const res = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--no-push'], {
      input: JSON.stringify({ ...base, ...drop }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 3);
    assert.match(res.stderr, /not recorded: missing/);
    assert.match(res.stderr, /rulings lean/);
  }
  assert.deepEqual(readdirSync(join(d, 'rulings')).filter((f) => f.endsWith('.md')), [`${existing.id}.md`]);

  const leanFile = join(mkdtempSync(join(tmpdir(), 'lean-sup-')), 'lean.json');
  writeFileSync(leanFile, JSON.stringify(base));
  for (const [args, body, inputFile] of [
    [['lean', '-', '--no-push'], { ...base, supersedes: existing.id }, null],
    [['lean', '-', '--supersedes', existing.id, '--no-push'], base, null],
    [['lean', '--supersedes', existing.id, leanFile, '--no-push'], null, leanFile],
  ]) {
    const badLean = spawnSync('node', [TOOL, '--repo', d, ...args], {
      ...(inputFile ? {} : { input: JSON.stringify(body) }),
      encoding: 'utf8',
    });
    assert.equal(badLean.status, 2);
    assert.match(badLean.stderr, /lean cannot supersede/);
    assert.match(readFileSync(existing.path, 'utf8'), /^---\nstatus: in force\n---\n/);
  }
  assert.deepEqual(readdirSync(join(d, 'proposals')), []);

  const leanRes = spawnSync('node', [TOOL, '--repo', d, 'lean', '-', '--no-push'], {
    input: JSON.stringify(base),
    encoding: 'utf8',
  });
  assert.equal(leanRes.status, 0, leanRes.stderr);
  assert.match(leanRes.stdout, /lean p-r-\S+ recorded/);
});

test('record blocks obvious one-time PR approvals unless --allow-one-time is passed, and spares standing policy/compound rulings', () => {
  const d = tmpRepo(true);
  const blockedCases = [
    {
      date: '2026-01-10', session: 's1', message: 'm1', kind: 'picked',
      words: 'Land it (Recommended)',
      question: '#101 is reviewed and CI is green. Land it?',
      options: [{ label: 'Land it (Recommended)', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm2', kind: 'typed',
      words: 'Yes, land #101',
      question: 'Ready to go?',
    },
    {
      date: '2026-01-10', session: 's1', message: 'm3', kind: 'picked',
      words: 'Approve',
      question: 'Merge PR 101 now?',
      options: [{ label: 'Approve', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4', kind: 'typed',
      words: 'Ship it',
      question: 'Should we deploy this change?',
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4b', kind: 'picked',
      words: 'Land both (Recommended)',
      question: 'Two small cleanup PRs (#102 and #103) are reviewed clean. Land them?',
      options: [{ label: 'Land both (Recommended)', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4c', kind: 'picked',
      words: 'Land the pair after the tests (Recommended)',
      question: '#104 and #105 are reviewed. Land the pair once two test gaps are closed?',
      options: [{ label: 'Land the pair after the tests (Recommended)', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4d', kind: 'picked',
      words: 'Land all three after the tests (Recommended)',
      question: '#106, #107, #108 are reviewed. Land them once the test pins are in?',
      options: [{ label: 'Land all three after the tests (Recommended)', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4e', kind: 'picked',
      words: 'Land as is (Recommended)',
      question: '#109 is reviewed. How should it land?',
      options: [{ label: 'Land as is (Recommended)', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4f', kind: 'picked',
      words: 'Merge when green (Recommended)',
      question: 'PR #110 passed re-check. Merge?',
      options: [{ label: 'Merge when green (Recommended)', picked: true }, { label: 'Hold' }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm4g', kind: 'typed',
      words: 'go for it',
      question: '#111 and #112 are re-checked clean. Land them?',
    },
  ];
  for (const c of blockedCases) {
    const blocked = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--no-push'], {
      input: JSON.stringify(c),
      encoding: 'utf8',
      env: OFF,
    });
    assert.equal(blocked.status, 3, `expected block for words=${c.words}`);
    assert.match(blocked.stderr, /one-time approval belongs on the PR, Issue, or transcript/);
  }

  const allowed = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--allow-one-time', '--no-push'], {
    input: JSON.stringify(blockedCases[0]),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(allowed.status, 0, allowed.stderr);

  const allowedStanding = [
    {
      date: '2026-01-10', session: 's1', message: 'm5', kind: 'picked',
      words: 'Keep one-time approvals out of standing rulings altogether',
      question: 'How should one-time approvals (like "land this PR", "run this one DB transition") be recorded?',
      options: [{ label: 'Keep one-time approvals out of standing rulings altogether', picked: true }],
    },
    {
      date: '2026-01-10', session: 's1', message: 'm6', kind: 'typed',
      words: 'Shorten the summary',
      question: 'PR #120 updates the summary wording. Should we shorten it? Land it as is?',
    },
    {
      date: '2026-01-10', session: 's1', message: 'm7', kind: 'picked',
      words: '(Recommended) Adopt v2 API pagination and land PR #140 once CI passes: rename query parameter from pageToken to cursor and update docs.',
      question: 'How should we handle v2 pagination and landing PR #140?',
      options: [{ label: '(Recommended) Adopt v2 API pagination and land PR #140 once CI passes', picked: true }],
    },
  ];
  for (const okRec of allowedStanding) {
    const ok = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--no-push'], {
      input: JSON.stringify(okRec),
      encoding: 'utf8',
      env: OFF,
    });
    assert.equal(ok.status, 0, ok.stderr);
  }
});

test('record --supersedes atomically writes or rolls back cleanly, checks target status, and supports --force', () => {
  const d = tmpRepo(true);
  const r = L.repo(d);
  const r1 = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--no-push'], {
    input: JSON.stringify({ date: '2026-01-08', session: 's1', message: 'm1', kind: 'typed', words: 'Mask email addresses in export logs', question: 'Should audit exports mask user email addresses?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(r1.status, 0, r1.stderr);
  const id1 = r1.stdout.match(/ruling (r-\S+)/)[1];

  const missingFlagVal = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', '--no-push'], {
    input: JSON.stringify({ date: '2026-01-08', session: 's1', message: 'm-flag', kind: 'typed', words: 'Other', question: 'Other?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(missingFlagVal.status, 2);
  assert.match(missingFlagVal.stderr, /--supersedes requires a value/);

  const badTarget = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', 'r-99999999-deadbe', '--no-push'], {
    input: JSON.stringify({ date: '2026-01-08', session: 's1', message: 'm2', kind: 'typed', words: 'Show raw email addresses', question: 'Should audit exports mask user email addresses?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(badTarget.status, 1);
  assert.match(badTarget.stderr, /cannot supersede unknown ruling/);
  assert.equal(readdirSync(join(d, 'rulings')).filter((f) => f.endsWith('.md')).length, 1);

  // Create a broken target whose malformed status header triggers pre-validation failure, plus a withdrawn target.
  const broken = Rec.writeRecord(r, { date: '2026-12-08', session: 's1', message: 'm-broken', kind: 'typed', words: 'Broken', question: 'Broken?' });
  const withdrawnRec = Rec.writeRecord(r, { date: '2026-12-08', session: 's1', message: 'm-wd', kind: 'typed', words: 'Withdrawn rule', question: 'Withdrawn?' }, { status: 'withdrawn' });
  L.commit(r, 'broken and withdrawn');
  writeFileSync(broken.path, 'no header here\n');

  const atomicFail = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', `${id1},${broken.id}`, '--no-push'], {
    input: JSON.stringify({ date: '2026-12-08', session: 's1', message: 'm-rollback', kind: 'typed', words: 'Rollback test', question: 'Rollback?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(atomicFail.status, 2);
  assert.match(atomicFail.stderr, /ruling has no status header/);
  assert.match(readFileSync(join(d, 'rulings', `${id1}.md`), 'utf8'), /^---\nstatus: in force\n---\n/);
  assert.equal(readdirSync(join(d, 'rulings')).filter((f) => f.endsWith('.md')).length, 3);
  g(d, 'checkout', '--', `rulings/${broken.id}.md`);

  // Withdrawn target is refused without --force, leaving zero new files, then succeeds with --force.
  const noForce = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', withdrawnRec.id, '--no-push'], {
    input: JSON.stringify({ date: '2026-12-08', session: 's1', message: 'm-wf', kind: 'typed', words: 'Force test', question: 'Force?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(noForce.status, 2);
  assert.match(noForce.stderr, /current status is "withdrawn"/);
  assert.equal(readdirSync(join(d, 'rulings')).filter((f) => f.endsWith('.md')).length, 3);

  const forced = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', withdrawnRec.id, '--force', '--no-push'], {
    input: JSON.stringify({ date: '2026-12-08', session: 's1', message: 'm-wf', kind: 'typed', words: 'Force test', question: 'Force?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(forced.status, 0, forced.stderr);
  const forcedId = forced.stdout.match(/ruling (r-\S+)/)[1];
  assert.match(readFileSync(withdrawnRec.path, 'utf8'), new RegExp(`^---\\nstatus: superseded by ${forcedId}\\n---\\n`));

  // Hook-triggered mid-commit failure rolls back both the newly created file and mutated target statuses.
  mkdirSync(join(d, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(d, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "hook refused" >&2\nexit 1\n', { mode: 0o755 });
  const hookFail = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', id1, '--no-push'], {
    input: JSON.stringify({ date: '2026-12-08', session: 's1', message: 'm-hook', kind: 'typed', words: 'Hook rollback', question: 'Hook?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(hookFail.status, 2);
  assert.match(readFileSync(join(d, 'rulings', `${id1}.md`), 'utf8'), /^---\nstatus: in force\n---\n/);
  assert.equal(readdirSync(join(d, 'rulings')).filter((f) => f.endsWith('.md')).length, 4);
  assert.equal(g(d, 'status', '--porcelain').trim(), '');
  execFileSync('rm', [join(d, '.git', 'hooks', 'pre-commit')]);

  const r2 = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', id1, '--no-push'], {
    input: JSON.stringify({ date: '2026-01-08', session: 's1', message: 'm2', kind: 'typed', words: 'Always include hashed user IDs', question: 'Replacing earlier pick: should audit exports identify users?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(r2.status, 0, r2.stderr);
  const id2 = r2.stdout.match(/ruling (r-\S+)/)[1];
  assert.match(readFileSync(join(d, 'rulings', `${id1}.md`), 'utf8'), new RegExp(`^---\\nstatus: superseded by ${id2}\\n---\\n`));
  assert.deepEqual(L.check(L.repo(d)), []);
  const changed = g(d, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
  assert.deepEqual(changed, [`rulings/${id1}.md`, `rulings/${id2}.md`].sort());

  // Push failure after commit must preserve the clean local commit and working tree.
  g(d, 'remote', 'add', 'bad', '/nonexistent/decisions-remote.git');
  const pushFail = spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--supersedes', id2, '--remote', 'bad'], {
    input: JSON.stringify({ date: '2026-12-08', session: 's1', message: 'm3', kind: 'typed', words: 'Local commit preserved on push fail', question: 'Preserve commit on push fail?' }),
    encoding: 'utf8',
    env: OFF,
  });
  assert.equal(pushFail.status, 2);
  assert.match(pushFail.stderr, /committed locally, push failed/);
  assert.equal(g(d, 'status', '--porcelain').trim(), '');
  const headFiles = g(d, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
  assert.equal(headFiles.length, 2);
  const id3 = headFiles.find((f) => f !== `rulings/${id2}.md`).replace(/^rulings\/|\.md$/g, '');
  assert.match(readFileSync(join(d, 'rulings', `${id2}.md`), 'utf8'), new RegExp(`^---\\nstatus: superseded by ${id3}\\n---\\n`));
  assert.deepEqual(L.check(L.repo(d)), []);
});

test('digest and confirm preserve late policy clauses, picked option descriptions, opt-in search summaries, and refresh cache on correction edits', async () => {
  const base = mkdtempSync(join(tmpdir(), 'decisions-rulings-nested-'));
  const d = join(base, 'repo');
  mkdirSync(join(d, 'rulings'), { recursive: true });
  mkdirSync(join(d, 'proposals'), { recursive: true });
  mkdirSync(join(d, 'corrections'), { recursive: true });
  g(d, 'init', '-q', '-b', 'main');
  g(d, 'config', 'user.email', 'test@example.invalid');
  g(d, 'config', 'user.name', 'test');
  writeFileSync(join(d, '.gitignore'), '.cache/\n');
  g(d, 'add', '-A');
  g(d, 'commit', '-q', '-m', 'init');

  const r = L.repo(d);
  const wLong = Rec.writeRecord(r, {
    date: '2026-01-08', session: 's1', message: 'm1', kind: 'typed',
    words: 'Yes, omit debug headers',
    question: `${'Intro context padding for telemetry question. '.repeat(9)}Also omit internal debug headers and request IDs from client analytics.`,
  });
  const wOpt = Rec.writeRecord(r, {
    date: '2026-01-08', session: 's1', message: 'm2', kind: 'picked',
    words: 'Region defaults',
    question: 'How should edge caches handle region defaults?',
    options: [
      { label: 'Single region', description: 'Rejects text saying (picked) inside description only' },
      { label: 'Region defaults', description: 'Enables region-aware cache TTLs on main', picked: true },
    ],
  });
  const wCorr = Rec.writeRecord(r, {
    date: '2026-01-09', session: 's1', message: 'm3', kind: 'typed',
    words: 'us-east and eu-west',
    question: 'Which default cache regions apply?',
  });
  const wProvOnly = Rec.writeRecord(r, {
    date: '2026-01-09', session: 's1', message: 'm4', kind: 'typed',
    words: 'Same default wording',
    question: 'Pointer fix only?',
  });

  writeFileSync(join(d, 'corrections', `${wCorr.id}.md`), `# Capture correction for ${wCorr.id}\n\nProvenance preamble that stays out of prompts.\n\n## Search summary\n\nus-east and eu-west defaults bind; retry note was a question back.\n`);
  writeFileSync(wCorr.path, readFileSync(wCorr.path, 'utf8').replace('status: in force', `status: in force\ndisposition: Verified capture correction in corrections/${wCorr.id}.md`));
  writeFileSync(join(d, 'corrections', `${wProvOnly.id}.md`), `# Capture correction for ${wProvOnly.id}\n\nThe source comparison found differences in options.\n`);
  writeFileSync(wProvOnly.path, readFileSync(wProvOnly.path, 'utf8').replace('status: in force', `status: in force\ndisposition: Verified capture correction in corrections/${wProvOnly.id}.md`));

  const idx = S.loadIndex(r);
  const byName = new Map(idx.docs.map((doc) => [doc.name, doc]));
  assert.match(T.digest(byName.get(wLong.id)), /omit internal debug headers and request IDs/);
  assert.match(T.digest(byName.get(wOpt.id)), /picked: Region defaults: Enables region-aware cache TTLs on main/);
  assert.equal(byName.get(wOpt.id).pickedOption, 'Region defaults: Enables region-aware cache TTLs on main');
  assert.match(T.digest(byName.get(wCorr.id)), /correction: us-east and eu-west defaults bind; retry note was a question back\./);
  assert.doesNotMatch(T.digest(byName.get(wCorr.id)), /Provenance preamble/);
  assert.equal(byName.get(wProvOnly.id).correctionSummary, null);
  assert.doesNotMatch(T.digest(byName.get(wProvOnly.id)), /correction:|source comparison/);

  // Editing a correction file must invalidate the cached search index.
  const future = new Date(Date.now() + 5000);
  writeFileSync(join(d, 'corrections', `${wCorr.id}.md`), `# Capture correction for ${wCorr.id}\n\nProvenance.\n\n## Search summary\n\nUpdated substantive correction summary for us-east and eu-west.\n`);
  utimesSync(join(d, 'corrections', `${wCorr.id}.md`), future, future);
  const idxRefreshed = S.loadIndex(r);
  assert.match(idxRefreshed.docs.find((doc) => doc.name === wCorr.id).correctionSummary, /Updated substantive correction summary/);

  const dir = mkdtempSync(join(tmpdir(), 'stub-recall-'));
  const callStub = join(dir, 'call.mjs');
  writeFileSync(callStub, `export default async (prompt) => {
    if (/^Group these rulings/.test(prompt)) {
      const ids = [...prompt.matchAll(/^(r-\\d{8}-[0-9a-f]+)/gm)].map((m) => m[1]);
      return { parsed: { groups: [{ label: 'Matched rulings', conflict: false, ids }] }, cost: 0 };
    }
    if (/CANDIDATES:/.test(prompt)) {
      const lines = prompt.split('\\n').filter((l) => /^r-\\d{8}-/.test(l));
      const results = [];
      for (const l of lines) {
        if (/omit internal debug headers/.test(l) || /Enables region-aware cache TTLs on main/.test(l) || /Updated substantive correction summary/.test(l)) {
          const id = l.split(' | ')[0];
          results.push({ id, decides: 'matched substantive digest/confirm content', grade: 'direct' });
        }
      }
      return { parsed: { results }, cost: 0 };
    }
    return { parsed: { ids: [], relevant: [] }, cost: 0 };
  };\n`);
  const jevStub = join(dir, 'jev.mjs');
  writeFileSync(jevStub, `export default async (state, qs) => ({
    answers: Object.fromEntries(Object.entries(qs).map(([k, v]) => [k, { noul: /(${wLong.id}|${wOpt.id}|${wCorr.id}) \\|/.test(v.instructions) ? 0.95 : 0.01 }])),
    usage: { input_tokens: 0 },
  });\n`);
  const res = spawnSync('node', [TOOL, '--repo', d, 'search', 'debug header exclusion, region cache TTLs, and default regions', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, RULINGS_SEARCH_APPROACH: 'jev-triple', RULINGS_SEARCH_CALL: callStub, RULINGS_JEV_CALL: jevStub, RULINGS_SEARCH_LEDGER: 'off' },
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  for (const id of [wLong.id, wOpt.id, wCorr.id]) {
    assert.ok(parsed.ordered.includes(id), `${id} missing from recall benchmark`);
  }
  assert.ok(!parsed.ordered.includes(wProvOnly.id));
});

test('empty or malformed Jev answers (including booleans/strings/out-of-range) and zero-hit candidate caps fail loud with exit 4', () => {
  const d = tmpRepo(true);
  for (let i = 1; i <= 4; i++) {
    const rec = { date: '2026-12-10', session: 's1', message: `m-${i}`, kind: 'typed', words: `Rule ${i}`, question: `Question ${i}?` };
    assert.equal(spawnSync('node', [TOOL, '--repo', d, 'record', '-', '--no-push'], { input: JSON.stringify(rec), encoding: 'utf8', env: OFF }).status, 0);
  }
  const dir = mkdtempSync(join(tmpdir(), 'stub-loud-'));
  const callStub = join(dir, 'call.mjs');
  writeFileSync(callStub, 'export default async () => ({ parsed: { results: [], groups: [] }, cost: 0 });\n');

  const badJev = join(dir, 'bad-jev.mjs');
  writeFileSync(badJev, 'export default async () => ({ answers: { q0: { noul: true }, q1: { noul: "0.5" }, q2: { noul: 1.5 } }, usage: { input_tokens: 0 } });\n');
  const rBad = spawnSync('node', [TOOL, '--repo', d, 'search', 'anything'], {
    encoding: 'utf8',
    env: { ...process.env, RULINGS_SEARCH_APPROACH: 'jev-triple', RULINGS_SEARCH_CALL: callStub, RULINGS_JEV_CALL: badJev, RULINGS_SEARCH_LEDGER: 'off' },
  });
  assert.equal(rBad.status, 4);
  assert.match(rBad.stderr, /INCOMPLETE:.*1 of 1 jev batch failed/);
  assert.match(rBad.stderr, /jev reply missing 4 of 4 scores/);
  assert.doesNotMatch(rBad.stdout + rBad.stderr, /Nothing binding found/);

  const fullJev = join(dir, 'full-jev.mjs');
  writeFileSync(fullJev, 'export default async (state, qs) => ({ answers: Object.fromEntries(Object.keys(qs).map((k, i) => [k, { noul: 0.5 + i * 0.1 }])), usage: { input_tokens: 0 } });\n');
  const rCappedZero = spawnSync('node', [TOOL, '--repo', d, 'search', 'anything'], {
    encoding: 'utf8',
    env: { ...process.env, RULINGS_SEARCH_CALL: callStub, RULINGS_SEARCH_APPROACH: 'jevflag', RULINGS_JEV_CALL: fullJev, RULINGS_SEARCH_MAX_CANDIDATES: '2', RULINGS_SEARCH_LEDGER: 'off' },
  });
  assert.equal(rCappedZero.status, 4);
  assert.match(rCappedZero.stderr, /2 of 4 candidates unchecked \(candidate cap\)/);
  assert.doesNotMatch(rCappedZero.stderr, /candidate cap batches failed/);
  assert.doesNotMatch(rCappedZero.stdout + rCappedZero.stderr, /Nothing binding found/);
});
