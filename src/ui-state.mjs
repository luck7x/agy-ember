/**
 * The view model both surfaces render (capsule + Aux Pane panel), v2.
 *
 * Three ideas:
 *   1. **The view follows the window.** `state.viewCascadeId` is whatever conversation the browser is
 *      showing; the capsule always describes *that* one, never a stale "active" pick.
 *   2. **The capsule is one line of truth.** `capsule.text` is computed here, not in the UI, so the
 *      two surfaces cannot disagree about what the pill says.
 *   3. **The pool is the background story.** Every conversation being kept warm (or hibernated with a
 *      breakpoint) is listed with its own remaining window and hit rate.
 *
 * Pure functions only — no clock, no I/O.
 */

import { pluginVersion } from './install.mjs';
import { budgetPercent, modelQuota } from './quota.mjs';
import { learnerTtlMs, defaultTtlForModel, effectiveWarmMinutes, resolveTtlMs } from './ttl.mjs';
import { normalizeUpdateState } from './update.mjs';

const CURRENT_VERSION = pluginVersion();

export const UI_STATUS = {
  OFF: 'OFF',
  IDLE: 'IDLE',
  ACTIVE: 'ACTIVE',
  WARM: 'WARM',
  PREHEAT_COMPACT: 'PREHEAT_COMPACT',
  HIBERNATING: 'HIBERNATING',
  TRIPPED: 'TRIPPED',
};

export const STATUS_TEXT = {
  OFF: '已关闭',
  IDLE: '待命中',
  ACTIVE: '对话中',
  WARM: '保温中',
  PREHEAT_COMPACT: '趁热压缩',
  HIBERNATING: '已冬眠',
  TRIPPED: '已熔断',
};

export const TRIP_REASON_TEXT = {
  budget_floor: '额度低于地板',
  cache_miss: '缓存未命中',
  marginal_cost: '单次扣费过高',
  no_checkpoint: '压缩未生成断点',
  compact_error: '压缩出错',
};

/** Only actions that cost money or protect the user are worth a line in the UI. */
export const AUDIT_LABEL = {
  ping: '续命',
  trip: '熔断',
  compact: '压缩',
  hibernate: '冬眠',
};

export const VISIBLE_AUDIT = new Set(Object.keys(AUDIT_LABEL));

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

export function formatTtlCn(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(1)}小时`;
  if (ms >= 60000) return `${(ms / 60000).toFixed(1)}分`;
  return `${Math.round(ms / 1000)}秒`;
}

export function formatClock(iso) {
  const time = Date.parse(iso ?? '');
  if (!Number.isFinite(time)) return '—';
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A readable model name, never an internal enum. */
export function modelTextOf({ label = null, model = null } = {}) {
  const clean = typeof label === 'string' ? label.trim() : '';
  if (clean) return clean;
  const raw = String(model ?? '').trim();
  if (!raw) return '未知模型';
  const stripped = raw.replace(/^MODEL_PLACEHOLDER_/i, '').replace(/_/g, ' ').trim();
  return /^[A-Z]{0,3}\d+$/i.test(stripped) || /PLACEHOLDER/i.test(raw) ? '未知模型' : stripped;
}

/** `Gemini 4 Neon (High)` → `Neon High`, `Claude Opus 5.5 (Low)` → `Opus 5.5 Low`. */
export function modelShortOf(label) {
  const text = String(label ?? '').trim();
  if (!text) return '未知模型';
  const match = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(text);
  if (match) {
    const head = match[1]
      .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '')
      .replace(/^Claude\s+/i, '')
      .trim();
    return `${head} ${match[2]}`.replace(/\s+/g, ' ').trim();
  }
  return text.replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '').replace(/^Claude\s+/i, '').trim();
}

/** Status shown in the capsule dot for the whole plugin. */
export function deriveStatus({ config = {}, armed = false, record = null } = {}) {
  if (config.enabled === false || armed === false) return UI_STATUS.OFF;
  if (!record) return UI_STATUS.IDLE;
  if (record.state === 'TRIPPED') return UI_STATUS.TRIPPED;
  if (record.state && UI_STATUS[record.state]) return record.state;
  return UI_STATUS.IDLE;
}

export function windowProgress({ record, config, now }) {
  const ends = Date.parse(record?.windowEndsAt ?? '');
  if (!Number.isFinite(ends)) return 0;
  const total = Math.max(1, effectiveWarmMinutes(record, config) * 60000);
  const elapsed = total - (ends - now);
  return Math.min(1, Math.max(0, elapsed / total));
}

export const HIBERNATE_REASON_TEXT = {
  window_closed: '保温到期休眠',
  cache_expired_idle: '缓存冷却休眠',
  network_offline: '断网冷却休眠',
  ping_timeout: '续命超时休眠',
  ping_error: '续命异常休眠',
  compact_failed: '压缩未成休眠',
  manual: '已手动休眠',
  hibernate: '已手动休眠',
};

/**
 * How long the provider's cache for this conversation is still warm.
 * Anchored on the newest server cache-touch timestamp (valid ping, response, or settle), plus
 * that model's learned/estimated TTL. Failed pings never advance the anchor.
 */
export function warmthOf({ record, state, config, now }) {
  const responseMs = parseClock(record?.lastResponseAt) ?? 0;
  const settledMs = parseClock(record?.settledAt) ?? 0;
  const validPingFallback = record?.lastPingOk === false ? 0 : (parseClock(record?.lastPingAt) ?? 0);
  const anchor = Math.max(
    parseClock(record?.lastValidPingAt) ?? 0,
    parseClock(record?.lastTouchAt) ?? 0,
    responseMs > 0 ? responseMs : settledMs,
    validPingFallback,
  );
  if (!(anchor > 0)) return { ms: null, warm: false, text: '—' };
  const ttlMs = resolveTtlMs(
    state?.learners?.[record?.model] ?? null,
    record?.model,
    config?.ttlFallbackMs ?? 300000,
    record?.modelLabel ?? '',
  );
  const ms = Math.max(0, anchor + ttlMs - now);
  return { ms, warm: ms > 0, text: formatCountdown(ms) };
}

function pickConfig(config = {}) {
  return {
    targetWarmMinutes: config.targetWarmMinutes,
    warmMinTokens: config.warmMinTokens,
    hotCompactEnabled: config.hotCompactEnabled,
    hotCompactMinTokens: config.hotCompactMinTokens,
    heavyCompactMinTokens: config.heavyCompactMinTokens,
    heavyCompactIdleMinutes: config.heavyCompactIdleMinutes,
    maxConcurrentSessions: config.maxConcurrentSessions,
    minQuotaPercent: config.minQuotaPercent,
    costPerPingThreshold: config.costPerPingThreshold,
    hitRateThreshold: config.hitRateThreshold,
    showCapsule: config.showCapsule !== false,
    autoUpdateCheck: config.autoUpdateCheck !== false,
    pingText: config.pingText,
  };
}

function activeMutationsOf(state, now) {
  const out = [];
  for (const record of Object.values(state?.conversations ?? {})) {
    if (!record?.cascadeId) continue;
    const untilMs = parseClock(record.mutationInFlightUntil);
    if (!Number.isFinite(untilMs) || untilMs <= now) continue;
    out.push({
      cascadeId: record.cascadeId,
      kind: record.state === 'PREHEAT_COMPACT' ? 'compact' : 'ping',
      untilMs,
    });
  }
  return out;
}

function pickLearners(state, config) {
  return Object.entries(state?.learners ?? {}).map(([model, learner]) => {
    const label = modelTextOf({ label: learner?.label, model });
    const ttlMs = learnerTtlMs(learner, defaultTtlForModel(model, config?.ttlFallbackMs ?? 300000, learner?.label ?? ''));
    return { model: label, label, samples: learner?.samples ?? 0, ttlMs, ttlText: formatTtlCn(ttlMs) };
  });
}

function toNumber(value) {
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}

function parseClock(value) {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function summarizeAudit(event) {
  if (!event) return '';
  switch (event.type) {
    case 'ping': {
      if (event.ok === false) {
        if (event.reason === 'no_response') return '续命等待超时（模型响应慢）';
        if (event.reason === 'user_interrupted') return '对话已恢复，取消本次续命';
        if (event.errorKind === 'network' || event.reason === 'network_offline' || /\bEOF\b|loadCodeAssist/i.test(String(event.error ?? ''))) {
          return '续命中断（网络或上游不可达）';
        }
        return event.error ? `续命出错：${String(event.error).slice(0, 48)}` : '续命未完成';
      }
      const cached = toNumber(event.usage?.cacheReadTokens) ?? 0;
      const fresh = toNumber(event.usage?.inputTokens);
      return `命中 ${formatPercent(event.hitRate, { asFraction: true })} · 缓存 ${formatTokens(cached)} / 新增 ${formatTokens(fresh)}`;
    }
    case 'trip':
      return event.reason === 'budget_floor'
        ? (Number.isFinite(event.quotaPercent)
          ? `剩余额度 ${event.quotaPercent.toFixed(1)}% 低于保护线`
          : '上游限流/额度已达上限')
        : TRIP_REASON_TEXT[event.reason] ?? '已触发保护';
    case 'compact':
      return event.ok ? `已压缩 · ${event.handoffFiles ?? 0} 个文件锚点` : `压缩失败：${TRIP_REASON_TEXT[event.reason] ?? '未知原因'}`;
    case 'hibernate': {
      const prefix = HIBERNATE_REASON_TEXT[event.reason];
      const anchorText = `已存断点 ${event.handoffFiles ?? 0} 个文件锚点`;
      return prefix ? `${prefix} · ${anchorText}` : anchorText;
    }
    default:
      return '';
  }
}

/** Only spending/protecting actions survive into the UI. */
export function pickAudit(events = []) {
  return events
    .filter((event) => VISIBLE_AUDIT.has(event?.type))
    .slice(-5)
    .map((event) => ({
      at: event?.at ?? null,
      clock: formatClock(event?.at),
      type: event.type,
      label: AUDIT_LABEL[event.type],
      summary: summarizeAudit(event),
    }));
}

function poolOf(state, config, now, viewId) {
  const rows = [];
  const gate = config?.warmMinTokens ?? 120000;
  for (const record of Object.values(state?.conversations ?? {})) {
    if (!record) continue;
    if (record.paused === true) continue;

    const remainingMs = Math.max(0, (Date.parse(record.windowEndsAt ?? '') || now) - now);
    const aboveGate = Number.isFinite(record.contextTokens) ? record.contextTokens >= gate : false;
    const running = record.status === 'CASCADE_RUN_STATUS_RUNNING';
    const warmingState = record.state === 'WARM' || record.state === 'PREHEAT_COMPACT';

    // Strict: only conversations that are actually being kept warm (window still open, above the
    // gate or explicitly forced) or that are running above the gate. No 00:00 corpses, no 17K
    // below-threshold noise.
    const eligible = (warmingState && remainingMs > 0 && (aboveGate || record.manualWarm === true))
      || (running && aboveGate);
    if (!eligible) continue;

    rows.push({
      cascadeId: record.cascadeId,
      title: record.title || (record.isSideQuestion ? '支线提问' : '未命名会话'),
      state: record.state,
      contextText: formatTokens(record.contextTokens),
      remainingText: formatCountdown(remainingMs),
      remainingMs,
      hitText: Number.isFinite(record.lastHitRate) ? formatPercent(record.lastHitRate, { asFraction: true }) : '—',
      isView: record.cascadeId === viewId,
      running,
    });
  }
  rows.sort((a, b) => (b.isView ? 1 : 0) - (a.isView ? 1 : 0) || b.remainingMs - a.remainingMs);
  return rows;
}

/** Side label for a split pane: 左窗 / 右窗 / 中窗 / 第 N 窗 (or 主窗 / 支线 when `/btw` is open). */
export function sideOf(index, total) {
  if (total === 2) return index === 0 ? '左窗' : '右窗';
  if (total === 3) return ['左窗', '中窗', '右窗'][index] ?? `第 ${index + 1} 窗`;
  return `第 ${index + 1} 窗`;
}

export function paneLabelOf(pane, index, panes, record = null) {
  const isSide = pane?.kind === 'side_question' || record?.isSideQuestion === true;
  if (isSide) {
    const sidePanes = panes.filter((entry) => entry?.isSide);
    if (sidePanes.length <= 1) return '支线';
    const pos = sidePanes.findIndex((entry) => entry.cascadeId === pane?.cascadeId);
    return `支线${pos >= 0 ? pos + 1 : ''}`;
  }
  const hasSide = panes.some((entry) => entry?.isSide);
  if (hasSide) {
    const tilingPanes = panes.filter((entry) => !entry?.isSide);
    if (tilingPanes.length === 1) return '主窗';
    const tilingIdx = tilingPanes.findIndex((entry) => entry.cascadeId === pane?.cascadeId);
    if (tilingIdx >= 0) return sideOf(tilingIdx, tilingPanes.length);
  }
  return sideOf(index, panes.length);
}

/**
 * The split panes this window is showing, with just enough per-pane data to render the bar.
 * `state.viewPanes` is written by the sidecar when the capsule reports a `view`.
 */
export function panesOf(state, viewId, now = Date.now()) {
  const raw = (Array.isArray(state?.viewPanes) ? state.viewPanes : [])
    .filter((pane) => pane && typeof pane.cascadeId === 'string')
    .map((pane) => {
      const record = state.conversations?.[pane.cascadeId] ?? null;
      const isSide = pane.kind === 'side_question' || record?.isSideQuestion === true;
      return { ...pane, record, isSide };
    });
  return raw.map((pane, index) => {
    const { record, isSide } = pane;
    const running = record?.status === 'CASCADE_RUN_STATUS_RUNNING';
    return {
      cascadeId: pane.cascadeId,
      index,
      kind: isSide ? 'side_question' : 'tiling',
      side: paneLabelOf(pane, index, raw, record),
      focused: pane.cascadeId === viewId || pane.focused === true,
      title: record?.title || pane.title || (isSide ? '支线提问' : '未命名会话'),
      modelShort: modelShortOf(record?.modelLabel ?? ''),
      contextText: formatTokens(record?.contextTokens ?? null),
      statusText: running ? '对话运行中' : (STATUS_TEXT[record?.state] ?? '待命中'),
      running,
      remainingMs: record ? Math.max(0, (Date.parse(record.windowEndsAt ?? '') || now) - now) : 0,
    };
  });
}

/** The one line the pill shows, computed once so both surfaces agree. */
export function capsuleOf({ status, armed, enabled, view, pool, config, update = null }) {
  const hasUpdate = Boolean(update?.hasUpdate && update.latestVersion && update.dismissedVersion !== update.latestVersion);
  const withUpdate = (pill) => {
    if (!hasUpdate) return pill;
    return { ...pill, badge: pill.badge ? `${pill.badge}·新` : '可更新', hasUpdate: true };
  };
  const viewInPool = (pool ?? []).some((row) => row.isView);
  const others = Math.max(0, (pool?.length ?? 0) - (viewInPool ? 1 : 0));
  if (enabled === false) return withUpdate({ text: '保活已关', tone: 'off', badge: null });
  if (armed === false) return withUpdate({ text: '保活已关', tone: 'off', badge: null });
  if (status === UI_STATUS.TRIPPED) {
    const reason = view?.tripReason === 'budget_floor'
      ? (view?.budgetText && view.budgetText !== '—' && view.budgetText !== 'Team 托管' ? `额度 ${view.budgetText}` : '触发限流')
      : TRIP_REASON_TEXT[view?.tripReason] ?? '已触发保护';
    return withUpdate({ text: `已暂停 · ${reason}`, tone: 'tripped', badge: null });
  }
  if (!view) return withUpdate({ text: '暂无会话', tone: 'idle', badge: null });

  if (view.running) {
    const suffix = view.hitText && view.hitText !== '—' ? ` · ${view.hitText}` : '';
    return withUpdate({ text: `对话中 · ${view.contextText}${suffix}`, tone: 'warm', badge: others ? `+${others}` : null });
  }

  if (view.warming) {
    const minutes = Number.isFinite(view.remainingMs) ? Math.max(0, Math.round(view.remainingMs / 60000)) : null;
    const head = minutes === null ? '保温中' : `保温 ${minutes}分`;
    return withUpdate({ text: `${head} · ${view.contextText} · ${view.hitText}`, tone: 'warm', badge: others ? `+${others}` : null });
  }

  // Below the warming threshold: the only interesting number is how long the cache stays warm.
  if (view.warmthWarm) return withUpdate({ text: `${view.contextText} · 余温 ${view.warmthText}`, tone: 'hot', badge: others ? `+${others}` : null });
  if (others) return withUpdate({ text: `${view.contextText} · 🔥后台${others}`, tone: 'cold', badge: null });
  if (view.paused) return withUpdate({ text: `${view.contextText} · 已暂停`, tone: 'cold', badge: null });
  if (view.remainingValue === '已休眠') return withUpdate({ text: `${view.contextText} · 已休眠`, tone: 'cold', badge: null });
  return withUpdate({ text: `${view.contextText} · 免保`, tone: 'cold', badge: null });
}

/**
 * @param {object} input
 * @param {object} input.state   persisted state.json
 * @param {object} input.config  resolved config
 * @param {object|null} input.quota parsed GetUserStatus (optional)
 * @param {Array} input.audit    recent audit events
 * @param {number} input.now
 */
export function buildUiState({ state = {}, config = {}, quota = null, audit = [], now = Date.now() } = {}) {
  const armed = state.armed === true;
  const enabled = config.enabled !== false;
  const viewId = state.viewCascadeId ?? state.activeCascadeId ?? null;
  const record = viewId ? state.conversations?.[viewId] ?? null : null;
  const status = deriveStatus({ config, armed, record });

  const currentModelQuota = modelQuota(quota, record?.model);
  const modelBudget = budgetPercent(quota, record?.model);
  const budget = quota ? modelBudget : (Number.isFinite(modelBudget) ? modelBudget : record?.budgetPercent);
  const label = currentModelQuota?.label ?? record?.modelLabel ?? null;
  const adminManagedQuota = !Number.isFinite(budget) && (currentModelQuota?.adminManaged === true || quota?.quotaMode === 'admin_managed');
  const budgetText = adminManagedQuota ? 'Team 托管' : formatPercent(budget);
  const { fiveHourFraction, sevenDayFraction } = currentModelQuota ?? {};
  const windowParts = [
    Number.isFinite(fiveHourFraction) ? `5h ${formatPercent(fiveHourFraction, { asFraction: true })}` : null,
    Number.isFinite(sevenDayFraction) ? `7天 ${formatPercent(sevenDayFraction, { asFraction: true })}` : null,
  ].filter(Boolean);
  const quotaDetail = windowParts.length ? ` (${windowParts.join(' · ')})` : '';
  const tripReasonText = record?.tripReason === 'budget_floor' && !Number.isFinite(budget)
    ? '上游限流保护 (429)'
    : (TRIP_REASON_TEXT[record?.tripReason] ?? '已触发保护');
  // Which hit rate is worth showing: the ping inside *this* window if there is one, otherwise the
  // user's own latest turn. A 0% from yesterday's cold ping must never describe today's conversation.
  const settledAt = Date.parse(record?.settledAt ?? '');
  const lastPingAt = Date.parse(record?.lastPingAt ?? '');
  const pingRate = Number.isFinite(record?.lastHitRate)
    && (!Number.isFinite(settledAt) || (Number.isFinite(lastPingAt) && lastPingAt >= settledAt))
    ? record.lastHitRate
    : null;
  const turnRate = Number.isFinite(record?.turnHitRate) ? record.turnHitRate : null;
  const shownRate = Number.isFinite(pingRate) ? pingRate : turnRate;
  const hitRate = shownRate;
  const hitSource = Number.isFinite(pingRate) ? 'ping' : (Number.isFinite(turnRate) ? 'turn' : null);

  const contextTokens = record?.contextTokens ?? null;
  const aboveGate = Number.isFinite(contextTokens) ? contextTokens >= config.warmMinTokens : false;

  const warmth = warmthOf({ record, state, config, now });
  const remainingMs = record ? Math.max(0, (Date.parse(record.windowEndsAt ?? '') || now) - now) : null;
  const pingAt = parseClock(record?.nextPingAt);
  const nextPingMs = pingAt === null ? null : Math.max(0, pingAt - now);

  // Physical heat: the cache is warm only if the server was touched within its TTL (or the agent is
  // running right now). A 99% hit from four hours ago must never light the card up.
  const ttlMs = Number.isFinite(record?.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
  const responseMs = parseClock(record?.lastResponseAt) ?? 0;
  const settledMs = parseClock(record?.settledAt) ?? 0;
  const touchMs = Math.max(
    parseClock(record?.lastValidPingAt) ?? 0,
    parseClock(record?.lastTouchAt) ?? 0,
    responseMs > 0 ? responseMs : settledMs,
  );
  const sinceTouchMs = touchMs > 0 ? Math.max(0, now - touchMs) : null;
  const running = record?.status === 'CASCADE_RUN_STATUS_RUNNING';
  const waitingOnBackground = !running && record?.waitingOnBackground === true;
  const physicallyHot = record?.awaitingAccountWarm !== true
    && (running || (record?.compactedRecently !== true && sinceTouchMs !== null && sinceTouchMs < ttlMs));

  // "Warming" is a physical claim: it needs an open window, an armed record and no pending warm-up.
  const warming = Boolean(record)
    && record.paused !== true
    && record.awaitingAccountWarm !== true
    && (record.state === 'WARM' || record.state === 'PREHEAT_COMPACT')
    && Number.isFinite(remainingMs) && remainingMs > 0
    && (aboveGate || record.manualWarm === true);

  const pool = poolOf(state, config, now, viewId);

  const customWarmMinutes = Number.isFinite(Number(record?.customWarmMinutes)) && Number(record?.customWarmMinutes) >= 1
    ? Math.min(1440, Math.round(Number(record.customWarmMinutes)))
    : null;
  const effectiveWarm = effectiveWarmMinutes(record, config);

  const hibernatedAboveGate = Boolean(record)
    && record.state === 'HIBERNATING'
    && aboveGate
    && record.compactedRecently !== true;
  const pingFailedInStretch = record?.lastPingOk === false
    && Number.isFinite(lastPingAt)
    && lastPingAt >= touchMs;
  const networkDegraded = warming && (
    state?.network?.offline === true
    || (pingFailedInStretch && (record?.lastPingErrorKind === 'network' || record?.lastPingReason === 'network_offline'))
  );
  const effectiveHibernateReason = hibernatedAboveGate
    ? (record.hibernateReason === 'network_offline'
      || (record.hibernateReason === 'cache_expired_idle' && record.lastPingOk === false
        && (record.lastPingErrorKind === 'network' || record.lastPingReason === 'network_offline'
          || /\bEOF\b|loadCodeAssist|ECONNRESET|ETIMEDOUT/i.test(String(record.lastPingError ?? ''))))
      ? 'network_offline'
      : (record.hibernateReason === 'ping_timeout'
        || (record.hibernateReason === 'cache_expired_idle' && record.lastPingOk === false && record.lastPingReason === 'no_response')
        ? 'ping_timeout'
        : (record.hibernateReason === 'ping_error'
          || (record.hibernateReason === 'cache_expired_idle' && record.lastPingOk === false && record.lastPingReason === 'send_error')
          ? 'ping_error'
          : record.hibernateReason)))
    : record?.hibernateReason;
  const hibernateLabel = record?.compactAt
    ? '已趁热压缩'
    : (HIBERNATE_REASON_TEXT[effectiveHibernateReason] ?? '已休眠存断点');
  const hibernateNotice = effectiveHibernateReason === 'network_offline'
    ? '断网/上游不可达导致续命中断，缓存已冷却休眠（恢复网络后发消息或点下方强制保活）'
    : effectiveHibernateReason === 'ping_timeout'
      ? '上次续命等待超时，缓存已冷却休眠（发消息或点下方强制保活）'
      : effectiveHibernateReason === 'ping_error'
        ? '上次续命调用报错，缓存已冷却休眠（发消息或点下方强制保活）'
        : effectiveHibernateReason === 'cache_expired_idle'
          ? '空闲超缓存寿命已自动休眠（发消息或点下方强制保活）'
          : null;
  const remainingValue = warming
    ? formatCountdown(remainingMs)
    : running
      ? '对话中'
      : record?.paused === true || record?.state === 'TRIPPED'
        ? '已暂停'
        : hibernatedAboveGate
          ? '已休眠'
          : '免保';

  const view = record
    ? {
      cascadeId: record.cascadeId,
      title: record.title || (record.isSideQuestion ? '支线提问' : '未命名会话'),
      isSideQuestion: record.isSideQuestion === true,
      model: modelTextOf({ label, model: record.model }),
      modelLabel: label ? modelTextOf({ label }) : modelTextOf({ model: record.model }),
      modelShort: modelShortOf(label ?? modelTextOf({ model: record.model })),
      modelText: adminManagedQuota
        ? `${modelShortOf(label ?? modelTextOf({ model: record.model }))} · Team 托管配额`
        : `${modelShortOf(label ?? modelTextOf({ model: record.model }))} · 额度 ${budgetText}${quotaDetail}`,
      budgetText,
      contextTokens,
      contextText: formatTokens(contextTokens),
      contextLabel: record.status === 'CASCADE_RUN_STATUS_RUNNING' && aboveGate
        ? '对话运行中（缓存实时热）'
        : waitingOnBackground
          ? (warming ? '后台等待中 · 仅保活' : '后台等待中 · 免保活')
          : record.compactedRecently === true
            ? '已压缩 · 免保活'
            : warming
              ? '已达标 · 保活中'
              : record.paused === true || record.state === 'TRIPPED'
                ? (aboveGate ? '已达标 · 已暂停' : '已暂停')
                : hibernatedAboveGate
                  ? '已达标 · 已休眠'
                  : (Number.isFinite(contextTokens) ? '免保活' : '测量中'),
      compactedRecently: record.compactedRecently === true,
      contextSource: record.contextSource ?? null,
      running,
      waitingOnBackground,
      warming,
      nextPingMs,
      canHotCompact: Boolean(armed && enabled && warming && physicallyHot && !running && !waitingOnBackground
        && record.state !== 'PREHEAT_COMPACT' && !record.compactAt && config.hotCompactEnabled
        && Number.isFinite(contextTokens) && contextTokens >= config.hotCompactMinTokens
        && !(Number.isFinite(budget) && budget < config.minQuotaPercent)),
      paused: record.paused === true,
      manualWarm: record.manualWarm === true,
      state: record.state ?? null,
      hibernateReason: record.hibernateReason ?? null,
      hitRate,
      hitSource,
      hitText: physicallyHot && hitRate !== null ? formatPercent(hitRate, { asFraction: true }) : '—',
      // The big number on the cache card: short, never truncated, and only "hot" when the cache is
      // *physically* warm right now.
      cacheText: physicallyHot
        ? (hitSource && Number.isFinite(hitRate) ? `${formatPercent(hitRate, { asFraction: true })} 命中` : '实时刷热')
        : '已冷却',
      // The countdown lives in the sub-line, where there is room for it.
      cacheSub: physicallyHot
        ? (warming && nextPingMs !== null && nextPingMs > 0
          ? `${formatCountdown(nextPingMs)} 后续命`
          : (Number.isFinite(warmth.ms) && warmth.ms > 0 ? `${warmth.text} 后过期` : ''))
        : (Number.isFinite(hitRate) && hitRate !== null
          ? `上次命中 ${formatPercent(hitRate, { asFraction: true })}`
          : (record.awaitingAccountWarm === true ? '待发言预热' : '')),
      warmthMs: warmth.ms,
      warmthText: warmth.text,
      warmthWarm: physicallyHot && warmth.warm,
      physicallyHot,
      sinceTouchMs,
      cacheTone: physicallyHot ? 'hot' : 'cold',
      remainingMs,
      customWarmMinutes,
      effectiveWarmMinutes: effectiveWarm,
      remainingValue,
      remainingText: warming
        ? formatCountdown(remainingMs)
        : running
          ? (aboveGate ? '回复后自动保活' : '低于门槛')
          : record.paused === true
            ? '已手动暂停'
            : record.state === 'TRIPPED'
              ? tripReasonText
              : hibernatedAboveGate
                ? hibernateLabel
                : '无需保活',
      warmText: warming
        ? `${formatCountdown(remainingMs)} / ${effectiveWarm}分${customWarmMinutes !== null ? '·自定' : ''}`
        : running
          ? (aboveGate ? '回复后自动保活' : '低于门槛')
          : record.paused === true
            ? '已手动暂停'
            : record.state === 'TRIPPED'
              ? tripReasonText
              : hibernatedAboveGate
                ? hibernateLabel
                : (customWarmMinutes !== null ? `本窗 ${customWarmMinutes}分` : '无需保活'),
      progress: warming ? windowProgress({ record, config, now }) : 0,
      tripReason: record.tripReason ?? null,
      tripText: record.tripReason ? tripReasonText : null,
      notice: record.awaitingAccountWarm === true
        ? { kind: 'account', text: '已切换账号 · 待发言预热缓存' }
        : record.contextOverCacheLimit === true
          ? { kind: 'context', text: '上下文已超后端缓存上限（~330K），建议 /compact' }
          : networkDegraded
            ? { kind: 'network', text: '网络/上游暂时不可达，正在等待恢复并自动续命' }
            : waitingOnBackground && warming && Number.isFinite(contextTokens) && contextTokens >= config.hotCompactMinTokens
              ? { kind: 'background', text: '后台进程等待中 · 仅续命保活，待任务完成后再压缩' }
              : hibernatedAboveGate && hibernateNotice
                ? { kind: 'hibernate', text: hibernateNotice }
                : null,
      handoffText: record.handoffFiles ? `已存断点：${record.handoffFiles} 个文件锚点` : '暂无冬眠断点',
    }
    : null;

  const update = normalizeUpdateState(state.update, state.update?.currentVersion ?? CURRENT_VERSION);
  const updateAvailable = Boolean(update.hasUpdate && update.latestVersion && update.dismissedVersion !== update.latestVersion);
  const capsule = capsuleOf({ status, armed, enabled, view, pool, config, update });

  return {
    version: 2,
    pluginVersion: update.currentVersion ?? CURRENT_VERSION,
    at: now,
    armed,
    enabled,
    networkOffline: state?.network?.offline === true,
    status,
    statusText: STATUS_TEXT[status] ?? '待命中',
    viewCascadeId: viewId,
    ui: {
      open: state.ui?.open === true,
      pos: state.ui?.pos ?? null,
      view: state.ui?.view === 'settings' ? 'settings' : 'main',
    },
    view,
    panes: panesOf(state, viewId, now),
    mutations: activeMutationsOf(state, now),
    capsule,
    pool,
    poolLimit: config.maxConcurrentSessions ?? 3,
    config: pickConfig(config),
    learners: pickLearners(state, config),
    handoff: {
      at: record?.handoffAt ?? null,
      clock: formatClock(record?.handoffAt),
      files: record?.handoffFiles ?? 0,
      text: view?.handoffText ?? '暂无冬眠断点',
    },
    update: {
      ...update,
      hasUpdate: updateAvailable,
      dismissed: Boolean(update.hasUpdate && update.dismissedVersion === update.latestVersion),
    },
    audit: pickAudit(audit),
  };
}
