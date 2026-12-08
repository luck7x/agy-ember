/**
 * Time-first warming math.
 *
 * The only knob the user sets is a *time budget* (`targetWarmMinutes`), not a ping count.
 * The cadence comes from the measured prompt-cache TTL: a ping must land inside the
 * TTL window, so the safe interval is `ttl × 0.85` (Gemini measures ≈ 300 s → 255 s,
 * which is exactly what agy-max hardcodes; we derive it instead of hardcoding it).
 *
 * Learning is deliberately boring: every ping records the gap since the previous
 * activity plus whether the provider reported a cache read. Warm observations push
 * the estimate up, cold ones pull it down, and the result is snapped down to a tier
 * so we never over-trust a lucky sample.
 */

/** Safe TTL tiers in ms. We only ever *reduce* an estimate to one of these. */
export const TTL_TIERS_MS = [
  60000, 90000, 120000, 150000, 180000, 240000, 255000,
  300000, 360000, 420000, 480000, 600000,
  // Explicit 1 h cache models live above the 10 min plateau; without these tiers the
  // learner could never climb past 600 s even when the provider really caches that long.
  900000, 1800000, 3600000,
];

/**
 * Known per-model prompt-cache TTLs. Measured/derived elsewhere, used only as the *starting*
 * point for a model we have never observed — the learner takes over after the first ping.
 */
export const MODEL_DEFAULT_TTL_MS = {
  carbon: 120000,
  neon: 204000,
};

export function modelKey(model) {
  const text = String(model ?? '').trim();
  return text || 'unknown';
}

/**
 * Starting TTL for a model bucket. Matched against the enum *and* the human label, because the
 * trajectory only carries `MODEL_PLACEHOLDER_M532` while the readable name ("Gemini 4 Neon
 * (High)") lives in `GetUserStatus.clientModelConfigs[].label`.
 *
 * Kept deliberately small for Carbon: warming a Carbon conversation with a Neon-sized interval
 * would simply miss the window every time.
 */
export function defaultTtlForModel(model, fallbackMs = 300000, modelLabel = '') {
  const haystack = `${modelKey(model)} ${String(modelLabel ?? '')}`.toLowerCase();
  for (const [needle, ttl] of Object.entries(MODEL_DEFAULT_TTL_MS)) {
    if (haystack.includes(needle)) return ttl;
  }
  return Number.isFinite(fallbackMs) && fallbackMs > 0 ? fallbackMs : 300000;
}

export function pingIntervalMs(ttlMs, ratio = 0.85) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 300000;
  const safeRatio = Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : 0.85;
  return Math.max(30000, Math.round(ttl * safeRatio));
}

/** Largest tier that is still <= ms (never round up — rounding up kills the cache). */
export function snapDownToSafeTier(ms, tiers = TTL_TIERS_MS) {
  const sorted = [...tiers].sort((a, b) => a - b);
  let best = sorted[0];
  for (const tier of sorted) {
    if (tier <= ms) best = tier;
    else break;
  }
  return best;
}

/**
 * @param {object} input
 * @param {number|null} input.warmGapMs  longest gap that still produced a cache read
 * @param {number|null} input.coldGapMs  shortest gap that produced no cache read
 * @param {number} input.fallbackMs      used when we have no observations at all
 */
export function estimateTtlMs({ warmGapMs = null, coldGapMs = null, fallbackMs = 300000 } = {}) {
  const warm = Number.isFinite(warmGapMs) && warmGapMs > 0 ? warmGapMs : null;
  const cold = Number.isFinite(coldGapMs) && coldGapMs > 0 ? coldGapMs : null;

  if (warm !== null && cold !== null) {
    const mid = cold > warm ? (warm + cold) / 2 : warm;
    return snapDownToSafeTier(Math.max(warm, Math.min(mid, cold)));
  }
  if (warm !== null) return snapDownToSafeTier(warm * 1.15);
  if (cold !== null) return snapDownToSafeTier(cold * 0.85);
  return snapDownToSafeTier(fallbackMs);
}

/**
 * Everything the scheduler needs for one conversation window.
 * `expiringAt` is when the *budget window* enters its last stretch — that is where
 * the hot compaction happens, because after the window closes the cache is cold and
 * compacting then costs a full cold read.
 */
export function planWarm({
  targetWarmMinutes,
  ttlMs = 300000,
  ratio = 0.85,
  expiringRatio = 0.15,
  nowMs = Date.now(),
} = {}) {
  const interval = pingIntervalMs(ttlMs, ratio);
  const windowMs = Math.max(1, targetWarmMinutes) * 60000;
  const expiringWindowMs = Math.max(60000, Math.round(ttlMs * expiringRatio));
  return {
    pingIntervalMs: interval,
    windowMs,
    windowEndsAt: nowMs + windowMs,
    expiringAt: nowMs + windowMs - expiringWindowMs,
    expiringWindowMs,
    plannedPings: Math.max(1, Math.ceil(windowMs / interval)),
  };
}

/** Fold one ping observation into the learner's running bounds. */
export function observePing(learner, { gapMs, usage } = {}) {
  const state = {
    warmGapMs: learner?.warmGapMs ?? null,
    coldGapMs: learner?.coldGapMs ?? null,
    samples: learner?.samples ?? 0,
  };
  if (!Number.isFinite(gapMs) || gapMs <= 0) return state;
  const cached = numeric(usage?.cacheReadTokens) ?? 0;
  state.samples += 1;
  if (cached > 0) {
    state.warmGapMs = state.warmGapMs === null ? gapMs : Math.max(state.warmGapMs, gapMs);
    if (state.coldGapMs !== null && state.coldGapMs <= state.warmGapMs) state.coldGapMs = null;
  } else {
    state.coldGapMs = state.coldGapMs === null ? gapMs : Math.min(state.coldGapMs, gapMs);
    if (state.warmGapMs !== null && state.warmGapMs >= state.coldGapMs) state.warmGapMs = null;
  }
  return state;
}

export function learnerTtlMs(learner, fallbackMs = 300000) {
  return estimateTtlMs({
    warmGapMs: learner?.warmGapMs ?? null,
    coldGapMs: learner?.coldGapMs ?? null,
    fallbackMs,
  });
}

/**
 * What a conversation should assume before it has observed anything: the per-model default
 * verbatim (no tier snapping — snapping exists to *reduce* a measured estimate, and 204 s is
 * a deliberate starting point for Neon, not an accident).
 */
export function resolveTtlMs(learner, model, fallbackMs = 300000, modelLabel = '') {
  const observed = Boolean(learner && (learner.warmGapMs || learner.coldGapMs));
  if (!observed) return defaultTtlForModel(model, fallbackMs, modelLabel);
  return learnerTtlMs(learner, defaultTtlForModel(model, fallbackMs, modelLabel));
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}
