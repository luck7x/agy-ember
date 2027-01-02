import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ACTIONS, WRITABLE_CONFIG, createActions, sanitizeTemplate, syncDefaultWarmWindows, validatePatch } from '../src/actions.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { defaultState, getConversation, loadState, saveState } from '../src/state.mjs';

const NOW = Date.UTC(2026, 11, 8, 10, 0, 0);

function sandbox(recordPatch = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-actions-v5-'));
  const file = path.join(dir, 'state.json');
  const state = defaultState(NOW);
  state.armed = true;
  state.accountHash = 'test-account';
  state.activeCascadeId = 'cid-1';
  state.viewCascadeId = 'cid-1';
  const record = getConversation(state, 'cid-1', NOW);
  Object.assign(record, {
    title: 'A fixture conversation',
    model: 'MODEL_PLACEHOLDER_M534',
    modelLabel: 'Gemini 4 Neon (Low)',
    contextTokens: 234283,
    lastHitRate: 0.98,
    budgetPercent: 36.2,
    pings: 2,
    state: 'WARM',
    windowEndsAt: new Date(NOW + 30 * 60000).toISOString(),
    nextPingAt: new Date(NOW + 60000).toISOString(),
    ...recordPatch,
  });
  saveState(state, file);

  const readState = () => loadState(file);
  const persist = (next) => saveState(next, file);
  const readConfig = () => normalizeConfig(readState().config);
  const act = createActions({
    readState, readConfig, persist, now: () => NOW,
    hibernate: async () => {},
    compact: async () => ({ ok: true }),
    onManualCompact: async () => {},
    ...extra,
  });
  return { dir, file, act, readState, persist, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('every advertised CDP action in ACTIONS is reachable and safe', async () => {
  const needsId = new Set(['focus-conversation', 'view', 'pause-conversation', 'resume-conversation', 'warm-conversation', 'manual-compact']);
  const prevData = process.env.ANCHOR_DATA_DIR;
  const prevBrain = process.env.ANCHOR_BRAIN_DIR;
  try {
    for (const action of ACTIONS) {
      const box = sandbox();
      const tmpAnchor = path.join(box.dir, 'anchor');
      const tmpBrain = path.join(box.dir, 'brain');
      fs.mkdirSync(path.join(tmpBrain, 'cid-1', 'scratch'), { recursive: true });
      fs.mkdirSync(path.join(tmpBrain, 'cid-2', 'scratch'), { recursive: true });
      process.env.ANCHOR_DATA_DIR = tmpAnchor;
      process.env.ANCHOR_BRAIN_DIR = tmpBrain;

      const payload = {};
      if (needsId.has(action)) payload.cascadeId = 'cid-1';
      if (action === 'template') payload.template = { cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } } };
      if (action === 'quota-groups') payload.groups = [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.4 }] }];
      if (action === 'anchor-rename-title') { payload.cid = 'cid-1'; payload.title = 'New Title'; }
      if (action === 'anchor-mount-track') { payload.cid = 'cid-1'; payload.name = 'track-a'; payload.mode = 'rw'; }
      if (action === 'anchor-unmount-track') { payload.cid = 'cid-1'; payload.name = 'track-a'; }
      if (action === 'anchor-toggle-track-mode') {
        await box.act('anchor-mount-track', { cid: 'cid-1', name: 'track-a', mode: 'rw' });
        payload.cid = 'cid-1'; payload.name = 'track-a';
      }
      if (action === 'anchor-mount-borrow') { payload.cid = 'cid-1'; payload.borrowCid = 'cid-2'; }
      if (action === 'anchor-unmount-borrow') { payload.cid = 'cid-1'; payload.borrowCid = 'cid-2'; }
      if (action === 'anchor-promote-track') { payload.cid = 'cid-1'; payload.name = 'promoted-a'; }
      if (action === 'anchor-create-track') { payload.name = 'created-a'; }
      if (action === 'anchor-archive-track') {
        await box.act('anchor-create-track', { name: 'arch-a' });
        payload.name = 'arch-a';
      }

      const res = await box.act(action, payload);
      assert.equal(res.ok, true, `action ${action} failed: ${JSON.stringify(res)}`);
      box.cleanup();
    }
  } finally {
    if (prevData === undefined) delete process.env.ANCHOR_DATA_DIR; else process.env.ANCHOR_DATA_DIR = prevData;
    if (prevBrain === undefined) delete process.env.ANCHOR_BRAIN_DIR; else process.env.ANCHOR_BRAIN_DIR = prevBrain;
  }
});

test('pause / resume / force-warm / arm / off / reset-window / clear-trip / manual-compact work cleanly', async () => {
  const manualCalls = [];
  const box = sandbox({ state: 'TRIPPED', tripReason: 'cache_miss' }, { onManualCompact: (cid) => manualCalls.push(cid) });

  assert.equal((await box.act('clear-trip')).ok, true);
  assert.equal(box.readState().conversations['cid-1'].state, 'ACTIVE');

  assert.equal((await box.act('pause-conversation', { cascadeId: 'cid-1' })).ok, true);
  assert.equal(box.readState().conversations['cid-1'].paused, true);

  assert.equal((await box.act('resume-conversation', { cascadeId: 'cid-1' })).ok, true);
  assert.equal(box.readState().conversations['cid-1'].paused, false);

  assert.equal((await box.act('warm-conversation', { cascadeId: 'cid-1' })).ok, true);
  assert.equal(box.readState().conversations['cid-1'].manualWarm, true);

  const reset = await box.act('reset-window', { cascadeId: 'cid-1' });
  assert.equal(reset.ok, true);
  assert.equal(reset.windowEndsAt, new Date(NOW + 45 * 60000).toISOString());

  assert.equal((await box.act('off')).ok, true);
  assert.equal(box.readState().armed, false);
  assert.equal(box.readState().config.enabled, false);

  assert.equal((await box.act('arm')).ok, true);
  assert.equal(box.readState().armed, true);
  assert.equal(box.readState().config.enabled, true);

  assert.equal((await box.act('manual-compact', { cascadeId: 'cid-1' })).ok, true);
  assert.deepEqual(manualCalls, ['cid-1']);

  assert.equal((await box.act('rm -rf')).ok, false);
  box.cleanup();
});

test('validatePatch whitelists v5.2 writable keys, silently strips legacy heavyCompactIdleMinutes, and rejects unknown keys', () => {
  assert.equal(validatePatch({ targetWarmMinutes: 30, autoRelayEnabled: true, maxConcurrentSessions: 3 }).ok, true);
  const stripped = validatePatch({ targetWarmMinutes: 30, heavyCompactIdleMinutes: 10 });
  assert.equal(stripped.ok, true);
  assert.deepEqual(stripped.patch, { targetWarmMinutes: 30 });
  assert.equal(validatePatch({ targetWarmMinutes: 30, heavyCompactIdleMinutes: 10, evil: true }).ok, false);
  assert.equal(validatePatch(null).ok, false);
  assert.equal(validatePatch([]).ok, false);
  assert.equal(WRITABLE_CONFIG.has('heavyCompactIdleMinutes'), false);
  for (const key of ['targetWarmMinutes', 'warmMinTokens', 'hotCompactEnabled', 'hotCompactMinTokens', 'heavyCompactMinTokens', 'autoRelayEnabled', 'maxConcurrentSessions', 'minQuotaPercent', 'showCapsule']) {
    assert.equal(WRITABLE_CONFIG.has(key), true, key);
  }
});

test('template action stores sanitized cache-identity keys and clears on null', async () => {
  const box = sandbox();
  const res = await box.act('template', {
    cascadeId: 'cid-1',
    template: {
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', thinkingLevel: 'THINKING_LEVEL_HIGH' } },
      metadata: { requestId: 'r1', clientVersion: '1.0' },
      clientType: 'CLIENT_TYPE_CHAT',
      items: [{ text: 'not ours' }],
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.keys.sort(), ['cascadeConfig', 'clientType', 'metadata']);

  const stored = box.readState().conversations['cid-1'];
  assert.equal(stored.requestTemplate.clientType, 'CLIENT_TYPE_CHAT');
  assert.equal(stored.requestTemplate.metadata.requestId, undefined);
  assert.equal(stored.cascadeConfig.plannerConfig.planModel, 'MODEL_PLACEHOLDER_M532');
  assert.equal(stored.lastClientSendAt, new Date(NOW).toISOString());
  assert.equal(stored.unansweredUserTurn, false);

  const cleared = await box.act('template', { cascadeId: 'cid-1', template: null });
  assert.equal(cleared.cleared, true);
  assert.equal(box.readState().conversations['cid-1'].requestTemplate, null);

  assert.equal((await box.act('template', { cascadeId: 'cid-1', template: { metadata: {} } })).ok, false);
  assert.equal(sanitizeTemplate({ metadata: {} }), null);

  const st = box.readState();
  syncDefaultWarmWindows(st, normalizeConfig({ targetWarmMinutes: 60 }), NOW);
  assert.ok(Date.parse(st.conversations['cid-1'].windowEndsAt) >= NOW + 59 * 60000);
  box.cleanup();
});
