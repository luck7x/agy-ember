import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { COMPACT_COMMAND, compactConversation, compactItems, compactRequest, findCompactCommand } from '../src/compact.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { STEP } from '../src/trajectory.mjs';

const config = normalizeConfig({ compactTimeoutMs: 4000, pollIntervalMs: 2000 });

function fakeClock() {
  let t = 0;
  return () => { t += 1000; return t; };
}

function fakeLs(steps) {
  const sent = [];
  return {
    sent,
    async sendUserCascadeMessage(body) { sent.push(body); },
    async getTrajectorySteps() { return { steps }; },
  };
}

test('the compact item matches the composer shape exactly', () => {
  const [item] = compactItems();
  assert.equal(item.item.slashCommand.info.name, COMPACT_COMMAND);
  assert.equal(item.item.slashCommand.info.type, 'SLASH_COMMAND_TYPE_SYSTEM');
  assert.deepEqual(item.item.slashCommand.argumentValues, {});
});

test('compact refuses to send without a cascade config', () => {
  assert.throws(() => compactRequest({ cascadeId: 'c', cascadeConfig: {} }), /planModel/);
});

test('findCompactCommand picks compact out of the real command list', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'slashcommands.json'), 'utf8'));
  const found = findCompactCommand(fixture);
  assert.ok(found);
  assert.equal(found.info.name, 'compact');
  assert.equal(found.info.icon, 'collapse_all');
  assert.equal(findCompactCommand({ commands: [] }), null);
});

test('a checkpoint means the compaction really happened', async () => {
  const ls = fakeLs([{ type: STEP.USER_INPUT }, { type: STEP.CHECKPOINT }]);
  const result = await compactConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 10, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.checkpoint, true);
  assert.equal(ls.sent[0].items[0].item.slashCommand.info.name, 'compact');
});

test('no checkpoint means the compaction failed, and it is not retried', async () => {
  const ls = fakeLs([{ type: STEP.USER_INPUT }]);
  const result = await compactConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 10, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_checkpoint');
  assert.equal(ls.sent.length, 1, 'a paid compaction is never fired twice');
});

test('an error step is surfaced with the server message', async () => {
  const ls = fakeLs([{ type: STEP.ERROR_MESSAGE, errorMessage: { error: { shortError: 'quota exhausted' } } }]);
  const result = await compactConversation({
    ls, cascadeId: 'cid-1', config, cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 10, now: fakeClock(), sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'compact_error');
  assert.match(result.error, /quota exhausted/);
});

test('user message arriving mid-compact aborts immediately as user_interrupted instead of hanging 180 s', async () => {
  let t = 0;
  const stepClock = () => { t += 2000; return t; };
  const ls = fakeLs([
    { type: STEP.USER_INPUT, userInput: { items: [{ item: { slashCommand: { info: { name: 'compact' } } } }] } },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: 'continue working on section 2' }] } },
  ]);
  const result = await compactConversation({
    ls,
    cascadeId: 'cid-1',
    config: normalizeConfig({ compactTimeoutMs: 180000, pollIntervalMs: 2000 }),
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 10,
    now: stepClock,
    sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'user_interrupted');
  assert.equal(result.checkpoint, false);
  assert.ok(t < 10000, `expected immediate interrupt exit, elapsed=${t}`);
});

test('IDLE trajectory with no checkpoint fails fast instead of blocking for 180 s', async () => {
  let t = 0;
  const stepClock = () => { t += 5000; return t; };
  const ls = {
    sent: [],
    async sendUserCascadeMessage(body) { this.sent.push(body); },
    async getTrajectorySteps() { return { steps: [{ type: STEP.USER_INPUT }] }; },
    async getAllCascadeTrajectories() {
      return { trajectorySummaries: { 'cid-1': { stepCount: 11, status: 'CASCADE_RUN_STATUS_IDLE' } } };
    },
  };
  const result = await compactConversation({
    ls,
    cascadeId: 'cid-1',
    config: normalizeConfig({ compactTimeoutMs: 180000, pollIntervalMs: 5000 }),
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 10,
    now: stepClock,
    sleepImpl: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_checkpoint');
  assert.ok(t < 45000, `expected fail-fast well below 180 s, elapsed=${t}`);
});
