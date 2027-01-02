import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import {
  UI_STATUS, buildUiState, capsuleOf, deriveStatus, formatCountdown, formatPercent, formatTokens,
  formatTtl, modelShortOf, modelTextOf, pickAudit, sideOf, summarizeAudit,
} from '../src/ui-state.mjs';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const config = normalizeConfig({});

function record(overrides = {}) {
  return {
    cascadeId: 'cid-1',
    title: 'Anti Gravity Cache Expiration Research',
    scope: 'main',
    model: 'MODEL_PLACEHOLDER_M534',
    modelLabel: 'Gemini 4 Neon (Low)',
    contextTokens: 235000,
    lastHitRate: 0.99,
    budgetPercent: 61,
    pings: 2,
    state: 'WARM',
    windowEndsAt: new Date(NOW + 38 * 60000).toISOString(),
    nextPingAt: new Date(NOW + 2 * 60000).toISOString(),
    lastResponseAt: new Date(NOW - 60000).toISOString(),
    ttlMs: 300000,
    handoffAt: null,
    handoffFiles: 0,
    ...overrides,
  };
}

function stateWith(overrides = {}, extra = {}) {
  return { armed: true, viewCascadeId: 'cid-1', learners: {}, conversations: { 'cid-1': record(overrides) }, ...extra };
}

test('status: OFF beats everything, TRIPPED beats the record', () => {
  assert.equal(deriveStatus({ config: { enabled: false }, armed: true, record: { state: 'WARM' } }), UI_STATUS.OFF);
  assert.equal(deriveStatus({ config, armed: false, record: { state: 'WARM' } }), UI_STATUS.OFF);
  assert.equal(deriveStatus({ config, armed: true, record: null }), UI_STATUS.IDLE);
  assert.equal(deriveStatus({ config, armed: true, record: { state: 'TRIPPED' } }), UI_STATUS.TRIPPED);
});

test('formatting helpers stay compact and modelShortOf strips vendor prefixes', () => {
  assert.equal(formatCountdown(38 * 60000), '38:00');
  assert.equal(formatTokens(235000), '235K');
  assert.equal(formatPercent(0.99, { asFraction: true }), '99%');
  assert.equal(formatTtl(300000), '5.0m');
  assert.equal(modelTextOf({ label: 'Gemini 4 Neon (Low)' }), 'Gemini 4 Neon (Low)');
  assert.equal(modelTextOf({ model: 'MODEL_PLACEHOLDER_M534' }), '未知模型');
  assert.equal(modelShortOf('Gemini 4 Neon (High)'), 'Neon High');
  assert.equal(modelShortOf('Claude Opus 5.5 (Low)'), 'Opus 5.5 Low');
});

test('v5.0 buildUiState emits immutable timestamps (zero at / remainingMs) and compact pill mode (<1 KB)', () => {
  const full = buildUiState({ state: stateWith(), config, audit: [] });
  assert.equal(full.version, 5);
  assert.equal('at' in full, false);
  assert.equal('remainingMs' in full.view, false);
  assert.equal(full.view.windowEndsAtMs, NOW + 38 * 60000);
  assert.equal(full.view.nextPingAtMs, NOW + 2 * 60000);
  assert.equal(full.view.cacheExpiresAtMs, NOW - 60000 + 300000);
  assert.equal(full.capsule.kind, 'warm');
  assert.equal(full.capsule.windowEndsAtMs, NOW + 38 * 60000);
  assert.equal(full.view.contextLabel, '已达标 · 保活中');
  assert.equal(full.view.hitText, '99%');
  assert.equal(full.config.enabled, true);

  const pill = buildUiState({ state: stateWith(), config, audit: [], mode: 'pill' });
  assert.equal(pill.mode, 'pill');
  assert.equal('pool' in pill, false);
  assert.equal('audit' in pill, false);
  assert.ok(Buffer.byteLength(JSON.stringify(pill), 'utf8') < 1200);
});

test('cache hit source prefers fresh ping over turn hit, and ignores stale older pings', () => {
  const stale = buildUiState({
    state: stateWith({ lastHitRate: 0, lastPingAt: new Date(NOW - 13 * 3600000).toISOString(), settledAt: new Date(NOW - 60000).toISOString(), turnHitRate: 0.99 }),
    config,
  });
  assert.equal(stale.view.hitSource, 'turn');
  assert.equal(stale.view.hitText, '99%');

  const fresh = buildUiState({
    state: stateWith({ lastHitRate: 0.98, lastPingAt: new Date(NOW - 30000).toISOString(), settledAt: new Date(NOW - 600000).toISOString(), turnHitRate: 0.9 }),
    config,
  });
  assert.equal(fresh.view.hitSource, 'ping');
  assert.equal(fresh.view.hitText, '98%');
});

test('small, hibernating, compacted, tripped, disabled, and Mode B relay states render cleanly', () => {
  const smallHot = buildUiState({ state: stateWith({ contextTokens: 27000, state: 'ACTIVE', lastResponseAt: new Date(NOW - 20000).toISOString() }), config });
  assert.equal(smallHot.view.warming, false);
  assert.equal(smallHot.view.contextLabel, '免保活');
  assert.equal(smallHot.capsule.kind, 'hot');
  assert.equal(smallHot.capsule.tone, 'hot');

  const compacted = buildUiState({ state: stateWith({ contextTokens: 23490, compactedRecently: true, state: 'WARM' }), config });
  assert.equal(compacted.view.contextLabel, '已压缩 · 免保活');
  assert.equal(compacted.view.warming, false);

  const tripped = buildUiState({ state: stateWith({ state: 'TRIPPED', tripReason: 'budget_floor' }), config });
  assert.equal(tripped.capsule.text, '已暂停 · 额度 61%');
  assert.equal(tripped.capsule.tone, 'tripped');

  const off = buildUiState({ state: stateWith(), config: normalizeConfig({ enabled: false }) });
  assert.equal(off.capsule.text, '保活已关');
  assert.equal(off.capsule.tone, 'off');
  assert.equal(off.config.enabled, false);
  const disarmed = buildUiState({ state: stateWith({}, { armed: false }), config });
  assert.equal(disarmed.config.enabled, false);

  const relay = buildUiState({ state: stateWith({ relayStatus: 'compacting', autoResumeCount: 1 }), config });
  assert.equal(relay.capsule.kind, 'relay');
  assert.equal(relay.capsule.text, '接力热压中…');
  assert.equal(relay.view.autoResumeCount, 1);
});

test('pool excludes subagents, paused, tripped, below-gate, and hibernated sessions, keeping view first', () => {
  const state = {
    armed: true,
    viewCascadeId: 'cid-2',
    learners: {},
    conversations: {
      'cid-1': record({ cascadeId: 'cid-1', title: 'A', contextTokens: 250000, windowEndsAt: new Date(NOW + 10 * 60000).toISOString() }),
      'cid-2': record({ cascadeId: 'cid-2', title: 'B', contextTokens: 250000, windowEndsAt: new Date(NOW + 40 * 60000).toISOString() }),
      'cid-3': record({ cascadeId: 'cid-3', title: 'C', contextTokens: 250000, state: 'HIBERNATING' }),
      'cid-4': record({ cascadeId: 'cid-4', title: 'paused', contextTokens: 250000, paused: true }),
      'cid-5': record({ cascadeId: 'cid-5', title: 'tripped', contextTokens: 250000, state: 'TRIPPED', tripReason: 'budget_floor' }),
      'cid-6': record({ cascadeId: 'cid-6', title: 'tiny', contextTokens: 17000 }),
      'cid-sub': record({ cascadeId: 'cid-sub', title: 'Subagent', scope: 'subagent', contextTokens: 250000 }),
    },
  };
  const ui = buildUiState({ state, config });
  assert.deepEqual(ui.pool.map((r) => r.cascadeId), ['cid-2', 'cid-1']);
  assert.equal(ui.pool[0].isView, true);
  assert.equal(ui.poolLimit, 0);
});

test('panes map into split bar with 左窗/右窗 and 主窗/支线 labels, and per-target viewPanes override works', () => {
  const state = {
    armed: true,
    viewCascadeId: 'cid-btw',
    learners: {},
    conversations: {
      'cid-main': record({ cascadeId: 'cid-main', title: '主课题讨论', contextTokens: 84000 }),
      'cid-btw': record({ cascadeId: 'cid-btw', title: '', scope: 'side_question', isSideQuestion: true, contextTokens: 124320 }),
    },
  };
  const ui = buildUiState({
    state, config, viewCascadeId: 'cid-btw',
    viewPanes: [
      { cascadeId: 'cid-main', kind: 'tiling', title: '主课题讨论', focused: false },
      { cascadeId: 'cid-btw', kind: 'side_question', title: '支线 · 单窗口推理', focused: true },
    ],
  });
  assert.equal(ui.panes.length, 2);
  assert.equal(ui.panes[0].side, '主窗');
  assert.equal(ui.panes[1].side, '支线');
  assert.equal(ui.panes[1].focused, true);
  assert.equal(ui.view.isSideQuestion, true);
  assert.equal(sideOf(0, 2), '左窗');
  assert.equal(sideOf(1, 3), '中窗');
});

test('Team mixed pools, waitingOnBackground guard, audit filtering, and active mutations all render cleanly', () => {
  const mixedQuota = {
    quotaMode: 'buckets', isTeamTier: true,
    models: [
      { model: 'MODEL_PLACEHOLDER_M532', label: 'Gemini Neon (High)', remainingFraction: 0.54, fiveHourFraction: 0.54, sevenDayFraction: 0.88, adminManaged: false },
      { model: 'MODEL_PLACEHOLDER_M427', label: 'Claude Sonnet 4.5', remainingFraction: null, adminManaged: true },
    ],
  };
  const gUi = buildUiState({ state: stateWith({ model: 'MODEL_PLACEHOLDER_M532', modelLabel: 'Gemini Neon (High)' }), config, quota: mixedQuota });
  assert.equal(gUi.view.modelText, 'Gemini Neon High · 额度 54% (5h 54% · 7天 88%)');
  const cUi = buildUiState({ state: stateWith({ model: 'MODEL_PLACEHOLDER_M427', modelLabel: 'Claude Sonnet 4.5' }), config, quota: mixedQuota });
  assert.equal(cUi.view.modelText, 'Sonnet 4.5 · Team 托管配额');
  assert.equal(cUi.view.canHotCompact, true);

  const bgUi = buildUiState({ state: stateWith({ waitingOnBackground: true, backgroundTaskCount: 1, contextTokens: 250000 }), config });
  assert.equal(bgUi.view.canHotCompact, false);
  assert.equal(bgUi.view.notice?.kind, 'background');

  const kept = pickAudit([
    { type: 'settle', at: new Date(NOW).toISOString() },
    { type: 'ping', at: new Date(NOW).toISOString(), hitRate: 0.99, usage: { inputTokens: '3724', cacheReadTokens: '237753' } },
    { type: 'relay_resume', at: new Date(NOW).toISOString(), autoResumeCount: 2 },
    { type: 'trip', at: new Date(NOW).toISOString(), reason: 'budget_floor', quotaPercent: 11 },
  ]);
  assert.deepEqual(kept.map((e) => e.type), ['ping', 'relay_resume', 'trip']);
  assert.equal(kept[1].label, '自动续跑');
  assert.equal(summarizeAudit({ type: 'settle' }), '');

  const mutUi = buildUiState({
    state: stateWith({ mutationInFlightUntil: new Date(NOW + 45000).toISOString() }),
    config,
  });
  assert.deepEqual(mutUi.mutations, [{ cascadeId: 'cid-1', kind: 'ping', untilMs: NOW + 45000 }]);
  assert.equal(capsuleOf({ status: 'WARM', armed: true, enabled: true, view: mutUi.view, poolCount: 2, viewInPool: true }).badge, '+1');
});
