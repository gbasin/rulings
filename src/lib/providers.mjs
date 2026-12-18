// Direct HTTPS JSON callers for Anthropic Messages and OpenAI Chat Completions,
// sharing spend ledger tracking and atomic daily budget reservations with retrieve.mjs.
import { reserveBudget, resolveLedgerPath, settleBudget } from './retrieve.mjs';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-4-5';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

const ANTHROPIC_RATES = {
  haiku: { input: 1e-6, output: 5e-6 },
  sonnet: { input: 3e-6, output: 15e-6 },
  opus: { input: 15e-6, output: 75e-6 },
};
const OPENAI_RATES = {
  'gpt-4o-mini': { input: 0.15e-6, output: 0.6e-6 },
  'gpt-4o': { input: 2.5e-6, output: 10e-6 },
  'gpt-4.1-mini': { input: 0.4e-6, output: 1.6e-6 },
  'gpt-4.1-nano': { input: 0.1e-6, output: 0.4e-6 },
};

function estimateUsd(model, inTokens, outTokens, ratesMap, fallback) {
  const lower = String(model || '').toLowerCase();
  const matched = Object.entries(ratesMap).find(([k]) => lower.includes(k))?.[1] || fallback;
  return inTokens * matched.input + outTokens * matched.output;
}

export function parseJsonObject(text) {
  if (text && typeof text === 'object') return Array.isArray(text) ? null : text;
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (p && typeof p === 'object' && !Array.isArray(p)) return p;
  } catch {}
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const p = JSON.parse(match[0]);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
  } catch {
    return null;
  }
}

async function runBudgetedJsonCall({
  providerName,
  model,
  estUsd,
  ledgerPath,
  callInjected,
  doFetch,
  extract,
  ratesMap,
  fallbackRates,
}) {
  const resolvedLedger = ledgerPath === null ? null : resolveLedgerPath(ledgerPath);
  const reservation = reserveBudget(estUsd, resolvedLedger);
  let settled = false;
  const t0 = Date.now();
  try {
    if (callInjected) {
      const injectedRes = await callInjected();
      const inTok = Number(injectedRes?.usage?.input_tokens ?? injectedRes?.usage?.prompt_tokens ?? injectedRes?.input_tokens ?? 0);
      const outTok = Number(injectedRes?.usage?.output_tokens ?? injectedRes?.usage?.completion_tokens ?? injectedRes?.output_tokens ?? 0);
      const parsed = injectedRes?.parsed !== undefined ? injectedRes.parsed : parseJsonObject(injectedRes?.text ?? injectedRes);
      const cost = Number.isFinite(injectedRes?.cost)
        ? injectedRes.cost
        : estimateUsd(model, inTok, outTok, ratesMap, fallbackRates);
      const ms = Date.now() - t0;
      settleBudget(reservation, {
        at: new Date().toISOString(),
        model,
        provider: providerName,
        status: 200,
        input_tokens: inTok,
        output_tokens: outTok,
        cost,
        ms,
      }, resolvedLedger);
      settled = true;
      return { parsed, input_tokens: inTok, output_tokens: outTok, cost, ms };
    }

    const retries = Number(process.env.RULINGS_SEARCH_RETRIES ?? 2);
    const backoff = Number(process.env.RULINGS_SEARCH_BACKOFF_MS ?? 1000);
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await doFetch();
      } catch (err) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, backoff * 2 ** attempt));
          continue;
        }
        throw new Error(`${providerName}: ${err.message}`);
      }
      const j = await res.json().catch(() => null);
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, Math.max(500, backoff) * (attempt + 1)));
        continue;
      }
      const { inTok, outTok, text } = extract(j);
      const cost = estimateUsd(model, inTok, outTok, ratesMap, fallbackRates);
      const ms = Date.now() - t0;
      if (!res.ok) {
        const msg = j?.error?.message || `HTTP ${res.status}`;
        settleBudget(reservation, {
          at: new Date().toISOString(),
          model,
          provider: providerName,
          status: res.status,
          input_tokens: inTok,
          output_tokens: outTok,
          cost,
          ms,
        }, resolvedLedger);
        settled = true;
        throw new Error(`${providerName}: ${msg}`);
      }
      const parsed = parseJsonObject(text);
      settleBudget(reservation, {
        at: new Date().toISOString(),
        model,
        provider: providerName,
        status: res.status,
        input_tokens: inTok,
        output_tokens: outTok,
        cost,
        ms,
      }, resolvedLedger);
      settled = true;
      if (!parsed) throw new Error(`${providerName}: unparseable JSON reply`);
      return { parsed, input_tokens: inTok, output_tokens: outTok, cost, ms };
    }
  } finally {
    if (reservation && !settled) settleBudget(reservation, null, resolvedLedger);
  }
}

export async function anthropicCall(prompt, {
  system = '',
  model = process.env.RULINGS_ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL,
  maxTokens = 1024,
  timeoutMs = 60_000,
  ledgerPath,
} = {}) {
  const callPath = process.env.RULINGS_ANTHROPIC_CALL;
  let injectedFn = null;
  if (callPath) {
    const mod = await import(callPath);
    injectedFn = mod?.default;
    if (typeof injectedFn !== 'function') {
      throw new Error(`RULINGS_ANTHROPIC_CALL module ${callPath} does not export a default function`);
    }
  }
  if (!injectedFn && !process.env.ANTHROPIC_API_KEY) {
    const err = new Error('Anthropic API key missing (set ANTHROPIC_API_KEY)');
    err.code = 'ERR_NO_API_KEY';
    throw err;
  }
  const estUsd = Math.max(0.001, (Math.ceil(String(prompt || '').length / 4) * 1.5e-6) + (maxTokens * 5e-6));
  return runBudgetedJsonCall({
    providerName: 'anthropic',
    model,
    estUsd,
    ledgerPath,
    callInjected: injectedFn ? () => injectedFn(prompt, { system, model, maxTokens }) : null,
    doFetch: () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        temperature: 0,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
    }),
    extract: (j) => ({
      inTok: Number(j?.usage?.input_tokens || 0),
      outTok: Number(j?.usage?.output_tokens || 0),
      text: Array.isArray(j?.content) ? j.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : '',
    }),
    ratesMap: ANTHROPIC_RATES,
    fallbackRates: ANTHROPIC_RATES.haiku,
  });
}

export async function openaiCall(prompt, {
  system = '',
  model = process.env.RULINGS_OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
  baseUrl = process.env.RULINGS_OPENAI_BASE_URL || 'https://api.openai.com/v1',
  maxTokens = 1024,
  timeoutMs = 60_000,
  ledgerPath,
} = {}) {
  const callPath = process.env.RULINGS_OPENAI_CALL;
  let injectedFn = null;
  if (callPath) {
    const mod = await import(callPath);
    injectedFn = mod?.default;
    if (typeof injectedFn !== 'function') {
      throw new Error(`RULINGS_OPENAI_CALL module ${callPath} does not export a default function`);
    }
  }
  if (!injectedFn && !process.env.OPENAI_API_KEY) {
    const err = new Error('OpenAI API key missing (set OPENAI_API_KEY)');
    err.code = 'ERR_NO_API_KEY';
    throw err;
  }
  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const estUsd = Math.max(0.0005, (Math.ceil(String(prompt || '').length / 4) * 0.3e-6) + (maxTokens * 0.6e-6));
  return runBudgetedJsonCall({
    providerName: 'openai',
    model,
    estUsd,
    ledgerPath,
    callInjected: injectedFn ? () => injectedFn(prompt, { system, model, maxTokens, baseUrl }) : null,
    doFetch: () => fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: prompt },
        ],
      }),
    }),
    extract: (j) => ({
      inTok: Number(j?.usage?.prompt_tokens || j?.usage?.input_tokens || 0),
      outTok: Number(j?.usage?.completion_tokens || j?.usage?.output_tokens || 0),
      text: j?.choices?.[0]?.message?.content || '',
    }),
    ratesMap: OPENAI_RATES,
    fallbackRates: OPENAI_RATES['gpt-4o-mini'],
  });
}
