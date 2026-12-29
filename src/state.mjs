/**
 * One JSON file holds everything that must survive a restart:
 * the config overrides, the TTL learner, per-conversation windows, the handoff
 * pointer, and — most importantly — the "systemMessage was already injected here"
 * ledger. Injection happens exactly once per conversation; a second injection would
 * rewrite the cache prefix and defeat the whole plugin.
 *
 * All writes go through paths.writeJsonAtomic (tmp file + rename), so a crash can
 * never leave a truncated state.json behind.
 */

import { DEFAULTS, mergeConfig, normalizeConfig } from './config.mjs';
import { defaultTtlForModel, maxTtlForModel, minTtlForModel, modelKey, pingIntervalMs, resolveTtlMs } from './ttl.mjs';
import { readJsonFile, writeJsonAtomic, statePath } from './paths.mjs';
import { normalizeUpdateState } from './update.mjs';

export const STATE_VERSION = 9;

function parseTime(value) {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export const EMPTY_LEARNER = { warmGapMs: null, coldGapMs: null, samples: 0, label: null, history: [] };

export function normalizeCapsulePos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if ((raw.h === 'left' || raw.h === 'right') && Number.isFinite(raw.x)
    && (raw.v === 'top' || raw.v === 'bottom') && Number.isFinite(raw.y)) {
    return { h: raw.h, x: Math.max(0, Math.round(raw.x)), v: raw.v, y: Math.max(0, Math.round(raw.y)) };
  }
  if (Number.isFinite(raw.left) && Number.isFinite(raw.top)) {
    return { left: Math.round(raw.left), top: Math.round(raw.top) };
  }
  return null;
}

export function normalizeCapsuleUi(raw) {
  return {
    open: raw?.open === true,
    pos: normalizeCapsulePos(raw?.pos),
    view: raw?.view === 'settings' ? 'settings' : 'main',
  };
}

export function normalizeNetworkState(raw) {
  return {
    offline: raw?.offline === true,
    checkedAt: typeof raw?.checkedAt === 'string' && raw.checkedAt ? raw.checkedAt : null,
    sinceAt: typeof raw?.sinceAt === 'string' && raw.sinceAt ? raw.sinceAt : null,
    error: typeof raw?.error === 'string' && raw.error ? raw.error : null,
  };
}

export function setCapsuleUi(state, patch = {}) {
  const current = normalizeCapsuleUi(state.ui);
  if (patch.open !== undefined) current.open = Boolean(patch.open);
  if (patch.pos !== undefined) current.pos = patch.pos === null ? null : normalizeCapsulePos(patch.pos) ?? current.pos;
  if (patch.view !== undefined) current.view = patch.view === 'settings' ? 'settings' : 'main';
  state.ui = current;
  return current;
}

export function defaultState(now = Date.now()) {
  return {
    version: STATE_VERSION,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    // Nothing spends money until a human arms it. Installing a plugin must never be
    // enough on its own: Antigravity launches the sidecar the moment the directory
    // exists, and an unarmed ember does no LS work at all.
    armed: false,
    armedAt: null,
    accountHash: null,
    quotaGroups: null,
    network: normalizeNetworkState(null),
    viewCascadeId: null,
    ui: normalizeCapsuleUi(null),
    config: normalizeConfig(DEFAULTS),
    // One TTL learner per model: a Carbon bucket must never drag a Neon bucket down.
    learners: {},
    activeCascadeId: null,
    update: normalizeUpdateState(null),
    conversations: {},
  };
}

export function normalizeState(raw, now = Date.now()) {
  const base = defaultState(now);
  if (!raw || typeof raw !== 'object') return base;
  const state = {
    ...base,
    ...raw,
    version: STATE_VERSION,
    network: normalizeNetworkState(raw.network),
    ui: normalizeCapsuleUi(raw.ui),
    config: mergeConfig(base.config, raw.config ?? {}),
    update: normalizeUpdateState(raw.update ?? null),
    learners: { ...(raw.learners ?? {}) },
    conversations: { ...(raw.conversations ?? {}) },
  };
  // v2.0.0 dropped the pin: it froze the guarded conversation on the first one ever seen.
  delete state.pinnedCascadeId;
  for (const record of Object.values(state.conversations)) {
    if (record && typeof record === 'object') delete record.pinnedCascadeId;
  }
  // v1 stored `maxConcurrentSessions: 1` as its default; v2 raised it to 3; v3 means "no limit".
  // A stored 1 or 3 is one of those defaults, not a decision, so both become 0 (unlimited).
  if ((raw.version ?? 1) < 3 && [1, 3].includes(state.config.maxConcurrentSessions)) {
    state.config.maxConcurrentSessions = base.config.maxConcurrentSessions;
  }
  // Pre-v2 state had a single global learner. Keep reading it as a fallback bucket
  // instead of throwing the observations away.
  if (raw.learner && typeof raw.learner === 'object') {
    state.learner = { ...EMPTY_LEARNER, ...raw.learner };
  }

  // v5: measured 2026-12-11 — the implicit cache dies between 153 s and 216 s (audit lines 469/483),
  // so the 360 s buckets from v4 are too aggressive; and conversations whose window closed hours ago
  // were still sitting in WARM (the "保活中 / 00:00" zombie).
  if ((raw.version ?? 1) < 5) {
    for (const [key, bucket] of Object.entries(state.learners ?? {})) {
      if (!bucket || typeof bucket !== 'object') continue;
      const label = bucket.label ?? '';
      const max = maxTtlForModel(key, label);
      const seed = defaultTtlForModel(key, state.config?.ttlFallbackMs ?? 240000, label);
      bucket.ttlMs = Math.min(Math.max(Number.isFinite(bucket.ttlMs) ? bucket.ttlMs : seed, 60000), max);
      if (Number.isFinite(bucket.warmGapMs)) bucket.warmGapMs = Math.min(bucket.warmGapMs, max);
      if (Number.isFinite(bucket.coldGapMs)) bucket.coldGapMs = Math.min(bucket.coldGapMs, max);
      if (bucket.warmGapMs !== null && bucket.warmGapMs !== undefined && bucket.warmGapMs > max) bucket.warmGapMs = max;
    }
    const ratio = state.config?.pingIntervalRatio ?? 0.85;
    const fallbackTtl = state.config?.ttlFallbackMs ?? 240000;
    for (const record of Object.values(state.conversations ?? {})) {
      if (!record || typeof record !== 'object') continue;
      const windowEnd = parseTime(record.windowEndsAt);
      const expired = windowEnd !== null && windowEnd <= now;
      const bucket = state.learners?.[modelKey(record.model)] ?? null;
      const ttl = resolveTtlMs(bucket, record.model, fallbackTtl, record.modelLabel ?? '');
      record.ttlMs = ttl;
      record.pingIntervalMs = pingIntervalMs(ttl, ratio);
      if (record.state === 'WARM' && expired) {
        // A zombie: the window closed long ago but it was still marked warm.
        record.state = 'HIBERNATING';
        record.nextPingAt = null;
        continue;
      }
      if (record.state === 'WARM') {
        const anchor = Math.max(parseTime(record.settledAt) ?? 0, parseTime(record.lastResponseAt) ?? 0) || now;
        record.nextPingAt = new Date(anchor + record.pingIntervalMs).toISOString();
      }
    }
  }
  if ((raw.version ?? 1) < 6) {
    for (const record of Object.values(state.conversations)) {
      if (!record || typeof record !== 'object') continue;
      record.pendingQuotaCheck = null;
      if (record.state !== 'TRIPPED' || record.tripReason !== 'marginal_cost') continue;
      record.state = (parseTime(record.windowEndsAt) ?? 0) > now ? 'WARM' : 'HIBERNATING';
      record.tripReason = null;
      if (record.state === 'HIBERNATING') record.nextPingAt = null;
    }
  }
  // v7: stochastic implicit-cache learner + new Neon safe ceiling (190 s). Clamp oversized buckets
  // and recover any Neon learner that was panic-collapsed below its safe starting plateau (165 s)
  // by an isolated single-sample cluster eviction.
  if ((raw.version ?? 1) < 7) {
    for (const [key, bucket] of Object.entries(state.learners ?? {})) {
      if (!bucket || typeof bucket !== 'object') continue;
      const label = bucket.label ?? '';
      const max = maxTtlForModel(key, label);
      const seed = defaultTtlForModel(key, state.config?.ttlFallbackMs ?? 240000, label);
      if (Number.isFinite(bucket.ttlMs)) {
        bucket.ttlMs = Math.min(bucket.ttlMs, max);
        if (label.toLowerCase().includes('neon') && bucket.ttlMs < seed && !Array.isArray(bucket.history)) {
          bucket.ttlMs = seed;
          bucket.coldGapMs = null;
        }
      }
      if (!Array.isArray(bucket.history)) bucket.history = [];
    }
  }
  // v8: raise legacy 60 s ping settle timeout to 120 s so high-load TTFT spikes (60–96 s)
  // do not abort live in-flight pings and cascade into cache_expired_idle.
  if ((raw.version ?? 1) < 8 && state.config.pingSettleTimeoutMs === 60000) {
    state.config.pingSettleTimeoutMs = base.config.pingSettleTimeoutMs;
  }
  // v9: recover multi-replica-crushed learner buckets trapped below the realistic per-model floor
  // (e.g. Neon stuck at 60 s / 51 s ping interval), and mark saved cascadeConfigs stale so the next
  // refresh pulls the live FULL userConfig after client/plugin updates.
  if ((raw.version ?? 1) < 9) {
    const ratio = state.config?.pingIntervalRatio ?? 0.85;
    const fallbackTtl = state.config?.ttlFallbackMs ?? 240000;
    for (const [key, bucket] of Object.entries(state.learners ?? {})) {
      if (!bucket || typeof bucket !== 'object') continue;
      const label = bucket.label ?? '';
      const min = minTtlForModel(key, label);
      const seed = defaultTtlForModel(key, fallbackTtl, label);
      if (Number.isFinite(bucket.ttlMs) && bucket.ttlMs < min) {
        bucket.ttlMs = seed;
        if (Number.isFinite(bucket.coldGapMs) && bucket.coldGapMs < min) bucket.coldGapMs = null;
        bucket.history = [];
      }
    }
    for (const record of Object.values(state.conversations ?? {})) {
      if (!record || typeof record !== 'object') continue;
      record.cascadeConfigStale = true;
      if (record.state === 'WARM' && record.model) {
        const bucket = state.learners?.[modelKey(record.model)] ?? null;
        const ttl = resolveTtlMs(bucket, record.model, fallbackTtl, record.modelLabel ?? '');
        record.ttlMs = ttl;
        record.pingIntervalMs = pingIntervalMs(ttl, ratio);
      }
    }
  }
  return state;
}

/** The learner for one model bucket, falling back to the legacy global bucket. */
export function learnerFor(state, model) {
  const key = modelKey(model);
  const bucket = state.learners?.[key];
  if (bucket) return { ...EMPTY_LEARNER, ...bucket };
  return { ...EMPTY_LEARNER, ...(state.learner ?? {}) };
}

export function setLearner(state, model, learner) {
  state.learners = state.learners ?? {};
  state.learners[modelKey(model)] = { ...EMPTY_LEARNER, ...learner };
  return state.learners[modelKey(model)];
}

export function listLearners(state) {
  return Object.entries(state.learners ?? {}).map(([model, learner]) => ({ model, ...EMPTY_LEARNER, ...learner }));
}

export class StateReadError extends Error {
  constructor(message, { file, cause, status } = {}) {
    super(message);
    this.name = 'StateReadError';
    this.file = file;
    this.status = status;
    if (cause) this.cause = cause;
  }
}

/**
 * Load persisted state with automatic last-known-good `.bak` recovery.
 *
 * When `strict: true` (required for every write path), an unreadable or corrupt `state.json`
 * without a valid `.bak` THROWS `StateReadError` instead of fabricating `defaultState()` — so a
 * transient Windows file lock or crash can never wipe `armed: true`, user config, or TTL learners.
 */
export function loadState(file = statePath(), now = Date.now(), { strict = false } = {}) {
  const primary = readJsonFile(file);
  if (primary.status === 'ok' && primary.data && typeof primary.data === 'object') {
    return normalizeState(primary.data, now);
  }

  // Primary is missing, locked, or corrupt — attempt automatic recovery from `${file}.bak`.
  const backup = readJsonFile(`${file}.bak`);
  if (backup.status === 'ok' && backup.data && typeof backup.data === 'object') {
    return normalizeState(backup.data, now);
  }

  if (primary.status === 'missing') {
    return defaultState(now);
  }

  if (strict) {
    throw new StateReadError(
      `refusing to reset state from ${primary.status} file ${file}: ${primary.error?.message ?? 'unreadable'}`,
      { file, cause: primary.error, status: primary.status },
    );
  }
  return defaultState(now);
}

/**
 * Preserve one-shot `PreInvocation` injection markers written concurrently by the hook process
 * while an async sidecar `tick()` was holding an older in-memory snapshot of the same handoff cycle.
 */
export function mergeConcurrentHookState(state, diskData) {
  if (!state?.conversations || !diskData?.conversations) return state;
  for (const [cascadeId, diskRecord] of Object.entries(diskData.conversations)) {
    const memRecord = state.conversations[cascadeId];
    if (!memRecord || !diskRecord || typeof diskRecord !== 'object') continue;
    const sameCycle = Boolean(memRecord.handoffAt) && memRecord.handoffAt === diskRecord.handoffAt;
    const memUninjected = memRecord.injectedAtStepIndex === null || memRecord.injectedAtStepIndex === undefined;
    const diskInjected = diskRecord.injectedAtStepIndex !== null && diskRecord.injectedAtStepIndex !== undefined;
    if (sameCycle && memUninjected && diskInjected) {
      memRecord.injectedAtStepIndex = diskRecord.injectedAtStepIndex;
      memRecord.injectedAt = diskRecord.injectedAt ?? memRecord.injectedAt ?? null;
    }
  }
  return state;
}

export function saveState(state, file = statePath(), now = Date.now()) {
  const existing = readJsonFile(file, { retryDelays: [5, 15] });
  if (existing.status === 'ok' && existing.data && typeof existing.data === 'object') {
    mergeConcurrentHookState(state, existing.data);
  }
  state.updatedAt = new Date(now).toISOString();
  writeJsonAtomic(file, state, { backup: true });
  return state;
}

export function getConversation(state, cascadeId, now = Date.now()) {
  const existing = state.conversations[cascadeId];
  if (existing) return existing;
  const created = {
    cascadeId,
    title: '',
    isSideQuestion: false,
    parentCascadeId: null,
    model: null,
    modelLabel: null,
    status: null,
    attachedAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    lastUserInputStepIndex: null,
    lastUserInputTime: null,
    stepCount: 0,
    generatorCount: 0,
    contextTokens: null,
    maxContextTokens: null,
    budgetPercent: null,
    modelRemainingFraction: null,
    windowEndsAt: null,
    expiringAt: null,
    pingIntervalMs: null,
    ttlMs: null,
    nextPingAt: null,
    pings: 0,
    validPingsInWindow: 0,
    coldPingsInWindow: 0,
    consecutiveCacheMisses: 0,
    lastPingAt: null,
    lastValidPingAt: null,
    lastHitRate: null,
    turnHitRate: null,
    lastTouchAt: null,
    pendingQuotaCheck: null,
    requestTemplate: null,
    lastGapMs: null,
    state: 'ACTIVE',
    tripReason: null,
    dirtyTail: 0,
    activityPending: false,
    awaitingAccountWarm: false,
    contextOverCacheLimit: false,
    settledAt: null,
    lastResponseAt: null,
    turnGapMs: null,
    lastCheckpointIdx: null,
    contextSource: null,
    compactedRecently: false,
    paused: false,
    manualWarm: false,
    handoffAt: null,
    handoffFiles: 0,
    compactAt: null,
    compactFailedAtStepIndex: null,
    mutationInFlightUntil: null,
    lastPingStepIndex: null,
    waitingOnBackground: false,
    backgroundTaskCount: 0,
    lastBackgroundActiveAt: null,
    injectedAtStepIndex: null,
    injectedAt: null,
  };
  state.conversations[cascadeId] = created;
  return created;
}

export function updateConversation(state, cascadeId, patch, now = Date.now()) {
  const record = getConversation(state, cascadeId, now);
  Object.assign(record, patch, { lastSeenAt: new Date(now).toISOString() });
  return record;
}

/** Returns true when this call is the one that recorded the injection. */
export function recordInjection(state, cascadeId, stepIndex, now = Date.now()) {
  const record = getConversation(state, cascadeId, now);
  if (record.injectedAtStepIndex !== null && record.injectedAtStepIndex !== undefined) return false;
  record.injectedAtStepIndex = stepIndex ?? 0;
  record.injectedAt = new Date(now).toISOString();
  return true;
}

export function wasInjected(state, cascadeId) {
  const record = state.conversations?.[cascadeId];
  return Boolean(record) && record.injectedAtStepIndex !== null && record.injectedAtStepIndex !== undefined;
}

export function setConfig(state, patch) {
  state.config = mergeConfig(state.config, patch);
  return state.config;
}

export function setActive(state, cascadeId) {
  state.activeCascadeId = cascadeId;
  return state;
}

/** Arming is the explicit human "yes, you may spend my quota" signal. */
export function arm(state, now = Date.now()) {
  state.armed = true;
  state.armedAt = new Date(now).toISOString();
  return state;
}

export function disarm(state) {
  state.armed = false;
  return state;
}

export function isArmed(state) {
  return state?.armed === true;
}

/** Drop conversations that have not been seen for `maxAgeDays`. */
export function pruneState(state, { now = Date.now(), maxAgeDays = DEFAULTS.stateMaxAgeDays } = {}) {
  const cutoff = now - maxAgeDays * 86400000;
  let removed = 0;
  for (const [cascadeId, record] of Object.entries(state.conversations ?? {})) {
    const seen = Date.parse(record?.lastSeenAt ?? record?.attachedAt ?? '');
    if (Number.isFinite(seen) && seen < cutoff) {
      delete state.conversations[cascadeId];
      removed += 1;
    }
  }
  if (state.activeCascadeId && !state.conversations[state.activeCascadeId]) state.activeCascadeId = null;
  return removed;
}

export function listConversations(state) {
  return Object.values(state.conversations ?? {});
}
