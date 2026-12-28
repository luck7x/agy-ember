/**
 * The HTTP surface shared by the native Aux Pane and by `ember` itself.
 *
 * Deliberately transport-free: `createApi(ctx)` returns an async handler
 * `({method, path, body, query, token, expectedToken}) → {status, contentType, body}`, so the
 * sidecar SDK server, a plain `node:http` server (tests, `ember ui --serve`) and the unit tests
 * all drive exactly the same routing, validation and serialization.
 *
 * The capsule inside the chat page does NOT use this surface — it talks over the CDP binding,
 * which is one WebSocket and zero HTTP. This API exists for the Aux Pane and for scripting.
 */

import { mergeConfig } from './config.mjs';
import { formatQuota, sanitizeQuotaGroups } from './quota.mjs';
import { arm, disarm, getConversation, listConversations, saveState, setCapsuleUi, setConfig } from './state.mjs';
import { effectiveWarmMinutes } from './ttl.mjs';
import { buildUiState, formatClock } from './ui-state.mjs';
import { startWindow } from './scheduler.mjs';

export const VERSION = '3.6.4';

/** Config keys the UI is allowed to write. Anything else is rejected, not silently ignored. */
export const WRITABLE_CONFIG = new Set([
  'targetWarmMinutes',
  'warmMinTokens',
  'hotCompactEnabled',
  'hotCompactMinTokens',
  'minQuotaPercent',
  'costPerPingThreshold',
  'hitRateThreshold',
  'showCapsule',
  'enabled',
  'heavyCompactMinTokens',
  'heavyCompactIdleMinutes',
  'autoUpdateCheck',
]);

export const ACTIONS = new Set([
  'arm', 'off', 'reset-window', 'hibernate', 'clear-trip', 'focus-conversation',
  'view', 'ui', 'pause-conversation', 'resume-conversation', 'warm-conversation', 'set-warm-minutes',
  'template', 'compact-now', 'quota-groups', 'check-update', 'apply-update', 'dismiss-update',
]);

/**
 * The parts of the renderer's own SendUserCascadeMessage body that matter for cache identity.
 * `items` is deliberately excluded — ember replaces it with its own tiny message.
 * Metadata瞬态键: requestId, clientMessageId, invocationId, timestamp, createdAt
 * 它们每次请求都不同，保留它们会导致模板不匹配缓存。
 */
export const TEMPLATE_KEYS = ['cascadeConfig', 'metadata', 'clientType'];
export const METADATA_TRANSIENT_KEYS = ['requestId', 'clientMessageId', 'invocationId', 'timestamp', 'createdAt'];

/** Keep only known keys and only when they are objects/strings. Never trust the page blindly. */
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
      if (key === 'metadata') {
        clean[key] = Object.fromEntries(Object.entries(value).filter(([name]) => !METADATA_TRANSIENT_KEYS.includes(name)));
      } else {
        clean[key] = value;
      }
    }
  }
  if (!clean.cascadeConfig || typeof clean.cascadeConfig !== 'object') return null;
  return clean;
}

/** path → the method it answers, so a wrong method is a 405 rather than a 404. */
export const KNOWN_ROUTES = {
  '/': 'GET',
  '/index.html': 'GET',
  '/api/health': 'GET',
  '/api/state': 'GET',
  '/api/audit': 'GET',
  '/api/conversations': 'GET',
  '/api/config': 'POST',
  '/api/action': 'POST',
};

export function json(status, body) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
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
  const unknown = Object.keys(patch).filter((key) => !WRITABLE_CONFIG.has(key));
  if (unknown.length) return { ok: false, error: `unknown config key(s): ${unknown.join(', ')}` };
  return { ok: true, patch };
}

/**
 * @param {object} ctx
 * @param {() => object} ctx.readState
 * @param {() => object} ctx.readConfig
 * @param {() => object|null} [ctx.readQuota]
 * @param {(limit: number) => object[]} [ctx.readAudit]
 * @param {() => void} [ctx.persist]
 * @param {(action: string, payload: object) => Promise<object>|object} [ctx.act]
 * @param {() => string} [ctx.panelHtml]
 * @param {() => number} [ctx.now]
 */
export function createApi(ctx = {}) {
  const now = ctx.now ?? (() => Date.now());
  const readState = ctx.readState ?? (() => ({}));
  const readConfig = ctx.readConfig ?? (() => ({}));
  const readAudit = ctx.readAudit ?? (() => []);
  const persist = ctx.persist ?? (() => {});

  function snapshot() {
    const state = readState();
    return buildUiState({
      state,
      config: readConfig(),
      quota: ctx.readQuota ? ctx.readQuota() : null,
      audit: readAudit(5),
      now: now(),
    });
  }

  return async function handle({ method = 'GET', path = '/', body = {}, query = {}, token = null, expectedToken = null } = {}) {
    const upper = String(method).toUpperCase();

    if (expectedToken && upper !== 'GET' && token !== expectedToken) {
      return json(401, { ok: false, error: 'unauthorized' });
    }

    if (upper === 'GET' && (path === '/' || path === '/index.html')) {
      const html = ctx.panelHtml ? ctx.panelHtml() : '<!doctype html><title>ember</title><p>panel unavailable</p>';
      return { status: 200, contentType: 'text/html; charset=utf-8', body: html };
    }

    if (upper === 'GET' && path === '/api/health') {
      return json(200, { ok: true, version: VERSION, at: now() });
    }

    if (upper === 'GET' && path === '/api/state') {
      return json(200, { ok: true, state: snapshot() });
    }

    if (upper === 'GET' && path === '/api/audit') {
      const limit = Math.min(50, Math.max(1, Number.parseInt(query.n ?? '5', 10) || 5));
      const events = readAudit(limit);
      return json(200, {
        ok: true,
        events: events.map((event) => ({ ...event, clock: formatClock(event?.at) })),
      });
    }

    if (upper === 'GET' && path === '/api/conversations') {
      return json(200, {
        ok: true,
        conversations: listConversations(readState()).map((record) => ({
          cascadeId: record.cascadeId,
          title: record.title,
          state: record.state,
          model: record.model,
          modelLabel: record.modelLabel ?? null,
          contextTokens: record.contextTokens ?? null,
          pings: record.pings ?? 0,
        })),
      });
    }

    if (upper === 'POST' && path === '/api/config') {
      const checked = validatePatch(body?.patch ?? body);
      if (!checked.ok) return json(400, { ok: false, error: checked.error });

      const state = readState();
      setConfig(state, checked.patch);
      if (checked.patch.enabled === true) arm(state, now());
      if (checked.patch.enabled === false) disarm(state);
      // When the global default warm duration changes, update active/warm conversations that follow
      // the global default (leaving conversations with a per-window override untouched).
      if (checked.patch.targetWarmMinutes !== undefined) {
        syncDefaultWarmWindows(state, readConfig(), now());
      }
      persist(state);
      return json(200, { ok: true, applied: checked.patch, state: snapshot() });
    }

    if (upper === 'POST' && path === '/api/action') {
      const action = String(body?.action ?? '');
      if (!ACTIONS.has(action)) return json(400, { ok: false, error: `unknown action: ${action || '(empty)'}` });
      if (!ctx.act) return json(501, { ok: false, error: 'actions are not wired in this context' });

      // Accept both `{action, cascadeId}` and `{action, payload:{cascadeId}}`.
      const payload = body?.payload && typeof body.payload === 'object'
        ? { ...body.payload }
        : Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => key !== 'action'));

      const result = await ctx.act(action, payload);
      return json(result?.ok === false ? 400 : 200, { ok: result?.ok !== false, action, result, state: snapshot() });
    }

    if (path.startsWith('/api/')) {
      // A known path with the wrong method is a 405; an unknown one is a 404.
      const known = KNOWN_ROUTES[path];
      return known
        ? json(405, { ok: false, error: `method not allowed: ${upper} ${path} (use ${known})` })
        : json(404, { ok: false, error: `no route: ${upper} ${path}` });
    }
    if (upper !== 'GET') return json(405, { ok: false, error: `method not allowed: ${upper} ${path}` });
    return { status: 404, contentType: 'text/plain', body: 'Not found' };
  };
}

/**
 * Local implementations of the five UI actions. Kept here (not in the HTTP layer) so both the
 * panel and the capsule go through one code path, and so `ember hibernate` can reuse it.
 */
export function createActions({
  readState,
  readConfig,
  persist,
  now = () => Date.now(),
  log = () => {},
  hibernate = null,
  compact = null,
  checkUpdate = null,
  applyUpdate = null,
} = {}) {
  const config = () => (readConfig ? readConfig() : mergeConfig(readState().config, {}));
  return async function act(action, payload = {}) {
    const state = readState();
    const cascadeId = payload.cascadeId ?? state.activeCascadeId;
    const record = cascadeId ? getConversation(state, cascadeId, now()) : null;

    switch (action) {
      case 'arm':
        setConfig(state, { enabled: true });
        arm(state, now());
        persist(state);
        return { ok: true, armed: true };

      case 'off':
        setConfig(state, { enabled: false });
        disarm(state);
        persist(state);
        return { ok: true, armed: false };

      case 'reset-window':
        if (!record) return { ok: false, error: 'no active conversation' };
        record.state = record.state === 'TRIPPED' ? 'TRIPPED' : 'WARM';
        record.compactAt = null;
        startWindow({ record, config: config(), learner: null, now: now() });
        persist(state);
        return { ok: true, windowEndsAt: record.windowEndsAt };

      case 'clear-trip': {
        let cleared = 0;
        for (const entry of listConversations(state)) {
          if (entry.state === 'TRIPPED') {
            entry.state = 'ACTIVE';
            cleared += 1;
          }
          if (entry.tripReason) {
            entry.tripReason = null;
            cleared += 1;
          }
        }
        persist(state);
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

      case 'ui': {
        const ui = setCapsuleUi(state, payload);
        persist(state);
        return { ok: true, ui };
      }

      case 'view': {
        const target = typeof payload.cascadeId === 'string' ? payload.cascadeId.trim() : '';
        if (!target) return { ok: false, error: '需要 cascadeId' };
        state.viewCascadeId = target;
        // The window reports every visible pane on each switch, so the bar can show both sides.
        if (Array.isArray(payload.panes)) {
          state.viewPanes = payload.panes
            .filter((pane) => pane && typeof pane.cascadeId === 'string' && pane.cascadeId)
            .slice(0, 4)
            .map((pane) => ({
              cascadeId: pane.cascadeId,
              kind: pane.kind === 'side_question' ? 'side_question' : 'tiling',
              title: typeof pane.title === 'string' ? pane.title.slice(0, 120) : '',
              focused: pane.cascadeId === target,
            }));
          for (const pane of state.viewPanes) {
            const conv = state.conversations?.[pane.cascadeId];
            if (!conv) continue;
            if (pane.kind === 'side_question') conv.isSideQuestion = true;
            if (pane.title && (!conv.title || conv.title === '支线提问')) conv.title = pane.title;
          }
        }
        persist(state);
        return { ok: true, cascadeId: target, panes: state.viewPanes?.length ?? 0 };
      }

      case 'pause-conversation': {
        if (!record) return { ok: false, error: '没有可操作的会话' };
        record.paused = true;
        persist(state);
        return { ok: true, cascadeId, paused: true };
      }

      case 'resume-conversation': {
        if (!record) return { ok: false, error: '没有可操作的会话' };
        record.paused = false;
        record.state = 'WARM';
        persist(state);
        return { ok: true, cascadeId, paused: false };
      }

      case 'warm-conversation': {
        // Force-warm a conversation below the automatic threshold (the user asked for it).
        if (!record) return { ok: false, error: '没有可操作的会话' };
        record.manualWarm = true;
        record.paused = false;
        if (record.state === 'HIBERNATING') record.state = 'ACTIVE';
        startWindow({ record, config: config(), learner: null, now: now() });
        persist(state);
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
        const anchor = Math.max(
          Date.parse(record.settledAt ?? '') || 0,
          Date.parse(record.lastResponseAt ?? '') || 0,
        ) || at;
        const base = (record.state === 'WARM' || record.state === 'ACTIVE') ? anchor : at;
        const endsAt = base + effective * 60000;
        const ttlMs = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : (resolved.ttlFallbackMs ?? 240000);
        const expiringMs = Math.max(60000, Math.round(ttlMs * (resolved.expiringRatio ?? 0.15)));
        record.windowEndsAt = new Date(endsAt).toISOString();
        record.expiringAt = new Date(endsAt - expiringMs).toISOString();
        persist(state);
        return {
          ok: true,
          cascadeId,
          customWarmMinutes: record.customWarmMinutes,
          effectiveWarmMinutes: effective,
          windowEndsAt: record.windowEndsAt,
        };
      }

      case 'template': {
        // The page captured a real SendUserCascadeMessage body; replaying it keeps the prefix
        // byte-identical (system prompt, tools, thinking tier).
        const target = typeof payload.cascadeId === 'string' && payload.cascadeId ? payload.cascadeId : state.activeCascadeId;
        if (!target) return { ok: false, error: '需要 cascadeId' };
        if (payload.template === null) {
          const record = state.conversations?.[target];
          if (record) { record.requestTemplate = null; persist(state); }
          return { ok: true, cascadeId: target, cleared: true };
        }
        const clean = sanitizeTemplate(payload.template ?? payload);
        if (!clean) return { ok: false, error: '模板无效' };
        const targetRecord = getConversation(state, target, now());
        targetRecord.requestTemplate = clean;
        if (clean.cascadeConfig) targetRecord.cascadeConfig = clean.cascadeConfig;
        persist(state);
        return { ok: true, cascadeId: target, keys: Object.keys(clean) };
      }

      case 'check-update': {
        if (!checkUpdate) return { ok: true, skipped: true };
        return checkUpdate(state, payload);
      }

      case 'apply-update': {
        if (!applyUpdate) return { ok: true, skipped: true };
        return applyUpdate(state, payload);
      }

      case 'dismiss-update': {
        const dismissedVersion = typeof payload.version === 'string' && payload.version.trim()
          ? payload.version.trim()
          : (state.update?.latestVersion ?? null);
        state.update = { ...(state.update ?? {}), dismissedVersion };
        persist(state);
        return { ok: true, dismissedVersion };
      }

      default:
        log('warn', 'unknown action', { action });
        return { ok: false, error: `unknown action: ${action}` };
    }
  };
}

export { formatQuota };
