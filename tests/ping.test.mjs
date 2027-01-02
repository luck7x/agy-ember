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
  assert.equal(polls, 4, '2 settle polls (waits for modelUsage) + 2 E02 pre-revert safety reads');
  assert.equal(result.usage.cacheReadTokens, '167490');
});

test('a slow RUNNING generation is not aborted at the base timeout and returns completedAt', async () => {
  let t = 1_700_000_000_000;
  const stepClock = () => { t += 10_000; return t; };
  const finishedIso = new Date(t + 90_000).toISOString();
  let polls = 0;
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      polls += 1;
      // Arrives at ~80 s (well past the 60 s base timeout, simulating high-load Neon TTFT).
      if (polls < 8) return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } }] };
      return {
        steps: [{
          type: STEP.PLANNER_RESPONSE,
          metadata: {
            finishedGeneratingAt: finishedIso,
            modelUsage: { inputTokens: '2109', cacheReadTokens: '117185', outputTokens: '21' },
          },
        }],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() {
      return {
        trajectorySummaries: {
          'cid-1': { stepCount: 5, status: polls < 8 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    },
  };
  const result = await pingConversation({
    ls, cascadeId: 'cid-1',
    config: normalizeConfig({ pingSettleTimeoutMs: 60000, pollIntervalMs: 5000 }),
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: stepClock, sleepImpl: async () => {},
  });
  assert.equal(result.ok, true, 'must wait out an actively RUNNING slow TTFT response instead of killing it at 60 s');
  assert.equal(result.usage.cacheReadTokens, '117185');
  assert.equal(result.completedAt, finishedIso);
  assert.equal(ls.reverted.length, 1);
});

test('an IDLE trajectory with no response fails fast instead of waiting 120 s', async () => {
  let t = 0;
  const stepClock = () => { t += 5000; return t; };
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() { return { steps: [] }; },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() {
      return { trajectorySummaries: { 'cid-1': { stepCount: 5, status: 'CASCADE_RUN_STATUS_IDLE' } } };
    },
  };
  const result = await pingConversation({
    ls, cascadeId: 'cid-1',
    config: normalizeConfig({ pingSettleTimeoutMs: 120000, pollIntervalMs: 5000 }),
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: stepClock, sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_response');
  assert.ok(t < 45000, `expected fail-fast well below 120 s, elapsed=${t}`);
});

test('user message arriving mid-ping aborts cleanly without reverting the user turn', async () => {
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          { type: STEP.USER_INPUT, userInput: { items: [{ text: 'real user message' }] } },
        ],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': { stepCount: 7 } } }; },
  };
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'user_interrupted');
  assert.equal(result.reverted, false);
  assert.equal(ls.reverted.length, 0, 'must never revert when the user spoke mid-ping');
});

test('async CORTEX_STEP_SOURCE_SYSTEM background task wakeup aborts without reverting the wakeup step', async () => {
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2100', cacheReadTokens: '111000' } } },
          {
            type: STEP.SYSTEM_MESSAGE,
            metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' },
            systemMessage: { systemMessage: '[Message] Task id "cid-1/task-99" finished with result...' },
          },
        ],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': { stepCount: 8 } } }; },
  };
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'user_interrupted');
  assert.equal(result.reverted, false);
  assert.equal(ls.reverted.length, 0, 'must never delete an async task completion notification');
});

test('SDK PreInvocation system message does not falsely abort ping revert, while late retry wakeup does', async () => {
  let stepCalls = 0;
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      stepCalls += 1;
      if (stepCalls <= 3) {
        return {
          steps: [
            { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
            { type: STEP.SYSTEM_MESSAGE, metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM_SDK' }, systemMessage: { systemMessage: '[ember] handoff' } },
            { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2100', cacheReadTokens: '111000' } } },
          ],
        };
      }
      // On retry attempt > 0, an async task wakeup arrived while first revert failed to truncate.
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          { type: STEP.SYSTEM_MESSAGE, metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' }, systemMessage: { systemMessage: '[Message] subagent finished' } },
        ],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-1': { stepCount: 8 } } }; },
  };
  const result = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'user_interrupted');
  assert.equal(ls.reverted.length, 1, 'stops retrying revert as soon as late async system wakeup appears');
});

test('waits for postInvocationHooks (status RUNNING -> IDLE) before RevertToCascadeStep and aborts revert when message_continue_check chains a background wakeup', async () => {
  let statusPolls = 0;
  let stepPolls = 0;
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      stepPolls += 1;
      if (stepPolls === 1) {
        // Ping PLANNER_RESPONSE just attached modelUsage while executor is still RUNNING postInvocationHooks.
        return {
          steps: [
            { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
            { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2162', cacheReadTokens: '331839' } } },
          ],
        };
      }
      // 250 ms later, message_continue_check chained into message_delivery and appended task_notification!
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2162', cacheReadTokens: '331839' } } },
          {
            type: STEP.SYSTEM_MESSAGE,
            metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' },
            systemMessage: { message: '[Message] Task id "cid-1/task-3235" finished with result: # R43 review' },
          },
        ],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() {
      statusPolls += 1;
      return {
        trajectorySummaries: {
          'cid-1': { stepCount: statusPolls === 1 ? 7 : 8, status: 'CASCADE_RUN_STATUS_RUNNING' },
        },
      };
    },
  };

  const result = await pingConversation({
    ls,
    cascadeId: 'cid-1',
    config,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5,
    wasWaitingOnBackground: true,
    backgroundTaskCountBefore: 2,
    now: fakeClock(),
    sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'user_interrupted');
  assert.equal(result.reverted, false);
  assert.equal(ls.reverted.length, 0, 'must NEVER fire RevertToCascadeStep while postInvocationHooks chains a background wakeup');
});

test('holds revert briefly when backgroundTaskCount drops mid-ping so incoming reactive wakeup is not killed', async () => {
  let stepPolls = 0;
  let trajPolls = 0;
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() {
      stepPolls += 1;
      // On poll 1 & 2 only the ping answer exists; on poll 3 the reactive wakeup lands!
      if (stepPolls < 3) {
        return {
          steps: [
            { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
            { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2100', cacheReadTokens: '320000' } } },
          ],
        };
      }
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '2100', cacheReadTokens: '320000' } } },
          { type: STEP.SYSTEM_MESSAGE, metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' }, systemMessage: { message: '[Message] Timer fired' } },
        ],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() {
      trajPolls += 1;
      // Background task exited during the ping (`backgroundTaskCount: 1 -> 0`, `notFullyIdle: false`),
      // briefly showing IDLE before the wakeup goroutine appends SYSTEM_MESSAGE on poll 2.
      return {
        trajectorySummaries: {
          'cid-1': { stepCount: trajPolls < 2 ? 7 : 8, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, backgroundTaskCount: 0 },
        },
      };
    },
  };

  const result = await pingConversation({
    ls,
    cascadeId: 'cid-1',
    config,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5,
    wasWaitingOnBackground: true,
    backgroundTaskCountBefore: 1,
    now: fakeClock(),
    sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'user_interrupted');
  assert.equal(ls.reverted.length, 0, 'grace window after mid-ping background task completion catches incoming wakeup');
});

test('mid-ping ERROR_EFFECT_RETRY_TRANSIENT cancels the 7-minute retry loop without killing background tasks and reverts cleanly instead of misclassifying as user_interrupted', async () => {
  let canceled = false;
  const cancels = [];
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async cancelCascadeInvocation(body) {
      cancels.push(body);
      canceled = true;
    },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          {
            type: STEP.ERROR_MESSAGE,
            errorMessage: {
              effect: 'ERROR_EFFECT_RETRY_TRANSIENT',
              error: {
                shortError: 'API error (attempt 1): failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
              },
            },
          },
        ],
      };
    },
    async revertToCascadeStep(body) { this.reverted.push(body); },
    async getAllCascadeTrajectories() {
      // Stays RUNNING until cancelCascadeInvocation stops the retry executor, then truncates to 5 after revert.
      return {
        trajectorySummaries: {
          'cid-1': {
            stepCount: this.reverted.length > 0 ? 5 : 7,
            status: canceled ? 'CASCADE_RUN_STATUS_CANCELLED' : 'CASCADE_RUN_STATUS_RUNNING',
          },
        },
      };
    },
  };

  const result = await pingConversation({
    ls,
    cascadeId: 'cid-1',
    config,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5,
    now: fakeClock(),
    sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'send_error', 'must NEVER misclassify a retrying transient ping error as user_interrupted');
  assert.match(result.error, /loadCodeAssist.*EOF/);
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0], { cascadeId: 'cid-1', killBackgroundTasks: false });
  assert.equal(result.reverted, true, 'must erase the Reply OK only bubble after cancelling retries');
  assert.equal(result.dirtyTail, 0);
  assert.equal(ls.reverted.length, 1);
});

test('E02 & E09: attempt-0 revert aborts when user turn lands right after settle, and same-model thinkingLevel change invalidates template', async () => {
  // E09: same model, different thinkingLevel -> stale template discarded
  const tpl = {
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532', thinkingLevel: 'THINKING_LEVEL_HIGH' } },
    clientType: 'CLIENT_TYPE_CHAT',
  };
  const updatedCfg = { plannerConfig: { planModel: 'MODEL_M532', thinkingLevel: 'THINKING_LEVEL_LOW' } };
  const req = pingRequest({ cascadeId: 'cid-1', config, cascadeConfig: updatedCfg, template: tpl });
  assert.equal(req.cascadeConfig.plannerConfig.thinkingLevel, 'THINKING_LEVEL_LOW');
  assert.equal(req.clientType, undefined);

  // E02: user speaks in the tiny window between modelUsage observation and attempt-0 revert
  let trajReads = 0;
  const ls = {
    sent: [],
    reverted: [],
    async sendUserCascadeMessage(b) { this.sent.push(b); },
    async getTrajectorySteps() {
      return {
        steps: [
          { type: STEP.USER_INPUT, userInput: { items: [{ text: config.pingText }] } },
          { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '1000', cacheReadTokens: '150000' } } },
        ],
      };
    },
    async getAllCascadeTrajectories() {
      trajReads += 1;
      // User's new message moved lastUserInputStepIndex from 5 (our ping) to 7 right before revert!
      return {
        trajectorySummaries: {
          'cid-1': { stepCount: trajReads === 1 ? 7 : 8, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 7 },
        },
      };
    },
    async revertToCascadeStep(b) { this.reverted.push(b); },
  };

  const res = await pingConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 5, now: fakeClock(), sleepImpl: async () => {},
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'user_interrupted');
  assert.equal(ls.reverted.length, 0, 'must abort attempt-0 revert before deleting user turn');
});
