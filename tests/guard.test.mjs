import assert from 'node:assert/strict';
import test from 'node:test';

import { TRIP, cacheHitRate, describeGuard, evaluateGuard, firstReason } from '../src/guard.mjs';

test('cacheHitRate divides by input plus cached', () => {
  assert.equal(cacheHitRate({ inputTokens: '2408', cacheReadTokens: '167490' }), 167490 / (167490 + 2408));
  assert.equal(cacheHitRate({ inputTokens: '100' }), 0, 'absent cacheReadTokens means a miss');
  assert.equal(cacheHitRate(null), null);
  assert.equal(cacheHitRate({ inputTokens: '0', cacheReadTokens: '0' }), null);
});

test('tier 1: monthly budget floor blocks all paid pings', () => {
  const result = evaluateGuard({ budgetPercent: 24.9, minQuotaPercent: 25 });
  assert.equal(result.tripped, true);
  assert.deepEqual(result.reasons, [TRIP.BUDGET]);
});

test('tier 2: an expensive ping trips the marginal-cost breaker', () => {
  const result = evaluateGuard({
    beforeFraction: 0.64,
    afterFraction: 0.62,
    costPerPingThreshold: 0.002,
    usage: { inputTokens: '24080', cacheReadTokens: '167490' },
  });
  assert.equal(result.tripped, true);
  assert.deepEqual(result.reasons, [TRIP.MARGINAL]);
  assert.ok(Math.abs(result.checks[0].detail.marginalRatio - 0.03125) < 1e-9);
});

test('tier 3: a ping that misses the cache trips the hit-rate breaker', () => {
  const result = evaluateGuard({
    beforeFraction: 0.64,
    afterFraction: 0.6399,
    costPerPingThreshold: 0.002,
    usage: { inputTokens: '186302' },
    hitRateThreshold: 0.5,
  });
  assert.equal(result.tripped, true);
  assert.deepEqual(result.reasons, [TRIP.HIT_RATE]);
});

test('a healthy ping passes every tier', () => {
  const result = evaluateGuard({
    budgetPercent: 50,
    minQuotaPercent: 25,
    beforeFraction: 0.64,
    afterFraction: 0.6395,
    costPerPingThreshold: 0.002,
    usage: { inputTokens: '2408', cacheReadTokens: '167490' },
    hitRateThreshold: 0.5,
  });
  assert.equal(result.tripped, false);
  assert.deepEqual(result.reasons, []);
  assert.equal(describeGuard(result), 'guard: clear');
  assert.equal(firstReason(result), null);
});

test('unsettled quota samples are ignored rather than guessed', () => {
  const result = evaluateGuard({
    beforeFraction: 0.64,
    afterFraction: null,
    usage: { inputTokens: '2408', cacheReadTokens: '167490' },
  });
  assert.equal(result.tripped, false);
});

test('all three tiers can fire at once, hard tier first', () => {
  const result = evaluateGuard({
    budgetPercent: 10,
    minQuotaPercent: 25,
    beforeFraction: 0.5,
    afterFraction: 0.4,
    usage: { inputTokens: '9000' },
  });
  assert.deepEqual(result.reasons, [TRIP.BUDGET, TRIP.MARGINAL, TRIP.HIT_RATE]);
  assert.equal(firstReason(result), TRIP.BUDGET);
  assert.match(describeGuard(result), /monthly quota floor/);
});
