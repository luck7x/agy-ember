import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  RELAY_CONTINUE_TEXT, STEP, cascadeConfigFor, contextTokens, errorStep, fileUriToPath, hasCheckpoint,
  inspectTurnTail, isRunning, lastUsage, listSummaries, modelOf, numSteps, pickSummary, stepTypeName, summarizeTrajectory,
} from '../src/trajectory.mjs';

const trajectoryFixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'trajectory.json'), 'utf8'));
const cascadesFixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'cascades.json'), 'utf8'));

test('listSummaries flattens the cheap listing', () => {
  const summaries = listSummaries(cascadesFixture);
  assert.equal(summaries.length, 3);
  const fixture = summaries.find((summary) => summary.cascadeId === 'cid-fixture');
  assert.equal(fixture.stepCount, 12);
  assert.equal(fixture.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(fixture.lastUserInputStepIndex, 0);
});

test('pickSummary returns null for an unknown conversation', () => {
  assert.equal(pickSummary(cascadesFixture, 'cid-fixture').stepCount, 12);
  assert.equal(pickSummary(cascadesFixture, 'nope'), null);
});

test('isRunning only matches the running status', () => {
  assert.equal(isRunning('CASCADE_RUN_STATUS_RUNNING'), true);
  assert.equal(isRunning('CASCADE_RUN_STATUS_IDLE'), false);
  assert.equal(isRunning(undefined), false);
});

test('numSteps prefers the total over the page size', () => {
  assert.equal(numSteps(trajectoryFixture), 12);
  assert.equal(numSteps({ trajectory: { steps: [{}, {}] } }), 2);
});

test('modelOf reads the generator metadata first', () => {
  assert.equal(modelOf(trajectoryFixture.trajectory), 'MODEL_PLACEHOLDER_M532');
  assert.equal(modelOf({ steps: [{ metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M427' } } }] }), 'MODEL_PLACEHOLDER_M427');
  assert.equal(modelOf({ steps: [{ userInput: { userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_X' } } } }] }), 'MODEL_PLACEHOLDER_X');
  assert.equal(modelOf({}), null);
});

test('cascadeConfigFor recovers the persisted config, else the model', () => {
  const config = cascadeConfigFor(trajectoryFixture.trajectory);
  assert.deepEqual(config, { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } });

  const fromModel = cascadeConfigFor({ steps: [], generatorMetadata: [{ chatModel: { model: 'MODEL_PLACEHOLDER_M427' } }] });
  assert.deepEqual(fromModel, { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M427' } });

  assert.equal(cascadeConfigFor({ steps: [], generatorMetadata: [] }), null);
});

test('contextTokens and maxContextTokens come from the last generator entry', () => {
  assert.equal(contextTokens(trajectoryFixture.trajectory), 186302);
  assert.equal(summarizeTrajectory(trajectoryFixture.trajectory).maxContextTokens, 512000);
  assert.equal(contextTokens({}), null);
});

test('lastUsage finds the newest step that carries usage', () => {
  const usage = lastUsage(trajectoryFixture.trajectory.steps);
  assert.equal(usage.cacheReadTokens, '167490');
  assert.equal(lastUsage([]), null);
});

test('hasCheckpoint and errorStep look at step types', () => {
  assert.equal(hasCheckpoint([{ type: STEP.CHECKPOINT }]), true);
  assert.equal(hasCheckpoint([{ type: STEP.PLANNER_RESPONSE }]), false);

  const failed = errorStep([
    { type: STEP.USER_INPUT },
    { type: STEP.ERROR_MESSAGE, errorMessage: { error: { shortError: 'plan model not specified', userErrorMessage: 'Agent execution terminated due to error.' } } },
  ]);
  assert.equal(failed.shortError, 'plan model not specified');
  assert.equal(errorStep([{ type: STEP.USER_INPUT }]), null);
});

test('stepTypeName strips the proto prefix', () => {
  assert.equal(stepTypeName({ type: 'CORTEX_STEP_TYPE_VIEW_FILE' }), 'VIEW_FILE');
  assert.equal(stepTypeName({}), '');
});

test('fileUriToPath handles the absolutePathUri form seen on Windows', () => {
  assert.equal(fileUriToPath('file:///d:/repo/.ai-state/INDEX.md'), 'd:\\repo\\.ai-state\\INDEX.md');
  assert.equal(fileUriToPath(null), null);
});

test('listSummaries resolves /btw side-question titles from parent annotations instead of raw forked prompts', () => {
  const summaries = listSummaries({
    trajectorySummaries: {
      'cid-parent': {
        summary: '初始长摘要',
        stepCount: 156,
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE',
        annotations: JSON.stringify({
          title: '主课题讨论',
          sideQuestionCascadeIds: ['cid-btw-1', 'cid-btw-pending'],
          sideQuestionTitles: {
            'cid-btw-1': '单窗口推理讲解策略',
          },
        }),
      },
      'cid-btw-1': {
        summary: '"D:\\workspace\\very_long_raw_first_user_prompt.docx" 请协助检查文档结构与细节',
        stepCount: 184,
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryType: 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION',
      },
      'cid-btw-pending': {
        summary: '"D:\\workspace\\very_long_raw_first_user_prompt.docx" 请协助检查文档结构与细节',
        stepCount: 158,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        trajectoryType: 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION',
      },
    },
  });

  const parent = summaries.find((s) => s.cascadeId === 'cid-parent');
  assert.equal(parent.title, '主课题讨论');
  assert.equal(parent.isSideQuestion, false);

  const btw = summaries.find((s) => s.cascadeId === 'cid-btw-1');
  assert.equal(btw.isSideQuestion, true);
  assert.equal(btw.parentCascadeId, 'cid-parent');
  assert.equal(btw.title, '支线 · 单窗口推理讲解策略');

  const pending = summaries.find((s) => s.cascadeId === 'cid-btw-pending');
  assert.equal(pending.isSideQuestion, true);
  assert.equal(pending.parentCascadeId, 'cid-parent');
  assert.equal(pending.title, '', 'pending /btw without generated title must not leak raw parent prompt');
});

test('inspectTurnTail isolates turnUsage to the latest turn and flags unanswered human turns', () => {
  const pingText = 'Reply OK only. Do not call any tools.';
  const answeredPrev = [
    { type: STEP.USER_INPUT, userInput: { items: [{ text: 'first question' }] } },
    {
      type: STEP.PLANNER_RESPONSE,
      metadata: { finishedGeneratingAt: '2026-12-08T12:06:36.008Z', modelUsage: { inputTokens: '2000', cacheReadTokens: '138000', outputTokens: '400' } },
      plannerResponse: { response: 'first answer' },
    },
  ];

  const unanswered = inspectTurnTail([
    ...answeredPrev,
    { type: STEP.USER_INPUT, metadata: { createdAt: '2026-12-08T12:11:44.412Z' }, userInput: { items: [{ text: 'second question' }] } },
  ], { ignoreText: pingText });
  assert.equal(unanswered.hasTurnBoundary, true);
  assert.equal(unanswered.hasRealUserTurn, true);
  assert.equal(unanswered.unansweredUserTurn, true);
  assert.equal(unanswered.turnUsage, null, 'must never leak previous turn usage across a new USER_INPUT');
  assert.equal(unanswered.turnUsageTimestamp, null);

  const unansweredWithOrphanPing = inspectTurnTail([
    ...answeredPrev,
    { type: STEP.USER_INPUT, userInput: { items: [{ text: 'second question' }] } },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: pingText }] } },
    {
      type: STEP.PLANNER_RESPONSE,
      metadata: { finishedGeneratingAt: '2026-12-08T12:12:00.000Z', modelUsage: { inputTokens: '10', cacheReadTokens: '140000', outputTokens: '2' } },
      plannerResponse: { response: 'OK' },
    },
  ], { ignoreText: pingText });
  assert.equal(unansweredWithOrphanPing.unansweredUserTurn, true, 'an orphaned ping must not mark an unanswered prompt as answered');
  assert.equal(unansweredWithOrphanPing.turnUsage, null);

  const relayTurn = inspectTurnTail([
    { type: STEP.CHECKPOINT, checkpoint: { userIntent: 'summary' } },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: RELAY_CONTINUE_TEXT }] } },
    {
      type: STEP.PLANNER_RESPONSE,
      metadata: { finishedGeneratingAt: '2026-12-08T12:20:10.000Z', modelUsage: { inputTokens: '4000', cacheReadTokens: '36000', outputTokens: '500' } },
      plannerResponse: { response: 'resumed work' },
    },
  ], { ignoreText: pingText });
  assert.equal(relayTurn.hasRealUserTurn, false);
  assert.equal(relayTurn.unansweredUserTurn, false);
  assert.equal(relayTurn.turnUsage?.cacheReadTokens, '36000');
  assert.equal(relayTurn.turnUsageTimestamp, '2026-12-08T12:20:10.000Z');
});
