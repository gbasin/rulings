// One-call semantic write gate catching one-time operational approvals and tactical
// current-task go-aheads before they pollute permanent standing rulings.
import { join } from 'node:path';
import { loadConfig } from './config.mjs';
import { anthropicCall, openaiCall } from './providers.mjs';
import { hasJevKey, jevRequest, resolveLedgerPath } from './retrieve.mjs';

export const DEFAULT_JEV_GATE_THRESHOLD = 0.65;
export const DEFAULT_JEV_GATE_MARGIN = 0.15;

function jevGateState(rec) {
  const opts = Array.isArray(rec.options) && rec.options.length
    ? `\nOptions: ${rec.options.map((o) => `${o.label}${o.picked ? ' [picked]' : ''}`).join(' | ')}`
    : '';
  return `Question: ${rec.question}\nAnswer: ${rec.words}${opts}`;
}

const JEV_OPS_INSTRUCTIONS = 'This exchange is ONLY a transient operational permission or housekeeping sign-off (such as merging/closing/rebasing a specific PR or issue, deleting/cleaning up specific files/branches/worktrees/environments, running a specific migration or deployment right now, or giving a go-ahead to proceed with current-session workflow steps) that will be irrelevant once those immediate actions finish.';

const JEV_DURABLE_INSTRUCTIONS = 'This exchange decides product behavior, UI/copy, architecture, engineering workflow policy, naming, infrastructure design, or a standing preference that future engineers or sessions should still know and follow.';

const LLM_SYSTEM = [
  'Classify whether a proposed record is a ONE-TIME tactical approval (oneTime: true) or a STANDING durable rule (oneTime: false).',
  'Return JSON only: {"oneTime": boolean, "reason": "short 5-15 word reason"}.',
  'oneTime=true: approving landing/merging specific PR(s), deleting/cleaning up specific worktrees/branches/files/logs/environments/issues, running one DB migration/transition or deployment right now, closing/dropping specific items, or saying "approve and proceed to record/open PR/stage issues".',
  'oneTime=false: durable rules about product behavior, architecture, engineering workflow, security, or policies (even if the policy mentions PRs, CI, deletions, or deployments in general).',
].join(' ');

function llmPrompt(rec) {
  const opts = Array.isArray(rec.options) && rec.options.length
    ? `\nOptions: ${rec.options.map((o) => `${o.label}${o.picked ? ' [picked]' : ''}`).join(' | ')}`
    : '';
  return `Question: ${rec.question}\nAnswer: ${rec.words}${opts}`;
}

function parseFinite(val, fallback) {
  if (val === undefined || val === null || val === false || val === true) return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeGateSetting(val) {
  if (val === false || val === 0) return 'off';
  if (val === undefined || val === null || val === true) return '';
  const s = String(val).trim();
  if (!s) return '';
  if (s === '0' || s === 'off' || s === 'false') return 'off';
  return s;
}

function resolveGateProvider(config, explicitProvider) {
  const raw = normalizeGateSetting(explicitProvider)
    || normalizeGateSetting(process.env.RULINGS_ONE_TIME_GATE)
    || normalizeGateSetting(config?.oneTimeGate)
    || 'auto';
  if (raw === 'off') return 'off';
  if (raw !== 'auto') return raw;
  if (hasJevKey()) return 'jev';
  if (process.env.RULINGS_ANTHROPIC_CALL || process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.RULINGS_OPENAI_CALL || process.env.OPENAI_API_KEY) return 'openai';
  return 'none';
}

/**
 * Evaluate whether `rec` is a one-time approval using a single cheap semantic call.
 * Degrades gracefully (`skipped: true, oneTime: false`) when offline or unconfigured.
 */
export async function checkOneTimeGate(rec, {
  repo = null,
  ledgerPath = null,
  provider = null,
  threshold: rawThreshold = undefined,
  margin: rawMargin = undefined,
} = {}) {
  const threshold = parseFinite(rawThreshold, parseFinite(process.env.RULINGS_GATE_THRESHOLD, DEFAULT_JEV_GATE_THRESHOLD));
  const margin = parseFinite(rawMargin, parseFinite(process.env.RULINGS_GATE_MARGIN, DEFAULT_JEV_GATE_MARGIN));
  const config = repo?.root ? loadConfig(repo.root) : {};
  const chosen = resolveGateProvider(config, provider);
  if (chosen === 'off') {
    return {
      oneTime: false,
      skipped: true,
      provider: 'off',
      reason: 'semantic gate disabled',
    };
  }

  const resolvedLedger = ledgerPath
    ? resolveLedgerPath(ledgerPath)
    : resolveLedgerPath(repo?.cache ? join(repo.cache, 'spend.jsonl') : null);

  if (process.env.RULINGS_GATE_CALL) {
    const mod = await import(process.env.RULINGS_GATE_CALL);
    const res = await (mod.default || mod)(rec, { threshold, margin, config });
    return {
      oneTime: Boolean(res?.oneTime),
      score: res?.score ?? null,
      provider: 'mock',
      skipped: Boolean(res?.skipped),
      reason: res?.reason || (res?.oneTime ? 'classified as one-time approval by semantic write gate' : ''),
    };
  }

  if (chosen === 'none') {
    return {
      oneTime: false,
      skipped: true,
      provider: 'none',
      reason: 'no semantic gate provider configured',
    };
  }

  try {
    if (chosen === 'jev') {
      const res = await jevRequest(jevGateState(rec), {
        ops: { type: 'noul', instructions: JEV_OPS_INSTRUCTIONS },
        durable: { type: 'noul', instructions: JEV_DURABLE_INSTRUCTIONS },
      }, { timeoutMs: 15_000, ledgerPath: resolvedLedger });
      const ops = Number(res?.answers?.ops?.noul);
      const durable = Number(res?.answers?.durable?.noul);
      if (!Number.isFinite(ops) || !Number.isFinite(durable)) {
        return { oneTime: false, skipped: true, provider: 'jev', reason: 'missing semantic score' };
      }
      const diff = ops - durable;
      const blocked = ops >= threshold && diff >= margin;
      return {
        oneTime: blocked,
        score: ops,
        durableScore: durable,
        margin: diff,
        provider: 'jev',
        skipped: false,
        reason: blocked
          ? `semantic gate scored transient ops=${ops.toFixed(2)} vs durable=${durable.toFixed(2)} (margin ${diff.toFixed(2)} >= ${margin.toFixed(2)})`
          : '',
      };
    }

    if (chosen === 'anthropic') {
      const res = await anthropicCall(llmPrompt(rec), {
        system: LLM_SYSTEM,
        model: process.env.RULINGS_ANTHROPIC_MODEL || config.anthropicModel,
        maxTokens: 120,
        timeoutMs: 15_000,
        ledgerPath: resolvedLedger,
      });
      if (typeof res.parsed?.oneTime !== 'boolean') {
        return { oneTime: false, skipped: true, provider: 'anthropic', reason: 'missing semantic classification' };
      }
      return {
        oneTime: res.parsed.oneTime,
        score: null,
        provider: 'anthropic',
        skipped: false,
        reason: res.parsed.oneTime ? String(res.parsed.reason || 'classified as one-time approval by Anthropic semantic gate') : '',
      };
    }

    if (chosen === 'openai') {
      const res = await openaiCall(llmPrompt(rec), {
        system: LLM_SYSTEM,
        model: process.env.RULINGS_OPENAI_MODEL || config.openaiModel,
        maxTokens: 120,
        timeoutMs: 15_000,
        ledgerPath: resolvedLedger,
      });
      if (typeof res.parsed?.oneTime !== 'boolean') {
        return { oneTime: false, skipped: true, provider: 'openai', reason: 'missing semantic classification' };
      }
      return {
        oneTime: res.parsed.oneTime,
        score: null,
        provider: 'openai',
        skipped: false,
        reason: res.parsed.oneTime ? String(res.parsed.reason || 'classified as one-time approval by OpenAI semantic gate') : '',
      };
    }

    return { oneTime: false, skipped: true, provider: chosen, reason: `unknown gate provider ${chosen}` };
  } catch (err) {
    return {
      oneTime: false,
      skipped: true,
      provider: chosen,
      reason: `semantic gate skipped (${String(err?.message || err).slice(0, 120)})`,
    };
  }
}
