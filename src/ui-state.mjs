/**
 * The one serialization both surfaces render: the Shadow-DOM capsule inside the chat page and the
 * native Aux Pane panel. Pure functions only — no clock, no I/O — so the whole view model is
 * unit-testable and the two surfaces can never disagree.
 *
 * Everything user-facing here is Chinese on purpose: the plugin is used in a Chinese UI, and an
 * internal enum such as `MODEL_PLACEHOLDER_M534` must never reach a screen.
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

export const AUDIT_LABEL = {
  ping: '续命',
  trip: '熔断',
  settle: '就绪',
  user_return: '活跃',
  compact: '压缩',
  hibernate: '冬眠',
  attach: '接入',
  focus: '切换',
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

/** Chinese TTL, as used in the guarded-conversation line: `6.0分`. */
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
  // `M534` is still an internal id — say so instead of showing it.
  return /^[A-Z]{0,3}\d+$/i.test(stripped) || /PLACEHOLDER/i.test(raw) ? '未知模型' : stripped;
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
  return Object.entries(state?.learners ?? {}).map(([model, learner]) => {
    const label = modelTextOf({ label: learner?.label, model });
    const ttlMs = learnerTtlMs(learner, defaultTtlForModel(model, config?.ttlFallbackMs ?? 300000, learner?.label ?? ''));
    return {
      model: label,
      label,
      samples: learner?.samples ?? 0,
      ttlMs,
      ttlText: formatTtlCn(ttlMs),
    };
  });
}

function toNumber(value) {
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}

/** One audit line, translated. Never contains an enum or an English identifier. */
export function summarizeAudit(event) {
  if (!event) return '';
  switch (event.type) {
    case 'ping': {
      const cached = toNumber(event.usage?.cacheReadTokens) ?? 0;
      const fresh = toNumber(event.usage?.inputTokens);
      return `命中 ${formatPercent(event.hitRate, { asFraction: true })} · 缓存 ${formatTokens(cached)} / 新增 ${formatTokens(fresh)}`;
    }
    case 'trip':
      return `剩余额度 ${Number.isFinite(event.quotaPercent) ? `${event.quotaPercent.toFixed(1)}%` : '—'} 低于保护线`;
    case 'settle':
      return `上下文 ${formatTokens(toNumber(event.contextTokens))}`;
    case 'user_return':
      return `恢复对话 · 第 ${event.stepCount ?? '?'} 步`;
    case 'compact':
      return event.ok
        ? `已压缩 · ${event.handoffFiles ?? 0} 个文件锚点`
        : `压缩失败：${TRIP_REASON_TEXT[event.reason] ?? '未知原因'}`;
    case 'hibernate':
      return `已存断点 ${event.handoffFiles ?? 0} 个文件锚点`;
    case 'attach':
      return `上下文 ${formatTokens(toNumber(event.contextTokens))}`;
    default:
      return '';
  }
}

function pickAudit(events = []) {
  return events.slice(-5).map((event) => ({
    at: event?.at ?? null,
    clock: formatClock(event?.at),
    type: event?.type ?? 'unknown',
    label: AUDIT_LABEL[event?.type] ?? '动态',
    summary: summarizeAudit(event),
  }));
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

  const contextTokens = record?.contextTokens ?? null;
  const gateOpen = Number.isFinite(contextTokens) ? contextTokens >= config.warmMinTokens : false;
  const gate = record
    ? {
      open: gateOpen,
      contextText: formatTokens(contextTokens),
      needText: formatTokens(config.warmMinTokens),
      hint: Number.isFinite(contextTokens)
        ? (gateOpen
          ? `上下文 ${formatTokens(contextTokens)}，已超过起跳门槛`
          : `当前 ${formatTokens(contextTokens)}，满 ${formatTokens(config.warmMinTokens)} 自动启动保温`)
        : '正在测量上下文，稍候',
    }
    : null;

  // Gentle, specific notices — never a blind ping and never a scary red banner.
  const notice = record
    ? (record.awaitingAccountWarm === true
      ? { kind: 'account', text: '已切换账号 · 待发言预热缓存' }
      : record.contextOverCacheLimit === true
        ? { kind: 'context', text: '上下文已超后端缓存上限（~330K），建议 /compact' }
        : null)
    : null;

  const modelName = modelTextOf({ label, model: record?.model });
  const ttlMs = record?.ttlMs ?? null;

  return {
    version: 1,
    at: now,
    armed,
    enabled: config.enabled !== false,
    status,
    statusLabel: status,
    statusText: STATUS_TEXT[status] ?? '待命中',
    headline: record?.title || '暂无守护会话',
    pinnedCascadeId: state.pinnedCascadeId ?? null,
    conversation: record
      ? {
        cascadeId: record.cascadeId ?? activeId,
        title: record.title ?? '',
        model: modelTextOf({ label: null, model: record.model }),
        modelLabel: modelName,
        modelText: `${modelName} · 周期 ${formatTtlCn(ttlMs)}`,
        contextTokens,
        contextText: formatTokens(contextTokens),
        hitRate,
        hitText: hitRate === null ? '—' : formatPercent(hitRate, { asFraction: true }),
        budgetPercent: Number.isFinite(budget) ? budget : null,
        budgetText: Number.isFinite(budget) ? formatPercent(budget) : '—',
        pings: record.pings ?? 0,
        state: record.state ?? null,
        tripReason: record.tripReason ?? null,
        tripText: record.tripReason ? (TRIP_REASON_TEXT[record.tripReason] ?? '已触发保护') : null,
        gate,
        notice,
        windowEndsAt: record.windowEndsAt ?? null,
        remainingMs,
        remainingText: formatCountdown(remainingMs),
        nextPingAt: record.nextPingAt ?? null,
        nextPingMs,
        nextPingText: formatCountdown(nextPingMs),
        progress: windowProgress({ record, config, now }),
        ttlMs,
        ttlText: formatTtlCn(ttlMs),
      }
      : null,
    config: pickConfig(config),
    learners: pickLearners(state, config),
    handoff: {
      at: record?.handoffAt ?? null,
      clock: formatClock(record?.handoffAt),
      files: record?.handoffFiles ?? 0,
      text: record?.handoffFiles
        ? `已存断点：${record.handoffFiles} 个文件锚点（${formatClock(record.handoffAt)}）`
        : '暂无冬眠断点',
    },
    audit: pickAudit(audit),
  };
}
