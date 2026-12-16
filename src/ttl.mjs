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
 * Known per-model prompt-cache TTLs (v3).
 *
 * Measured 2026-12-11 in audit.jsonl: two pings at gaps of 153 s and 216 s both came back with
 * `cacheReadTokens: null` on Neon High — the implicit cache can die between 2.5 and 3.6 minutes.
 * So the defaults are deliberately below the observed cliff: Carbon 110 s, Neon 165 s, other 240 s.
 */
export const MODEL_DEFAULT_TTL_MS = {
  carbon: 110000,
  neon: 165000,
  other: 240000,
};

/**
 * Hard ceilings per provider. Google's implicit cache is short-lived; only an explicit-cache model
 * (Claude) can legitimately hold a prefix for an hour.
 *
 * Measured 2026-12-10: a 4.7%-hit cold ping (15,322 of 307,596 tokens were a shared system-prompt
 * prefix) was accepted as a "warm" sample and pushed Neon (High) to a 51-minute interval — longer
 * than the 45-minute budget window, so the conversation was never pinged again.
 */
export const GEMINI_MAX_TTL_MS = 300000;
export const EXPLICIT_CACHE_MAX_TTL_MS = 3600000;

const GEMINI_FAMILY_MAX_MS = {
  carbon: 150000,
  // Measured 2026-12-14: Neon's implicit cache cliff sits near ~180 s (210 s * 0.85 = 178.5 s
  // collided with it after jitter). Cap at 190 s (161.5 s max ping interval) for ~18.5 s margin.
  neon: 190000,
  other: 300000,
};

/**
 * Physically grounded per-family TTL floors.
 *
 * Measured 2026-12-17: Google Gemini's implicit KV cache is a multi-replica stochastic pool where
 * even 10–80 s gaps can land on a cold replica while the warm replica stays hot for 3–5+ min.
 * Collapsing Neon down to 60 s (51 s ping interval) triples ping cost and cold-replica exposure
 * without preventing routing misses. Keep each family above its realistic single-replica floor.
 */
const GEMINI_FAMILY_MIN_MS = {
  carbon: 90000,
  neon: 120000,
  other: 120000,
};

const EXPLICIT_CACHE_MIN_TTL_MS = 180000;

function geminiFamily(haystack) {
  if (haystack.includes('carbon')) return 'carbon';
  if (haystack.includes('neon')) return 'neon';
  return 'other';
}

export function minTtlForModel(model, modelLabel = '') {
  const haystack = `${modelKey(model)} ${String(modelLabel ?? '')}`.toLowerCase();
  if (/(claude|opus|sonnet|haiku|anthropic)/.test(haystack)) return EXPLICIT_CACHE_MIN_TTL_MS;
  return GEMINI_FAMILY_MIN_MS[geminiFamily(haystack)];
}

export function maxTtlForModel(model, modelLabel = '') {
  const haystack = `${modelKey(model)} ${String(modelLabel ?? '')}`.toLowerCase();
  if (/(claude|opus|sonnet|haiku|anthropic)/.test(haystack)) return EXPLICIT_CACHE_MAX_TTL_MS;
  return GEMINI_FAMILY_MAX_MS[geminiFamily(haystack)];
}

/** Never let a TTL drop below the realistic floor or exceed what the provider can physically do. */
export function clampTtlToModel(ttlMs, model, modelLabel = '', fallbackMs = GEMINI_MAX_TTL_MS) {
  const min = minTtlForModel(model, modelLabel);
  const max = maxTtlForModel(model, modelLabel);
  const value = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : fallbackMs;
  return Math.min(Math.max(value, min), max);
}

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
export function defaultTtlForModel(model, fallbackMs = 240000, modelLabel = '') {
  const haystack = `${modelKey(model)} ${String(modelLabel ?? '')}`.toLowerCase();
  if (/(claude|opus|sonnet|haiku|anthropic)/.test(haystack)) {
    return Number.isFinite(fallbackMs) && fallbackMs > 0 ? fallbackMs : 240000;
  }
  return MODEL_DEFAULT_TTL_MS[geminiFamily(haystack)];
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

/** Per-conversation warm duration override (minutes), falling back to global `targetWarmMinutes`. */
export function effectiveWarmMinutes(record, config = {}) {
  const custom = Number(record?.customWarmMinutes);
  if (Number.isFinite(custom) && custom >= 1) return Math.min(1440, Math.round(custom));
  const fallback = Number(config?.targetWarmMinutes);
  return Number.isFinite(fallback) && fallback >= 1 ? Math.min(1440, Math.round(fallback)) : 45;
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

/**
 * Fold one ping observation into a learner.
 *
 * A sample only counts as *warm* when the ping really re-used the prefix: the cache share must be
 * at least `hitRateThreshold` (50% by default) — `cached > 0` is not enough, because a 320K cold
 * request can still show a few thousand tokens of shared system prompt (measured: 4.7%).
 * Both bounds are clamped to what the model can physically do (`maxTtlForModel`).
 */
const LEARNER_HISTORY_LIMIT = 12;

export function observePing(learner, {
  gapMs,
  usage,
  hitRateThreshold = 0.5,
  minTtlMs = 60000,
  maxTtlMs = GEMINI_MAX_TTL_MS,
  defaultTtlMs = null,
  currentTtlMs = null,
} = {}) {
  const max = Number.isFinite(maxTtlMs) && maxTtlMs > 0 ? maxTtlMs : GEMINI_MAX_TTL_MS;
  const min = Math.min(max, Number.isFinite(minTtlMs) && minTtlMs > 0 ? minTtlMs : 60000);
  const seed = Number.isFinite(learner?.ttlMs)
    ? learner.ttlMs
    : (Number.isFinite(currentTtlMs) && currentTtlMs > 0 ? currentTtlMs : max);
  const priorHistory = Array.isArray(learner?.history)
    ? learner.history.filter((entry) => entry && Number.isFinite(entry.gapMs) && typeof entry.warm === 'boolean')
    : [];
  const state = {
    ttlMs: Math.min(Math.max(seed, min), max),
    warmGapMs: learner?.warmGapMs ?? null,
    coldGapMs: learner?.coldGapMs ?? null,
    samples: learner?.samples ?? 0,
    history: priorHistory.slice(-LEARNER_HISTORY_LIMIT),
  };
  if (!Number.isFinite(gapMs) || gapMs <= 0) return state;

  const sampleGap = Math.min(gapMs, max);
  const cached = numeric(usage?.cacheReadTokens) ?? 0;
  const input = numeric(usage?.inputTokens) ?? 0;
  const total = input + cached;
  // Missing usage telemetry (e.g. step reverted before modelUsage attached) is NOT a cache miss.
  if (total <= 0) return state;
  const hitRate = cached / total;
  const warm = hitRate >= hitRateThreshold && cached > 0;

  state.samples += 1;
  const prevHistory = state.history;
  state.history = [...prevHistory, { gapMs: sampleGap, warm }].slice(-LEARNER_HISTORY_LIMIT);

  if (warm) {
    // Implicit caches are stochastic multi-replica LRU pools:
    // - Below the model's normal starting plateau (`defaultTtlMs`), two consecutive warm hits
    //   recover by +15 s even if an isolated replica-routing miss occurred 3–4 samples earlier, so
    //   a transient routing storm cannot permanently trap the family at its floor.
    // - Above the starting plateau, require >= 2 consecutive warm hits with no miss in the last 4
    //   samples before nudging +10 s toward the ceiling.
    const recent4 = state.history.slice(-4);
    const consecutiveWarm = recent4.length >= 2 && recent4[recent4.length - 1].warm && recent4[recent4.length - 2].warm;
    const recentMiss = recent4.some((entry) => !entry.warm);
    const baseline = Number.isFinite(defaultTtlMs) && defaultTtlMs > 0 ? Math.min(max, defaultTtlMs) : null;
    if (consecutiveWarm && baseline !== null && state.ttlMs < baseline) {
      state.ttlMs = Math.min(baseline, state.ttlMs + 15000);
    } else if (consecutiveWarm && !recentMiss) {
      state.ttlMs = Math.min(max, state.ttlMs + 10000);
    }
    state.warmGapMs = state.warmGapMs === null ? sampleGap : Math.max(state.warmGapMs, sampleGap);
    if (state.coldGapMs !== null && state.coldGapMs <= state.warmGapMs) state.coldGapMs = null;
  } else {
    // Distinguish a stochastic multi-replica routing miss from a real TTL cliff:
    // 1. A miss at or below the model's physical minimum TTL (`gapMs <= min`) is a cold-replica
    //    routing miss, not proof that TTL shrank below `gapMs` — step down gently (-8%) toward
    //    `min` instead of crashing via `gapMs * 0.78`.
    // 2. If >= 2 recent samples at similar or longer gaps (>= gapMs * 0.9) hit cleanly and the
    //    immediately preceding sample was warm, treat as isolated eviction (-12%).
    // 3. Otherwise pull toward `gapMs * 0.78`, strictly floored at `min`.
    const warmAtOrAbove = prevHistory.filter((entry) => entry.warm && entry.gapMs >= sampleGap * 0.9).length;
    const prevWasWarm = prevHistory.length > 0 && prevHistory[prevHistory.length - 1].warm;
    const isolatedEviction = warmAtOrAbove >= 2 && prevWasWarm && gapMs <= max * 2;
    if (isolatedEviction) {
      state.ttlMs = Math.max(min, Math.round(state.ttlMs * 0.88));
    } else if (min > 60000 && gapMs < min) {
      state.ttlMs = Math.max(min, Math.round(state.ttlMs * 0.92));
    } else if (gapMs <= max * 2) {
      state.ttlMs = Math.max(min, Math.min(state.ttlMs, Math.round(gapMs * 0.78)));
    }
    state.coldGapMs = state.coldGapMs === null ? sampleGap : Math.min(state.coldGapMs, sampleGap);
    if (state.warmGapMs !== null && state.warmGapMs >= state.coldGapMs) state.warmGapMs = null;
  }
  return state;
}

export function learnerTtlMs(learner, fallbackMs = 240000) {
  const explicit = learner?.ttlMs;
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return estimateTtlMs({
    warmGapMs: learner?.warmGapMs ?? null,
    coldGapMs: learner?.coldGapMs ?? null,
    fallbackMs,
  });
}

/**
 * What a conversation should assume before it has observed anything: the per-model default
 * verbatim (no tier snapping — snapping exists to *reduce* a measured estimate, and 165 s is
 * a deliberate starting point for Neon, not an accident).
 */
export function resolveTtlMs(learner, model, fallbackMs = 240000, modelLabel = '') {
  const observed = Boolean(learner && (Number.isFinite(learner.ttlMs) || learner.warmGapMs || learner.coldGapMs));
  const fallback = defaultTtlForModel(model, fallbackMs, modelLabel);
  const ttl = observed ? learnerTtlMs(learner, fallback) : fallback;
  return clampTtlToModel(ttl, model, modelLabel, fallback);
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}
