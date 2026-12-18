import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'triple-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'rulings'));
  for (let i = 0; i < 45; i++) {
    const status = ['withdrawn', 'held by open question 3', 'superseded by 3'][i] || 'in force';
    writeFileSync(join(root, 'rulings', i + '.md'), [
      '---', 'status: ' + status, '---', '- format: record-v1', i === 4 ? '- flags: in-conflict' : '',
      '## Words', '', '> Rule ' + i + (i === 44 ? ' galaxy' : ''), '',
    ].join('\n'));
  }
  const jev = join(root, 'jev.mjs');
  const log = join(root, 'sizes');
  writeFileSync(jev, `
    import { appendFileSync } from 'node:fs';
    export default (state, qs) => {
      const first = qs.q0.instructions;
      const stage = first.startsWith('Would') ? 'omission' : first.startsWith('Does') ? 'evidence' : 'relevance';
      appendFileSync(process.env.LOG, stage + ' ' + Object.keys(qs).length + '\\n');
      if (state.endsWith('bad-' + stage)) return { answers: {} };
      if (state.endsWith('error-' + stage)) throw new Error('offline');
      return { usage: { input_tokens: 1000 }, answers: Object.fromEntries(Object.entries(qs).map(([key, q]) => {
        const id = Number(q.instructions.match(/Rule (\\d+)/)[1]);
        const p = stage === 'relevance' ? (id === 44 ? 0.29 : 1 - id / 100)
          : stage === 'omission' ? (id === 43 ? 1 : 0.5)
          : state.endsWith('weak') ? 0.59 : id === 5 ? 0.99 : 0.4;
        if (state.endsWith('hidden') && stage === 'omission') return [key, { noul: id <= 12 ? 1 : 0.1 }];
        if (state.endsWith('hidden') && stage === 'evidence') return [key, { noul: id === 15 ? 0.95 : 0.59 }];
        return [key, { noul: p }];
      })) };
    };
  `);
  const model = join(root, 'haiku.mjs');
  writeFileSync(model, 'process.exit(88);');
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, '--repo', root, ...args], {
    encoding: 'utf8', env: { RULINGS_SEARCH_APPROACH: 'jev-triple', RULINGS_JEV_CALL: jev, RULINGS_SEARCH_CALL: model, LOG: log, RULINGS_ENFORCE_CAP_IN_TEST: '1', ...extra },
  });
  const search = (query, env) => run(['search', query, '--json'], env);
  return { root, run, search, sizes: () => readFileSync(log, 'utf8').trim().split('\n') };
}

test('default triple Jev reranks the omission shortlist, preserves status and reports Jev usage without calling Haiku', (t) => {
  const { search, sizes, run } = fixture(t);
  const res = search('galaxy');
  assert.equal(res.status, 0, res.stderr);
  const row = JSON.parse(res.stdout);
  assert.deepEqual(sizes(), ['relevance 43', 'omission 41', 'evidence 32']);
  assert.equal(row.approach, 'jev-triple');
  assert.deepEqual(row.ordered.slice(0, 2), ['5', '43']);
  assert.equal(row.ordered.length, 41);
  assert.deepEqual(row.heldIds, ['1']);
  assert.deepEqual(row.ranking.conflicts, ['4']);
  assert.ok(row.wordMatches.includes('44'));
  assert.equal(row.directCount, 0);
  assert.equal(row.confirmed, false);
  assert.equal(row.calls, 3);
  assert.equal(row.cost, 3000 * 0.042e-6);
  assert.ok(['0', '1', '2', '44'].every((id) => !row.ordered.includes(id)));
  const text = run(['search', 'subject']);
  assert.match(text.stdout, /CONFLICT OR NARROWING: 4/);
  assert.match(text.stdout, /first 10 of 41/);
});

test('clean low-confidence runs exit 0 with LOW CONFIDENCE banner while malformed responses, failed requests and exhausted budgets stop with exit 4', (t) => {
  const { search, run } = fixture(t);
  const weakJson = search('weak');
  assert.equal(weakJson.status, 0, weakJson.stderr);
  const weakRow = JSON.parse(weakJson.stdout);
  assert.equal(weakRow.ranking.lowConfidence, true);
  assert.equal(weakRow.ranking.strongest, 0.59);
  const weakText = run(['search', 'weak'], { RULINGS_SEARCH_CACHE: '0' });
  assert.equal(weakText.status, 0, weakText.stderr);
  assert.match(weakText.stdout, /LOW CONFIDENCE/);
  assert.doesNotMatch(weakText.stdout, /--approach jevflag/);

  for (const query of ['bad-relevance', 'bad-omission', 'bad-evidence', 'error-evidence']) {
    const res = search(query);
    assert.equal(res.status, 4, res.stderr);
    assert.match(res.stderr, /INCOMPLETE/);
    assert.doesNotMatch(res.stderr + res.stdout, /Nothing binding/);
    assert.ok(!('ordered' in JSON.parse(res.stdout)));
  }
  const { search: limited, sizes } = fixture(t);
  assert.equal(limited('subject', { RULINGS_DAILY_CAP_USD: '0.00015' }).status, 4);
  assert.deepEqual(sizes(), ['relevance 43', 'omission 41']);
});

test('batch dispatch honors the candidate cap and rejects accidental full reads', (t) => {
  const { root, run, sizes } = fixture(t);
  const input = join(root, 'questions');
  const output = join(root, 'results');
  writeFileSync(input, '{"id":"example","query":"subject"}\n');
  const args = ['search-batch', input, '--out-model', output, '--approach'];
  const res = run(args.slice(0, -1), { RULINGS_SEARCH_MAX_CANDIDATES: '6' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(sizes(), ['relevance 43', 'omission 5', 'evidence 5']);
  const row = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(row.hits[0], '5');
  assert.equal(row.candidatesCapped, 36);
  assert.equal(row.confirmed, false);
  for (const method of ['jev-trip', 'jev-triple+fullread']) assert.match(run([...args, method]).stderr, /Unknown search approach/);
});

test('the preview surfaces strong evidence outside the first ten combined scores', (t) => {
  const { run } = fixture(t);
  const text = run(['search', 'hidden', '--approach', 'jev-triple']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Strongest evidence outside the first ten: show 15/);
});

test('word matches remain available when higher-ranked matches are retired', (t) => {
  const { root, search } = fixture(t);
  for (let i = 0; i < 60; i++) {
    writeFileSync(join(root, 'rulings', 'retired' + i + '.md'), '---\nstatus: withdrawn\n---\n## Words\n\n> galaxy galaxy galaxy\n');
  }
  const result = search('galaxy');
  assert.deepEqual(JSON.parse(result.stdout).wordMatches, ['44']);
});

test('search honors explicit approach, current environment, then legacy environment before the default', (t) => {
  const { run } = fixture(t);
  const args = ['search', 'subject', '--json'];
  const legacy = { RULINGS_SEARCH_APPROACH: '', LAW_SEARCH_APPROACH: 'bad-legacy' };
  const current = { LAW_SEARCH_APPROACH: 'bad-legacy', RULINGS_SEARCH_APPROACH: 'bad-current' };
  assert.match(run(args, legacy).stderr, /Unknown search approach: bad-legacy/);
  assert.match(run(args, current).stderr, /Unknown search approach: bad-current/);
  const explicit = run([...args, '--approach', 'jev-triple'], current);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).approach, 'jev-triple');
});

test('default batch marks clean low-confidence runs with lowConfidence and exits 4 only on real failures', (t) => {
  const { root, run } = fixture(t);
  const input = join(root, 'queries.jsonl');
  const output = join(root, 'model.jsonl');
  writeFileSync(input, '{"id":"a","query":"weak"}\n{"id":"b","query":"subject"}\n');
  const res = run(['search-batch', input, '--out-model', output]);
  assert.equal(res.status, 0, res.stderr);
  const [weak, strong] = readFileSync(output, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(weak.ranking.lowConfidence, true);
  assert.equal(strong.hits[0], '5');
  assert.equal(strong.confirmed, false);

  const badInput = join(root, 'bad-queries.jsonl');
  const badOutput = join(root, 'bad-model.jsonl');
  writeFileSync(badInput, '{"id":"a","query":"error-evidence"}\n{"id":"b","query":"subject"}\n');
  const badRes = run(['search-batch', badInput, '--out-model', badOutput]);
  assert.equal(badRes.status, 4);
  const [failedRow] = readFileSync(badOutput, 'utf8').trim().split('\n').map(JSON.parse);
  assert.match(failedRow.error, /evidence/);
  assert.ok(!('hits' in failedRow));
});
