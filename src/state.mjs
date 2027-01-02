/**
 * v10 CQRS State Store:
 *   - Compact single-line JSON with `configs[sha1]` dedup + hibernating strip (~710 KB -> ~15 KB).
 *   - Sidecar holds state in RAM; writes only on dirty-bit via async libuv threadpool (0 B/h idle).
 *   - Full v1..v9 -> v10 migration + throttled `.bak` self-healing.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

import { DEFAULTS, mergeConfig, normalizeConfig } from './config.mjs';
import { readJsonFile, statePath, writeJsonAtomic, writeJsonAtomicAsync } from './paths.mjs';
import { defaultTtlForModel, maxTtlForModel, minTtlForModel, modelKey, pingIntervalMs, resolveTtlMs } from './ttl.mjs';

export const STATE_VERSION = 10;
export const EMPTY_LEARNER = { warmGapMs: null, coldGapMs: null, samples: 0, label: null, history: [] };
const VALID_TABS = new Set(['overview', 'tombstones', 'goal', 'memory']);

function canonicalStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalStringify(v[k])}`).join(',')}}`;
}

export const hashConfig = (cfg) => (cfg && typeof cfg === 'object' ? crypto.createHash('sha1').update(canonicalStringify(cfg)).digest('hex').slice(0, 12) : null);

export function normalizeCapsulePos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if ((raw.h === 'left' || raw.h === 'right') && Number.isFinite(raw.x) && (raw.v === 'top' || raw.v === 'bottom') && Number.isFinite(raw.y)) {
    return { h: raw.h, x: Math.max(0, Math.round(raw.x)), v: raw.v, y: Math.max(0, Math.round(raw.y)) };
  }
  return Number.isFinite(raw.left) && Number.isFinite(raw.top) ? { left: Math.round(raw.left), top: Math.round(raw.top) } : null;
}

export function normalizeCapsuleUi(raw) {
  const t = raw?.tab === 'warm' ? 'overview' : raw?.tab;
  return { open: raw?.open === true, pos: normalizeCapsulePos(raw?.pos), view: raw?.view === 'settings' ? 'settings' : 'main', expanded: raw?.expanded === true, tab: VALID_TABS.has(t) ? t : 'overview' };
}

export const normalizeNetworkState = (raw) => ({
  offline: raw?.offline === true,
  checkedAt: typeof raw?.checkedAt === 'string' && raw.checkedAt ? raw.checkedAt : null,
  sinceAt: typeof raw?.sinceAt === 'string' && raw.sinceAt ? raw.sinceAt : null,
  error: typeof raw?.error === 'string' && raw.error ? raw.error : null,
});

export function setCapsuleUi(state, patch = {}) {
  const cur = normalizeCapsuleUi(state.ui);
  if (patch.open !== undefined) cur.open = Boolean(patch.open);
  if (patch.pos !== undefined) cur.pos = patch.pos === null ? null : normalizeCapsulePos(patch.pos) ?? cur.pos;
  if (patch.view !== undefined) cur.view = patch.view === 'settings' ? 'settings' : 'main';
  if (patch.expanded !== undefined) cur.expanded = Boolean(patch.expanded);
  if (patch.tab !== undefined) { const t = patch.tab === 'warm' ? 'overview' : patch.tab; if (VALID_TABS.has(t)) cur.tab = t; }
  state.ui = cur;
  return cur;
}

export function defaultState(now = Date.now()) {
  const ts = new Date(now).toISOString();
  return {
    version: STATE_VERSION, createdAt: ts, updatedAt: ts, armed: false, armedAt: null, accountHash: null,
    quotaGroups: null, network: normalizeNetworkState(null), viewCascadeId: null, ui: normalizeCapsuleUi(null),
    config: normalizeConfig(DEFAULTS), learners: {}, activeCascadeId: null, configs: {}, conversations: {},
  };
}

function emptyRecord(cid, now = null) {
  const ts = now === null ? null : new Date(now).toISOString();
  return {
    cascadeId: cid, title: '', cwd: null, scope: 'main', isSideQuestion: false, parentCascadeId: null, model: null, modelLabel: null,
    status: null, ...(ts ? { attachedAt: ts, lastSeenAt: ts } : {}), lastUserInputStepIndex: null, lastUserInputTime: null,
    stepCount: 0, generatorCount: 0, contextTokens: null, maxContextTokens: null, budgetPercent: null,
    modelRemainingFraction: null, windowEndsAt: null, expiringAt: null, pingIntervalMs: null, ttlMs: null,
    nextPingAt: null, pings: 0, validPingsInWindow: 0, coldPingsInWindow: 0, consecutiveCacheMisses: 0,
    lastPingAt: null, lastValidPingAt: null, lastHitRate: null, turnHitRate: null, lastTouchAt: null,
    pendingQuotaCheck: null, requestTemplate: null, lastGapMs: null, state: 'ACTIVE', tripReason: null,
    dirtyTail: 0, activityPending: false, awaitingAccountWarm: false, contextOverCacheLimit: false,
    settledAt: null, lastResponseAt: null, turnGapMs: null, lastCheckpointIdx: null, lastRecoveryCheckpointIdx: null, contextSource: null,
    compactedRecently: false, paused: false, manualWarm: false, handoffAt: null, handoffFiles: 0,
    compactAt: null, compactFailedAtStepIndex: null, mutationInFlightUntil: null, lastPingStepIndex: null,
    waitingOnBackground: false, backgroundTaskCount: 0, lastBackgroundActiveAt: null,
    injectedAtStepIndex: null, injectedAt: null, autoResumeCount: 0, lastRelayInputStepIndex: null,
    relayWarnedCycle: null, softWarnedCycle: null, warnedTier: null, warnedUserTurnId: null,
    lastConsumedRelayAnchorSig: null, lastRealUserInputAtMs: null, lastRealUserInputCheckpoint: null, relayStatus: null, pendingWatermarkClearCp: null, recoveryEpoch: 0,
    lastClientSendAt: null, lastUserRevertAt: null, unansweredUserTurn: false,
  };
}

const DEFAULT_RECORD = emptyRecord('');

function hydrateConfigs(state) {
  const dict = state.configs && typeof state.configs === 'object' ? state.configs : {};
  for (const r of Object.values(state.conversations ?? {})) {
    if (!r || typeof r !== 'object') continue;
    if (!r.cascadeConfig && r.configHash && dict[r.configHash]) r.cascadeConfig = dict[r.configHash];
    if (r.requestTemplate && typeof r.requestTemplate === 'object') {
      const cfg = r.requestTemplate.cascadeConfig ?? (r.requestTemplate.configHash ? dict[r.requestTemplate.configHash] : null) ?? r.cascadeConfig;
      if (cfg) r.requestTemplate = { ...r.requestTemplate, cascadeConfig: cfg };
    }
  }
}

export function packStateForDisk(state, { activeViewIds = null, now = Date.now() } = {}) {
  const viewed = activeViewIds instanceof Set ? activeViewIds : new Set([state?.viewCascadeId, ...(Array.isArray(activeViewIds) ? activeViewIds : [])].filter(Boolean));
  const configs = {}; const conversations = {};
  for (const [cid, record] of Object.entries(state?.conversations ?? {})) {
    if (!record || typeof record !== 'object') continue;
    const copy = { ...record };
    delete copy.handoffMessage; delete copy.manualCompactInflight; delete copy.pendingRecovery; delete copy.activeRelayTicketKey; delete copy.pendingEpochFence;
    const endMs = Date.parse(copy.windowEndsAt ?? '');
    const seenMs = Date.parse(copy.lastSeenAt ?? copy.attachedAt ?? '');
    const isStaleCold = !viewed.has(cid) && copy.status !== 'CASCADE_RUN_STATUS_RUNNING' && copy.state !== 'PREHEAT_COMPACT' && (
      copy.state === 'HIBERNATING'
      || (copy.state === 'WARM' && Number.isFinite(endMs) && endMs < now)
      || (copy.state === 'ACTIVE' && Number.isFinite(seenMs) && (now - seenMs) > 1800000)
    );
    if (isStaleCold) {
      delete copy.cascadeConfig; delete copy.configHash; copy.requestTemplate = null;
    } else {
      const cfg = copy.cascadeConfig ?? copy.requestTemplate?.cascadeConfig ?? null;
      if (cfg && typeof cfg === 'object') { const h = hashConfig(cfg); if (h) { configs[h] = cfg; copy.configHash = h; } }
      delete copy.cascadeConfig;
      if (copy.requestTemplate && typeof copy.requestTemplate === 'object') {
        const { cascadeConfig: tplCfg, ...rest } = copy.requestTemplate;
        const th = tplCfg && typeof tplCfg === 'object' ? hashConfig(tplCfg) : copy.configHash ?? null;
        if (th && tplCfg) configs[th] = tplCfg;
        copy.requestTemplate = th && th !== copy.configHash ? { ...rest, configHash: th } : rest;
      }
    }
    if (copy.attachedAt && copy.attachedAt === copy.lastSeenAt) delete copy.attachedAt;
    for (const [k, v] of Object.entries(copy)) {
      if (k === 'cascadeId' || k === 'state') continue;
      if (v === null || v === undefined || v === '') { delete copy[k]; continue; }
      if ((typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string')
        && Object.prototype.hasOwnProperty.call(DEFAULT_RECORD, k) && v === DEFAULT_RECORD[k]) {
        delete copy[k];
      }
    }
    conversations[cid] = copy;
  }
  const out = { ...state, version: STATE_VERSION, configs, conversations };
  delete out.update; delete out.viewPanes;
  return out;
}

export function normalizeState(raw, now = Date.now()) {
  const base = defaultState(now);
  if (!raw || typeof raw !== 'object') return base;
  const rawVer = Number(raw.version ?? 1);
  const rawCfg = { ...(raw.config ?? {}) };
  if (rawVer < 2 && rawCfg.maxConcurrentSessions === 1) rawCfg.maxConcurrentSessions = 0;
  if (rawVer === 2 && rawCfg.maxConcurrentSessions === 3) rawCfg.maxConcurrentSessions = 0;
  if (rawVer < 8 && Number(rawCfg.pingSettleTimeoutMs) === 60000) rawCfg.pingSettleTimeoutMs = DEFAULTS.pingSettleTimeoutMs;
  if (rawVer < 10 && Number(rawCfg.heavyCompactMinTokens) >= 300000) rawCfg.heavyCompactMinTokens = DEFAULTS.heavyCompactMinTokens;

  const state = {
    ...base, ...raw, version: STATE_VERSION, network: normalizeNetworkState(raw.network), ui: normalizeCapsuleUi(raw.ui),
    config: mergeConfig(base.config, rawCfg), learners: { ...(raw.learners ?? {}) }, configs: { ...(raw.configs ?? {}) }, conversations: { ...(raw.conversations ?? {}) },
  };
  delete state.pinnedCascadeId; delete state.update;
  if (raw.learner && typeof raw.learner === 'object') state.learner = { ...EMPTY_LEARNER, ...raw.learner };

  const ratio = state.config.pingIntervalRatio ?? 0.85;
  const fallbackTtl = state.config.ttlFallbackMs ?? 240000;
  for (const [key, b] of Object.entries(state.learners)) {
    if (!b || typeof b !== 'object') continue;
    const label = b.label ?? '';
    const min = minTtlForModel(key, label); const max = maxTtlForModel(key, label);
    const seed = defaultTtlForModel(key, fallbackTtl, label);
    if (Number.isFinite(b.warmGapMs) && b.warmGapMs > max) b.warmGapMs = max;
    if (Number.isFinite(b.coldGapMs) && b.coldGapMs > max) b.coldGapMs = max;
    if (Number.isFinite(b.ttlMs) && b.ttlMs > max) b.ttlMs = max;
    if (rawVer < 4) b.ttlMs = seed;
    if (rawVer < 9 && Number.isFinite(b.ttlMs) && b.ttlMs < min) {
      b.ttlMs = seed;
      if (Number.isFinite(b.coldGapMs) && b.coldGapMs < min) b.coldGapMs = null;
      b.history = [];
    }
    if (!Array.isArray(b.history)) b.history = [];
  }

  for (const [cid, record] of Object.entries(state.conversations)) {
    if (!record || typeof record !== 'object') continue;
    const m = { ...emptyRecord(cid), ...record };
    delete m.pinnedCascadeId; delete m.handoffMessage;
    if (!m.attachedAt && m.lastSeenAt) m.attachedAt = m.lastSeenAt;
    if (!record.scope) m.scope = m.isSideQuestion ? 'side_question' : 'main';
    if (rawVer < 9 && m.cascadeConfigStale === undefined) m.cascadeConfigStale = true;
    const endMs = Date.parse(m.windowEndsAt ?? '');
    if (rawVer < 6 && m.state === 'TRIPPED' && m.tripReason === 'marginal_cost') {
      m.state = Number.isFinite(endMs) && endMs > now ? 'WARM' : 'HIBERNATING';
      m.tripReason = null; m.pendingQuotaCheck = null;
    }
    if (rawVer < 5 && m.state === 'WARM' && Number.isFinite(endMs) && endMs <= now) {
      m.state = 'HIBERNATING'; m.nextPingAt = null;
    } else if (rawVer < 9 && m.state === 'WARM' && m.model) {
      const ttl = resolveTtlMs(state.learners[modelKey(m.model)] ?? null, m.model, fallbackTtl, m.modelLabel ?? '');
      const interval = pingIntervalMs(ttl, ratio);
      m.ttlMs = ttl; m.pingIntervalMs = interval;
      if (rawVer < 4) {
        const anchor = Math.max(Date.parse(m.lastValidPingAt ?? '') || 0, Date.parse(m.lastResponseAt ?? '') || 0, Date.parse(m.settledAt ?? '') || 0);
        if (anchor > 0) m.nextPingAt = new Date(anchor + interval).toISOString();
      }
    }
    state.conversations[cid] = m;
  }
  hydrateConfigs(state);
  return state;
}

export const learnerFor = (state, model) => ({ ...EMPTY_LEARNER, ...(state.learners?.[modelKey(model)] ?? state.learner ?? {}) });
export function setLearner(state, model, learner) { state.learners = state.learners ?? {}; state.learners[modelKey(model)] = { ...EMPTY_LEARNER, ...learner }; return state.learners[modelKey(model)]; }
export const listLearners = (state) => Object.entries(state.learners ?? {}).map(([model, l]) => ({ model, ...EMPTY_LEARNER, ...l }));

export class StateReadError extends Error {
  constructor(message, { file, cause, status } = {}) {
    super(message); this.name = 'StateReadError'; this.file = file; this.status = status; if (cause) this.cause = cause;
  }
}

export function loadState(file = statePath(), now = Date.now(), { strict = false } = {}) {
  const primary = readJsonFile(file);
  if (primary.status === 'ok' && primary.data && typeof primary.data === 'object') return normalizeState(primary.data, now);
  const backup = readJsonFile(`${file}.bak`);
  if (backup.status === 'ok' && backup.data && typeof backup.data === 'object') return normalizeState(backup.data, now);
  if (primary.status === 'missing') return defaultState(now);
  if (strict) throw new StateReadError(`refusing to reset state from ${primary.status} file ${file}: ${primary.error?.message ?? 'unreadable'}`, { file, cause: primary.error, status: primary.status });
  return defaultState(now);
}

export function saveState(state, file = statePath(), now = Date.now(), { activeViewIds = null } = {}) {
  state.updatedAt = new Date(now).toISOString();
  const packed = packStateForDisk(state, { activeViewIds, now });
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, `${file}.bak`); } catch { /* best-effort */ } }
  writeJsonAtomic(file, packed, { compact: true });
  return state;
}

export function createStateStore({
  file = statePath(), debounceMs = 1500, backupIntervalMs = 60000,
  getActiveViewIds = () => null, onChange = () => {}, writeImpl = writeJsonAtomicAsync,
} = {}) {
  let state = loadState(file, Date.now(), { strict: true });
  let revision = 1;
  let dirtyGen = 0;
  let flushedGen = 0;
  let inflightWrites = 0;
  let flushTimer = null;
  let writeChain = Promise.resolve();
  let lastMtime = 0;
  let lastSize = 0;
  let lastBakAt = 0;
  let closed = false;
  const stamp = () => { try { const s = fs.statSync(file); lastMtime = Math.trunc(s.mtimeMs); lastSize = s.size; } catch { /* ignore */ } };
  stamp();

  const schedule = (delayMs = debounceMs) => {
    if (closed || flushTimer) return;
    flushTimer = setTimeout(() => { flushTimer = null; writeChain = writeChain.then(doFlush).catch(() => {}); }, delayMs);
    flushTimer.unref?.();
  };

  const doFlush = async () => {
    if (dirtyGen <= flushedGen) return false;
    const targetGen = dirtyGen;
    state.updatedAt = new Date().toISOString();
    const packed = packStateForDisk(state, { activeViewIds: getActiveViewIds() });
    inflightWrites += 1;
    try {
      await writeImpl(file, packed, { compact: true });
      flushedGen = Math.max(flushedGen, targetGen);
      stamp();
      if (!closed && Date.now() - lastBakAt >= backupIntervalMs) {
        lastBakAt = Date.now();
        await fs.promises.copyFile(file, `${file}.bak`).catch(() => {});
      }
      return true;
    } catch (err) {
      if (!closed) schedule(Math.max(100, debounceMs));
      throw err;
    } finally {
      inflightWrites = Math.max(0, inflightWrites - 1);
      if (!closed && dirtyGen > flushedGen && !flushTimer) schedule(debounceMs);
    }
  };

  return {
    get state() { return state; },
    get revision() { return revision; },
    get dirty() { return dirtyGen > flushedGen; },
    get inflightWrites() { return inflightWrites; },
    markDirty({ immediate = false } = {}) {
      revision += 1;
      dirtyGen += 1;
      onChange(revision);
      if (immediate) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        const p = writeChain.then(doFlush);
        writeChain = p.catch(() => {});
        return writeChain;
      }
      schedule();
      return null;
    },
    async flushNow() {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      const p = writeChain.then(doFlush);
      writeChain = p.catch(() => {});
      return p;
    },
    reloadIfExternal() {
      if (inflightWrites > 0 || dirtyGen > flushedGen) return false;
      try {
        const s = fs.statSync(file); const mt = Math.trunc(s.mtimeMs);
        if (mt === lastMtime && s.size === lastSize) return false;
        state = loadState(file, Date.now(), { strict: true });
        lastMtime = mt; lastSize = s.size; flushedGen = dirtyGen; revision += 1; onChange(revision);
        return true;
      } catch { return false; }
    },
    async close() {
      closed = true;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      await writeChain.catch(() => {});
      if (dirtyGen > flushedGen) {
        state.updatedAt = new Date().toISOString();
        const packed = packStateForDisk(state, { activeViewIds: getActiveViewIds() });
        try {
          if (fs.existsSync(file)) await fs.promises.copyFile(file, `${file}.bak`).catch(() => {});
          await writeJsonAtomicAsync(file, packed, { compact: true });
          flushedGen = dirtyGen;
          stamp();
        } catch {
          try { saveState(state, file, Date.now(), { activeViewIds: getActiveViewIds() }); flushedGen = dirtyGen; stamp(); } catch { /* ignore */ }
        }
      }
    },
  };
}

export function getConversation(state, cascadeId, now = Date.now()) {
  if (!state.conversations[cascadeId]) state.conversations[cascadeId] = emptyRecord(cascadeId, now);
  return state.conversations[cascadeId];
}
export function updateConversation(state, cascadeId, patch, now = Date.now()) {
  return Object.assign(getConversation(state, cascadeId, now), patch, { lastSeenAt: new Date(now).toISOString() });
}
export function recordInjection(state, cascadeId, stepIndex, now = Date.now()) {
  const r = getConversation(state, cascadeId, now);
  if (r.injectedAtStepIndex !== null && r.injectedAtStepIndex !== undefined) return false;
  r.injectedAtStepIndex = stepIndex ?? 0; r.injectedAt = new Date(now).toISOString();
  return true;
}
export const wasInjected = (state, cid) => { const r = state.conversations?.[cid]; return Boolean(r) && r.injectedAtStepIndex !== null && r.injectedAtStepIndex !== undefined; };
export function setConfig(state, patch) { state.config = mergeConfig(state.config, patch); return state.config; }
export function setActive(state, cid) { state.activeCascadeId = cid; return state; }
export function arm(state, now = Date.now()) { state.armed = true; state.armedAt = new Date(now).toISOString(); return state; }
export function disarm(state) { state.armed = false; return state; }
export const isArmed = (state) => state?.armed === true;
export function pruneState(state, { now = Date.now(), maxAgeDays = DEFAULTS.stateMaxAgeDays } = {}) {
  const cutoff = now - maxAgeDays * 86400000; let removed = 0;
  for (const [cid, r] of Object.entries(state.conversations ?? {})) {
    const seen = Date.parse(r?.lastSeenAt ?? r?.attachedAt ?? '');
    if (Number.isFinite(seen) && seen < cutoff) { delete state.conversations[cid]; removed += 1; }
  }
  if (state.activeCascadeId && !state.conversations[state.activeCascadeId]) state.activeCascadeId = null;
  return removed;
}
export const listConversations = (state) => Object.values(state.conversations ?? {});
