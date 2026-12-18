import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankCapture } from '../src/lib/capture-rank.mjs';

function doc(name, { topic = '', question = '', answer = '', statement = '' } = {}) {
  return { name, topic, question, answer, statement };
}

test('fuses BM25 with statement similarity and shared topic scope', () => {
  const current = doc('current', { topic: 'Auth / Passkeys', question: 'Token rotation' });
  const documents = [
    doc('bm25-first', { question: 'Training hours' }),
    doc('same-scope', { topic: 'Auth / OAuth', statement: 'Token rotation policy' }),
    doc('statement', { topic: 'Hiring', statement: 'Token rotation' }),
    doc('answer-fallback', { topic: 'Auth / Sessions', answer: 'Token rotation' }),
    doc('context', { topic: 'Hiring', question: 'Token rotation' }),
    current,
  ];
  assert.deepEqual(rankCapture(documents, current, ['bm25-first', 'context', 'statement']), [
    'bm25-first', 'statement', 'context', 'answer-fallback', 'same-scope',
  ]);
});

test('promotes unique eligible references in question and answer order', () => {
  const current = doc('r-20260114-ffff00', {
    question: 'See ruling 45, RFC-13, and RFC-13. Ignore XRFC-2, adr-one-x, and r-20260114-ffff00.',
    answer: 'Use r-20260110-cdef12 and adr-one instead of ruling 999.',
    statement: 'ruling 88',
  });
  const documents = [
    current,
    ...['RFC-2', '88', 'adr-one', 'r-20260110-cdef12', 'RFC-13', '45'].map((id) => doc(id)),
  ];
  assert.deepEqual(rankCapture(documents, current, ['88', 'RFC-2']), [
    '45', 'RFC-13', 'r-20260110-cdef12', 'adr-one', 'RFC-2', '88',
  ]);
});

test('caps results and preserves index order when focus scores tie', () => {
  const current = doc('current', { question: 'Shared' });
  const documents = Array.from({ length: 20 }, (_, i) => doc(String(i), { question: 'Shared' }));
  assert.deepEqual(rankCapture([current, doc('unrelated')], current, []), []);
  assert.deepEqual(rankCapture([current, ...documents], current, []), documents.slice(0, 18).map(({ name }) => name));
});
