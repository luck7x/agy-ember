import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ACTIONS, WRITABLE_CONFIG, createActions, createApi, validatePatch } from '../src/api.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { renderPanelHtml } from '../src/panel.mjs';
import { defaultState, getConversation, loadState, saveState } from '../src/state.mjs';

const NOW = Date.UTC(2026, 11, 8, 10, 0, 0);

function sandbox(recordPatch = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-api-'));
  const state = defaultState(NOW);
  state.armed = true;
  state.activeCascadeId = 'cid-1';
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
  saveState(state, path.join(dir, 'state.json'));

  const file = path.join(dir, 'state.json');
  const readState = () => loadState(file);
  const persist = (next) => saveState(next, file);
  const readConfig = () => normalizeConfig(readState().config);
  const act = createActions({ readState, readConfig, persist, now: () => NOW });

  const handler = createApi({
    readState,
    readConfig,
    readAudit: () => [{ at: new Date(NOW).toISOString(), type: 'ping', hitRate: 0.98, usage: { inputTokens: '3724', cacheReadTokens: '237753' } }],
    persist,
    act,
    panelHtml: renderPanelHtml,
    now: () => NOW,
  });

  return { dir, file, handler, readState, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('GET /api/state returns the serialized view model', async () => {
  const box = sandbox();
  const res = await box.handler({ method: 'GET', path: '/api/state' });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.state.status, 'WARM');
  assert.equal(body.state.view.contextText, '234K');
  assert.equal(body.state.capsule.text.includes('234K'), true);
  assert.equal(body.state.version, 2);
  box.cleanup();
});

test('GET / serves the panel and it is self-contained', async () => {
  const box = sandbox();
  const res = await box.handler({ method: 'GET', path: '/' });
  assert.equal(res.status, 200);
  assert.match(res.contentType, /text\/html/);
  assert.match(res.body, /<title>Ember<\/title>/);
  assert.match(res.body, /data-view="settings"/);
  assert.equal(/https?:\/\//.test(res.body.replace(/http:\/\/www\.w3\.org/g, '')), false, 'no external resources');
  box.cleanup();
});

test('GET /api/health and /api/conversations', async () => {
  const box = sandbox();
  const health = JSON.parse((await box.handler({ method: 'GET', path: '/api/health' })).body);
  assert.equal(health.ok, true);
  assert.match(health.version, /^3\.\d+\./);

  const list = JSON.parse((await box.handler({ method: 'GET', path: '/api/conversations' })).body);
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].modelLabel, 'Gemini 4 Neon (Low)');
  box.cleanup();
});

test('POST /api/config persists and re-serializes', async () => {
  const box = sandbox();
  const res = await box.handler({ method: 'POST', path: '/api/config', body: { patch: { targetWarmMinutes: 30 } } });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.applied.targetWarmMinutes, 30);
  assert.equal(body.state.config.targetWarmMinutes, 30);
  assert.equal(loadState(box.file).config.targetWarmMinutes, 30, 'written to disk, not just returned');
  box.cleanup();
});

test('POST /api/config converts K inputs and rejects unknown keys', async () => {
  const box = sandbox();
  const ok = JSON.parse((await box.handler({ method: 'POST', path: '/api/config', body: { patch: { warmMinTokens: 150000 } } })).body);
  assert.equal(ok.state.config.warmMinTokens, 150000);

  const bad = await box.handler({ method: 'POST', path: '/api/config', body: { patch: { nope: 1 } } });
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error, /unknown config key/);
  box.cleanup();
});

test('config writes are clamped by the config module, not trusted raw', async () => {
  const box = sandbox();
  const body = JSON.parse((await box.handler({ method: 'POST', path: '/api/config', body: { patch: { minQuotaPercent: 900, targetWarmMinutes: 99999 } } })).body);
  assert.equal(body.state.config.minQuotaPercent, 100);
  assert.equal(body.state.config.targetWarmMinutes, 1440);
  box.cleanup();
});

test('every advertised action is reachable and safe', async () => {
  const needsId = new Set(['focus-conversation', 'view', 'pause-conversation', 'resume-conversation', 'warm-conversation']);
  for (const action of ACTIONS) {
    const box = sandbox();
    const state = box.readState();
    state.accountHash = 'test-account';
    saveState(state, box.file);
    const handler = createApi({
      readState: box.readState,
      readConfig: () => normalizeConfig(box.readState().config),
      persist: (next) => saveState(next, box.file),
      act: createActions({
        readState: box.readState,
        readConfig: () => normalizeConfig(box.readState().config),
        persist: (next) => saveState(next, box.file),
        now: () => NOW,
        hibernate: async () => {},
        compact: async () => ({ ok: true }),
        checkUpdate: async () => ({ ok: true, hasUpdate: false }),
        applyUpdate: async () => ({ ok: true, updated: false, upToDate: true }),
      }),
      panelHtml: renderPanelHtml,
      now: () => NOW,
    });
    const payload = { action };
    if (needsId.has(action)) payload.cascadeId = 'cid-1';
    if (action === 'template') payload.template = { cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } } };
    if (action === 'quota-groups') payload.groups = [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.4 }] }];
    const res = await handler({ method: 'POST', path: '/api/action', body: payload });
    assert.equal(res.status, 200, `action ${action} should succeed`);
    assert.equal(JSON.parse(res.body).ok, true, `action ${action}`);
    box.cleanup();
  }
});

test('view and focus-conversation move the window view without pinning', async () => {
  const box = sandbox();
  const view = JSON.parse((await box.handler({
    method: 'POST',
    path: '/api/action',
    body: {
      action: 'view',
      cascadeId: 'cid-other',
      panes: [
        { cascadeId: 'cid-1', title: 'left' },
        { cascadeId: 'cid-other', title: 'right' },
      ],
    },
  })).body);
  assert.equal(view.ok, true);
  const state = loadState(box.file);
  assert.equal(state.viewCascadeId, 'cid-other');
  assert.equal(state.viewPanes.length, 2);
  assert.deepEqual(state.viewPanes.map((pane) => pane.focused), [false, true]);

  await box.handler({ method: 'POST', path: '/api/action', body: { action: 'focus-conversation', cascadeId: 'cid-1' } });
  const focused = loadState(box.file);
  assert.equal(focused.viewCascadeId, 'cid-1');
  assert.equal(focused.activeCascadeId, 'cid-1');
  assert.equal('pinnedCascadeId' in focused, false, 'v2 has no pin at all');

  const missing = await box.handler({ method: 'POST', path: '/api/action', body: { action: 'view' } });
  assert.equal(missing.status, 400);
  box.cleanup();
});

test('pause / resume / force-warm are per conversation', async () => {
  const box = sandbox();
  await box.handler({ method: 'POST', path: '/api/action', body: { action: 'pause-conversation', cascadeId: 'cid-1' } });
  assert.equal(loadState(box.file).conversations['cid-1'].paused, true);

  await box.handler({ method: 'POST', path: '/api/action', body: { action: 'resume-conversation', cascadeId: 'cid-1' } });
  assert.equal(loadState(box.file).conversations['cid-1'].paused, false);

  await box.handler({ method: 'POST', path: '/api/action', body: { action: 'warm-conversation', cascadeId: 'cid-1' } });
  const record = loadState(box.file).conversations['cid-1'];
  assert.equal(record.manualWarm, true);
  assert.ok(record.windowEndsAt, 'a forced warm starts a window');
  box.cleanup();
});

test('arm/off toggle the armed flag and the enabled config together', async () => {
  const box = sandbox();
  await box.handler({ method: 'POST', path: '/api/action', body: { action: 'off' } });
  let state = loadState(box.file);
  assert.equal(state.armed, false);
  assert.equal(state.config.enabled, false);

  await box.handler({ method: 'POST', path: '/api/action', body: { action: 'arm' } });
  state = loadState(box.file);
  assert.equal(state.armed, true);
  assert.equal(state.config.enabled, true);
  box.cleanup();
});

test('reset-window restarts the clock from now', async () => {
  const box = sandbox();
  const body = JSON.parse((await box.handler({ method: 'POST', path: '/api/action', body: { action: 'reset-window' } })).body);
  assert.equal(body.ok, true);
  assert.equal(body.result.windowEndsAt, new Date(NOW + 45 * 60000).toISOString());
  box.cleanup();
});

test('clear-trip releases a tripped conversation', async () => {
  const box = sandbox({ state: 'TRIPPED', tripReason: 'cache_miss' });
  const body = JSON.parse((await box.handler({ method: 'POST', path: '/api/action', body: { action: 'clear-trip' } })).body);
  assert.equal(body.ok, true);
  const state = loadState(box.file);
  assert.equal(state.conversations['cid-1'].state, 'ACTIVE');
  assert.equal(state.conversations['cid-1'].tripReason, null);
  box.cleanup();
});

test('an unknown action is a 400, not a silent no-op', async () => {
  const box = sandbox();
  const res = await box.handler({ method: 'POST', path: '/api/action', body: { action: 'rm -rf' } });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /unknown action/);
  box.cleanup();
});

test('the token gate applies to writes only', async () => {
  const box = sandbox();
  const handler = createApi({
    readState: box.readState,
    readConfig: () => normalizeConfig(box.readState().config),
    persist: (next) => saveState(next, box.file),
    panelHtml: renderPanelHtml,
  });
  const denied = await handler({ method: 'POST', path: '/api/config', body: { patch: {} }, token: 'wrong', expectedToken: 'secret' });
  assert.equal(denied.status, 401);

  const allowed = await handler({ method: 'POST', path: '/api/config', body: { patch: {} }, token: 'secret', expectedToken: 'secret' });
  assert.equal(allowed.status, 200);

  const read = await handler({ method: 'GET', path: '/api/state', token: null, expectedToken: 'secret' });
  assert.equal(read.status, 200, 'reads stay open for the iframe');
  box.cleanup();
});

test('unknown routes and methods are explicit', async () => {
  const box = sandbox();
  assert.equal((await box.handler({ method: 'GET', path: '/api/nope' })).status, 404);
  assert.equal((await box.handler({ method: 'POST', path: '/api/state' })).status, 405);
  assert.equal((await box.handler({ method: 'GET', path: '/nope' })).status, 404);
  box.cleanup();
});

test('validatePatch whitelists the UI-writable keys', () => {  assert.equal(validatePatch({ targetWarmMinutes: 30 }).ok, true);
  assert.equal(validatePatch({ targetWarmMinutes: 30, evil: true }).ok, false);
  assert.equal(validatePatch(null).ok, false);
  assert.equal(validatePatch([]).ok, false);
  for (const key of ['targetWarmMinutes', 'warmMinTokens', 'hotCompactEnabled', 'hotCompactMinTokens', 'minQuotaPercent', 'showCapsule', 'autoUpdateCheck']) {
    assert.equal(WRITABLE_CONFIG.has(key), true, key);
  }
});

test('a captured template is stored, and null clears it', async () => {
  const box = sandbox();
  const body = {
    action: 'template',
    cascadeId: 'cid-1',
    template: {
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532', thinkingLevel: 'THINKING_LEVEL_HIGH' } },
      metadata: { requestId: 'r1' },
      clientType: 'CLIENT_TYPE_CHAT',
      items: [{ text: 'not ours' }],
    },
  };
  const posted = JSON.parse((await box.handler({ method: 'POST', path: '/api/action', body })).body);
  assert.equal(posted.ok, true);
  assert.deepEqual(posted.result.keys.sort(), ['cascadeConfig', 'clientType', 'metadata'], 'items are stripped');

  const stored = loadState(box.file).conversations['cid-1'];
  assert.equal(stored.requestTemplate.clientType, 'CLIENT_TYPE_CHAT');
  assert.equal(stored.requestTemplate.items, undefined);
  assert.equal(stored.cascadeConfig.plannerConfig.planModel, 'MODEL_PLACEHOLDER_M532');

  const cleared = JSON.parse((await box.handler({ method: 'POST', path: '/api/action', body: { action: 'template', cascadeId: 'cid-1', template: null } })).body);
  assert.equal(cleared.result.cleared, true);
  assert.equal(loadState(box.file).conversations['cid-1'].requestTemplate, null);

  const bad = await box.handler({ method: 'POST', path: '/api/action', body: { action: 'template', cascadeId: 'cid-1', template: { metadata: {} } } });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).result.error, '模板无效');
  box.cleanup();
});
