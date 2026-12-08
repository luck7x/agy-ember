import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TTL_TIERS_MS, estimateTtlMs, learnerTtlMs, observePing, pingIntervalMs, planWarm, snapDownToSafeTier,
} from '../src/ttl.mjs';

test('ping interval is 85% of the measured TTL', () => {
  assert.equal(pingIntervalMs(300000), 255000);
  assert.equal(pingIntervalMs(120000), 102000);
  assert.equal(pingIntervalMs(0), 255000, 'bad input falls back to the measured default');
  assert.equal(pingIntervalMs(300000, 0.5), 150000);
});

test('snapDownToSafeTier never rounds up', () => {
  assert.equal(snapDownToSafeTier(299000), 255000);
  assert.equal(snapDownToSafeTier(300000), 300000);
  assert.equal(snapDownToSafeTier(1), Math.min(...TTL_TIERS_MS));
  assert.equal(snapDownToSafeTier(9999999), Math.max(...TTL_TIERS_MS));
});

test('estimateTtlMs brackets between the warm and cold observations', () => {
  assert.equal(estimateTtlMs({ warmGapMs: 250000, coldGapMs: 400000 }), 300000);
  assert.equal(estimateTtlMs({ warmGapMs: 250000 }), 255000);
  assert.equal(estimateTtlMs({ coldGapMs: 200000 }), 150000);
  assert.equal(estimateTtlMs({}), 300000);
});

test('observePing only trusts the newest bounds', () => {
  let learner = { warmGapMs: null, coldGapMs: null, samples: 0 };
  learner = observePing(learner, { gapMs: 250000, usage: { inputTokens: '10', cacheReadTokens: '9999' } });
  assert.equal(learner.warmGapMs, 250000);
  assert.equal(learner.samples, 1);

  learner = observePing(learner, { gapMs: 400000, usage: { inputTokens: '9000' } });
  assert.equal(learner.coldGapMs, 400000);
  assert.equal(learner.warmGapMs, 250000);

  learner = observePing(learner, { gapMs: 500000, usage: { inputTokens: '9000' } });
  assert.equal(learner.coldGapMs, 400000, 'a colder sample never widens the warm bound');

  assert.equal(learnerTtlMs(learner), 300000);
});

test('planWarm turns a time budget into a cadence and an expiring point', () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0);
  const plan = planWarm({ targetWarmMinutes: 45, ttlMs: 300000, nowMs: now });
  assert.equal(plan.pingIntervalMs, 255000);
  assert.equal(plan.windowMs, 45 * 60000);
  assert.equal(plan.windowEndsAt, now + 45 * 60000);
  assert.equal(plan.expiringAt, now + 45 * 60000 - 60000, 'the expiring stretch never shrinks below one minute');
  assert.equal(plan.plannedPings, Math.ceil((45 * 60000) / 255000));
});

test('a 45 minute budget needs about eleven pings, not a hardcoded ten', () => {
  const plan = planWarm({ targetWarmMinutes: 45, ttlMs: 300000, nowMs: 0 });
  assert.equal(plan.plannedPings, 11);
});
