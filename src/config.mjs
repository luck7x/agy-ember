/**
 * Every tunable in one place, with the defaults that ship.
 *
 * The four numbers the user actually cares about are time-first:
 *   targetWarmMinutes   how long we are *allowed* to keep warming (quota budget, not a promise)
 *   warmMinTokens       do not warm conversations smaller than this — not worth a single token
 *   hotCompactEnabled   compact while the cache is still hot (never after it dies)
 *   hotCompactMinTokens only compact once the context is actually big enough to save money
 */

export const DEFAULTS = {
  enabled: true,

  // --- what to warm -------------------------------------------------------
  targetWarmMinutes: 45,
  warmMinTokens: 120000,
  hotCompactEnabled: true,
  hotCompactMinTokens: 180000,
  // Heavy conversations are compacted early instead of being pinged ten times at 390K.
  heavyCompactMinTokens: 320000,
  heavyCompactIdleMinutes: 6,
  maxConcurrentSessions: 0,
  minQuotaPercent: 25,
  showCapsule: true,

  // --- how to warm --------------------------------------------------------
  pingText: 'Reply OK only. Do not call any tools.',
  pingIntervalRatio: 0.85,
  ttlFallbackMs: 240000,
  expiringRatio: 0.15,

  // --- when to stop -------------------------------------------------------
  costPerPingThreshold: 0.002,
  hitRateThreshold: 0.5,
  quotaSettleMs: 25000,
  quotaSettleConfirmations: 2,

  // --- plumbing -----------------------------------------------------------
  pollIntervalMs: 5000,
  pingSettleTimeoutMs: 120000,
  compactTimeoutMs: 180000,
  revertRetries: 2,
  handoffBudget: 300,
  stateMaxAgeDays: 14,
  auditMaxBytes: 1048576,

  // --- updates ------------------------------------------------------------
  autoUpdateCheck: true,
};

const NUMBER_BOUNDS = {
  targetWarmMinutes: [1, 1440],
  warmMinTokens: [0, 5000000],
  hotCompactMinTokens: [0, 5000000],
  heavyCompactMinTokens: [0, 5000000],
  heavyCompactIdleMinutes: [1, 120],
  maxConcurrentSessions: [0, 10],
  minQuotaPercent: [0, 100],
  pingIntervalRatio: [0.1, 1],
  ttlFallbackMs: [30000, 3600000],
  expiringRatio: [0.01, 0.9],
  costPerPingThreshold: [0, 1],
  hitRateThreshold: [0, 1],
  quotaSettleMs: [0, 600000],
  quotaSettleConfirmations: [1, 5],
  pollIntervalMs: [1000, 600000],
  pingSettleTimeoutMs: [5000, 600000],
  compactTimeoutMs: [10000, 900000],
  revertRetries: [0, 5],
  handoffBudget: [80, 1200],
  stateMaxAgeDays: [1, 365],
  auditMaxBytes: [4096, 104857600],
};

const BOOLEAN_KEYS = ['enabled', 'hotCompactEnabled', 'showCapsule', 'autoUpdateCheck'];

function clamp(value, [min, max]) {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Coerce anything into a valid config. Unknown keys are dropped on purpose. */
export function normalizeConfig(raw = {}) {
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const value = raw[key];
    if (BOOLEAN_KEYS.includes(key)) {
      out[key] = typeof value === 'boolean' ? value : fallback;
      continue;
    }
    if (key === 'pingText') {
      out[key] = typeof value === 'string' && value.trim() ? value.trim() : fallback;
      continue;
    }
    const num = typeof value === 'number' ? value : Number.parseFloat(value);
    out[key] = value === undefined || value === null || Number.isNaN(num)
      ? fallback
      : clamp(num, NUMBER_BOUNDS[key]);
  }
  out.targetWarmMinutes = Math.round(out.targetWarmMinutes);
  out.maxConcurrentSessions = Math.round(out.maxConcurrentSessions);
  out.quotaSettleConfirmations = Math.round(out.quotaSettleConfirmations);
  out.heavyCompactIdleMinutes = Math.round(out.heavyCompactIdleMinutes);
  out.revertRetries = Math.round(out.revertRetries);
  out.stateMaxAgeDays = Math.round(out.stateMaxAgeDays);
  return out;
}

/** `45`, `45m`, `1h`, `90min` → minutes. Returns null when unparseable. */
export function parseMinutes(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return Math.round(input);
  if (typeof input !== 'string') return null;
  const text = input.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hour|hours)?$/.exec(text);
  if (!match) return null;
  const value = Number.parseFloat(match[1]);
  const unit = match[2] ?? 'm';
  const minutes = unit.startsWith('h') ? value * 60 : value;
  return Math.round(minutes);
}

/** Shallow merge that re-validates the result. */
export function mergeConfig(base, patch) {
  return normalizeConfig({ ...normalizeConfig(base), ...(patch ?? {}) });
}

/**
 * Only the keys the environment actually sets. Returning a full config here would silently
 * override every file-based setting with its default — which is exactly how a `warm 30`
 * turned back into `45` during development.
 */
export function configFromEnv(env = process.env) {
  const patch = {};
  if (env.EMBER_TARGET_WARM_MINUTES) patch.targetWarmMinutes = env.EMBER_TARGET_WARM_MINUTES;
  if (env.EMBER_WARM_MIN_TOKENS) patch.warmMinTokens = env.EMBER_WARM_MIN_TOKENS;
  if (env.EMBER_MIN_QUOTA_PERCENT) patch.minQuotaPercent = env.EMBER_MIN_QUOTA_PERCENT;
  if (env.EMBER_MAX_SESSIONS) patch.maxConcurrentSessions = env.EMBER_MAX_SESSIONS;
  if (env.EMBER_HOT_COMPACT === '0' || env.EMBER_HOT_COMPACT === 'false') patch.hotCompactEnabled = false;
  if (env.EMBER_HOT_COMPACT === '1' || env.EMBER_HOT_COMPACT === 'true') patch.hotCompactEnabled = true;
  if (env.EMBER_AUTO_UPDATE_CHECK === '0' || env.EMBER_AUTO_UPDATE_CHECK === 'false') patch.autoUpdateCheck = false;
  if (env.EMBER_AUTO_UPDATE_CHECK === '1' || env.EMBER_AUTO_UPDATE_CHECK === 'true') patch.autoUpdateCheck = true;

  const keys = Object.keys(patch);
  if (!keys.length) return {};
  const normalized = normalizeConfig(patch);
  const out = {};
  for (const key of keys) out[key] = normalized[key];
  return out;
}
