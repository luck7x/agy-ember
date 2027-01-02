import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  StateReadError, arm, createStateStore, defaultState, disarm, getConversation, isArmed, learnerFor, listLearners, loadState, normalizeState,
  pruneState, recordInjection, saveState, setCapsuleUi, setConfig, setLearner, updateConversation, wasInjected,
} from '../src/state.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ember-state-'));
}

test('a missing state file yields defaults instead of throwing', () => {
  const file = path.join(tmpDir(), 'state.json');
  const state = loadState(file);
  assert.equal(state.version, 10);
  assert.equal(state.config.targetWarmMinutes, 45);
  assert.deepEqual(state.conversations, {});
});

test('saveState writes atomically and leaves no temp files behind', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const state = defaultState();
  getConversation(state, 'cid-a');
  saveState(state, file);

  const names = fs.readdirSync(dir);
  assert.deepEqual(names, ['state.json']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).conversations['cid-a'].cascadeId, 'cid-a');
});

test('loadState repairs a corrupt file', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{ not json');
  const state = loadState(file);
  assert.equal(state.version, 10);
});

test('normalizeState re-validates the config it finds on disk', () => {
  const state = normalizeState({ config: { targetWarmMinutes: '9999', hotCompactEnabled: false } });
  assert.equal(state.config.targetWarmMinutes, 1440);
  assert.equal(state.config.hotCompactEnabled, false);
  assert.equal(state.config.warmMinTokens, 120000);
});

test('injection is recorded exactly once', () => {
  const state = defaultState();
  getConversation(state, 'cid-a');
  assert.equal(wasInjected(state, 'cid-a'), false);
  assert.equal(recordInjection(state, 'cid-a', 7), true);
  assert.equal(recordInjection(state, 'cid-a', 9), false);
  assert.equal(wasInjected(state, 'cid-a'), true);
  assert.equal(state.conversations['cid-a'].injectedAtStepIndex, 7);
});

test('updateConversation creates the record on demand', () => {
  const state = defaultState();
  const record = updateConversation(state, 'cid-new', { model: 'MODEL_PLACEHOLDER_M532' });
  assert.equal(record.model, 'MODEL_PLACEHOLDER_M532');
  assert.ok(record.lastSeenAt);
});

test('pruneState forgets conversations nobody touched', () => {
  const now = Date.UTC(2026, 11, 8);
  const state = defaultState(now);
  getConversation(state, 'old', now - 40 * 86400000);
  getConversation(state, 'fresh', now);
  state.conversations.old.lastSeenAt = new Date(now - 40 * 86400000).toISOString();
  state.conversations.fresh.lastSeenAt = new Date(now).toISOString();

  assert.equal(pruneState(state, { now, maxAgeDays: 14 }), 1);
  assert.equal(Boolean(state.conversations.old), false);
  assert.equal(Boolean(state.conversations.fresh), true);
});

test('a v1 state file migrates: no pin, and the old default pool size becomes 0 (unlimited)', () => {
  const state = normalizeState({
    version: 1,
    pinnedCascadeId: 'cid-old',
    config: { maxConcurrentSessions: 1, targetWarmMinutes: 30 },
    conversations: { 'cid-old': { cascadeId: 'cid-old', pinnedCascadeId: 'cid-old', state: 'WARM' } },
  });
  assert.equal('pinnedCascadeId' in state, false);
  assert.equal('pinnedCascadeId' in state.conversations['cid-old'], false);
  assert.equal(state.config.maxConcurrentSessions, 0, 'a stored 1 was the v1 default, not a choice');
  assert.equal(state.config.targetWarmMinutes, 30, 'a real choice is kept');
  assert.equal(state.version, 10);
});

test('a v2 state file migrates its default pool size of 3 to unlimited', () => {
  assert.equal(normalizeState({ version: 2, config: { maxConcurrentSessions: 3 } }).config.maxConcurrentSessions, 0);
});

test('a v3 state keeps an explicit positive limit', () => {
  assert.equal(normalizeState({ version: 3, config: { maxConcurrentSessions: 2 } }).config.maxConcurrentSessions, 2);
  assert.equal(normalizeState({ version: 3, config: { maxConcurrentSessions: 0 } }).config.maxConcurrentSessions, 0);
});

test('a v3 state clamps polluted Gemini learners and re-schedules warm windows', () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const state = normalizeState({
    version: 3,
    config: {},
    learners: {
      MODEL_PLACEHOLDER_M532: { warmGapMs: 47262210, coldGapMs: null, samples: 5, label: 'Gemini 4 Neon (High)' },
      MODEL_PLACEHOLDER_M427: { warmGapMs: 906734, coldGapMs: 1567684, samples: 4, label: 'Gemini 4 Carbon (High)' },
      MODEL_PLACEHOLDER_M402: { warmGapMs: 2400000, coldGapMs: null, samples: 2, label: 'Claude Opus 5.5 (High)' },
    },
    conversations: {
      'cid-neon': {
        cascadeId: 'cid-neon',
        model: 'MODEL_PLACEHOLDER_M532',
        modelLabel: 'Gemini 4 Neon (High)',
        state: 'WARM',
        settledAt: new Date(now - 60000).toISOString(),
        ttlMs: 3600000,
        pingIntervalMs: 3060000,
        nextPingAt: new Date(now + 3000000).toISOString(),
      },
    },
  }, now);

  assert.equal(state.learners.MODEL_PLACEHOLDER_M532.warmGapMs, 190000, 'the 13-hour sample is clamped to the Neon ceiling');
  assert.equal(state.learners.MODEL_PLACEHOLDER_M427.warmGapMs, 150000);
  assert.equal(state.learners.MODEL_PLACEHOLDER_M427.coldGapMs, 150000);
  assert.equal(state.learners.MODEL_PLACEHOLDER_M402.warmGapMs, 2400000, 'Claude keeps its explicit-cache hour');

  const record = state.conversations['cid-neon'];
  assert.equal(record.ttlMs, 165000, 'the window is recomputed from the cleaned bucket (Neon default for a legacy bucket)');
  assert.equal(record.pingIntervalMs, Math.round(165000 * 0.85));
  assert.equal(record.nextPingAt, new Date(now - 60000 + Math.round(165000 * 0.85)).toISOString());
});

test('setConfig clamps through the config module', () => {
  const state = defaultState();
  const config = setConfig(state, { minQuotaPercent: '500', hotCompactEnabled: false });
  assert.equal(config.minQuotaPercent, 100);
  assert.equal(config.hotCompactEnabled, false);
});

test('a fresh state is unarmed, and arming is explicit', () => {
  const now = Date.UTC(2026, 11, 8);
  const state = defaultState(now);
  assert.equal(isArmed(state), false, 'installing must not start spending');

  arm(state, now);
  assert.equal(isArmed(state), true);
  assert.equal(state.armedAt, new Date(now).toISOString());

  disarm(state);
  assert.equal(isArmed(state), false);
});

test('an unarmed state survives a round trip through disk', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const state = defaultState();
  arm(state);
  saveState(state, file);
  assert.equal(isArmed(loadState(file)), true);
});

test('TTL learners are per model and never bleed into each other', () => {
  const state = defaultState();
  setLearner(state, 'MODEL_PLACEHOLDER_CARBON', { warmGapMs: 90000, coldGapMs: null, samples: 1 });
  setLearner(state, 'MODEL_PLACEHOLDER_M532 neon', { warmGapMs: 240000, coldGapMs: 420000, samples: 6 });

  assert.equal(learnerFor(state, 'MODEL_PLACEHOLDER_CARBON').warmGapMs, 90000);
  assert.equal(learnerFor(state, 'MODEL_PLACEHOLDER_M532 neon').warmGapMs, 240000);
  assert.deepEqual(learnerFor(state, 'MODEL_PLACEHOLDER_UNKNOWN'), { warmGapMs: null, coldGapMs: null, samples: 0, label: null, history: [] });
  assert.equal(listLearners(state).length, 2);
});

test('a pre-v1.1 global learner is still honoured as a fallback bucket', () => {
  const state = normalizeState({ learner: { warmGapMs: 255000, coldGapMs: null, samples: 3 } });
  assert.equal(learnerFor(state, 'MODEL_PLACEHOLDER_ANY').warmGapMs, 255000);

  setLearner(state, 'MODEL_PLACEHOLDER_ANY', { warmGapMs: 120000, coldGapMs: null, samples: 1 });
  assert.equal(learnerFor(state, 'MODEL_PLACEHOLDER_ANY').warmGapMs, 120000, 'a real bucket beats the legacy one');
});

test('learners survive a save/load cycle', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const state = defaultState();
  setLearner(state, 'MODEL_PLACEHOLDER_CARBON', { warmGapMs: 100000, coldGapMs: null, samples: 2 });
  saveState(state, file);

  const reloaded = loadState(file);
  assert.equal(learnerFor(reloaded, 'MODEL_PLACEHOLDER_CARBON').warmGapMs, 100000);
});

test('saveState maintains a verified .bak snapshot and loadState self-heals from .bak when state.json is corrupt or missing', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');

  // First save writes the primary file cleanly.
  const s1 = defaultState();
  arm(s1);
  setConfig(s1, { warmMinTokens: 100000, hotCompactMinTokens: 160000, minQuotaPercent: 4 });
  setLearner(s1, 'MODEL_PLACEHOLDER_M532', { warmGapMs: 160000, coldGapMs: null, samples: 20 });
  saveState(s1, file);

  // Second save snapshots s1 to state.json.bak before replacing state.json.
  const s2 = loadState(file);
  getConversation(s2, 'cid-live');
  saveState(s2, file);
  assert.ok(fs.existsSync(`${file}.bak`), 'second save creates verified .bak snapshot');

  // Corrupt primary state.json — both normal and strict loadState recover armed: true + config + learners from .bak.
  fs.writeFileSync(file, '{ truncated');
  const recoveredCorrupt = loadState(file, Date.now(), { strict: true });
  assert.equal(isArmed(recoveredCorrupt), true);
  assert.equal(recoveredCorrupt.config.minQuotaPercent, 4);
  assert.equal(recoveredCorrupt.config.warmMinTokens, 100000);
  assert.equal(learnerFor(recoveredCorrupt, 'MODEL_PLACEHOLDER_M532').samples, 20);

  // Even if primary state.json vanishes transiently, .bak prevents resetting to unarmed defaults.
  fs.rmSync(file, { force: true });
  const recoveredMissing = loadState(file, Date.now(), { strict: true });
  assert.equal(isArmed(recoveredMissing), true);
  assert.equal(recoveredMissing.config.minQuotaPercent, 4);
});

test('strict loadState throws StateReadError on corrupt state without .bak instead of wiping to unarmed defaults', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{ broken json');

  assert.throws(
    () => loadState(file, Date.now(), { strict: true }),
    (err) => err instanceof StateReadError && err.status === 'corrupt',
  );

  // A genuine first install (missing primary and missing .bak) still initializes defaults cleanly.
  const fresh = loadState(path.join(dir, 'nonexistent.json'), Date.now(), { strict: true });
  assert.equal(isArmed(fresh), false);
  assert.equal(fresh.version, 10);
});

test('setCapsuleUi normalizes and persists open/pos/view across state reloads', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const state = defaultState();
  setCapsuleUi(state, { open: true, pos: { h: 'right', x: 18, v: 'bottom', y: 96 }, view: 'settings' });
  saveState(state, file);

  const reloaded = loadState(file);
  assert.deepEqual(reloaded.ui, {
    open: true,
    pos: { h: 'right', x: 18, v: 'bottom', y: 96 },
    view: 'settings',
    expanded: false,
    tab: 'overview',
  });

  // Invalid pos values are rejected cleanly without throwing or wiping existing position.
  setCapsuleUi(reloaded, { pos: { foo: 'bar' }, view: 'bogus', open: false, expanded: true, tab: 'memory' });
  assert.deepEqual(reloaded.ui, {
    open: false,
    pos: { h: 'right', x: 18, v: 'bottom', y: 96 },
    view: 'main',
    expanded: true,
    tab: 'memory',
  });
});

test('E04: packStateForDisk preserves legitimate 0-valued cycle/index fields and createStateStore retains dirty on write failure', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const s = defaultState();
  const r = getConversation(s, 'cid-zero');
  Object.assign(r, {
    softWarnedCycle: 0,
    relayWarnedCycle: 0,
    lastCheckpointIdx: 0,
    lastUserInputStepIndex: 0,
    injectedAtStepIndex: 0,
    lastPingStepIndex: 0,
    lastRelayInputStepIndex: 0,
  });
  saveState(s, file);

  const loaded = loadState(file);
  const lr = loaded.conversations['cid-zero'];
  assert.strictEqual(lr.softWarnedCycle, 0);
  assert.strictEqual(lr.relayWarnedCycle, 0);
  assert.strictEqual(lr.lastCheckpointIdx, 0);
  assert.strictEqual(lr.lastUserInputStepIndex, 0);
  assert.strictEqual(lr.injectedAtStepIndex, 0);
  assert.strictEqual(lr.lastPingStepIndex, 0);
  assert.strictEqual(lr.lastRelayInputStepIndex, 0);

  let shouldFail = true;
  const storeFile = path.join(dir, 'store-state.json');
  const store = createStateStore({
    file: storeFile,
    debounceMs: 5000,
    writeImpl: async (f, val) => {
      if (shouldFail) throw new Error('simulated disk EACCES');
      fs.writeFileSync(f, `${JSON.stringify(val)}\n`, 'utf8');
    },
  });
  arm(store.state);
  store.markDirty();
  await assert.rejects(() => store.flushNow(), /EACCES/);
  assert.equal(store.dirty, true, 'failed flush MUST preserve dirty=true');
  assert.equal(store.reloadIfExternal(), false, 'dirty store must never be overwritten by reloadIfExternal');

  shouldFail = false;
  await store.flushNow();
  assert.equal(store.dirty, false);
  await store.close();

  // In-flight older async write must drain BEFORE close() writes latest state (never clobbering newer state!)
  const raceFile = path.join(dir, 'race-close.json');
  let notifyStarted = null;
  let releaseSlowWrite = null;
  const started = new Promise((r) => { notifyStarted = r; });
  const raceStore = createStateStore({
    file: raceFile,
    debounceMs: 5000,
    writeImpl: async (f, val) => {
      notifyStarted?.();
      await new Promise((r) => { releaseSlowWrite = r; });
      fs.writeFileSync(f, `${JSON.stringify(val)}\n`, 'utf8');
    },
  });
  const inflight = raceStore.markDirty({ immediate: true }); // writes armed: false
  await started;
  arm(raceStore.state);
  raceStore.markDirty(); // mutates to armed: true while older write is in-flight!
  const closing = raceStore.close();
  releaseSlowWrite?.();
  await Promise.all([inflight, closing]);
  assert.equal(loadState(raceFile).armed, true, 'async close() must drain writeChain before final saveState');
});
