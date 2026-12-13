import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import { pingConversation, pingItems, pingRequest, revertRequest } from '../src/ping.mjs';
import { STEP } from '../src/trajectory.mjs';

const config = normalizeConfig({ pingSettleTimeoutMs: 5000, pollIntervalMs: 1000, revertRetries: 2 });

/** Fake clock: every read of `now()` advances one second so polling never really waits. */
function fakeClock() {
  let t = 0;
  return () => { t += 1000; return t; };
}

function fakeLs({ steps, stepCounts = [], revertThrows = false } = {}) {
  const sent = [];
  const reverted = [];
  let countIndex = 0;
  return {
    sent,
    reverted,
    async sendUserCascadeMessage(body) { sent.push(body); },
    async getTrajectorySteps() { return { steps }; },
    async revertToCascadeStep(body) {
      reverted.push(body);
      if (revertThrows) throw new Error('revert exploded');
    },
    async getAllCascadeTrajectories() {
      const stepCount = stepCounts[Math.min(countIndex, stepCounts.length - 1)] ?? 5;
      countIndex += 1;
      return { trajectorySummaries: { 'cid-1': { stepCount } } };
    },
  };
}

const answered = [{ type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2408', cacheReadTokens: '167490' } } }];

test('a ping always carries the cascade config', () => {
  assert.throws(() => pingRequest({ cascadeId: 'c', config, cascadeConfig: null }), /planModel/);
  const body = pingRequest({ cascadeId: 'c', config, cascadeConfig: { plannerConfig: { planModel: 'M' } } });
  assert.equal(body.items[0].text, config.pingText);
  assert.equal(body.cascadeConfig.plannerConfig.planModel, 'M');
});

test('the revert request reverts to the step before the ping and keeps the config', () => {
  const body = revertRequest({ cascadeId: 'c', targetStepIndex: 4, cascadeConfig: { plannerConfig: { planModel: 'M' } } });
  assert.equal(body.stepIndex, 4);
  assert.equal(body.conversationOnly, true);
  assert.equal(body.overrideConfig.plannerConfig.planModel, 'M');
});

test('the ping text is deliberately tiny and tool-free', () => {
  const items = pingItems(config);
  assert.equal(items.length, 1);
  assert.ok(items[0].text.length < 60);
  assert.match(items[0].text, /Do not call any tools/);
});

test('a successful ping reports usage and a clean revert', async () => {
  const ls = fakeLs({ steps: answered, stepCounts: [5] });
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.usage.cacheReadTokens, '167490');
  assert.equal(result.reverted, true);
  assert.equal(result.dirtyTail, 0);
  assert.equal(ls.sent.length, 1);
  assert.equal(ls.reverted[0].stepIndex, 4);
});

test('a rejected send is reported with the server error, never silently', async () => {
  const ls = fakeLs({
    steps: [{ type: STEP.ERROR_MESSAGE, errorMessage: { error: { shortError: 'plan model not specified; you must specify a valid model' } } }],
    stepCounts: [5],
  });
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'send_error');
  assert.match(result.error, /plan model not specified/);
  assert.equal(ls.reverted.length, 1, 'even a failed ping gets its tail reverted');
});

test('a revert that does not truncate is recorded as a dirty tail', async () => {
  const ls = fakeLs({ steps: answered, stepCounts: [7] });
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.reverted, false);
  assert.equal(result.dirtyTail, 2);
  assert.equal(ls.reverted.length, 1 + config.revertRetries, 'it retries before giving up');
});

test('a throwing revert is retried and then tolerated', async () => {
  const ls = fakeLs({ steps: answered, stepCounts: [5], revertThrows: true });
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.ok, true, 'the ping itself still counts as delivered');
  assert.equal(result.reverted, true, 'stepCount came back, so the tail is clean');
  assert.equal(ls.reverted.length, 1);
});

test('a ping that never gets an answer times out instead of hanging', async () => {
  const ls = fakeLs({ steps: [{ type: STEP.USER_INPUT }], stepCounts: [5] });
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config: normalizeConfig({ pingSettleTimeoutMs: 3000, pollIntervalMs: 1000 }),
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_response');
});

test('a streaming PLANNER_RESPONSE waits for modelUsage before reverting', async () => {
  let polls = 0;
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      polls += 1;
      if (polls === 1) return { steps: [{ type: STEP.PLANNER_RESPONSE, metadata: {} }] };
      return { steps: answered };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': { stepCount: 5 } } }; },
  };
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(polls, 2, 'must wait for modelUsage instead of reverting on the bare streaming step');
  assert.equal(result.usage.cacheReadTokens, '167490');
});
