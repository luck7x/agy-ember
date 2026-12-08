/**
 * QuotaVelocityGuard — three tiers, hard to soft.
 *
 *   1. budget_floor   plan credits below `minQuotaPercent` → no more paid pings at all.
 *   2. marginal_cost  this ping burned more than `costPerPingThreshold` of what was left,
 *                     i.e. the provider did not serve it as a cache read. Delta is measured
 *                     on *settled* quota samples (25 s apart, two agreeing reads), never on a
 *                     value read straight after the request.
 *   3. cache_miss     the ping came back with a cache-hit share below `hitRateThreshold`,
 *                     which means the prefix was not actually reused and we are paying full
 *                     price for a warm-up that warms nothing.
 *
 * Sign convention, stated once so nobody flips it: a *large* positive marginal ratio means
 * the ping was expensive. `marginalRatio = (before - after) / before`.
 */

import { marginalRatio } from './quota.mjs';

export const TRIP = {
  BUDGET: 'budget_floor',
  MARGINAL: 'marginal_cost',
  HIT_RATE: 'cache_miss',
};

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

/** cacheReadTokens / (inputTokens + cacheReadTokens); null when the provider omits both. */
export function cacheHitRate(usage) {
  const input = numeric(usage?.inputTokens);
  const cached = numeric(usage?.cacheReadTokens) ?? 0;
  if (input === null && cached === 0) return null;
  const total = (input ?? 0) + cached;
  if (total <= 0) return null;
  return cached / total;
}

export function evaluateGuard({
  budgetPercent = null,
  minQuotaPercent = 25,
  beforeFraction = null,
  afterFraction = null,
  costPerPingThreshold = 0.002,
  usage = null,
  hitRateThreshold = 0.5,
} = {}) {
  const checks = [];

  if (budgetPercent !== null && budgetPercent !== undefined && budgetPercent < minQuotaPercent) {
    checks.push({
      reason: TRIP.BUDGET,
      detail: { budgetPercent, minQuotaPercent },
    });
  }

  const ratio = marginalRatio(beforeFraction, afterFraction);
  if (ratio !== null && ratio > costPerPingThreshold) {
    checks.push({
      reason: TRIP.MARGINAL,
      detail: { marginalRatio: ratio, costPerPingThreshold, beforeFraction, afterFraction },
    });
  }

  const hitRate = cacheHitRate(usage);
  if (hitRate !== null && hitRate < hitRateThreshold) {
    checks.push({
      reason: TRIP.HIT_RATE,
      detail: { hitRate, hitRateThreshold },
    });
  }

  return {
    tripped: checks.length > 0,
    reasons: checks.map((check) => check.reason),
    checks,
  };
}

export function describeGuard(result) {
  if (!result?.tripped) return 'guard: clear';
  return `guard: ${result.reasons.map((reason) => TRIP_LABEL[reason] ?? reason).join(' + ')}`;
}

/** Reason to stop warming a conversation, in the order the scheduler should honour it. */
export function firstReason(result) {
  return result?.tripped ? result.reasons[0] : null;
}
