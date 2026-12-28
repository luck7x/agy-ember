import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import {
  UI_STATUS, buildUiState, capsuleOf, deriveStatus, formatCountdown, formatPercent, formatTokens,
  formatTtl, modelShortOf, modelTextOf, panesOf, pickAudit, sideOf, summarizeAudit, warmthOf, windowProgress,
} from '../src/ui-state.mjs';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const config = normalizeConfig({});

function record(overrides = {}) {
  return {
    cascadeId: 'cid-1',
    title: 'Anti Gravity Cache Expiration Research',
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
  return {
    armed: true,
    viewCascadeId: 'cid-1',
    learners: {},
    conversations: { 'cid-1': record(overrides) },
    ...extra,
  };
}

test('status: OFF beats everything, TRIPPED beats the record', () => {
  assert.equal(deriveStatus({ config: { enabled: false }, armed: true, record: { state: 'WARM' } }), UI_STATUS.OFF);
  assert.equal(deriveStatus({ config, armed: false, record: { state: 'WARM' } }), UI_STATUS.OFF);
  assert.equal(deriveStatus({ config, armed: true, record: null }), UI_STATUS.IDLE);
  assert.equal(deriveStatus({ config, armed: true, record: { state: 'TRIPPED' } }), UI_STATUS.TRIPPED);
});

test('formatting stays short and Chinese where it matters', () => {
  assert.equal(formatCountdown(38 * 60000), '38:00');
  assert.equal(formatTokens(235000), '235K');
  assert.equal(formatPercent(0.99, { asFraction: true }), '99%');
  assert.equal(formatTtl(300000), '5.0m');
  assert.equal(modelTextOf({ label: 'Gemini 4 Neon (Low)' }), 'Gemini 4 Neon (Low)');
  assert.equal(modelTextOf({ model: 'MODEL_PLACEHOLDER_M534' }), '未知模型');
});

test('modelShortOf turns a label into a compact name', () => {
  assert.equal(modelShortOf('Gemini 4 Neon (High)'), 'Neon High');
  assert.equal(modelShortOf('Gemini 4 Carbon (High)'), 'Carbon High');
  assert.equal(modelShortOf('Claude Opus 5.5 (Low)'), 'Opus 5.5 Low');
  assert.equal(modelShortOf(''), '未知模型');
});

test('warmthOf counts down from the last response plus the model TTL', () => {
  const record = { model: 'MODEL_PLACEHOLDER_M427', modelLabel: 'Gemini 4 Carbon (High)', lastResponseAt: new Date(NOW - 60000).toISOString() };
  const warmth = warmthOf({ record, state: { learners: {} }, config, now: NOW });
  assert.equal(warmth.ms, 50000, 'Carbon default is 110 s → 50 s left');
  assert.equal(warmth.warm, true);
  assert.equal(warmth.text, '00:50');

  const cold = warmthOf({ record: { ...record, lastResponseAt: new Date(NOW - 600000).toISOString() }, state: { learners: {} }, config, now: NOW });
  assert.equal(cold.warm, false);
  assert.equal(cold.ms, 0);
});

test('a warming conversation renders the full pill line', () => {
  const ui = buildUiState({ state: stateWith(), config, audit: [], now: NOW });
  assert.equal(ui.capsule.text, '保温 38分 · 235K · 99%');
  assert.equal(ui.capsule.tone, 'warm');
  assert.equal(ui.view.contextLabel, '已达标 · 保活中');
  assert.equal(ui.view.warmText, '38:00 / 45分');
  assert.equal(ui.view.cacheText, '99% 命中', 'the big number stays short');
  assert.equal(ui.view.cacheSub, '02:00 后续命', 'the countdown lives in the sub-line');
});

test('the cache card never shows a stale 0% from an older window', () => {
  // Yesterday's cold ping (0%) must not describe today's 99% conversation.
  const stale = buildUiState({
    state: stateWith({
      lastHitRate: 0,
      lastPingAt: new Date(NOW - 13 * 3600000).toISOString(),
      settledAt: new Date(NOW - 60000).toISOString(),
      turnHitRate: 0.99,
    }),
    config, audit: [], now: NOW,
  });
  assert.equal(stale.view.hitSource, 'turn');
  assert.equal(stale.view.cacheText, '99% 命中');
  assert.equal(stale.view.cacheSub, '02:00 后续命');

  // A ping inside the current window is the better number.
  const fresh = buildUiState({
    state: stateWith({
      lastHitRate: 0.98,
      lastPingAt: new Date(NOW - 30000).toISOString(),
      settledAt: new Date(NOW - 600000).toISOString(),
      turnHitRate: 0.9,
    }),
    config, audit: [], now: NOW,
  });
  assert.equal(fresh.view.hitSource, 'ping');
  assert.equal(fresh.view.cacheText, '98% 命中');
});

test('with no rate at all the card says something short and true', () => {
  const running = buildUiState({
    state: stateWith({ lastHitRate: null, turnHitRate: null, status: 'CASCADE_RUN_STATUS_RUNNING' }),
    config, audit: [], now: NOW,
  });
  assert.equal(running.view.cacheText, '实时刷热');
  assert.ok(running.view.cacheText.length <= 6);

  const cold = buildUiState({
    state: stateWith({
      lastHitRate: null,
      turnHitRate: null,
      status: 'CASCADE_RUN_STATUS_IDLE',
      state: 'HIBERNATING',
      windowEndsAt: new Date(NOW - 60000).toISOString(),
      lastResponseAt: new Date(NOW - 900000).toISOString(),
    }),
    config, audit: [], now: NOW,
  });
  assert.equal(cold.view.cacheText, '已冷却');
  assert.equal(cold.view.cacheSub, '');
});

test('a small conversation shows its natural cache warmth instead of a window', () => {
  const small = buildUiState({ state: stateWith({ contextTokens: 27000, state: 'ACTIVE', lastResponseAt: new Date(NOW - 20000).toISOString() }), config, audit: [], now: NOW });
  assert.equal(small.view.warming, false);
  assert.equal(small.view.contextLabel, '免保活');
  assert.match(small.capsule.text, /^27K · 余温 0\d:\d\d$/);
  assert.equal(small.capsule.tone, 'hot');
  assert.equal(small.view.remainingText, '无需保活');
});

test('a cold small conversation says 免保, or points at the background pool', () => {
  const cold = buildUiState({
    state: stateWith({ contextTokens: 27000, state: 'ACTIVE', lastResponseAt: new Date(NOW - 900000).toISOString() }),
    config, audit: [], now: NOW,
  });
  assert.equal(cold.capsule.text, '27K · 免保');
  assert.equal(cold.capsule.tone, 'cold');

  const withBackground = buildUiState({
    state: {
      armed: true,
      viewCascadeId: 'cid-1',
      learners: {},
      conversations: {
        'cid-1': record({ cascadeId: 'cid-1', contextTokens: 27000, state: 'ACTIVE', lastResponseAt: new Date(NOW - 900000).toISOString() }),
        'cid-2': record({ cascadeId: 'cid-2', title: 'long one', contextTokens: 400000 }),
      },
    },
    config, audit: [], now: NOW,
  });
  assert.equal(withBackground.capsule.text, '27K · 🔥后台1');
  assert.equal(withBackground.pool.length, 1, 'only the above-gate conversation is listed');
});

test('a tripped or disabled plugin says so in one glance', () => {
  const tripped = buildUiState({ state: stateWith({ state: 'TRIPPED', tripReason: 'budget_floor' }), config, audit: [], now: NOW });
  assert.equal(tripped.capsule.text, '已暂停 · 额度 61%');
  assert.equal(tripped.capsule.tone, 'tripped');

  const off = buildUiState({ state: stateWith(), config: normalizeConfig({ enabled: false }), audit: [], now: NOW });
  assert.equal(off.capsule.text, '保活已关');
  assert.equal(off.capsule.tone, 'off');
});

test('a just-compacted conversation is labelled and no longer warmed', () => {
  const ui = buildUiState({
    state: stateWith({ contextTokens: 23490, compactedRecently: true, contextSource: 'checkpoint', state: 'WARM' }),
    config, audit: [], now: NOW,
  });
  assert.equal(ui.view.contextText, '23K');
  assert.equal(ui.view.contextLabel, '已压缩 · 免保活');
  assert.equal(ui.view.warming, false);
});

test('the pool lists only conversations that are actually warm, view first', () => {
  const state = {
    armed: true,
    viewCascadeId: 'cid-2',
    learners: {},
    conversations: {
      'cid-1': record({ cascadeId: 'cid-1', title: 'A', contextTokens: 250000, windowEndsAt: new Date(NOW + 10 * 60000).toISOString() }),
      'cid-2': record({ cascadeId: 'cid-2', title: 'B', contextTokens: 250000, windowEndsAt: new Date(NOW + 40 * 60000).toISOString() }),
      'cid-3': record({ cascadeId: 'cid-3', title: 'C', contextTokens: 250000, state: 'HIBERNATING', handoffAt: new Date(NOW - 3600000).toISOString(), handoffFiles: 6 }),
      'cid-4': record({ cascadeId: 'cid-4', title: 'paused', contextTokens: 250000, paused: true }),
      'cid-5': record({ cascadeId: 'cid-5', title: 'tripped', contextTokens: 250000, state: 'TRIPPED', tripReason: 'budget_floor' }),
      'cid-6': record({ cascadeId: 'cid-6', title: 'tiny', contextTokens: 17000, windowEndsAt: new Date(NOW + 10 * 60000).toISOString() }),
      'cid-7': record({ cascadeId: 'cid-7', title: 'expired', contextTokens: 250000, windowEndsAt: new Date(NOW - 60000).toISOString() }),
    },
  };
  const ui = buildUiState({ state, config, audit: [], now: NOW });
  assert.deepEqual(ui.pool.map((row) => row.cascadeId), ['cid-2', 'cid-1'], '00:00, below-gate, paused, tripped and hibernated are all out');
  assert.equal(ui.pool[0].isView, true);
  assert.equal(ui.poolLimit, 0, '0 means no limit');
});

test('a running conversation above the gate is in the pool with a live label', () => {
  const state = {
    armed: true,
    viewCascadeId: 'cid-run',
    learners: {},
    conversations: {
      'cid-run': record({ cascadeId: 'cid-run', contextTokens: 210000, state: 'ACTIVE', status: 'CASCADE_RUN_STATUS_RUNNING', windowEndsAt: new Date(NOW - 60000).toISOString() }),
    },
  };
  const ui = buildUiState({ state, config, audit: [], now: NOW });
  assert.equal(ui.pool.length, 1, 'running above the gate is listed even with an old window');
  assert.equal(ui.pool[0].running, true);
  assert.equal(ui.view.contextLabel, '对话运行中（缓存实时热）');
});

test('panes map into the split bar with sides and a focused marker', () => {
  const state = {
    armed: true,
    viewCascadeId: 'cid-right',
    learners: {},
    viewPanes: [
      { cascadeId: 'cid-left', title: 'Master Thesis', focused: false },
      { cascadeId: 'cid-right', title: '论文润色', focused: true },
    ],
    conversations: {
      'cid-left': record({ cascadeId: 'cid-left', title: 'Master Thesis', contextTokens: 210000 }),
      'cid-right': record({ cascadeId: 'cid-right', title: '论文润色', contextTokens: 93000, status: 'CASCADE_RUN_STATUS_RUNNING' }),
    },
  };
  const ui = buildUiState({ state, config, audit: [], now: NOW });
  assert.equal(ui.panes.length, 2);
  assert.equal(ui.panes[0].side, '左窗');
  assert.equal(ui.panes[1].side, '右窗');
  assert.equal(ui.panes[0].focused, false);
  assert.equal(ui.panes[1].focused, true, 'the focused pane is the view');
  assert.equal(ui.panes[1].contextText, '93K');
  assert.equal(ui.panes[1].running, true);
  assert.equal(sideOf(0, 2), '左窗');
  assert.equal(sideOf(1, 2), '右窗');
  assert.equal(sideOf(1, 3), '中窗');
  assert.equal(sideOf(2, 4), '第 3 窗');
});
test('poolLimit reflects an explicit cap', () => {
  const ui = buildUiState({ state: stateWith(), config: normalizeConfig({ maxConcurrentSessions: 2 }), audit: [], now: NOW });
  assert.equal(ui.poolLimit, 2);
});

test('the audit keeps only spending and protection lines', () => {
  const events = [
    { type: 'settle', at: new Date(NOW).toISOString(), contextTokens: 235000 },
    { type: 'user_return', at: new Date(NOW).toISOString(), stepCount: 12 },
    { type: 'attach', at: new Date(NOW).toISOString() },
    { type: 'ping', at: new Date(NOW).toISOString(), hitRate: 0.99, usage: { inputTokens: '3724', cacheReadTokens: '237753' } },
    { type: 'compact', at: new Date(NOW).toISOString(), ok: true, handoffFiles: 6 },
    { type: 'trip', at: new Date(NOW).toISOString(), reason: 'budget_floor', quotaPercent: 11 },
  ];
  const kept = pickAudit(events);
  assert.deepEqual(kept.map((row) => row.type), ['ping', 'compact', 'trip']);
  assert.equal(kept[0].label, '续命');
  assert.match(kept[0].summary, /^命中 99% · 缓存 238K \/ 新增 4K$/);
  assert.match(kept[2].summary, /剩余额度 11\.0% 低于保护线/);
});

test('summarizeAudit only speaks for the visible types', () => {
  assert.equal(summarizeAudit({ type: 'settle' }), '');
  assert.equal(summarizeAudit(null), '');
  assert.match(summarizeAudit({ type: 'hibernate', handoffFiles: 3 }), /已存断点 3 个文件锚点/);
});

test('capsuleOf is a pure function of the view', () => {
  const view = { warming: true, remainingMs: 2280000, contextText: '235K', hitText: '99%', warmthWarm: true, warmthText: '02:00', budgetText: '61%' };
  const pool = [{ cascadeId: 'cid-1', isView: true }, { cascadeId: 'cid-2', isView: false }];
  assert.equal(capsuleOf({ status: 'WARM', armed: true, enabled: true, view, pool, config }).badge, '+1');
  assert.equal(capsuleOf({ status: 'OFF', armed: false, enabled: true, view, pool: [], config }).text, '保活已关');
});

test('windowProgress is clamped to 0..1', () => {
  const rec = { windowEndsAt: new Date(NOW + 22.5 * 60000).toISOString() };
  assert.ok(Math.abs(windowProgress({ record: rec, config: { targetWarmMinutes: 45 }, now: NOW }) - 0.5) < 0.02);
  assert.equal(windowProgress({ record: { windowEndsAt: 'nope' }, config, now: NOW }), 0);
});

test('Team admin-managed quota clears stale 1% UI values and labels quota cleanly', () => {
  const ui = buildUiState({
    state: stateWith({
      model: 'MODEL_PLACEHOLDER_M559',
      modelLabel: 'Gemini Helium (XHigh)',
      budgetPercent: 1,
      state: 'WARM',
    }),
    config,
    quota: {
      quotaMode: 'admin_managed',
      models: [{ model: 'MODEL_PLACEHOLDER_M559', label: 'Gemini Helium (XHigh)', remainingFraction: null }],
    },
    audit: [],
    now: NOW,
  });
  assert.equal(ui.view.modelText, 'Gemini Helium XHigh · Team 托管配额');
  assert.equal(ui.view.budgetText, 'Team 托管');
  assert.equal(ui.view.canHotCompact, true);

  const tripped429 = buildUiState({
    state: stateWith({
      model: 'MODEL_PLACEHOLDER_M559',
      modelLabel: 'Gemini Helium (XHigh)',
      budgetPercent: 1,
      state: 'TRIPPED',
      tripReason: 'budget_floor',
    }),
    config,
    quota: {
      quotaMode: 'admin_managed',
      models: [{ model: 'MODEL_PLACEHOLDER_M559', label: 'Gemini Helium (XHigh)', remainingFraction: null }],
    },
    audit: [{ type: 'trip', at: new Date(NOW).toISOString(), reason: 'budget_floor', quotaPercent: null }],
    now: NOW,
  });
  assert.equal(tripped429.capsule.text, '已暂停 · 触发限流');
  assert.equal(tripped429.view.tripText, '上游限流保护 (429)');
  assert.equal(tripped429.audit[0].summary, '上游限流/额度已达上限');
});

test('capsuleOf and buildUiState surface available updates cleanly until dismissed', () => {
  const ui = buildUiState({
    state: stateWith({}, {
      update: {
        currentVersion: '3.5.3',
        latestVersion: '3.6.0',
        hasUpdate: true,
        notes: 'Add auto-update check',
      },
    }),
    config,
    audit: [],
    now: NOW,
  });
  assert.equal(ui.update.hasUpdate, true);
  assert.equal(ui.update.latestVersion, '3.6.0');
  assert.equal(ui.capsule.badge, '可更新');

  const dismissed = buildUiState({
    state: stateWith({}, {
      update: {
        currentVersion: '3.5.3',
        latestVersion: '3.6.0',
        hasUpdate: true,
        dismissedVersion: '3.6.0',
      },
    }),
    config,
    audit: [],
    now: NOW,
  });
  assert.equal(dismissed.update.hasUpdate, false);
  assert.equal(dismissed.update.dismissed, true);
  assert.equal(dismissed.capsule.badge, null);
});

test('Team mixed pools render 5h + weekly windows for Gemini and Team托管 for PAYG 3P models', () => {
  const mixedQuota = {
    quotaMode: 'buckets',
    isTeamTier: true,
    models: [
      {
        model: 'MODEL_PLACEHOLDER_M532',
        label: 'Gemini Neon (High)',
        remainingFraction: 0.5438891,
        fiveHourFraction: 0.5438891,
        sevenDayFraction: 0.8841107,
        adminManaged: false,
      },
      {
        model: 'MODEL_PLACEHOLDER_M427',
        label: 'Claude Sonnet 4.5',
        remainingFraction: null,
        fiveHourFraction: null,
        sevenDayFraction: null,
        adminManaged: true,
      },
    ],
  };

  const geminiUi = buildUiState({
    state: stateWith({ model: 'MODEL_PLACEHOLDER_M532', modelLabel: 'Gemini Neon (High)', state: 'WARM' }),
    config,
    quota: mixedQuota,
    audit: [],
    now: NOW,
  });
  assert.equal(geminiUi.view.modelText, 'Gemini Neon High · 额度 54% (5h 54% · 7天 88%)');
  assert.equal(geminiUi.view.budgetText, '54%');

  const claudeUi = buildUiState({
    state: stateWith({ model: 'MODEL_PLACEHOLDER_M427', modelLabel: 'Claude Sonnet 4.5', state: 'WARM' }),
    config,
    quota: mixedQuota,
    audit: [],
    now: NOW,
  });
  assert.equal(claudeUi.view.modelText, 'Sonnet 4.5 · Team 托管配额');
  assert.equal(claudeUi.view.budgetText, 'Team 托管');

  const singleWindowUi = buildUiState({
    state: stateWith({ model: 'MODEL_PLACEHOLDER_M532', modelLabel: 'Gemini Neon (High)', state: 'WARM' }),
    config,
    quota: {
      quotaMode: 'buckets',
      models: [{ model: 'MODEL_PLACEHOLDER_M532', label: 'Gemini Neon (High)', remainingFraction: 0.54, fiveHourFraction: 0.54, sevenDayFraction: null }],
    },
    audit: [],
    now: NOW,
  });
  assert.equal(singleWindowUi.view.modelText, 'Gemini Neon High · 额度 54% (5h 54%)');
});

test('running conversation renders 对话中 instead of 余温 00:00 even when prior warmth timer reached 0', () => {
  const ui = buildUiState({
    state: {
      armed: true,
      viewCascadeId: 'cid-run',
      learners: {},
      conversations: {
        'cid-run': record({
          cascadeId: 'cid-run',
          contextTokens: 333000,
          state: 'ACTIVE',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          turnHitRate: 0.99,
          lastHitRate: null,
          lastResponseAt: new Date(NOW - 5 * 60000).toISOString(),
          ttlMs: 165000,
        }),
        'cid-bg': record({
          cascadeId: 'cid-bg',
          contextTokens: 210000,
          state: 'WARM',
          windowEndsAt: new Date(NOW + 20 * 60000).toISOString(),
        }),
      },
    },
    config,
    audit: [],
    now: NOW,
  });
  assert.equal(ui.view.running, true);
  assert.equal(ui.view.warmthMs, 0);
  assert.equal(ui.view.warmthWarm, false);
  assert.equal(ui.capsule.text, '对话中 · 333K · 99%');
  assert.equal(ui.capsule.badge, '+1');
  assert.equal(ui.capsule.tone, 'warm');
});

test('conversation waiting on background task disables hot compact and explains keep-warm-only protection', () => {
  const ui = buildUiState({
    state: stateWith({
      contextTokens: 331000,
      state: 'WARM',
      status: 'CASCADE_RUN_STATUS_IDLE',
      waitingOnBackground: true,
      backgroundTaskCount: 1,
      lastResponseAt: new Date(NOW - 30000).toISOString(),
      windowEndsAt: new Date(NOW + 40 * 60000).toISOString(),
      ttlMs: 190000,
    }),
    config,
    audit: [],
    now: NOW,
  });

  assert.equal(ui.view.waitingOnBackground, true);
  assert.equal(ui.view.warming, true);
  assert.equal(ui.view.canHotCompact, false, 'manual/auto hot compact must be blocked while background task is active');
  assert.equal(ui.view.contextLabel, '后台等待中 · 仅保活');
  assert.equal(ui.view.notice?.kind, 'background');
  assert.match(ui.view.notice?.text ?? '', /仅续命保活/);
});

test('panesOf labels main + /btw side-question panes as 主窗 / 支线 and preserves normal 左窗 / 右窗 splits', () => {
  const uiWithBtw = buildUiState({
    state: {
      armed: true,
      viewCascadeId: 'cid-btw',
      viewPanes: [
        { cascadeId: 'cid-main', kind: 'tiling', title: '主课题讨论', focused: false },
        { cascadeId: 'cid-btw', kind: 'side_question', title: '支线 · 单窗口推理讲解策略', focused: true },
      ],
      learners: {},
      conversations: {
        'cid-main': record({
          cascadeId: 'cid-main',
          title: '主课题讨论',
          contextTokens: 84000,
          state: 'WARM',
        }),
        'cid-btw': record({
          cascadeId: 'cid-btw',
          title: '',
          isSideQuestion: true,
          contextTokens: 124320,
          state: 'WARM',
          windowEndsAt: new Date(NOW + 41 * 60000).toISOString(),
        }),
      },
    },
    config,
    audit: [],
    now: NOW,
  });

  assert.equal(uiWithBtw.panes.length, 2);
  assert.equal(uiWithBtw.panes[0].side, '主窗');
  assert.equal(uiWithBtw.panes[0].contextText, '84K');
  assert.equal(uiWithBtw.panes[1].side, '支线');
  assert.equal(uiWithBtw.panes[1].contextText, '124K');
  assert.equal(uiWithBtw.panes[1].focused, true);
  assert.equal(uiWithBtw.panes[1].title, '支线 · 单窗口推理讲解策略');
  assert.equal(uiWithBtw.view.title, '支线提问');
  assert.equal(uiWithBtw.pool[0].title, '支线提问');
});

test('buildUiState exposes active in-flight ping and compact mutations plus config.pingText for scroll protection', () => {
  const ui = buildUiState({
    state: {
      armed: true,
      viewCascadeId: 'cid-ping',
      learners: {},
      conversations: {
        'cid-ping': record({
          cascadeId: 'cid-ping',
          state: 'WARM',
          mutationInFlightUntil: new Date(NOW + 45000).toISOString(),
        }),
        'cid-compact': record({
          cascadeId: 'cid-compact',
          state: 'PREHEAT_COMPACT',
          mutationInFlightUntil: new Date(NOW + 90000).toISOString(),
        }),
        'cid-expired': record({
          cascadeId: 'cid-expired',
          state: 'WARM',
          mutationInFlightUntil: new Date(NOW - 1000).toISOString(),
        }),
      },
    },
    config,
    audit: [],
    now: NOW,
  });

  assert.equal(ui.config.pingText, config.pingText);
  assert.deepEqual(ui.mutations, [
    { cascadeId: 'cid-ping', kind: 'ping', untilMs: NOW + 45000 },
    { cascadeId: 'cid-compact', kind: 'compact', untilMs: NOW + 90000 },
  ]);
});
