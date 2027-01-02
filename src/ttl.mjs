/** Time-first warming math and adaptive per-model prompt-cache TTL learner. */
export const TTL_TIERS_MS = [60000, 90000, 120000, 150000, 180000, 240000, 255000, 300000, 360000, 420000, 480000, 600000, 900000, 1800000, 3600000];
export const MODEL_DEFAULT_TTL_MS = { carbon: 110000, neon: 165000, other: 240000 };
export const GEMINI_MAX_TTL_MS = 300000;
export const EXPLICIT_CACHE_MAX_TTL_MS = 3600000;

const GEMINI_FAMILY_MAX_MS = { carbon: 150000, neon: 190000, other: 300000 };
const GEMINI_FAMILY_MIN_MS = { carbon: 90000, neon: 120000, other: 120000 };
const EXPLICIT_CACHE_MIN_TTL_MS = 180000;
const EXPLICIT_RE = /(claude|opus|sonnet|haiku|anthropic)/;
const LEARNER_HISTORY_LIMIT = 12;

export const modelKey = (model) => String(model ?? '').trim() || 'unknown';
const familyOf = (h) => (h.includes('carbon') ? 'carbon' : (h.includes('neon') ? 'neon' : 'other'));
const haystackOf = (model, label = '') => `${modelKey(model)} ${String(label ?? '')}`.toLowerCase();

export const minTtlForModel = (model, modelLabel = '') => { const h = haystackOf(model, modelLabel); return EXPLICIT_RE.test(h) ? EXPLICIT_CACHE_MIN_TTL_MS : GEMINI_FAMILY_MIN_MS[familyOf(h)]; };
export const maxTtlForModel = (model, modelLabel = '') => { const h = haystackOf(model, modelLabel); return EXPLICIT_RE.test(h) ? EXPLICIT_CACHE_MAX_TTL_MS : GEMINI_FAMILY_MAX_MS[familyOf(h)]; };

export function clampTtlToModel(ttlMs, model, modelLabel = '', fallbackMs = GEMINI_MAX_TTL_MS) {
  const val = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : fallbackMs;
  return Math.min(Math.max(val, minTtlForModel(model, modelLabel)), maxTtlForModel(model, modelLabel));
}

export function defaultTtlForModel(model, fallbackMs = 240000, modelLabel = '') {
  const h = haystackOf(model, modelLabel);
  if (EXPLICIT_RE.test(h)) return Number.isFinite(fallbackMs) && fallbackMs > 0 ? fallbackMs : 240000;
  return MODEL_DEFAULT_TTL_MS[familyOf(h)];
}

export function pingIntervalMs(ttlMs, ratio = 0.85) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 300000;
  const r = Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : 0.85;
  return Math.max(30000, Math.round(ttl * r));
}

export function snapDownToSafeTier(ms, tiers = TTL_TIERS_MS) {
  const sorted = [...tiers].sort((a, b) => a - b);
  let best = sorted[0];
  for (const tier of sorted) { if (tier <= ms) best = tier; else break; }
  return best;
}

export function estimateTtlMs({ warmGapMs = null, coldGapMs = null, fallbackMs = 300000 } = {}) {
  const warm = Number.isFinite(warmGapMs) && warmGapMs > 0 ? warmGapMs : null;
  const cold = Number.isFinite(coldGapMs) && coldGapMs > 0 ? coldGapMs : null;
  if (warm !== null && cold !== null) return snapDownToSafeTier(Math.max(warm, Math.min(cold > warm ? (warm + cold) / 2 : warm, cold)));
  if (warm !== null) return snapDownToSafeTier(warm * 1.15);
  if (cold !== null) return snapDownToSafeTier(cold * 0.85);
  return snapDownToSafeTier(fallbackMs);
}

export function effectiveWarmMinutes(record, config = {}) {
  const custom = Number(record?.customWarmMinutes);
  if (Number.isFinite(custom) && custom >= 1) return Math.min(1440, Math.round(custom));
  const fb = Number(config?.targetWarmMinutes);
  return Number.isFinite(fb) && fb >= 1 ? Math.min(1440, Math.round(fb)) : 45;
}

export function planWarm({ targetWarmMinutes, ttlMs = 300000, ratio = 0.85, expiringRatio = 0.15, nowMs = Date.now() } = {}) {
  const interval = pingIntervalMs(ttlMs, ratio);
  const windowMs = Math.max(1, targetWarmMinutes) * 60000;
  const expiringWindowMs = Math.max(60000, Math.round(ttlMs * expiringRatio));
  return {
    pingIntervalMs: interval, windowMs, windowEndsAt: nowMs + windowMs,
    expiringAt: nowMs + windowMs - expiringWindowMs, expiringWindowMs,
    plannedPings: Math.max(1, Math.ceil(windowMs / interval)),
  };
}

const numeric = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

export function observePing(learner, {
  gapMs, usage, hitRateThreshold = 0.5, minTtlMs = 60000, maxTtlMs = GEMINI_MAX_TTL_MS, defaultTtlMs = null, currentTtlMs = null,
} = {}) {
  const max = Number.isFinite(maxTtlMs) && maxTtlMs > 0 ? maxTtlMs : GEMINI_MAX_TTL_MS;
  const min = Math.min(max, Number.isFinite(minTtlMs) && minTtlMs > 0 ? minTtlMs : 60000);
  const seed = Number.isFinite(learner?.ttlMs) ? learner.ttlMs : (Number.isFinite(currentTtlMs) && currentTtlMs > 0 ? currentTtlMs : max);
  const prior = Array.isArray(learner?.history) ? learner.history.filter((e) => e && Number.isFinite(e.gapMs) && typeof e.warm === 'boolean') : [];
  const state = {
    ttlMs: Math.min(Math.max(seed, min), max),
    warmGapMs: learner?.warmGapMs ?? null, coldGapMs: learner?.coldGapMs ?? null,
    samples: learner?.samples ?? 0, history: prior.slice(-LEARNER_HISTORY_LIMIT),
  };
  if (!Number.isFinite(gapMs) || gapMs <= 0) return state;

  const sampleGap = Math.min(gapMs, max);
  const cached = numeric(usage?.cacheReadTokens) ?? 0;
  const total = (numeric(usage?.inputTokens) ?? 0) + cached;
  if (total <= 0) return state;
  const warm = cached > 0 && (cached / total) >= hitRateThreshold;

  state.samples += 1;
  const prev = state.history;
  state.history = [...prev, { gapMs: sampleGap, warm }].slice(-LEARNER_HISTORY_LIMIT);

  if (warm) {
    const r4 = state.history.slice(-4);
    const consec = r4.length >= 2 && r4[r4.length - 1].warm && r4[r4.length - 2].warm;
    const base = Number.isFinite(defaultTtlMs) && defaultTtlMs > 0 ? Math.min(max, defaultTtlMs) : null;
    if (consec && base !== null && state.ttlMs < base) state.ttlMs = Math.min(base, state.ttlMs + 15000);
    else if (consec && !r4.some((e) => !e.warm)) state.ttlMs = Math.min(max, state.ttlMs + 10000);
    state.warmGapMs = state.warmGapMs === null ? sampleGap : Math.max(state.warmGapMs, sampleGap);
    if (state.coldGapMs !== null && state.coldGapMs <= state.warmGapMs) state.coldGapMs = null;
  } else {
    const warmAbove = prev.filter((e) => e.warm && e.gapMs >= sampleGap * 0.9).length;
    const isolated = warmAbove >= 2 && prev.length > 0 && prev[prev.length - 1].warm && gapMs <= max * 2;
    if (isolated) state.ttlMs = Math.max(min, Math.round(state.ttlMs * 0.88));
    else if (min > 60000 && gapMs < min) state.ttlMs = Math.max(min, Math.round(state.ttlMs * 0.92));
    else if (gapMs <= max * 2) state.ttlMs = Math.max(min, Math.min(state.ttlMs, Math.round(gapMs * 0.78)));
    state.coldGapMs = state.coldGapMs === null ? sampleGap : Math.min(state.coldGapMs, sampleGap);
    if (state.warmGapMs !== null && state.warmGapMs >= state.coldGapMs) state.warmGapMs = null;
  }
  return state;
}

export function learnerTtlMs(learner, fallbackMs = 240000) {
  return Number.isFinite(learner?.ttlMs) && learner.ttlMs > 0
    ? learner.ttlMs
    : estimateTtlMs({ warmGapMs: learner?.warmGapMs ?? null, coldGapMs: learner?.coldGapMs ?? null, fallbackMs });
}

export function resolveTtlMs(learner, model, fallbackMs = 240000, modelLabel = '') {
  const observed = Boolean(learner && (Number.isFinite(learner.ttlMs) || learner.warmGapMs || learner.coldGapMs));
  const fallback = defaultTtlForModel(model, fallbackMs, modelLabel);
  return clampTtlToModel(observed ? learnerTtlMs(learner, fallback) : fallback, model, modelLabel, fallback);
}
