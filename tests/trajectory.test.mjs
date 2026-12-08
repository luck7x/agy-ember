import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  STEP, cascadeConfigFor, contextTokens, errorStep, fileUriToPath, hasCheckpoint, isRunning, lastUsage,
  listSummaries, modelOf, numSteps, pickSummary, stepTypeName, summarizeTrajectory,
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
