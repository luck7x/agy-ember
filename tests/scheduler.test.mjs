import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import { relayPath, writeJsonAtomic } from '../src/paths.mjs';
import { budgetPercent, parseUserStatus } from '../src/quota.mjs';
import { SCHEDULER_STATE, applyUserReturn, attachConversation, decide, executeRelayCompactAndResume, handleSettledRelay, pickActive, pingAnchorGapMs, recordPingObservation, refreshConversation, runCompact, selectPool, startWindow, tick } from '../src/scheduler.mjs';
import { arm, defaultState, getConversation, learnerFor, saveState, setLearner } from '../src/state.mjs';
import { RELAY_CONTINUE_TEXT, STEP, cascadeConfigFor, listSummaries } from '../src/trajectory.mjs';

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

test('the last hot slot compacts while the cache is still warm', () => {
  const decision = decide({
    record: record({ contextTokens: 200000, windowEndsAt: new Date(NOW + 60000).toISOString(), lastValidPingAt: new Date(NOW - 30000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'compact');
  assert.equal(decision.reason, 'last_hot_slot');
});

test('with compaction off the same slot keeps pinging until the window closes', () => {
  const slot = decide({
    record: record({ windowEndsAt: new Date(NOW + 60000).toISOString() }),
    config: { ...config, hotCompactEnabled: false },
    nowMs: NOW,
  });
  assert.equal(slot.action, 'ping', 'no compaction means keep warming to the end');
  const closed = decide({
    record: record({ windowEndsAt: new Date(NOW - 1).toISOString() }),
    config: { ...config, hotCompactEnabled: false },
    nowMs: NOW,
  });
  assert.equal(closed.action, 'hibernate');
  assert.equal(closed.action, 'hibernate');
});

test('a context below the compaction threshold is not compacted', () => {
  const decision = decide({
    record: record({ contextTokens: 150000, windowEndsAt: new Date(NOW + 60000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'ping', 'too small to be worth a compaction');
});

test('compaction happens at most once per window', () => {
  const decision = decide({
    record: record({ windowEndsAt: new Date(NOW + 60000).toISOString(), compactAt: new Date(NOW - 300000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'ping', 'already compacted in this window');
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

test('applyUserReturn drops stale numbers but keeps the full config it already had', () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-fixture', NOW);
  const fullConfig = {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_OLD',
      thinkingLevel: 'THINKING_LEVEL_HIGH',
      conversationalConfig: { temperature: 0.2 },
    },
  };
  Object.assign(record, {
    ttlMs: 300000,
    contextTokens: 40000,
    model: 'MODEL_PLACEHOLDER_OLD',
    cascadeConfig: fullConfig,
    compactAt: new Date(NOW - 60000).toISOString(),
    windowEndsAt: new Date(NOW + 5 * 60000).toISOString(),
    lastUserInputStepIndex: 0,
    lastUserInputTime: new Date(NOW - 45000).toISOString(),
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
  assert.equal(record.model, 'MODEL_PLACEHOLDER_OLD', 'the model stays until the tail proves otherwise');
  assert.deepEqual(record.cascadeConfig, fullConfig, 'the full user config is never downgraded to a bare planModel');
  assert.equal(record.turnGapMs, 45000, 'the gap between the two user messages is measured');
  assert.equal(record.windowEndsAt, new Date(NOW + 5 * 60000).toISOString(), 'the old window is not extended by a user message');
  assert.equal(state.activeCascadeId, 'cid-fixture');
});

test('a cache_miss trip clears itself when the user speaks again', () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-fixture', NOW);
  Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: 'cache_miss' });

  applyUserReturn({
    state,
    record,
    summary: { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 5, stepCount: 6 },
    config,
    now: NOW,
  });

  assert.equal(record.state, SCHEDULER_STATE.ACTIVE);
  assert.equal(record.tripReason, null);
});

test('startWindow starts the clock from now and uses the per-model TTL', () => {
  const neon = { cascadeId: 'a', model: 'MODEL_PLACEHOLDER_M532 neon' };
  startWindow({ record: neon, config, learner: null, now: NOW });
  assert.equal(neon.ttlMs, 165000, 'neon starts from its own default (2.75 min)');
  assert.equal(neon.pingIntervalMs, Math.round(165000 * 0.85));
  assert.equal(neon.windowEndsAt, new Date(NOW + 45 * 60000).toISOString());
  assert.equal(neon.nextPingAt, new Date(NOW + Math.round(165000 * 0.85)).toISOString());

  const carbon = { cascadeId: 'b', model: 'carbon-1.0' };
  startWindow({ record: carbon, config, learner: null, now: NOW });
  assert.equal(carbon.ttlMs, 110000);

  const unknown = { cascadeId: 'c', model: 'MODEL_PLACEHOLDER_M427' };
  startWindow({ record: unknown, config, learner: null, now: NOW });
  assert.equal(unknown.ttlMs, config.ttlFallbackMs);

  const learned = { cascadeId: 'd', model: 'MODEL_PLACEHOLDER_M532 neon' };
  startWindow({ record: learned, config, learner: { warmGapMs: 300000, coldGapMs: 600000, samples: 4 }, now: NOW });
  assert.equal(learned.ttlMs, 190000, 'a measured bucket wins, but Neon is capped at 190 s');

  const polluted = { cascadeId: 'e', model: 'MODEL_PLACEHOLDER_M532 neon' };
  startWindow({ record: polluted, config, learner: { warmGapMs: 47262210, coldGapMs: null, samples: 5 }, now: NOW });
  assert.equal(polluted.ttlMs, 190000, 'the polluted sample can never produce a huge interval');
  assert.equal(polluted.pingIntervalMs, Math.round(190000 * 0.85));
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
  assert.equal(state.learners['MODEL_PLACEHOLDER_M532 neon'].coldGapMs, 190000, 'a neon miss does not touch carbon');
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
    lastUserInputTime: new Date(NOW - 60000).toISOString(),
    ...overrides,
  };
}

function settleLs({ summary = summaryOf(), steps, generatorMetadata }) {
  const calls = [];
  return {
    calls,
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': summary } }; },
    // Honour the offset like the real server: return everything from `offset` to the end.
    async getTrajectorySteps(cid, offset) {
      calls.push(`steps:${offset}`);
      return { steps: steps.slice(Math.max(0, offset)) };
    },
    async getGeneratorMetadata(cid, offset) { calls.push(`gm:${offset}`); return { generatorMetadata }; },
  };
}

/** A 13-step conversation whose newest user turn (index 11) and answer (index 12) matter. */
function fullTrail(userConfig = { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } }) {
  const filler = Array.from({ length: 11 }, () => ({ type: 'CORTEX_STEP_TYPE_GENERIC' }));
  return [
    ...filler,
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      metadata: { createdAt: '2026-12-08T09:59:00.000Z' },
      userInput: { items: [{ text: 'go on' }], userConfig },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      metadata: { createdAt: '2026-12-08T10:00:00.000Z', modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '1000' } },
    },
  ];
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

  const ls = settleLs({ steps: fullTrail(), generatorMetadata: settleGenerator });
  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'settled');
  assert.equal(record.contextTokens, 1000, 'the real request size (in + cached) replaces the estimate');
  assert.equal(record.contextSource, 'usage');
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
    steps: fullTrail(),
    generatorMetadata: settleGenerator,
  });
  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'conversation_busy');
  assert.equal(record.activityPending, true, 'settle is still pending');
  assert.equal(record.windowEndsAt, windowEndsAt, 'the window is untouched while the agent works');
  assert.ok(ls.calls.some((call) => call.startsWith('steps:')), 'a running conversation still measures its live context');
  assert.equal(record.contextTokens, 1000, 'the live K is read from the tail, not left blank');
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
      lastTouchAt: new Date(NOW - 30000).toISOString(),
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

  const ls = settleLs({ steps: fullTrail(), generatorMetadata: settleGenerator });
  ls.getUserStatus = async () => userStatusFixture;

  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'settled');
  assert.equal(record.model, 'MODEL_PLACEHOLDER_M535');
  assert.equal(record.modelLabel, 'Gemini 4 Neon (XHigh)', 'the enum is mapped to the readable label');
  assert.equal(record.ttlMs, 165000, 'Neon starts at 165 s because the label says Neon');
  assert.ok(Math.abs(record.budgetPercent - 81.23456) < 1e-9, 'budget comes from this model, not the legacy 1%');
  assert.equal(record.generatorCount, 2);
});

test('a Carbon label wins over the enum when seeding the TTL', () => {
  const record = { cascadeId: 'cid-carbon', model: 'MODEL_PLACEHOLDER_M532', modelLabel: 'Gemini 4 Carbon (High)' };
  startWindow({ record, config, learner: null, now: NOW });
  assert.equal(record.ttlMs, 110000);
  assert.equal(record.pingIntervalMs, Math.round(110000 * 0.85));
});

test('a user turn clears the old marginal-cost trip and pending quota sample', async () => {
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
    tripReason: 'marginal_cost',
    pendingQuotaCheck: { beforeFraction: 0.43 },
    activityPending: false,
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    expiringAt: new Date(NOW + 19 * 60000).toISOString(),
    nextPingAt: new Date(NOW + 1000).toISOString(),
  });

  const ls = settleLs({
    summary: summaryOf({ stepCount: 13, lastUserInputStepIndex: 12 }),
    steps: fullTrail(),
    generatorMetadata: settleGenerator,
  });

  const returned = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(returned.reason, 'user_returned');
  assert.equal(record.state, SCHEDULER_STATE.ACTIVE);
  assert.equal(record.tripReason, null);
  assert.equal(record.pendingQuotaCheck, null);

  const settled = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(settled.reason, 'settled');
  assert.equal(record.state, SCHEDULER_STATE.WARM);
  assert.equal(record.tripReason, null);
});

// ---------------------------------------------------------------------------------------------
// v1.1.2
// ---------------------------------------------------------------------------------------------

function fakeTailLs(steps) {
  return {
    async getTrajectorySteps(cid, offset) { return { steps: steps.slice(Math.max(0, offset)) }; },
    async getGeneratorMetadata() { return { generatorMetadata: [] }; },
  };
}

function trailWithUserConfig(userConfig, { model = 'MODEL_PLACEHOLDER_M427' } = {}) {
  const filler = Array.from({ length: 11 }, () => ({ type: 'CORTEX_STEP_TYPE_GENERIC' }));
  return [
    ...filler,
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      metadata: { createdAt: new Date(NOW - 30000).toISOString() },
      userInput: { items: [{ text: 'hi' }], userConfig },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      metadata: { createdAt: new Date(NOW).toISOString(), modelUsage: { model, inputTokens: '300', cacheReadTokens: '300000' } },
    },
  ];
}

test('refreshConversation reaches back far enough to include the newest USER_INPUT', async () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-x', NOW);
  const fullConfig = { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427', thinkingLevel: 'THINKING_LEVEL_HIGH' }, conversational: { temperature: 0.2 } };
  Object.assign(record, { stepCount: 12, lastUserInputStepIndex: 12, model: 'MODEL_PLACEHOLDER_M427' });

  const ls = fakeTailLs(trailWithUserConfig(fullConfig));
  const result = await refreshConversation({ ls, record, now: NOW });

  assert.equal(result.steps.length, 9, 'offset 4 → 9 tail steps, not just the last one');
  assert.deepEqual(record.cascadeConfig, fullConfig, 'the whole userConfig is kept, including the thinking tier');
  assert.equal(record.stepCount, 13);
});

test('cascadeConfigFor deep-copies every userConfig field', () => {
  const config = { plannerConfig: { planModel: 'M', thinkingLevel: 'HIGH' }, extra: { nested: [1, 2] } };
  const copy = cascadeConfigFor({ steps: [{ userInput: { userConfig: config } }] });
  assert.deepEqual(copy, config);
  assert.notEqual(copy, config, 'a copy, so nothing can mutate the source');
});

test('refreshConversation never downgrades a full config when the tail has no userConfig', async () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-y', NOW);
  const fullConfig = { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427', thinkingLevel: 'THINKING_LEVEL_HIGH' } };
  Object.assign(record, { stepCount: 12, lastUserInputStepIndex: 12, model: 'MODEL_PLACEHOLDER_M427', cascadeConfig: fullConfig });

  const trail = trailWithUserConfig(null);
  await refreshConversation({ ls: fakeTailLs(trail), record, now: NOW });
  assert.deepEqual(record.cascadeConfig, fullConfig, 'no userConfig + same model → keep what we had');
});

test('refreshConversation rebuilds the config when the model actually changed', async () => {
  const state = defaultState(NOW);
  const record = getConversation(state, 'cid-z', NOW);
  Object.assign(record, {
    stepCount: 12,
    lastUserInputStepIndex: 12,
    model: 'MODEL_PLACEHOLDER_M427',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427', thinkingLevel: 'HIGH' } },
  });

  await refreshConversation({
    ls: fakeTailLs(trailWithUserConfig(null, { model: 'MODEL_PLACEHOLDER_M535' })),
    record,
    now: NOW,
  });
  assert.equal(record.model, 'MODEL_PLACEHOLDER_M535');
  assert.deepEqual(record.cascadeConfig, { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } });
});

test('the first ping measures against the newest cache touch, not a fake 300 s gap', () => {
  assert.equal(pingAnchorGapMs({ lastPingAt: null, settledAt: new Date(NOW - 45000).toISOString(), lastSeenAt: new Date(NOW - 900000).toISOString() }, NOW), 45000);
  assert.equal(pingAnchorGapMs({ lastValidPingAt: new Date(NOW - 120000).toISOString(), settledAt: new Date(NOW - 45000).toISOString() }, NOW), 45000, 'the newest touch wins over the older ping');
  assert.equal(pingAnchorGapMs({ lastValidPingAt: new Date(NOW - 30000).toISOString(), settledAt: new Date(NOW - 120000).toISOString() }, NOW), 30000, 'a valid ping counts as a touch');
  assert.equal(pingAnchorGapMs({}, NOW), 0);
});

test('a ping after yesterday plus a busy morning measures minutes, not hours', () => {
  // Measured bug: lastPingAt yesterday, settled 3 minutes ago → the old code produced 47,262,210 ms.
  const gap = pingAnchorGapMs({
    lastPingAt: new Date(NOW - 13 * 3600000).toISOString(),
    settledAt: new Date(NOW - 3 * 60000).toISOString(),
    lastResponseAt: new Date(NOW - 3 * 60000).toISOString(),
  }, NOW);
  assert.equal(gap, 180000);
});

test('a cold miss can never raise a model TTL above its default', () => {
  const state = defaultState(NOW);
  const observation = recordPingObservation(state, 'MODEL_PLACEHOLDER_M427', {
    gapMs: 300000,
    usage: { inputTokens: '300699' },
    config,
    label: 'Gemini 4 Carbon (High)',
  });
  assert.equal(observation.ttlMs, 110000, 'Carbon default is 1.8m; a 300 s miss must not inflate it');
  assert.ok(observation.ttlMs <= 110000);
});

test('a warm hit may still raise the estimate above the default', () => {
  const state = defaultState(NOW);
  const observation = recordPingObservation(state, 'MODEL_PLACEHOLDER_M427', {
    gapMs: 300000,
    usage: { inputTokens: '300', cacheReadTokens: '300000' },
    config,
    label: 'Gemini 4 Carbon (High)',
  });
  assert.ok(observation.ttlMs >= 110000);
});

test('an account switch clears the invalid trips and waits for the user to warm up', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  state.accountHash = 'aaaaaaaaaaaa';
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 200000,
    model: 'MODEL_PLACEHOLDER_M427',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427' } },
    state: SCHEDULER_STATE.TRIPPED,
    tripReason: 'cache_miss',
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
  });

  const ls = {
    async getUserStatus() {
      return { userStatus: { email: 'new-account@example.invalid', planStatus: {}, cascadeModelConfigData: { clientModelConfigs: [] } } };
    },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': summaryOf({ stepCount: 12 }) } }; },
    async getTrajectorySteps() { return { steps: [] }; },
    async getGeneratorMetadata() { return { generatorMetadata: [] }; },
  };

  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(result.reason, 'awaiting_account_warm');
  assert.equal(record.state, SCHEDULER_STATE.ACTIVE, 'the cache_miss trip is cleared');
  assert.equal(record.tripReason, null);
  assert.equal(record.awaitingAccountWarm, true);
  assert.notEqual(state.accountHash, 'aaaaaaaaaaaa');
  assert.match(state.accountHash, /^[0-9a-f]{12}$/);

  // The user speaks → awaiting clears and normal warming resumes.
  applyUserReturn({
    state,
    record,
    summary: { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 13, stepCount: 14 },
    config,
    now: NOW,
  });
  assert.equal(record.awaitingAccountWarm, false);
  assert.equal(record.settledAfterAccountSwitch, true);
});

test('budget_floor clears itself once the real budget is back above the floor', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 200000,
    model: 'MODEL_PLACEHOLDER_M427',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427' } },
    state: SCHEDULER_STATE.TRIPPED,
    tripReason: 'budget_floor',
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    expiringAt: new Date(NOW + 19 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
  });

  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'same@example.invalid',
          planStatus: {},
          cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Carbon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M427' }, quotaInfo: { remainingFraction: 0.9 } }] },
        },
      };
    },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': summaryOf({ stepCount: 12 }) } }; },
  };
  state.accountHash = 'aaaaaaaaaaaa';

  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.notEqual(record.state, SCHEDULER_STATE.TRIPPED, 'a recovered budget releases the trip on its own');
  assert.equal(record.tripReason, null);
  assert.notEqual(result.reason, 'tripped:budget_floor');
});

test('a stale cache_miss trip clears at settle when the user turn was cached', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 200000,
    model: 'MODEL_PLACEHOLDER_M427',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427' } },
    state: SCHEDULER_STATE.TRIPPED,
    tripReason: 'cache_miss',
    activityPending: true,
    turnGapMs: 60000,
  });

  const ls = settleLs({ steps: fullTrail(), generatorMetadata: settleGenerator });
  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });

  assert.equal(result.reason, 'settled');
  assert.equal(record.state, SCHEDULER_STATE.WARM, 'the user turn answered the cache question');
  assert.equal(record.tripReason, null);
});

test('a cold user turn above the server cache limit is flagged instead of pinged', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    generatorCount: 2,
    lastUserInputStepIndex: 12,
    contextTokens: 330000,
    model: 'MODEL_PLACEHOLDER_M427',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427' } },
    state: SCHEDULER_STATE.ACTIVE,
    activityPending: true,
    turnGapMs: 60000,
    settledAfterAccountSwitch: false,
  });

  const trail = trailWithUserConfig(null);
  trail[12].metadata.modelUsage = { model: 'MODEL_PLACEHOLDER_M427', inputTokens: '300699' }; // cold
  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': summaryOf({ stepCount: 13 }) } }; },
    async getTrajectorySteps(cid, offset) { return { steps: trail.slice(Math.max(0, offset)) }; },
    async getGeneratorMetadata() {
      return { generatorMetadata: [{ chatModel: { model: 'MODEL_PLACEHOLDER_M427', chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 330000 } } } }] };
    },
  };

  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(result.reason, 'settled');
  assert.equal(record.contextOverCacheLimit, true);

  const decision = decide({ record, config, nowMs: NOW + 60000, quotaPercent: 90 });
  assert.equal(decision.action, 'idle');
  assert.equal(decision.reason, 'context_over_cache_limit', 'no blind ping above the cache limit');
});

// ---------------------------------------------------------------------------------------------
// v2.0.0 — multi-session pool
// ---------------------------------------------------------------------------------------------

function poolRecord(state, cascadeId, overrides = {}) {
  const record = getConversation(state, cascadeId, NOW);
  Object.assign(record, {
    stepCount: 100,
    lastUserInputStepIndex: 90,
    generatorCount: 10,
    contextTokens: 250000,
    model: 'MODEL_PLACEHOLDER_M427',
    modelLabel: 'Gemini 4 Carbon (High)',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427' } },
    state: SCHEDULER_STATE.WARM,
    activityPending: false,
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
    expiringAt: new Date(NOW + 19 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    lastPingAt: new Date(NOW - 120000).toISOString(),
    lastResponseAt: new Date(NOW - 120000).toISOString(),
    ...overrides,
  });
  return record;
}

function poolSummary(cascadeId, at, overrides = {}) {
  return { cascadeId, title: cascadeId, stepCount: 100, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 90, lastUserInputTime: new Date(at).toISOString(), ...overrides };
}

test('selectPool keeps up to maxConcurrentSessions, newest first, tripped last', () => {
  const state = defaultState(NOW);
  poolRecord(state, 'cid-old');
  poolRecord(state, 'cid-new');
  poolRecord(state, 'cid-mid');
  poolRecord(state, 'cid-tripped', { state: SCHEDULER_STATE.TRIPPED, tripReason: 'marginal_cost' });
  poolRecord(state, 'cid-paused', { paused: true });

  const summaries = [
    poolSummary('cid-old', NOW - 300000),
    poolSummary('cid-new', NOW - 1000),
    poolSummary('cid-mid', NOW - 60000),
    poolSummary('cid-tripped', NOW - 500),
    poolSummary('cid-paused', NOW - 200),
  ];

  const capped = normalizeConfig({ maxConcurrentSessions: 3 });
  const pool = selectPool(state, summaries, capped, NOW);
  assert.deepEqual(pool.map((s) => s.cascadeId), ['cid-new', 'cid-mid', 'cid-old'], 'paused excluded, tripped ranked last');

  const wider = selectPool(state, summaries, normalizeConfig({ maxConcurrentSessions: 5 }), NOW);
  assert.deepEqual(wider.map((s) => s.cascadeId), ['cid-new', 'cid-mid', 'cid-old', 'cid-tripped'], 'a tripped conversation only fills a free slot');

  const unlimited = selectPool(state, summaries, config, NOW);
  assert.deepEqual(unlimited.map((s) => s.cascadeId), ['cid-new', 'cid-mid', 'cid-old', 'cid-tripped'], '0 = every eligible conversation, tripped last');
});

test('the view conversation is always refreshed, even outside the pool', () => {
  const state = defaultState(NOW);
  poolRecord(state, 'cid-a');
  poolRecord(state, 'cid-b');
  poolRecord(state, 'cid-c');
  poolRecord(state, 'cid-view');
  state.viewCascadeId = 'cid-view';
  const summaries = [
    poolSummary('cid-a', NOW - 1000), poolSummary('cid-b', NOW - 2000),
    poolSummary('cid-c', NOW - 3000), poolSummary('cid-view', NOW - 999999),
  ];
  const pool = selectPool(state, summaries, config, NOW);
  assert.equal(pool.length, 4);
  assert.equal(pool.at(-1).cascadeId, 'cid-view');
});

test('one tick keeps several conversations warm at the same time', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  poolRecord(state, 'cid-a', { nextPingAt: new Date(NOW - 1000).toISOString() });
  poolRecord(state, 'cid-b', { nextPingAt: new Date(NOW - 1000).toISOString() });
  poolRecord(state, 'cid-c', { nextPingAt: new Date(NOW + 5 * 60000).toISOString(), windowEndsAt: new Date(NOW + 40 * 60000).toISOString() });

  const sent = [];
  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-a': poolSummary('cid-a', NOW - 1000),
          'cid-b': poolSummary('cid-b', NOW - 2000),
          'cid-c': poolSummary('cid-c', NOW - 3000),
        },
      };
    },
    async getTrajectorySteps(cid) {
      return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: '200', cacheReadTokens: '250000' } } }] };
    },
    async sendUserCascadeMessage(body) { sent.push(body.cascadeId); },
    async revertToCascadeStep() {},
  };

  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(result.pool, 3);
  assert.deepEqual(sent.sort(), ['cid-a', 'cid-b'], 'both due conversations were pinged in the same tick');
  assert.equal(state.conversations['cid-c'].pings ?? 0, 0, 'the one that is not due yet was left alone');
  assert.equal(state.conversations['cid-a'].lastPingOk, true);
  assert.equal(state.conversations['cid-b'].lastPingOk, true);
});

test('each conversation keeps its own window and its own learner bucket', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  poolRecord(state, 'cid-neon', { model: 'MODEL_PLACEHOLDER_M534', modelLabel: 'Gemini 4 Neon (Low)', lastPingAt: new Date(NOW - 200000).toISOString(), settledAt: new Date(NOW - 200000).toISOString(), lastResponseAt: new Date(NOW - 200000).toISOString() });
  poolRecord(state, 'cid-carbon', { model: 'MODEL_PLACEHOLDER_M427', modelLabel: 'Gemini 4 Carbon (High)', lastPingAt: new Date(NOW - 30000).toISOString(), settledAt: new Date(NOW - 30000).toISOString(), lastResponseAt: new Date(NOW - 30000).toISOString() });

  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return { trajectorySummaries: { 'cid-neon': poolSummary('cid-neon', NOW - 1000), 'cid-carbon': poolSummary('cid-carbon', NOW - 2000) } };
    },
    async getTrajectorySteps() { return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { inputTokens: '1' } } }] }; },
    async sendUserCascadeMessage() {},
    async revertToCascadeStep() {},
  };

  await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  const neon = state.conversations['cid-neon'];
  const carbon = state.conversations['cid-carbon'];
  assert.equal(neon.lastGapMs, 200000, 'each ping measures its own gap');
  assert.equal(carbon.lastGapMs, 30000);
  assert.equal(state.learners['MODEL_PLACEHOLDER_M534'].coldGapMs, 190000);
  assert.equal(state.learners['MODEL_PLACEHOLDER_M427'].coldGapMs, 30000);
  assert.notEqual(neon.nextPingAt, carbon.nextPingAt, 'each conversation schedules its own next ping');
});

test('pause and force-warm are honoured by the scheduler', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  poolRecord(state, 'cid-paused', { paused: true });
  poolRecord(state, 'cid-small', { contextTokens: 27000, manualWarm: true });

  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return { trajectorySummaries: { 'cid-paused': poolSummary('cid-paused', NOW - 1000), 'cid-small': poolSummary('cid-small', NOW - 2000) } };
    },
    async getTrajectorySteps() { return { steps: [] }; },
  };

  const pool = selectPool(state, (await ls.getAllCascadeTrajectories()).trajectorySummaries
    ? Object.entries((await ls.getAllCascadeTrajectories()).trajectorySummaries).map(([id, s]) => ({ cascadeId: id, ...s }))
    : [], config, NOW);
  assert.equal(pool.some((s) => s.cascadeId === 'cid-paused'), false, 'a paused conversation is never scheduled');

  const decision = decide({ record: state.conversations['cid-small'], config, nowMs: NOW, quotaPercent: 80 });
  assert.notEqual(decision.reason, 'below_warm_min_tokens', 'manualWarm bypasses the 120K gate');
});

// ---------------------------------------------------------------------------------------------
// v2.0.1 — unlimited pool, smart entry, anchored windows, safe sleep
// ---------------------------------------------------------------------------------------------

test('unlimited mode includes running, warm, fresh and viewed conversations — and nothing stale', () => {
  const state = defaultState(NOW);
  const running = poolRecord(state, 'cid-running', { state: 'ACTIVE', status: 'CASCADE_RUN_STATUS_RUNNING' });
  running.lastUserInputTime = new Date(NOW - 6 * 3600000).toISOString();
  const warm = poolRecord(state, 'cid-warm');
  const stale = poolRecord(state, 'cid-stale', { state: 'HIBERNATING', contextTokens: 300000 });
  const viewed = poolRecord(state, 'cid-viewed', { state: 'HIBERNATING' });
  state.viewCascadeId = 'cid-viewed';
  const freshOnly = poolRecord(state, 'cid-fresh', { state: 'HIBERNATING' });

  const summaries = [
    poolSummary('cid-running', NOW - 6 * 3600000, { status: 'CASCADE_RUN_STATUS_RUNNING' }),
    poolSummary('cid-warm', NOW - 6 * 3600000), // old, but already WARM in state
    poolSummary('cid-stale', NOW - 6 * 3600000), // old, hibernated, not viewed → out
    poolSummary('cid-viewed', NOW - 6 * 3600000),
    poolSummary('cid-fresh', NOW - 60000), // spoken a minute ago
  ];
  void stale;
  void freshOnly;

  const pool = selectPool(state, summaries, config, NOW).map((s) => s.cascadeId);
  assert.ok(pool.includes('cid-running'), 'a running conversation is always in');
  assert.ok(pool.includes('cid-warm'), 'already warming stays in');
  assert.ok(pool.includes('cid-viewed'), 'the window view is always in');
  assert.ok(pool.includes('cid-fresh'), 'a real message inside the window is in');
  assert.equal(pool.includes('cid-stale'), false, 'a history conversation from hours ago is never woken');
});

test('a positive cap still limits the pool', () => {
  const state = defaultState(NOW);
  for (const id of ['cid-a', 'cid-b', 'cid-c']) poolRecord(state, id);
  const summaries = [
    poolSummary('cid-a', NOW - 1000), poolSummary('cid-b', NOW - 2000), poolSummary('cid-c', NOW - 3000),
  ];
  assert.equal(selectPool(state, summaries, normalizeConfig({ maxConcurrentSessions: 2 }), NOW).length, 2);
  assert.equal(selectPool(state, summaries, config, NOW).length, 3, '0 = all of them');
});

test('attaching an old history conversation does not start a fresh window', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const longAgo = new Date(NOW - 3 * 3600000).toISOString();
  const ls = {
    async getCascadeTrajectory() {
      return {
        trajectory: {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: longAgo } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: longAgo, modelUsage: { inputTokens: '200', cacheReadTokens: '240000' } } },
          ],
          generatorMetadata: [],
        },
        numTotalSteps: 2,
      };
    },
  };

  const record = await attachConversation({ ls, state, cascadeId: 'cid-old', config, lastActiveAt: longAgo, now: NOW });
  assert.equal(record.state, SCHEDULER_STATE.HIBERNATING, 'the window is long over');
  assert.equal(record.nextPingAt, null, 'nothing is scheduled');
  assert.ok(Date.parse(record.windowEndsAt) < NOW, 'the window ends in the past');
  assert.equal(record.contextTokens, 240200, 'the size is still measured');
});

test('attaching a recently active conversation anchors the window on that activity', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const tenMinutesAgo = new Date(NOW - 10 * 60000).toISOString();
  const ls = {
    async getCascadeTrajectory() {
      return {
        trajectory: {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: tenMinutesAgo } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: tenMinutesAgo, modelUsage: { inputTokens: '200', cacheReadTokens: '240000' } } },
          ],
          generatorMetadata: [],
        },
        numTotalSteps: 2,
      };
    },
  };

  const record = await attachConversation({ ls, state, cascadeId: 'cid-recent', config, lastActiveAt: tenMinutesAgo, now: NOW });
  assert.equal(record.state, SCHEDULER_STATE.WARM);
  assert.equal(record.windowEndsAt, new Date(NOW - 10 * 60000 + 45 * 60000).toISOString(), 'window starts at the real activity');
  // The first ping is due one interval after that activity, so a 10-minute-old conversation is
  // already due — which is exactly right: its cache has most likely expired.
  assert.equal(record.nextPingAt, new Date(NOW - 10 * 60000 + 204000).toISOString());
});

test('the tick sleeps until the soonest conversation, not the first one', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const slowConfig = normalizeConfig({ pollIntervalMs: 60000 });
  poolRecord(state, 'cid-later', { nextPingAt: new Date(NOW + 180000).toISOString() });
  poolRecord(state, 'cid-sooner', { nextPingAt: new Date(NOW + 10000).toISOString() });

  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return { trajectorySummaries: { 'cid-later': poolSummary('cid-later', NOW - 1000), 'cid-sooner': poolSummary('cid-sooner', NOW - 2000) } };
    },
    async getTrajectorySteps() { return { steps: [] }; },
  };

  const result = await tick({ ls, state, config: slowConfig, now: NOW, save: false, audit: false, reload: false });
  assert.equal(result.waitMs, 10000, 'wakes for the conversation that needs attention first');
  assert.equal(result.pool, 2);
});

test('runPing emits pre-flight start and post-revert end mutation events strictly bracketing SendUserCascadeMessage and RevertToCascadeStep', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const events = [];
  const rec = getConversation(state, 'cid-scroll', NOW);
  Object.assign(rec, {
    title: 'Scroll Guard Check',
    state: SCHEDULER_STATE.WARM,
    status: 'CASCADE_RUN_STATUS_IDLE',
    model: 'MODEL_PLACEHOLDER_M532',
    modelLabel: 'Gemini 4 Neon (High)',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', promptSectionConfig: {} } },
    cascadeConfigStepIndex: 10,
    cascadeConfigStale: false,
    lastUserInputStepIndex: 10,
    lastUserInputTime: new Date(NOW - 180000).toISOString(),
    lastTouchAt: new Date(NOW - 180000).toISOString(),
    lastResponseAt: new Date(NOW - 180000).toISOString(),
    settledAt: new Date(NOW - 180000).toISOString(),
    stepCount: 12,
    contextTokens: 185000,
    ttlMs: 240000,
    pingIntervalMs: 170000,
    windowEndsAt: new Date(NOW + 25 * 60000).toISOString(),
    expiringAt: new Date(NOW + 24 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
  });

  let sent = false;
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [{
              label: 'Gemini 4 Neon (High)',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
              quotaInfo: { remainingFraction: 0.9 },
            }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-scroll': {
            summary: 'Scroll Guard Check',
            stepCount: sent ? 14 : 12,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputTime: new Date(NOW - 180000).toISOString(),
            lastUserInputStepIndex: 10,
          },
        },
      };
    },
    async sendUserCascadeMessage() {
      events.push('ls:send');
      sent = true;
      return {};
    },
    async getTrajectorySteps(_id, offset) {
      if (!sent || offset >= 14) return { steps: [] };
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: config.pingText }] } },
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            plannerResponse: { response: 'OK' },
            metadata: { modelUsage: { inputTokens: '1200', cacheReadTokens: '183800', outputTokens: '12' } },
          },
        ],
      };
    },
    async revertToCascadeStep() {
      events.push('ls:revert');
      sent = false;
      return {};
    },
  };

  const res = await tick({
    ls,
    state,
    config,
    now: NOW,
    save: false,
    audit: false,
    reload: false,
    onMutation: async (evt) => {
      events.push(`mutation:${evt.kind}:${evt.phase}`);
    },
  });

  assert.equal(res.action, 'ping');
  assert.deepEqual(events, [
    'mutation:ping:start',
    'ls:send',
    'ls:revert',
    'mutation:ping:end',
  ], 'scroll guard must be armed BEFORE SendUserCascadeMessage and released AFTER RevertToCascadeStep');
});

function makeRealisticCompactLs({ cid, initialSteps, userInputIdx, model = 'MODEL_PLACEHOLDER_M535', injectPostCompactUser = null }) {
  const steps = initialSteps.map((s) => ({ ...s }));
  let lastUserIdx = userInputIdx;
  let status = 'CASCADE_RUN_STATUS_IDLE';
  let refreshCount = 0;
  const sent = [];
  const ls = {
    sent,
    get state() { return { stepCount: steps.length, lastUserIdx, status }; },
    async getLoadCodeAssist() { return { ok: true }; },
    async getUserStatus() {
      return {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini Neon (XHigh)', modelOrAlias: { model }, quotaInfo: { remainingFraction: 0.75 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      if (injectPostCompactUser === 'before_verify' && refreshCount >= 2 && lastUserIdx === initialSteps.length) {
        lastUserIdx = steps.length;
        steps.push({ type: STEP.USER_INPUT, userInput: { items: [{ text: 'stop, let me check first' }] } });
      }
      return {
        trajectorySummaries: {
          [cid]: {
            summary: 'Live Repro', stepCount: steps.length, status,
            lastUserInputStepIndex: lastUserIdx, lastUserInputTime: new Date(NOW - 5000).toISOString(),
          },
        },
      };
    },
    async getTrajectorySteps(_id, offset = 0) {
      refreshCount += 1;
      if (injectPostCompactUser === 'during_refresh' && refreshCount === 2 && steps.length === initialSteps.length + 2) {
        lastUserIdx = steps.length;
        steps.push({ type: STEP.USER_INPUT, userInput: { items: [{ text: 'user intervened during refresh' }] } });
      }
      return { steps: steps.slice(offset) };
    },
    async getCascadeTrajectory() { return { trajectory: { steps }, numTotalSteps: steps.length }; },
    async sendUserCascadeMessage(body) {
      sent.push(body);
      const isCompact = body?.items?.some((it) => it?.item?.slashCommand?.info?.name === 'compact');
      if (isCompact) {
        lastUserIdx = steps.length;
        steps.push({ type: STEP.USER_INPUT, userInput: { items: [{ item: { slashCommand: { info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' } } } }] } });
        steps.push({ type: STEP.CHECKPOINT, checkpoint: { userIntent: 'summary', modelOutput: 'ok' } });
        status = 'CASCADE_RUN_STATUS_IDLE';
      } else {
        lastUserIdx = steps.length;
        steps.push({ type: STEP.USER_INPUT, userInput: { items: body.items } });
        status = 'CASCADE_RUN_STATUS_RUNNING';
      }
      return {};
    },
  };
  return ls;
}

test('Mode B relay sends Continue when real LS records /compact as USER_INPUT and updates lastUserInputStepIndex', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-relay-compact-'));
  const prev = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
  process.env.EMBER_DATA_DIR = path.join(tmp, 'data');
  process.env.ANCHOR_BRAIN_DIR = path.join(tmp, 'brain');
  try {
    const cid = 'cid-live-compact-778';
    const state = defaultState(NOW);
    arm(state, NOW);
    const rec = getConversation(state, cid, NOW);
    const initialSteps = [
      { type: STEP.USER_INPUT, userInput: { items: [{ text: 'upgrade composer hud' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } } } },
      { type: STEP.PLANNER_RESPONSE, metadata: { createdAt: new Date(NOW - 5000).toISOString(), modelUsage: { inputTokens: '3000', cacheReadTokens: '274000', outputTokens: '500' } } },
    ];
    Object.assign(rec, {
      state: SCHEDULER_STATE.WARM, status: 'CASCADE_RUN_STATUS_IDLE', scope: 'main',
      model: 'MODEL_PLACEHOLDER_M535', modelLabel: 'Gemini Neon (XHigh)',
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } },
      lastUserInputStepIndex: 0, lastUserInputTime: new Date(NOW - 10000).toISOString(),
      lastTouchAt: new Date(NOW - 5000).toISOString(), lastResponseAt: new Date(NOW - 5000).toISOString(),
      settledAt: new Date(NOW - 5000).toISOString(), stepCount: 2, contextTokens: 277000, ttlMs: 190000,
      windowEndsAt: new Date(NOW + 40 * 60000).toISOString(), expiringAt: new Date(NOW + 39 * 60000).toISOString(),
      nextPingAt: new Date(NOW + 120000).toISOString(),
    });
    writeJsonAtomic(relayPath(cid), {
      cid, status: 'ready_to_compact', voluntary: true, userTurnId: 0, checkpoint: 0,
      anchorSig: 'sig-e2-live', armedAtMs: NOW - 1000, stoppedAtMs: NOW - 500, expiresAtMs: NOW + 180000,
    }, { compact: true });

    const ls = makeRealisticCompactLs({ cid, initialSteps, userInputIdx: 0 });
    const audits = [];
    const res = await executeRelayCompactAndResume({
      ls, state, record: rec, config: normalizeConfig({ compactTimeoutMs: 5000, pollIntervalMs: 500 }),
      now: NOW, clock: () => NOW, audit: true, onAudit: (e) => audits.push(e),
    });

    assert.equal(res.ok, true, `expected relay to continue, got ${res.reason}`);
    assert.equal(res.reason, 'relayed');
    assert.equal(ls.sent.length, 2, 'must send /compact AND Continue');
    assert.equal(ls.sent[1].items[0].text, RELAY_CONTINUE_TEXT);
    assert.equal(rec.lastUserInputStepIndex, 2, 'synced to Ember /compact USER_INPUT step (2)');
    assert.equal(rec.lastRelayInputStepIndex, 4, 'Continue lands at step 4');
    assert.equal(audits.some((e) => e.type === 'user_return'), false, 'must NOT emit bogus user_return for /compact');
    assert.equal(audits.some((e) => e.type === 'relay_resume'), true);

    const nextTick = await tick({ ls, state, config: normalizeConfig({ pollIntervalMs: 500 }), now: NOW + 1000, save: false, audit: true, reload: false, onAudit: (e) => audits.push(e) });
    assert.equal(nextTick.reason, 'conversation_busy');
    assert.equal(rec.lastUserInputStepIndex, 4, 'next tick recognizes step 4 as Ember relay Continue');
    assert.equal(audits.some((e) => e.type === 'user_return'), false, 'relay Continue must NOT count as human user_return');
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Mode B relay STILL aborts Continue when a real human message arrives right after /compact', async () => {
  for (const mode of ['during_refresh', 'before_verify']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ember-relay-int-${mode}-`));
    const prev = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
    process.env.EMBER_DATA_DIR = path.join(tmp, 'data');
    process.env.ANCHOR_BRAIN_DIR = path.join(tmp, 'brain');
    try {
      const cid = `cid-int-${mode}`;
      const state = defaultState(NOW);
      arm(state, NOW);
      const rec = getConversation(state, cid, NOW);
      const initialSteps = [
        { type: STEP.USER_INPUT, userInput: { items: [{ text: 'task' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } } } },
        { type: STEP.PLANNER_RESPONSE, metadata: { createdAt: new Date(NOW - 5000).toISOString(), modelUsage: { inputTokens: '3000', cacheReadTokens: '274000', outputTokens: '500' } } },
      ];
      Object.assign(rec, {
        state: SCHEDULER_STATE.WARM, status: 'CASCADE_RUN_STATUS_IDLE', scope: 'main',
        model: 'MODEL_PLACEHOLDER_M535', cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } },
        lastUserInputStepIndex: 0, lastTouchAt: new Date(NOW - 5000).toISOString(), lastResponseAt: new Date(NOW - 5000).toISOString(),
        stepCount: 2, contextTokens: 277000, ttlMs: 190000,
      });
      writeJsonAtomic(relayPath(cid), {
        cid, status: 'ready_to_compact', voluntary: true, userTurnId: 0, checkpoint: 0,
        anchorSig: `sig-${mode}`, armedAtMs: NOW - 1000, stoppedAtMs: NOW - 500, expiresAtMs: NOW + 180000,
      }, { compact: true });

      const ls = makeRealisticCompactLs({ cid, initialSteps, userInputIdx: 0, injectPostCompactUser: mode });
      const res = await executeRelayCompactAndResume({
        ls, state, record: rec, config: normalizeConfig({ compactTimeoutMs: 5000, pollIntervalMs: 500 }),
        now: NOW, clock: () => NOW, audit: false,
      });
      assert.equal(res.ok, false, `${mode}: must abort Continue on real post-compact user input`);
      assert.equal(ls.sent.length, 1, `${mode}: must NOT send Continue after user intervened`);
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('Mode A runCompact stays HIBERNATING on next tick instead of falsely waking as user_return', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-modea-compact-'));
  const prev = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
  process.env.EMBER_DATA_DIR = path.join(tmp, 'data');
  process.env.ANCHOR_BRAIN_DIR = path.join(tmp, 'brain');
  try {
    const cid = 'cid-modea-compact';
    const state = defaultState(NOW);
    arm(state, NOW);
    const rec = getConversation(state, cid, NOW);
    const initialSteps = [
      { type: STEP.USER_INPUT, userInput: { items: [{ text: 'long session' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } } } },
      { type: STEP.PLANNER_RESPONSE, metadata: { createdAt: new Date(NOW - 5000).toISOString(), modelUsage: { inputTokens: '3000', cacheReadTokens: '210000', outputTokens: '500' } } },
    ];
    Object.assign(rec, {
      state: SCHEDULER_STATE.WARM, status: 'CASCADE_RUN_STATUS_IDLE', scope: 'main',
      model: 'MODEL_PLACEHOLDER_M535', cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } },
      lastUserInputStepIndex: 0, lastTouchAt: new Date(NOW - 5000).toISOString(), stepCount: 2, contextTokens: 213000, ttlMs: 190000,
    });
    const ls = makeRealisticCompactLs({ cid, initialSteps, userInputIdx: 0 });
    const cRes = await runCompact({ ls, state, record: rec, config: normalizeConfig({ compactTimeoutMs: 5000, pollIntervalMs: 500 }), now: NOW, clock: () => NOW, audit: false });
    assert.equal(cRes.ok, true);
    assert.equal(rec.state, SCHEDULER_STATE.HIBERNATING);
    assert.equal(rec.lastUserInputStepIndex, 2);

    const audits = [];
    await tick({ ls, state, config: normalizeConfig({ pollIntervalMs: 500 }), now: NOW + 2000, save: false, audit: true, reload: false, onAudit: (e) => audits.push(e) });
    assert.equal(rec.state, SCHEDULER_STATE.HIBERNATING, 'must remain HIBERNATING after own /compact');
    assert.equal(audits.some((e) => e.type === 'user_return'), false, 'must NOT emit bogus user_return');
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stop hook firing non-NO_TOOL_CALL when /compact finishes never deletes in-flight compacting relay ticket', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-stop-compacting-'));
  const prev = { EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR };
  process.env.EMBER_DATA_DIR = path.join(tmp, 'data');
  process.env.ANCHOR_BRAIN_DIR = path.join(tmp, 'brain');
  const stopHook = path.resolve(import.meta.dirname, '..', 'hooks', 'stop.mjs');
  try {
    const cid = 'cid-stop-during-compact';
    const state = defaultState(NOW);
    arm(state, NOW);
    const rec = getConversation(state, cid, NOW);
    const initialSteps = [
      { type: STEP.USER_INPUT, userInput: { items: [{ text: 'run test flow' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } } } },
      { type: STEP.PLANNER_RESPONSE, metadata: { createdAt: new Date(NOW - 5000).toISOString(), modelUsage: { inputTokens: '3000', cacheReadTokens: '215000', outputTokens: '500' } } },
    ];
    Object.assign(rec, {
      state: SCHEDULER_STATE.WARM, status: 'CASCADE_RUN_STATUS_IDLE', scope: 'main',
      model: 'MODEL_PLACEHOLDER_M535', cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', promptSectionConfig: {} } },
      lastUserInputStepIndex: 0, lastTouchAt: new Date(NOW - 5000).toISOString(), lastResponseAt: new Date(NOW - 5000).toISOString(),
      stepCount: 2, contextTokens: 218000, ttlMs: 190000,
    });
    writeJsonAtomic(relayPath(cid), {
      cid, status: 'ready_to_compact', voluntary: true, userTurnId: 0, checkpoint: 0,
      anchorSig: 'sig-compacting', armedAtMs: NOW - 1000, stoppedAtMs: NOW - 500, expiresAtMs: NOW + 180000,
    }, { compact: true });

    const baseLs = makeRealisticCompactLs({ cid, initialSteps, userInputIdx: 0 });
    const ls = {
      ...baseLs,
      async sendUserCascadeMessage(body) {
        const res = await baseLs.sendUserCascadeMessage(body);
        if (body?.items?.some((it) => it?.item?.slashCommand?.info?.name === 'compact')) {
          const hookRes = spawnSync(process.execPath, [stopHook], {
            input: JSON.stringify({ conversationId: cid, terminationReason: 'COMPACT', fullyIdle: true }),
            env: { ...process.env, EMBER_DATA_DIR: process.env.EMBER_DATA_DIR, ANCHOR_BRAIN_DIR: process.env.ANCHOR_BRAIN_DIR },
            encoding: 'utf8',
          });
          assert.equal(hookRes.status, 0);
          await handleSettledRelay({ ls: baseLs, state, config: normalizeConfig({}), settled: { cid, terminationReason: 'COMPACT', cancelled: true, fullyIdle: true }, now: NOW });
        }
        return res;
      },
    };
    const res = await executeRelayCompactAndResume({
      ls, state, record: rec, config: normalizeConfig({ compactTimeoutMs: 5000, pollIntervalMs: 500 }),
      now: NOW, clock: () => NOW, audit: false,
    });
    assert.equal(res.ok, true, `expected relay to survive /compact Stop hook, got ${res.reason}`);
    assert.equal(res.reason, 'relayed');
    assert.equal(baseLs.sent.length, 2, 'must send /compact AND Continue');
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v5.2.1: empty aborted user turn never rewinds lastTouchAt to an older response or fires a 5s keep-warm ping', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-empty-turn-'));
  const prev = process.env.EMBER_DATA_DIR;
  process.env.EMBER_DATA_DIR = tmp;
  try {
    const tSettle = NOW;
    const prevRespMs = tSettle - 314000;
    const lastPingMs = tSettle - 147000;
    const userSendMs = tSettle - 6000;
    const cid = 'cid-empty-abort';
    const state = defaultState(tSettle);
    arm(state, tSettle);
    setLearner(state, 'MODEL_PLACEHOLDER_M535', { warmGapMs: 190000, coldGapMs: null, samples: 4, ttlMs: 190000, label: 'Gemini 4 Neon (High)' });
    const rec = getConversation(state, cid, tSettle);
    Object.assign(rec, {
      state: SCHEDULER_STATE.ACTIVE,
      status: 'CASCADE_RUN_STATUS_IDLE',
      scope: 'main',
      model: 'MODEL_PLACEHOLDER_M535',
      modelLabel: 'Gemini 4 Neon (High)',
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } },
      contextTokens: 140000,
      ttlMs: 190000,
      pingIntervalMs: 161500,
      stepCount: 2,
      lastUserInputStepIndex: 2,
      lastUserInputTime: new Date(userSendMs).toISOString(),
      lastResponseAt: new Date(prevRespMs).toISOString(),
      lastValidPingAt: new Date(lastPingMs).toISOString(),
      lastTouchAt: new Date(lastPingMs).toISOString(),
      activityPending: true,
      windowEndsAt: new Date(tSettle + 40 * 60000).toISOString(),
      expiringAt: new Date(tSettle + 39 * 60000).toISOString(),
      nextPingAt: new Date(lastPingMs + 161500).toISOString(),
    });

    const steps = [
      { type: STEP.USER_INPUT, metadata: { createdAt: new Date(prevRespMs - 5000).toISOString() }, userInput: { items: [{ text: 'earlier prompt' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } } } },
      { type: STEP.PLANNER_RESPONSE, metadata: { finishedGeneratingAt: new Date(prevRespMs).toISOString(), modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '2000', cacheReadTokens: '138000', outputTokens: '500' } }, plannerResponse: { response: 'earlier answer' } },
      { type: STEP.USER_INPUT, metadata: { createdAt: new Date(userSendMs).toISOString() }, userInput: { items: [{ text: 'new unanswered prompt' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } } } },
    ];
    const sent = [];
    const ls = {
      async getUserStatus() { return userStatusFixture; },
      async getLoadCodeAssist() { return { response: { ok: true } }; },
      async getAllCascadeTrajectories() {
        return {
          trajectorySummaries: {
            [cid]: { summary: 'Synthetic chat', stepCount: steps.length, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 2, lastUserInputTime: new Date(userSendMs).toISOString() },
          },
        };
      },
      async getCascadeTrajectory() { return { trajectory: { steps }, numTotalSteps: steps.length }; },
      async getTrajectorySteps(_id, offset = 0) { return { steps: steps.slice(Math.max(0, offset)) }; },
      async sendUserCascadeMessage(body) { sent.push(body); return {}; },
    };

    const settled = await tick({ ls, state, config, now: tSettle, save: false, audit: false, reload: false });
    assert.equal(settled.reason, 'settled');
    assert.equal(rec.unansweredUserTurn, true, 'tail ending on unanswered human USER_INPUT must be flagged');
    assert.equal(rec.lastTouchAt, new Date(lastPingMs).toISOString(), 'lastTouchAt must NEVER rewind to prevRespMs');
    assert.equal(rec.nextPingAt, null, 'must NOT arm a 5s ping on top of an unanswered prompt');

    for (const dt of [5000, 15000, 30000, 55000]) {
      const res = await tick({ ls, state, config, now: tSettle + dt, save: false, audit: false, reload: false });
      assert.equal(res.action, 'idle');
      assert.equal(res.reason, 'unanswered_user_turn');
      assert.equal(sent.length, 0, `must fire zero pings at +${dt}ms`);
    }

    const hib = await tick({ ls, state, config, now: lastPingMs + Math.round(190000 * 1.1) + 2000, save: false, audit: false, reload: false });
    assert.equal(hib.action, 'hibernate');
    assert.equal(sent.length, 0);
  } finally {
    if (prev === undefined) delete process.env.EMBER_DATA_DIR; else process.env.EMBER_DATA_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v5.2.1: Retry revert-then-send gap + same-index lastUserInputTime advance + synchronous pre-flight client send barrier', async () => {
  const t0 = NOW;
  const prevRespMs = t0 - 416000;
  const lastPingMs = t0 - 71000;
  const cid = 'cid-retry-race';
  const state = defaultState(t0);
  arm(state, t0);
  setLearner(state, 'MODEL_PLACEHOLDER_M535', { warmGapMs: 190000, coldGapMs: null, samples: 4, ttlMs: 190000, label: 'Gemini 4 Neon (High)' });
  const rec = getConversation(state, cid, t0);
  Object.assign(rec, {
    state: SCHEDULER_STATE.WARM,
    status: 'CASCADE_RUN_STATUS_IDLE',
    scope: 'main',
    model: 'MODEL_PLACEHOLDER_M535',
    modelLabel: 'Gemini 4 Neon (High)',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } },
    contextTokens: 140000,
    ttlMs: 190000,
    pingIntervalMs: 161500,
    stepCount: 3,
    lastUserInputStepIndex: 2,
    lastUserInputTime: new Date(t0 - 108000).toISOString(),
    lastResponseAt: new Date(prevRespMs).toISOString(),
    lastValidPingAt: new Date(lastPingMs).toISOString(),
    lastTouchAt: new Date(lastPingMs).toISOString(),
    settledAt: new Date(t0 - 102000).toISOString(),
    unansweredUserTurn: true,
    windowEndsAt: new Date(t0 + 40 * 60000).toISOString(),
    expiringAt: new Date(t0 + 39 * 60000).toISOString(),
    nextPingAt: null,
  });

  const revertedSteps = [
    { type: STEP.USER_INPUT, metadata: { createdAt: new Date(prevRespMs - 5000).toISOString() }, userInput: { items: [{ text: 'turn 1' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } } } },
    { type: STEP.PLANNER_RESPONSE, metadata: { finishedGeneratingAt: new Date(prevRespMs).toISOString(), modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '2000', cacheReadTokens: '138000', outputTokens: '500' } }, plannerResponse: { response: 'answer 1' } },
  ];
  let liveSummary = { summary: 'Retry race', stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 0, lastUserInputTime: new Date(prevRespMs - 5000).toISOString() };
  let liveSteps = revertedSteps;
  const sent = [];
  const ls = {
    async getUserStatus() { return userStatusFixture; },
    async getLoadCodeAssist() {
      // Simulate user clicking Send mid-probe right before runPing!
      if (simulateMidProbeSend) rec.lastClientSendAt = new Date(clockNow).toISOString();
      return { response: { ok: true } };
    },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { [cid]: liveSummary } }; },
    async getCascadeTrajectory() { return { trajectory: { steps: liveSteps }, numTotalSteps: liveSteps.length }; },
    async getTrajectorySteps(_id, offset = 0) { return { steps: liveSteps.slice(Math.max(0, offset)) }; },
    async sendUserCascadeMessage(body) { sent.push(body); return {}; },
  };
  let simulateMidProbeSend = false;
  let clockNow = t0;

  // Phase 1: Retry RevertToCascadeStep lands first (stepCount 3 -> 2, lastUserInputStepIndex 2 -> 0, IDLE).
  const rev1 = await tick({ ls, state, config, now: () => clockNow, save: false, audit: false, reload: false });
  assert.equal(rev1.reason, 'user_returned');
  assert.ok(rec.lastUserRevertAt, 'revert while IDLE stamps lastUserRevertAt grace');

  // 150ms later, watchFetch stamps lastClientSendAt BEFORE LS transitions to RUNNING.
  clockNow = t0 + 150;
  rec.lastClientSendAt = new Date(clockNow).toISOString();
  const gapTick = await tick({ ls, state, config, now: () => clockNow, save: false, audit: false, reload: false });
  assert.equal(gapTick.reason, 'client_send_inflight', 'must yield while client send is in flight before LS');
  assert.equal(rec.lastTouchAt, new Date(lastPingMs).toISOString(), 'lastTouchAt must remain monotonic at lastPingMs');
  assert.equal(sent.length, 0);

  // Phase 2: Same-index Retry where step_index stays 2 and only lastUserInputTime advances.
  Object.assign(rec, {
    state: SCHEDULER_STATE.WARM, activityPending: false, lastUserInputStepIndex: 2,
    lastUserInputTime: new Date(t0 - 108000).toISOString(), lastClientSendAt: null, lastUserRevertAt: null,
  });
  clockNow = t0 + 300;
  liveSteps = [
    ...revertedSteps,
    { type: STEP.USER_INPUT, metadata: { createdAt: new Date(clockNow).toISOString() }, userInput: { items: [{ text: 'retried turn 2' }], userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535' } } } },
  ];
  liveSummary = { summary: 'Retry race', stepCount: 3, status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 2, lastUserInputTime: new Date(clockNow).toISOString() };
  const sameIdx = await tick({ ls, state, config, now: () => clockNow, save: false, audit: false, reload: false });
  assert.equal(sameIdx.reason, 'user_returned', 'same-index Retry with newer lastUserInputTime must trigger user_return');

  // Phase 3: Mid-probe synchronous client send aborts in-flight ping before sendUserCascadeMessage.
  clockNow = t0 + 200000;
  liveSteps = [
    ...liveSteps,
    { type: STEP.PLANNER_RESPONSE, metadata: { finishedGeneratingAt: new Date(clockNow - 165000).toISOString(), modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '1000', cacheReadTokens: '140000', outputTokens: '300' } }, plannerResponse: { response: 'answer 2' } },
  ];
  liveSummary = { summary: 'Retry race', stepCount: 4, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 2, lastUserInputTime: new Date(t0 + 300).toISOString() };
  Object.assign(rec, {
    state: SCHEDULER_STATE.WARM, status: 'CASCADE_RUN_STATUS_IDLE', activityPending: false, unansweredUserTurn: false,
    contextTokens: 140000, stepCount: 4, lastTouchAt: new Date(clockNow - 165000).toISOString(), lastResponseAt: new Date(clockNow - 165000).toISOString(),
    nextPingAt: new Date(clockNow - 1000).toISOString(), lastClientSendAt: null, lastUserRevertAt: null,
  });
  simulateMidProbeSend = true;
  const abortedPing = await tick({ ls, state, config, now: () => clockNow, save: false, audit: false, reload: false });
  assert.equal(abortedPing.reason, 'pre_flight_client_send');
  assert.equal(sent.length, 0, 'mid-probe user send must abort keep-warm ping before SendUserCascadeMessage');
});
