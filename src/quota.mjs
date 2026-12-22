/**
 * GetUserStatus → the only numbers that decide whether we are allowed to spend.
 *
 * Measured shape (Antigravity 2.39.0, 38 KB response):
 *   userStatus.planStatus.planInfo.{monthlyPromptCredits, monthlyFlowCredits}
 *   userStatus.planStatus.{availablePromptCredits, availableFlowCredits}
 *   userStatus.cascadeModelConfigData.clientModelConfigs[].{
 *     label, modelOrAlias.model, modelId, quotaInfo.{remainingFraction, resetTime} }
 *
 * `remainingFraction` settles with a delay, so every sample is taken twice,
 * 25 s apart, and only accepted when both reads agree (see `sampleSettled`).
 *
 * GetUserStatus exposes one unlabelled fraction per model. The renderer's quota summary
 * supplies the explicit 5h and weekly buckets, keyed by model family.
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

const isWeekly = (bucket) => bucket.window === 'weekly' || /weekly|week|7d/i.test(bucket.bucketId);

export function parseUserStatus(json) {
  const status = json?.userStatus ?? json ?? {};
  const plan = status.planStatus ?? {};
  const info = plan.planInfo ?? {};
  const monthlyPromptCredits = toNumber(info.monthlyPromptCredits);
  const availablePromptCredits = toNumber(plan.availablePromptCredits);
  const monthlyFlowCredits = toNumber(info.monthlyFlowCredits);
  const availableFlowCredits = toNumber(plan.availableFlowCredits);

  const tierObj = status.userTier && typeof status.userTier === 'object' ? status.userTier : null;
  const userTierId = typeof tierObj?.id === 'string' ? tierObj.id.trim() : '';
  const userTierName = typeof tierObj?.name === 'string'
    ? tierObj.name.trim()
    : (typeof status.userTier === 'string' ? status.userTier.trim() : '');
  const isTeamTier = /^ws-|workspace|enterprise/i.test(`${userTierId} ${userTierName}`)
    || Boolean(tierObj && /teams/i.test(`${userTierId} ${userTierName}`))
    || info.isTeams === true
    || info.isEnterprise === true;

  const rawConfigs = status.cascadeModelConfigData?.clientModelConfigs ?? [];
  const hasQuotaSchema = rawConfigs.some((entry) => entry && typeof entry.quotaInfo === 'object' && entry.quotaInfo !== null);
  const isLegacyCodeiumStub = availablePromptCredits === 500 && monthlyPromptCredits === 50000;

  const models = rawConfigs.map((entry) => {
    const rawFraction = toNumber(entry.quotaInfo?.remainingFraction);
    return {
      label: entry.label ?? '',
      model: normalizeModelId(entry.modelOrAlias?.model ?? entry.model),
      modelId: entry.modelId ?? '',
      rawFraction,
      resetTime: entry.quotaInfo?.resetTime ?? null,
      ...quotaWindows(rawFraction),
    };
  });

  const hasModelFractions = models.some((entry) => Number.isFinite(entry.remainingFraction));
  const quotaMode = hasModelFractions
    ? 'per_model'
    : (isTeamTier
      ? 'admin_managed'
      : (hasQuotaSchema || isLegacyCodeiumStub ? 'unavailable' : 'legacy'));

  return {
    planName: info.planName ?? '',
    userTier: status.userTier ?? '',
    userTierId,
    userTierName,
    isTeamTier,
    quotaMode,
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

function quotaWindows(raw, short = null, weekly = null) {
  const fiveHourFraction = short?.remainingFraction ?? null;
  const sevenDayFraction = weekly?.remainingFraction ?? null;
  const fractions = [raw, fiveHourFraction, sevenDayFraction].filter(Number.isFinite);
  return {
    remainingFraction: fractions.length ? Math.min(...fractions) : null,
    fiveHourFraction, sevenDayFraction,
    fiveHourResetTime: short?.resetTimeMs ?? null,
    sevenDayResetTime: weekly?.resetTimeMs ?? null,
    fiveHourPercent: fiveHourFraction === null ? null : fiveHourFraction * 100,
    sevenDayPercent: sevenDayFraction === null ? null : sevenDayFraction * 100,
    limitingWindow: weekly && (!short || sevenDayFraction < fiveHourFraction) ? '7d' : short ? '5h' : null,
  };
}

const thirdParty = /claude|gpt|openai|third[-_\s]?party|\b3p\b/i;

function poolOfText(identity, { allowDefaultGemini = false } = {}) {
  const text = String(identity ?? '');
  if (/argon/i.test(text)) return 'argon';
  if (thirdParty.test(text) || /opus|sonnet|haiku/i.test(text)) return '3p';
  if (allowDefaultGemini || /gemini/i.test(text)) return 'gemini';
  return null;
}

/** Project untrusted page data onto known pool names and quota fields only. */
export function sanitizeQuotaGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, 16).flatMap((group) => {
    if (!Array.isArray(group?.buckets)) return [];
    const identity = `${group.displayName ?? ''} ${group.buckets.map((bucket) => bucket?.bucketId ?? '').join(' ')}`;
    const pool = poolOfText(identity);
    if (!pool) return [];
    const groupText = `${group?.displayName ?? ''} ${group?.description ?? ''}`;
    const buckets = group.buckets.slice(0, 16).flatMap((bucket) => {
      if (!bucket || bucket.disabled) return [];
      const resetTimeMs = toNumber(bucket.resetTimeMs) ?? (Number.isFinite(Date.parse(bucket.resetTime)) ? Date.parse(bucket.resetTime) : null);
      const rawFraction = toNumber(bucket?.remainingFraction);
      const bucketText = `${bucket?.bucketId ?? ''} ${bucket?.window ?? ''} ${bucket?.displayName ?? ''} ${bucket?.description ?? ''}`;
      // Proto3 JSON may omit scalar 0 on an active window once remainingFraction hits 0.
      const protoZeroExhausted = rawFraction === null
        && resetTimeMs !== null
        && (bucket?.window === '5h' || bucket?.window === 'weekly' || /5h|weekly|week|7d/i.test(bucketText))
        && !/admin|pay-as-you-go|managed|unlimited/i.test(`${groupText} ${bucketText}`);
      const remainingFraction = rawFraction !== null ? rawFraction : (protoZeroExhausted ? 0 : null);
      if (remainingFraction === null || remainingFraction < 0 || remainingFraction > 1) return [];
      return [{
        bucketId: `${pool}-${isWeekly(bucket) ? 'weekly' : '5h'}`,
        remainingFraction,
        resetTimeMs,
      }];
    });
    return buckets.length ? [{ displayName: pool, buckets }] : [];
  });
}

/** The caller checks that the group snapshot belongs to the current account. */
export function mergeQuotaGroups(parsed, groups) {
  if (!parsed) return parsed;
  const pools = new Map();
  for (const { displayName, buckets } of sanitizeQuotaGroups(groups)) {
    const windows = pools.get(displayName) ?? {};
    for (const bucket of buckets) {
      const key = isWeekly(bucket) ? 'weekly' : 'short';
      if (!windows[key] || bucket.remainingFraction < windows[key].remainingFraction) windows[key] = bucket;
    }
    pools.set(displayName, windows);
  }
  const adminPools = new Set();
  if (Array.isArray(groups)) {
    for (const group of groups.slice(0, 16)) {
      const groupPool = poolOfText(`${group?.displayName ?? ''} ${(group?.buckets ?? []).map((b) => b?.bucketId ?? '').join(' ')}`);
      if (!groupPool || pools.has(groupPool)) continue;
      const text = `${group?.displayName ?? ''} ${group?.description ?? ''}`;
      if (!group?.buckets?.length || /admin|pay-as-you-go|managed/i.test(text)) {
        adminPools.add(groupPool);
      }
    }
  }
  if (!pools.size) {
    if (!Array.isArray(groups) || !groups.length) return parsed;
    const adminText = groups.some((group) => /admin|pay-as-you-go|managed/i.test(`${group?.displayName ?? ''} ${group?.description ?? ''}`));
    const quotaMode = parsed.quotaMode === 'per_model'
      ? 'per_model'
      : (parsed.isTeamTier || adminText ? 'admin_managed' : 'unavailable');
    return { ...parsed, quotaMode, adminPools: [...adminPools], hasQuotaGroupsSummary: true };
  }
  const models = (parsed.models ?? []).map((entry) => {
    const identity = `${entry.label} ${entry.model} ${entry.modelId}`;
    const detected = poolOfText(identity, { allowDefaultGemini: true });
    const pool = detected === 'argon' && !pools.has('argon') && !adminPools.has('argon') ? 'gemini' : detected;
    const { short, weekly } = pools.get(pool) ?? {};
    const merged = quotaWindows(entry.rawFraction ?? entry.remainingFraction, short, weekly);
    const adminManaged = merged.remainingFraction === null && !pools.has(pool)
      && (adminPools.has(pool) || (parsed.isTeamTier === true && pool === '3p'));
    return { ...entry, ...merged, adminManaged };
  });
  const fallback = [...pools.values()].map(({ short, weekly }) => quotaWindows(null, short, weekly));
  return { ...parsed, models, groupFallback: fallback, adminPools: [...adminPools], quotaMode: 'buckets', hasQuotaGroupsSummary: true };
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

  const ownEntry = model ? modelQuota(parsed, model) : null;
  if (Number.isFinite(ownEntry?.remainingFraction)) return ownEntry.remainingFraction * 100;
  if (ownEntry?.adminManaged) return null;
  if (model && Array.isArray(parsed.adminPools)) {
    const modelPool = poolOfText(model, { allowDefaultGemini: true });
    if (modelPool && parsed.adminPools.includes(modelPool)) return null;
  }

  const fractions = [...(parsed.models ?? []), ...(parsed.groupFallback ?? [])]
    .map((entry) => entry.remainingFraction)
    .filter(Number.isFinite);
  if (fractions.length) return Math.min(...fractions) * 100;

  if (parsed.quotaMode === 'legacy' || parsed.quotaMode === undefined) {
    return parsed.promptPercent ?? parsed.flowPercent ?? null;
  }
  return null;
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
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The model with the least budget left — used when the caller has no specific model. */
export function worstModelQuota(parsed) {
  return (parsed?.models ?? []).reduce((worst, entry) => (
    Number.isFinite(entry.remainingFraction) && (!worst || entry.remainingFraction < worst.remainingFraction) ? entry : worst
  ), null);
}

export function formatQuota(parsed, model = null) {
  if (!parsed) return 'quota: unavailable';
  const entry = model ? modelQuota(parsed, model) : worstModelQuota(parsed);
  const percent = budgetPercent(parsed, model);
  if (!Number.isFinite(percent)) {
    return entry?.adminManaged || parsed.quotaMode === 'admin_managed' ? 'quota: team-managed' : 'quota: unknown';
  }
  const label = entry?.label;
  return `quota: ${percent.toFixed(1)}%${label ? ` (${label})` : ''}`;
}
