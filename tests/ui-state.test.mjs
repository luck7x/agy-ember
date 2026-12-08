import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeConfig } from '../src/config.mjs';
import {
  UI_STATUS, buildUiState, deriveStatus, formatCountdown, formatPercent, formatTokens, formatTtl,
  summarizeAudit, windowProgress,
} from '../src/ui-state.mjs';

const NOW = Date.UTC(2026, 11, 8, 10, 0, 0);
const config = normalizeConfig({});

function stateWith(record = {}, extra = {}) {
  return {
    armed: true,
    activeCascadeId: 'cid-1',
    learners: {},
    conversations: {
      'cid-1': {
        cascadeId: 'cid-1',
        title: 'AIRS Skill Folder Restructuring And Indexing',
        model: 'MODEL_PLACEHOLDER_M534',
        modelLabel: 'Gemini 4 Neon (Low)',
        contextTokens: 234283,
        lastHitRate: 0.98,
        budgetPercent: 36.205313,
        pings: 2,
        state: 'WARM',
        windowEndsAt: new Date(NOW + 42 * 60000).toISOString(),
        nextPingAt: new Date(NOW + 3 * 60000).toISOString(),
        ttlMs: 360000,
        handoffAt: '2026-12-08T09:00:00.000Z',
        handoffFiles: 6,
        ...record,
      },
    },
    ...extra,
  };
}

test('deriveStatus: OFF beats everything, TRIPPED beats the record', () => {
  assert.equal(deriveStatus({ config: { enabled: false }, armed: true, record: { state: 'WARM' } }), UI_STATUS.OFF);
  assert.equal(deriveStatus({ config, armed: false, record: { state: 'WARM' } }), UI_STATUS.OFF);
  assert.equal(deriveStatus({ config, armed: true, record: null }), UI_STATUS.IDLE);
  assert.equal(deriveStatus({ config, armed: true, record: { state: 'TRIPPED' } }), UI_STATUS.TRIPPED);
  assert.equal(deriveStatus({ config, armed: true, record: { state: 'PREHEAT_COMPACT' } }), UI_STATUS.PREHEAT_COMPACT);
  assert.equal(deriveStatus({ config, armed: true, record: { state: 'weird' } }), UI_STATUS.IDLE);
});

test('countdowns are mm:ss and grow to h:mm:ss', () => {
  assert.equal(formatCountdown(0), '00:00');
  assert.equal(formatCountdown(61000), '01:01');
  assert.equal(formatCountdown(42 * 60000 + 13000), '42:13');
  assert.equal(formatCountdown(3600000 + 61000), '1:01:01');
  assert.equal(formatCountdown(null), '--:--');
  assert.equal(formatCountdown(-5000), '00:00');
});

test('token, percent and ttl formatting stay one short token', () => {
  assert.equal(formatTokens(234283), '234K');
  assert.equal(formatTokens(1234567), '1.2M');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(null), '—');
  assert.equal(formatPercent(0.98, { asFraction: true }), '98%');
  assert.equal(formatPercent(36.2), '36%');
  assert.equal(formatTtl(360000), '6.0m');
  assert.equal(formatTtl(204000), '3.4m');
  assert.equal(formatTtl(3600000), '1.0h');
  assert.equal(formatTtl(null), '—');
});

test('windowProgress is clamped to 0..1', () => {
  const record = { windowEndsAt: new Date(NOW + 22.5 * 60000).toISOString() };
  assert.ok(Math.abs(windowProgress({ record, config: { targetWarmMinutes: 45 }, now: NOW }) - 0.5) < 0.02);
  assert.equal(windowProgress({ record: { windowEndsAt: 'nope' }, config, now: NOW }), 0);
  assert.equal(windowProgress({ record: { windowEndsAt: new Date(NOW + 60 * 60000).toISOString() }, config, now: NOW }), 0, 'never negative');
});

test('buildUiState serializes everything the two surfaces render', () => {
  const ui = buildUiState({ state: stateWith(), config, audit: [], now: NOW });
  assert.equal(ui.armed, true);
  assert.equal(ui.status, 'WARM');
  assert.equal(ui.statusText, '保温中');
  assert.equal(ui.conversation.modelText, 'Gemini 4 Neon (Low) · 周期 6.0分');
  assert.equal(ui.conversation.modelLabel, 'Gemini 4 Neon (Low)');
  assert.equal(ui.conversation.contextText, '234K');
  assert.equal(ui.conversation.hitText, '98%');
  assert.equal(ui.conversation.budgetText, '36%');
  assert.equal(ui.conversation.remainingText, '42:00');
  assert.equal(ui.conversation.nextPingText, '03:00');
  assert.equal(ui.conversation.ttlText, '6.0分');
  assert.equal(ui.conversation.gate.open, true);
  assert.equal(ui.config.targetWarmMinutes, 45);
  assert.equal(ui.config.showCapsule, true);
  assert.equal(ui.handoff.files, 6);
  assert.match(ui.handoff.text, /^已存断点：6 个文件锚点/);
  assert.equal(JSON.stringify(ui).includes('MODEL_PLACEHOLDER_'), false, 'no internal enum anywhere');
});

test('the model line never appends the enum, and a bare enum becomes 未知模型', () => {
  const withLabel = buildUiState({ state: stateWith(), config, audit: [], now: NOW });
  assert.equal(withLabel.conversation.modelText.includes('MODEL_PLACEHOLDER_'), false);
  assert.equal(withLabel.conversation.modelText, 'Gemini 4 Neon (Low) · 周期 6.0分');

  const noLabel = buildUiState({
    state: stateWith({ modelLabel: null }),
    config,
    audit: [],
    now: NOW,
  });
  assert.equal(noLabel.conversation.modelLabel, '未知模型');
  assert.equal(noLabel.conversation.modelText.includes('MODEL_PLACEHOLDER_'), false);
  assert.equal(noLabel.conversation.modelText.includes('M534'), false);
});

test('a small conversation gets a friendly gate hint instead of silence', () => {
  const ui = buildUiState({ state: stateWith({ contextTokens: 45000 }), config, audit: [], now: NOW });
  assert.equal(ui.conversation.gate.open, false);
  assert.equal(ui.conversation.gate.hint, '当前 45K，满 120K 自动启动保温');
  assert.equal(ui.conversation.notice, null);
});

test('the notice explains an account switch or a context above the cache limit', () => {
  const switching = buildUiState({ state: stateWith({ awaitingAccountWarm: true }), config, audit: [], now: NOW });
  assert.equal(switching.conversation.notice.kind, 'account');
  assert.match(switching.conversation.notice.text, /已切换账号 · 待发言预热缓存/);

  const tooBig = buildUiState({ state: stateWith({ contextOverCacheLimit: true }), config, audit: [], now: NOW });
  assert.equal(tooBig.conversation.notice.kind, 'context');
  assert.match(tooBig.conversation.notice.text, /建议 \/compact/);
});

test('an empty state still produces a renderable payload', () => {
  const ui = buildUiState({ state: {}, config, audit: [], now: NOW });
  assert.equal(ui.status, 'OFF');
  assert.equal(ui.statusText, '已关闭');
  assert.equal(ui.conversation, null);
  assert.equal(ui.headline, '暂无守护会话');
  assert.equal(ui.handoff.text, '暂无冬眠断点');
  assert.deepEqual(ui.audit, []);
});

test('learners are labelled and their TTL is the estimate, not the raw gap', () => {
  const state = stateWith({}, {
    learners: { MODEL_PLACEHOLDER_M534: { warmGapMs: 338000, coldGapMs: null, samples: 2, label: 'Gemini 4 Neon (Low)' } },
  });
  const ui = buildUiState({ state, config, audit: [], now: NOW });
  assert.equal(ui.learners.length, 1);
  assert.equal(ui.learners[0].label, 'Gemini 4 Neon (Low)');
  assert.equal(ui.learners[0].ttlMs, 360000);
  assert.equal(ui.learners[0].ttlText, '6.0分');
});

test('audit lines are translated and carry a Chinese label', () => {
  assert.match(summarizeAudit({ type: 'ping', hitRate: 0.98, usage: { inputTokens: '3724', cacheReadTokens: '237753' } }), /^命中 98% · 缓存 238K \/ 新增 4K$/);
  assert.match(summarizeAudit({ type: 'trip', reason: 'cache_miss', quotaPercent: 36.2 }), /剩余额度 36\.2% 低于保护线/);
  assert.match(summarizeAudit({ type: 'settle', model: 'MODEL_PLACEHOLDER_M534', contextTokens: 234283 }), /^上下文 234K$/);
  assert.match(summarizeAudit({ type: 'user_return', stepCount: 146 }), /恢复对话 · 第 146 步/);
  assert.match(summarizeAudit({ type: 'hibernate', handoffFiles: 6 }), /已存断点 6 个文件锚点/);
  assert.equal(summarizeAudit({ type: 'weird', a: 1 }), '');
  assert.equal(summarizeAudit(null), '');
  assert.equal(summarizeAudit({ type: 'settle', contextTokens: 1 }).includes('MODEL'), false);
});

test('the UI payload keeps at most five audit rows', () => {
  const audit = Array.from({ length: 9 }, (_, index) => ({ at: new Date(NOW + index).toISOString(), type: 'ping' }));
  const ui = buildUiState({ state: stateWith(), config, audit, now: NOW });
  assert.equal(ui.audit.length, 5);
  assert.equal(ui.audit.at(-1).type, 'ping');
});
