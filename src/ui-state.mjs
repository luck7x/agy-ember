/** Immutable Timestamp-Only UI View-Model for agy-ember v5.2 (`mode: 'pill' | 'full'`, 0 ticking fields). */
import { pluginVersion } from './install.mjs';
import { budgetPercent, modelQuota } from './quota.mjs';
import { defaultTtlForModel, effectiveWarmMinutes, learnerTtlMs, resolveTtlMs } from './ttl.mjs';

const CURRENT_VERSION = pluginVersion();

export const UI_STATUS = { OFF: 'OFF', IDLE: 'IDLE', ACTIVE: 'ACTIVE', WARM: 'WARM', PREHEAT_COMPACT: 'PREHEAT_COMPACT', HIBERNATING: 'HIBERNATING', TRIPPED: 'TRIPPED' };
export const STATUS_TEXT = { OFF: '已关闭', IDLE: '待命中', ACTIVE: '对话中', WARM: '保温中', PREHEAT_COMPACT: '趁热压缩', HIBERNATING: '已冬眠', TRIPPED: '已熔断' };
export const TRIP_REASON_TEXT = { budget_floor: '额度低于地板', cache_miss: '缓存未命中', marginal_cost: '单次扣费过高', no_checkpoint: '压缩未生成断点', compact_error: '压缩出错' };
export const HIBERNATE_REASON_TEXT = { window_closed: '保温到期休眠', cache_expired_idle: '缓存冷却休眠', network_offline: '断网冷却休眠', ping_timeout: '续命超时休眠', ping_error: '续命异常休眠', compact_failed: '压缩未成休眠', manual: '已手动休眠', hibernate: '已手动休眠' };
export const AUDIT_LABEL = { ping: '续命', trip: '熔断', compact: '压缩', hibernate: '冬眠', relay_resume: '自动续跑' };
export const VISIBLE_AUDIT = new Set(Object.keys(AUDIT_LABEL));

const parseClock = (v) => { if (v == null) return null; const p = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(p) ? p : null; };
const toNum = (v) => { const n = typeof v === 'number' ? v : Number.parseFloat(v); return Number.isFinite(n) ? n : null; };

export function formatCountdown(ms) {
  if (!Number.isFinite(ms)) return '--:--';
  const t = Math.max(0, Math.round(ms / 1000)); const p = (v) => String(v).padStart(2, '0');
  const h = Math.floor(t / 3600);
  return h > 0 ? `${h}:${p(Math.floor((t % 3600) / 60))}:${p(t % 60)}` : `${p(Math.floor(t / 60))}:${p(t % 60)}`;
}
export const formatTokens = (t) => (!Number.isFinite(t) ? '—' : t >= 1000000 ? `${(t / 1000000).toFixed(1)}M` : t >= 1000 ? `${Math.round(t / 1000)}K` : String(Math.round(t)));
export const formatPercent = (v, { asFraction = false } = {}) => (Number.isFinite(v) ? `${Math.round(asFraction ? v * 100 : v)}%` : '—');
export const formatTtl = (ms) => (!Number.isFinite(ms) || ms <= 0 ? '—' : ms >= 3600000 ? `${(ms / 3600000).toFixed(1)}h` : ms >= 60000 ? `${(ms / 60000).toFixed(1)}m` : `${Math.round(ms / 1000)}s`);
export const formatTtlCn = (ms) => (!Number.isFinite(ms) || ms <= 0 ? '—' : ms >= 3600000 ? `${(ms / 3600000).toFixed(1)}小时` : ms >= 60000 ? `${(ms / 60000).toFixed(1)}分` : `${Math.round(ms / 1000)}秒`);
export function formatClock(iso) {
  const t = Date.parse(iso ?? ''); if (!Number.isFinite(t)) return '—';
  const d = new Date(t); const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function modelTextOf({ label = null, model = null } = {}) {
  const c = typeof label === 'string' ? label.trim() : ''; if (c) return c;
  const r = String(model ?? '').trim(); if (!r) return '未知模型';
  const s = r.replace(/^MODEL_PLACEHOLDER_/i, '').replace(/_/g, ' ').trim();
  return /^[A-Z]{0,3}\d+$/i.test(s) || /PLACEHOLDER/i.test(r) ? '未知模型' : s;
}

export function modelShortOf(label) {
  const t = String(label ?? '').trim(); if (!t) return '未知模型';
  const strip = (s) => s.replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '').replace(/^Claude\s+/i, '').trim();
  const m = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(t);
  return m ? `${strip(m[1])} ${m[2]}`.replace(/\s+/g, ' ').trim() : strip(t);
}

export function deriveStatus({ config = {}, armed = false, record = null } = {}) {
  if (config.enabled === false || armed === false) return UI_STATUS.OFF;
  if (!record) return UI_STATUS.IDLE;
  return record.state === 'TRIPPED' ? UI_STATUS.TRIPPED : (record.state && UI_STATUS[record.state] ? record.state : UI_STATUS.IDLE);
}

export function summarizeAudit(e) {
  if (!e) return '';
  if (e.type === 'ping') {
    if (e.ok === false) {
      if (e.reason === 'no_response') return '续命等待超时（模型响应慢）';
      if (e.reason === 'user_interrupted') return '对话已恢复，取消本次续命';
      if (e.errorKind === 'network' || e.reason === 'network_offline') return '续命中断（网络或上游不可达）';
      return e.error ? `续命出错：${String(e.error).slice(0, 48)}` : '续命未完成';
    }
    return `命中 ${formatPercent(e.hitRate, { asFraction: true })} · 缓存 ${formatTokens(toNum(e.usage?.cacheReadTokens) ?? 0)} / 新增 ${formatTokens(toNum(e.usage?.inputTokens))}`;
  }
  if (e.type === 'trip') return e.reason === 'budget_floor' ? (Number.isFinite(e.quotaPercent) ? `剩余额度 ${e.quotaPercent.toFixed(1)}% 低于保护线` : '上游限流/额度已达上限') : (TRIP_REASON_TEXT[e.reason] ?? '已触发保护');
  if (e.type === 'compact') return e.ok ? `已压缩 · ${e.handoffFiles ?? 0} 个文件锚点` : `压缩失败：${TRIP_REASON_TEXT[e.reason] ?? '未知原因'}`;
  if (e.type === 'relay_resume') return `长任务自动接力 #${e.autoResumeCount ?? 1} · 已趁热压缩并恢复续跑`;
  if (e.type === 'hibernate') { const p = HIBERNATE_REASON_TEXT[e.reason]; const a = `已存断点 ${e.handoffFiles ?? 0} 个文件锚点`; return p ? `${p} · ${a}` : a; }
  return '';
}

export const pickAudit = (events = []) => events.filter((e) => VISIBLE_AUDIT.has(e?.type)).slice(-5).map((e) => ({ at: e?.at ?? null, clock: formatClock(e?.at), type: e.type, label: AUDIT_LABEL[e.type], summary: summarizeAudit(e) }));
export const sideOf = (i, tot) => (tot === 2 ? (i === 0 ? '左窗' : '右窗') : tot === 3 ? (['左窗', '中窗', '右窗'][i] ?? `第 ${i + 1} 窗`) : `第 ${i + 1} 窗`);

export function paneLabelOf(pane, index, panes, record = null) {
  if (pane?.kind === 'side_question' || record?.isSideQuestion === true) {
    const sides = panes.filter((e) => e?.isSide);
    return sides.length <= 1 ? '支线' : `支线${Math.max(1, sides.findIndex((e) => e.cascadeId === pane?.cascadeId) + 1)}`;
  }
  if (panes.some((e) => e?.isSide)) {
    const tiling = panes.filter((e) => !e?.isSide);
    if (tiling.length === 1) return '主窗';
    const idx = tiling.findIndex((e) => e.cascadeId === pane?.cascadeId);
    if (idx >= 0) return sideOf(idx, tiling.length);
  }
  return sideOf(index, panes.length);
}

export function panesOf(state, viewId, rawPanes = null) {
  const list = Array.isArray(rawPanes) ? rawPanes : (Array.isArray(state?.viewPanes) ? state.viewPanes : []);
  const raw = list.filter((p) => p && typeof p.cascadeId === 'string').map((p) => { const record = state.conversations?.[p.cascadeId] ?? null; return { ...p, record, isSide: p.kind === 'side_question' || record?.isSideQuestion === true }; });
  return raw.map((p, index) => ({
    cascadeId: p.cascadeId, index, kind: p.isSide ? 'side_question' : 'tiling', side: paneLabelOf(p, index, raw, p.record),
    focused: p.cascadeId === viewId || p.focused === true, title: p.record?.title || p.title || (p.isSide ? '支线提问' : '未命名会话'),
    modelShort: modelShortOf(p.record?.modelLabel ?? ''), contextText: formatTokens(p.record?.contextTokens ?? null),
    statusText: p.record?.status === 'CASCADE_RUN_STATUS_RUNNING' ? '对话运行中' : (STATUS_TEXT[p.record?.state] ?? '待命中'),
    running: p.record?.status === 'CASCADE_RUN_STATUS_RUNNING', windowEndsAtMs: parseClock(p.record?.windowEndsAt),
  }));
}

function poolOf(state, config, viewId) {
  const gate = config?.warmMinTokens ?? 120000;
  const rows = [];
  for (const r of Object.values(state?.conversations ?? {})) {
    if (!r || r.paused === true || r.scope === 'subagent') continue;
    const windowEndsAtMs = parseClock(r.windowEndsAt);
    const above = Number.isFinite(r.contextTokens) && r.contextTokens >= gate;
    const running = r.status === 'CASCADE_RUN_STATUS_RUNNING';
    if (!(((r.state === 'WARM' || r.state === 'PREHEAT_COMPACT') && windowEndsAtMs !== null && (above || r.manualWarm === true)) || (running && above))) continue;
    rows.push({
      cascadeId: r.cascadeId, title: r.title || (r.isSideQuestion ? '支线提问' : '未命名会话'), state: r.state,
      contextText: formatTokens(r.contextTokens), windowEndsAtMs,
      hitText: Number.isFinite(r.lastHitRate) ? formatPercent(r.lastHitRate, { asFraction: true }) : '—',
      isView: r.cascadeId === viewId, running,
    });
  }
  return rows.sort((a, b) => (b.isView ? 1 : 0) - (a.isView ? 1 : 0) || (b.windowEndsAtMs ?? 0) - (a.windowEndsAtMs ?? 0));
}

const activeMutationsOf = (state) => Object.values(state?.conversations ?? {})
  .filter((r) => r?.cascadeId && Number.isFinite(parseClock(r.mutationInFlightUntil)))
  .map((r) => ({ cascadeId: r.cascadeId, kind: r.state === 'PREHEAT_COMPACT' ? 'compact' : 'ping', untilMs: parseClock(r.mutationInFlightUntil) }));

export function capsuleOf({ status, armed, enabled, view, poolCount, viewInPool }) {
  const others = Math.max(0, (poolCount ?? 0) - (viewInPool ? 1 : 0));
  const badge = others ? `+${others}` : null;
  if (enabled === false || armed === false) return { kind: 'off', text: '保活已关', tone: 'off', badge: null };
  if (status === UI_STATUS.TRIPPED) {
    const r = view?.tripReason === 'budget_floor' ? (view?.budgetText && view.budgetText !== '—' && view.budgetText !== 'Team 托管' ? `额度 ${view.budgetText}` : '触发限流') : (TRIP_REASON_TEXT[view?.tripReason] ?? '已触发保护');
    return { kind: 'tripped', text: `已暂停 · ${r}`, tone: 'tripped', badge: null };
  }
  if (!view) return { kind: 'idle', text: '暂无会话', tone: 'idle', badge: null };
  if (view.relayStatus === 'compacting' || view.relayStatus === 'resuming') return { kind: 'relay', text: view.relayStatus === 'compacting' ? '接力热压中…' : '自动续跑中…', tone: 'warm', badge };
  if (view.running) return { kind: 'running', text: `对话中 · ${view.contextText}${view.hitText && view.hitText !== '—' ? ` · ${view.hitText}` : ''}`, tone: 'warm', badge };
  if (view.warming) return { kind: 'warm', text: `保温中 · ${view.contextText} · ${view.hitText}`, tone: 'warm', badge, windowEndsAtMs: view.windowEndsAtMs, contextText: view.contextText, hitText: view.hitText };
  if (view.physicallyHot && view.cacheExpiresAtMs) return { kind: 'hot', text: `${view.contextText} · 余温`, tone: 'hot', badge, cacheExpiresAtMs: view.cacheExpiresAtMs, contextText: view.contextText };
  if (others) return { kind: 'bg', text: `${view.contextText} · 后台+${others}`, tone: 'cold', badge: null };
  if (view.paused) return { kind: 'paused', text: `${view.contextText} · 已暂停`, tone: 'cold', badge: null };
  if (view.hibernatedAboveGate) return { kind: 'hibernating', text: `${view.contextText} · 已休眠`, tone: 'cold', badge: null };
  return { kind: 'cold', text: `${view.contextText} · 免保`, tone: 'cold', badge: null };
}

export function buildUiState({ state = {}, config = {}, quota = null, audit = [], anchor = null, viewCascadeId = null, viewPanes = null, mode = 'full', rev = 0 } = {}) {
  const armed = state.armed === true; const enabled = config.enabled !== false;
  const viewId = viewCascadeId ?? state.viewCascadeId ?? state.activeCascadeId ?? null;
  const record = viewId ? state.conversations?.[viewId] ?? null : null;
  const status = deriveStatus({ config, armed, record });

  const mq = modelQuota(quota, record?.model);
  const mb = budgetPercent(quota, record?.model);
  const budget = quota ? mb : (Number.isFinite(mb) ? mb : record?.budgetPercent);
  const label = mq?.label ?? record?.modelLabel ?? null;
  const adminManaged = !Number.isFinite(budget) && (mq?.adminManaged === true || quota?.quotaMode === 'admin_managed');
  const budgetText = adminManaged ? 'Team 托管' : formatPercent(budget);
  const winParts = [Number.isFinite(mq?.fiveHourFraction) ? `5h ${formatPercent(mq.fiveHourFraction, { asFraction: true })}` : null, Number.isFinite(mq?.sevenDayFraction) ? `7天 ${formatPercent(mq.sevenDayFraction, { asFraction: true })}` : null].filter(Boolean);
  const quotaDetail = winParts.length ? ` (${winParts.join(' · ')})` : '';
  const tripReasonText = record?.tripReason === 'budget_floor' && !Number.isFinite(budget) ? '上游限流保护 (429)' : (TRIP_REASON_TEXT[record?.tripReason] ?? '已触发保护');

  const settledAtMs = parseClock(record?.settledAt); const lastPingAtMs = parseClock(record?.lastPingAt);
  const pingRate = Number.isFinite(record?.lastHitRate) && (!Number.isFinite(settledAtMs) || (Number.isFinite(lastPingAtMs) && lastPingAtMs >= settledAtMs)) ? record.lastHitRate : null;
  const turnRate = Number.isFinite(record?.turnHitRate) ? record.turnHitRate : null;
  const hitRate = Number.isFinite(pingRate) ? pingRate : turnRate;
  const hitSource = Number.isFinite(pingRate) ? 'ping' : (Number.isFinite(turnRate) ? 'turn' : null);

  const contextTokens = record?.contextTokens ?? null;
  const aboveGate = Number.isFinite(contextTokens) && contextTokens >= (config.warmMinTokens ?? 120000);
  const ttlMs = Number.isFinite(record?.ttlMs) && record.ttlMs > 0 ? record.ttlMs : resolveTtlMs(state?.learners?.[record?.model] ?? null, record?.model, config.ttlFallbackMs ?? 240000, record?.modelLabel ?? '');
  const respMs = parseClock(record?.lastResponseAt) ?? 0;
  const lastTouchAtMs = Math.max(parseClock(record?.lastValidPingAt) ?? 0, parseClock(record?.lastTouchAt) ?? 0, respMs > 0 ? respMs : (settledAtMs ?? 0), record?.lastPingOk === false ? 0 : (lastPingAtMs ?? 0)) || null;
  const cacheExpiresAtMs = lastTouchAtMs ? lastTouchAtMs + ttlMs : null;
  const windowEndsAtMs = parseClock(record?.windowEndsAt);
  const nextPingAtMs = parseClock(record?.nextPingAt);
  const running = record?.status === 'CASCADE_RUN_STATUS_RUNNING';
  const waitingOnBackground = !running && record?.waitingOnBackground === true;

  const physicallyHot = Boolean(record) && record.awaitingAccountWarm !== true && (running || (record.compactedRecently !== true && record.state !== 'HIBERNATING' && cacheExpiresAtMs !== null));
  const warming = Boolean(record) && record.paused !== true && record.scope !== 'subagent' && record.awaitingAccountWarm !== true && (record.state === 'WARM' || record.state === 'PREHEAT_COMPACT') && windowEndsAtMs !== null && (aboveGate || record.manualWarm === true);
  const hibernatedAboveGate = Boolean(record) && record.state === 'HIBERNATING' && aboveGate && record.compactedRecently !== true;
  const pingFailed = record?.lastPingOk === false && lastPingAtMs !== null && lastTouchAtMs !== null && lastPingAtMs >= lastTouchAtMs;
  const netDeg = warming && (state?.network?.offline === true || (pingFailed && (record?.lastPingErrorKind === 'network' || record?.lastPingReason === 'network_offline')));
  const effHibReason = record?.hibernateReason === 'cache_expired_idle' && record?.lastPingOk === false && record?.lastPingReason === 'no_response' ? 'ping_timeout' : record?.hibernateReason;
  const hibernateLabel = record?.compactAt ? '已趁热压缩' : (HIBERNATE_REASON_TEXT[effHibReason] ?? '已休眠存断点');
  const hibNotice = {
    network_offline: '断网/上游不可达导致续命中断，缓存已冷却休眠（恢复后发消息或点强制保活）',
    ping_timeout: '上次续命等待超时，缓存已冷却休眠',
    ping_error: '上次续命调用报错，缓存已冷却休眠',
    cache_expired_idle: '空闲超缓存寿命已自动休眠',
  }[effHibReason] ?? null;

  const pool = poolOf(state, config, viewId);
  const viewInPool = pool.some((row) => row.isView);
  const scope = record?.scope || (record?.isSideQuestion ? 'side_question' : 'main');
  const canHotCompact = Boolean(armed && enabled && warming && physicallyHot && !running && !waitingOnBackground && record?.state !== 'PREHEAT_COMPACT' && !record?.compactAt && config.hotCompactEnabled && Number.isFinite(contextTokens) && contextTokens >= (config.hotCompactMinTokens ?? 180000) && !(Number.isFinite(budget) && budget < config.minQuotaPercent));

  const mShort = modelShortOf(label ?? modelTextOf({ model: record?.model }));
  const view = record ? {
    cascadeId: record.cascadeId, title: record.title || (record.isSideQuestion ? '支线提问' : '未命名会话'),
    scope, isSideQuestion: scope === 'side_question', parentCascadeId: record.parentCascadeId ?? null,
    model: modelTextOf({ label, model: record.model }), modelLabel: label ? modelTextOf({ label }) : modelTextOf({ model: record.model }),
    modelShort: mShort, modelText: adminManaged ? `${mShort} · Team 托管配额` : `${mShort} · 额度 ${budgetText}${quotaDetail}`,
    budgetText, contextTokens, contextText: formatTokens(contextTokens),
    contextLabel: running && aboveGate ? '对话运行中（缓存实时热）' : waitingOnBackground ? (warming ? '后台等待中 · 仅保活' : '后台等待中 · 免保活') : record.compactedRecently === true ? '已压缩 · 免保活' : warming ? '已达标 · 保活中' : record.paused === true || record.state === 'TRIPPED' ? (aboveGate ? '已达标 · 已暂停' : '已暂停') : hibernatedAboveGate ? '已达标 · 已休眠' : (Number.isFinite(contextTokens) ? '免保活' : '测量中'),
    compactedRecently: record.compactedRecently === true, running, waitingOnBackground, warming, canHotCompact,
    paused: record.paused === true, manualWarm: record.manualWarm === true, state: record.state ?? null,
    hibernatedAboveGate, hibernateLabel, hitRate, hitSource, hitText: physicallyHot && hitRate !== null ? formatPercent(hitRate, { asFraction: true }) : '—',
    physicallyHot, ttlMs, lastTouchAtMs, cacheExpiresAtMs, windowEndsAtMs, nextPingAtMs,
    customWarmMinutes: Number.isFinite(Number(record.customWarmMinutes)) && Number(record.customWarmMinutes) >= 1 ? Math.min(1440, Math.round(Number(record.customWarmMinutes))) : null,
    effectiveWarmMinutes: effectiveWarmMinutes(record, config),
    tripReason: record.tripReason ?? null, tripText: record.tripReason ? tripReasonText : null,
    relayStatus: record.relayStatus ?? null, autoResumeCount: record.autoResumeCount ?? 0, maxAutoResumes: config.maxAutoResumesPerUserTurn ?? 3,
    notice: record.awaitingAccountWarm === true ? { kind: 'account', text: '已切换账号 · 待发言预热缓存' }
      : record.contextOverCacheLimit === true ? { kind: 'context', text: '上下文已超 300K 缓存上限，建议趁热压缩' }
        : netDeg ? { kind: 'network', text: '网络/上游暂时不可达，等待恢复并自动续命' }
          : waitingOnBackground && warming && Number.isFinite(contextTokens) && contextTokens >= (config.hotCompactMinTokens ?? 180000) ? { kind: 'background', text: '后台进程等待中 · 仅保活，待任务完成后再压缩' }
            : hibernatedAboveGate && hibNotice ? { kind: 'hibernate', text: hibNotice } : null,
    handoffText: record.handoffFiles ? `已存断点：${record.handoffFiles} 个文件锚点` : '暂无冬眠断点',
  } : null;

  const capsule = capsuleOf({ status, armed, enabled, view, poolCount: pool.length, viewInPool });
  const panes = panesOf(state, viewId, viewPanes);

  if (mode === 'pill') {
    return {
      version: 5, rev, mode: 'pill', pluginVersion: CURRENT_VERSION, armed, enabled, networkOffline: state?.network?.offline === true,
      status, statusText: STATUS_TEXT[status] ?? '待命中', viewCascadeId: viewId, capsule, panes, mutations: activeMutationsOf(state),
      config: { showCapsule: config.showCapsule !== false, autoRelayEnabled: config.autoRelayEnabled !== false },
      view: view ? { cascadeId: view.cascadeId, scope: view.scope, contextTokens: view.contextTokens, contextText: view.contextText, warming: view.warming, running: view.running, physicallyHot: view.physicallyHot, windowEndsAtMs: view.windowEndsAtMs, cacheExpiresAtMs: view.cacheExpiresAtMs, nextPingAtMs: view.nextPingAtMs, hitText: view.hitText, relayStatus: view.relayStatus } : null,
      anchorSummary: anchor ? { epoch: anchor.epoch ?? 1, hasBlockers: Boolean(anchor.hasBlockers ?? anchor.sections?.hasBlockers), staleCount: anchor.staleCount ?? 0, inheritedFromParent: Boolean(anchor.inheritedFromParent) } : null,
    };
  }

  return {
    version: 5, rev, mode: 'full', pluginVersion: CURRENT_VERSION, armed, enabled, networkOffline: state?.network?.offline === true,
    status, statusText: STATUS_TEXT[status] ?? '待命中', viewCascadeId: viewId, view, anchor, panes,
    mutations: activeMutationsOf(state), capsule, pool, poolLimit: config.maxConcurrentSessions ?? 0,
    config: { enabled: armed && enabled, targetWarmMinutes: config.targetWarmMinutes, warmMinTokens: config.warmMinTokens, hotCompactEnabled: config.hotCompactEnabled, hotCompactMinTokens: config.hotCompactMinTokens, heavyCompactMinTokens: config.heavyCompactMinTokens, autoRelayEnabled: config.autoRelayEnabled !== false, maxAutoResumesPerUserTurn: config.maxAutoResumesPerUserTurn ?? 3, maxConcurrentSessions: config.maxConcurrentSessions, minQuotaPercent: config.minQuotaPercent, costPerPingThreshold: config.costPerPingThreshold, hitRateThreshold: config.hitRateThreshold, showCapsule: config.showCapsule !== false, pingText: config.pingText },
    learners: Object.entries(state?.learners ?? {}).map(([model, l]) => { const lbl = modelTextOf({ label: l?.label, model }); const t = learnerTtlMs(l, defaultTtlForModel(model, config?.ttlFallbackMs ?? 240000, l?.label ?? '')); return { model: lbl, label: lbl, samples: l?.samples ?? 0, ttlMs: t, ttlText: formatTtlCn(t) }; }),
    handoff: { at: record?.handoffAt ?? null, clock: formatClock(record?.handoffAt), files: record?.handoffFiles ?? 0, text: view?.handoffText ?? '暂无冬眠断点' },
    audit: pickAudit(audit),
  };
}
