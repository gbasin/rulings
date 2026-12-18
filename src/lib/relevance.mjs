// Deterministic relevance: which approved clauses a piece of text touches. No model call.
// Three signals, in order of strength: an explicit clause id or spec number, the area's
// trigger terms, and word overlap between the text and each clause in a triggered area.

const STOP = new Set('a an and are as at be been before but by can could do does for from had has have her his how i if in into is it its itself just may me more most my no not now of on once one only or our out over own same she should so some such than that the their them then there these they this those to too under until up very was we were what when where which while who whom why will with would you your yes also any each every other it\'s here which ask asks asked'.split(' '));

export function tokens(text) {
  const t = String(text || '').toLowerCase().replace(/[`"“”'’]/g, ' ');
  return t.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem);
}
function stem(w) { return w.replace(/(ings?|edly|ed|es|s)$/, '').replace(/(.)\1$/, '$1') || w; }

export function specNumbers(text) { return [...new Set([...text.matchAll(/\b(\d{1,2}\.\d{1,2}\.\d{1,3}[a-z]?)\b/g)].map((m) => m[1]))]; }
export function clauseIds(text) { return [...new Set([...text.matchAll(/\bc-[0-9a-f]{4}\b/g)].map((m) => m[0]))]; }

let _df = null;
function docFreq(idx) {
  if (_df?.idx === idx) return _df;
  const df = new Map(); let n = 0;
  for (const a of idx.areas) for (const c of a.clauses) { n++; for (const w of new Set(tokens(c.title + ' ' + c.text))) df.set(w, (df.get(w) || 0) + 1); }
  _df = { idx, df, n }; return _df;
}

export function areaHits(idx, text) {
  const low = text.toLowerCase();
  return idx.areas.filter((a) => a.terms.some((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(low)));
}

// Score every clause in the triggered areas. Returns sorted [{clause, area, score, explicit}].
export function relevant(idx, text, { top = 3, min = 6, mustHold = true } = {}) {
  const { df, n } = docFreq(idx);
  const q = tokens(text);
  const qset = new Set(q);
  const specs = specNumbers(text); const ids = clauseIds(text);
  const areas = new Set(areaHits(idx, text).map((a) => a.area));
  const out = [];
  for (const a of idx.areas) for (const c of a.clauses) {
    const spec = c.fields.spec.split(' ')[0];
    const explicit = ids.includes(c.id) || specs.includes(spec);
    if (!explicit && !areas.has(a.area)) continue;
    const ct = new Set(tokens(c.title + ' ' + c.text));
    let score = 0;
    for (const w of qset) if (ct.has(w)) score += Math.log(1 + n / (df.get(w) || 1));
    out.push({ clause: c, area: a.area, score: Math.round(score * 10) / 10, explicit });
  }
  out.sort((x, y) => (y.explicit - x.explicit) || (y.score - x.score));
  // A cited spec number names a rule that is now several clauses: keep its best two pieces.
  const perSpec = {};
  const picked = out.filter((h) => h.explicit && (perSpec[h.clause.fields.spec] = (perSpec[h.clause.fields.spec] || 0) + 1) <= 2);
  picked.push(...out.filter((h) => !h.explicit && h.score >= min).slice(0, top));
  // A must-hold clause that matches at all is attached even outside the top: its breach cannot be undone.
  if (mustHold) for (const h of out) if (h.clause.mustHold && h.score >= min && !picked.includes(h)) picked.push(h);
  return { picked, all: out, areas: [...areas], specs, ids };
}

export function sentences(text) { return text.replace(/\s*\[[^\]]*\]\s*$/, '').split(/(?<=[.!?])\s+(?=[A-Z"“(])/).filter(Boolean); }

// The clause sentence that best overlaps the text (usually the options).
export function bestSentence(clause, text) {
  const q = new Set(tokens(text));
  let best = null; let bs = -1;
  for (const s of sentences(clause.text)) {
    const st = tokens(s); const sc = st.filter((w) => q.has(w)).length / Math.sqrt(st.length || 1);
    if (sc > bs) { bs = sc; best = s; }
  }
  return best;
}

export const SILENCE = /\bno ruling (?:addresses|covers|on)\b|\bnot (?:in|covered by|addressed (?:by|in)) the spec\b|\bspec (?:is silent|doesn'?t say|does not say|says nothing)\b|\bno rule (?:covers|for|on)\b|\bthe law is silent\b|\bunruled\b|\bnothing (?:in the spec|rules) /i;
