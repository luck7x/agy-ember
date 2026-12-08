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
  assert.equal(ui.conversation.modelText, 'Gemini 4 Neon (Low) (MODEL_PLACEHOLDER_M534)');
  assert.equal(ui.conversation.contextText, '234K');
  assert.equal(ui.conversation.hitText, '98%');
  assert.equal(ui.conversation.budgetText, '36%');
  assert.equal(ui.conversation.remainingText, '42:00');
  assert.equal(ui.conversation.nextPingText, '03:00');
  assert.equal(ui.conversation.ttlText, '6.0m');
  assert.equal(ui.config.targetWarmMinutes, 45);
  assert.equal(ui.config.showCapsule, true);
  assert.equal(ui.handoff.files, 6);
});

test('an empty state still produces a renderable payload', () => {
  const ui = buildUiState({ state: {}, config, audit: [], now: NOW });
  assert.equal(ui.status, 'OFF');
  assert.equal(ui.conversation, null);
  assert.equal(ui.headline, 'no conversation tracked');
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
  assert.equal(ui.learners[0].ttlText, '6.0m');
});

test('audit lines are summarized for humans', () => {
  assert.match(summarizeAudit({ type: 'ping', hitRate: 0.98, usage: { inputTokens: '3724', cacheReadTokens: '237753' } }), /hit 98%/);
  assert.match(summarizeAudit({ type: 'trip', reason: 'cache_miss', quotaPercent: 36.2 }), /cache_miss/);
  assert.match(summarizeAudit({ type: 'settle', model: 'MODEL_PLACEHOLDER_M534', contextTokens: 234283 }), /234K/);
  assert.equal(summarizeAudit({ type: 'weird', a: 1, b: 2 }), 'a=1 b=2');
  assert.equal(summarizeAudit(null), '');
});

test('the UI payload keeps at most five audit rows', () => {
  const audit = Array.from({ length: 9 }, (_, index) => ({ at: new Date(NOW + index).toISOString(), type: 'ping' }));
  const ui = buildUiState({ state: stateWith(), config, audit, now: NOW });
  assert.equal(ui.audit.length, 5);
  assert.equal(ui.audit.at(-1).type, 'ping');
});
