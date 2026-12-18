import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cachePaths,
  cosineSearch,
  formatEmbedText,
  normalizeVector,
  rrfFuse,
  sha256,
  stage0Retrieve,
  syncEmbeddings,
} from '../src/lib/embed.mjs';

function vocabEmbedder(vocab) {
  let calls = 0;
  let totalTexts = 0;
  const fn = async (texts) => {
    calls++;
    totalTexts += texts.length;
    return texts.map((t) => {
      const lower = String(t).toLowerCase();
      const vec = new Float32Array(vocab.length);
      for (let i = 0; i < vocab.length; i++) {
        if (lower.includes(vocab[i])) vec[i] = 1;
      }
      if (vec.every((x) => x === 0)) vec[vocab.length - 1] = 0.01;
      return vec;
    });
  };
  fn.stats = () => ({ calls, totalTexts });
  return fn;
}

test('syncEmbeddings caches Float32 vectors incrementally and only re-embeds changed/new docs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'embed-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const vocab = ['budget', 'swipe', 'passkey', 'spelling', 'fallback'];
  const emb = vocabEmbedder(vocab);
  const docs = [
    { name: 'r-1', topic: 'Budget', question: 'What is the daily budget?', words: '$5 per day', statement: 'Daily cap is $5' },
    { name: 'r-2', topic: 'UI', question: 'Allow swipe actions?', words: 'No swipe actions', statement: 'No row swipe actions' },
    { name: 'r-3', topic: 'Auth', question: 'How to sign?', words: 'Use passkey', statement: 'Passkey required' },
  ];

  // Initial sync embeds all 3.
  const s1 = await syncEmbeddings(docs, { cacheDir: dir, model: 'test/model', embedder: emb });
  assert.equal(s1.stats.embedded, 3);
  assert.equal(s1.stats.reused, 0);
  assert.equal(s1.stats.wroteCache, true);
  assert.equal(s1.dims, vocab.length);
  assert.equal(emb.stats().totalTexts, 3);

  // Second sync reuses 100% with zero embedder calls.
  const s2 = await syncEmbeddings(docs, { cacheDir: dir, model: 'test/model', embedder: emb });
  assert.equal(s2.stats.embedded, 0);
  assert.equal(s2.stats.reused, 3);
  assert.equal(s2.stats.wroteCache, false);
  assert.equal(emb.stats().totalTexts, 3);

  // Adding 1 doc and modifying 1 doc only embeds those 2.
  const docs2 = [
    docs[0],
    { ...docs[1], words: 'No swipe actions on mobile' },
    docs[2],
    { name: 'r-4', topic: 'Copy', question: 'American spelling?', words: 'Yes American spelling', statement: 'Use American spelling' },
  ];
  const s3 = await syncEmbeddings(docs2, { cacheDir: dir, model: 'test/model', embedder: emb });
  assert.equal(s3.stats.embedded, 2);
  assert.equal(s3.stats.reused, 2);
  assert.equal(s3.stats.wroteCache, true);
  assert.equal(emb.stats().totalTexts, 5);

  // Corrupting binary vector file (both size mismatch and same-size torn write) cleanly triggers full rebuild.
  const { binPath, metaPath } = cachePaths(dir, { model: 'test/model', textMode: 'rich' });
  assert.ok(existsSync(binPath));
  writeFileSync(binPath, Buffer.from('corrupt'));
  const s4 = await syncEmbeddings(docs2, { cacheDir: dir, model: 'test/model', embedder: emb });
  assert.equal(s4.stats.embedded, 4);
  assert.equal(s4.stats.reused, 0);

  // Same-byte-length bitflip in .bin must fail binSha256 and rebuild instead of silently pairing corrupted vectors!
  const { readFileSync } = await import('node:fs');
  const rawBin = Buffer.from(readFileSync(binPath));
  rawBin[0] ^= 0xff;
  writeFileSync(binPath, rawBin);
  const s5 = await syncEmbeddings(docs2, { cacheDir: dir, model: 'test/model', embedder: emb });
  assert.equal(s5.stats.embedded, 4);
  assert.equal(s5.stats.reused, 0);

  // Corrupt entry inside meta JSON must fall back cleanly instead of throwing.
  const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  rawMeta.entries[0] = null;
  writeFileSync(metaPath, JSON.stringify(rawMeta));
  const s6 = await syncEmbeddings(docs2, { cacheDir: dir, model: 'test/model', embedder: emb });
  assert.equal(s6.stats.embedded, 4);
  assert.equal(s6.stats.reused, 0);

  // sha256 must hash binary Buffers losslessly rather than coercing invalid UTF-8 bytes through String().
  assert.notEqual(sha256(Buffer.from([0x80, 0x81])), sha256(Buffer.from([0x80, 0x82])));
});

test('cosineSearch ranks L2-normalized vectors accurately and supports allowedIds filtering', async () => {
  const vocab = ['alpha', 'beta', 'gamma', 'delta'];
  const emb = vocabEmbedder(vocab);
  const docs = [
    { name: 'a', words: 'alpha', question: '' },
    { name: 'b', words: 'beta', question: '' },
    { name: 'ab', words: 'alpha beta', question: '' },
  ];
  const store = await syncEmbeddings(docs, { model: 'test/cos', embedder: emb });
  const q = normalizeVector([2, 0, 0, 0]);
  const res = cosineSearch(store, q);
  assert.equal(res[0].id, 'a');
  assert.ok(Math.abs(res[0].score - 1) < 1e-5);
  assert.equal(res[1].id, 'ab');
  assert.ok(res[1].score > 0.7 && res[1].score < 0.72);
  const filtered = cosineSearch(store, q, { allowedIds: new Set(['b', 'ab']), limit: 1 });
  assert.deepEqual(filtered.map((x) => x.id), ['ab']);
});

test('rrfFuse caps BM25 tail noise and enforces reserveBm25 slots', () => {
  const dense = Array.from({ length: 20 }, (_, i) => `d${i}`);
  const bm25 = ['bm-top-1', 'bm-top-2', 'd5', ...Array.from({ length: 10 }, (_, i) => `tail${i}`)];
  const fused = rrfFuse(dense, bm25, { k: 60, wDense: 1, wBm25: 0.5, bm25Limit: 3, reserveBm25: 2, limit: 6 });
  const ids = fused.map((x) => x.id);
  assert.equal(ids.length, 6);
  assert.ok(ids.includes('d5'), 'item strong in both dense and BM25 is promoted');
  assert.ok(ids.includes('bm-top-1'), 'reserved BM25 top-1 kept');
  assert.ok(ids.includes('bm-top-2'), 'reserved BM25 top-2 kept');
  assert.ok(!ids.includes('tail0'), 'BM25 entries past bm25Limit do not pollute fusion');

  // When limit < reserveBm25, result must never exceed limit.
  const smallCap = rrfFuse(dense, bm25, { k: 60, wDense: 1, wBm25: 0.5, bm25Limit: 5, reserveBm25: 20, limit: 4 });
  assert.equal(smallCap.length, 4);

  // A top-reserveBm25 item landing in the tail of top must never be evicted when reserving another missing BM25 item.
  const tailDense = ['x0', 'x1', 'x2', 'bm1'];
  const tailBm = ['bm1', 'bm2'];
  const keptTail = rrfFuse(tailDense, tailBm, { k: 60, wDense: 10, wBm25: 0.1, bm25Limit: 2, reserveBm25: 2, limit: 3 });
  assert.equal(keptTail.length, 3);
  assert.ok(keptTail.some((x) => x.id === 'bm1'), 'top-reserveBm25 item in tail must not be evicted');
  assert.ok(keptTail.some((x) => x.id === 'bm2'), 'missing top-reserveBm25 item must be retained');
});

test('formatEmbedText preserves question, statement, words, pickedOption, correctionSummary, and partials', () => {
  const doc = {
    name: 'r-test',
    topic: 'Messaging',
    question: 'Can the assistant reply automatically?',
    statement: 'The assistant answers general questions directly.',
    words: 'Any general question',
    pickedOption: 'Any general question: answer without draft approval',
    correctionSummary: 'Only applies to general questions.',
    partials: [{ excerpts: ['General questions skip manual approval.'] }],
  };
  const rich = formatEmbedText(doc, 'rich');
  assert.match(rich, /Topic: Messaging/);
  assert.match(rich, /Question: Can the assistant reply automatically/);
  assert.match(rich, /Decision: The assistant answers general questions directly/);
  assert.match(rich, /Words: Any general question/);
  assert.match(rich, /Picked: Any general question: answer without draft approval/);
  assert.match(rich, /Correction: Only applies to general questions/);
  assert.match(rich, /Excerpt: General questions skip manual approval/);

  const dig = formatEmbedText(doc, 'digest');
  assert.match(dig, /The assistant answers general questions directly/);
  assert.match(dig, /words: Any general question/);
  assert.match(dig, /also decided: General questions skip manual approval/);
});

test('stage0Retrieve combines local embeddings and BM25 via RRF cleanly offline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stage0-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const emb = vocabEmbedder(['billing', 'swipe', 'passkey', 'other']);
  const docs = [
    { name: 'r-1', words: 'billing pricing', question: 'billing rate?' },
    { name: 'r-2', words: 'no swipe', question: 'swipe gestures?' },
    { name: 'r-3', words: 'passkey login', question: 'passkey auth?' },
  ];
  const res = await stage0Retrieve(docs, 'swipe gestures', [{ name: 'r-2' }], {
    cacheDir: dir,
    model: 'test/s0',
    limit: 2,
    embedder: emb,
  });
  assert.equal(res.pool[0].id, 'r-2');
  assert.equal(res.pool.length, 2);
  assert.equal(res.store.stats.embedded, 3);
});
