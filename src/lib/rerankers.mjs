// Pluggable Stage-1/Stage-2 rerankers for Stage-0 hybrid retrieval:
//   - local-hybrid: zero-key Stage 0 ONNX + BM25 RRF ($0, offline)
//   - anthropic-hybrid: Anthropic Messages strict-evidence scorer over Stage 0 pool
//   - openai-hybrid: OpenAI Chat Completions strict-evidence scorer over Stage 0 pool
import { anthropicCall, openaiCall } from './providers.mjs';
import { checkBudget, digest } from './retrieve.mjs';

const EVIDENCE_SYSTEM = [
  'You score candidate standing rulings for whether each ruling actually answers a question or settles a necessary part of the answer.',
  'Require the same actor, action, and circumstances (allowing paraphrases).',
  'Reject topic overlap and similar language about a different situation.',
  'Score 0.0 (unrelated) to 1.0 (directly answers or settles a required condition). Reserve >= 0.60 for genuine answers or critical constraints.',
  'Reply with JSON only: {"scores":[{"id":"...","evidence":0.0}]} covering every candidate id.',
].join(' ');

function parseFinite(val, fallback) {
  if (val === undefined || val === null || val === false || val === true) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

const chunk = (xs, n) => {
  const out = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/**
 * Local-only Stage-0 ranker (zero remote model calls).
 * Orders Stage-0 RRF binding results and surfaces held entries above `heldFloor`.
 */
export function rankLocalHybrid(stage0Result, bindingDocs, heldDocs = [], {
  heldFloor: rawHeldFloor = undefined,
} = {}) {
  const heldFloor = parseFinite(rawHeldFloor, parseFinite(process.env.RULINGS_LOCAL_HELD_MIN, 0.45));
  const cosineMap = new Map((stage0Result?.dense || []).map((x) => [x.id, x.score]));
  const bindingSet = new Set(bindingDocs.map((d) => d.name));
  const heldSet = new Set(heldDocs.map((d) => d.name));

  const orderedBinding = (stage0Result?.pool || [])
    .map((x) => x.id)
    .filter((id) => bindingSet.has(id));
  for (const d of bindingDocs) {
    if (!orderedBinding.includes(d.name)) orderedBinding.push(d.name);
  }

  const evidence = new Map();
  for (const id of orderedBinding) {
    evidence.set(id, Math.max(0, Math.min(1, Number(cosineMap.get(id) ?? 0))));
  }

  const heldIds = heldDocs
    .filter((d) => (cosineMap.get(d.name) ?? 0) >= heldFloor)
    .sort((a, b) => (cosineMap.get(b.name) ?? 0) - (cosineMap.get(a.name) ?? 0))
    .map((d) => d.name);

  // Also include Stage-0 fused rank as `relevance` for tie-breaking / diagnostics.
  const relevance = new Map();
  (stage0Result?.pool || []).forEach((x, idx, arr) => {
    relevance.set(x.id, 1 - idx / Math.max(1, arr.length));
  });
  for (const id of heldSet) {
    if (!relevance.has(id)) relevance.set(id, Math.max(0, cosineMap.get(id) ?? 0));
  }

  return { ids: orderedBinding, evidence, relevance, heldIds };
}

async function rankWithJsonJudge({
  providerName,
  callFn,
  query,
  docs,
  heldDocs = [],
  ledgerPath,
  topN: rawTopN = undefined,
  batchSize: rawBatchSize = undefined,
  heldThreshold: rawHeldThreshold = undefined,
}) {
  const topN = Math.max(1, Math.floor(parseFinite(rawTopN, parseFinite(process.env.RULINGS_EVIDENCE_TOP_N, 60))));
  const batchSize = Math.max(1, Math.floor(parseFinite(rawBatchSize, parseFinite(process.env.RULINGS_LLM_BATCH_SIZE, 20))));
  const heldThreshold = parseFinite(rawHeldThreshold, parseFinite(process.env.RULINGS_JEV_T, 0.3));
  const maxConcurrency = Math.max(1, Math.floor(parseFinite(process.env.RULINGS_LLM_MAX_CONCURRENCY, 4)));
  const pool = [...docs.slice(0, topN), ...heldDocs.slice(0, 20)];
  if (!pool.length) return { ids: [], evidence: new Map(), relevance: new Map(), heldIds: [] };

  try {
    checkBudget(ledgerPath);
  } catch (err) {
    return { failure: { pass: 'budget', failed: 1, total: 1, errors: [err.message] } };
  }

  const batches = chunk(pool, batchSize);
  let failed = 0;
  let budgetHit = false;
  const errors = [];
  const scores = new Map();
  let totalCost = 0;
  let calls = 0;

  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(maxConcurrency, batches.length) }, async () => {
    while (nextIdx < batches.length) {
      const batch = batches[nextIdx++];
      const prompt = [
        `QUESTION: ${query}`,
        '',
        'CANDIDATES (id | topic | decision | words):',
        ...batch.map(digest),
      ].join('\n');

      let res;
      try {
        res = await callFn(prompt);
      } catch (err) {
        failed++;
        if (err?.code === 'BUDGET_EXCEEDED') budgetHit = true;
        errors.push(String(err?.message || err).slice(0, 200));
        continue;
      }

      calls++;
      totalCost += Number(res.cost || 0);
      const items = Array.isArray(res.parsed?.scores) ? res.parsed.scores : null;
      if (!items) {
        failed++;
        errors.push(`${providerName} reply missing scores array`);
        continue;
      }
      const batchSet = new Set(batch.map((d) => d.name));
      const seen = new Set();
      for (const item of items) {
        const id = String(item?.id || '');
        const val = Number(item?.evidence);
        if (!batchSet.has(id) || !Number.isFinite(val)) continue;
        scores.set(id, Math.max(0, Math.min(1, val)));
        seen.add(id);
      }
      const missingCount = batch.length - seen.size;
      if (missingCount > 0) {
        failed++;
        errors.push(`${providerName} omitted ${missingCount} of ${batch.length} candidate score(s)`);
      }
    }
  });
  await Promise.all(workers);

  if (failed > 0) {
    return {
      failure: {
        pass: budgetHit ? 'budget' : 'evidence',
        total: batches.length,
        failed,
        errors: [...new Set(errors)].slice(0, 3),
      },
      calls,
      cost: totalCost,
    };
  }

  const scoredDocs = docs.slice(0, topN);
  scoredDocs.sort((a, b) => (scores.get(b.name) ?? 0) - (scores.get(a.name) ?? 0));
  const ids = [...scoredDocs, ...docs.slice(scoredDocs.length)].map((d) => d.name);

  const evidence = new Map();
  for (const d of scoredDocs) evidence.set(d.name, scores.get(d.name) ?? 0);

  const heldIds = heldDocs
    .filter((d) => scores.has(d.name) && scores.get(d.name) >= heldThreshold)
    .sort((a, b) => (scores.get(b.name) ?? 0) - (scores.get(a.name) ?? 0))
    .map((d) => d.name);

  return { ids, evidence, relevance: evidence, heldIds, calls, cost: totalCost };
}

export async function rankAnthropicHybrid(idx, query, docs, ledgerPath, { heldDocs = [], topN, model } = {}) {
  return rankWithJsonJudge({
    providerName: 'anthropic',
    callFn: (prompt) => anthropicCall(prompt, { system: EVIDENCE_SYSTEM, model, maxTokens: 2048, ledgerPath }),
    query,
    docs,
    heldDocs,
    ledgerPath,
    topN,
  });
}

export async function rankOpenAiHybrid(idx, query, docs, ledgerPath, { heldDocs = [], topN, model } = {}) {
  return rankWithJsonJudge({
    providerName: 'openai',
    callFn: (prompt) => openaiCall(prompt, { system: EVIDENCE_SYSTEM, model, maxTokens: 2048, ledgerPath }),
    query,
    docs,
    heldDocs,
    ledgerPath,
    topN,
  });
}
