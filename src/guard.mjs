/** QuotaVelocityGuard: 3-tier circuit breaker (budget_floor -> marginal_cost -> cache_miss). */
import { marginalRatio } from './quota.mjs';

export const TRIP = { BUDGET: 'budget_floor', MARGINAL: 'marginal_cost', HIT_RATE: 'cache_miss' };
export const TRIP_LABEL = {
  [TRIP.BUDGET]: 'monthly quota floor reached',
  [TRIP.MARGINAL]: 'ping was billed at full price',
  [TRIP.HIT_RATE]: 'ping did not hit the cache',
};

export function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}

export function cacheHitRate(usage) {
  const input = numeric(usage?.inputTokens);
  const cached = numeric(usage?.cacheReadTokens) ?? 0;
  if (input === null && cached === 0) return null;
  const total = (input ?? 0) + cached;
  return total > 0 ? cached / total : null;
}

export function isCacheHitPing(usage, hitRateThreshold = 0.5) {
  const hitRate = cacheHitRate(usage);
  const inputTokens = numeric(usage?.inputTokens);
  return hitRate !== null && hitRate >= Math.max(0.8, hitRateThreshold) && inputTokens !== null && inputTokens <= 15000;
}

export function evaluateGuard({
  budgetPercent = null, minQuotaPercent = 25, beforeFraction = null, afterFraction = null,
  costPerPingThreshold = 0.002, usage = null, hitRateThreshold = 0.5,
} = {}) {
  const checks = [];
  if (budgetPercent !== null && budgetPercent !== undefined && budgetPercent < minQuotaPercent) {
    checks.push({ reason: TRIP.BUDGET, detail: { budgetPercent, minQuotaPercent } });
  }
  const hitRate = cacheHitRate(usage);
  const ratio = marginalRatio(beforeFraction, afterFraction);
  if (ratio !== null && ratio > costPerPingThreshold && !isCacheHitPing(usage, hitRateThreshold)) {
    checks.push({ reason: TRIP.MARGINAL, detail: { marginalRatio: ratio, costPerPingThreshold, beforeFraction, afterFraction } });
  }
  if (hitRate !== null && hitRate < hitRateThreshold) {
    checks.push({ reason: TRIP.HIT_RATE, detail: { hitRate, hitRateThreshold } });
  }
  return { tripped: checks.length > 0, reasons: checks.map((c) => c.reason), checks };
}

export const describeGuard = (r) => (!r?.tripped ? 'guard: clear' : `guard: ${r.reasons.map((x) => TRIP_LABEL[x] ?? x).join(' + ')}`);
export const firstReason = (r) => (r?.tripped ? r.reasons[0] : null);
