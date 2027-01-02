/** Quota parsing, multi-bucket (5h / 7d) merge, team-tier detection, and settled-read sampling. */
import crypto from 'node:crypto';

export const normalizeModelId = (model) => String(model ?? '').trim();
export function accountHashOf({ email = null, userId = null, name = null } = {}) {
  const seed = String(email ?? '').trim().toLowerCase() || String(userId ?? '').trim() || String(name ?? '').trim();
  return seed ? crypto.createHash('sha256').update(`agy-ember:${seed}`).digest('hex').slice(0, 12) : null;
}

const isWeekly = (b) => b.window === 'weekly' || /weekly|week|7d/i.test(b.bucketId);
const toNumber = (v) => { if (v === undefined || v === null || v === '') return null; const n = typeof v === 'number' ? v : Number.parseFloat(v); return Number.isFinite(n) ? n : null; };
export const percentOf = (avail, total) => (avail === null || total === null || total <= 0 ? null : (avail / total) * 100);

function quotaWindows(raw, short = null, weekly = null) {
  const fiveHourFraction = short?.remainingFraction ?? null;
  const sevenDayFraction = weekly?.remainingFraction ?? null;
  const fractions = [raw, fiveHourFraction, sevenDayFraction].filter(Number.isFinite);
  return {
    remainingFraction: fractions.length ? Math.min(...fractions) : null,
    fiveHourFraction, sevenDayFraction,
    fiveHourResetTime: short?.resetTimeMs ?? null, sevenDayResetTime: weekly?.resetTimeMs ?? null,
    fiveHourPercent: fiveHourFraction === null ? null : fiveHourFraction * 100,
    sevenDayPercent: sevenDayFraction === null ? null : sevenDayFraction * 100,
    limitingWindow: weekly && (!short || sevenDayFraction < fiveHourFraction) ? '7d' : (short ? '5h' : null),
  };
}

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
  const userTierName = typeof tierObj?.name === 'string' ? tierObj.name.trim() : (typeof status.userTier === 'string' ? status.userTier.trim() : '');
  const isTeamTier = /^ws-|workspace|enterprise/i.test(`${userTierId} ${userTierName}`)
    || Boolean(tierObj && /teams/i.test(`${userTierId} ${userTierName}`))
    || info.isTeams === true || info.isEnterprise === true;

  const rawConfigs = status.cascadeModelConfigData?.clientModelConfigs ?? [];
  const hasQuotaSchema = rawConfigs.some((e) => e && typeof e.quotaInfo === 'object' && e.quotaInfo !== null);
  const isLegacyCodeiumStub = availablePromptCredits === 500 && monthlyPromptCredits === 50000;
  const models = rawConfigs.map((e) => {
    const rawFraction = toNumber(e.quotaInfo?.remainingFraction);
    return {
      label: e.label ?? '', model: normalizeModelId(e.modelOrAlias?.model ?? e.model), modelId: e.modelId ?? '',
      rawFraction, resetTime: e.quotaInfo?.resetTime ?? null, ...quotaWindows(rawFraction),
    };
  });

  const quotaMode = models.some((e) => Number.isFinite(e.remainingFraction))
    ? 'per_model'
    : (isTeamTier ? 'admin_managed' : (hasQuotaSchema || isLegacyCodeiumStub ? 'unavailable' : 'legacy'));

  return {
    planName: info.planName ?? '', userTier: status.userTier ?? '', userTierId, userTierName, isTeamTier, quotaMode,
    accountHash: accountHashOf({ email: status.email, userId: status.userId ?? status.user_id, name: status.name }),
    monthlyPromptCredits, availablePromptCredits, monthlyFlowCredits, availableFlowCredits,
    promptPercent: percentOf(availablePromptCredits, monthlyPromptCredits),
    flowPercent: percentOf(availableFlowCredits, monthlyFlowCredits),
    models,
  };
}

export function modelQuota(parsed, model) {
  const wanted = normalizeModelId(model);
  if (!wanted || !parsed?.models?.length) return null;
  return parsed.models.find((e) => e.model === wanted)
    ?? parsed.models.find((e) => e.modelId && wanted.toLowerCase().includes(e.modelId)) ?? null;
}

const THIRD_PARTY_RE = /claude|gpt|openai|third[-_\s]?party|\b3p\b|opus|sonnet|haiku/i;
function poolOfText(identity, { allowDefaultGemini = false } = {}) {
  const t = String(identity ?? '');
  if (/argon/i.test(t)) return 'argon';
  if (THIRD_PARTY_RE.test(t)) return '3p';
  return (allowDefaultGemini || /gemini/i.test(t)) ? 'gemini' : null;
}

export function sanitizeQuotaGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, 16).flatMap((group) => {
    if (!Array.isArray(group?.buckets)) return [];
    const pool = poolOfText(`${group.displayName ?? ''} ${group.buckets.map((b) => b?.bucketId ?? '').join(' ')}`);
    if (!pool) return [];
    const gText = `${group?.displayName ?? ''} ${group?.description ?? ''}`;
    const buckets = group.buckets.slice(0, 16).flatMap((b) => {
      if (!b || b.disabled) return [];
      const resetTimeMs = toNumber(b.resetTimeMs) ?? (Number.isFinite(Date.parse(b.resetTime)) ? Date.parse(b.resetTime) : null);
      const raw = toNumber(b?.remainingFraction);
      const bText = `${b?.bucketId ?? ''} ${b?.window ?? ''} ${b?.displayName ?? ''} ${b?.description ?? ''}`;
      const zeroExhausted = raw === null && resetTimeMs !== null
        && (b?.window === '5h' || b?.window === 'weekly' || /5h|weekly|week|7d/i.test(bText))
        && !/admin|pay-as-you-go|managed|unlimited/i.test(`${gText} ${bText}`);
      const remainingFraction = raw !== null ? raw : (zeroExhausted ? 0 : null);
      if (remainingFraction === null || remainingFraction < 0 || remainingFraction > 1) return [];
      return [{ bucketId: `${pool}-${isWeekly(b) ? 'weekly' : '5h'}`, remainingFraction, resetTimeMs }];
    });
    return buckets.length ? [{ displayName: pool, buckets }] : [];
  });
}

export function mergeQuotaGroups(parsed, groups) {
  if (!parsed) return parsed;
  const pools = new Map();
  for (const { displayName, buckets } of sanitizeQuotaGroups(groups)) {
    const win = pools.get(displayName) ?? {};
    for (const b of buckets) {
      const k = isWeekly(b) ? 'weekly' : 'short';
      if (!win[k] || b.remainingFraction < win[k].remainingFraction) win[k] = b;
    }
    pools.set(displayName, win);
  }
  const adminPools = new Set();
  if (Array.isArray(groups)) {
    for (const g of groups.slice(0, 16)) {
      const pool = poolOfText(`${g?.displayName ?? ''} ${(g?.buckets ?? []).map((b) => b?.bucketId ?? '').join(' ')}`);
      if (!pool || pools.has(pool)) continue;
      if (!g?.buckets?.length || /admin|pay-as-you-go|managed/i.test(`${g?.displayName ?? ''} ${g?.description ?? ''}`)) adminPools.add(pool);
    }
  }
  if (!pools.size) {
    if (!Array.isArray(groups) || !groups.length) return parsed;
    const adminText = groups.some((g) => /admin|pay-as-you-go|managed/i.test(`${g?.displayName ?? ''} ${g?.description ?? ''}`));
    const quotaMode = parsed.quotaMode === 'per_model' ? 'per_model' : (parsed.isTeamTier || adminText ? 'admin_managed' : 'unavailable');
    return { ...parsed, quotaMode, adminPools: [...adminPools], hasQuotaGroupsSummary: true };
  }
  const models = (parsed.models ?? []).map((e) => {
    const detected = poolOfText(`${e.label} ${e.model} ${e.modelId}`, { allowDefaultGemini: true });
    const pool = detected === 'argon' && !pools.has('argon') && !adminPools.has('argon') ? 'gemini' : detected;
    const { short, weekly } = pools.get(pool) ?? {};
    const merged = quotaWindows(e.rawFraction ?? e.remainingFraction, short, weekly);
    const adminManaged = merged.remainingFraction === null && !pools.has(pool) && (adminPools.has(pool) || (parsed.isTeamTier === true && pool === '3p'));
    return { ...e, ...merged, adminManaged };
  });
  const groupFallback = [...pools.values()].map(({ short, weekly }) => quotaWindows(null, short, weekly));
  return { ...parsed, models, groupFallback, adminPools: [...adminPools], quotaMode: 'buckets', hasQuotaGroupsSummary: true };
}

export function budgetPercent(parsed, model = null) {
  if (!parsed) return null;
  const own = model ? modelQuota(parsed, model) : null;
  if (Number.isFinite(own?.remainingFraction)) return own.remainingFraction * 100;
  if (own?.adminManaged) return null;
  if (model && Array.isArray(parsed.adminPools)) {
    const p = poolOfText(model, { allowDefaultGemini: true });
    if (p && parsed.adminPools.includes(p)) return null;
  }
  const fracs = [...(parsed.models ?? []), ...(parsed.groupFallback ?? [])].map((e) => e.remainingFraction).filter(Number.isFinite);
  if (fracs.length) return Math.min(...fracs) * 100;
  return (parsed.quotaMode === 'legacy' || parsed.quotaMode === undefined) ? (parsed.promptPercent ?? parsed.flowPercent ?? null) : null;
}

export const marginalRatio = (before, after) => (before == null || after == null || before <= 0 ? null : (before - after) / before);
export const isSettled = (prev, next, tol = 1e-9) => (prev != null && next != null && Math.abs(prev - next) <= tol);

export async function sampleSettled(read, { settleMs = 25000, confirmations = 2, tolerance = 1e-9, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 6 } = {}) {
  let prev = null; let agreed = 0; let last = null;
  for (let i = 0; i < attempts; i += 1) {
    last = await read();
    if (prev !== null && isSettled(prev, last, tolerance)) {
      if ((agreed += 1) >= Math.max(1, confirmations - 1)) return { value: last, settled: true, reads: i + 1 };
    } else agreed = 0;
    prev = last;
    if (i + 1 < attempts) await sleep(settleMs);
  }
  return { value: last, settled: false, reads: attempts };
}

export const worstModelQuota = (parsed) => (parsed?.models ?? []).reduce((w, e) => (Number.isFinite(e.remainingFraction) && (!w || e.remainingFraction < w.remainingFraction) ? e : w), null);
export function formatQuota(parsed, model = null) {
  if (!parsed) return 'quota: unavailable';
  const entry = model ? modelQuota(parsed, model) : worstModelQuota(parsed);
  const pct = budgetPercent(parsed, model);
  if (!Number.isFinite(pct)) return (entry?.adminManaged || parsed.quotaMode === 'admin_managed') ? 'quota: team-managed' : 'quota: unknown';
  return `quota: ${pct.toFixed(1)}%${entry?.label ? ` (${entry.label})` : ''}`;
}
