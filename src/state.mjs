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
import { maxTtlForModel, modelKey, pingIntervalMs, resolveTtlMs } from './ttl.mjs';
import { readJson, writeJsonAtomic, statePath } from './paths.mjs';

export const STATE_VERSION = 4;

function parseTime(value) {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export const EMPTY_LEARNER = { warmGapMs: null, coldGapMs: null, samples: 0, label: null };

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
    viewCascadeId: null,
    config: normalizeConfig(DEFAULTS),
    // One TTL learner per model: a Carbon bucket must never drag a Neon bucket down.
    learners: {},
    activeCascadeId: null,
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
    config: mergeConfig(base.config, raw.config ?? {}),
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
  if (raw.learner && typeof raw.learner === 'object') {
    state.learner = { ...EMPTY_LEARNER, ...raw.learner };
  }

  // v4: measured on 2026-12-10 — a 4.7%-hit cold ping (15,322 of 307,596 tokens were shared system
  // prompt) was recorded as warm and pushed Neon (High) to a 51-minute interval, longer than the whole
  // budget window, so it never pinged again. Clamp every bucket to what the model can physically do
  // and recompute the windows that inherited the damage.
  if ((raw.version ?? 1) < 4) {
    for (const [key, bucket] of Object.entries(state.learners ?? {})) {
      if (!bucket || typeof bucket !== 'object') continue;
      const max = maxTtlForModel(key, bucket.label ?? '');
      if (Number.isFinite(bucket.warmGapMs)) bucket.warmGapMs = Math.min(bucket.warmGapMs, max);
      if (Number.isFinite(bucket.coldGapMs)) bucket.coldGapMs = Math.min(bucket.coldGapMs, max);
    }
    const ratio = state.config?.pingIntervalRatio ?? 0.85;
    const fallbackTtl = state.config?.ttlFallbackMs ?? 300000;
    for (const record of Object.values(state.conversations ?? {})) {
      if (!record || record.state !== 'WARM') continue;
      const bucket = state.learners?.[modelKey(record.model)] ?? null;
      const ttl = resolveTtlMs(bucket, record.model, fallbackTtl, record.modelLabel ?? '');
      record.ttlMs = ttl;
      record.pingIntervalMs = pingIntervalMs(ttl, ratio);
      const anchor = Math.max(parseTime(record.settledAt) ?? 0, parseTime(record.lastResponseAt) ?? 0) || now;
      record.nextPingAt = new Date(anchor + record.pingIntervalMs).toISOString();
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

export function loadState(file = statePath(), now = Date.now()) {
  return normalizeState(readJson(file, null), now);
}

export function saveState(state, file = statePath(), now = Date.now()) {
  state.updatedAt = new Date(now).toISOString();
  writeJsonAtomic(file, state);
  return state;
}

export function getConversation(state, cascadeId, now = Date.now()) {
  const existing = state.conversations[cascadeId];
  if (existing) return existing;
  const created = {
    cascadeId,
    title: '',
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
    lastPingAt: null,
    lastHitRate: null,
    turnHitRate: null,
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
