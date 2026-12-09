import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULTS, configFromEnv, mergeConfig, normalizeConfig, parseMinutes } from '../src/config.mjs';

test('defaults match the agreed policy', () => {
  assert.equal(DEFAULTS.targetWarmMinutes, 45);
  assert.equal(DEFAULTS.warmMinTokens, 120000);
  assert.equal(DEFAULTS.hotCompactEnabled, true);
  assert.equal(DEFAULTS.hotCompactMinTokens, 180000);
  assert.equal(DEFAULTS.maxConcurrentSessions, 0, '0 = no limit');
  assert.equal(DEFAULTS.minQuotaPercent, 25);
  assert.equal(DEFAULTS.quotaSettleMs, 25000);
});

test('normalizeConfig keeps valid values and clamps the rest', () => {
  const config = normalizeConfig({ targetWarmMinutes: 999, warmMinTokens: -5, minQuotaPercent: 300, pingText: '   ' });
  assert.equal(config.targetWarmMinutes, 999, 'a value inside the range is kept as-is');
  assert.equal(config.warmMinTokens, 0);
  assert.equal(config.minQuotaPercent, 100);
  assert.equal(config.pingText, DEFAULTS.pingText);
  assert.equal(normalizeConfig({ targetWarmMinutes: 5000 }).targetWarmMinutes, 1440);
  assert.equal(normalizeConfig({ targetWarmMinutes: 0 }).targetWarmMinutes, 1);
});

test('normalizeConfig drops unknown keys', () => {
  const config = normalizeConfig({ nope: 1, enabled: false });
  assert.equal(config.enabled, false);
  assert.equal('nope' in config, false);
});

test('normalizeConfig coerces numeric strings and booleans', () => {
  const config = normalizeConfig({ targetWarmMinutes: '30', hotCompactEnabled: 'true', warmMinTokens: '90000' });
  assert.equal(config.targetWarmMinutes, 30);
  assert.equal(config.warmMinTokens, 90000);
  assert.equal(config.hotCompactEnabled, true, 'only real booleans are trusted');
});

test('parseMinutes understands the shapes a user types', () => {
  assert.equal(parseMinutes('45'), 45);
  assert.equal(parseMinutes('45m'), 45);
  assert.equal(parseMinutes('90min'), 90);
  assert.equal(parseMinutes('2h'), 120);
  assert.equal(parseMinutes(' 1.5h '), 90);
  assert.equal(parseMinutes(30), 30);
  assert.equal(parseMinutes('later'), null);
  assert.equal(parseMinutes(null), null);
});

test('mergeConfig re-validates the merged result', () => {
  const merged = mergeConfig(DEFAULTS, { targetWarmMinutes: 12, minQuotaPercent: '40' });
  assert.equal(merged.targetWarmMinutes, 12);
  assert.equal(merged.minQuotaPercent, 40);
  assert.equal(merged.warmMinTokens, DEFAULTS.warmMinTokens);
});

test('configFromEnv only reports what the environment actually sets', () => {
  assert.deepEqual(configFromEnv({}), {}, 'an empty environment must not shadow the file config');
  assert.deepEqual(configFromEnv({ EMBER_TARGET_WARM_MINUTES: '12' }), { targetWarmMinutes: 12 });
  assert.deepEqual(configFromEnv({ EMBER_HOT_COMPACT: 'false' }), { hotCompactEnabled: false });

  const fileConfig = normalizeConfig({ targetWarmMinutes: 30, minQuotaPercent: 40 });
  const merged = mergeConfig(fileConfig, configFromEnv({ EMBER_TARGET_WARM_MINUTES: '12' }));
  assert.equal(merged.targetWarmMinutes, 12, 'env wins where it is set');
  assert.equal(merged.minQuotaPercent, 40, 'file config survives where env is silent');
});
