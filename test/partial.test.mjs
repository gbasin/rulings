import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, repo } from '../src/lib/rulings.mjs';
import { digest } from '../src/lib/retrieve.mjs';
import { formatResult, loadIndex, pickPrompt, search } from '../src/lib/search.mjs';

const CLI = fileURLToPath(new URL('../bin/rulings.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rulings-partial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = repo(root);
  mkdirSync(r.rulings);
  const dir = join(root, 'partial-supersessions');
  mkdirSync(dir);
  const write = (id, status, words, note) => writeFileSync(join(r.rulings, `${id}.md`), [
    '---', `status: ${status}`, '---', '', '## Words', '', `> ${words}`, '', '## The question', '',
    '> Does the publication rule apply?', '', '## Record', '', '- format: record-v1',
    '', "## Note (the recording agent's)", '', note, '',
  ].join('\n'));
  write('source', 'superseded by replacement', 'Replace the red banner, keep the amber footer', 'Note-only phrase.');
  const replacement = (status) => write('replacement', status, 'Replace the blue banner', 'An agent explanation.');
  replacement('in force');
  const sidecar = (excerpts, target = 'replacement') => writeFileSync(join(dir, 'source.json'), JSON.stringify({ replacement: target, excerpts }));
  sidecar(['keep the amber footer']);
  return { r, replacement, sidecar };
}

test('active excerpts are discoverable under the replacement and shown from both records', async (t) => {
  const { r } = fixture(t);
  assert.deepEqual(check(r), []);
  const res = await search(r, 'amber footer');
  assert.deepEqual(res.groups.map((g) => [g.group, g.hits.map((h) => h.name)]), [
    ['binding', ['replacement']], ['superseded', ['source']],
  ]);
  const [hit] = res.groups[0].hits;
  const quote = /Surviving excerpt from source: "keep the amber footer"/;
  assert.match(digest(hit), quote);
  assert.doesNotMatch(digest(hit), /Replace the red banner|An agent explanation/);
  assert.match(pickPrompt('amber footer', [hit]), quote);
  assert.match(formatResult(res), quote);
  for (const id of ['source', 'replacement']) {
    const shown = execFileSync(process.execPath, [CLI, 'show', id], { cwd: r.root, encoding: 'utf8' });
    assert.match(shown, /Partial supersession: source → replacement \(active; surviving words from source, computed now, not part of this record\)\n\n> keep the amber footer/);
    assert.ok(shown.indexOf('## Partial supersession:') < shown.indexOf('## Words'));
  }
});

test('non-verbatim or wrong-link excerpts fail before search can use cached data', (t) => {
  const { r, sidecar } = fixture(t);
  loadIndex(r);
  sidecar(['Note-only phrase.']);
  assert.match(check(r).join('\n'), /every excerpt must appear verbatim/);
  assert.throws(() => loadIndex(r), /every excerpt must appear verbatim/);
  sidecar(['keep the amber footer'], 'source');
  assert.match(check(r).join('\n'), /distinct replacement/);
  sidecar(['keep the amber footer'], '../outside');
  assert.match(check(r).join('\n'), /distinct replacement/);
});

test('excerpts become historical when the replacement is withdrawn', (t) => {
  const { r, replacement } = fixture(t);
  assert.equal(loadIndex(r).docs.find((d) => d.name === 'replacement').partials.length, 1);
  replacement('withdrawn');
  assert.deepEqual(check(r), []);
  assert.equal(loadIndex(r).docs.find((d) => d.name === 'replacement').partials.length, 0);
  const shown = execFileSync(process.execPath, [CLI, 'show', 'source'], { cwd: r.root, encoding: 'utf8' });
  assert.match(shown, /Partial supersession: source → replacement \(historical; surviving words from source, computed now, not part of this record\)/);
});
