/**
 * Pure CDP-bound action dispatcher for agy-ember v5.0 (zero HTTP, zero Aux Pane, zero legacy updater).
 */

import { ANCHOR_ACTIONS, runAnchorAction } from './anchor-view.mjs';
import { mergeConfig } from './config.mjs';
import { formatQuota, sanitizeQuotaGroups } from './quota.mjs';
import { startWindow } from './scheduler.mjs';
import { arm, disarm, getConversation, listConversations, setCapsuleUi, setConfig } from './state.mjs';
import { effectiveWarmMinutes } from './ttl.mjs';

export const VERSION = '5.2.1';

export const WRITABLE_CONFIG = new Set([
  'targetWarmMinutes', 'warmMinTokens', 'hotCompactEnabled', 'hotCompactMinTokens', 'heavyCompactMinTokens',
  'autoRelayEnabled', 'maxConcurrentSessions', 'minQuotaPercent', 'costPerPingThreshold', 'hitRateThreshold',
  'showCapsule', 'enabled',
]);

export const ACTIONS = new Set([
  'arm', 'off', 'reset-window', 'hibernate', 'clear-trip', 'focus-conversation',
  'view', 'ui', 'pause-conversation', 'resume-conversation', 'warm-conversation', 'set-warm-minutes',
  'template', 'compact-now', 'manual-compact', 'quota-groups',
  ...ANCHOR_ACTIONS,
]);

export const TEMPLATE_KEYS = ['cascadeConfig', 'metadata', 'clientType'];
export const METADATA_TRANSIENT_KEYS = ['requestId', 'clientMessageId', 'invocationId', 'timestamp', 'createdAt'];

export function sanitizeTemplate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clean = {};
  for (const key of TEMPLATE_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (key === 'clientType') {
      if (typeof value === 'string' && value.length < 64) clean.clientType = value;
      continue;
    }
    if (typeof value === 'object' && !Array.isArray(value)) {
      clean[key] = key === 'metadata'
        ? Object.fromEntries(Object.entries(value).filter(([name]) => !METADATA_TRANSIENT_KEYS.includes(name)))
        : value;
    }
  }
  return clean.cascadeConfig && typeof clean.cascadeConfig === 'object' ? clean : null;
}

export function syncDefaultWarmWindows(state, config, at = Date.now()) {
  for (const entry of listConversations(state)) {
    if (entry.customWarmMinutes != null) continue;
    if (entry.state !== 'WARM' && entry.state !== 'ACTIVE') continue;
    const anchor = Math.max(Date.parse(entry.settledAt ?? '') || 0, Date.parse(entry.lastResponseAt ?? '') || 0) || at;
    const effective = effectiveWarmMinutes(entry, config);
    const endsAt = anchor + effective * 60000;
    const ttlMs = Number.isFinite(entry.ttlMs) && entry.ttlMs > 0 ? entry.ttlMs : (config.ttlFallbackMs ?? 240000);
    const expiringMs = Math.max(60000, Math.round(ttlMs * (config.expiringRatio ?? 0.15)));
    entry.windowEndsAt = new Date(endsAt).toISOString();
    entry.expiringAt = new Date(endsAt - expiringMs).toISOString();
  }
}

export function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'patch must be an object' };
  }
  const clean = { ...patch };
  delete clean.heavyCompactIdleMinutes;
  const unknown = Object.keys(clean).filter((k) => !WRITABLE_CONFIG.has(k));
  if (unknown.length) return { ok: false, error: `unknown config key(s): ${unknown.join(', ')}` };
  return { ok: true, patch: clean };
}

export function createActions({
  readState,
  readConfig,
  persist,
  now = () => Date.now(),
  log = () => {},
  hibernate = null,
  compact = null,
  onManualCompact = null,
  onWake = null,
  ensureConfig = null,
} = {}) {
  const config = () => (readConfig ? readConfig() : mergeConfig(readState().config, {}));

  return async function act(action, payload = {}) {
    const state = readState();
    const cascadeId = payload.cascadeId ?? payload.cid ?? state.viewCascadeId ?? state.activeCascadeId;
    const record = cascadeId ? getConversation(state, cascadeId, now()) : null;

    switch (action) {
      case 'arm':
        setConfig(state, { enabled: true });
        arm(state, now());
        persist(state, { immediate: true });
        onWake?.('arm');
        return { ok: true, armed: true };

      case 'off':
        setConfig(state, { enabled: false });
        disarm(state);
        persist(state, { immediate: true });
        onWake?.('off');
        return { ok: true, armed: false };

      case 'reset-window':
        if (!record) return { ok: false, error: 'no active conversation' };
        record.state = record.state === 'TRIPPED' ? 'TRIPPED' : 'WARM';
        record.compactAt = null;
        startWindow({ record, config: config(), learner: null, now: now() });
        persist(state);
        onWake?.('reset-window');
        return { ok: true, windowEndsAt: record.windowEndsAt };

      case 'clear-trip': {
        let cleared = 0;
        for (const entry of listConversations(state)) {
          if (entry.state === 'TRIPPED') { entry.state = 'ACTIVE'; cleared += 1; }
          if (entry.tripReason) { entry.tripReason = null; cleared += 1; }
        }
        persist(state);
        onWake?.('clear-trip');
        return { ok: true, cleared };
      }

      case 'hibernate':
        if (!record) return { ok: false, error: 'no active conversation' };
        if (!hibernate) return { ok: false, error: 'handoff writer not wired' };
        await hibernate(cascadeId, state);
        Object.assign(record, { state: 'HIBERNATING', nextPingAt: null, pendingQuotaCheck: null, manualWarm: false });
        persist(state);
        return { ok: true, hibernating: true };

      case 'compact-now':
        if (!state.conversations?.[cascadeId] || !compact) return { ok: false, error: '当前会话无法热压缩' };
        return compact(cascadeId, state);

      case 'manual-compact': {
        if (!cascadeId) return { ok: false, error: '需要 cascadeId' };
        const targetRec = getConversation(state, cascadeId, now());
        targetRec.lastClientSendAt = new Date(now()).toISOString();
        if (onManualCompact) await onManualCompact(cascadeId, state);
        return { ok: true, cascadeId };
      }

      case 'quota-groups': {
        const groups = sanitizeQuotaGroups(payload.groups);
        if (!groups.length || !state.accountHash) return { ok: false, error: '额度数据不可用' };
        const observedAt = payload.observedAt;
        if (Number.isFinite(state.quotaAccountChangedAt)
          && (!Number.isFinite(observedAt) || observedAt < state.quotaAccountChangedAt)) {
          return { ok: false, error: '等待新账号额度' };
        }
        if (Number.isFinite(observedAt) && observedAt < (state.quotaGroups?.observedAt ?? 0)) {
          return { ok: false, error: '额度样本已过期' };
        }
        state.quotaGroups = { accountHash: state.accountHash, updatedAt: now(), observedAt: observedAt ?? null, groups };
        persist(state);
        return { ok: true };
      }

      case 'focus-conversation': {
        const target = typeof payload.cascadeId === 'string' ? payload.cascadeId.trim() : '';
        if (!target) return { ok: false, error: '需要 cascadeId' };
        state.activeCascadeId = target;
        state.viewCascadeId = target;
        persist(state);
        return { ok: true, cascadeId: target };
      }

      case 'view': {
        const target = typeof payload.cascadeId === 'string' ? payload.cascadeId.trim() : '';
        if (!target) return { ok: false, error: '需要 cascadeId' };
        state.viewCascadeId = target;
        if (Array.isArray(payload.panes)) {
          state.viewPanes = payload.panes.filter((p) => p && typeof p.cascadeId === 'string').slice(0, 4).map((p) => ({
            cascadeId: p.cascadeId, kind: p.kind === 'side_question' ? 'side_question' : 'tiling',
            title: typeof p.title === 'string' ? p.title.slice(0, 120) : '', focused: p.cascadeId === target,
          }));
        }
        persist(state);
        return { ok: true, cascadeId: target };
      }

      case 'ui': {
        const ui = setCapsuleUi(state, payload);
        persist(state);
        return { ok: true, ui };
      }

      case 'pause-conversation':
        if (!record) return { ok: false, error: '没有可操作的会话' };
        record.paused = true;
        persist(state);
        return { ok: true, cascadeId, paused: true };

      case 'resume-conversation':
        if (!record) return { ok: false, error: '没有可操作的会话' };
        record.paused = false;
        record.state = 'WARM';
        persist(state);
        onWake?.('resume');
        return { ok: true, cascadeId, paused: false };

      case 'warm-conversation': {
        if (!record) return { ok: false, error: '没有可操作的会话' };
        if (!record.cascadeConfig && ensureConfig) await ensureConfig(cascadeId, record);
        record.manualWarm = true;
        record.paused = false;
        if (record.state === 'HIBERNATING') record.state = 'ACTIVE';
        startWindow({ record, config: config(), learner: null, now: now() });
        persist(state);
        onWake?.('warm-conversation');
        return { ok: true, cascadeId, manualWarm: true };
      }

      case 'set-warm-minutes': {
        if (!record) return { ok: false, error: '没有可操作的会话' };
        const raw = payload.minutes;
        if (raw === null || raw === '' || raw === undefined || Number(raw) <= 0) {
          record.customWarmMinutes = null;
        } else {
          const parsed = Math.min(1440, Math.max(1, Math.round(Number(raw))));
          if (!Number.isFinite(parsed)) return { ok: false, error: '时长无效' };
          record.customWarmMinutes = parsed;
        }
        const resolved = config();
        const at = now();
        const effective = effectiveWarmMinutes(record, resolved);
        const anchor = Math.max(Date.parse(record.settledAt ?? '') || 0, Date.parse(record.lastResponseAt ?? '') || 0) || at;
        const base = (record.state === 'WARM' || record.state === 'ACTIVE') ? anchor : at;
        const endsAt = base + effective * 60000;
        const ttlMs = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : (resolved.ttlFallbackMs ?? 240000);
        const expiringMs = Math.max(60000, Math.round(ttlMs * (resolved.expiringRatio ?? 0.15)));
        record.windowEndsAt = new Date(endsAt).toISOString();
        record.expiringAt = new Date(endsAt - expiringMs).toISOString();
        persist(state);
        onWake?.('set-warm-minutes');
        return { ok: true, cascadeId, customWarmMinutes: record.customWarmMinutes, effectiveWarmMinutes: effective, windowEndsAt: record.windowEndsAt };
      }

      case 'template': {
        const target = typeof payload.cascadeId === 'string' && payload.cascadeId ? payload.cascadeId : state.activeCascadeId;
        if (!target) return { ok: false, error: '需要 cascadeId' };
        if (payload.template === null) {
          const rec = state.conversations?.[target];
          if (rec) { rec.requestTemplate = null; persist(state); }
          return { ok: true, cascadeId: target, cleared: true };
        }
        const clean = sanitizeTemplate(payload.template ?? payload);
        if (!clean) return { ok: false, error: '模板无效' };
        const sentAt = now();
        const targetRec = getConversation(state, target, sentAt);
        targetRec.requestTemplate = clean;
        targetRec.lastClientSendAt = new Date(sentAt).toISOString();
        targetRec.unansweredUserTurn = false;
        if (clean.cascadeConfig) {
          targetRec.cascadeConfig = clean.cascadeConfig;
          targetRec.cascadeConfigStale = false;
        }
        persist(state);
        onWake?.('user-send');
        return { ok: true, cascadeId: target, keys: Object.keys(clean) };
      }

      default:
        if (ANCHOR_ACTIONS.has(action)) {
          const res = runAnchorAction(action, { ...payload, cid: payload.cid ?? payload.cascadeId ?? cascadeId }, { emberState: state });
          if (res?.ok && action === 'anchor-rename-title' && res.cid && state.conversations?.[res.cid] && res.title) {
            state.conversations[res.cid].title = res.title;
            persist(state);
          }
          return res;
        }
        log('warn', 'unknown action', { action });
        return { ok: false, error: `unknown action: ${action}` };
    }
  };
}

export { formatQuota };
