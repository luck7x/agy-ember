/** Unified configuration & bounds for agy-ember v5.2 (120K warm / 180K hot+voluntary relay / 230K Mode B strong relay). */

export const DEFAULTS = {
  enabled: true,
  targetWarmMinutes: 45,
  warmMinTokens: 120000,
  hotCompactEnabled: true,
  hotCompactMinTokens: 180000,
  heavyCompactMinTokens: 230000,
  autoRelayEnabled: true,
  maxAutoResumesPerUserTurn: 3,
  maxConcurrentSessions: 0,
  minQuotaPercent: 25,
  showCapsule: true,
  pingText: 'Reply OK only. Do not call any tools.',
  pingIntervalRatio: 0.85,
  ttlFallbackMs: 240000,
  expiringRatio: 0.15,
  costPerPingThreshold: 0.002,
  hitRateThreshold: 0.5,
  quotaSettleMs: 25000,
  quotaSettleConfirmations: 2,
  pollIntervalMs: 5000,
  pingSettleTimeoutMs: 120000,
  compactTimeoutMs: 180000,
  revertRetries: 2,
  handoffBudget: 300,
  stateMaxAgeDays: 14,
  auditMaxBytes: 1048576,
};

const NUMBER_BOUNDS = {
  targetWarmMinutes: [1, 1440], warmMinTokens: [0, 5000000], hotCompactMinTokens: [0, 5000000],
  heavyCompactMinTokens: [140000, 275000], maxAutoResumesPerUserTurn: [1, 10], maxConcurrentSessions: [0, 10],
  minQuotaPercent: [0, 100], pingIntervalRatio: [0.1, 1], ttlFallbackMs: [30000, 3600000],
  expiringRatio: [0.01, 0.9], costPerPingThreshold: [0, 1], hitRateThreshold: [0, 1],
  quotaSettleMs: [0, 600000], quotaSettleConfirmations: [1, 5], pollIntervalMs: [1000, 600000],
  pingSettleTimeoutMs: [5000, 600000], compactTimeoutMs: [10000, 900000], revertRetries: [0, 5],
  handoffBudget: [80, 1200], stateMaxAgeDays: [1, 365], auditMaxBytes: [4096, 104857600],
};

const BOOLEAN_KEYS = ['enabled', 'hotCompactEnabled', 'autoRelayEnabled', 'showCapsule'];
const INT_KEYS = new Set([
  'targetWarmMinutes', 'maxConcurrentSessions', 'quotaSettleConfirmations',
  'maxAutoResumesPerUserTurn', 'revertRetries', 'stateMaxAgeDays',
]);

function clamp(value, [min, max]) {
  return Number.isNaN(value) ? min : Math.min(max, Math.max(min, value));
}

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
    const bounded = value === undefined || value === null || Number.isNaN(num)
      ? fallback
      : clamp(num, NUMBER_BOUNDS[key]);
    out[key] = INT_KEYS.has(key) ? Math.round(bounded) : bounded;
  }
  return out;
}

export function parseMinutes(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return Math.round(input);
  if (typeof input !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hour|hours)?$/.exec(input.trim().toLowerCase());
  if (!match) return null;
  const value = Number.parseFloat(match[1]);
  return Math.round((match[2] ?? 'm').startsWith('h') ? value * 60 : value);
}

export function mergeConfig(base, patch) {
  return normalizeConfig({ ...normalizeConfig(base), ...(patch ?? {}) });
}

export function configFromEnv(env = process.env) {
  const patch = {};
  if (env.EMBER_TARGET_WARM_MINUTES) patch.targetWarmMinutes = env.EMBER_TARGET_WARM_MINUTES;
  if (env.EMBER_WARM_MIN_TOKENS) patch.warmMinTokens = env.EMBER_WARM_MIN_TOKENS;
  if (env.EMBER_MIN_QUOTA_PERCENT) patch.minQuotaPercent = env.EMBER_MIN_QUOTA_PERCENT;
  if (env.EMBER_MAX_SESSIONS) patch.maxConcurrentSessions = env.EMBER_MAX_SESSIONS;
  if (env.EMBER_HOT_COMPACT === '0' || env.EMBER_HOT_COMPACT === 'false') patch.hotCompactEnabled = false;
  if (env.EMBER_HOT_COMPACT === '1' || env.EMBER_HOT_COMPACT === 'true') patch.hotCompactEnabled = true;
  if (env.EMBER_AUTO_RELAY === '0' || env.EMBER_AUTO_RELAY === 'false') patch.autoRelayEnabled = false;
  if (env.EMBER_AUTO_RELAY === '1' || env.EMBER_AUTO_RELAY === 'true') patch.autoRelayEnabled = true;

  const keys = Object.keys(patch);
  if (!keys.length) return {};
  const normalized = normalizeConfig(patch);
  return Object.fromEntries(keys.map((k) => [k, normalized[k]]));
}
