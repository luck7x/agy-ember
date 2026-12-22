import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const hook = path.join(import.meta.dirname, '..', 'hooks', 'pre-invocation.mjs');

function sandbox(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-hook-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2));
  return dir;
}

function runHook(dataDir, payload) {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    env: { ...process.env, EMBER_DATA_DIR: dataDir, EMBER_LOG_LEVEL: 'silent' },
    encoding: 'utf8',
  });
  return { stdout: result.stdout.trim(), stderr: result.stderr.trim(), status: result.status };
}

function baseState(overrides = {}) {
  return {
    version: 1,
    config: {},
    learner: { warmGapMs: null, coldGapMs: null, samples: 0 },
    activeCascadeId: 'cid-1',
    conversations: {
      'cid-1': {
        cascadeId: 'cid-1',
        injectedAtStepIndex: null,
        injectedAt: null,
        handoffAt: '2026-12-08T07:40:00.000Z',
        handoffFiles: 3,
        handoffMessage: '[ember] handoff 12-08 15:40 (pre-compaction)\nedit: src/scheduler.mjs (whole)',
        ...overrides,
      },
    },
  };
}

test('the first invocation injects the handoff once', () => {
  const dir = sandbox(baseState());
  const { stdout, status } = runHook(dir, { conversationId: 'cid-1', initialNumSteps: 42, hookEventName: 'PreInvocation' });

  assert.equal(status, 0);
  const payload = JSON.parse(stdout);
  assert.equal(payload.injectSteps.length, 1);
  const systemMessage = payload.injectSteps[0].systemMessage;
  assert.match(systemMessage.systemMessage, /^\[ember\] handoff/);
  assert.match(systemMessage.metadata.user_markdown, /restored 3 file anchors/);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(saved.conversations['cid-1'].injectedAtStepIndex, 42);
});

test('the second invocation is silent — the prefix is never rewritten', () => {
  const dir = sandbox(baseState({ injectedAtStepIndex: 42 }));
  const { stdout, status } = runHook(dir, { conversationId: 'cid-1', initialNumSteps: 43 });
  assert.equal(status, 0);
  assert.equal(stdout, '{}');
});

test('an unknown conversation is ignored', () => {
  const dir = sandbox(baseState());
  const { stdout } = runHook(dir, { conversationId: 'cid-other', initialNumSteps: 1 });
  assert.equal(stdout, '{}');
});

test('a missing handoff message is ignored', () => {
  const dir = sandbox(baseState({ handoffMessage: '' }));
  const { stdout } = runHook(dir, { conversationId: 'cid-1', initialNumSteps: 1 });
  assert.equal(stdout, '{}');
});

test('garbage on stdin never breaks the agent loop', () => {
  const dir = sandbox(baseState());
  const result = spawnSync(process.execPath, [hook], {
    input: 'not json at all',
    env: { ...process.env, EMBER_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '{}');
});

test('an empty stdin never breaks the agent loop', () => {
  const dir = sandbox(baseState());
  const result = spawnSync(process.execPath, [hook], {
    input: '',
    env: { ...process.env, EMBER_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '{}');
});

test('a corrupt state file never breaks the agent loop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-hook-'));
  fs.writeFileSync(path.join(dir, 'state.json'), '{ broken');
  const { stdout, status } = runHook(dir, { conversationId: 'cid-1', initialNumSteps: 1 });
  assert.equal(status, 0);
  assert.equal(stdout, '{}');
});

test('the hook file stays tiny — it runs inside the model call path', () => {
  const size = fs.statSync(hook).size;
  assert.ok(size < 6000, `hook is ${size} bytes`);
});

test('hooks.json declares exactly one PreInvocation handler', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'hooks.json'), 'utf8'));
  const names = Object.keys(manifest);
  assert.equal(names.length, 1);
  const handlers = manifest[names[0]].PreInvocation;
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].type, 'command');
  assert.match(handlers[0].command, /hooks[\\/]pre-invocation\.mjs$/);
  assert.ok(handlers[0].timeout <= 10);

  const declaredPath = handlers[0].command.replace(/^node\s+/, '').replace(/^\.\//, '');
  const declared = path.join(import.meta.dirname, '..', declaredPath);
  assert.ok(fs.existsSync(declared), `declared hook command does not exist: ${declared}`);
});

test('PreInvocation skips injection during Ember mutationInFlightUntil and on warm uncompacted sessions', () => {
  const inFlight = sandbox(baseState({
    mutationInFlightUntil: new Date(Date.now() + 60000).toISOString(),
  }));
  assert.equal(runHook(inFlight, { conversationId: 'cid-1', initialNumSteps: 42 }).stdout, '{}');

  const warmUncompacted = sandbox(baseState({
    state: 'WARM',
    compactAt: null,
    compactedRecently: false,
  }));
  assert.equal(runHook(warmUncompacted, { conversationId: 'cid-1', initialNumSteps: 42 }).stdout, '{}');
});

test('PreInvocation honors handoff/<cid>.json ledger and never duplicates after a stale sidecar saveState', async () => {
  const { saveState } = await import('../src/state.mjs');
  const staleInMemory = baseState();
  const dir = sandbox(staleInMemory);
  const handoffDir = path.join(dir, 'handoff');
  fs.mkdirSync(handoffDir, { recursive: true });
  const ledgerPath = path.join(handoffDir, 'cid-1.json');
  fs.writeFileSync(ledgerPath, JSON.stringify({
    cascadeId: 'cid-1',
    createdAt: '2026-12-08T07:40:00.000Z',
    reason: 'pre-compact',
    armed: true,
    injectedAt: null,
    injectedAtStepIndex: null,
    message: staleInMemory.conversations['cid-1'].handoffMessage,
  }, null, 2));

  // 1st invocation injects once and writes both handoff/<cid>.json and state.json.
  const first = runHook(dir, { conversationId: 'cid-1', initialNumSteps: 939 });
  assert.equal(JSON.parse(first.stdout).injectSteps.length, 1);

  // Simulate sidecar finishing an older tick and saving its stale pre-hook memory snapshot!
  const staleClone = JSON.parse(JSON.stringify(staleInMemory));
  assert.equal(staleClone.conversations['cid-1'].injectedAtStepIndex, null);
  saveState(staleClone, path.join(dir, 'state.json'));

  const mergedDisk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(mergedDisk.conversations['cid-1'].injectedAtStepIndex, 939, 'saveState must preserve concurrent hook injection');

  // Even if state.json were somehow reset externally, the independent handoff/<cid>.json ledger still blocks duplicates.
  const second = runHook(dir, { conversationId: 'cid-1', initialNumSteps: 943 });
  assert.equal(second.stdout, '{}', 'second PreInvocation in the same tool loop must stay silent');

  // Unarmed disk breakpoint (from automatic hibernation on an uncompacted session) must never inject.
  const dirUnarmed = sandbox(baseState());
  fs.mkdirSync(path.join(dirUnarmed, 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(dirUnarmed, 'handoff', 'cid-1.json'), JSON.stringify({
    cascadeId: 'cid-1',
    createdAt: '2026-12-08T07:40:00.000Z',
    reason: 'window_closed',
    armed: false,
    injectedAt: null,
    injectedAtStepIndex: null,
  }, null, 2));
  assert.equal(runHook(dirUnarmed, { conversationId: 'cid-1', initialNumSteps: 100 }).stdout, '{}');
});
