import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import { budgetPercent, parseUserStatus } from '../src/quota.mjs';
import { SCHEDULER_STATE, applyUserReturn, decide, pickActive, recordPingObservation, startWindow, tick } from '../src/scheduler.mjs';
import { arm, defaultState, getConversation, learnerFor, saveState } from '../src/state.mjs';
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

test('applyUserReturn throws away the cached numbers and does not start the window yet', () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-fixture', NOW);
  Object.assign(record, {
    ttlMs: 300000,
    contextTokens: 40000,
    model: 'MODEL_PLACEHOLDER_OLD',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_OLD' } },
    compactAt: new Date(NOW - 60000).toISOString(),
    windowEndsAt: new Date(NOW + 5 * 60000).toISOString(),
    lastUserInputStepIndex: 0,
  });

  applyUserReturn({
    state,
    record,
    summary: { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 12, stepCount: 13 },
    config,
    now: NOW,
  });

  assert.equal(record.state, SCHEDULER_STATE.ACTIVE);
  assert.equal(record.compactAt, null);
  assert.equal(record.lastUserInputStepIndex, 12);
  assert.equal(record.activityPending, true, 'the idle clock waits for the agent to settle');
  assert.equal(record.contextTokens, null, 'a grown conversation must be re-measured');
  assert.equal(record.model, null, 'the user may have switched models mid-conversation');
  assert.equal(record.cascadeConfig, null);
  assert.equal(record.windowEndsAt, new Date(NOW + 5 * 60000).toISOString(), 'the old window is not extended by a user message');
  assert.equal(state.activeCascadeId, 'cid-fixture');
});

test('startWindow starts the clock from now and uses the per-model TTL', () => {
  const neon = { cascadeId: 'a', model: 'MODEL_PLACEHOLDER_M532 neon' };
  startWindow({ record: neon, config, learner: null, now: NOW });
  assert.equal(neon.ttlMs, 204000, 'neon starts from its own default, not the generic 300 s');
  assert.equal(neon.pingIntervalMs, Math.round(204000 * 0.85));
  assert.equal(neon.windowEndsAt, new Date(NOW + 45 * 60000).toISOString());
  assert.equal(neon.nextPingAt, new Date(NOW + Math.round(204000 * 0.85)).toISOString());

  const carbon = { cascadeId: 'b', model: 'carbon-1.0' };
  startWindow({ record: carbon, config, learner: null, now: NOW });
  assert.equal(carbon.ttlMs, 120000);

  const unknown = { cascadeId: 'c', model: 'MODEL_PLACEHOLDER_M427' };
  startWindow({ record: unknown, config, learner: null, now: NOW });
  assert.equal(unknown.ttlMs, config.ttlFallbackMs);

  const learned = { cascadeId: 'd', model: 'MODEL_PLACEHOLDER_M532 neon' };
  startWindow({ record: learned, config, learner: { warmGapMs: 300000, coldGapMs: 600000, samples: 4 }, now: NOW });
  assert.equal(learned.ttlMs, 420000, 'a measured bucket beats the model default');
});

test('recordPingObservation keeps each model in its own bucket', () => {
  const state = defaultState(NOW);

  recordPingObservation(state, 'MODEL_PLACEHOLDER_CARBON', {
    gapMs: 100000,
    usage: { inputTokens: '10', cacheReadTokens: '9999' },
    config,
  });

  const neon = recordPingObservation(state, 'MODEL_PLACEHOLDER_M532 neon', {
    gapMs: 200000,
    usage: { inputTokens: '5000' },
    config,
  });

  assert.equal(state.learners['MODEL_PLACEHOLDER_CARBON'].warmGapMs, 100000, 'carbon keeps its own warm bound');
  assert.equal(state.learners['MODEL_PLACEHOLDER_M532 neon'].coldGapMs, 200000, 'a neon miss does not touch carbon');
  assert.equal(learnerFor(state, 'MODEL_PLACEHOLDER_CARBON').coldGapMs, null);
  assert.equal(neon.learner.samples, 1);
});

test('pickActive follows the newest message unless a pin says otherwise', () => {
  const summaries = listSummaries(cascades);

  const newest = pickActive({}, summaries);
  assert.equal(newest.cascadeId, 'cid-running', 'no pin → the most recent user message wins');

  const pinned = pickActive({ pinnedCascadeId: 'cid-small' }, summaries);
  assert.equal(pinned.cascadeId, 'cid-small', 'an explicit pin wins');

  const stalePin = pickActive({ pinnedCascadeId: 'deleted', activeCascadeId: 'cid-fixture' }, summaries);
  assert.equal(stalePin.cascadeId, 'cid-running', 'a pin to a gone conversation falls back to the newest');

  const notLocked = pickActive({ activeCascadeId: 'cid-small' }, summaries);
  assert.equal(notLocked.cascadeId, 'cid-running', 'activeCascadeId never locks the choice');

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

const trajectoryFixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'trajectory.json'), 'utf8'));

function summaryOf(overrides = {}) {
  return {
    summary: 'Fixture',
    stepCount: 13,
    status: 'CASCADE_RUN_STATUS_IDLE',
    lastUserInputStepIndex: 12,
    lastUserInputTime: '2026-12-08T08:00:00.000Z',
    ...overrides,
  };
}

function settleLs({ summary = summaryOf(), steps, generatorMetadata }) {
  const calls = [];
  return {
    calls,
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': summary } }; },
    async getTrajectorySteps(cid, offset) { calls.push(`steps:${offset}`); return { steps }; },
    async getGeneratorMetadata(cid, offset) { calls.push(`gm:${offset}`); return { generatorMetadata }; },
  };
}

const settleSteps = [
  {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    metadata: { createdAt: '2026-12-08T08:00:00.000Z' },
    userInput: { items: [{ text: 'go on' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } } },
  },
  {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    metadata: { createdAt: '2026-12-08T08:00:02.000Z', modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '1000' } },
  },
];

const settleGenerator = [
  {
    stepIndices: [12],
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M535',
      usage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '1000' },
      chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 191234, maxContextTokens: 512000 } },
    },
  },
];

test('a settled agent starts the idle clock from now and re-reads context, model and config', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 40000,
    model: 'MODEL_PLACEHOLDER_OLD',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_OLD' } },
    state: SCHEDULER_STATE.WARM,
    activityPending: true,
    windowEndsAt: new Date(NOW - 60000).toISOString(),
    expiringAt: new Date(NOW - 120000).toISOString(),
    nextPingAt: new Date(NOW - 30000).toISOString(),
  });

  const ls = settleLs({ steps: settleSteps, generatorMetadata: settleGenerator });
  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'settled');
  assert.equal(record.contextTokens, 191234, 'the grown context is measured again');
  assert.equal(record.model, 'MODEL_PLACEHOLDER_M535', 'a mid-conversation model switch is picked up');
  assert.deepEqual(record.cascadeConfig, { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } });
  assert.equal(record.stepCount, 13);
  assert.equal(record.activityPending, false);
  assert.equal(record.state, SCHEDULER_STATE.WARM);
  assert.equal(record.windowEndsAt, new Date(NOW + 45 * 60000).toISOString(), 'the window starts at settle time');
  assert.ok(ls.calls.some((call) => call.startsWith('steps:')), 'refreshed from the cheap tail, not a full attach');
});

test('tick accepts a clock function, not just a timestamp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-clock-'));
  const previous = process.env.EMBER_DATA_DIR;
  process.env.EMBER_DATA_DIR = dir;

  try {
    const state = defaultState(NOW);
    arm(state, NOW);
    const ls = {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() { return { trajectorySummaries: {} }; },
    };

    const result = await tick({ ls, state, config, now: () => NOW, save: true, audit: false, reload: false });
    assert.equal(result.reason, 'no_conversations');

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T/, 'timestamps stay valid ISO when the clock is a function');
  } finally {
    if (previous === undefined) delete process.env.EMBER_DATA_DIR;
    else process.env.EMBER_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a running agent never starts the idle clock', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  const windowEndsAt = new Date(NOW + 20 * 60000).toISOString();
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 200000,
    model: 'MODEL_PLACEHOLDER_M532',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    state: SCHEDULER_STATE.WARM,
    activityPending: false,
    windowEndsAt,
  });

  const ls = settleLs({
    summary: summaryOf({ status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 20 }),
    steps: settleSteps,
    generatorMetadata: settleGenerator,
  });
  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'conversation_busy');
  assert.equal(record.activityPending, true, 'settle is still pending');
  assert.equal(record.windowEndsAt, windowEndsAt, 'the window is untouched while the agent works');
  assert.deepEqual(ls.calls, [], 'no tail reads while running either');
});

test('the handoff is written before the compaction runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-compact-'));
  const previous = process.env.EMBER_DATA_DIR;
  process.env.EMBER_DATA_DIR = dir;

  try {
    const state = defaultState(NOW);
    arm(state, NOW);
    const record = getConversation(state, 'cid-c', NOW);
    Object.assign(record, {
      model: 'MODEL_PLACEHOLDER_M532',
      contextTokens: 200000,
      stepCount: 40,
      generatorCount: 6,
      lastUserInputStepIndex: 12,
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
      state: SCHEDULER_STATE.WARM,
      activityPending: false,
      compactAt: null,
      windowEndsAt: new Date(NOW + 60000).toISOString(),
      expiringAt: new Date(NOW - 1000).toISOString(),
      nextPingAt: new Date(NOW - 1000).toISOString(),
    });

    const calls = [];
    const ls = {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() {
        return { trajectorySummaries: { 'cid-c': summaryOf({ stepCount: 40 }) } };
      },
      async getCascadeTrajectory() { calls.push('handoff-read'); return trajectoryFixture; },
      async getTrajectorySteps() { calls.push('compact-poll'); return { steps: [{ type: 'CORTEX_STEP_TYPE_CHECKPOINT' }] }; },
      async sendUserCascadeMessage() { calls.push('compact-send'); },
    };

    const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

    assert.equal(result.action, 'compact');
    assert.equal(result.reason, 'compacted');
    assert.ok(calls.indexOf('handoff-read') < calls.indexOf('compact-send'), `order was ${calls.join(' then ')}`);

    const payload = JSON.parse(fs.readFileSync(path.join(dir, 'handoff', 'cid-c.json'), 'utf8'));
    assert.equal(payload.reason, 'pre-compact');
    assert.ok(payload.files.length > 0, 'the pre-compaction file anchors are captured');
  } finally {
    if (previous === undefined) delete process.env.EMBER_DATA_DIR;
    else process.env.EMBER_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const userStatusFixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'userstatus.json'), 'utf8'));
const realQuota = parseUserStatus(userStatusFixture);

test('the legacy 1% plan placeholder no longer trips the guard', () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-real', NOW);
  Object.assign(record, {
    contextTokens: 229944,
    model: 'MODEL_PLACEHOLDER_M532',
    state: SCHEDULER_STATE.WARM,
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    expiringAt: new Date(NOW + 19 * 60000).toISOString(),
    nextPingAt: new Date(NOW + 1000).toISOString(),
  });

  const legacy = budgetPercent(realQuota);
  const real = budgetPercent(realQuota, 'MODEL_PLACEHOLDER_M532');
  assert.equal(realQuota.promptPercent, 1);
  assert.ok(Math.abs(real - 63.41683) < 1e-9);

  assert.notEqual(decide({ record, config, nowMs: NOW, quotaPercent: real }).action, 'trip');
  assert.equal(decide({ record, config, nowMs: NOW, quotaPercent: realQuota.promptPercent }).action, 'trip', 'the legacy 1% reading would still trip — that is the bug being fixed');
});

test('settle resolves the human model label, its real budget and a label-based TTL', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 40000,
    model: 'MODEL_PLACEHOLDER_OLD',
    modelLabel: null,
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_OLD' } },
    state: SCHEDULER_STATE.WARM,
    activityPending: true,
    windowEndsAt: new Date(NOW - 60000).toISOString(),
    expiringAt: new Date(NOW - 120000).toISOString(),
    nextPingAt: new Date(NOW - 30000).toISOString(),
  });

  const ls = settleLs({ steps: settleSteps, generatorMetadata: settleGenerator });
  ls.getUserStatus = async () => userStatusFixture;

  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'settled');
  assert.equal(record.model, 'MODEL_PLACEHOLDER_M535');
  assert.equal(record.modelLabel, 'Gemini 4 Neon (XHigh)', 'the enum is mapped to the readable label');
  assert.equal(record.ttlMs, 204000, 'Neon starts at 204 s because the label says Neon');
  assert.ok(Math.abs(record.budgetPercent - 81.23456) < 1e-9, 'budget comes from this model, not the legacy 1%');
  assert.equal(record.generatorCount, 2);
});

test('a Carbon label wins over the enum when seeding the TTL', () => {
  const record = { cascadeId: 'cid-carbon', model: 'MODEL_PLACEHOLDER_M532', modelLabel: 'Gemini 4 Carbon (High)' };
  startWindow({ record, config, learner: null, now: NOW });
  assert.equal(record.ttlMs, 120000);
  assert.equal(record.pingIntervalMs, Math.round(120000 * 0.85));
});

test('a tripped guard survives a new user turn and a settle', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 11,
    contextTokens: 200000,
    model: 'MODEL_PLACEHOLDER_M532',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    state: SCHEDULER_STATE.TRIPPED,
    tripReason: 'cache_miss',
    activityPending: false,
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    expiringAt: new Date(NOW + 19 * 60000).toISOString(),
    nextPingAt: new Date(NOW + 1000).toISOString(),
  });

  const ls = settleLs({
    summary: summaryOf({ stepCount: 13, lastUserInputStepIndex: 12 }),
    steps: settleSteps,
    generatorMetadata: settleGenerator,
  });

  const returned = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(returned.reason, 'user_returned');
  assert.equal(record.state, SCHEDULER_STATE.TRIPPED, 'the user message does not clear the breaker');
  assert.equal(record.tripReason, 'cache_miss');

  const settled = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(settled.reason, 'settled');
  assert.equal(record.state, SCHEDULER_STATE.TRIPPED, 'settling does not clear the breaker either');
  assert.equal(record.tripReason, 'cache_miss');

  const afterwards = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(afterwards.action, 'idle');
  assert.match(afterwards.reason, /tripped:cache_miss/);
});
