import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import { createActions, sanitizeTemplate, validatePatch } from '../src/api.mjs';
import { evaluateGuard } from '../src/guard.mjs';
import { budgetPercent, mergeQuotaGroups, parseUserStatus } from '../src/quota.mjs';
import { compactItems, compactRequest } from '../src/compact.mjs';
import { pingRequest } from '../src/ping.mjs';
import {
  SCHEDULER_STATE, attachConversation, classifyPingFailure, decide, detectAccountSwitch,
  hibernateReasonAfterExpiry, lastTouchOf, probeQuota, processPendingQuotaCheck,
  quotaWithGroups, readQuota, refreshConversation, runCompact, tick,
} from '../src/scheduler.mjs';
import { arm, defaultState, getConversation, normalizeState } from '../src/state.mjs';
import {
  GEMINI_MAX_TTL_MS, defaultTtlForModel, maxTtlForModel, minTtlForModel, observePing, resolveTtlMs,
} from '../src/ttl.mjs';
import { buildUiState, summarizeAudit } from '../src/ui-state.mjs';

const NOW = Date.UTC(2026, 11, 11, 10, 0, 0);
const config = normalizeConfig({});
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-v3-test-'));
process.env.EMBER_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function rec(overrides = {}) {
  return {
    cascadeId: 'cid-1',
    model: 'MODEL_PLACEHOLDER_M532',
    modelLabel: 'Gemini 4 Neon (High)',
    contextTokens: 250000,
    state: SCHEDULER_STATE.WARM,
    status: 'CASCADE_RUN_STATUS_IDLE',
    ttlMs: 165000,
    pingIntervalMs: 140250,
    windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    lastValidPingAt: new Date(NOW - 30000).toISOString(),
    settledAt: new Date(NOW - 30000).toISOString(),
    compactAt: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// TTL: tightened defaults, per-family ceilings, conservative learner
// ---------------------------------------------------------------------------------------------

test('the v3 defaults sit below the measured 153 s cliff', () => {
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_CARBON', 240000, 'Gemini 4 Carbon (High)'), 110000);
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M532', 240000, 'Gemini 4 Neon (High)'), 165000);
  assert.equal(defaultTtlForModel('MODEL_PLACEHOLDER_M525', 240000, 'Gemini 4 Hydrogen (High)'), 240000);
  assert.equal(GEMINI_MAX_TTL_MS, 300000);
});

test('each Gemini family has its own ceiling; Claude keeps the hour', () => {
  assert.equal(maxTtlForModel('M536', 'Gemini 4 Carbon (High)'), 150000);
  assert.equal(maxTtlForModel('M532', 'Gemini 4 Neon (High)'), 190000);
  assert.equal(maxTtlForModel('M525', 'Gemini 4 Hydrogen (High)'), 300000);
  assert.equal(maxTtlForModel('M402', 'Claude Opus 5.5 (High)'), 3600000);
});

test('a cold miss pulls the effective TTL to 78% of the gap immediately', () => {
  const learner = observePing({ ttlMs: 165000, samples: 3 }, {
    gapMs: 153028,
    usage: { inputTokens: '360422' },
    hitRateThreshold: 0.5,
    maxTtlMs: 210000,
  });
  assert.equal(learner.ttlMs, Math.round(153028 * 0.78), 'the observed cliff becomes the new estimate');
  assert.equal(learner.coldGapMs, 153028);
  assert.ok(learner.ttlMs < 165000);
});

test('a cold miss never goes below 60 s and never above the ceiling', () => {
  const tiny = observePing({ ttlMs: 165000 }, { gapMs: 30000, usage: { inputTokens: '1' }, maxTtlMs: 210000 });
  assert.equal(tiny.ttlMs, 60000);
  const huge = observePing({ ttlMs: 165000 }, { gapMs: 10 * 3600000, usage: { inputTokens: '1' }, maxTtlMs: 210000 });
  assert.equal(huge.ttlMs, 165000, 'an implausible gap does not move the estimate');
});

test('warm hits require two consecutive clean hits before nudging TTL up by 10 s', () => {
  const first = observePing({ ttlMs: 165000 }, {
    gapMs: 140000,
    usage: { inputTokens: '2000', cacheReadTokens: '248000' },
    hitRateThreshold: 0.5,
    maxTtlMs: 190000,
  });
  assert.equal(first.ttlMs, 165000, 'a single hit holds steady instead of rushing into the cliff');
  const second = observePing(first, {
    gapMs: 140000,
    usage: { inputTokens: '2000', cacheReadTokens: '248000' },
    hitRateThreshold: 0.5,
    maxTtlMs: 190000,
  });
  assert.equal(second.ttlMs, 175000);
  const atCeiling = observePing({ ttlMs: 190000, history: [{ gapMs: 160000, warm: true }] }, {
    gapMs: 160000,
    usage: { inputTokens: '1', cacheReadTokens: '9999' },
    maxTtlMs: 190000,
  });
  assert.equal(atCeiling.ttlMs, 190000);
});

test('resolveTtlMs honours the learner, then the model ceiling', () => {
  assert.equal(resolveTtlMs({ ttlMs: 190000 }, 'M532', 240000, 'Gemini 4 Neon (High)'), 190000);
  assert.equal(resolveTtlMs({ ttlMs: 190000 }, 'M536', 240000, 'Gemini 4 Carbon (High)'), 150000);
  assert.equal(resolveTtlMs(null, 'M532', 240000, 'Gemini 4 Neon (High)'), 165000);
});

test('a v5 state resets the aggressive 360 s buckets', () => {
  const state = normalizeState({
    version: 4,
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 360000, warmGapMs: 360000, coldGapMs: null, samples: 5, label: 'Gemini 4 Neon (High)' } },
  });
  assert.equal(state.learners.MODEL_PLACEHOLDER_M532.ttlMs, 190000);
  assert.equal(state.learners.MODEL_PLACEHOLDER_M532.warmGapMs, 190000);
});

test('a v5 state turns an expired WARM zombie into HIBERNATING', () => {
  const state = normalizeState({
    version: 4,
    conversations: {
      'cid-zombie': {
        cascadeId: 'cid-zombie',
        model: 'MODEL_PLACEHOLDER_M532',
        modelLabel: 'Gemini 4 Neon (High)',
        state: 'WARM',
        contextTokens: 391795,
        windowEndsAt: new Date(NOW - 11 * 3600000).toISOString(),
        nextPingAt: new Date(NOW - 10 * 3600000).toISOString(),
      },
    },
  }, NOW);
  assert.equal(state.conversations['cid-zombie'].state, 'HIBERNATING');
  assert.equal(state.conversations['cid-zombie'].nextPingAt, null);
});

// ---------------------------------------------------------------------------------------------
// decide(): expired-first, last hot slot, heavy fast compaction
// ---------------------------------------------------------------------------------------------

test('an expired window hibernates before awaitingAccountWarm or the cache-limit notice', () => {
  const decision = decide({
    record: rec({
      windowEndsAt: new Date(NOW - 1000).toISOString(),
      awaitingAccountWarm: true,
      contextOverCacheLimit: true,
    }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'hibernate');
  assert.equal(decision.reason, 'window_closed');
});

test('an already-hibernating conversation is not re-hibernated every tick', () => {
  const decision = decide({
    record: rec({ state: 'HIBERNATING', windowEndsAt: new Date(NOW - 1000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(decision.action, 'idle');
  assert.equal(decision.reason, 'hibernating');
});

test('four ticks on a conversation that expired hours ago write exactly one breakpoint', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 12,
    lastUserInputStepIndex: 9,
    contextTokens: 405673,
    model: 'MODEL_PLACEHOLDER_M532',
    modelLabel: 'Gemini 4 Neon (High)',
    state: 'WARM',
    ttlMs: 165000,
    windowEndsAt: new Date(NOW - 11 * 3600000).toISOString(),
    nextPingAt: new Date(NOW - 10 * 3600000).toISOString(),
  });

  const writes = [];
  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return { trajectorySummaries: { 'cid-1': { stepCount: 12, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 9, lastUserInputTime: new Date(NOW - 11 * 3600000).toISOString() } } };
    },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: new Date(NOW - 11 * 3600000).toISOString() } },
          { type: 'CORTEX_STEP_TYPE_CHECKPOINT', metadata: { createdAt: new Date(NOW - 10 * 3600000).toISOString() } },
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { inputTokens: '1000', cacheReadTokens: '404673' } } },
        ],
      };
    },
    async getGeneratorMetadata() { return { generatorMetadata: [] }; },
    async getCascadeTrajectory(id, opts) {
      if (!opts || opts.verbosity === undefined) writes.push(id);
      return { trajectory: { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: new Date(NOW - 11 * 3600000).toISOString() } }], generatorMetadata: [] }, numTotalSteps: 1 };
    },
    async sendUserCascadeMessage() { throw new Error('no ping may be sent'); },
    async revertToCascadeStep() {},
  };

  for (let i = 0; i < 4; i += 1) {
    await tick({
      ls, state, config, now: NOW + i * 5600, save: false, reload: false,
      audit: false,
    });
  }

  assert.equal(writes.length, 1, 'one breakpoint, not four');
  assert.equal(record.state, 'HIBERNATING');
});

test('the last hot slot compacts while the cache is warm and the window nearly over', () => {
  const compact = decide({
    record: rec({ windowEndsAt: new Date(NOW + 60000).toISOString(), lastValidPingAt: new Date(NOW - 20000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.equal(compact.action, 'compact');
  assert.equal(compact.reason, 'last_hot_slot');

  const cold = decide({
    record: rec({ windowEndsAt: new Date(NOW + 60000).toISOString(), lastValidPingAt: new Date(NOW - 600000).toISOString(), settledAt: null }),
    config,
    nowMs: NOW,
  });
  assert.equal(cold.action, 'ping', 'a cold cache is never compacted — that would be a full-price read');
});

test('a heavy 392K conversation compacts after 6 idle minutes instead of pinging for 45', () => {
  const heavy = rec({
    contextTokens: 391795,
    windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
    // The user stopped 7 minutes ago; our own pings kept the cache warm since then.
    lastValidPingAt: new Date(NOW - 140000).toISOString(),
    settledAt: new Date(NOW - 7 * 60000).toISOString(),
    lastResponseAt: new Date(NOW - 7 * 60000).toISOString(),
  });
  const decision = decide({ record: heavy, config, nowMs: NOW });
  assert.equal(decision.action, 'compact');
  assert.equal(decision.reason, 'heavy_hot_compaction');

  const notIdleEnough = decide({
    record: rec({ contextTokens: 391795, lastValidPingAt: new Date(NOW - 140000).toISOString(), settledAt: new Date(NOW - 60000).toISOString(), lastResponseAt: new Date(NOW - 60000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.notEqual(notIdleEnough.reason, 'heavy_hot_compaction');

  const coldCache = decide({
    record: rec({
      contextTokens: 391795,
      lastValidPingAt: new Date(NOW - 10 * 60000).toISOString(),
      settledAt: new Date(NOW - 7 * 60000).toISOString(),
      lastResponseAt: new Date(NOW - 7 * 60000).toISOString(),
    }),
    config,
    nowMs: NOW,
  });
  assert.notEqual(coldCache.reason, 'heavy_hot_compaction', 'a cold cache is never compacted');

  const small = decide({
    record: rec({ contextTokens: 200000, lastValidPingAt: new Date(NOW - 140000).toISOString(), settledAt: new Date(NOW - 7 * 60000).toISOString(), lastResponseAt: new Date(NOW - 7 * 60000).toISOString() }),
    config,
    nowMs: NOW,
  });
  assert.notEqual(small.reason, 'heavy_hot_compaction', 'under the heavy threshold it keeps warming');
});

// ---------------------------------------------------------------------------------------------
// Zero cold-ping gate
// ---------------------------------------------------------------------------------------------

function gateLs(record) {
  const calls = { send: 0, handoff: 0 };
  return {
    calls,
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': { stepCount: 10, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 9, lastUserInputTime: new Date(NOW - 60000).toISOString() } } }; },
    async getTrajectorySteps() { return { steps: [] }; },
    async getGeneratorMetadata() { return { generatorMetadata: [] }; },
    async getCascadeTrajectory() { calls.handoff += 1; return { trajectory: { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: new Date(NOW - 60000).toISOString() } }], generatorMetadata: [] }, numTotalSteps: 1 }; },
    async sendUserCascadeMessage() { calls.send += 1; },
    async revertToCascadeStep() {},
  };
}

test('a physically cold cache never gets the 0% ping: it hibernates with a breakpoint', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 10,
    lastUserInputStepIndex: 9,
    contextTokens: 392000,
    model: 'MODEL_PLACEHOLDER_M532',
    modelLabel: 'Gemini 4 Neon (High)',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    state: 'WARM',
    ttlMs: 165000,
    windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    // Four hours since anything touched the cache.
    lastValidPingAt: new Date(NOW - 4 * 3600000).toISOString(),
    settledAt: new Date(NOW - 4 * 3600000).toISOString(),
  });

  const ls = gateLs(record);
  const result = await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(ls.calls.send, 0, 'no ping was sent');
  assert.equal(record.state, 'HIBERNATING');
  assert.equal(record.hibernateReason, 'cache_expired_idle');
  assert.ok(ls.calls.handoff > 0, 'a breakpoint is still written');
  assert.notEqual(result.action, 'ping');
});

test('a warm cache still gets pinged inside the window', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    stepCount: 10,
    lastUserInputStepIndex: 9,
    contextTokens: 250000,
    model: 'MODEL_PLACEHOLDER_M532',
    modelLabel: 'Gemini 4 Neon (High)',
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    state: 'WARM',
    ttlMs: 165000,
    windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    lastValidPingAt: new Date(NOW - 60000).toISOString(),
    settledAt: new Date(NOW - 60000).toISOString(),
  });

  const ls = gateLs(record);
  ls.getTrajectorySteps = async () => ({ steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { inputTokens: '4000', cacheReadTokens: '246000' } } }] });
  await tick({ ls, state, config, now: NOW, save: false, audit: false, reload: false });
  assert.equal(ls.calls.send, 1, 'a warm cache is worth one ping');
  assert.ok(record.lastValidPingAt, 'a real hit records the touch');
});

// ---------------------------------------------------------------------------------------------
// Non-blocking quota settlement
// ---------------------------------------------------------------------------------------------

function quotaLs(fractions) {
  let index = 0;
  return {
    async getUserStatus() {
      const value = fractions[Math.min(index, fractions.length - 1)];
      index += 1;
      return {
        userStatus: {
          planStatus: {},
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: value } }],
          },
        },
      };
    },
  };
}

test('the quota check settles over two later ticks instead of sleeping in the ping', async () => {
  const record = rec({
    pendingQuotaCheck: { beforeFraction: 0.9, budgetPercent: 90, dueAt: new Date(NOW).toISOString(), firstSample: null, usage: { inputTokens: '4000', cacheReadTokens: '246000' } },
  });

  const first = await processPendingQuotaCheck({ ls: quotaLs([0.85, 0.85, 0.85]), record, config, now: NOW, audit: false });
  assert.equal(first.stage, 'first');
  assert.equal(record.pendingQuotaCheck.firstSample, 0.85);
  assert.ok(Date.parse(record.pendingQuotaCheck.dueAt) > NOW, 'the second read is scheduled, not awaited');

  const second = await processPendingQuotaCheck({
    ls: quotaLs([0.85]), record, config, now: NOW + config.quotaSettleMs, audit: false,
  });
  assert.equal(second.stage, 'settled');
  assert.equal(record.pendingQuotaCheck, null);
});

test('UI prefers live dual quota and renders distinct reasons; config and compact action are wired', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  state.accountHash = 'test-account';
  state.viewCascadeId = state.activeCascadeId = 'mock';
  const record = Object.assign(getConversation(state, 'mock', NOW), rec({
    cascadeId: 'mock', budgetPercent: 40, nextPingAt: new Date(NOW + 50000).toISOString(),
  }));
  const calls = [];
  const act = createActions({ readState: () => state, persist() {}, now: () => NOW, compact: (id) => { calls.push(id); return { ok: true }; } });
  const groups = [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.6 }, { bucketId: 'gemini-weekly', remainingFraction: 0.24 }] }];
  assert.equal((await act('quota-groups', { groups })).ok, true);
  const raw = { accountHash: state.accountHash, models: [{ model: record.model, label: record.modelLabel, rawFraction: 0.5 }] };
  const quota = quotaWithGroups(raw, state);
  assert.equal(quotaWithGroups({ ...raw, accountHash: 'other' }, state).models[0].remainingFraction, undefined);
  const patch = { heavyCompactMinTokens: 350000, heavyCompactIdleMinutes: 10 };
  assert.equal(validatePatch(patch).ok, true);
  const build = () => buildUiState({ state, now: NOW, quota, config: { ...config, minQuotaPercent: 4, ...patch } });
  const ui = build();
  assert.match(ui.view.modelText, /额度 24% \(5h 60% · 7天 24%\)/);
  assert.equal(ui.view.nextPingMs, 50000);
  assert.equal(ui.view.canHotCompact, true);
  assert.deepEqual({ heavyCompactMinTokens: ui.config.heavyCompactMinTokens, heavyCompactIdleMinutes: ui.config.heavyCompactIdleMinutes }, patch);
  assert.equal((await act('compact-now')).ok, true);
  assert.deepEqual(calls, ['mock']);
  record.state = 'TRIPPED';
  for (const [reason, text] of [['cache_miss', '缓存未命中'], ['marginal_cost', '单次扣费过高']]) {
    record.tripReason = reason;
    assert.equal(build().capsule.text, `已暂停 · ${text}`);
    assert.equal(summarizeAudit({ type: 'trip', reason, quotaPercent: 40 }), text);
  }
});

test('an unsettled quota sample is retried instead of guessed', async () => {
  const record = rec({
    pendingQuotaCheck: { beforeFraction: 0.9, budgetPercent: 90, dueAt: new Date(NOW).toISOString(), firstSample: 0.85, usage: { inputTokens: '1', cacheReadTokens: '9999' } },
  });
  const result = await processPendingQuotaCheck({ ls: quotaLs([0.8]), record, config, now: NOW, audit: false });
  assert.equal(result.stage, 'unsettled');
  assert.equal(record.pendingQuotaCheck.firstSample, 0.8);
});

test('a settled expensive ping trips the marginal-cost breaker off the hot path', async () => {
  const record = rec({
    pendingQuotaCheck: { beforeFraction: 0.9, dueAt: new Date(NOW).toISOString(), firstSample: 0.8, usage: { inputTokens: '20000', cacheReadTokens: '230000' } },
  });
  const result = await processPendingQuotaCheck({ ls: quotaLs([0.8]), record, config, now: NOW, audit: false });
  assert.equal(result.stage, 'settled');
  assert.equal(record.state, 'TRIPPED');
  assert.equal(record.tripReason, 'marginal_cost');
});

// ---------------------------------------------------------------------------------------------
// Account switch: the 5-hour reset is not a new account
// ---------------------------------------------------------------------------------------------

test('dual buckets match by model family, preserve raw quota and take the lowest valid fraction', () => {
  const makeModel = (label, model, remainingFraction) => ({ label, model, quotaInfo: { remainingFraction } });
  const parsed = parseUserStatus({ cascadeModelConfigData: { clientModelConfigs: [
    makeModel('Gemini 4 Neon (High)', 'neon', 0.8), makeModel('Claude Opus', 'opus', 0.9),
    makeModel('Orchestrator (Argon)', 'argon', 0.04), makeModel('Gemini Carbon', 'carbon', 0.015),
  ] } });
  const groups = [
    { displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-weekly', remainingFraction: 0.03, resetTimeMs: NOW },
      { bucketId: 'gemini-5h', remainingFraction: 1 },
      { bucketId: 'gemini-weekly', remainingFraction: 0, disabled: true },
    ] },
    { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-5h', remainingFraction: 0.5 }] },
    { displayName: 'Argon', buckets: [{ bucketId: 'argon-cap', window: 'weekly', remainingFraction: 0 }] },
  ];
  const quota = mergeQuotaGroups(parsed, groups);
  assert.equal(budgetPercent(parsed, 'neon'), 80, 'unlabelled raw fraction survives without a reset time');
  assert.equal(budgetPercent(quota, 'neon'), 3);
  assert.equal(budgetPercent(quota, 'opus'), 50);
  assert.equal(budgetPercent(quota, 'argon'), 0);
  assert.equal(budgetPercent(quota, 'carbon'), 1.5, 'raw may still be the lower bound');
  assert.equal(quota.models[0].limitingWindow, '7d');
  assert.equal(quota.models[0].fiveHourPercent, 100);
  assert.equal(quota.models[0].sevenDayPercent, 3);
  assert.equal(quota.models[0].sevenDayResetTime, NOW);
  assert.equal(decide({ record: rec(), config: { ...config, minQuotaPercent: 4 }, nowMs: NOW, quotaPercent: budgetPercent(quota, 'neon') }).reason, 'budget_floor');
});

test('LS quota-summary response supplies exact windows even when the page and raw fraction are absent', async () => {
  const ls = {
    async getUserStatus() { return { userStatus: { userId: 'test-user', cascadeModelConfigData: {
      clientModelConfigs: [{ label: 'Gemini Neon', model: 'neon', quotaInfo: {} }],
    } } }; },
    async getUserQuotaSummary() { return { response: { groups: [{ displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-5h', remainingFraction: 0.02 },
      { bucketId: 'gemini-weekly', remainingFraction: 0.24, resetTime: new Date(NOW).toISOString() },
    ] }] } }; },
  };
  const quota = await readQuota(ls);
  assert.equal(budgetPercent(quota, 'neon'), 2);
  assert.equal(quota.models[0].sevenDayResetTime, NOW);
  const olderGroups = { accountHash: quota.accountHash, groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0 }] }] };
  assert.equal(quotaWithGroups(quota, { quotaGroups: olderGroups }), quota);
});

test('high hit and low fresh input overrule account-wide delta, but never the budget floor', () => {
  const sample = { beforeFraction: 0.43, afterFraction: 0.4, usage: { inputTokens: 2100, cacheReadTokens: 170000 }, minQuotaPercent: 4 };
  assert.deepEqual(evaluateGuard({ ...sample, budgetPercent: 40 }).reasons, []);
  assert.deepEqual(evaluateGuard({ ...sample, budgetPercent: 3 }).reasons, ['budget_floor']);
  assert.deepEqual(evaluateGuard({ ...sample, usage: { cacheReadTokens: 170000 } }).reasons, ['marginal_cost']);
});

test('a running session, account switch, or step growth elsewhere invalidates a pending sample before dueAt', async () => {
  const pending = { accountHash: 'A', totalStepsAtPing: 30, stepsAtPing: { watched: 20, other: 10 }, dueAt: new Date(NOW + 60000).toISOString() };
  for (const [accountHash, summaries] of [
    ['B', []],
    ['A', [{ cascadeId: 'other', stepCount: 10, status: 'CASCADE_RUN_STATUS_RUNNING' }]],
    ['A', [{ cascadeId: 'watched', stepCount: 19 }, { cascadeId: 'other', stepCount: 11 }]],
  ]) {
    const record = rec({ pendingQuotaCheck: pending });
    const result = await processPendingQuotaCheck({ ls: {}, state: { accountHash }, summaries, record, config, now: NOW, audit: false });
    assert.equal(result.stage, 'discarded');
    assert.equal(record.pendingQuotaCheck, null);
  }
});

test('v6 clears old marginal-cost trips without reviving expired windows or clearing other trips', () => {
  const base = { state: 'TRIPPED', tripReason: 'marginal_cost', pendingQuotaCheck: {} };
  const state = normalizeState({ version: 5, conversations: {
    warm: { ...base, windowEndsAt: new Date(NOW + 1).toISOString() },
    cold: { ...base, windowEndsAt: new Date(NOW - 1).toISOString() },
    guard: { ...base, tripReason: 'budget_floor' },
  } }, NOW);
  assert.equal(state.version, 9);
  assert.equal(state.conversations.warm.state, 'WARM');
  assert.equal(state.conversations.cold.state, 'HIBERNATING');
  assert.equal(state.conversations.cold.tripReason, null);
  assert.equal(state.conversations.cold.pendingQuotaCheck, null);
  assert.equal(state.conversations.guard.tripReason, 'budget_floor');
});

test('a rising remainingFraction on the same account is a reset, not a switch', () => {
  const state = { accountHash: 'aaaaaaaaaaaa', lastRemainingFraction: 0.2 };
  const event = detectAccountSwitch(state, {
    accountHash: 'aaaaaaaaaaaa',
    models: [{ model: 'M532', remainingFraction: 0.9 }],
  });
  assert.equal(event.switched, false);
  assert.equal(event.reason, 'account_same');
});

test('a different accountHash is still a switch', () => {
  const state = { accountHash: 'aaaaaaaaaaaa' };
  const event = detectAccountSwitch(state, { accountHash: 'bbbbbbbbbbbb', models: [] });
  assert.equal(event.switched, true);
  assert.equal(event.reason, 'account_changed');
});

test('without any account identity a fraction jump is not called a switch', () => {
  const state = { accountHash: null, lastRemainingFraction: 0.2 };
  const event = detectAccountSwitch(state, { accountHash: null, models: [{ model: 'M532', remainingFraction: 0.9 }] });
  assert.equal(event.switched, false, 'a 5-hour reset also jumps upward');
  assert.equal(event.reason, 'no-signal');
  assert.equal(state.lastRemainingFraction, 0.9, 'the fraction is still recorded');
});

// ---------------------------------------------------------------------------------------------
// Request template replay
// ---------------------------------------------------------------------------------------------

const TEMPLATE = {
  cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', thinkingLevel: 'THINKING_LEVEL_HIGH' } },
  metadata: { clientVersion: 'test-client' },
  clientType: 'CLIENT_TYPE_CHAT',
};

const checkpointStep = { type: 'CORTEX_STEP_TYPE_CHECKPOINT', metadata: {
  createdAt: new Date(NOW - 30_000).toISOString(), modelUsage: { inputTokens: '392000', outputTokens: '8000' },
} };

test('attach and first refresh measure the real end of a paged trajectory', async () => {
  const ls = {
    async getCascadeTrajectory() { return { numTotalSteps: 356, trajectory: {
      steps: Array(100).fill({ type: 'generic' }),
      generatorMetadata: [{ chatModel: { model: 'neon', chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 392000 } } } }],
    } }; },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'paged': { stepCount: 356 } } }; },
    async getTrajectorySteps(_id, offset) { assert.equal(offset, 336); return { steps: [...Array(19).fill({ type: 'generic' }), checkpointStep] }; },
  };
  const attached = await attachConversation({ ls, state: defaultState(NOW), cascadeId: 'paged', config, now: NOW });
  const first = { cascadeId: 'paged', stepCount: 0 };
  await refreshConversation({ ls, record: first, now: NOW });
  for (const record of [attached, first]) {
    assert.equal(record.contextTokens, 20000);
    assert.equal(record.lastCheckpointIdx, 355);
    assert.equal(record.stepCount, 356);
  }
  assert.equal(attached.windowEndsAt, new Date(NOW - 30_000 + config.targetWarmMinutes * 60000).toISOString());
  assert.equal(attached.lastResponseAt, checkpointStep.metadata.createdAt);
});

test('successful compaction immediately updates context and sleeps without a countdown', async () => {
  const state = defaultState(NOW);
  arm(state, NOW);
  const record = Object.assign(getConversation(state, 'compact-test', NOW), rec({
    cascadeId: 'compact-test', contextTokens: 392000, stepCount: 356, cascadeConfig: TEMPLATE.cascadeConfig,
  }));
  const offsets = [];
  const ls = {
    async getCascadeTrajectory() { return { trajectory: {} }; },
    async sendUserCascadeMessage(body) { assert.deepEqual(body.items, compactItems()); },
    async getTrajectorySteps(_id, offset) {
      offsets.push(offset);
      return { steps: offset === 356 ? [checkpointStep] : [...Array(20).fill({ type: 'generic' }), checkpointStep] };
    },
  };
  const result = await runCompact({ ls, state, record, config, now: NOW, audit: false });
  assert.equal(result.ok, true);
  assert.deepEqual(offsets, [356, 336]);
  assert.equal(record.contextTokens, 20000);
  assert.equal(record.compactedRecently, true);
  assert.equal(record.nextPingAt, null);
  assert.equal(record.state, 'HIBERNATING');
  state.viewCascadeId = record.cascadeId;
  assert.equal(buildUiState({ state, config, now: NOW }).view.contextLabel, '已压缩 · 免保活');
});

test('ping, compact and refresh discard a template from a different model', async () => {
  const cascadeConfig = { plannerConfig: { planModel: 'other-model', toolConfig: {} } };
  const inputs = { cascadeId: 'mock', config, cascadeConfig, template: TEMPLATE };
  for (const makeRequest of [pingRequest, compactRequest]) {
    const body = makeRequest(inputs);
    assert.equal(body.cascadeConfig, cascadeConfig);
    assert.equal(body.metadata, undefined);
    assert.equal(body.clientType, undefined);
  }
  const record = rec({ stepCount: 1, requestTemplate: TEMPLATE });
  await refreshConversation({ record, now: NOW, ls: { async getTrajectorySteps() { return { steps: [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userConfig: cascadeConfig } },
  ] }; } } });
  assert.equal(record.model, 'other-model');
  assert.equal(record.requestTemplate, null);
});

test('a ping replays the captured template and only replaces items', () => {
  const body = pingRequest({ cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: TEMPLATE.cascadeConfig.plannerConfig.planModel } }, template: TEMPLATE });
  assert.equal(body.cascadeId, 'cid-1');
  assert.equal(body.cascadeConfig.plannerConfig.planModel, 'MODEL_PLACEHOLDER_M532', 'the template config wins');
  assert.equal(body.cascadeConfig.plannerConfig.thinkingLevel, 'THINKING_LEVEL_HIGH', 'the thinking tier survives');
  assert.deepEqual(body.metadata, { clientVersion: 'test-client' });
  assert.equal(body.clientType, 'CLIENT_TYPE_CHAT');
  assert.equal(body.items.length, 1);
  assert.ok(body.items[0].text.length > 0);
});

test('a compaction replays the same template', () => {
  const body = compactRequest({ cascadeId: 'cid-1', cascadeConfig: null, template: TEMPLATE });
  assert.equal(body.cascadeConfig.plannerConfig.thinkingLevel, 'THINKING_LEVEL_HIGH');
  assert.deepEqual(body.items, compactItems());
});

test('a template without items in it cannot smuggle an items array through', () => {
  const body = pingRequest({ cascadeId: 'cid-1', config, cascadeConfig: null, template: { ...TEMPLATE, items: [{ text: 'boom' }] } });
  assert.equal(body.items.length, 1);
  assert.notEqual(body.items[0].text, 'boom', 'items are always ember-owned');
});

test('sanitizeTemplate keeps only the cache-identity keys', () => {
  const clean = sanitizeTemplate({ ...TEMPLATE, items: [{ text: 'x' }], evil: { a: 1 }, metadata: {
    ...TEMPLATE.metadata, requestId: 'request', clientMessageId: 'message', invocationId: 'invoke', timestamp: 1, createdAt: 'old',
  } });
  assert.deepEqual(Object.keys(clean).sort(), ['cascadeConfig', 'clientType', 'metadata']);
  assert.deepEqual(clean.metadata, TEMPLATE.metadata);
  assert.equal(sanitizeTemplate({ metadata: {} }), null, 'a template needs a cascadeConfig');
  assert.equal(sanitizeTemplate(null), null);
  assert.equal(sanitizeTemplate({ cascadeConfig: {} }).clientType, undefined);
});

test('lastTouchOf prefers a valid ping over a stale one', () => {
  const touch = lastTouchOf({
    lastPingAt: new Date(NOW - 4 * 3600000).toISOString(),
    lastValidPingAt: new Date(NOW - 60000).toISOString(),
    settledAt: new Date(NOW - 120000).toISOString(),
  });
  assert.equal(touch, NOW - 60000);
});

// ---------------------------------------------------------------------------------------------
// UI honesty
// ---------------------------------------------------------------------------------------------

function uiOf(record) {
  return buildUiState({
    state: { armed: true, viewCascadeId: 'cid-1', learners: {}, conversations: { 'cid-1': record } },
    config,
    audit: [],
    now: NOW,
  });
}

test('an expired window is never described as warming', () => {
  const ui = uiOf(rec({ windowEndsAt: new Date(NOW - 4 * 3600000).toISOString() }));
  assert.equal(ui.view.warming, false);
  assert.equal(ui.view.remainingText, '无需保活');
  assert.equal(ui.view.warmText, '无需保活');
  assert.equal(ui.capsule.text.includes('保温'), false, 'no 保温 0分 line');
});

test('an awaiting-warm conversation is not described as warming', () => {
  const ui = uiOf(rec({ awaitingAccountWarm: true }));
  assert.equal(ui.view.warming, false);
  assert.equal(ui.view.notice.kind, 'account');
});

test('a four-hour-old cache is shown as cold, with the last hit as a footnote', () => {
  const ui = uiOf(rec({
    lastHitRate: 0.99,
    lastPingAt: new Date(NOW - 4 * 3600000).toISOString(),
    lastValidPingAt: new Date(NOW - 4 * 3600000).toISOString(),
    settledAt: new Date(NOW - 4 * 3600000).toISOString(),
  }));
  assert.equal(ui.view.physicallyHot, false);
  assert.equal(ui.view.cacheText, '已冷却');
  assert.equal(ui.view.cacheSub, '上次命中 99%');
  assert.equal(ui.view.hitText, '—', 'the pill does not claim a live hit rate');
});

test('a physically warm cache shows the hit rate and the countdown', () => {
  const ui = uiOf(rec({
    lastHitRate: 0.99,
    turnHitRate: 0.98,
    lastPingAt: new Date(NOW - 20000).toISOString(),
    nextPingAt: new Date(NOW + 50000).toISOString(),
    lastValidPingAt: new Date(NOW - 20000).toISOString(),
    settledAt: new Date(NOW - 60000).toISOString(),
  }));
  assert.equal(ui.view.physicallyHot, true);
  assert.equal(ui.view.cacheText, '99% 命中');
  assert.match(ui.view.cacheSub, /^\d\d:\d\d 后续命$/);
});

test('a transient send_error retries quickly while hot instead of sleeping a full interval', async () => {
  const state = {
    version: 6,
    armed: true,
    accountHash: null,
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 120000, warmGapMs: 89000, coldGapMs: null, samples: 4, label: 'Gemini 4 Neon (High)' } },
    conversations: {},
  };
  const record = rec({
    cascadeId: 'cid-eof',
    attachedAt: new Date(NOW - 400000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    stepCount: 20,
    lastUserInputStepIndex: 18,
    lastUserInputTime: new Date(NOW - 400000).toISOString(),
    contextTokens: 122000,
    ttlMs: 120000,
    pingIntervalMs: 102000,
    pings: 4,
    lastHitRate: 0.984,
    lastValidPingAt: new Date(NOW - 103000).toISOString(),
    lastTouchAt: new Date(NOW - 103000).toISOString(),
    settledAt: new Date(NOW - 384000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    windowEndsAt: new Date(NOW + 38 * 60000).toISOString(),
  });
  state.conversations['cid-eof'] = record;

  let attempts = 0;
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'a@test.invalid',
          cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.95 } }] },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-eof': { stepCount: 20, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 18, lastUserInputTime: new Date(NOW - 400000).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() { attempts += 1; },
    async getTrajectorySteps() {
      if (attempts === 1) {
        return { steps: [{ type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', errorMessage: { error: { shortError: 'API error: EOF' } } }] };
      }
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { modelUsage: { inputTokens: '2049', cacheReadTokens: '123054', outputTokens: '12' } },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  // Attempt 1 hits transient EOF at gap 103 s (29 s hot headroom left before 132 s gate):
  // must schedule a fast 8 s retry, keep the 98.4% hit rate, and NOT sleep 102 s into hibernation.
  const first = await tick({ ls, state, config, now: NOW, save: false, reload: false, audit: false });
  assert.equal(first.reason, 'ping_failed:send_error');
  assert.equal(record.state, 'WARM');
  assert.equal(record.pings, 4);
  assert.equal(record.lastHitRate, 0.984);
  assert.equal(record.consecutivePingErrors, 1);
  const retryDelay = Date.parse(record.nextPingAt) - NOW;
  assert.ok(retryDelay >= 3000 && retryDelay <= 8000, `expected fast retry (3-8 s), got ${retryDelay} ms`);

  // Attempt 2 fires 8 s later (gap 111 s < 132 s), succeeds with 98.4% hit, and keeps warming.
  const second = await tick({ ls, state, config, now: NOW + retryDelay, save: false, reload: false, audit: false });
  assert.equal(second.reason, 'ping_ok');
  assert.equal(record.state, 'WARM');
  assert.equal(record.pings, 5);
  assert.equal(record.consecutivePingErrors, 0);
  assert.ok(record.lastHitRate > 0.98);
});

test('missing usage telemetry on an ok ping never poisons TTL or stalls lastTouchAt', async () => {
  const state = {
    version: 6,
    armed: true,
    accountHash: null,
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 190000, warmGapMs: 161500, coldGapMs: null, samples: 6, label: 'Gemini 4 Neon (High)' } },
    conversations: {},
  };
  const record = rec({
    cascadeId: 'cid-nousage',
    attachedAt: new Date(NOW - 400000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    stepCount: 20,
    lastUserInputStepIndex: 18,
    lastUserInputTime: new Date(NOW - 400000).toISOString(),
    contextTokens: 166000,
    ttlMs: 210000,
    pingIntervalMs: 178500,
    pings: 3,
    lastHitRate: 0.988,
    lastValidPingAt: new Date(NOW - 179000).toISOString(),
    lastTouchAt: new Date(NOW - 179000).toISOString(),
    settledAt: new Date(NOW - 600000).toISOString(),
    nextPingAt: new Date(NOW - 1000).toISOString(),
    windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
  });
  state.conversations['cid-nousage'] = record;

  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'a@test.invalid',
          cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.90 } }] },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-nousage': { stepCount: 20, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 18, lastUserInputTime: new Date(NOW - 400000).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() {},
    async getTrajectorySteps() { return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: {} }] }; },
    async revertToCascadeStep() {},
  };

  const result = await tick({
    ls, state, config: normalizeConfig({ pingSettleTimeoutMs: 6000, pollIntervalMs: 1000 }),
    now: NOW, save: false, reload: false, audit: false,
  });
  assert.equal(result.reason, 'ping_ok');
  assert.equal(state.learners.MODEL_PLACEHOLDER_M532.ttlMs, 190000, 'missing usage must not slash TTL');
  assert.equal(record.ttlMs, 190000);
  assert.equal(record.lastHitRate, 0.988, 'preserve previous known hit rate');
  assert.equal(record.lastTouchAt, new Date(NOW).toISOString(), 'completed ping still advances lastTouchAt');
});

test('per-window customWarmMinutes overrides global default independently per conversation', async () => {
  const { createApi, createActions } = await import('../src/api.mjs');
  const { effectiveWarmMinutes } = await import('../src/ttl.mjs');
  const { startWindow } = await import('../src/scheduler.mjs');

  const state = {
    version: 6,
    armed: true,
    viewCascadeId: 'cid-a',
    activeCascadeId: 'cid-a',
    config: normalizeConfig({ targetWarmMinutes: 45 }),
    learners: {},
    conversations: {
      'cid-a': rec({ cascadeId: 'cid-a', state: 'WARM', settledAt: new Date(NOW).toISOString(), windowEndsAt: new Date(NOW + 45 * 60000).toISOString() }),
      'cid-b': rec({ cascadeId: 'cid-b', state: 'WARM', settledAt: new Date(NOW).toISOString(), windowEndsAt: new Date(NOW + 45 * 60000).toISOString() }),
    },
  };
  const readConfig = () => normalizeConfig(state.config);
  const api = createApi({
    readState: () => state,
    readConfig,
    persist: () => {},
    act: createActions({ readState: () => state, readConfig, persist: () => {}, now: () => NOW }),
    now: () => NOW,
  });

  // Set cid-a independently to 90 min; cid-b stays on global default 45 min.
  const r1 = await api({ method: 'POST', path: '/api/action', body: { action: 'set-warm-minutes', cascadeId: 'cid-a', minutes: 90 } });
  assert.equal(r1.status, 200);
  assert.equal(state.conversations['cid-a'].customWarmMinutes, 90);
  assert.equal(effectiveWarmMinutes(state.conversations['cid-a'], readConfig()), 90);
  assert.equal(effectiveWarmMinutes(state.conversations['cid-b'], readConfig()), 45);
  assert.equal(Date.parse(state.conversations['cid-a'].windowEndsAt), NOW + 90 * 60000);

  // Changing global default to 30 min updates cid-b immediately, but leaves cid-a at 90 min.
  const r2 = await api({ method: 'POST', path: '/api/config', body: { patch: { targetWarmMinutes: 30 } } });
  assert.equal(r2.status, 200);
  assert.equal(Date.parse(state.conversations['cid-b'].windowEndsAt), NOW + 30 * 60000);
  assert.equal(Date.parse(state.conversations['cid-a'].windowEndsAt), NOW + 90 * 60000);

  // startWindow honors the per-window override on subsequent turns too.
  startWindow({ record: state.conversations['cid-a'], config: readConfig(), now: NOW + 1000 });
  assert.equal(Date.parse(state.conversations['cid-a'].windowEndsAt), NOW + 1000 + 90 * 60000);

  // Resetting cid-a back to default (minutes: null) follows the global default again.
  const r3 = await api({ method: 'POST', path: '/api/action', body: { action: 'set-warm-minutes', cascadeId: 'cid-a', minutes: null } });
  assert.equal(r3.status, 200);
  assert.equal(state.conversations['cid-a'].customWarmMinutes, null);
  assert.equal(effectiveWarmMinutes(state.conversations['cid-a'], readConfig()), 30);
  assert.equal(Date.parse(state.conversations['cid-a'].windowEndsAt), NOW + 30 * 60000);
});

test('viewing an unattached old history conversation never triggers user_return or cold pings', async () => {
  const twoWeeksAgo = new Date(NOW - 13 * 86400000).toISOString();
  const state = {
    version: 7,
    armed: true,
    accountHash: 'aaaaaaaaaaaa',
    viewCascadeId: 'cid-ancient',
    activeCascadeId: null,
    config: normalizeConfig({ targetWarmMinutes: 45 }),
    learners: {},
    conversations: {},
  };
  let pingSent = 0;
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Hydrogen (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' }, quotaInfo: { remainingFraction: 0.95 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-ancient': {
            summary: '13-day-old chat',
            stepCount: 126,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputStepIndex: 124,
            lastUserInputTime: twoWeeksAgo,
          },
        },
      };
    },
    async getCascadeTrajectory() {
      return {
        trajectory: {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: twoWeeksAgo }, userInput: { userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M525', toolConfig: {} } } } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { finishedGeneratingAt: twoWeeksAgo, modelUsage: { model: 'MODEL_PLACEHOLDER_M525', inputTokens: '316476' } } },
          ],
          generatorMetadata: [],
        },
        numTotalSteps: 126,
      };
    },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: twoWeeksAgo }, userInput: { userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M525', toolConfig: {} } } } },
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { finishedGeneratingAt: twoWeeksAgo, modelUsage: { model: 'MODEL_PLACEHOLDER_M525', inputTokens: '316476' } } },
        ],
      };
    },
    async sendUserCascadeMessage() { pingSent += 1; },
  };

  const r1 = await tick({ ls, state, config: state.config, now: NOW, save: false, reload: false, audit: false });
  assert.equal(r1.reason, 'hibernating', 'ancient unattached conversation attaches straight into HIBERNATING');
  assert.equal(state.conversations['cid-ancient'].state, SCHEDULER_STATE.HIBERNATING);
  assert.equal(state.conversations['cid-ancient'].lastUserInputStepIndex, 124);
  assert.equal(pingSent, 0);

  // Subsequent ticks must still stay quiet.
  const r2 = await tick({ ls, state, config: state.config, now: NOW + 5 * 60000, save: false, reload: false, audit: false });
  assert.equal(r2.reason, 'hibernating');
  assert.equal(pingSent, 0);
});

test('background-task wakeup into RUNNING clears stale cache_miss trip and hit rate immediately', async () => {
  const state = {
    version: 7,
    armed: true,
    accountHash: 'aaaaaaaaaaaa',
    viewCascadeId: 'cid-bg',
    activeCascadeId: 'cid-bg',
    config: normalizeConfig({ targetWarmMinutes: 45 }),
    learners: {},
    conversations: {
      'cid-bg': rec({
        cascadeId: 'cid-bg',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.TRIPPED,
        tripReason: 'cache_miss',
        lastHitRate: 0.095,
        stepCount: 674,
        lastUserInputStepIndex: 639,
        lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
        contextTokens: 175521,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.88 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-bg': {
            summary: 'Background task woke up',
            stepCount: 703,
            status: 'CASCADE_RUN_STATUS_RUNNING',
            lastUserInputStepIndex: 639, // unchanged: background task callback, not user input
            lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
          },
        },
      };
    },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { finishedGeneratingAt: new Date(NOW - 2000).toISOString(), modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '3000', cacheReadTokens: '281000' } } },
        ],
      };
    },
  };

  const r = await tick({ ls, state, config: state.config, now: NOW, save: false, reload: false, audit: false });
  assert.equal(r.reason, 'conversation_busy');
  const conv = state.conversations['cid-bg'];
  assert.equal(conv.state, SCHEDULER_STATE.ACTIVE, 'stale cache_miss trip clears as soon as RUNNING resumes');
  assert.equal(conv.tripReason, null);
  assert.equal(conv.lastHitRate, null, 'stale 10% ping hit rate is cleared');
  assert.equal(conv.contextTokens, 284000);
});

test('settle anchors cache clock on server finishedGeneratingAt rather than delayed poll time', async () => {
  const finishedAt = NOW - 30000; // server finished 30 s before poll noticed IDLE
  const state = {
    version: 7,
    armed: true,
    accountHash: 'aaaaaaaaaaaa',
    viewCascadeId: 'cid-ts',
    activeCascadeId: 'cid-ts',
    config: normalizeConfig({ targetWarmMinutes: 45 }),
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 165000, samples: 2, label: 'Gemini 4 Neon (High)', history: [] } },
    conversations: {
      'cid-ts': rec({
        cascadeId: 'cid-ts',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        state: SCHEDULER_STATE.ACTIVE,
        activityPending: true,
        stepCount: 10,
        lastUserInputStepIndex: 8,
        lastUserInputTime: new Date(NOW - 60000).toISOString(),
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.9 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-ts': {
            summary: 'Exact server clock',
            stepCount: 12,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputStepIndex: 8,
            lastUserInputTime: new Date(NOW - 60000).toISOString(),
          },
        },
      };
    },
    async getTrajectorySteps() {
      return {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            metadata: {
              createdAt: new Date(NOW - 70000).toISOString(),
              finishedGeneratingAt: new Date(finishedAt).toISOString(),
              modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '4000', cacheReadTokens: '160000' },
            },
          },
        ],
      };
    },
  };

  const r = await tick({ ls, state, config: state.config, now: NOW, save: false, reload: false, audit: false });
  assert.equal(r.reason, 'settled');
  const conv = state.conversations['cid-ts'];
  assert.equal(Date.parse(conv.lastResponseAt), finishedAt);
  assert.equal(Date.parse(conv.lastTouchAt), finishedAt);
  assert.equal(lastTouchOf(conv), finishedAt, 'lastTouchOf uses server completion time, not delayed settledAt');
  const expectedInterval = Math.round(165000 * 0.85);
  assert.equal(Date.parse(conv.nextPingAt), finishedAt + expectedInterval, 'first ping fires on true server cadence');
  assert.equal(Date.parse(conv.windowEndsAt), NOW + 45 * 60000, 'user budget window still grants full 45 min');
});

test('stochastic single eviction re-warms a proven-warm session; second consecutive miss trips immediately', async () => {
  const cfg = normalizeConfig({ targetWarmMinutes: 45, pingSettleTimeoutMs: 5000, pollIntervalMs: 1000 });
  const state = {
    version: 7,
    armed: true,
    accountHash: null,
    viewCascadeId: 'cid-evict',
    activeCascadeId: 'cid-evict',
    config: cfg,
    learners: {
      MODEL_PLACEHOLDER_M532: {
        ttlMs: 190000,
        warmGapMs: 161500,
        coldGapMs: null,
        samples: 5,
        label: 'Gemini 4 Neon (High)',
        history: [
          { gapMs: 161500, warm: true },
          { gapMs: 161500, warm: true },
          { gapMs: 161500, warm: true },
        ],
      },
    },
    conversations: {
      'cid-evict': rec({
        cascadeId: 'cid-evict',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
        settledAt: new Date(NOW - 5 * 60000).toISOString(),
        lastValidPingAt: new Date(NOW - 120000).toISOString(),
        lastTouchAt: new Date(NOW - 120000).toISOString(),
        validPingsInWindow: 2,
        consecutiveCacheMisses: 0,
        turnHitRate: 0.98,
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW - 1000).toISOString(),
        windowEndsAt: new Date(NOW + 35 * 60000).toISOString(),
        expiringAt: new Date(NOW + 34 * 60000).toISOString(),
        contextTokens: 175000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.9 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-evict': {
            summary: 'Proven warm session',
            stepCount: 20,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputStepIndex: 18,
            lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
          },
        },
      };
    },
    async sendUserCascadeMessage() {},
    async getTrajectorySteps() {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '158000', cacheReadTokens: '17000', outputTokens: '20' } },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  // First miss after proven warm hits: learner steps down conservatively (190s * 0.88 = 167.2s), not 120s * 0.78 = 93.6s,
  // and the session stays WARM because the miss ping itself re-populated the prefix cache.
  const first = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(first.reason, 'ping_ok');
  const conv = state.conversations['cid-evict'];
  assert.equal(conv.state, SCHEDULER_STATE.WARM);
  assert.equal(conv.consecutiveCacheMisses, 1);
  assert.equal(Date.parse(conv.lastTouchAt), NOW, 're-warmed cache updates lastTouchAt');
  assert.equal(state.learners.MODEL_PLACEHOLDER_M532.ttlMs, Math.round(190000 * 0.88), 'isolated eviction steps down conservatively');

  // Second consecutive miss: must trip immediately and contract TTL sharply.
  const t2 = Date.parse(conv.nextPingAt) + 1000;
  const second = await tick({ ls, state, config: cfg, now: t2, save: false, reload: false, audit: false });
  assert.equal(second.reason, 'ping_tripped:cache_miss');
  assert.equal(conv.state, SCHEDULER_STATE.TRIPPED);
  assert.equal(conv.tripReason, 'cache_miss');
  assert.equal(conv.consecutiveCacheMisses, 2);
  assert.ok(state.learners.MODEL_PLACEHOLDER_M532.ttlMs < 130000, 'repeated miss pulls TTL down decisively');
});

test('runPing anchors lastTouchAt and nextPingAt on post-I/O server completion instead of pre-ping now', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4, pingSettleTimeoutMs: 120000 });
  const prevTouch = NOW - 160000;
  let currentClock = NOW;
  const serverFinish = NOW + 68000;
  const state = {
    version: 8,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: {
      MODEL_PLACEHOLDER_M532: { ttlMs: 190000, warmGapMs: 161500, coldGapMs: null, samples: 5, label: 'Gemini 4 Neon (High)', history: [] },
    },
    conversations: {
      'cid-slow-ping': rec({
        cascadeId: 'cid-slow-ping',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 5 * 60000).toISOString(),
        settledAt: new Date(prevTouch).toISOString(),
        lastResponseAt: new Date(prevTouch).toISOString(),
        lastValidPingAt: null,
        lastTouchAt: new Date(prevTouch).toISOString(),
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW - 1000).toISOString(),
        windowEndsAt: new Date(NOW + 40 * 60000).toISOString(),
        expiringAt: new Date(NOW + 39 * 60000).toISOString(),
        contextTokens: 118890,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.9 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-slow-ping': {
            summary: 'Slow TTFT ping',
            stepCount: 20,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputStepIndex: 18,
            lastUserInputTime: new Date(NOW - 5 * 60000).toISOString(),
          },
        },
      };
    },
    async sendUserCascadeMessage() {
      // Simulate 70 s of wall-clock latency inside pingConversation.
      currentClock = NOW + 70000;
    },
    async getTrajectorySteps() {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: {
            finishedGeneratingAt: new Date(serverFinish).toISOString(),
            modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '2109', cacheReadTokens: '117185', outputTokens: '21' },
          },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  const result = await tick({ ls, state, config: cfg, now: () => currentClock, save: false, reload: false, audit: false });
  assert.equal(result.reason, 'ping_ok');
  const conv = state.conversations['cid-slow-ping'];
  assert.equal(conv.lastGapMs, 160000, 'TTL learner observes pre-ping idle gap');
  assert.equal(Date.parse(conv.lastValidPingAt), serverFinish, 'lastValidPingAt anchored on server finishedGeneratingAt');
  assert.equal(Date.parse(conv.lastTouchAt), serverFinish, 'lastTouchAt anchored on server finishedGeneratingAt');
  assert.equal(Date.parse(conv.lastPingAt), NOW + 70000, 'lastPingAt uses post-I/O wall clock');
  assert.equal(Date.parse(conv.nextPingAt), serverFinish + conv.pingIntervalMs, 'nextPingAt counts from server completion, not pre-ping start');
});

test('v8 migration upgrades legacy 60 s pingSettleTimeoutMs to 120 s while keeping custom overrides', () => {
  const migrated = normalizeState({ version: 7, config: { pingSettleTimeoutMs: 60000 } }, NOW);
  assert.equal(migrated.version, 9);
  assert.equal(migrated.config.pingSettleTimeoutMs, 120000);

  const custom = normalizeState({ version: 7, config: { pingSettleTimeoutMs: 95000 } }, NOW);
  assert.equal(custom.config.pingSettleTimeoutMs, 95000);
});

test('UI labels above-gate hibernated sessions truthfully instead of saying 免保 / 无需保活', () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000 });
  const ui = buildUiState({
    state: {
      armed: true,
      viewCascadeId: 'cid-hib',
      learners: {},
      conversations: {
        'cid-hib': rec({
          cascadeId: 'cid-hib',
          title: 'Master Thesis Proposal Literature Review',
          contextTokens: 118890,
          state: SCHEDULER_STATE.HIBERNATING,
          hibernateReason: 'cache_expired_idle',
          lastPingOk: false,
          lastPingReason: 'no_response',
          lastHitRate: 0.982,
          lastTouchAt: new Date(NOW - 5 * 60000).toISOString(),
          lastValidPingAt: new Date(NOW - 5 * 60000).toISOString(),
          lastResponseAt: new Date(NOW - 8 * 60000).toISOString(),
          settledAt: new Date(NOW - 8 * 60000).toISOString(),
          windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
        }),
      },
    },
    config: cfg,
    audit: [],
    now: NOW,
  });

  assert.equal(ui.view.warming, false);
  assert.equal(ui.view.contextLabel, '已达标 · 已休眠');
  assert.equal(ui.view.remainingValue, '已休眠');
  assert.equal(ui.view.warmText, '续命超时休眠');
  assert.equal(ui.capsule.text, '119K · 已休眠');
  assert.ok(ui.view.notice?.text?.includes('续命等待超时'));
});

test('upstream offline defers pings with zero trajectory mutations and recovers seamlessly when network returns', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4 });
  const prevTouch = NOW - 162000;
  const state = {
    version: 8,
    armed: true,
    accountHash: null,
    viewCascadeId: 'cid-net',
    config: cfg,
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 190000, warmGapMs: 161500, coldGapMs: null, samples: 8, label: 'Gemini 4 Neon (High)', history: [] } },
    conversations: {
      'cid-net': rec({
        cascadeId: 'cid-net',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
        settledAt: new Date(NOW - 8 * 60000).toISOString(),
        lastResponseAt: new Date(NOW - 8 * 60000).toISOString(),
        lastValidPingAt: new Date(prevTouch).toISOString(),
        lastTouchAt: new Date(prevTouch).toISOString(),
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW - 500).toISOString(),
        windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
        expiringAt: new Date(NOW + 29 * 60000).toISOString(),
        contextTokens: 173461,
        lastHitRate: 0.988,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };

  let offline = true;
  let sendCount = 0;
  const ls = {
    async getUserStatus() {
      if (offline) throw new Error('GetUserStatus: Post loadCodeAssist: EOF');
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.84 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-net': {
            summary: 'Offline recovery test',
            stepCount: 20,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputStepIndex: 18,
            lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
          },
        },
      };
    },
    async sendUserCascadeMessage() { sendCount += 1; },
    async getTrajectorySteps() {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: {
            finishedGeneratingAt: new Date(NOW + 30000).toISOString(),
            modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '2049', cacheReadTokens: '171930', outputTokens: '20' },
          },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  // During a 30 s network outage inside the hot window (162 s -> 192 s <= 209 s): zero trajectory mutations!
  const r1 = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(r1.reason, 'upstream_offline');
  assert.equal(sendCount, 0, 'never call SendUserCascadeMessage while GetUserStatus proves upstream offline');
  const conv = state.conversations['cid-net'];
  assert.equal(conv.state, SCHEDULER_STATE.WARM);
  assert.equal(conv.lastPingErrorKind, 'network');

  const uiOffline = buildUiState({ state, config: cfg, now: NOW + 5000 });
  assert.equal(uiOffline.view.notice?.kind, 'network');
  assert.ok(uiOffline.view.notice?.text?.includes('网络/上游暂时不可达'));

  // 30 s later network returns while cache is still hot (192 s <= 209 s): recovers cleanly with 1 ping!
  offline = false;
  const r2 = await tick({ ls, state, config: cfg, now: NOW + 30000, save: false, reload: false, audit: false });
  assert.equal(r2.reason, 'ping_ok');
  assert.equal(sendCount, 1);
  assert.equal(conv.state, SCHEDULER_STATE.WARM);
  assert.equal(conv.lastPingOk, true);
  assert.equal(conv.lastPingErrorKind, null);
  assert.ok(conv.lastHitRate > 0.98);
});

test('repeated loadCodeAssist EOF retries across the entire hot window instead of suicide-sleeping 161.5 s, and hibernates truthfully as network_offline', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4, pollIntervalMs: 1000 });
  const prevTouch = NOW - 161500; // ttl = 190 s, hot deadline = prevTouch + 209 s = NOW + 47.5 s
  let clock = NOW;
  const state = {
    version: 8,
    armed: true,
    accountHash: null,
    viewCascadeId: 'cid-eof-long',
    config: cfg,
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 190000, warmGapMs: 161500, coldGapMs: null, samples: 8, label: 'Gemini 4 Neon (High)', history: [] } },
    conversations: {
      'cid-eof-long': rec({
        cascadeId: 'cid-eof-long',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
        settledAt: new Date(NOW - 8 * 60000).toISOString(),
        lastResponseAt: new Date(NOW - 8 * 60000).toISOString(),
        lastValidPingAt: new Date(prevTouch).toISOString(),
        lastTouchAt: new Date(prevTouch).toISOString(),
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW - 100).toISOString(),
        windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
        expiringAt: new Date(NOW + 29 * 60000).toISOString(),
        contextTokens: 173461,
        lastHitRate: 0.988,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };

  let attempts = 0;
  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-eof-long': {
            summary: 'Prolonged EOF outage',
            stepCount: 20,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastUserInputStepIndex: 18,
            lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
          },
        },
      };
    },
    async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
    async sendUserCascadeMessage() { attempts += 1; clock += 2500; },
    async getTrajectorySteps() {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
          errorMessage: { error: { shortError: 'API error (attempt 1): failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF' } },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  const conv = state.conversations['cid-eof-long'];
  // Attempt 1..3: previously attempt 3 jumped +161.5 s into the future while 17 s remained!
  for (let i = 1; i <= 3; i += 1) {
    const res = await tick({ ls, state, config: cfg, now: () => clock, save: false, reload: false, audit: false });
    assert.equal(res.reason, 'ping_failed:send_error');
    const delay = Date.parse(conv.nextPingAt) - clock;
    assert.ok(delay <= 10000, `attempt ${i} must retry inside hot window (<=10 s), got ${delay} ms`);
    clock = Date.parse(conv.nextPingAt) + 100;
  }
  // Attempt 4 must still fire inside the remaining hot window instead of sleeping 161.5 s!
  const r4 = await tick({ ls, state, config: cfg, now: () => clock, save: false, reload: false, audit: false });
  assert.equal(r4.reason, 'ping_failed:send_error');
  assert.equal(attempts, 4);

  // Advance past the hot deadline: must hibernate truthfully as `network_offline`, NEVER `cache_expired_idle`.
  clock = prevTouch + Math.round(190000 * 1.1) + 1000;
  const rHib = await tick({ ls, state, config: cfg, now: () => clock, save: false, reload: false, audit: false });
  assert.equal(rHib.action, 'hibernate');
  assert.equal(rHib.reason, 'network_offline');
  assert.equal(conv.state, SCHEDULER_STATE.HIBERNATING);
  assert.equal(conv.hibernateReason, 'network_offline');

  const ui = buildUiState({ state, config: cfg, now: clock + 1000 });
  assert.equal(ui.view.warmText, '断网冷却休眠');
  assert.ok(ui.view.notice?.text?.includes('断网/上游不可达'));
  assert.equal(
    summarizeAudit({ type: 'ping', ok: false, reason: 'send_error', errorKind: 'network', error: 'loadCodeAssist: EOF' }),
    '续命中断（网络或上游不可达）',
  );
});

test('RESOURCE_EXHAUSTED (429) ping error trips budget_floor immediately instead of retrying into idle hibernation', async () => {
  assert.equal(classifyPingFailure({ ok: false, reason: 'send_error', error: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached.' }), 'quota_exhausted');
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4 });
  const state = {
    version: 8,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: {},
    conversations: {
      'cid-429': rec({
        cascadeId: 'cid-429',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 5 * 60000).toISOString(),
        settledAt: new Date(NOW - 120000).toISOString(),
        lastResponseAt: new Date(NOW - 120000).toISOString(),
        lastValidPingAt: new Date(NOW - 120000).toISOString(),
        lastTouchAt: new Date(NOW - 120000).toISOString(),
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW - 500).toISOString(),
        windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
        contextTokens: 175000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };
  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-429': { stepCount: 20, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 18, lastUserInputTime: new Date(NOW - 5 * 60000).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() {},
    async getTrajectorySteps() {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
          errorMessage: { error: { shortError: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached.' } },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  const res = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(res.reason, 'ping_tripped:budget_floor');
  assert.equal(state.conversations['cid-429'].state, SCHEDULER_STATE.TRIPPED);
  assert.equal(state.conversations['cid-429'].tripReason, 'budget_floor');
});

test('Team account auto-recovers from false 1% budget_floor trips and clears real 429 trips on user turn settle', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4 });
  const teamUserStatus = {
    userStatus: {
      email: 'team@example.org',
      userTier: { id: 'ws-gemini-teams-standard-tier', name: 'Gemini Teams Standard' },
      planStatus: { planInfo: { monthlyPromptCredits: 50000, teamsTier: 'TEAMS_TIER_PRO' }, availablePromptCredits: 500 },
      cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini Helium (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M559' }, quotaInfo: {} }] },
    },
  };
  const teamQuotaSummary = {
    response: {
      groups: [
        { displayName: 'Gemini Models', description: 'Your Gemini usage draws from your quota, managed by your administrator.', buckets: [] },
      ],
    },
  };

  // Case 1: falsely tripped with stale 1% (no 429 error) -> recovers immediately on next tick
  const state = {
    version: 9,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: {},
    conversations: {
      'cid-team': rec({
        cascadeId: 'cid-team',
        model: 'MODEL_PLACEHOLDER_M559',
        modelLabel: 'Gemini Helium (XHigh)',
        budgetPercent: 1,
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.TRIPPED,
        tripReason: 'budget_floor',
        lastPingErrorKind: null,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 5 * 60000).toISOString(),
        settledAt: new Date(NOW - 60000).toISOString(),
        lastResponseAt: new Date(NOW - 60000).toISOString(),
        lastTouchAt: new Date(NOW - 60000).toISOString(),
        nextPingAt: new Date(NOW + 120000).toISOString(),
        windowEndsAt: new Date(NOW + 40 * 60000).toISOString(),
        contextTokens: 151000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M559', toolConfig: {} } },
      }),
    },
  };

  const ls = {
    async getUserStatus() { return teamUserStatus; },
    async getUserQuotaSummary() { return teamQuotaSummary; },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-team': { stepCount: 20, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 18, lastUserInputTime: new Date(NOW - 5 * 60000).toISOString() },
        },
      };
    },
  };

  const res = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.notEqual(res.reason, 'tripped:budget_floor');
  assert.equal(state.conversations['cid-team'].state, SCHEDULER_STATE.WARM);
  assert.equal(state.conversations['cid-team'].tripReason, null);
  assert.equal(state.conversations['cid-team'].budgetPercent, null);

  // Case 2: real 429 stays tripped while idle, then clears when user completes a healthy turn
  Object.assign(state.conversations['cid-team'], {
    state: SCHEDULER_STATE.TRIPPED,
    tripReason: 'budget_floor',
    lastPingErrorKind: 'quota_exhausted',
  });
  const stillTripped = await tick({ ls, state, config: cfg, now: NOW + 5000, save: false, reload: false, audit: false });
  assert.equal(stillTripped.reason, 'tripped:budget_floor');
  assert.equal(state.conversations['cid-team'].state, SCHEDULER_STATE.TRIPPED);

  // Simulate user turn advancing stepCount and completing with cached usage
  const lsSettled = {
    ...ls,
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-team': { stepCount: 24, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 21, lastUserInputTime: new Date(NOW + 10000).toISOString() },
        },
      };
    },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M559', toolConfig: {} } } } },
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { generatorModel: 'MODEL_PLACEHOLDER_M559', modelUsage: { inputTokens: '3000', cacheReadTokens: '150000', outputTokens: '120' } } },
        ],
      };
    },
  };
  await tick({ ls: lsSettled, state, config: cfg, now: NOW + 15000, save: false, reload: false, audit: false });
  await tick({ ls: lsSettled, state, config: cfg, now: NOW + 20000, save: false, reload: false, audit: false });
  assert.equal(state.conversations['cid-team'].state, SCHEDULER_STATE.WARM);
  assert.equal(state.conversations['cid-team'].tripReason, null);
});

test('upstream offline defers hot compaction instead of failing it prematurely', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, hotCompactEnabled: true, hotCompactMinTokens: 160000 });
  const prevTouch = NOW - 100000;
  const state = {
    version: 8,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: {},
    conversations: {
      'cid-compact-off': rec({
        cascadeId: 'cid-compact-off',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 20,
        lastUserInputStepIndex: 18,
        lastUserInputTime: new Date(NOW - 40 * 60000).toISOString(),
        settledAt: new Date(NOW - 40 * 60000).toISOString(),
        lastResponseAt: new Date(NOW - 40 * 60000).toISOString(),
        lastValidPingAt: new Date(prevTouch).toISOString(),
        lastTouchAt: new Date(prevTouch).toISOString(),
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW + 60000).toISOString(),
        windowEndsAt: new Date(NOW + 90000).toISOString(), // inside last hot slot (<= 161.5s * 1.15)
        expiringAt: new Date(NOW + 30000).toISOString(),
        contextTokens: 200000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };
  let compactSent = 0;
  const ls = {
    async getUserStatus() { throw new Error('network down'); },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-compact-off': { stepCount: 20, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 18, lastUserInputTime: new Date(NOW - 40 * 60000).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() { compactSent += 1; },
  };

  const res = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(res.reason, 'upstream_offline');
  assert.equal(compactSent, 0);
  assert.equal(state.conversations['cid-compact-off'].state, SCHEDULER_STATE.WARM);
  assert.equal(hibernateReasonAfterExpiry(state.conversations['cid-compact-off'], { upstreamOffline: false }), 'network_offline');
  assert.deepEqual(await probeQuota(ls), { quota: null, upstreamOffline: true, upstreamError: 'network down' });
});

test('refreshConversation syncs live FULL userConfig when plugins/updates change prompt sections and ignores Ember ping steps', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000 });
  const staleCfg = { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } };
  const freshCfg = {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M532',
      toolConfig: {},
      promptSectionCustomizationConfig: { appendPromptSections: [{ title: 'powertools_stage_updates', content: 'live' }] },
    },
  };
  const record = rec({
    cascadeId: 'cid-drift',
    stepCount: 1445,
    lastUserInputStepIndex: 1443,
    cascadeConfig: staleCfg,
    cascadeConfigStepIndex: 1351,
  });

  const ls = {
    async getTrajectorySteps(cid, offset, opts = {}) {
      if (opts.verbosity === 3) {
        return {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'real user message' }], userConfig: freshCfg } },
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: cfg.pingText }], userConfig: staleCfg } },
          ],
        };
      }
      // PROD_UI strips userInput.userConfig
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'real user message' }] } },
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '3000', cacheReadTokens: '218000' } } },
        ],
      };
    },
  };

  await refreshConversation({ ls, record, config: cfg, now: NOW });
  assert.deepEqual(record.cascadeConfig, freshCfg, 'updated from real user FULL step, skipping Ember ping step');
  assert.equal(record.cascadeConfigStale, false);
  assert.equal(record.cascadeConfigStepIndex, 1443);
});

test('pre-flight live guard aborts runPing before SendUserCascadeMessage when the user started typing during an earlier pool ping', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000 });
  const prevTouch = NOW - 150000;
  const state = {
    version: 9,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: {},
    conversations: {
      'cid-race': rec({
        cascadeId: 'cid-race',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 1443,
        lastUserInputStepIndex: 1411,
        lastUserInputTime: new Date(prevTouch).toISOString(),
        settledAt: new Date(prevTouch).toISOString(),
        lastResponseAt: new Date(prevTouch).toISOString(),
        lastValidPingAt: new Date(prevTouch).toISOString(),
        lastTouchAt: new Date(prevTouch).toISOString(),
        ttlMs: 165000,
        pingIntervalMs: 140250,
        nextPingAt: new Date(NOW - 1000).toISOString(),
        windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
        expiringAt: new Date(NOW + 28 * 60000).toISOString(),
        contextTokens: 221000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };

  let allCalls = 0;
  let sentPings = 0;
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{
              label: 'Gemini 4 Neon (High)',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
              quotaInfo: { remainingFraction: 0.5 },
            }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      allCalls += 1;
      // 1st call (tick start): appears IDLE at old stepCount.
      // 2nd call (pre-flight right before send): user just sent a new message and conversation is RUNNING!
      return {
        trajectorySummaries: {
          'cid-race': allCalls === 1
            ? { stepCount: 1443, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 1411, lastUserInputTime: new Date(prevTouch).toISOString() }
            : { stepCount: 1445, status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 1443, lastUserInputTime: new Date(NOW).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() { sentPings += 1; },
  };

  const res = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(sentPings, 0, 'must never inject Reply OK only into a conversation where user already started a turn');
  assert.equal(res.reason, 'pre_flight_user_returned');
  assert.equal(state.conversations['cid-race'].state, SCHEDULER_STATE.ACTIVE);
  assert.equal(state.conversations['cid-race'].lastUserInputStepIndex, 1443);
});

test('multi-replica short-gap routing misses never crush Neon TTL below its 120 s floor and recover quickly on 2 clean hits', () => {
  const minNeon = minTtlForModel('MODEL_PLACEHOLDER_M532', 'Gemini 4 Neon (High)');
  const maxNeon = maxTtlForModel('MODEL_PLACEHOLDER_M532', 'Gemini 4 Neon (High)');
  const defNeon = defaultTtlForModel('MODEL_PLACEHOLDER_M532', 240000, 'Gemini 4 Neon (High)');
  assert.equal(minNeon, 120000);

  let learner = { ttlMs: 140000, samples: 10, history: [{ gapMs: 76000, warm: true }] };
  for (let i = 0; i < 4; i += 1) {
    learner = observePing(learner, {
      gapMs: 76700,
      usage: { inputTokens: '138000', cacheReadTokens: null },
      minTtlMs: minNeon,
      maxTtlMs: maxNeon,
      defaultTtlMs: defNeon,
    });
  }
  assert.equal(learner.ttlMs, 120000, 'repeated short-gap cold-replica misses stay at 120 s floor instead of collapsing to 60 s');

  // Two consecutive warm hits recover by +15 s toward the 165 s baseline even with recent misses in history.
  learner = observePing(learner, {
    gapMs: 102000,
    usage: { inputTokens: '2500', cacheReadTokens: '135000' },
    minTtlMs: minNeon,
    maxTtlMs: maxNeon,
    defaultTtlMs: defNeon,
  });
  learner = observePing(learner, {
    gapMs: 102000,
    usage: { inputTokens: '2500', cacheReadTokens: '135000' },
    minTtlMs: minNeon,
    maxTtlMs: maxNeon,
    defaultTtlMs: defNeon,
  });
  assert.equal(learner.ttlMs, 135000, 'recovers +15 s toward baseline after 2 clean hits');
});

test('v9 migration rescues Neon learner trapped at 60 s and marks saved cascadeConfigs stale for live refresh', () => {
  const migrated = normalizeState({
    version: 8,
    armed: true,
    learners: {
      MODEL_PLACEHOLDER_M532: {
        ttlMs: 60000,
        warmGapMs: 51064,
        coldGapMs: 76667,
        samples: 409,
        label: 'Gemini 4 Neon (High)',
        history: [{ gapMs: 76667, warm: false }],
      },
    },
    conversations: {
      'cid-trapped': {
        cascadeId: 'cid-trapped',
        model: 'MODEL_PLACEHOLDER_M532',
        modelLabel: 'Gemini 4 Neon (High)',
        state: 'WARM',
        ttlMs: 60000,
        pingIntervalMs: 51000,
      },
    },
  }, NOW);

  assert.equal(migrated.version, 9);
  assert.equal(migrated.learners.MODEL_PLACEHOLDER_M532.ttlMs, 165000);
  assert.equal(migrated.learners.MODEL_PLACEHOLDER_M532.coldGapMs, null);
  assert.equal(migrated.conversations['cid-trapped'].ttlMs, 165000);
  assert.equal(migrated.conversations['cid-trapped'].pingIntervalMs, Math.round(165000 * 0.85));
  assert.equal(migrated.conversations['cid-trapped'].cascadeConfigStale, true);
});

test('2-replica alternating Hit->Miss->Hit->Miss thrash trips cache_miss on the 2nd cold ping in the same window', async () => {
  const cfg = normalizeConfig({ targetWarmMinutes: 45, warmMinTokens: 100000, pingSettleTimeoutMs: 5000, pollIntervalMs: 1000 });
  const state = {
    version: 9,
    armed: true,
    accountHash: null,
    viewCascadeId: 'cid-thrash',
    activeCascadeId: 'cid-thrash',
    config: cfg,
    learners: { MODEL_PLACEHOLDER_M532: { ttlMs: 165000, samples: 6, label: 'Gemini 4 Neon (High)', history: [] } },
    conversations: {
      'cid-thrash': rec({
        cascadeId: 'cid-thrash',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 30,
        lastUserInputStepIndex: 28,
        lastUserInputTime: new Date(NOW - 5 * 60000).toISOString(),
        settledAt: new Date(NOW - 4 * 60000).toISOString(),
        lastValidPingAt: new Date(NOW - 110000).toISOString(),
        lastTouchAt: new Date(NOW - 110000).toISOString(),
        validPingsInWindow: 1,
        coldPingsInWindow: 0,
        consecutiveCacheMisses: 0,
        turnHitRate: 0.98,
        ttlMs: 165000,
        pingIntervalMs: 140250,
        nextPingAt: new Date(NOW - 1000).toISOString(),
        windowEndsAt: new Date(NOW + 40 * 60000).toISOString(),
        expiringAt: new Date(NOW + 38 * 60000).toISOString(),
        contextTokens: 113000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };

  let pingNum = 0;
  const usages = [
    // Ping 1: cold replica (15% hit) -> forgiven ONCE (evictionRewarmed)
    { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '96000', cacheReadTokens: '17273', outputTokens: '20' },
    // Ping 2: warm replica (98% hit) -> resets consecutiveCacheMisses to 0, but coldPingsInWindow stays 1!
    { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '2050', cacheReadTokens: '111200', outputTokens: '20' },
    // Ping 3: cold replica again (15% hit) -> coldPingsInWindow becomes 2 -> MUST trip cache_miss!
    { model: 'MODEL_PLACEHOLDER_M532', inputTokens: '96000', cacheReadTokens: '17273', outputTokens: '20' },
  ];
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.8 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-thrash': { stepCount: 30, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 28, lastUserInputTime: new Date(NOW - 5 * 60000).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() { pingNum += 1; },
    async getTrajectorySteps() {
      return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: usages[pingNum - 1] } }] };
    },
    async revertToCascadeStep() {},
  };

  const conv = state.conversations['cid-thrash'];
  const r1 = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(r1.reason, 'ping_ok');
  assert.equal(conv.coldPingsInWindow, 1);
  assert.ok(conv.pendingQuotaCheck, 'single evictionRewarmed cold ping must still schedule marginal_cost check');
  assert.equal(conv.pendingQuotaCheck.evictionRewarmed, true);

  // Settle quota at 0 marginal drop: evictionRewarmed ping must NOT re-trip cache_miss on settled quota!
  const settle1 = await processPendingQuotaCheck({
    ls, state, record: conv, config: cfg,
    summaries: [{ cascadeId: 'cid-thrash', stepCount: 30, status: 'CASCADE_RUN_STATUS_IDLE' }],
    now: Date.parse(conv.pendingQuotaCheck.dueAt) + 1000, audit: false,
  });
  assert.equal(settle1.stage, 'first');
  const settle2 = await processPendingQuotaCheck({
    ls, state, record: conv, config: cfg,
    summaries: [{ cascadeId: 'cid-thrash', stepCount: 30, status: 'CASCADE_RUN_STATUS_IDLE' }],
    now: Date.parse(conv.pendingQuotaCheck.dueAt) + 1000, audit: false,
  });
  assert.equal(settle2.stage, 'settled');
  assert.equal(conv.state, SCHEDULER_STATE.WARM, 'cheap isolated eviction stays warm after quota settles');

  // Ping 2 hits warm replica: consecutiveCacheMisses resets to 0, coldPingsInWindow remains 1.
  const t2 = Date.parse(conv.nextPingAt) + 1000;
  const r2 = await tick({ ls, state, config: cfg, now: t2, save: false, reload: false, audit: false });
  assert.equal(r2.reason, 'ping_ok');
  assert.equal(conv.consecutiveCacheMisses, 0);
  assert.equal(conv.coldPingsInWindow, 1);

  // Ping 3 hits cold replica again: 2nd cold ping in same window MUST trip cache_miss immediately!
  const t3 = Date.parse(conv.nextPingAt) + 1000;
  const r3 = await tick({ ls, state, config: cfg, now: t3, save: false, reload: false, audit: false });
  assert.equal(r3.reason, 'ping_tripped:cache_miss');
  assert.equal(conv.state, SCHEDULER_STATE.TRIPPED);
  assert.equal(conv.tripReason, 'cache_miss');
  assert.equal(conv.coldPingsInWindow, 2);
});

test('evictionRewarmed cold ping still trips marginal_cost when settled quota drops past threshold', async () => {
  const cfg = normalizeConfig({ costPerPingThreshold: 0.002, quotaSettleMs: 1000 });
  const conv = rec({
    cascadeId: 'cid-cost',
    model: 'MODEL_PLACEHOLDER_M532',
    state: SCHEDULER_STATE.WARM,
    pendingQuotaCheck: {
      beforeFraction: 0.8,
      dueAt: new Date(NOW - 1000).toISOString(),
      firstSample: 0.78, // 2.5% drop (> 0.2%)
      usage: { inputTokens: '327000', cacheReadTokens: '17283', outputTokens: '20' },
      evictionRewarmed: true,
      accountHash: null,
      totalStepsAtPing: 30,
      stepsAtPing: { 'cid-cost': 30 },
    },
  });
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, quotaInfo: { remainingFraction: 0.78 } }],
          },
        },
      };
    },
  };
  const state = { accountHash: null, conversations: { 'cid-cost': conv } };
  const res = await processPendingQuotaCheck({
    ls, state, record: conv, config: cfg,
    summaries: [{ cascadeId: 'cid-cost', stepCount: 30, status: 'CASCADE_RUN_STATUS_IDLE' }],
    now: NOW, audit: false,
  });
  assert.equal(res.stage, 'settled');
  assert.equal(conv.state, SCHEDULER_STATE.TRIPPED);
  assert.equal(conv.tripReason, 'marginal_cost');
});

test('failed heavy compaction does not arm bogus handoff or loop, and fast pool pings execute before slow compacts', async () => {
  const cfg = normalizeConfig({
    targetWarmMinutes: 45,
    warmMinTokens: 100000,
    hotCompactEnabled: true,
    hotCompactMinTokens: 200000,
    heavyCompactMinTokens: 260000,
    heavyCompactIdleMinutes: 5,
    compactTimeoutMs: 2000,
    pingSettleTimeoutMs: 2000,
    pollIntervalMs: 1000,
  });
  const state = {
    version: 9,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: {},
    conversations: {
      // Conversation A is newer (lastUserInputTime) and due for heavy_hot_compaction (331K, idle 6 min).
      'cid-compact-a': rec({
        cascadeId: 'cid-compact-a',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 50,
        lastUserInputStepIndex: 48,
        lastUserInputTime: new Date(NOW - 6 * 60000).toISOString(),
        settledAt: new Date(NOW - 6 * 60000).toISOString(),
        lastResponseAt: new Date(NOW - 6 * 60000).toISOString(),
        lastValidPingAt: new Date(NOW - 60000).toISOString(),
        lastTouchAt: new Date(NOW - 60000).toISOString(),
        ttlMs: 165000,
        pingIntervalMs: 140000,
        nextPingAt: new Date(NOW + 80000).toISOString(),
        windowEndsAt: new Date(NOW + 39 * 60000).toISOString(),
        expiringAt: new Date(NOW + 37 * 60000).toISOString(),
        contextTokens: 331000,
        handoffMessage: '',
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
      // Conversation B is older but needs an urgent fast keep-warm ping!
      'cid-ping-b': rec({
        cascadeId: 'cid-ping-b',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        stepCount: 40,
        lastUserInputStepIndex: 38,
        lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
        settledAt: new Date(NOW - 10 * 60000).toISOString(),
        lastResponseAt: new Date(NOW - 10 * 60000).toISOString(),
        lastValidPingAt: new Date(NOW - 120000).toISOString(),
        lastTouchAt: new Date(NOW - 120000).toISOString(),
        ttlMs: 165000,
        pingIntervalMs: 140000,
        nextPingAt: new Date(NOW - 1000).toISOString(),
        windowEndsAt: new Date(NOW + 35 * 60000).toISOString(),
        expiringAt: new Date(NOW + 33 * 60000).toISOString(),
        contextTokens: 198000,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', toolConfig: {} } },
      }),
    },
  };

  const order = [];
  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-compact-a': { stepCount: 50, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 48, lastUserInputTime: new Date(NOW - 6 * 60000).toISOString() },
          'cid-ping-b': { stepCount: 40, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 38, lastUserInputTime: new Date(NOW - 10 * 60000).toISOString() },
        },
      };
    },
    async getCascadeTrajectory() {
      return {
        trajectory: {
          steps: [{ type: 'CORTEX_STEP_TYPE_VIEW_FILE', viewFile: { absolutePathUri: 'file:///repo/app.mjs', endLine: 40, numLines: 40 } }],
        },
      };
    },
    async sendUserCascadeMessage(body) {
      order.push(body.cascadeId);
    },
    async getTrajectorySteps(cid) {
      if (cid === 'cid-ping-b') {
        return { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { inputTokens: '2100', cacheReadTokens: '195000', outputTokens: '20' } } }] };
      }
      // cid-compact-a never produces a checkpoint (failed compaction).
      return { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT' }] };
    },
    async revertToCascadeStep() {},
  };

  await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });

  assert.deepEqual(order, ['cid-ping-b', 'cid-compact-a'], 'fast ping on B must run BEFORE slow compact on A');
  const convA = state.conversations['cid-compact-a'];
  assert.equal(convA.handoffMessage, '', 'failed compact must never arm bogus handoffMessage on an uncompacted session');
  assert.equal(convA.compactFailedAtStepIndex, 50, 'records failed stepCount so decide() does not infinite-loop');
  assert.equal(convA.state, SCHEDULER_STATE.WARM, 'still-hot heavy session stays WARM instead of prematurely hibernating');
  assert.notEqual(
    decide({ record: convA, config: cfg, nowMs: NOW + 10000 }).action,
    'compact',
    'decide() skips automatic compact while stepCount matches compactFailedAtStepIndex',
  );
});

test('heavy conversation waiting on background task (notFullyIdle / backgroundTaskCount > 0) keeps warming via pings, never auto-compacts mid-wait, guards post-exit wakeup grace, and compacts only after true idle', async () => {
  const cfg = normalizeConfig({
    targetWarmMinutes: 45,
    warmMinTokens: 100000,
    hotCompactEnabled: true,
    hotCompactMinTokens: 160000,
    heavyCompactMinTokens: 260000,
    heavyCompactIdleMinutes: 5,
    compactTimeoutMs: 4000,
    pingSettleTimeoutMs: 4000,
    pollIntervalMs: 1000,
  });
  const state = {
    version: 9,
    armed: true,
    accountHash: null,
    config: cfg,
    learners: { MODEL_PLACEHOLDER_M535: { ttlMs: 190000, samples: 20, label: 'Gemini Neon (XHigh)', history: [] } },
    conversations: {
      'cid-bg-wait': rec({
        cascadeId: 'cid-bg-wait',
        status: 'CASCADE_RUN_STATUS_IDLE',
        state: SCHEDULER_STATE.WARM,
        model: 'MODEL_PLACEHOLDER_M535',
        modelLabel: 'Gemini Neon (XHigh)',
        stepCount: 3243,
        lastUserInputStepIndex: 3144,
        // User last spoke 20 min ago; agent parked 8 min ago waiting on background review (well past 5m heavyCompactIdleMinutes).
        lastUserInputTime: new Date(NOW - 20 * 60000).toISOString(),
        settledAt: new Date(NOW - 8 * 60000).toISOString(),
        lastResponseAt: new Date(NOW - 8 * 60000).toISOString(),
        lastValidPingAt: new Date(NOW - 165000).toISOString(),
        lastTouchAt: new Date(NOW - 165000).toISOString(),
        ttlMs: 190000,
        pingIntervalMs: 161500,
        nextPingAt: new Date(NOW - 2000).toISOString(),
        windowEndsAt: new Date(NOW + 2 * 60000).toISOString(), // even inside last_hot_slot!
        expiringAt: new Date(NOW + 60000).toISOString(),
        contextTokens: 333888,
        cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', toolConfig: {} } },
      }),
    },
  };

  let bgRunning = true;
  const sentActions = [];
  const ls = {
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' }, quotaInfo: { remainingFraction: 0.95 } }],
          },
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-bg-wait': {
            stepCount: 3243,
            status: 'CASCADE_RUN_STATUS_IDLE',
            notFullyIdle: bgRunning,
            hasActivity: bgRunning,
            backgroundTaskCount: bgRunning ? 2 : 0,
            lastUserInputStepIndex: 3144,
            lastUserInputTime: new Date(NOW - 20 * 60000).toISOString(),
          },
        },
      };
    },
    async getCascadeTrajectory() {
      return { trajectory: { steps: [] } };
    },
    async sendUserCascadeMessage(body) {
      const isCompact = Boolean(body?.items?.[0]?.item?.slashCommand);
      sentActions.push(isCompact ? 'compact' : 'ping');
    },
    async getTrajectorySteps() {
      const last = sentActions[sentActions.length - 1];
      if (last === 'compact') {
        return { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT' }, { type: 'CORTEX_STEP_TYPE_CHECKPOINT', metadata: { modelUsage: { inputTokens: '333888', outputTokens: '6000' } } }] };
      }
      return {
        steps: [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: cfg.pingText }] } },
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { modelUsage: { inputTokens: '2162', cacheReadTokens: '331839', outputTokens: '25' } } },
        ],
      };
    },
    async revertToCascadeStep() {},
  };

  // 1. While background task is running (`notFullyIdle: true`, `backgroundTaskCount: 2`):
  //    Even though `settledAt` was 8 min ago (>= 5 min) AND `remaining` is 2 min (<= last_hot_slot),
  //    it MUST NOT compact — it sends a normal keep-warm ping so the 333K KV cache stays hot!
  const r1 = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  const conv = state.conversations['cid-bg-wait'];
  assert.equal(r1.action, 'ping');
  assert.equal(r1.reason, 'ping_ok');
  assert.deepEqual(sentActions, ['ping']);
  assert.equal(conv.waitingOnBackground, true);
  assert.equal(conv.backgroundTaskCount, 2);

  // 2. Background task exits at NOW + 165 s (`notFullyIdle: false`, `backgroundTaskCount: 0`),
  //    and window still has 30 min left: during the 12 s post-background wakeup grace window,
  //    neither ping nor compact fires so the reactive wakeup executor is never raced!
  conv.windowEndsAt = new Date(NOW + 30 * 60000).toISOString();
  bgRunning = false;
  const tExit = Date.parse(conv.nextPingAt) + 1000;
  const r2 = await tick({ ls, state, config: cfg, now: tExit, save: false, reload: false, audit: false });
  assert.equal(r2.action, 'idle');
  assert.equal(r2.reason, 'background_settling');
  assert.equal(conv.waitingOnBackground, false);
  assert.equal(sentActions.length, 1, 'must hold off during post-background wakeup settle grace');

  // 3. 30 s after background exit (still < 5 min since `lastBackgroundActiveAt`): still does NOT
  //    heavy-compact prematurely; keeps cache warm via ping.
  const t30s = tExit + 30000;
  const r3 = await tick({ ls, state, config: cfg, now: t30s, save: false, reload: false, audit: false });
  assert.equal(r3.action, 'ping');
  assert.deepEqual(sentActions, ['ping', 'ping']);

  // 4. Once 5 full minutes of TRUE full idleness have elapsed after background tasks ended (while cache
  //    was kept hot by pings), `heavy_hot_compaction` finally compacts cleanly!
  conv.lastValidPingAt = new Date(tExit + 5 * 60000 - 30000).toISOString();
  conv.lastTouchAt = conv.lastValidPingAt;
  const tTrueIdle = tExit + 5 * 60000 + 5000;
  const r4 = await tick({ ls, state, config: cfg, now: tTrueIdle, save: false, reload: false, audit: false });
  assert.equal(r4.action, 'compact');
  assert.equal(r4.ok, true);
  assert.deepEqual(sentActions, ['ping', 'ping', 'compact']);
  assert.equal(conv.state, SCHEDULER_STATE.HIBERNATING);
});

test('pre-send GetLoadCodeAssist(forceRefresh) gate + state.network.offline Flag blocks even the first offline ping across cached GetUserStatus, runs 0 probes on idle ticks, and clears Flag=0 on recovery', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4, pollIntervalMs: 5000 });
  const prevTouch = NOW - 162000; // ttl = 190 s -> hot deadline NOW + 47 s
  const state = defaultState(NOW);
  arm(state, NOW);
  state.viewCascadeId = 'cid-flag-a';
  for (const id of ['cid-flag-a', 'cid-flag-b']) {
    state.conversations[id] = rec({
      cascadeId: id,
      status: 'CASCADE_RUN_STATUS_IDLE',
      state: SCHEDULER_STATE.WARM,
      model: 'MODEL_PLACEHOLDER_M535',
      modelLabel: 'Gemini Neon (XHigh)',
      stepCount: 40,
      lastUserInputStepIndex: 38,
      lastUserInputTime: new Date(NOW - 10 * 60000).toISOString(),
      settledAt: new Date(NOW - 8 * 60000).toISOString(),
      lastResponseAt: new Date(NOW - 8 * 60000).toISOString(),
      lastValidPingAt: new Date(prevTouch).toISOString(),
      lastTouchAt: new Date(prevTouch).toISOString(),
      ttlMs: 190000,
      pingIntervalMs: 161500,
      // First start NOT YET due (+60 s) to verify 0 probes on idle ticks!
      nextPingAt: new Date(NOW + 60000).toISOString(),
      windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
      expiringAt: new Date(NOW + 28 * 60000).toISOString(),
      contextTokens: 140000,
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', toolConfig: {} } },
    });
  }

  let lcaOnline = false;
  let lcaCalls = 0;
  let sendCalls = 0;
  const ls = {
    // Simulates live LS behaviour during network drop: GetUserStatus returns local cached HTTP 200 with degraded null fractions!
    async getUserStatus() {
      return {
        userStatus: {
          email: 'user@example.invalid',
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' }, quotaInfo: {} }],
          },
        },
      };
    },
    async getLoadCodeAssist({ forceRefresh } = {}) {
      assert.equal(forceRefresh, true);
      lcaCalls += 1;
      if (!lcaOnline) {
        throw new Error('GetLoadCodeAssist: HTTP 500 failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF');
      }
      return { response: { currentTier: { id: 'g1-ultra-tier' } } };
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-flag-a': { stepCount: 40, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 38, lastUserInputTime: new Date(NOW - 10 * 60000).toISOString() },
          'cid-flag-b': { stepCount: 40, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 38, lastUserInputTime: new Date(NOW - 10 * 60000).toISOString() },
        },
      };
    },
    async sendUserCascadeMessage() { sendCalls += 1; },
    async getTrajectorySteps() {
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: {
            finishedGeneratingAt: new Date(NOW + 20000).toISOString(),
            modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '2049', cacheReadTokens: '138000', outputTokens: '16' },
          },
        }],
      };
    },
    async revertToCascadeStep() {},
  };

  // 1. Idle 5s tick (`not_yet`): ZERO network probes!
  const idleRes = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  assert.equal(idleRes.action, 'idle');
  assert.equal(lcaCalls, 0, 'idle 5s ticks must perform 0 upstream connectivity probes');
  assert.equal(state.network.offline, false);

  // 2. Both panes become due for a keep-warm ping while network is offline:
  state.conversations['cid-flag-a'].nextPingAt = new Date(NOW - 500).toISOString();
  state.conversations['cid-flag-b'].nextPingAt = new Date(NOW - 500).toISOString();
  const offRes = await tick({ ls, state, config: cfg, now: NOW + 1000, save: false, reload: false, audit: false });
  assert.equal(offRes.reason, 'upstream_offline');
  assert.equal(sendCalls, 0, 'even the VERY FIRST offline ping is blocked before SendUserCascadeMessage');
  assert.equal(lcaCalls, 1, 'sibling pane reuses offline cooldown instead of stalling twice');
  assert.equal(state.network.offline, true, 'offline Flag latched to 1');

  const uiDuringOutage = buildUiState({ state, config: cfg, now: NOW + 2000 });
  assert.equal(uiDuringOutage.networkOffline, true);
  assert.equal(uiDuringOutage.view.notice?.kind, 'network');

  // 3. Network recovers 15 s later (still inside hot window): Flag resets 1 -> 0 and both panes share 1 probe & warm cleanly!
  lcaOnline = true;
  const recRes = await tick({ ls, state, config: cfg, now: NOW + 16000, save: false, reload: false, audit: false });
  assert.equal(recRes.action, 'ping');
  assert.equal(state.network.offline, false, 'offline Flag cleared back to 0 on live recovery');
  assert.equal(lcaCalls, 2, 'both panes share the single 15s healthy probe');
  assert.equal(sendCalls, 2, 'both warm panes pinged once connectivity returned');
  assert.equal(state.conversations['cid-flag-a'].lastPingOk, true);
  assert.equal(state.conversations['cid-flag-b'].lastPingOk, true);
});

test('terminal network-error user turn never stamps phantom lastTouchAt, and orphaned ping steps self-heal instead of triggering a 6-hour user_return infinite loop', async () => {
  const cfg = normalizeConfig({ warmMinTokens: 100000, minQuotaPercent: 4, pollIntervalMs: 5000 });
  const oldTouch = NOW - 11 * 60000; // Last real model usage was 11 min ago; 7-min retry storm just finished offline.
  const state = defaultState(NOW);
  arm(state, NOW);
  state.conversations['cid-storm'] = rec({
    cascadeId: 'cid-storm',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    state: SCHEDULER_STATE.ACTIVE,
    activityPending: true,
    model: 'MODEL_PLACEHOLDER_M535',
    modelLabel: 'Gemini Neon (XHigh)',
    stepCount: 6422,
    lastUserInputStepIndex: 6410,
    lastUserInputTime: new Date(oldTouch).toISOString(),
    settledAt: new Date(oldTouch).toISOString(),
    lastResponseAt: new Date(oldTouch).toISOString(),
    lastValidPingAt: null,
    lastTouchAt: new Date(oldTouch).toISOString(),
    ttlMs: 190000,
    pingIntervalMs: 161500,
    windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
    contextTokens: 123635,
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', toolConfig: {} } },
  });

  // Part A: User turn ends at step 6432 with ERROR_EFFECT_TERMINAL ("There was a network issue connecting to the server")
  let currentStepCount = 6432;
  let currentLastUserIdx = 6410;
  let currentStatus = 'CASCADE_RUN_STATUS_IDLE';
  let canceled = 0;
  let revertedTo = null;
  let sentPings = 0;

  const ls = {
    async getUserStatus() { return { userStatus: {} }; },
    async getLoadCodeAssist() {
      throw new Error('GetLoadCodeAssist: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF');
    },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-storm': {
            stepCount: currentStepCount,
            status: currentStatus,
            lastUserInputStepIndex: currentLastUserIdx,
            lastUserInputTime: new Date(oldTouch).toISOString(),
          },
        },
      };
    },
    async getTrajectorySteps(_cid, offset) {
      if (offset === 6432) {
        // Orphaned Ember ping step + retrying transient network error!
        return {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: cfg.pingText }] } },
            {
              type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
              errorMessage: {
                effect: 'ERROR_EFFECT_RETRY_TRANSIENT',
                error: { shortError: 'API error (attempt 2): failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF' },
              },
            },
          ],
        };
      }
      return {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            metadata: {
              finishedGeneratingAt: new Date(oldTouch).toISOString(),
              modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '2100', cacheReadTokens: '121535', outputTokens: '40' },
            },
          },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'run APK security scan' }] } },
          {
            type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
            errorMessage: {
              effect: 'ERROR_EFFECT_TERMINAL',
              error: {
                userErrorMessage: 'There was a network issue connecting to the server, please try again.',
                shortError: 'agent executor error: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
              },
            },
          },
        ],
      };
    },
    async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
    async cancelCascadeInvocation() { canceled += 1; currentStatus = 'CASCADE_RUN_STATUS_IDLE'; },
    async revertToCascadeStep(body) {
      revertedTo = body.stepIndex;
      currentStepCount = body.stepIndex + 1;
      currentLastUserIdx = 6410;
    },
    async sendUserCascadeMessage() { sentPings += 1; },
  };

  // Settling after Step 6431 terminal network error must latch Flag=1 and hibernate immediately (never open a fake 45-min warm window!).
  const r1 = await tick({ ls, state, config: cfg, now: NOW, save: false, reload: false, audit: false });
  const conv = state.conversations['cid-storm'];
  assert.equal(state.network.offline, true, 'terminal network error on user turn immediately latches Flag = 1');
  assert.equal(r1.action, 'hibernate');
  assert.equal(r1.reason, 'network_offline');
  assert.equal(conv.state, SCHEDULER_STATE.HIBERNATING);
  assert.equal(Date.parse(conv.lastTouchAt), oldTouch, 'must never overwrite lastTouchAt with failed turn settleNow');
  assert.equal(sentPings, 0);

  // Part B: Even if a crash left an orphaned "Reply OK only..." step at 6432 (advancing lastUserInputStepIndex 6410 -> 6432),
  // tickConversation must NEVER mistake it for `user_return`, must NEVER reset windowEndsAt, and must self-heal revert it!
  const originalWindowEnd = conv.windowEndsAt;
  currentStepCount = 6434;
  currentLastUserIdx = 6432;
  currentStatus = 'CASCADE_RUN_STATUS_RUNNING';
  const r2 = await tick({ ls, state, config: cfg, now: NOW + 10000, save: false, reload: false, audit: false });
  assert.notEqual(r2.reason, 'user_returned', 'must never mistake Ember own orphaned ping for a human turn');
  assert.equal(canceled, 1, 'cancels stuck retry loop on orphaned ping');
  assert.equal(revertedTo, 6431, 'reverts orphaned Reply OK only step cleanly');
  assert.equal(conv.windowEndsAt, originalWindowEnd, 'warm window end must never be extended by an orphaned ping');
  assert.equal(conv.state, SCHEDULER_STATE.HIBERNATING);
  assert.equal(sentPings, 0);
});
