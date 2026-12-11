import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TTL_TIERS_MS, clampTtlToModel, defaultTtlForModel, estimateTtlMs, learnerTtlMs, maxTtlForModel, modelKey,
  observePing, pingIntervalMs, planWarm, resolveTtlMs, snapDownToSafeTier,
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

test('observePing only trusts the newest bounds, clamped to the model ceiling', () => {
  let learner = { warmGapMs: null, coldGapMs: null, samples: 0 };
  learner = observePing(learner, { gapMs: 250000, usage: { inputTokens: '10', cacheReadTokens: '9999' } });
  assert.equal(learner.warmGapMs, 250000);
  assert.equal(learner.samples, 1);

  learner = observePing(learner, { gapMs: 400000, usage: { inputTokens: '9000' } });
  assert.equal(learner.coldGapMs, 300000, 'a Gemini sample can never exceed the ceiling');
  assert.equal(learner.warmGapMs, 250000);

  learner = observePing(learner, { gapMs: 500000, usage: { inputTokens: '9000' } });
  assert.equal(learner.coldGapMs, 300000, 'a colder sample never widens the warm bound');

  assert.equal(learnerTtlMs(learner), 300000);
});

test('a partial system-prompt hit is not a warm sample', () => {
  // Measured 2026-12-10: 15,322 of 307,596 tokens were a shared system prompt (4.7%).
  const learner = observePing({ warmGapMs: null, coldGapMs: null, samples: 0 }, {
    gapMs: 47262210,
    usage: { inputTokens: '307596', cacheReadTokens: '15322' },
    hitRateThreshold: 0.5,
    maxTtlMs: 300000,
  });
  assert.equal(learner.warmGapMs, null, '4.7% must not become a warm bound');
  assert.equal(learner.coldGapMs, 300000);
});

test('the model ceiling is 6 minutes for Gemini and 1 hour for explicit-cache models', () => {
  assert.equal(maxTtlForModel('MODEL_PLACEHOLDER_M532', 'Gemini 4 Neon (High)'), 210000);
  assert.equal(maxTtlForModel('MODEL_PLACEHOLDER_M427', 'Gemini 4 Carbon (High)'), 150000);
  assert.equal(maxTtlForModel('MODEL_PLACEHOLDER_M534', ''), 300000, 'unknown Gemini model is capped too');
  assert.equal(maxTtlForModel('MODEL_PLACEHOLDER_M402', 'Claude Opus 5.5 (High)'), 3600000);
  assert.equal(clampTtlToModel(3060000, 'MODEL_PLACEHOLDER_M532', 'Gemini 4 Neon (High)'), 210000);
  assert.equal(clampTtlToModel(3060000, 'MODEL_PLACEHOLDER_M402', 'Claude Opus 5.5 (High)'), 3060000, 'Claude keeps its long TTL');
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

test('the tiers reach far enough for explicit 1 h caches', () => {
  assert.ok(TTL_TIERS_MS.includes(900000));
  assert.ok(TTL_TIERS_MS.includes(1800000));
  assert.ok(TTL_TIERS_MS.includes(3600000));
  assert.equal(snapDownToSafeTier(3600000), 3600000);
  assert.equal(snapDownToSafeTier(3000000), 1800000);
  assert.equal(snapDownToSafeTier(1000000), 900000);
  assert.equal(estimateTtlMs({ warmGapMs: 1800000, coldGapMs: 3600000 }), 1800000);
});

test('defaultTtlForModel starts each model from its own plateau', () => {
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_CARBON'), 110000);
  assert.equal(defaultTtlForModel('carbon-1.0-pro'), 110000);
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M532 neon'), 165000);
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M427'), 240000);
  assert.equal(defaultTtlForModel(null), 240000);
  assert.equal(defaultTtlForModel('anything', 450000), 240000, 'Gemini defaults ignore the fallback; only Claude uses it');
  assert.equal(modelKey('  '), 'unknown');
  assert.equal(modelKey(' MODEL_PLACEHOLDER_M532 '), 'MODEL_PLACEHOLDER_M532');
});

test('resolveTtlMs uses the model default until a bucket has observations', () => {
  assert.equal(resolveTtlMs(null, 'MODEL_PLACEHOLDER_M532 neon'), 165000, 'no snapping before we know anything');
  assert.equal(resolveTtlMs({ warmGapMs: null, coldGapMs: null }, 'MODEL_PLACEHOLDER_CARBON'), 110000);
  assert.equal(resolveTtlMs({ warmGapMs: 300000, coldGapMs: null, samples: 2 }, 'MODEL_PLACEHOLDER_CARBON'), 150000, 'the Carbon ceiling still wins');
});

test('on the real machine the enum says nothing, so the label decides the TTL', () => {
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M532', 300000, ''), 240000, 'enum alone carries no carbon/neon');
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M532', 300000, 'Gemini 4 Neon (High)'), 165000);
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M532', 300000, 'gemini 4 carbon (high)'), 110000, 'label matching is case-insensitive');
  assert.equal(resolveTtlMs(null, 'MODEL_PLACEHOLDER_M532', 300000, 'Gemini 4 Neon (High)'), 165000);
  assert.equal(resolveTtlMs(null, 'MODEL_PLACEHOLDER_M532', 300000, 'Gemini 4 Carbon (High)'), 110000);
});
