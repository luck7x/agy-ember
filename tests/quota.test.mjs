import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  budgetPercent, formatQuota, isSettled, marginalRatio, modelQuota, parseUserStatus, sampleSettled,
} from '../src/quota.mjs';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'userstatus.json'), 'utf8'));

test('parseUserStatus reads the settled plan credits and every model quota', () => {
  const parsed = parseUserStatus(fixture);
  assert.equal(parsed.planName, 'Pro');
  assert.equal(parsed.availablePromptCredits, 25000);
  assert.equal(parsed.monthlyPromptCredits, 50000);
  assert.equal(parsed.promptPercent, 50);
  assert.equal(parsed.models.length, 2);
  assert.equal(parsed.models[0].model, 'MODEL_PLACEHOLDER_M532');
  assert.equal(parsed.models[0].remainingFraction, 0.6341683);
  assert.equal(parsed.models[0].resetTime, '2026-12-08T11:54:59Z');
});

test('parseUserStatus tolerates a bare payload and missing fields', () => {
  const parsed = parseUserStatus({});
  assert.equal(parsed.availablePromptCredits, null);
  assert.equal(parsed.promptPercent, null);
  assert.deepEqual(parsed.models, []);
  assert.equal(budgetPercent(parsed), null);
});

test('modelQuota matches by model id, not by label', () => {
  const parsed = parseUserStatus(fixture);
  assert.equal(modelQuota(parsed, 'MODEL_PLACEHOLDER_M427').label, 'Claude Sonnet 4.5 (Thinking)');
  assert.equal(modelQuota(parsed, 'gemini-4-neon-high').model, 'MODEL_PLACEHOLDER_M532');
  assert.equal(modelQuota(parsed, 'MODEL_PLACEHOLDER_NOPE'), null);
  assert.equal(modelQuota(parsed, null), null);
});

test('marginalRatio is (before - after) / before', () => {
  assert.ok(Math.abs(marginalRatio(0.64, 0.63) - 0.015625) < 1e-12);
  assert.equal(marginalRatio(0, 0), null);
  assert.equal(marginalRatio(null, 1), null);
});

test('isSettled needs two agreeing reads', () => {
  assert.equal(isSettled(0.5, 0.5), true);
  assert.equal(isSettled(0.5, 0.5000001), false);
  assert.equal(isSettled(null, 0.5), false);
});

test('sampleSettled waits for a stable value instead of spiking', async () => {
  const readings = [0.64, 0.62, 0.62, 0.62];
  let index = 0;
  const result = await sampleSettled(async () => readings[Math.min(index++, readings.length - 1)], {
    settleMs: 1,
    confirmations: 2,
    sleep: async () => {},
  });
  assert.equal(result.settled, true);
  assert.equal(result.value, 0.62);
  assert.equal(result.reads, 3);
});

test('sampleSettled reports honestly when it never stabilises', async () => {
  let index = 0;
  const result = await sampleSettled(async () => { index += 1; return index / 100; }, {
    settleMs: 1,
    confirmations: 2,
    attempts: 3,
    sleep: async () => {},
  });
  assert.equal(result.settled, false);
  assert.equal(result.reads, 3);
});

test('formatQuota stays one line', () => {
  assert.match(formatQuota(parseUserStatus(fixture)), /^quota: prompt 50\.0% · flow 0\.1%$/);
  assert.equal(formatQuota(null), 'quota: unavailable');
});
