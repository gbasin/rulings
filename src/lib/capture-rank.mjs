const stopWords = new Set('it they he she his her when to you which what from how with in is are was and an as the if then at do on my by also or before can that for pick after recommended one of our option picked this your new has should its'.split(' '));
const TOKEN_SLUG = /(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_.-]+)(?![\p{L}\p{N}_.-])/gu;

function bag(value) {
  const words = (value.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((word) => word.length > 1 && !stopWords.has(word))
    .map((word) => word.length > 4 ? word.replace(/s+$/, '') : word);
  const terms = new Set(words);
  for (let i = 1; i < words.length; i++) terms.add(words[i - 1] + ' ' + words[i]);
  return terms;
}

function fields({ topic, question, answer, statement }) {
  return [bag(topic + ' ' + question + ' ' + answer), bag(statement || answer)];
}

function topicScope(doc) {
  return doc.topic.split(' /', 1)[0].trim();
}

function similarity(terms, query, weights) {
  let total = 0;
  let overlap = 0;
  for (const term of terms) {
    const weight = weights.get(term);
    total += weight;
    if (query.has(term)) overlap += weight;
  }
  return overlap / Math.max(1, total) ** 0.55;
}

export function rankCapture(docs, current, bm25Ids) {
  const byId = new Map(docs.map((doc) => [doc.name, fields(doc)]));
  const frequencies = new Map();
  for (const [context, statement] of byId.values()) {
    for (const term of new Set([...context, ...statement])) {
      frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    }
  }
  const weights = new Map();
  for (const [term, count] of frequencies) {
    weights.set(term, Math.log(1 + docs.length / count) * (term.includes(' ') ? 1.3 : 1));
  }

  const [query] = byId.get(current.name);
  const scope = topicScope(current);
  const prior = docs.filter((doc) => doc.name !== current.name).map((doc) => {
    const [context, statement] = byId.get(doc.name);
    const sameScope = Boolean(scope && scope === topicScope(doc));
    const focus = (similarity(context, query, weights) + 1.6 * similarity(statement, query, weights)) * (1 + 0.8 * sameScope);
    return { id: doc.name, sameScope, focus };
  });
  const byFocus = [...prior].sort((a, b) => b.focus - a.focus);
  const focusRanks = new Map(byFocus.map(({ id }, rank) => [id, rank]));
  const focusIdsLower = new Map(byFocus.map(({ id }) => [id.toLowerCase(), id]));
  const bm25Ranks = new Map(bm25Ids.map((id, rank) => [id, rank]));
  const score = ({ id, sameScope }) => (
    1 / (12 + (bm25Ranks.get(id) ?? 5000)) + 1.2 / (12 + focusRanks.get(id))
  ) * (1 + 0.25 * sameScope);
  const ranked = prior.filter(({ id, focus }) => focus > 0 || bm25Ranks.has(id)).sort((a, b) => score(b) - score(a)).map(({ id }) => id);
  const refMatches = [];
  const text = `${current.question || ''} ${current.answer || ''}`;
  for (const m of text.matchAll(TOKEN_SLUG)) {
    const rawTok = m[1].replace(/\.+$/, '');
    if (!rawTok) continue;
    const start = m.index;
    const before = text.slice(Math.max(0, start - 7), start);
    if (/^\d+$/.test(rawTok)) {
      if (/ruling\s$/i.test(before) && focusRanks.has(rawTok)) refMatches.push(rawTok);
    } else {
      const canonical = focusIdsLower.get(rawTok.toLowerCase());
      if (canonical) refMatches.push(canonical);
    }
  }
  return [...new Set([...refMatches, ...ranked])].slice(0, 18);
}
