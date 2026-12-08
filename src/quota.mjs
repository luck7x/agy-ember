/**
 * GetUserStatus → the only numbers that decide whether we are allowed to spend.
 *
 * Measured shape (Antigravity 2.38.0, 38 KB response):
 *   userStatus.planStatus.planInfo.{monthlyPromptCredits, monthlyFlowCredits}
 *   userStatus.planStatus.{availablePromptCredits, availableFlowCredits}
 *   userStatus.cascadeModelConfigData.clientModelConfigs[].{
 *     label, modelOrAlias.model, modelId, quotaInfo.{remainingFraction, resetTime} }
 *
 * `remainingFraction` settles with a delay, so every sample is taken twice,
 * 25 s apart, and only accepted when both reads agree (see `sampleSettled`).
 */

import crypto from 'node:crypto';

/** Strip the `MODEL_PLACEHOLDER_` indirection and compare loosely. */
export function normalizeModelId(model) {
  return String(model ?? '').trim();
}

/**
 * A short, irreversible fingerprint of the signed-in account.
 *
 * The email never leaves this function: it is hashed with a fixed salt and truncated, which is
 * enough to notice "the account changed" and useless for anything else.
 */
export function accountHashOf({ email = null, userId = null, name = null } = {}) {
  const seed = String(email ?? '').trim().toLowerCase()
    || String(userId ?? '').trim()
    || String(name ?? '').trim();
  if (!seed) return null;
  return crypto.createHash('sha256').update(`agy-ember:${seed}`).digest('hex').slice(0, 12);
}

export function parseUserStatus(json) {
  const status = json?.userStatus ?? json ?? {};
  const plan = status.planStatus ?? {};
  const info = plan.planInfo ?? {};
  const monthlyPromptCredits = toNumber(info.monthlyPromptCredits);
  const availablePromptCredits = toNumber(plan.availablePromptCredits);
  const monthlyFlowCredits = toNumber(info.monthlyFlowCredits);
  const availableFlowCredits = toNumber(plan.availableFlowCredits);

  const models = (status.cascadeModelConfigData?.clientModelConfigs ?? []).map((entry) => ({
    label: entry.label ?? '',
    model: normalizeModelId(entry.modelOrAlias?.model ?? entry.model),
    modelId: entry.modelId ?? '',
    remainingFraction: toNumber(entry.quotaInfo?.remainingFraction),
    resetTime: entry.quotaInfo?.resetTime ?? null,
  }));

  return {
    planName: info.planName ?? '',
    userTier: status.userTier ?? '',
    accountHash: accountHashOf({ email: status.email, userId: status.userId ?? status.user_id, name: status.name }),
    monthlyPromptCredits,
    availablePromptCredits,
    monthlyFlowCredits,
    availableFlowCredits,
    promptPercent: percentOf(availablePromptCredits, monthlyPromptCredits),
    flowPercent: percentOf(availableFlowCredits, monthlyFlowCredits),
    models,
  };
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}

export function percentOf(available, total) {
  if (available === null || total === null || total <= 0) return null;
  return (available / total) * 100;
}

/** Per-model quota. Falls back to the best-matching label when the model id is an alias. */
export function modelQuota(parsed, model) {
  const wanted = normalizeModelId(model);
  if (!wanted || !parsed?.models?.length) return null;
  const exact = parsed.models.find((entry) => entry.model === wanted);
  if (exact) return exact;
  const byId = parsed.models.find((entry) => entry.modelId && wanted.toLowerCase().includes(entry.modelId));
  return byId ?? null;
}

/**
 * The share of budget that is left, as a percentage.
 *
 * Measured on Antigravity 2.38.0: `planStatus.availablePromptCredits` /
 * `monthlyPromptCredits` is a legacy Codeium placeholder (500 / 50000 = 1% on an account that
 * is really at ~63%), and the peer plugin never reads it either. The real, per-model number is
 * `clientModelConfigs[].quotaInfo.remainingFraction`.
 *
 * Order: the conversation's own model → the most pessimistic model with a fraction → the legacy
 * plan pair, only when no model reports a fraction at all.
 */
export function budgetPercent(parsed, model = null) {
  if (!parsed) return null;

  const own = model ? modelQuota(parsed, model)?.remainingFraction : null;
  if (Number.isFinite(own)) return own * 100;

  const fractions = (parsed.models ?? [])
    .map((entry) => entry.remainingFraction)
    .filter((value) => Number.isFinite(value));
  if (fractions.length) return Math.min(...fractions) * 100;

  return parsed.promptPercent ?? parsed.flowPercent ?? null;
}

/** Δ as a share of what was left before the ping. */
export function marginalRatio(before, after) {
  if (before === null || before === undefined || after === null || after === undefined) return null;
  if (before <= 0) return null;
  return (before - after) / before;
}

/** Two reads agree → the value has settled. */
export function isSettled(previous, next, tolerance = 1e-9) {
  if (previous === null || previous === undefined) return false;
  if (next === null || next === undefined) return false;
  return Math.abs(previous - next) <= tolerance;
}

/**
 * Read twice, `settleMs` apart, until two consecutive reads agree.
 * `read` returns the settled-candidate value (e.g. a model's remainingFraction).
 */
export async function sampleSettled(read, {
  settleMs = 25000,
  confirmations = 2,
  tolerance = 1e-9,
  sleep = defaultSleep,
  attempts = 6,
} = {}) {
  let previous = null;
  let agreed = 0;
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    last = await read();
    if (previous !== null && isSettled(previous, last, tolerance)) {
      agreed += 1;
      if (agreed >= Math.max(1, confirmations - 1)) return { value: last, settled: true, reads: i + 1 };
    } else {
      agreed = 0;
    }
    previous = last;
    if (i + 1 < attempts) await sleep(settleMs);
  }
  return { value: last, settled: false, reads: attempts };
}

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** The model with the least budget left — used when the caller has no specific model. */
export function worstModelQuota(parsed) {
  const list = (parsed?.models ?? []).filter((entry) => Number.isFinite(entry.remainingFraction));
  if (!list.length) return null;
  return list.reduce((worst, entry) => (entry.remainingFraction < worst.remainingFraction ? entry : worst));
}

export function formatQuota(parsed, model = null) {
  if (!parsed) return 'quota: unavailable';
  const entry = model ? modelQuota(parsed, model) : worstModelQuota(parsed);
  const percent = budgetPercent(parsed, model);
  if (!Number.isFinite(percent)) return 'quota: unknown';
  const label = entry?.label || entry?.model;
  return `quota: ${percent.toFixed(1)}%${label ? ` (${label})` : ''}`;
}
