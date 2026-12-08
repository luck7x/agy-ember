import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import { SCHEDULER_STATE, applyUserReturn, decide, pickActive, tick } from '../src/scheduler.mjs';
import { arm, defaultState, getConversation, saveState } from '../src/state.mjs';
import { listSummaries } from '../src/trajectory.mjs';

const NOW = Date.UTC(2026, 11, 8, 10, 0, 0);
const config = normalizeConfig({});
const cascades = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'cascades.json'), 'utf8'));

function record(overrides = {}) {
  return {
    cascadeId: 'cid-fixture',
    state: SCHEDULER_STATE.WARM,
    status: 'CASCADE_RUN_STATUS_IDLE',
    contextTokens: 200000,
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    expiringAt: new Date(NOW + 20 * 60000 - 45000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    compactAt: null,
    ...overrides,
  };
}

test('a disabled plugin does nothing at all', () => {
  assert.equal(decide({ record: record(), config: { ...config, enabled: false }, nowMs: NOW }).reason, 'disabled');
});

test('no conversation means no decision', () => {
  assert.equal(decide({ record: null, config, nowMs: NOW }).reason, 'no_active_conversation');
});

test('a tripped conversation stays quiet', () => {
  const decision = decide({ record: record({ state: SCHEDULER_STATE.TRIPPED, tripReason: 'cache_miss' }), config, nowMs: NOW });
  assert.equal(decision.action, 'idle');
  assert.match(decision.reason, /tripped:cache_miss/);
});

test('a running conversation is never pinged', () => {
  const decision = decide({ record: record({ status: 'CASCADE_RUN_STATUS_RUNNING' }), config, nowMs: NOW });
  assert.equal(decision.reason, 'conversation_busy');
});

test('the monthly floor trips before anything is spent', () => {
  const decision = decide({ record: record(), config, nowMs: NOW, quotaPercent: 24 });
  assert.equal(decision.action, 'trip');
  assert.equal(decision.reason, 'budget_floor');
});

test('small conversations are not worth a single token', () => {
  const decision = decide({ record: record({ contextTokens: 119999 }), config, nowMs: NOW });
  assert.equal(decision.reason, 'below_warm_min_tokens');
});

test('a closed window hibernates and never compacts on a cold cache', () => {
  const decision = decide({ record: record({ windowEndsAt: new Date(NOW - 1).toISOString() }), config, nowMs: NOW });
  assert.equal(decision.action, 'hibernate');
  assert.equal(decision.reason, 'window_closed');
});

test('the last stretch compacts while the cache is still hot', () => {
  const decision = decide({
    record: record({ contextTokens: 200000, expiringAt: new Date(NOW - 1).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'compact');
  assert.equal(decision.reason, 'window_expiring_hot');
});

test('the same window hibernates when compaction is off', () => {
  const decision = decide({
    record: record({ expiringAt: new Date(NOW - 1).toISOString() }),
    config: { ...config, hotCompactEnabled: false },
    nowMs: NOW,
  });
  assert.equal(decision.action, 'hibernate');
});

test('a context below the compaction threshold is not compacted', () => {
  const decision = decide({
    record: record({ contextTokens: 150000, expiringAt: new Date(NOW - 1).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'hibernate');
  assert.equal(decision.reason, 'window_expiring');
});

test('compaction happens at most once per window', () => {
  const decision = decide({
    record: record({ expiringAt: new Date(NOW - 1).toISOString(), compactAt: new Date(NOW - 300000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'hibernate');
});

test('the cadence is time-first: not due means wait, due means ping', () => {
  const waiting = decide({ record: record({ nextPingAt: new Date(NOW + 42000).toISOString() }), config, nowMs: NOW });
  assert.equal(waiting.action, 'idle');
  assert.equal(waiting.reason, 'not_yet');
  assert.equal(waiting.waitMs, 42000);

  const due = decide({ record: record(), config, nowMs: NOW });
  assert.equal(due.action, 'ping');
  assert.equal(due.reason, 'keep_warm');
});

test('a hibernating conversation is left alone', () => {
  const decision = decide({ record: record({ state: SCHEDULER_STATE.HIBERNATING }), config, nowMs: NOW });
  assert.equal(decision.reason, 'hibernating');
});

test('applyUserReturn restarts the budget window and forgets the compaction', () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-fixture', NOW);
  Object.assign(record, { ttlMs: 300000, compactAt: new Date(NOW - 60000).toISOString(), lastUserInputStepIndex: 0 });

  applyUserReturn({
    state,
    record,
    summary: { status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 12, stepCount: 13 },
    config,
    now: NOW,
  });

  assert.equal(record.state, SCHEDULER_STATE.ACTIVE);
  assert.equal(record.compactAt, null);
  assert.equal(record.lastUserInputStepIndex, 12);
  assert.equal(record.windowEndsAt, new Date(NOW + 45 * 60000).toISOString());
  assert.equal(record.nextPingAt, new Date(NOW + 255000).toISOString());
  assert.equal(state.activeCascadeId, 'cid-fixture');
});

test('pickActive follows the explicit choice, else the newest input', () => {
  const summaries = listSummaries(cascades);
  const explicit = pickActive({ activeCascadeId: 'cid-small' }, summaries);
  assert.equal(explicit.cascadeId, 'cid-small');

  const newest = pickActive({ activeCascadeId: null }, summaries);
  assert.equal(newest.cascadeId, 'cid-running');

  assert.equal(pickActive({}, []), null);
});

test('an unarmed install never touches the language server', async () => {
  const state = defaultState(NOW);
  const forbidden = new Proxy({}, {
    get() { throw new Error('the language server must not be called while unarmed'); },
  });

  const result = await tick({ ls: forbidden, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.action, 'idle');
  assert.equal(result.reason, 'not_armed');
  assert.deepEqual(state.conversations, {});
  assert.ok(result.waitMs >= 15000, 'an unarmed daemon can idle slowly');
});

test('arming on disk is picked up by an already-running daemon', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-arm-'));
  const previous = process.env.EMBER_DATA_DIR;
  process.env.EMBER_DATA_DIR = dir;

  try {
    const state = defaultState(NOW);
    const ls = {
      getUserStatus: async () => ({ userStatus: {} }),
      getAllCascadeTrajectories: async () => ({ trajectorySummaries: {} }),
    };

    const before = await tick({ ls, state, config, now: NOW, audit: false });
    assert.equal(before.reason, 'not_armed');

    const armed = defaultState(NOW);
    arm(armed, NOW);
    saveState(armed);

    const after = await tick({ ls, state, config, now: NOW, audit: false });
    assert.equal(after.reason, 'no_conversations', 'the reloaded state is armed, so the tick proceeds');
    assert.equal(state.armed, true);
  } finally {
    if (previous === undefined) delete process.env.EMBER_DATA_DIR;
    else process.env.EMBER_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
