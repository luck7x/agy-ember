/**
 * The one serialization both surfaces render: the Shadow-DOM capsule inside the chat page and
 * the native Aux Pane panel. Pure functions only — no clock, no I/O — so the whole view model is
 * unit-testable and the two surfaces can never disagree.
 *
 * Shape (consumed by assets/capsule.js and src/panel.mjs):
 *   { version, at, armed, enabled, status, statusLabel, headline,
 *     conversation: {...}, config: {...}, learners: [...], handoff: {...}, audit: [...] }
 */

import { budgetPercent, modelQuota } from './quota.mjs';
import { learnerTtlMs, defaultTtlForModel } from './ttl.mjs';

export const UI_STATUS = {
  OFF: 'OFF',
  IDLE: 'IDLE',
  ACTIVE: 'ACTIVE',
  WARM: 'WARM',
  PREHEAT_COMPACT: 'PREHEAT_COMPACT',
  HIBERNATING: 'HIBERNATING',
  TRIPPED: 'TRIPPED',
};

/** Status shown in the capsule dot. OFF beats everything; TRIPPED beats the record state. */
export function deriveStatus({ config = {}, armed = false, record = null } = {}) {
  if (config.enabled === false) return UI_STATUS.OFF;
  if (!armed) return UI_STATUS.OFF;
  if (!record) return UI_STATUS.IDLE;
  if (record.state === 'TRIPPED') return UI_STATUS.TRIPPED;
  if (record.state && UI_STATUS[record.state]) return record.state;
  return UI_STATUS.IDLE;
}

export function formatCountdown(ms) {
  if (!Number.isFinite(ms)) return '--:--';
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatTokens(tokens) {
  if (!Number.isFinite(tokens)) return '—';
  if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(Math.round(tokens));
}

export function formatPercent(fractionOrPercent, { asFraction = false } = {}) {
  if (!Number.isFinite(fractionOrPercent)) return '—';
  const percent = asFraction ? fractionOrPercent * 100 : fractionOrPercent;
  return `${Math.round(percent)}%`;
}

export function formatTtl(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(1)}h`;
  if (ms >= 60000) return `${(ms / 60000).toFixed(1)}m`;
  return `${Math.round(ms / 1000)}s`;
}

export function formatClock(iso) {
  const time = Date.parse(iso ?? '');
  if (!Number.isFinite(time)) return '—';
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** How far through the current window we are, 0..1. */
export function windowProgress({ record, config, now }) {
  const ends = Date.parse(record?.windowEndsAt ?? '');
  if (!Number.isFinite(ends)) return 0;
  const total = Math.max(1, (config?.targetWarmMinutes ?? 45) * 60000);
  const elapsed = total - (ends - now);
  return Math.min(1, Math.max(0, elapsed / total));
}

function pickConfig(config = {}) {
  return {
    targetWarmMinutes: config.targetWarmMinutes,
    warmMinTokens: config.warmMinTokens,
    hotCompactEnabled: config.hotCompactEnabled,
    hotCompactMinTokens: config.hotCompactMinTokens,
    minQuotaPercent: config.minQuotaPercent,
    costPerPingThreshold: config.costPerPingThreshold,
    hitRateThreshold: config.hitRateThreshold,
    showCapsule: config.showCapsule !== false,
  };
}

function pickLearners(state, config) {
  return Object.entries(state?.learners ?? {}).map(([model, learner]) => ({
    model,
    label: learner?.label ?? null,
    samples: learner?.samples ?? 0,
    ttlMs: learnerTtlMs(learner, defaultTtlForModel(model, config?.ttlFallbackMs ?? 300000, learner?.label ?? '')),
    ttlText: formatTtl(learnerTtlMs(learner, defaultTtlForModel(model, config?.ttlFallbackMs ?? 300000, learner?.label ?? ''))),
  }));
}

function pickAudit(events = []) {
  return events.slice(-5).map((event) => ({
    at: event?.at ?? null,
    clock: formatClock(event?.at),
    type: event?.type ?? 'unknown',
    summary: summarizeAudit(event),
  }));
}

export function summarizeAudit(event) {
  if (!event) return '';
  switch (event.type) {
    case 'ping':
      return `hit ${formatPercent(event.hitRate, { asFraction: true })} · in ${event.usage?.inputTokens ?? '?'} · cached ${event.usage?.cacheReadTokens ?? 0}`;
    case 'trip':
      return `${event.reason ?? 'trip'}${Number.isFinite(event.quotaPercent) ? ` · quota ${event.quotaPercent.toFixed(1)}%` : ''}`;
    case 'settle':
      return `${event.model ?? 'model'} · ${formatTokens(event.contextTokens)} ctx`;
    case 'user_return':
      return `step ${event.stepCount ?? '?'}`;
    case 'compact':
      return `${event.ok ? 'compacted' : `failed: ${event.reason ?? '?'}`} · ${event.handoffFiles ?? 0} anchors`;
    case 'hibernate':
      return `${event.reason ?? ''} · ${event.handoffFiles ?? 0} anchors`;
    case 'attach':
      return `${event.model ?? 'model'} · ${formatTokens(event.contextTokens)} ctx`;
    default:
      return Object.entries(event)
        .filter(([key]) => !['at', 'type'].includes(key))
        .slice(0, 3)
        .map(([key, value]) => `${key}=${typeof value === 'object' ? '…' : value}`)
        .join(' ');
  }
}

/**
 * @param {object} input
 * @param {object} input.state   the persisted state.json
 * @param {object} input.config  resolved config
 * @param {object|null} input.quota parsed GetUserStatus (optional, may be stale)
 * @param {Array} input.audit    recent audit events
 * @param {number} input.now
 */
export function buildUiState({ state = {}, config = {}, quota = null, audit = [], now = Date.now() } = {}) {
  const armed = state.armed === true;
  const activeId = state.activeCascadeId ?? null;
  const record = activeId ? state.conversations?.[activeId] ?? null : null;
  const status = deriveStatus({ config, armed, record });

  const windowEndsAt = Date.parse(record?.windowEndsAt ?? '');
  const nextPingAt = Date.parse(record?.nextPingAt ?? '');
  const remainingMs = Number.isFinite(windowEndsAt) ? Math.max(0, windowEndsAt - now) : null;
  const nextPingMs = Number.isFinite(nextPingAt) ? Math.max(0, nextPingAt - now) : null;

  const modelBudget = quota ? budgetPercent(quota, record?.model) : null;
  const budget = Number.isFinite(record?.budgetPercent) ? record.budgetPercent : modelBudget;
  const label = record?.modelLabel ?? (quota ? modelQuota(quota, record?.model)?.label ?? null : null);
  const hitRate = Number.isFinite(record?.lastHitRate) ? record.lastHitRate : null;

  return {
    version: 1,
    at: now,
    armed,
    enabled: config.enabled !== false,
    status,
    statusLabel: status,
    headline: record?.title || 'no conversation tracked',
    conversation: record
      ? {
        cascadeId: record.cascadeId ?? activeId,
        title: record.title ?? '',
        model: record.model ?? null,
        modelLabel: label,
        modelText: label && label !== record.model ? `${label} (${record.model})` : (label ?? record.model ?? 'unknown'),
        contextTokens: record.contextTokens ?? null,
        contextText: formatTokens(record.contextTokens),
        hitRate,
        hitText: hitRate === null ? '—' : formatPercent(hitRate, { asFraction: true }),
        budgetPercent: Number.isFinite(budget) ? budget : null,
        budgetText: Number.isFinite(budget) ? formatPercent(budget) : '—',
        pings: record.pings ?? 0,
        state: record.state ?? null,
        tripReason: record.tripReason ?? null,
        windowEndsAt: record.windowEndsAt ?? null,
        remainingMs,
        remainingText: formatCountdown(remainingMs),
        nextPingAt: record.nextPingAt ?? null,
        nextPingMs,
        nextPingText: formatCountdown(nextPingMs),
        progress: windowProgress({ record, config, now }),
        ttlMs: record.ttlMs ?? null,
        ttlText: formatTtl(record.ttlMs),
      }
      : null,
    config: pickConfig(config),
    learners: pickLearners(state, config),
    handoff: {
      at: record?.handoffAt ?? null,
      clock: formatClock(record?.handoffAt),
      files: record?.handoffFiles ?? 0,
      message: record?.handoffMessage ?? '',
    },
    audit: pickAudit(audit),
  };
}
