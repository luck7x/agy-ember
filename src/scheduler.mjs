/** Unified Mode A (idle keep-warm / last-hot-slot compact) + Mode B (multi-tier voluntary/active relay) scheduler. */

import crypto from 'node:crypto';
import fs from 'node:fs';

import { appendAudit, auditEvent } from './audit.mjs';
import { compactConversation, isCompactInterrupted } from './compact.mjs';
import { cacheHitRate, evaluateGuard, isCacheHitPing } from './guard.mjs';
import { extractIndex, renderSystemMessage } from './handoff.mjs';
import { acquireLock } from './lock.mjs';
import { advanceMailboxEpoch, buildRecoveryEnvelope, buildWatermarkEnvelope, claimReadyRelay, clearRelay, clearWatermarkNotice, readRelay, updateRelay, withRelayLock, writeMailbox } from './mailbox.mjs';
import { clearAnchorNextAction, readAnchor } from './memory.mjs';
import { conversationArtifactDir, handoffPath, isValidSessionId, mailboxRecoveryPath, readJson, relayDir, relayPath, writeJsonAtomic } from './paths.mjs';
import { isPingOnlySteps, pingConversation, revertRequest, verifySafeToRevert } from './ping.mjs';
import { budgetPercent, mergeQuotaGroups, modelQuota, parseUserStatus } from './quota.mjs';
import { getConversation, isArmed, learnerFor, loadState, normalizeNetworkState, saveState, setLearner, updateConversation } from './state.mjs';
import {
  cascadeConfigFor, contextTokens, detectScope, errorStep, estimatePendingToolTokens, fileUriToPath,
  hasRunningBackgroundStep, hasUserConfig, inspectTurnTail, isIgnoredUserStep, isRichPlannerConfig, isRunning,
  isStaleRequestTemplate, isWaitingOnBackground, lastCheckpointIndex, lastRealUserInputTimestamp,
  lastResponseUsageTimestamp, lastStepTimestamp, lastUsage, lastUsageTimestamp, lastUserInputIndex, listSummaries, measureContext,
  modelOf, numSteps, plannerConfigFromTrajectory, RELAY_CONTINUE_TEXT, RUN_STATUS, STEP,
} from './trajectory.mjs';
import { defaultTtlForModel, effectiveWarmMinutes, learnerTtlMs, maxTtlForModel, minTtlForModel, observePing, pingIntervalMs, planWarm, resolveTtlMs } from './ttl.mjs';
import { iso, sleep } from './util.mjs';

export const SERVER_CACHE_LIMIT_TOKENS = 300000;
export const POST_BACKGROUND_GRACE_MS = 12000;
export const CLIENT_SEND_BARRIER_MS = 25000;
export const USER_REVERT_GRACE_MS = 20000;
export const ONLINE_PROBE_TTL_MS = 15000;
export const OFFLINE_PROBE_COOLDOWN_MS = 4000;
export const MODE_B_FAST_POLL_MIN_TOKENS = 140000;
export const MODE_B_FAST_POLL_MS = 1500;

export const SCHEDULER_STATE = {
  ACTIVE: 'ACTIVE', WARM: 'WARM', EXPIRING: 'EXPIRING',
  PREHEAT_COMPACT: 'PREHEAT_COMPACT', HIBERNATING: 'HIBERNATING', TRIPPED: 'TRIPPED',
};

const SOFT_TRIPS = new Set(['cache_miss', 'marginal_cost']);

const parseTime = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const p = Date.parse(v);
  return Number.isFinite(p) ? p : null;
};

function cacheShare(u) {
  if (!u) return null;
  const i = Number.parseFloat(u.inputTokens ?? '0');
  const c = Number.parseFloat(u.cacheReadTokens ?? '0');
  const tot = (Number.isFinite(i) ? i : 0) + (Number.isFinite(c) ? c : 0);
  return tot > 0 ? c / tot : null;
}

export function lastTouchOf(r) {
  const resp = parseTime(r?.lastResponseAt) ?? 0;
  return Math.max(parseTime(r?.lastValidPingAt) ?? 0, parseTime(r?.lastTouchAt) ?? 0, resp > 0 ? resp : (parseTime(r?.settledAt) ?? 0));
}

export function clientSendBarrierWaitMs(r, nowMs = Date.now()) {
  const at = parseTime(r?.lastClientSendAt);
  if (at === null || nowMs < at) return 0;
  const rem = CLIENT_SEND_BARRIER_MS - (nowMs - at);
  return rem > 0 ? rem : 0;
}

export function userRevertBarrierWaitMs(r, nowMs = Date.now()) {
  const at = parseTime(r?.lastUserRevertAt);
  if (at === null || nowMs < at) return 0;
  const rem = USER_REVERT_GRACE_MS - (nowMs - at);
  return rem > 0 ? rem : 0;
}

export function hasUserTurnAdvanced(record, summary) {
  const lastKnown = record?.lastUserInputStepIndex;
  const nextIdx = summary?.lastUserInputStepIndex;
  if (lastKnown == null || nextIdx == null) return false;
  if (nextIdx !== lastKnown) return true;
  const prevAt = parseTime(record?.lastUserInputTime);
  const nextAt = parseTime(summary?.lastUserInputTime);
  if (prevAt === null || nextAt === null) return false;
  const floor = Math.max(prevAt, parseTime(record?.settledAt) ?? 0, parseTime(record?.compactAt) ?? 0);
  return nextAt > floor + 500;
}

function anchorRelaySigOf(artDir, cid) {
  try {
    const a = readAnchor(artDir, cid);
    return a.exists && a.frontmatter.next_action === 'relay'
      ? crypto.createHash('sha1').update(a.raw).digest('hex').slice(0, 12) : null;
  } catch { return null; }
}

function banishRelaySigs(record, ...sigs) {
  if (!record) return;
  const list = typeof record.lastConsumedRelayAnchorSig === 'string' && record.lastConsumedRelayAnchorSig
    ? record.lastConsumedRelayAnchorSig.split('|').filter(Boolean) : [];
  for (const s of sigs) if (typeof s === 'string' && s && !list.includes(s)) list.unshift(s);
  if (list.length) record.lastConsumedRelayAnchorSig = list.slice(0, 6).join('|');
}

const isRelaySigBanished = (record, sig) => Boolean(sig && typeof record?.lastConsumedRelayAnchorSig === 'string'
  && record.lastConsumedRelayAnchorSig.split('|').includes(sig));
const relayTicketKey = (r) => (r ? `${r.armedAtMs ?? ''}:${r.stoppedAtMs ?? ''}:${r.anchorSig ?? ''}` : null);

function invalidatePendingRelayIntent(record, cid, { artDir = null, extraSigs = [] } = {}) {
  const prev = readRelay(cid);
  if (prev) clearRelay(cid, prev.armedAtMs != null ? { armedAtMs: prev.armedAtMs } : {});
  else clearRelay(cid);
  if (!record) return;
  record.relayStatus = null; record.activeRelayTicketKey = null;
  const dir = artDir || prev?.artifactDir || (isValidSessionId(cid) ? conversationArtifactDir(cid) : null);
  const diskSig = record.scope === 'main' && dir ? anchorRelaySigOf(dir, cid) : null;
  banishRelaySigs(record, prev?.anchorSig, diskSig, ...extraSigs);
  if (record.scope === 'main' && dir && diskSig) { try { clearAnchorNextAction(dir, cid); } catch { /* ignore */ } }
}

function syncWatermarkClear(record, cid, maxCp = null) {
  if ((record?.pendingEpochFence ?? 0) > 0 && advanceMailboxEpoch(cid, record.pendingEpochFence).ok) delete record.pendingEpochFence;
  const prev = Number.isFinite(record?.pendingWatermarkClearCp) ? record.pendingWatermarkClearCp : null;
  const target = Number.isFinite(maxCp) ? Math.max(prev ?? -1, maxCp) : prev;
  if (!Number.isFinite(target) || target < 0) return true;
  const res = clearWatermarkNotice(cid, { maxCheckpoint: target, epoch: record?.recoveryEpoch ?? 0 });
  if (record) record.pendingWatermarkClearCp = res?.ok ? null : target;
  return Boolean(res?.ok);
}

function bumpRecoveryEpoch(record, cid, { nextCp = undefined, maxStepCount = null } = {}) {
  if (!record) return;
  record.recoveryEpoch = (record.recoveryEpoch ?? 0) + 1;
  if (isValidSessionId(cid) && !advanceMailboxEpoch(cid, record.recoveryEpoch).ok) record.pendingEpochFence = record.recoveryEpoch;
  if (nextCp !== undefined) record.lastCheckpointIdx = nextCp;
  else if (Number.isFinite(maxStepCount) && record.lastCheckpointIdx != null && record.lastCheckpointIdx >= maxStepCount) record.lastCheckpointIdx = null;
  record.lastRecoveryCheckpointIdx = null; record.pendingWatermarkClearCp = null; delete record.pendingRecovery;
  record.relayWarnedCycle = null; record.softWarnedCycle = null; record.warnedTier = null; record.warnedUserTurnId = null;
  if (record.lastRealUserInputCheckpoint != null && record.lastCheckpointIdx !== record.lastRealUserInputCheckpoint) {
    record.lastRealUserInputAtMs = null; record.lastRealUserInputCheckpoint = null;
  }
  invalidatePendingRelayIntent(record, cid);
}

function recordVerifiedRealTurn(record, tsMs, cpIdx = null) {
  if (!record || !Number.isFinite(tsMs) || tsMs <= 0) return;
  const gen = cpIdx ?? -1;
  if (record.lastRealUserInputCheckpoint === gen) {
    record.lastRealUserInputAtMs = Math.max(record.lastRealUserInputAtMs ?? 0, tsMs);
  } else if (gen > (record.lastRealUserInputCheckpoint ?? -2)) {
    record.lastRealUserInputAtMs = tsMs;
    record.lastRealUserInputCheckpoint = gen;
  }
}

export function resolvePreCompactRealTurnMs({
  steps = null, fromIndex = 0, beforeIndex = Infinity, ignoreText = null,
  preCp = null, confirmedCpIdx = null, stepCountBefore = null,
  cachedMs = null, cachedCp = null, snapshot = null, snapshotMs = null,
} = {}) {
  const fromSteps = Array.isArray(steps) ? lastRealUserInputTimestamp(steps, { beforeIndex, fromIndex, ignoreText }) : null;
  const hasRealTurns = Array.isArray(snapshot?.realTurns);
  let fromSnapTurns = null;
  if (hasRealTurns) {
    const cpBound = Number.isInteger(confirmedCpIdx) && confirmedCpIdx >= 0 ? confirmedCpIdx : null;
    const sbBound = Number.isInteger(stepCountBefore) && stepCountBefore > 0 ? stepCountBefore : null;
    const bound = cpBound !== null ? cpBound : sbBound;
    if (bound !== null || !snapshot.hasHistoricalCheckpoint) {
      const lim = bound ?? Infinity;
      for (let i = snapshot.realTurns.length - 1; i >= 0; i -= 1) {
        if (snapshot.realTurns[i].index < lim) { fromSnapTurns = snapshot.realTurns[i].tsMs; break; }
      }
    }
  }
  const snap = !hasRealTurns && Number.isFinite(snapshotMs) && snapshotMs > 0 ? snapshotMs : null;
  const expectedGen = preCp ?? -1;
  const sameGenCache = cachedCp === expectedGen && Number.isFinite(cachedMs) && cachedMs > 0 ? cachedMs : null;
  const cands = [fromSteps, fromSnapTurns, snap, sameGenCache].filter((v) => v !== null);
  return cands.length ? Math.max(...cands) : null;
}

export const isUnattached = (r) => Boolean(r) && !r.cascadeConfig && !r.model && r.lastUserInputStepIndex === null && (r.stepCount ?? 0) === 0;

export function createQuotaGate({ ls, ttlMs = 30000, now = () => Date.now() } = {}) {
  let cached = { quota: null, upstreamOffline: false, upstreamError: null };
  let sampledAt = 0; let inflight = null;
  return {
    cached: () => cached,
    ageMs: () => (sampledAt > 0 ? Math.max(0, now() - sampledAt) : Infinity),
    invalidate: () => { sampledAt = 0; },
    async get({ force = false, maxAgeMs = ttlMs } = {}) {
      if (!force && sampledAt > 0 && (now() - sampledAt) < maxAgeMs) return cached;
      if (inflight) return inflight;
      inflight = probeQuota(ls).then((res) => { sampledAt = now(); cached = res; return res; }).finally(() => { inflight = null; });
      return inflight;
    },
  };
}

export function decide({ record, config, nowMs = Date.now(), quotaPercent = null } = {}) {
  if (!config?.enabled) return { action: 'idle', reason: 'disabled' };
  if (!record) return { action: 'idle', reason: 'no_active_conversation' };
  if (record.scope === 'subagent') return { action: 'idle', reason: 'subagent_no_idle_ping' };
  if (record.state === SCHEDULER_STATE.TRIPPED) return { action: 'idle', reason: `tripped:${record.tripReason ?? 'unknown'}` };
  if (isRunning(record.status)) return { action: 'idle', reason: 'conversation_busy' };
  if (record.manualCompactInflight === true) return { action: 'idle', reason: 'manual_compact_inflight', waitMs: config.pollIntervalMs };

  const windowEndsAt = parseTime(record.windowEndsAt);
  if (windowEndsAt === null) return { action: 'idle', reason: 'no_window' };
  const remaining = windowEndsAt - nowMs;
  if (remaining <= 0) return record.state === SCHEDULER_STATE.HIBERNATING ? { action: 'idle', reason: 'hibernating' } : { action: 'hibernate', reason: 'window_closed' };
  if (record.awaitingAccountWarm === true) return { action: 'idle', reason: 'awaiting_account_warm' };
  if (record.contextOverCacheLimit === true) return { action: 'idle', reason: 'context_over_cache_limit' };
  if (quotaPercent != null && quotaPercent < config.minQuotaPercent) return { action: 'trip', reason: 'budget_floor', waitMs: config.pollIntervalMs };

  const ctx = record.contextTokens ?? 0;
  if (ctx < config.warmMinTokens && record.manualWarm !== true) return { action: 'idle', reason: 'below_warm_min_tokens' };
  if (record.state === SCHEDULER_STATE.HIBERNATING) return { action: 'idle', reason: 'hibernating' };

  const ttlMs = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
  const interval = Number.isFinite(record.pingIntervalMs) && record.pingIntervalMs > 0 ? record.pingIntervalMs : Math.max(30000, Math.round(ttlMs * config.pingIntervalRatio));
  const touch = lastTouchOf(record);
  const sinceTouch = touch > 0 ? Math.max(0, nowMs - touch) : null;
  const sendWait = clientSendBarrierWaitMs(record, nowMs);
  if (sendWait > 0) return { action: 'idle', reason: 'client_send_inflight', waitMs: Math.max(1000, sendWait) };
  const revertWait = userRevertBarrierWaitMs(record, nowMs);
  if (revertWait > 0) return { action: 'idle', reason: 'user_revert_grace', waitMs: Math.max(1000, revertWait) };
  if (record.unansweredUserTurn === true) {
    const hotLimit = Math.round(ttlMs * 1.1);
    if (sinceTouch !== null && sinceTouch > hotLimit) return { action: 'hibernate', reason: hibernateReasonAfterExpiry(record) };
    return { action: 'idle', reason: 'unanswered_user_turn', waitMs: sinceTouch !== null ? Math.max(1000, hotLimit - sinceTouch + 500) : config.pollIntervalMs };
  }
  const physicallyHot = sinceTouch !== null && sinceTouch < ttlMs * 0.95;
  const waitingBg = record.waitingOnBackground === true;
  const bgAt = parseTime(record.lastBackgroundActiveAt) ?? 0;
  const sinceBg = !waitingBg && bgAt > 0 ? Math.max(0, nowMs - bgAt) : null;
  const inPostBgGrace = sinceBg !== null && sinceBg < POST_BACKGROUND_GRACE_MS;

  const compactAllowed = config.hotCompactEnabled && !waitingBg && !inPostBgGrace && !record.compactAt
    && (record.compactFailedAtStepIndex == null || record.compactFailedAtStepIndex !== record.stepCount)
    && ctx >= config.hotCompactMinTokens && ctx < SERVER_CACHE_LIMIT_TOKENS;

  if (compactAllowed && remaining <= interval * 1.15 && physicallyHot) return { action: 'compact', reason: 'last_hot_slot' };

  const nextPingAt = parseTime(record.nextPingAt);
  if (nextPingAt !== null && nowMs < nextPingAt) return { action: 'idle', reason: 'not_yet', waitMs: Math.max(1000, nextPingAt - nowMs) };
  if (inPostBgGrace) return { action: 'idle', reason: 'background_settling', waitMs: Math.min(2500, Math.max(1000, POST_BACKGROUND_GRACE_MS - sinceBg)) };
  return { action: 'ping', reason: 'keep_warm' };
}

export function pickActive(state, summaries) {
  if (!summaries?.length) return null;
  const byId = new Map(summaries.map((s) => [s.cascadeId, s]));
  if (state.pinnedCascadeId && byId.has(state.pinnedCascadeId)) return byId.get(state.pinnedCascadeId);
  const newest = [...summaries].sort((a, b) => (parseTime(b.lastUserInputTime) ?? 0) - (parseTime(a.lastUserInputTime) ?? 0))[0] ?? null;
  if (newest && Number.isFinite(parseTime(newest.lastUserInputTime))) return newest;
  return (state.activeCascadeId ? byId.get(state.activeCascadeId) : null) ?? newest;
}

export async function fetchLiveUserConfig({ ls, cascadeId, userInputStepIndex, model = null, pingText = null }) {
  const ignoreText = pingText ?? 'Reply OK only. Do not call any tools.';
  if (Number.isInteger(userInputStepIndex) && userInputStepIndex >= 0 && typeof ls?.getTrajectorySteps === 'function') {
    try {
      const rich = cascadeConfigFor({ steps: (await ls.getTrajectorySteps(cascadeId, userInputStepIndex, { verbosity: 3 }))?.steps ?? [] }, { model, ignoreText });
      if (isRichPlannerConfig(rich) && (!model || rich.plannerConfig.planModel === model)) return rich;
    } catch { /* fall through */ }
  }
  if (typeof ls?.getCascadeTrajectory === 'function') {
    try {
      const rich = cascadeConfigFor((await ls.getCascadeTrajectory(cascadeId, { verbosity: 3 }))?.trajectory, { model, ignoreText });
      if (isRichPlannerConfig(rich) && (!model || rich.plannerConfig.planModel === model)) return rich;
    } catch { /* keep */ }
  }
  return null;
}

export async function attachConversation({ ls, state, cascadeId, config, quota = null, summary = null, lastActiveAt = null, now = Date.now() }) {
  const json = await ls.getCascadeTrajectory(cascadeId);
  const trajectory = json?.trajectory ?? {};
  const initialSteps = trajectory.steps ?? [];
  let steps = initialSteps; let fromIndex = 0;
  const totalSteps = numSteps(json);
  if (totalSteps > steps.length) {
    const off = Math.max(0, totalSteps - 20);
    try { const tail = await ls.getTrajectorySteps(cascadeId, off); if (tail?.steps?.length) { steps = tail.steps; fromIndex = off; } } catch { /* keep */ }
  }
  const existing = state.conversations?.[cascadeId] ?? null;
  let headSteps = initialSteps;
  if (!headSteps.length && totalSteps > 0 && existing?.scope !== 'subagent' && existing?.scope !== 'side_question' && typeof ls?.getTrajectorySteps === 'function') {
    try { headSteps = (await ls.getTrajectorySteps(cascadeId, 0))?.steps ?? []; } catch { headSteps = []; }
  }
  const scope = detectScope({ summary, steps: headSteps, fromIndex: 0, existingScope: existing?.scope });
  const cwd = fileUriToPath(summary?.workspace) ?? existing?.cwd ?? null;
  const model = modelOf({ steps }) ?? modelOf(trajectory);
  const modelLabel = modelQuota(quota, model)?.label ?? null;
  const ttlMs = resolveTtlMs(learnerFor(state, model), model, config.ttlFallbackMs, modelLabel);
  const checkpointIdx = lastCheckpointIndex(steps, fromIndex);
  const measured = measureContext({ steps, fromIndex, checkpointIdx });
  const userIdx = summary?.lastUserInputStepIndex ?? lastUserInputIndex(steps, fromIndex) ?? existing?.lastUserInputStepIndex ?? null;
  const ignoreText = config?.pingText ?? 'Reply OK only. Do not call any tools.';

  let cascadeConfig = cascadeConfigFor(hasUserConfig(steps, { ignoreText }) ? { steps } : trajectory, { model, ignoreText });
  let configSynced = isRichPlannerConfig(cascadeConfig);
  if (!configSynced && scope !== 'subagent') {
    const live = await fetchLiveUserConfig({ ls, cascadeId, userInputStepIndex: userIdx, model, pingText: ignoreText });
    if (live) { cascadeConfig = live; configSynced = true; }
    else {
      try {
        const richer = plannerConfigFromTrajectory((await ls.getCascadeTrajectory(cascadeId, { verbosity: 3 }))?.trajectory ?? {});
        if (richer) { cascadeConfig = { ...(cascadeConfig ?? {}), plannerConfig: { ...(cascadeConfig?.plannerConfig ?? {}), ...richer } }; configSynced = isRichPlannerConfig(cascadeConfig); }
      } catch { /* bonus */ }
    }
  }

  const running = isRunning(summary?.status);
  const lastStepAt = parseTime(lastUsageTimestamp(steps)) ?? parseTime(lastStepTimestamp(steps));
  const anchor = Math.max(lastStepAt ?? 0, parseTime(lastActiveAt ?? summary?.lastUserInputTime) ?? 0) || now;
  const targetWarmMinutes = effectiveWarmMinutes(existing, config);
  const expired = existing?.manualWarm !== true && !running && (now - anchor) > targetWarmMinutes * 60000;
  const plan = planWarm({ targetWarmMinutes, ttlMs, ratio: config.pingIntervalRatio, expiringRatio: config.expiringRatio, nowMs: anchor });
  const waitingBg = isWaitingOnBackground(summary) || (!running && hasRunningBackgroundStep(steps));
  const isSideQuestion = scope === 'side_question';
  const postCpOff = checkpointIdx !== null ? Math.max(0, checkpointIdx + 1 - fromIndex) : 0;
  const stepRealMs = lastRealUserInputTimestamp(steps.slice(postCpOff), { fromIndex: fromIndex + postCpOff, ignoreText });
  const curGen = checkpointIdx ?? -1;
  const prevSameGen = existing?.lastRealUserInputCheckpoint === curGen && Number.isFinite(existing?.lastRealUserInputAtMs) ? existing.lastRealUserInputAtMs : 0;
  const lastRealUserInputAtMs = Math.max(prevSameGen, stepRealMs ?? 0) || (stepRealMs === null ? (existing?.lastRealUserInputAtMs ?? null) : null);
  const lastRealUserInputCheckpoint = stepRealMs !== null || prevSameGen > 0 ? curGen : (existing?.lastRealUserInputCheckpoint ?? null);

  const tailInfo = inspectTurnTail(steps, { ignoreText });
  return updateConversation(state, cascadeId, {
    title: summary?.title || (isSideQuestion && !existing?.isSideQuestion ? '' : (existing?.title || '')),
    cwd, scope, isSideQuestion, parentCascadeId: summary?.parentCascadeId ?? existing?.parentCascadeId ?? null,
    status: summary?.status ?? existing?.status ?? null,
    waitingOnBackground: waitingBg, backgroundTaskCount: Math.max(0, Number(summary?.backgroundTaskCount) || (waitingBg ? 1 : 0)),
    lastBackgroundActiveAt: waitingBg ? iso(now) : (existing?.lastBackgroundActiveAt ?? null),
    lastUserInputStepIndex: userIdx, lastUserInputTime: summary?.lastUserInputTime ?? existing?.lastUserInputTime ?? null,
    lastRealUserInputAtMs, lastRealUserInputCheckpoint,
    unansweredUserTurn: !running && Boolean(tailInfo.unansweredUserTurn),
    model, modelLabel, cascadeConfig, cascadeConfigStale: !configSynced, cascadeConfigStepIndex: configSynced ? userIdx : null,
    contextTokens: measured.tokens ?? contextTokens(trajectory), contextSource: measured.source ?? 'generator',
    compactedRecently: measured.compactedRecently === true, lastCheckpointIdx: checkpointIdx,
    stepCount: Math.max(totalSteps, fromIndex + steps.length, summary?.stepCount ?? 0),
    settledAt: lastStepAt === null && !lastActiveAt && !summary?.lastUserInputTime ? existing?.settledAt ?? null : iso(anchor),
    lastResponseAt: lastStepAt === null ? (lastActiveAt || summary?.lastUserInputTime ? iso(anchor) : null) : iso(lastStepAt),
    lastTouchAt: lastStepAt === null && !lastActiveAt && !summary?.lastUserInputTime ? existing?.lastTouchAt ?? null : iso(anchor),
    generatorCount: trajectory.generatorMetadata?.length ?? 0, turnHitRate: cacheHitRate(lastUsage(steps)) ?? null,
    ttlMs, pingIntervalMs: plan.pingIntervalMs, windowEndsAt: iso(plan.windowEndsAt), expiringAt: iso(plan.expiringAt),
    nextPingAt: (expired || running || scope === 'subagent') ? null : iso(anchor + plan.pingIntervalMs),
    state: running ? SCHEDULER_STATE.ACTIVE : (expired || scope === 'subagent' ? SCHEDULER_STATE.HIBERNATING : SCHEDULER_STATE.WARM),
    hibernateReason: expired ? 'window_closed' : existing?.hibernateReason ?? null,
    tripReason: null, activityPending: running, validPingsInWindow: 0, coldPingsInWindow: 0,
    consecutiveCacheMisses: 0, consecutivePingErrors: 0, compactFailedAtStepIndex: null, mutationInFlightUntil: null, attachedAt: iso(now),
  }, now);
}

const clearPendingQuotaChecks = (state) => { for (const r of Object.values(state.conversations ?? {})) r.pendingQuotaCheck = null; };

export function applyConversationRunning({ state, record, summary, now = Date.now() }) {
  const keepTrip = record.state === SCHEDULER_STATE.TRIPPED && !SOFT_TRIPS.has(record.tripReason);
  if (state) clearPendingQuotaChecks(state);
  return Object.assign(record, {
    status: summary?.status ?? record.status, waitingOnBackground: false, backgroundTaskCount: 0,
    state: keepTrip ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.ACTIVE, tripReason: keepTrip ? record.tripReason : null,
    activityPending: true, awaitingAccountWarm: false, contextOverCacheLimit: false,
    compactAt: null, compactFailedAtStepIndex: null, mutationInFlightUntil: null,
    lastHitRate: null, lastPingOk: null, lastPingReason: null, lastPingErrorKind: null, lastPingError: null,
    coldPingsInWindow: 0, consecutiveCacheMisses: 0, consecutivePingErrors: 0, lastSeenAt: iso(now),
  });
}

export function applyUserReturn({ state, record, summary, now = Date.now() }) {
  const prevAt = parseTime(record.lastUserInputTime);
  const wasAwaiting = record.awaitingAccountWarm === true;
  const userShrank = record.lastUserInputStepIndex != null && summary?.lastUserInputStepIndex != null && summary.lastUserInputStepIndex < record.lastUserInputStepIndex;
  const stepsShrank = Number.isFinite(summary?.stepCount) && summary.stepCount > 0 && Number.isFinite(record.stepCount) && summary.stepCount < record.stepCount;
  if (userShrank || stepsShrank) {
    bumpRecoveryEpoch(record, record.cascadeId, { maxStepCount: summary?.stepCount });
    if (!isRunning(summary?.status)) record.lastUserRevertAt = iso(now);
  }
  if (isRunning(summary?.status)) record.lastUserRevertAt = null;
  applyConversationRunning({ state, record, summary, now });
  Object.assign(record, {
    lastUserInputStepIndex: summary.lastUserInputStepIndex ?? record.lastUserInputStepIndex,
    lastUserInputTime: summary.lastUserInputTime ?? record.lastUserInputTime,
    stepCount: summary.stepCount ?? record.stepCount, contextTokens: null, unansweredUserTurn: false,
    turnGapMs: prevAt ? Math.max(0, now - prevAt) : null, settledAfterAccountSwitch: wasAwaiting,
    validPingsInWindow: 0, coldPingsInWindow: 0, autoResumeCount: 0, lastRelayInputStepIndex: null,
    relayWarnedCycle: null, softWarnedCycle: null, warnedTier: null, warnedUserTurnId: null, relayStatus: null,
  });
  invalidatePendingRelayIntent(record, record.cascadeId);
  state.activeCascadeId = record.cascadeId;
  return record;
}

export function startWindow({ record, config, learner = null, now = Date.now(), cacheAnchorMs = null }) {
  const ttlMs = resolveTtlMs(learner, record.model, config.ttlFallbackMs, record.modelLabel ?? '');
  const plan = planWarm({ targetWarmMinutes: effectiveWarmMinutes(record, config), ttlMs, ratio: config.pingIntervalRatio, expiringRatio: config.expiringRatio, nowMs: now });
  const anchor = (Number.isFinite(cacheAnchorMs) && cacheAnchorMs <= now) ? cacheAnchorMs : now;
  return Object.assign(record, {
    ttlMs, pingIntervalMs: plan.pingIntervalMs, windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt), nextPingAt: iso(Math.max(now + 5000, anchor + plan.pingIntervalMs)),
  });
}

export function annotateQuota(record, quota) {
  const e = modelQuota(quota, record.model);
  return Object.assign(record, { modelLabel: e?.label ?? record.modelLabel ?? null, budgetPercent: budgetPercent(quota, record.model), modelRemainingFraction: e?.remainingFraction ?? null });
}

export async function refreshConversation({ ls, record, config = {}, now = Date.now(), tailOnly = false, inCompaction = false }) {
  syncWatermarkClear(record, record.cascadeId);
  let stepCount = record.stepCount ?? 0;
  const unknown = stepCount === 0;
  if (unknown) { try { stepCount = listSummaries(await ls.getAllCascadeTrajectories()).find((s) => s.cascadeId === record.cascadeId)?.stepCount ?? 0; } catch { /* fall back */ } }
  const base = Math.max(0, stepCount - 1);
  const cpIdx = record.lastCheckpointIdx ?? null;
  const endOff = Math.max(0, stepCount - 20);
  let offset = tailOnly || unknown ? endOff : Math.max(0, Math.min(base, Math.min(record.lastUserInputStepIndex ?? base, cpIdx ?? base, Math.max(0, stepCount - 8))));
  let tail = await ls.getTrajectorySteps(record.cascadeId, offset);
  if (offset < endOff && offset + (tail?.steps?.length ?? 0) < stepCount) { offset = endOff; tail = await ls.getTrajectorySteps(record.cascadeId, offset); }
  const steps = tail?.steps ?? [];
  if (!steps.length) throw new Error('empty trajectory tail');

  const ignoreText = config?.pingText ?? 'Reply OK only. Do not call any tools.';
  if (offset === 0 && steps.length > 0 && record.scope !== 'subagent') {
    record.scope = detectScope({ summary: record, steps, fromIndex: 0, existingScope: record.scope });
  }
  const model = modelOf({ steps }) ?? record.model ?? null;
  const modelChanged = Boolean(model && record.model && model !== record.model);
  if (modelChanged && record.requestTemplate?.cascadeConfig?.plannerConfig?.planModel !== model) record.requestTemplate = null;

  const userIdx = record.lastUserInputStepIndex ?? lastUserInputIndex(steps, offset);
  const userMoved = Number.isInteger(userIdx) && userIdx !== record.cascadeConfigStepIndex;
  let cascadeConfig; let configSynced = false;
  if (hasUserConfig(steps, { ignoreText })) { cascadeConfig = cascadeConfigFor({ steps }, { model, ignoreText }); configSynced = isRichPlannerConfig(cascadeConfig); }
  else if (!modelChanged && record.cascadeConfig) cascadeConfig = record.cascadeConfig;
  else cascadeConfig = model ? { plannerConfig: { planModel: model } } : record.cascadeConfig ?? null;

  if (!configSynced && record.scope !== 'subagent' && (!isRichPlannerConfig(cascadeConfig) || record.cascadeConfigStale === true || userMoved)) {
    const live = await fetchLiveUserConfig({ ls, cascadeId: record.cascadeId, userInputStepIndex: userIdx, model, pingText: ignoreText });
    if (live) { cascadeConfig = live; configSynced = true; }
  }
  if (record.requestTemplate && isStaleRequestTemplate(record.requestTemplate, cascadeConfig)) {
    record.requestTemplate = null;
  }

  const foundCp = lastCheckpointIndex(steps, offset);
  let cpBase = cpIdx;
  if (!inCompaction && !record.manualCompactInflight && record.state !== SCHEDULER_STATE.PREHEAT_COMPACT && foundCp !== null && cpBase !== null && foundCp < cpBase) {
    bumpRecoveryEpoch(record, record.cascadeId, { nextCp: foundCp }); cpBase = foundCp;
  }
  const effCp = foundCp ?? cpBase;
  const prevCachedMs = record.lastRealUserInputAtMs ?? null;
  const prevCachedCp = record.lastRealUserInputCheckpoint ?? null;
  const measured = measureContext({ steps, fromIndex: offset, checkpointIdx: effCp });
  let ctx = measured.tokens; let src = measured.source; let genCnt = record.generatorCount ?? 0;
  if (ctx === null && effCp === null) {
    try {
      const from = Math.max(0, genCnt - 1);
      const entries = (await ls.getGeneratorMetadata(record.cascadeId, from))?.generatorMetadata ?? [];
      if (entries.length) { genCnt = from + entries.length; ctx = contextTokens({ generatorMetadata: entries }) ?? null; if (ctx !== null) src = 'generator'; }
    } catch { /* keep */ }
  }

  if (record.pendingRecovery) {
    if (record.pendingRecovery.cp == null && foundCp !== null) record.pendingRecovery.cp = foundCp;
    retryPendingRecovery(record, config, now);
  }
  if (foundCp !== null && (cpBase === null || foundCp > cpBase)) {
    syncWatermarkClear(record, record.cascadeId, foundCp > 0 ? foundCp - 1 : Math.max(0, cpBase ?? 0));
    const pendingRelay = readRelay(record.cascadeId);
    if (!pendingRelay || (pendingRelay.status !== 'compacting' && (pendingRelay.checkpoint ?? 0) < foundCp)) invalidatePendingRelayIntent(record, record.cascadeId);
  }
  if (foundCp !== null && foundCp >= (cpBase ?? 0) && !record.manualCompactInflight && !record.pendingRecovery && record.lastRecoveryCheckpointIdx !== foundCp) {
    const exRec = readJson(mailboxRecoveryPath(record.cascadeId), null);
    if (exRec && (exRec.epoch ?? 0) === (record.recoveryEpoch ?? 0) && exRec.checkpoint === foundCp) {
      record.lastRecoveryCheckpointIdx = foundCp;
    } else {
      const preCpRealMs = (cpBase === null || foundCp > cpBase) ? resolvePreCompactRealTurnMs({ steps, fromIndex: offset, beforeIndex: foundCp, ignoreText, preCp: cpBase, cachedMs: prevCachedMs, cachedCp: prevCachedCp }) : null;
      finalizeCompactionRecovery({ record, cascadeId: record.cascadeId, snapshot: null, config, now, reason: 'native-compact', prevCp: cpBase, cpAfter: foundCp, lastRealTurnAtMs: preCpRealMs });
    }
  }

  const postSliceIdx = effCp !== null ? Math.max(0, effCp + 1 - offset) : 0;
  const postRealMs = lastRealUserInputTimestamp(steps.slice(postSliceIdx), { fromIndex: offset + postSliceIdx, ignoreText });
  if (postRealMs !== null) recordVerifiedRealTurn(record, postRealMs, effCp);

  Object.assign(record, {
    model, cascadeConfig,
    ...(configSynced ? { cascadeConfigStale: false, cascadeConfigStepIndex: userIdx ?? record.cascadeConfigStepIndex ?? null } : {}),
    contextTokens: ctx ?? record.contextTokens ?? null, contextSource: src ?? record.contextSource ?? null,
    compactedRecently: measured.compactedRecently === true, lastCheckpointIdx: effCp, lastUserInputStepIndex: userIdx,
    generatorCount: genCnt, stepCount: offset + steps.length, lastSeenAt: iso(now),
    turnHitRate: cacheHitRate(lastUsage(steps)) ?? record.turnHitRate ?? null,
  });
  return { record, steps, offset, usage: lastUsage(steps), measured, pendingToolTokens: estimatePendingToolTokens(steps) };
}

export function evaluateActiveWatermark({ state, record, config, quotaPercent = null, pendingToolTokens = 0 }) {
  if (!record || record.scope !== 'main') return null;
  const liveTokens = (Number(record.contextTokens) || 0) + Math.max(0, Number(pendingToolTokens) || 0);
  if (liveTokens <= 0) return null;
  const activeRelay = readRelay(record.cascadeId);
  if (activeRelay && ['waiting', 'ready_to_compact', 'compacting'].includes(activeRelay.status)) {
    const exp = activeRelay.status === 'waiting' ? activeRelay.waitExpiresAtMs : activeRelay.expiresAtMs;
    if (!Number.isFinite(exp) || Date.now() <= exp) return null;
  }
  const cycle = record.lastCheckpointIdx ?? 0;
  const userTurnId = record.lastUserInputStepIndex ?? null;
  const hot = config.hotCompactMinTokens ?? 180000;
  const soft = Math.max(100000, hot - 20000);
  const heavy = Math.max(hot + 20000, config.heavyCompactMinTokens ?? 230000);
  const cliffCand = Math.min(285000, Math.max(heavy + 25000, 260000));
  const cliff = cliffCand > heavy && cliffCand < SERVER_CACHE_LIMIT_TOKENS ? cliffCand : null;

  let tier = 0; let thresholdTokens = 0; let tierLabel = '';
  if (liveTokens >= SERVER_CACHE_LIMIT_TOKENS) { tier = 5; thresholdTokens = Math.min(heavy, SERVER_CACHE_LIMIT_TOKENS); tierLabel = 'over_cliff'; }
  else if (cliff !== null && liveTokens >= cliff) { tier = 4; thresholdTokens = cliff; tierLabel = 'cliff'; }
  else if (liveTokens >= heavy) { tier = 3; thresholdTokens = heavy; tierLabel = 'heavy'; }
  else if (liveTokens >= hot && hot < SERVER_CACHE_LIMIT_TOKENS) { tier = 2; thresholdTokens = hot; tierLabel = 'hot'; }
  else if (liveTokens >= soft && soft < SERVER_CACHE_LIMIT_TOKENS) { tier = 1; thresholdTokens = soft; tierLabel = 'soft'; }
  if (tier === 0) return null;

  const turnOk = record.warnedUserTurnId === userTurnId || (record.warnedTier == null && record.warnedUserTurnId == null);
  const cycleOk = record.softWarnedCycle === cycle || record.relayWarnedCycle === cycle;
  let prevTier = turnOk && cycleOk ? (record.warnedTier ?? (record.relayWarnedCycle === cycle ? 3 : 1)) : 0;
  if (tier >= 2 && record.relayWarnedCycle !== cycle && prevTier >= 2) prevTier = 1;
  if (tier <= prevTier) return null;

  const maxR = config.maxAutoResumesPerUserTurn ?? 3;
  const used = record.autoResumeCount ?? 0;
  const canRelay = tier >= 2 && tier <= 4
    && isArmed(state) && config.enabled !== false && config.hotCompactEnabled !== false && config.autoRelayEnabled !== false
    && record.paused !== true && record.contextOverCacheLimit !== true && liveTokens < SERVER_CACHE_LIMIT_TOKENS
    && record.state !== SCHEDULER_STATE.TRIPPED && state.network?.offline !== true
    && (quotaPercent == null || quotaPercent >= config.minQuotaPercent) && used < maxR;
  const kind = canRelay ? 'relay_warn' : 'silent_flush';
  const ttlMs = resolveTtlMs(learnerFor(state, record.model), record.model, config.ttlFallbackMs, record.modelLabel ?? '');
  const artifactDir = conversationArtifactDir(record.cascadeId);
  const ok = writeMailbox(record.cascadeId, buildWatermarkEnvelope({
    kind, tier: tierLabel, currentTokens: liveTokens, thresholdTokens, artifactDir, cycle,
    checkpoint: cycle, epoch: record.recoveryEpoch ?? 0, userTurnId, ttlMs, remainingRelays: Math.max(0, maxR - used),
  }), { pingText: config?.pingText });
  if (!ok) return null;
  record.softWarnedCycle = cycle;
  if (tier >= 2) record.relayWarnedCycle = cycle;
  record.warnedTier = tier;
  record.warnedUserTurnId = userTurnId;
  record.relayStatus = canRelay ? 'warned' : null;
  return { kind, tier: tierLabel, liveTokens, thresholdTokens };
}

export function recordPingObservation(state, model, { gapMs, usage, config, label = null }) {
  const cur = learnerFor(state, model);
  const minT = minTtlForModel(model, label ?? ''); const maxT = maxTtlForModel(model, label ?? '');
  const fb = defaultTtlForModel(model, config.ttlFallbackMs, label ?? '');
  const learner = observePing(cur, { gapMs, usage, hitRateThreshold: config.hitRateThreshold ?? 0.5, minTtlMs: minT, maxTtlMs: maxT, defaultTtlMs: fb });
  let ttlMs = learnerTtlMs(learner, fb);
  const hit = cacheHitRate(usage);
  if (!(Number(usage?.cacheReadTokens ?? 0) > 0) || !(Number.isFinite(hit) && hit >= (config.hitRateThreshold ?? 0.5))) ttlMs = Math.min(ttlMs, fb);
  ttlMs = Math.min(Math.max(ttlMs, minT), maxT);
  setLearner(state, model, { ...learner, label: label ?? cur.label ?? null });
  return { learner, ttlMs, pingIntervalMs: pingIntervalMs(ttlMs, config.pingIntervalRatio) };
}

export function detectAccountSwitch(state, quota) {
  if (!quota) return { switched: false, reason: 'no-quota' };
  const inc = quota.accountHash ?? null; const known = state.accountHash ?? null;
  if (inc) state.accountHash = inc;
  if (inc && known && inc !== known) { state.quotaGroups = null; return { switched: true, reason: 'account_changed' }; }
  if (inc && known) return { switched: false, reason: 'account_same' };
  const fracs = (quota.models ?? []).map((e) => e.remainingFraction).filter(Number.isFinite);
  if (fracs.length) state.lastRemainingFraction = Math.min(...fracs);
  return { switched: false, reason: inc || known ? 'account_same' : 'no-signal' };
}

export function clearAccountTrips(state, now = Date.now()) {
  state.quotaGroups = null; state.quotaAccountChangedAt = now;
  clearPendingQuotaChecks(state);
  let cleared = 0;
  for (const r of Object.values(state.conversations ?? {})) {
    r.budgetPercent = null; r.modelRemainingFraction = null;
    if (r.state === SCHEDULER_STATE.TRIPPED && ['budget_floor', 'cache_miss', 'marginal_cost'].includes(r.tripReason)) {
      r.state = SCHEDULER_STATE.ACTIVE; r.tripReason = null; r.contextOverCacheLimit = false; cleared += 1;
    }
  }
  return cleared;
}

const emitAudit = (ev, onAudit) => { if (typeof onAudit === 'function') onAudit(ev); else appendAudit(ev); };

export function reconcileAccount({ state, quota, now = Date.now(), audit = true, log = () => {}, onAudit = null }) {
  const prev = state.accountHash;
  const ev = detectAccountSwitch(state, quota);
  if (ev.switched) {
    const cleared = clearAccountTrips(state, now);
    let waiting = 0;
    for (const r of Object.values(state.conversations ?? {})) {
      r.requestTemplate = null; r.cascadeConfigStale = true;
      if (r.state !== SCHEDULER_STATE.TRIPPED) { r.awaitingAccountWarm = true; waiting += 1; }
    }
    if (audit) emitAudit(auditEvent('account_switch', { reason: ev.reason, cleared, waiting }, { now }), onAudit);
    log('info', 'account switch detected', { cleared, waiting });
  }
  return prev !== state.accountHash;
}

export function quotaWithGroups(quota, state) {
  if (quota?.groupFallback?.length) return quota;
  const saved = state?.quotaGroups;
  return quota?.accountHash && saved?.accountHash === quota.accountHash ? mergeQuotaGroups(quota, saved.groups) : quota;
}

export async function captureHandoffSnapshot({ ls, cascadeId, cwd = null, ignoreText = null, prevCp = null, cpIdx = null, stepCountBefore = null }) {
  const json = await ls.getCascadeTrajectory(cascadeId);
  const traj = json?.trajectory ?? {};
  const head = Array.isArray(traj.steps) ? traj.steps : [];
  let steps = head; let tailSteps = null; let tailOff = 0;
  const total = numSteps(json);
  if (total > head.length && typeof ls.getTrajectorySteps === 'function') {
    tailOff = Math.max(head.length, total - 60);
    try { const tail = await ls.getTrajectorySteps(cascadeId, tailOff); if (tail?.steps?.length) { tailSteps = tail.steps; steps = [...head, ...tailSteps]; } } catch { /* keep */ }
  }
  const merged = steps === traj.steps ? traj : { ...traj, steps };
  const realTurns = [];
  const scan = (arr, base, maxExcl = Infinity) => {
    for (let i = 0; i < arr.length && (base + i) < maxExcl; i += 1) {
      const tsMs = lastRealUserInputTimestamp([arr[i]], { ignoreText });
      if (tsMs !== null) realTurns.push({ index: base + i, tsMs });
    }
  };
  scan(head, 0, tailSteps ? tailOff : Infinity);
  if (tailSteps) scan(tailSteps, tailOff);
  const hasHistoricalCheckpoint = steps.some((s) => s?.type === STEP.CHECKPOINT);
  const cpBound = Number.isInteger(cpIdx) && cpIdx >= 0 ? cpIdx : null;
  const sbBound = Number.isInteger(stepCountBefore) && stepCountBefore > 0 ? stepCountBefore : null;
  const bound = cpBound !== null && sbBound !== null ? Math.min(cpBound, sbBound) : (cpBound ?? sbBound);
  let lastRealTurnAtMs = null;
  if (bound !== null || !hasHistoricalCheckpoint) {
    const lim = bound ?? Infinity;
    for (let i = realTurns.length - 1; i >= 0; i -= 1) {
      if (realTurns[i].index < lim) { lastRealTurnAtMs = realTurns[i].tsMs; break; }
    }
  }
  return {
    index: extractIndex(merged, { cwd }), model: modelOf(merged), contextTokens: contextTokens(merged),
    stepCount: Math.max(total, steps.length), lastRealTurnAtMs, realTurns, hasHistoricalCheckpoint,
  };
}

export function commitHandoff({ state = null, record: recArg = null, cascadeId, snapshot, config, now = Date.now(), reason = 'hibernate', armInjection = true, checkpointIdx = null, lastRealTurnAtMs = undefined }) {
  const record = recArg ?? getConversation(state, cascadeId, now);
  const createdAt = iso(now);
  const message = renderSystemMessage(snapshot.index, { budget: config.handoffBudget, now, reason });
  writeJsonAtomic(handoffPath(cascadeId), {
    cascadeId, createdAt, reason, armed: Boolean(armInjection), model: snapshot.model,
    contextTokens: snapshot.contextTokens, stepCount: snapshot.stepCount, files: snapshot.index.files, commands: snapshot.index.commands, message,
  }, { compact: true });

  const hasCp = Number.isInteger(checkpointIdx) && checkpointIdx >= 0;
  const effRealTurnAtMs = lastRealTurnAtMs !== undefined
    ? lastRealTurnAtMs
    : (Array.isArray(snapshot?.realTurns)
      ? resolvePreCompactRealTurnMs({ confirmedCpIdx: hasCp ? checkpointIdx : null, snapshot })
      : (snapshot?.lastRealTurnAtMs ?? (!hasCp && Number.isFinite(record.lastRealUserInputAtMs) ? record.lastRealUserInputAtMs : null)));
  const alreadyDelivered = hasCp && record.lastRecoveryCheckpointIdx === checkpointIdx;
  let recoveryWritten = alreadyDelivered;
  if (armInjection && !alreadyDelivered) {
    const env = buildRecoveryEnvelope({
      cid: cascadeId, scope: record.scope || (record.isSideQuestion ? 'side_question' : 'main'),
      parentCascadeId: record.parentCascadeId, workspaceDir: record.cwd ?? '',
      emberHandoffMsg: message, emberHandoffFiles: snapshot.index.files.length, emberHandoffAt: createdAt,
      lastRealTurnAtMs: effRealTurnAtMs, checkpoint: hasCp ? checkpointIdx : null, epoch: record.recoveryEpoch ?? 0,
    });
    if (env && writeMailbox(cascadeId, env, { pingText: config?.pingText })) {
      recoveryWritten = true;
      if (hasCp) record.lastRecoveryCheckpointIdx = checkpointIdx;
    }
  }
  Object.assign(record, {
    handoffAt: createdAt, handoffFiles: snapshot.index.files.length,
    injectedAtStepIndex: armInjection ? null : (record.injectedAtStepIndex ?? null),
    injectedAt: armInjection ? null : (record.injectedAt ?? null),
  });
  return { index: snapshot.index, message: armInjection ? message : '', recoveryWritten };
}

export function finalizeCompactionRecovery({
  state = null, record = null, cascadeId = null, snapshot = null, config, now = Date.now(),
  reason = 'pre-compact', prevCp = null, cpAfter = null, lastRealTurnAtMs = null, log = () => {},
}) {
  const cid = cascadeId ?? record?.cascadeId;
  const rec = record ?? getConversation(state, cid, now);
  const hasCp = Number.isInteger(cpAfter) && cpAfter >= 0;
  if (hasCp) rec.lastCheckpointIdx = Math.max(rec.lastCheckpointIdx ?? -1, cpAfter);
  syncWatermarkClear(rec, cid, hasCp && cpAfter > 0 ? cpAfter - 1 : Math.max(0, prevCp ?? 0));
  const pendingRelay = readRelay(cid);
  if (!pendingRelay || pendingRelay.status !== 'compacting') invalidatePendingRelayIntent(rec, cid);
  rec.relayWarnedCycle = null; rec.softWarnedCycle = null; rec.warnedTier = null; rec.warnedUserTurnId = null;

  let handoff = null; let recoveryPublished = false; let hadPayload = Boolean(snapshot);
  if (snapshot) {
    try {
      handoff = commitHandoff({ state, record: rec, cascadeId: cid, snapshot, config, now, reason, armInjection: true, checkpointIdx: cpAfter, lastRealTurnAtMs });
      recoveryPublished = Boolean(handoff?.recoveryWritten);
    } catch (err) { log('warn', 'post-compact handoff write failed', { message: err?.message }); }
  }
  if (!recoveryPublished && !(hasCp && rec.lastRecoveryCheckpointIdx === cpAfter)) {
    try {
      const env = buildRecoveryEnvelope({
        cid, scope: rec.scope || (rec.isSideQuestion ? 'side_question' : 'main'),
        parentCascadeId: rec.parentCascadeId, workspaceDir: rec.cwd ?? '',
        emberHandoffMsg: '', emberHandoffFiles: 0, lastRealTurnAtMs, checkpoint: hasCp ? cpAfter : null, epoch: rec.recoveryEpoch ?? 0,
      });
      if (env) {
        hadPayload = true;
        if (writeMailbox(cid, env, { pingText: config?.pingText })) {
          recoveryPublished = true;
          if (hasCp) rec.lastRecoveryCheckpointIdx = cpAfter;
        }
      } else if (!hadPayload && hasCp) {
        rec.lastRecoveryCheckpointIdx = cpAfter;
      }
    } catch { hadPayload = true; }
  }
  if (recoveryPublished || !hadPayload || (hasCp && rec.lastRecoveryCheckpointIdx === cpAfter)) {
    if (rec.pendingRecovery && (!hasCp || rec.pendingRecovery.cp == null || rec.pendingRecovery.cp <= cpAfter)) delete rec.pendingRecovery;
  } else {
    rec.pendingRecovery = { epoch: rec.recoveryEpoch ?? 0, cp: hasCp ? cpAfter : (rec.lastCheckpointIdx ?? null), prevCp, reason, lastRealTurnAtMs, snapshot: snapshot ?? rec.pendingRecovery?.snapshot ?? null };
  }
  return { handoff, recoveryPublished };
}

function retryPendingRecovery(record, config, now = Date.now(), log = () => {}, state = null) {
  const p = record?.pendingRecovery;
  if (!p) return false;
  if ((p.epoch ?? 0) !== (record.recoveryEpoch ?? 0) || (Number.isInteger(p.cp) && record.lastRecoveryCheckpointIdx === p.cp)) { delete record.pendingRecovery; return false; }
  return finalizeCompactionRecovery({ state, record, cascadeId: record.cascadeId, snapshot: p.snapshot ?? null, config, now, reason: p.reason ?? 'pre-compact', prevCp: p.prevCp ?? null, cpAfter: p.cp ?? null, lastRealTurnAtMs: p.lastRealTurnAtMs ?? null, log }).recoveryPublished;
}

export async function writeHandoff({ ls, state, cascadeId, config, now = Date.now(), reason = 'hibernate', armInjection = true }) {
  const rec = getConversation(state, cascadeId, now);
  return commitHandoff({ state, cascadeId, snapshot: await captureHandoffSnapshot({ ls, cascadeId, cwd: rec.cwd ?? null, ignoreText: config?.pingText, stepCountBefore: (rec.stepCount ?? 0) > 0 ? rec.stepCount : null }), config, now, reason, armInjection });
}

export async function probeQuota(ls) {
  if (typeof ls?.getUserStatus !== 'function') return { quota: null, upstreamOffline: false, upstreamError: null };
  const [st, sum] = await Promise.allSettled([Promise.resolve().then(() => ls.getUserStatus()), Promise.resolve().then(() => ls.getUserQuotaSummary?.())]);
  if (st.status !== 'fulfilled') return { quota: null, upstreamOffline: true, upstreamError: st.reason?.message ?? String(st.reason ?? 'GetUserStatus failed') };
  if (typeof ls?.getUserQuotaSummary === 'function' && sum.status === 'rejected' && isUpstreamConnectivityFailure(sum.reason)) {
    return { quota: null, upstreamOffline: true, upstreamError: sum.reason?.message ?? String(sum.reason ?? 'RetrieveUserQuotaSummary failed') };
  }
  const resp = sum.status === 'fulfilled' ? sum.value : null;
  return { quota: mergeQuotaGroups(parseUserStatus(st.value), resp?.response?.groups ?? resp?.data?.groups ?? resp?.groups), upstreamOffline: false, upstreamError: null };
}
export const readQuota = async (ls) => (await probeQuota(ls)).quota;

export function classifyPingFailure(outcome) {
  if (!outcome || outcome.ok) return null;
  if (outcome.reason === 'user_interrupted') return 'user_interrupted';
  if (outcome.reason === 'no_response') return 'timeout';
  const err = String(outcome.error ?? '');
  if (/RESOURCE_EXHAUSTED|\b429\b|quota\s+reached/i.test(err)) return 'quota_exhausted';
  if (/UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT|\b400\b|\b401\b|\b403\b|plan model not specified/i.test(err)) return 'permanent';
  if (/\bEOF\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|connection reset|connection refused|dial tcp|no such host|TLS|loadCodeAssist|network issue connecting to the server|context deadline exceeded|request failed|fetch failed|UNAVAILABLE|\b502\b|\b503\b|\b504\b/i.test(err)) return 'network';
  return 'transient';
}

export function isUpstreamConnectivityFailure(error) {
  if (!error) return false;
  const st = error?.status ?? null; const code = String(error?.code ?? '').toLowerCase();
  if (st === 404 || code === 'unimplemented' || code === 'not_found') return false;
  const msg = String(error?.message ?? error);
  if (st === 400 || st === 401 || st === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT/i.test(msg)) return false;
  if (st === null || st >= 500 || ['unknown', 'internal', 'unavailable', 'deadline_exceeded', 'aborted'].includes(code)) return true;
  return classifyPingFailure({ ok: false, reason: 'send_error', error: msg }) === 'network' || /AbortError|TimeoutError|timed out|returned no response/i.test(msg);
}

export function markNetworkOffline(state, err = null, now = Date.now()) {
  if (!state || typeof state !== 'object') return null;
  const prev = normalizeNetworkState(state.network);
  state.network = { offline: true, checkedAt: iso(now), sinceAt: prev.offline && prev.sinceAt ? prev.sinceAt : iso(now), error: String(err || prev.error || 'upstream unreachable') };
  return state.network;
}

export function markNetworkOnline(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return null;
  state.network = { offline: false, checkedAt: iso(now), sinceAt: null, error: null };
  return state.network;
}

export async function probeUpstreamConnectivity({ ls, state, now = Date.now(), upstreamOffline = false, upstreamError = null, log = () => {} } = {}) {
  const net = normalizeNetworkState(state?.network);
  if (state && typeof state === 'object') state.network = net;
  if (upstreamOffline) { markNetworkOffline(state, upstreamError, now); return { online: false, error: state?.network?.error ?? upstreamError, source: 'quota_probe' }; }
  if (typeof ls?.getLoadCodeAssist !== 'function') {
    if (net.offline && typeof ls?.getUserStatus === 'function') markNetworkOnline(state, now);
    return { online: !state?.network?.offline, error: state?.network?.error ?? null, source: 'stub' };
  }
  const age = (parseTime(net.checkedAt) ?? 0) > 0 ? Math.max(0, now - parseTime(net.checkedAt)) : Infinity;
  if (net.offline && age < OFFLINE_PROBE_COOLDOWN_MS) return { online: false, error: net.error ?? 'upstream unreachable', source: 'cached_offline' };
  if (!net.offline && age < ONLINE_PROBE_TTL_MS) return { online: true, error: null, source: 'cached_online' };
  try {
    const res = await ls.getLoadCodeAssist({ forceRefresh: true }, { timeoutMs: 6000 });
    if (!res || typeof res !== 'object' || (!res.response && Object.keys(res).length === 0)) {
      markNetworkOffline(state, 'GetLoadCodeAssist returned empty response', now);
      return { online: false, error: 'GetLoadCodeAssist returned empty response', source: 'live_empty' };
    }
    if (net.offline) log('info', 'upstream connectivity restored', { sinceAt: net.sinceAt });
    markNetworkOnline(state, now);
    return { online: true, error: null, source: net.offline ? 'live_recovered' : 'live_online' };
  } catch (error) {
    if (!isUpstreamConnectivityFailure(error)) { markNetworkOnline(state, now); return { online: true, error: null, source: 'unsupported' }; }
    const msg = error?.message ?? String(error ?? 'GetLoadCodeAssist failed');
    markNetworkOffline(state, msg, now);
    return { online: false, error: msg, source: 'live_offline' };
  }
}

export function hibernateReasonAfterExpiry(r, { upstreamOffline = false } = {}) {
  if (upstreamOffline) return 'network_offline';
  if (r?.lastPingOk === false && (parseTime(r.lastPingAt) ?? 0) >= lastTouchOf(r)) {
    const k = r.lastPingErrorKind ?? classifyPingFailure({ ok: false, reason: r.lastPingReason, error: r.lastPingError });
    if (k === 'network' || r.lastPingReason === 'network_offline') return 'network_offline';
    if (k === 'timeout' || r.lastPingReason === 'no_response') return 'ping_timeout';
    return 'ping_error';
  }
  return 'cache_expired_idle';
}

export function selectPool(state, summaries, config, now = Date.now(), { activeViewIds = null } = {}) {
  const rawLim = Number(config.maxConcurrentSessions ?? 0);
  const limit = Number.isFinite(rawLim) && rawLim > 0 ? Math.min(10, Math.round(rawLim)) : 0;
  const viewedSet = activeViewIds instanceof Set ? activeViewIds : new Set([state.viewCascadeId, ...(Array.isArray(activeViewIds) ? activeViewIds : [])].filter(Boolean));
  const rows = [];
  for (const s of summaries ?? []) {
    const r = state.conversations?.[s.cascadeId] ?? null;
    if (r?.paused === true) continue;
    const running = isRunning(s.status);
    if (r?.scope === 'subagent' && !running) continue;
    const lastAt = parseTime(s.lastUserInputTime);
    const fresh = lastAt !== null && (now - lastAt) <= effectiveWarmMinutes(r, config) * 60000;
    const warmish = Boolean(r) && (r.state === SCHEDULER_STATE.WARM || r.state === SCHEDULER_STATE.PREHEAT_COMPACT || r.activityPending === true || r.manualWarm === true);
    if (!running && !warmish && !fresh && !viewedSet.has(s.cascadeId)) continue;
    rows.push({ summary: s, tripped: r?.state === SCHEDULER_STATE.TRIPPED, at: lastAt ?? 0 });
  }
  rows.sort((a, b) => (a.tripped === b.tripped ? b.at - a.at : a.tripped ? 1 : -1));
  if (limit === 0) return rows.map((x) => x.summary);
  const pool = rows.slice(0, limit).map((x) => x.summary);
  for (const cid of viewedSet) { const v = (summaries ?? []).find((s) => s.cascadeId === cid); if (v && !pool.some((s) => s.cascadeId === cid)) pool.push(v); }
  return pool;
}

export function computeNextWakeMs({ state, config, now = Date.now(), hasRunning = false } = {}) {
  if (!isArmed(state) || config?.enabled === false) return Infinity;
  if (hasRunning) return Math.max(1000, config.pollIntervalMs ?? 5000);
  const warmGate = config?.warmMinTokens ?? 120000;
  let minWait = Infinity;
  for (const r of Object.values(state?.conversations ?? {})) {
    if (!r || r.paused === true || r.scope === 'subagent') continue;
    if (r.activityPending === true || isRunning(r.status) || r.waitingOnBackground === true) { minWait = Math.min(minWait, Math.max(1000, config.pollIntervalMs ?? 5000)); continue; }
    if (r.pendingQuotaCheck?.dueAt) { const d = parseTime(r.pendingQuotaCheck.dueAt); if (d !== null) minWait = Math.min(minWait, Math.max(1000, d - now)); }
    if (r.state === SCHEDULER_STATE.WARM || r.state === SCHEDULER_STATE.PREHEAT_COMPACT) {
      if (r.state === SCHEDULER_STATE.WARM && (r.contextTokens ?? 0) < warmGate && r.manualWarm !== true) continue;
      const end = parseTime(r.windowEndsAt);
      if (end !== null && end <= now) return 1000;
      const cands = [parseTime(r.nextPingAt), end].filter((t) => t !== null);
      const sendWait = clientSendBarrierWaitMs(r, now);
      if (sendWait > 0) cands.push(now + sendWait);
      const revWait = userRevertBarrierWaitMs(r, now);
      if (revWait > 0) cands.push(now + revWait);
      if (r.unansweredUserTurn === true) {
        const touch = lastTouchOf(r);
        const ttl = Number.isFinite(r.ttlMs) && r.ttlMs > 0 ? r.ttlMs : (config?.ttlFallbackMs ?? 240000);
        if (touch > 0) cands.push(Math.max(now + 1000, touch + Math.round(ttl * 1.1) + 500));
      }
      const exp = parseTime(r.expiringAt);
      if (exp !== null && exp > now && config?.hotCompactEnabled !== false && !r.compactAt
        && (r.contextTokens ?? 0) >= (config?.hotCompactMinTokens ?? 180000) && (r.contextTokens ?? 0) < SERVER_CACHE_LIMIT_TOKENS
        && (r.compactFailedAtStepIndex == null || r.compactFailedAtStepIndex !== r.stepCount)) {
        cands.push(exp);
      }
      if (cands.length) minWait = Math.min(minWait, Math.max(1000, Math.min(...cands) - now));
    }
  }
  return Number.isFinite(minWait) ? Math.min(3600000, minWait) : Infinity;
}

export function createActiveWatermarkPoller({ ls, getState, getConfig, intervalMs = MODE_B_FAST_POLL_MS, log = () => {}, onNotice = () => {} } = {}) {
  let active = false; let timer = null; const inflight = new Set();
  const step = async () => {
    timer = null; if (!active) return;
    const s = getState(); const cfg = getConfig(s); const tasks = [];
    for (const rec of Object.values(s?.conversations ?? {})) {
      if (!rec || rec.scope !== 'main' || rec.paused === true || !isRunning(rec.status)) continue;
      if ((rec.contextTokens ?? 0) < MODE_B_FAST_POLL_MIN_TOKENS || inflight.has(rec.cascadeId)) continue;
      inflight.add(rec.cascadeId);
      tasks.push(pollRunningConversation({ ls, state: s, record: rec, config: cfg, quotaPercent: rec.budgetPercent, log }).then((r) => { if (r?.notice) onNotice(rec.cascadeId, r.notice); }).finally(() => { inflight.delete(rec.cascadeId); }));
    }
    if (tasks.length) await Promise.allSettled(tasks);
    if (active && !timer) { timer = setTimeout(step, intervalMs); timer.unref?.(); }
  };
  return {
    sync(shouldRun) {
      const want = Boolean(shouldRun);
      if (want && !active) { active = true; timer = setTimeout(step, intervalMs); timer.unref?.(); }
      else if (!want && active) { active = false; if (timer) { clearTimeout(timer); timer = null; } }
    },
    stop() { active = false; if (timer) { clearTimeout(timer); timer = null; } },
    isActive: () => active,
  };
}

export function listReadyRelays() {
  try {
    const dir = relayDir(); if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const d = readRelay(f.slice(0, -5)); if (d?.status === 'ready_to_compact') out.push(d);
    }
    return out;
  } catch { return []; }
}

export function relayContinueRequest({ cascadeId, cascadeConfig, template = null }) {
  const stale = isStaleRequestTemplate(template, cascadeConfig);
  const replay = !stale && template && typeof template === 'object' ? { ...template } : {};
  delete replay.items; delete replay.cascadeId;
  const effectiveConfig = replay.cascadeConfig ?? cascadeConfig;
  if (!effectiveConfig?.plannerConfig?.planModel) throw new Error('relay continue requires cascadeConfig.plannerConfig.planModel');
  return { ...replay, cascadeId, items: [{ text: RELAY_CONTINUE_TEXT }], cascadeConfig: effectiveConfig };
}

export async function handleSettledRelay({ ls = null, state, config, settled, now = Date.now() } = {}) {
  const cid = settled?.cid;
  if (!isValidSessionId(cid) || !state) return false;
  const artDir = settled.artifactDir || conversationArtifactDir(cid);
  let record = state.conversations?.[cid] ?? null;
  if (record) syncWatermarkClear(record, cid);

  if (settled.relayReady) {
    const cur = readRelay(cid);
    if (!cur) return false;
    const staleNotice = (settled.anchorSig && cur.anchorSig && settled.anchorSig !== cur.anchorSig)
      || (!settled.anchorSig && Boolean(cur.anchorSig))
      || (settled.armedAtMs != null && cur.armedAtMs != null && settled.armedAtMs !== cur.armedAtMs);
    if (staleNotice) return { ok: false, reason: 'stale_stop_ignored' };
    if (cur.status === 'compacting') return { ok: true, idempotent: true };
    if (cur.status !== 'ready_to_compact') return { ok: false, reason: 'stale_stop_ignored' };
    record ??= getConversation(state, cid, now);
    const key = relayTicketKey(cur);
    const turnOk = cur.userTurnId == null || record.lastUserInputStepIndex == null || cur.userTurnId === record.lastUserInputStepIndex;
    const cpOk = cur.checkpoint == null || (record.lastCheckpointIdx ?? 0) === cur.checkpoint;
    const expOk = !Number.isFinite(cur.expiresAtMs) || now <= cur.expiresAtMs;
    if (record.activeRelayTicketKey && record.activeRelayTicketKey === key && turnOk && cpOk && expOk) {
      return { ok: true, idempotent: true };
    }
    if (!turnOk || !cpOk || !expOk || (cur.anchorSig && isRelaySigBanished(record, cur.anchorSig))) {
      clearRelay(cid, cur.armedAtMs != null ? { armedAtMs: cur.armedAtMs } : {});
      if (!record.activeRelayTicketKey || record.activeRelayTicketKey === key) { record.activeRelayTicketKey = null; record.relayStatus = null; }
      return false;
    }
    record.activeRelayTicketKey = key; record.relayStatus = 'ready';
    if (cur.anchorSig) banishRelaySigs(record, cur.anchorSig);
    return true;
  }
  if (settled.cancelled || (settled.terminationReason && settled.terminationReason !== 'NO_TOOL_CALL')) {
    if (readRelay(cid)?.status === 'compacting') return { ok: true, idempotent: true };
    invalidatePendingRelayIntent(record, cid, { artDir, extraSigs: [settled.anchorSig] });
    return true;
  }

  let curRelay = readRelay(cid);
  const waitingOrListening = curRelay?.status === 'waiting' || (curRelay?.status === 'listening' && settled.fullyIdle !== true);
  if (!settled.voluntaryRelay && !waitingOrListening) return false;

  if ((!record || isUnattached(record)) && typeof ls?.getCascadeTrajectory === 'function') {
    try {
      const sum = typeof ls.getAllCascadeTrajectories === 'function'
        ? listSummaries(await ls.getAllCascadeTrajectories()).find((s) => s.cascadeId === cid) ?? null : null;
      record = await attachConversation({ ls, state, cascadeId: cid, config, summary: sum, lastActiveAt: sum?.lastUserInputTime ?? null, now });
    } catch { /* fall through */ }
  }
  if (!record) return false;

  if (typeof ls?.getAllCascadeTrajectories === 'function') {
    try {
      const sum = listSummaries(await ls.getAllCascadeTrajectories()).find((s) => s.cascadeId === cid) ?? null;
      if (sum) {
        if (sum.isSideQuestion && record.scope !== 'subagent') { record.isSideQuestion = true; record.scope = 'side_question'; }
        if (sum.lastUserInputStepIndex != null && record.lastUserInputStepIndex != null
          && sum.lastUserInputStepIndex !== record.lastUserInputStepIndex && sum.lastUserInputStepIndex !== record.lastRelayInputStepIndex) {
          applyUserReturn({ state, record, summary: sum, now });
          return false;
        }
        if (Number.isFinite(sum.stepCount) && sum.stepCount > (record.stepCount ?? 0)) record.stepCount = sum.stepCount;
      }
    } catch { /* ignore */ }
  }
  if (typeof ls?.getTrajectorySteps === 'function' && record.scope === 'main') {
    try {
      const ref = await refreshConversation({ ls, record, config, now, tailOnly: true });
      const doneTs = parseTime(lastResponseUsageTimestamp(ref.steps));
      if (doneTs !== null && doneTs > 0 && doneTs <= now + 5000) {
        const clamped = Math.min(now, doneTs);
        if (clamped > (parseTime(record.lastTouchAt) ?? 0)) record.lastTouchAt = iso(clamped);
        if (clamped > (parseTime(record.lastResponseAt) ?? 0)) record.lastResponseAt = iso(clamped);
      }
    } catch { /* keep RAM */ }
  }

  if (record.scope !== 'main') {
    if (curRelay) clearRelay(cid, curRelay.armedAtMs != null ? { armedAtMs: curRelay.armedAtMs } : {});
    return false;
  }
  const maxR = config.maxAutoResumesPerUserTurn ?? 3;
  const hotGate = Number(config.hotCompactMinTokens) || 180000;
  const ctx = Number(record.contextTokens) || 0;
  const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : (config.ttlFallbackMs ?? 240000);
  const touch = lastTouchOf(record);
  const isHot = touch > 0 && (now - touch) <= ttl * 1.05;
  const eligible = isArmed(state) && config.enabled !== false && config.hotCompactEnabled !== false && config.autoRelayEnabled !== false
    && record.paused !== true && record.state !== SCHEDULER_STATE.TRIPPED && record.contextOverCacheLimit !== true
    && ctx >= hotGate && ctx < SERVER_CACHE_LIMIT_TOKENS && (record.autoResumeCount ?? 0) < maxR && isHot;

  const liveSigOf = () => anchorRelaySigOf(artDir, cid);

  curRelay = readRelay(cid);
  if (curRelay?.status === 'listening' && settled.fullyIdle !== true) {
    curRelay = updateRelay(cid, {
      status: 'waiting', waitExpiresAtMs: now + 600000,
      expiresAtMs: Math.max(Number(curRelay.expiresAtMs) || 0, now + 600000),
      stepCountAtWait: record.stepCount ?? 0,
    });
  }
  if (curRelay?.status === 'waiting') {
    const expired = Number.isFinite(curRelay.waitExpiresAtMs) && now > curRelay.waitExpiresAtMs;
    const turnMismatch = curRelay.userTurnId != null && record.lastUserInputStepIndex != null && curRelay.userTurnId !== record.lastUserInputStepIndex;
    const cpMismatch = curRelay.checkpoint != null && (record.lastCheckpointIdx ?? 0) !== curRelay.checkpoint;
    if (!eligible || expired || turnMismatch || cpMismatch) {
      invalidatePendingRelayIntent(record, cid, { artDir, extraSigs: [curRelay.anchorSig, settled.anchorSig] });
      return false;
    }
    const liveSig = liveSigOf();
    if (settled.fullyIdle !== true) {
      if (settled.anchorSig && liveSig !== settled.anchorSig) return false;
      if (liveSig && isRelaySigBanished(record, liveSig)) return false;
      updateRelay(cid, {
        ...(liveSig && !curRelay.anchorSig ? { anchorSig: liveSig } : {}),
        ...(curRelay.stepCountAtWait == null ? { stepCountAtWait: record.stepCount ?? 0 } : {}),
        userTurnId: curRelay.userTurnId ?? record.lastUserInputStepIndex ?? null,
        checkpoint: curRelay.checkpoint ?? record.lastCheckpointIdx ?? 0,
        waitExpiresAtMs: curRelay.waitExpiresAtMs ?? (now + 600000),
      });
      record.relayStatus = 'waiting';
      return true;
    }
    if (!liveSig || !settled.anchorSig || liveSig !== settled.anchorSig || isRelaySigBanished(record, liveSig)) {
      if (!liveSig || isRelaySigBanished(record, liveSig)) {
        clearRelay(cid, curRelay.armedAtMs != null ? { armedAtMs: curRelay.armedAtMs } : {});
        record.relayStatus = null;
      }
      return false;
    }
    const baseSteps = curRelay.stepCountAtWait;
    const hadNewSteps = curRelay.refreshSent === true || (Number.isFinite(baseSteps) && (record.stepCount ?? 0) > baseSteps);
    const sigUpdated = !curRelay.anchorSig || liveSig !== curRelay.anchorSig;
    if (!hadNewSteps || sigUpdated) {
      const voluntary = curRelay.voluntary !== false;
      let nextTicket = null;
      const promoted = withRelayLock(cid, () => {
        const latest = readRelay(cid);
        if (!latest || latest.status !== 'waiting' || anchorRelaySigOf(artDir, cid) !== settled.anchorSig) return false;
        nextTicket = {
          ...latest, cid, status: 'ready_to_compact', voluntary,
          userTurnId: record.lastUserInputStepIndex ?? null, checkpoint: record.lastCheckpointIdx ?? 0,
          anchorSig: liveSig, artifactDir: artDir,
          thresholdTokens: voluntary ? hotGate : (Number(latest.thresholdTokens) || Number(config.heavyCompactMinTokens) || 230000),
          armedAtMs: latest.armedAtMs ?? now, stoppedAtMs: now, expiresAtMs: now + Math.max(180000, ttl),
        };
        writeJsonAtomic(relayPath(cid), nextTicket, { compact: true });
        return true;
      });
      if (!promoted) return false;
      record.activeRelayTicketKey = relayTicketKey(nextTicket);
      banishRelaySigs(record, liveSig, curRelay.anchorSig);
      record.relayStatus = 'ready';
      clearAnchorNextAction(artDir, cid);
      return true;
    }
    if (!curRelay.refreshSent) {
      const sent = writeMailbox(cid, buildWatermarkEnvelope({
        kind: 'relay_refresh', epoch: record.recoveryEpoch ?? 0, currentTokens: ctx, thresholdTokens: hotGate, artifactDir: artDir,
        cycle: record.lastCheckpointIdx ?? 0, checkpoint: record.lastCheckpointIdx ?? 0, userTurnId: record.lastUserInputStepIndex ?? null,
      }), { pingText: config?.pingText });
      if (sent) updateRelay(cid, { refreshSent: true });
      return Boolean(sent);
    }
    return false;
  }

  if (!eligible || typeof settled.anchorSig !== 'string' || !settled.anchorSig) return false;
  const liveSig = liveSigOf();
  if (!liveSig || liveSig !== settled.anchorSig || isRelaySigBanished(record, liveSig)) return false;
  if (settled.fullyIdle !== true) {
    withRelayLock(cid, () => {
      writeJsonAtomic(relayPath(cid), {
        cid, status: 'waiting', voluntary: true,
        userTurnId: record.lastUserInputStepIndex ?? null, checkpoint: record.lastCheckpointIdx ?? 0,
        anchorSig: liveSig, stepCountAtWait: record.stepCount ?? 0, refreshSent: false,
        artifactDir: artDir, thresholdTokens: hotGate,
        armedAtMs: now, waitExpiresAtMs: now + 600000, expiresAtMs: now + 600000,
      }, { compact: true });
    });
    record.relayStatus = 'waiting';
    return true;
  }
  let nextTicket = null;
  const signed = withRelayLock(cid, () => {
    if (anchorRelaySigOf(artDir, cid) !== settled.anchorSig) return false;
    nextTicket = {
      cid, status: 'ready_to_compact', voluntary: true,
      userTurnId: record.lastUserInputStepIndex ?? null, checkpoint: record.lastCheckpointIdx ?? 0,
      anchorSig: liveSig, artifactDir: artDir, thresholdTokens: hotGate,
      armedAtMs: now, stoppedAtMs: now, expiresAtMs: now + Math.max(180000, ttl),
    };
    writeJsonAtomic(relayPath(cid), nextTicket, { compact: true });
    return true;
  });
  if (!signed) return false;
  record.activeRelayTicketKey = relayTicketKey(nextTicket);
  banishRelaySigs(record, liveSig);
  record.relayStatus = 'ready';
  clearAnchorNextAction(artDir, cid);
  return true;
}

export async function executeRelayCompactAndResume({
  ls, state, record, config, quota = null, upstreamOffline = false, upstreamError = null,
  now = Date.now(), clock = () => now, log = () => {}, audit = true, save = false, onMutation = null, onAudit = null,
}) {
  const cid = record.cascadeId;
  const maxR = config.maxAutoResumesPerUserTurn ?? 3;
  let ticketMatch = null;
  const abort = (reason, { keepTicket = false } = {}) => { if (!keepTicket) { clearRelay(cid, ticketMatch ?? {}); record.activeRelayTicketKey = null; } record.relayStatus = null; log('info', 'mode B relay aborted', { cascadeId: cid, reason }); if (audit) emitAudit(auditEvent('relay_abort', { cascadeId: cid, reason }, { now: clock() }), onAudit); return { action: 'relay', ok: false, reason, waitMs: config.pollIntervalMs }; };
  if (record.scope !== 'main') return abort('not_main_scope');
  if (record.paused === true) return abort('conversation_paused');
  if (record.contextOverCacheLimit === true || (record.contextTokens ?? 0) >= SERVER_CACHE_LIMIT_TOKENS) {
    return abort('context_over_cache_limit');
  }
  if (!config.enabled || !config.hotCompactEnabled || !config.autoRelayEnabled) return abort('relay_disabled');
  if ((record.autoResumeCount ?? 0) >= maxR) return abort('max_resumes_reached');
  if (record.state === SCHEDULER_STATE.TRIPPED) return abort('tripped');

  const relay = readRelay(cid);
  if (!relay || relay.status !== 'ready_to_compact') return abort('missing_relay_ticket', { keepTicket: true });
  ticketMatch = { armedAtMs: relay.armedAtMs ?? null };
  const nowCheck = clock();
  const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : (config.ttlFallbackMs ?? 240000);
  if (Number.isFinite(relay.expiresAtMs) && nowCheck > relay.expiresAtMs) return abort('relay_ticket_expired');
  const ticketAt = Number(relay.stoppedAtMs ?? relay.armedAtMs ?? 0);
  if (ticketAt > 0 && (nowCheck - ticketAt) > Math.max(180000, Math.round(ttl * 1.05))) return abort('relay_ticket_expired');
  if (relay.userTurnId != null && record.lastUserInputStepIndex != null && relay.userTurnId !== record.lastUserInputStepIndex) return abort('user_turn_mismatch');
  if (relay.checkpoint != null && (record.lastCheckpointIdx ?? 0) !== relay.checkpoint) return abort('checkpoint_mismatch');
  const gate = relay.voluntary
    ? (Number(config.hotCompactMinTokens) || 180000)
    : (Number(relay.thresholdTokens) || Number(config.heavyCompactMinTokens) || 230000);
  if ((record.contextTokens ?? 0) < gate) return abort('context_below_gate');
  const touch = lastTouchOf(record);
  if (!(touch > 0 && (nowCheck - touch) <= ttl * 1.05)) return abort('cache_cold');
  annotateQuota(record, quota);
  if (Number.isFinite(record.budgetPercent) && record.budgetPercent < config.minQuotaPercent) return abort('budget_floor');
  if (!(await probeUpstreamConnectivity({ ls, state, now: clock(), upstreamOffline, upstreamError, log })).online) return abort('upstream_offline');
  const claimToken = `${clock()}-${Math.random().toString(36).slice(2, 8)}`;
  if (!claimReadyRelay(cid, { expectedArmedAtMs: relay.armedAtMs, expectedStoppedAtMs: relay.stoppedAtMs, startedAtMs: clock(), claimToken })) return abort('relay_ticket_invalidated', { keepTicket: true });
  ticketMatch = { claimToken, armedAtMs: relay.armedAtMs ?? null };
  record.relayStatus = 'compacting';
  const compactRes = await runCompact({
    ls, state, record, config, now: clock(), clock, log, audit, decisionReason: 'mode_b_relay', save, onMutation, onAudit, strictPreFlight: true,
    verifyRelay: () => {
      const cur = readRelay(cid);
      return Boolean(cur && cur.status === 'compacting' && cur.claimToken === claimToken && cur.armedAtMs === relay.armedAtMs
        && (!Number.isFinite(cur.expiresAtMs) || clock() <= cur.expiresAtMs)
        && (cur.userTurnId == null || record.lastUserInputStepIndex == null || cur.userTurnId === record.lastUserInputStepIndex)
        && (cur.checkpoint == null || (record.lastCheckpointIdx ?? 0) === cur.checkpoint));
    },
  });
  if (!compactRes.ok) {
    if (compactRes.reason === 'relay_ticket_invalidated') {
      const cur = readRelay(cid);
      return abort('relay_ticket_invalidated', { keepTicket: Boolean(cur && cur.claimToken !== claimToken) });
    }
    return abort(`compact_failed:${compactRes.reason}`);
  }
  if (compactRes.externalActivity === true) return abort('post_compact_external_activity');
  const post = await verifyLiveIdleBeforeMutation({ ls, state, record, config, now: clock(), log, audit, forCompact: true, strict: true, onAudit });
  if (!post.ok) return abort(`post_compact_interrupted:${post.result?.reason ?? 'busy'}`);
  if (record.paused === true) return abort('conversation_paused');
  const postRelay = readRelay(cid);
  if (!postRelay || postRelay.status !== 'compacting' || postRelay.claimToken !== claimToken || postRelay.armedAtMs !== relay.armedAtMs) return abort('relay_ticket_invalidated', { keepTicket: Boolean(postRelay && postRelay.claimToken !== claimToken) });
  if (Number.isFinite(postRelay.expiresAtMs) && clock() > postRelay.expiresAtMs) return abort('relay_ticket_expired');

  const resumeIdx = record.stepCount ?? 0;
  try { await ls.sendUserCascadeMessage(relayContinueRequest({ cascadeId: cid, cascadeConfig: record.cascadeConfig, template: record.requestTemplate ?? null })); }
  catch (err) { return abort(`resume_send_failed:${err?.message ?? 'error'}`); }

  const doneNow = clock();
  clearRelay(cid, ticketMatch);
  record.activeRelayTicketKey = null;
  if (relay.anchorSig) banishRelaySigs(record, relay.anchorSig);
  record.autoResumeCount = (record.autoResumeCount ?? 0) + 1;
  record.lastRelayInputStepIndex = resumeIdx;
  record.relayStatus = 'resuming';
  record.relayWarnedCycle = null; record.softWarnedCycle = null; record.warnedTier = null; record.warnedUserTurnId = null;
  applyConversationRunning({ state, record, summary: { status: RUN_STATUS.RUNNING }, now: doneNow });
  if (audit) emitAudit(auditEvent('relay_resume', { cascadeId: cid, autoResumeCount: record.autoResumeCount, maxResumes: maxR, handoffFiles: record.handoffFiles ?? 0 }, { now: doneNow }), onAudit);
  return { action: 'relay', ok: true, reason: 'relayed', autoResumeCount: record.autoResumeCount, waitMs: config.pollIntervalMs, immediateFlush: true };
}

export async function pollRunningConversation({ ls, state, record, config, quotaPercent = null, now = Date.now(), log = () => {} }) {
  try {
    const ref = await refreshConversation({ ls, record, config, now, tailOnly: true });
    const notice = evaluateActiveWatermark({ state, record, config, quotaPercent, pendingToolTokens: ref.pendingToolTokens ?? 0 });
    return { ok: true, contextTokens: record.contextTokens, pendingToolTokens: ref.pendingToolTokens, notice };
  } catch (err) { log('debug', 'fast running poll failed', { cascadeId: record.cascadeId, message: err?.message }); return { ok: false }; }
}

export async function tick({
  ls, state, config, now = Date.now, log = () => {}, save = true, audit = true, reload = true,
  onMutation = null, onAudit = null, quotaGate = null, activeViewIds = null,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const tickNow = clock();
  if (reload) {
    try { const fresh = loadState(undefined, tickNow, { strict: true }); for (const k of Object.keys(state)) delete state[k]; Object.assign(state, fresh); }
    catch (err) { log('warn', 'could not reload state', { message: err?.message }); }
  }
  if (!isArmed(state) || config.enabled === false) return { action: 'idle', reason: 'not_armed', waitMs: Infinity, mutated: false };

  const summaries = listSummaries(await ls.getAllCascadeTrajectories());
  if (!summaries.length) { if (save) saveState(state); return { action: 'idle', reason: 'no_conversations', waitMs: Infinity, mutated: false }; }
  for (const r of Object.values(state.conversations ?? {})) if (r.pendingQuotaCheck && quotaCheckContaminated(r.pendingQuotaCheck, state, summaries)) r.pendingQuotaCheck = null;

  const readyRelayIds = new Set(listReadyRelays().map((r) => r.cid));
  const pool = selectPool(state, summaries, config, tickNow, { activeViewIds });
  for (const cid of [...readyRelayIds]) {
    if (state.conversations?.[cid]?.paused === true) {
      clearRelay(cid);
      readyRelayIds.delete(cid);
      continue;
    }
    const s = summaries.find((i) => i.cascadeId === cid);
    if (s && !pool.some((i) => i.cascadeId === cid)) pool.unshift(s);
  }

  const needsQuota = !quotaGate || !state.accountHash || readyRelayIds.size > 0 || pool.some((s) => {
    const r = state.conversations?.[s.cascadeId];
    if (!r || isUnattached(r) || r.pendingQuotaCheck || r.activityPending || r.state === SCHEDULER_STATE.TRIPPED) return true;
    const d = decide({ record: r, config, nowMs: tickNow, quotaPercent: r.budgetPercent });
    return d.action === 'ping' || d.action === 'compact';
  });

  let { quota: rawQuota, upstreamOffline, upstreamError } = quotaGate ? quotaGate.cached() : { quota: null, upstreamOffline: false, upstreamError: null };
  if (needsQuota) ({ quota: rawQuota, upstreamOffline, upstreamError } = quotaGate ? await quotaGate.get({ maxAgeMs: 30000 }) : await probeQuota(ls));
  if (upstreamOffline) markNetworkOffline(state, upstreamError, tickNow);
  reconcileAccount({ state, quota: rawQuota, now: tickNow, audit, log, onAudit });
  const quota = quotaWithGroups(rawQuota, state);

  const fastPool = []; const compactPool = [];
  for (const s of pool) {
    const c = state.conversations?.[s.cascadeId] ?? null;
    const eff = c && isWaitingOnBackground(s) ? { ...c, waitingOnBackground: true, lastBackgroundActiveAt: iso(tickNow) } : c;
    const willCompact = readyRelayIds.has(s.cascadeId) || (Boolean(eff) && !isUnattached(eff) && !isRunning(s.status) && decide({ record: eff, config, nowMs: tickNow, quotaPercent: eff.budgetPercent }).action === 'compact');
    (willCompact ? compactPool : fastPool).push(s);
  }

  const results = []; let hasRunning = false; let hasHighWaterRunning = false; let mutated = false; let immediateFlush = false;
  for (const summary of [...fastPool, ...compactPool]) {
    try {
      const res = await tickConversation({ ls, state, config, quota, upstreamOffline, upstreamError, summary, summaries, now: clock, log, audit, save, onMutation, onAudit, relayReady: readyRelayIds.has(summary.cascadeId) });
      results.push(res);
      if (res.action !== 'idle' || res.reason === 'settled' || res.reason === 'user_returned' || res.mutated) mutated = true;
      if (res.immediateFlush || res.action === 'trip' || res.action === 'compact' || res.action === 'relay' || res.learnerUpdated || Boolean(res.tripped)) immediateFlush = true;
      const rec = state.conversations?.[summary.cascadeId];
      if (isRunning(summary.status) || isRunning(rec?.status)) {
        hasRunning = true;
        if (rec?.scope === 'main' && rec.paused !== true && (rec.contextTokens ?? 0) >= MODE_B_FAST_POLL_MIN_TOKENS) hasHighWaterRunning = true;
      }
    } catch (err) { log('warn', 'conversation tick failed', { cascadeId: summary.cascadeId, message: err?.message }); results.push({ action: 'idle', reason: 'error', cascadeId: summary.cascadeId }); }
  }
  if (save && mutated) saveState(state, undefined, clock(), { activeViewIds });

  const nextWake = computeNextWakeMs({ state, config, now: clock(), hasRunning });
  const explicitWaits = results.map((r) => r.waitMs).filter((v) => Number.isFinite(v) && v > 0);
  const waitMs = Number.isFinite(nextWake) ? (explicitWaits.length ? Math.min(nextWake, ...explicitWaits) : nextWake) : (explicitWaits.length ? Math.min(...explicitWaits) : Infinity);
  return { ...(results.find((r) => r.action !== 'idle') ?? results[0] ?? { action: 'idle', reason: 'no_conversations' }), pool: results.length, results, waitMs, mutated, immediateFlush, hasRunning, hasHighWaterRunning };
}

export function syncBackgroundWaitState(record, summary, nowMs, steps = null) {
  if (!record) return false;
  const hasFields = Boolean(summary) && ('notFullyIdle' in summary || 'backgroundTaskCount' in summary);
  const waiting = isWaitingOnBackground(summary) || (!hasFields && !isRunning(summary?.status ?? record.status) && hasRunningBackgroundStep(steps));
  const bgCount = Math.max(0, Number(summary?.backgroundTaskCount) || (waiting ? 1 : 0));
  if (waiting) { record.waitingOnBackground = true; record.backgroundTaskCount = bgCount; record.lastBackgroundActiveAt = iso(nowMs); return true; }
  if (record.waitingOnBackground === true) record.lastBackgroundActiveAt = iso(nowMs);
  record.waitingOnBackground = false; record.backgroundTaskCount = 0;
  return false;
}

export async function tickConversation({
  ls, state, config, quota, upstreamOffline = false, upstreamError = null, summary,
  summaries = [summary], now = Date.now, log = () => {}, audit = true, save = false, onMutation = null, onAudit = null, relayReady = false,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const nowMs = clock();
  let active = summary;
  let record = getConversation(state, active.cascadeId, nowMs);
  syncWatermarkClear(record, active.cascadeId);
  retryPendingRecovery(record, config, nowMs, log, state);
  const wasSide = record.isSideQuestion === true;
  if (active.isSideQuestion !== undefined) {
    record.isSideQuestion = Boolean(active.isSideQuestion);
    if (record.isSideQuestion && record.scope !== 'subagent') record.scope = 'side_question';
  }
  if (active.parentCascadeId) record.parentCascadeId = active.parentCascadeId;
  if (active.workspace) record.cwd = fileUriToPath(active.workspace) ?? record.cwd;
  record.status = active.status;
  if (active.title) record.title = active.title; else if (record.isSideQuestion && !wasSide) record.title = '';
  syncBackgroundWaitState(record, active, nowMs);

  if (isUnattached(record)) {
    try {
      record = await attachConversation({ ls, state, cascadeId: active.cascadeId, config, quota, summary: active, lastActiveAt: active.lastUserInputTime, now: nowMs });
      if (audit) emitAudit(auditEvent('attach', { cascadeId: active.cascadeId, scope: record.scope, model: record.model, contextTokens: record.contextTokens, stepCount: record.stepCount }, { now: nowMs }), onAudit);
    } catch (err) { log('warn', 'attach failed', { cascadeId: active.cascadeId, message: err?.message }); return { action: 'idle', reason: 'attach_failed', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId }; }
    if (isRunning(active.status)) return { action: 'idle', reason: 'conversation_busy', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
  }

  const lastKnown = record.lastUserInputStepIndex;
  const userReturned = hasUserTurnAdvanced(record, active);
  if (lastKnown == null && active.lastUserInputStepIndex != null) {
    record.lastUserInputStepIndex = active.lastUserInputStepIndex;
    if (!record.lastUserInputTime && active.lastUserInputTime) record.lastUserInputTime = active.lastUserInputTime;
  }

  if (userReturned) {
    const sameIdxTimeMoved = lastKnown === active.lastUserInputStepIndex
      && parseTime(active.lastUserInputTime) !== null && parseTime(record.lastUserInputTime) !== null
      && parseTime(active.lastUserInputTime) > parseTime(record.lastUserInputTime) + 500;
    if (record.lastRelayInputStepIndex != null && active.lastUserInputStepIndex === record.lastRelayInputStepIndex && !sameIdxTimeMoved) {
      record.lastUserInputStepIndex = active.lastUserInputStepIndex;
      if (active.lastUserInputTime) record.lastUserInputTime = active.lastUserInputTime;
      record.stepCount = Math.max(record.stepCount ?? 0, active.stepCount ?? 0);
      record.relayStatus = null;
    } else if (!(await absorbOrphanedEmberPing({ ls, state, record, summary: active, config, now: nowMs, log }))) {
      applyUserReturn({ state, record, summary: active, now: nowMs });
      if (audit) emitAudit(auditEvent('user_return', { cascadeId: active.cascadeId, stepCount: active.stepCount }, { now: nowMs }), onAudit);
      return { action: 'idle', reason: 'user_returned', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
    } else {
      active = { ...active, status: record.status, stepCount: record.stepCount, lastUserInputStepIndex: record.lastUserInputStepIndex };
      if (isRunning(record.status)) return { action: 'idle', reason: 'conversation_busy', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
    }
  }
  if (Number.isFinite(active.stepCount) && active.stepCount > 0 && Number.isFinite(record.stepCount) && active.stepCount < record.stepCount && record.lastPingStepIndex == null) {
    bumpRecoveryEpoch(record, active.cascadeId, { maxStepCount: active.stepCount });
    record.stepCount = active.stepCount; record.activityPending = true; record.unansweredUserTurn = false;
    if (!isRunning(active.status)) record.lastUserRevertAt = iso(nowMs);
  }

  if (isRunning(active.status)) {
    record.lastUserRevertAt = null;
    applyConversationRunning({ state, record, summary: active, now: nowMs });
    const grew = Number.isFinite(active.stepCount) && active.stepCount > (record.stepCount ?? 0);
    if (record.contextTokens === null || grew) {
      try {
        const ref = await refreshConversation({ ls, record, config, now: clock() });
        annotateQuota(record, quota);
        evaluateActiveWatermark({ state, record, config, quotaPercent: record.budgetPercent, pendingToolTokens: ref.pendingToolTokens ?? 0 });
      } catch (err) { log('debug', 'running tail refresh failed', { cascadeId: active.cascadeId, message: err?.message }); }
    }
    return { action: 'idle', reason: 'conversation_busy', waitMs: record.scope === 'main' && (record.contextTokens ?? 0) >= MODE_B_FAST_POLL_MIN_TOKENS ? MODE_B_FAST_POLL_MS : config.pollIntervalMs, cascadeId: active.cascadeId, mutated: grew };
  }

  const clientSendMs = parseTime(record.lastClientSendAt);
  const activeInputMs = parseTime(active.lastUserInputTime) ?? 0;
  if (clientSendMs !== null && nowMs >= clientSendMs && (nowMs - clientSendMs) < 12000
    && (parseTime(record.settledAt) ?? 0) < clientSendMs && activeInputMs < clientSendMs - 1500) {
    return { action: 'idle', reason: 'client_send_inflight', waitMs: Math.min(config.pollIntervalMs, 1500), cascadeId: active.cascadeId, mutated: false };
  }

  const grew = Number.isFinite(active.stepCount) && active.stepCount > (record.stepCount ?? 0);
  if (record.activityPending === true || grew) {
    let ref = null;
    try { ref = await refreshConversation({ ls, record, config, now: nowMs }); } catch (err) { log('warn', 'tail refresh failed', { message: err?.message }); }
    if (ref) {
      const settleNow = clock();
      clearPendingQuotaChecks(state);
      annotateQuota(record, quota);
      const prevTouch = lastTouchOf(record);
      const ttl = resolveTtlMs(learnerFor(state, record.model), record.model, config.ttlFallbackMs, record.modelLabel ?? '');
      const tailInfo = inspectTurnTail(ref.steps, { ignoreText: config?.pingText });
      const usage = tailInfo.turnUsage;
      const cached = Number(usage?.cacheReadTokens ?? 0);
      const produced = usage != null && (cached > 0 || Number(usage.inputTokens ?? 0) > 0 || Number(usage.outputTokens ?? 0) > 0);
      record.unansweredUserTurn = Boolean(tailInfo.unansweredUserTurn);

      if (tailInfo.hasTrailingError) {
        const errText = `${tailInfo.trailingError?.shortError ?? ''} ${tailInfo.trailingError?.userErrorMessage ?? ''}`.trim();
        const errKind = classifyPingFailure({ ok: false, reason: 'send_error', error: errText });
        const partAt = parseTime(tailInfo.turnUsageTimestamp);
        if (produced && partAt !== null && partAt <= settleNow) {
          record.lastResponseAt = iso(partAt);
          record.lastTouchAt = iso(Math.max(prevTouch, partAt));
          record.turnHitRate = cacheHitRate(usage) ?? record.turnHitRate ?? null;
        }
        record.settledAt = iso(settleNow); record.activityPending = false; record.settledAfterAccountSwitch = false;
        if (errKind === 'network') {
          const shortErr = tailInfo.trailingError?.shortError || errText || 'upstream unreachable';
          markNetworkOffline(state, shortErr, settleNow);
          Object.assign(record, { lastPingOk: false, lastPingReason: 'network_offline', lastPingErrorKind: 'network', lastPingError: shortErr, lastPingAt: iso(settleNow) });
        }
        const realTouch = Math.max(prevTouch, parseTime(record.lastTouchAt) ?? 0, parseTime(record.lastResponseAt) ?? 0);
        if (!(realTouch > 0 && (settleNow - realTouch) <= Math.round(ttl * 1.1))) {
          return { ...(await runHibernate({ ls, state, record, config, now: settleNow, clock, log, audit, reason: errKind === 'network' ? 'network_offline' : 'ping_error', onAudit })), cascadeId: active.cascadeId, waitMs: config.pollIntervalMs, mutated: true };
        }
        if (record.scope !== 'subagent') {
          startWindow({ record, config, learner: learnerFor(state, record.model), now: settleNow, cacheAnchorMs: realTouch });
          if (record.unansweredUserTurn) record.nextPingAt = null;
          record.state = record.state === SCHEDULER_STATE.TRIPPED ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM;
        } else { record.state = SCHEDULER_STATE.HIBERNATING; record.nextPingAt = null; }
        record.compactAt = null;
        if (audit) emitAudit(auditEvent('settle', { cascadeId: active.cascadeId, stepCount: record.stepCount, model: record.model, contextTokens: record.contextTokens, turnErrorKind: errKind, unansweredUserTurn: record.unansweredUserTurn }, { now: settleNow }), onAudit);
        return { action: 'idle', reason: 'settled', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
      }

      if (!produced) {
        Object.assign(record, { settledAt: iso(settleNow), activityPending: false, settledAfterAccountSwitch: false, compactAt: null });
        if (record.compactedRecently === true || record.scope === 'subagent') {
          record.state = SCHEDULER_STATE.HIBERNATING; record.nextPingAt = null;
        } else if (!(prevTouch > 0 && (settleNow - prevTouch) <= Math.round(ttl * 1.1))) {
          if (record.unansweredUserTurn) {
            Object.assign(record, { state: SCHEDULER_STATE.HIBERNATING, hibernateReason: 'cache_expired_idle', nextPingAt: null });
          } else {
            return { ...(await runHibernate({ ls, state, record, config, now: settleNow, clock, log, audit, reason: 'cache_expired_idle', onAudit })), cascadeId: active.cascadeId, waitMs: config.pollIntervalMs, mutated: true };
          }
        } else {
          startWindow({ record, config, learner: learnerFor(state, record.model), now: settleNow, cacheAnchorMs: prevTouch });
          if (record.unansweredUserTurn) record.nextPingAt = null;
          record.state = record.state === SCHEDULER_STATE.TRIPPED ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM;
        }
        if (audit) emitAudit(auditEvent('settle', { cascadeId: active.cascadeId, stepCount: record.stepCount, model: record.model, contextTokens: record.contextTokens, userTurnCached: false, unansweredUserTurn: record.unansweredUserTurn }, { now: settleNow }), onAudit);
        return { action: 'idle', reason: 'settled', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
      }

      markNetworkOnline(state, settleNow);
      const sDone = parseTime(tailInfo.turnUsageTimestamp);
      const isHistoricalStep = sDone !== null && prevTouch > 0 && sDone <= prevTouch;
      if (!isHistoricalStep) record.lastUserRevertAt = null;
      if (!cached && !isHistoricalStep && Number.isFinite(record.turnGapMs) && record.turnGapMs < 120000 && (record.contextTokens ?? 0) > SERVER_CACHE_LIMIT_TOKENS && !record.settledAfterAccountSwitch && !record.compactedRecently) record.contextOverCacheLimit = true;
      const freshRespAt = isHistoricalStep ? prevTouch : ((sDone !== null && sDone <= settleNow && (settleNow - sDone) < 600000) ? sDone : settleNow);
      const effectiveTouch = Math.max(prevTouch, freshRespAt);
      if (isHistoricalStep && (settleNow - effectiveTouch) > Math.round(ttl * 1.1)) {
        Object.assign(record, { settledAt: iso(settleNow), activityPending: false, settledAfterAccountSwitch: false, compactAt: null });
        return { ...(await runHibernate({ ls, state, record, config, now: settleNow, clock, log, audit, reason: 'cache_expired_idle', onAudit })), cascadeId: active.cascadeId, waitMs: config.pollIntervalMs, mutated: true };
      }
      Object.assign(record, {
        settledAt: iso(settleNow),
        lastResponseAt: isHistoricalStep ? (record.lastResponseAt ?? iso(sDone)) : iso(freshRespAt),
        lastTouchAt: iso(effectiveTouch),
        turnHitRate: cacheHitRate(usage) ?? record.turnHitRate ?? null,
        ...(!isHistoricalStep ? {
          lastHitRate: null, lastPingOk: null, lastPingReason: null, lastPingErrorKind: null, lastPingError: null,
          validPingsInWindow: 0, coldPingsInWindow: 0, consecutiveCacheMisses: 0, consecutivePingErrors: 0,
        } : {}),
        settledAfterAccountSwitch: false, activityPending: false, compactAt: null,
      });
      if (record.state === SCHEDULER_STATE.TRIPPED && (SOFT_TRIPS.has(record.tripReason) || (record.tripReason === 'budget_floor' && Boolean(quota) && record.budgetPercent === null && produced && !isHistoricalStep))) {
        record.state = SCHEDULER_STATE.WARM; record.tripReason = null;
      }
      if (record.scope === 'subagent') { record.state = SCHEDULER_STATE.HIBERNATING; record.nextPingAt = null; }
      else { startWindow({ record, config, learner: learnerFor(state, record.model), now: settleNow, cacheAnchorMs: effectiveTouch }); record.state = record.state === SCHEDULER_STATE.TRIPPED ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM; }
      if (audit) emitAudit(auditEvent('settle', { cascadeId: active.cascadeId, stepCount: record.stepCount, model: record.model, contextTokens: record.contextTokens, userTurnCached: Boolean(cached) }, { now: settleNow }), onAudit);
      if (relayReady && record.scope === 'main') return { ...(await executeRelayCompactAndResume({ ls, state, record, config, quota, upstreamOffline, upstreamError, now: clock(), clock, log, audit, save, onMutation, onAudit })), cascadeId: active.cascadeId, mutated: true };
      return { action: 'idle', reason: 'settled', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
    }
  }

  if (relayReady && record.scope === 'main') return { ...(await executeRelayCompactAndResume({ ls, state, record, config, quota, upstreamOffline, upstreamError, now: clock(), clock, log, audit, save, onMutation, onAudit })), cascadeId: active.cascadeId, mutated: true };

  if (!record.cascadeConfig || record.contextTokens === null || !record.model) {
    try { record = await attachConversation({ ls, state, cascadeId: active.cascadeId, config, quota, summary: active, lastActiveAt: active.lastUserInputTime, now: nowMs }); }
    catch (err) { log('warn', 'attach failed', { cascadeId: active.cascadeId, message: err?.message }); return { action: 'idle', reason: 'attach_failed', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId }; }
  }

  annotateQuota(record, quota);
  const quotaPercent = record.budgetPercent;
  if (record.state === SCHEDULER_STATE.TRIPPED && record.tripReason === 'budget_floor') {
    const recovered = Number.isFinite(quotaPercent) && quotaPercent >= config.minQuotaPercent;
    if (recovered || (Boolean(quota) && quotaPercent === null && record.lastPingErrorKind !== 'quota_exhausted')) {
      record.state = SCHEDULER_STATE.WARM; record.tripReason = null;
      if (audit) emitAudit(auditEvent('recover', { cascadeId: active.cascadeId, reason: recovered ? 'budget_recovered' : 'budget_unmetered', budgetPercent: quotaPercent }, { now: nowMs }), onAudit);
    }
  }
  try { await processPendingQuotaCheck({ ls, state, record, config, summaries, now: nowMs, audit, log, onAudit }); } catch (err) { log('warn', 'quota check failed', { cascadeId: active.cascadeId, message: err?.message }); }

  const decideNow = clock();
  const decision = decide({ record, config, nowMs: decideNow, quotaPercent });
  if (decision.action === 'trip') {
    Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: decision.reason });
    if (audit) emitAudit(auditEvent('trip', { cascadeId: active.cascadeId, reason: decision.reason, quotaPercent }, { now: decideNow }), onAudit);
    return { ...decision, waitMs: config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
  }
  if (decision.action === 'ping' || decision.action === 'compact') {
    const touch = lastTouchOf(record);
    const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
    const hotDeadline = touch > 0 ? touch + Math.round(ttl * 1.1) : 0;
    if (touch > 0 && (decideNow - touch) > ttl * 1.1) {
      return { ...(await runHibernate({ ls, state, record, config, now: decideNow, clock, log, audit, reason: hibernateReasonAfterExpiry(record, { upstreamOffline: upstreamOffline || state.network?.offline === true }), onAudit })), cascadeId: active.cascadeId, waitMs: config.pollIntervalMs, mutated: true };
    }
    const conn = await probeUpstreamConnectivity({ ls, state, now: clock(), upstreamOffline, upstreamError, log });
    if (!conn.online) {
      const offNow = clock();
      const rem = touch > 0 ? Math.max(0, hotDeadline - offNow) : 0;
      Object.assign(record, { lastPingOk: false, lastPingReason: 'network_offline', lastPingErrorKind: 'network', lastPingError: conn.error ?? upstreamError ?? 'upstream unreachable', lastPingAt: iso(offNow) });
      return { action: 'idle', reason: 'upstream_offline', waitMs: rem > 0 ? Math.min(config.pollIntervalMs, Math.max(2000, Math.floor(rem / 2))) : config.pollIntervalMs, cascadeId: active.cascadeId, mutated: true };
    }
    return decision.action === 'ping'
      ? { ...(await runPing({ ls, state, record, config, quota, quotaPercent, summaries, now: clock(), clock, log, audit, save, onMutation, onAudit })), cascadeId: active.cascadeId, mutated: true }
      : { ...(await runCompact({ ls, state, record, config, now: clock(), clock, log, audit, decisionReason: decision.reason, save, onMutation, onAudit })), cascadeId: active.cascadeId, mutated: true };
  }
  if (decision.action === 'hibernate') return { ...(await runHibernate({ ls, state, record, config, now: decideNow, clock, log, audit, reason: decision.reason, onAudit })), cascadeId: active.cascadeId, waitMs: config.pollIntervalMs, mutated: true };
  return { ...decision, waitMs: decision.waitMs ?? Infinity, cascadeId: active.cascadeId, mutated: false };
}

export const pingAnchorGapMs = (record, now = Date.now()) => { const a = lastTouchOf(record); return a > 0 ? Math.max(0, now - a) : 0; };

async function absorbOrphanedEmberPing({ ls, state, record, summary, config, now, log = () => {} }) {
  const stepIdx = summary?.lastUserInputStepIndex;
  if (!Number.isInteger(stepIdx) || stepIdx < 0) return false;
  let tailSteps = null;
  if (typeof ls?.getTrajectorySteps === 'function') {
    try { const p = await ls.getTrajectorySteps(summary.cascadeId, stepIdx); tailSteps = Array.isArray(p?.steps) ? p.steps : []; } catch { tailSteps = null; }
  }
  const isOrphan = Array.isArray(tailSteps) && tailSteps.length > 0 ? isPingOnlySteps(tailSteps, config?.pingText) : (Number.isInteger(record?.lastPingStepIndex) && record.lastPingStepIndex === stepIdx);
  if (!isOrphan) {
    if (Array.isArray(tailSteps) && tailSteps.length > 0 && tailSteps[0]?.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !isIgnoredUserStep(tailSteps[0], config?.pingText)) {
      const ts = lastRealUserInputTimestamp(tailSteps, { fromIndex: stepIdx, ignoreText: config?.pingText });
      if (ts !== null) recordVerifiedRealTurn(record, ts, record.lastCheckpointIdx ?? null);
    }
    return false;
  }

  const tailErr = Array.isArray(tailSteps) ? errorStep(tailSteps) : null;
  if (tailErr) {
    const errText = `${tailErr.shortError ?? ''} ${tailErr.userErrorMessage ?? ''}`.trim();
    if (classifyPingFailure({ ok: false, reason: 'send_error', error: errText }) === 'network') {
      markNetworkOffline(state, tailErr.shortError || errText, now);
      Object.assign(record, { lastPingOk: false, lastPingReason: 'network_offline', lastPingErrorKind: 'network', lastPingError: tailErr.shortError || errText, lastPingAt: iso(now) });
    }
  }
  let healed = false;
  if (stepIdx > 0 && typeof ls?.revertToCascadeStep === 'function' && (!isRunning(summary.status) || Boolean(tailErr))) {
    if (isRunning(summary.status) && tailErr && typeof ls?.cancelCascadeInvocation === 'function') {
      if (typeof ls.getAllCascadeTrajectories === 'function') {
        const liveSum = listSummaries(await ls.getAllCascadeTrajectories().catch(() => null)).find((e) => e.cascadeId === summary.cascadeId);
        if (!liveSum || (Number.isInteger(liveSum.lastUserInputStepIndex) && liveSum.lastUserInputStepIndex > stepIdx)) return false;
      }
      if (typeof ls.getTrajectorySteps === 'function') {
        const ft = (await ls.getTrajectorySteps(summary.cascadeId, stepIdx).catch(() => null))?.steps;
        if (!Array.isArray(ft) || !ft.length || !isPingOnlySteps(ft, config?.pingText) || !errorStep(ft)) return false;
      }
      try { await ls.cancelCascadeInvocation({ cascadeId: summary.cascadeId, killBackgroundTasks: false }); await sleep(250); } catch { /* ignore */ }
    }
    const pre = await verifySafeToRevert({ ls, cascadeId: summary.cascadeId, stepCountBefore: stepIdx, config });
    if (!pre.safe) return false;
    try {
      await ls.revertToCascadeStep(revertRequest({ cascadeId: summary.cascadeId, targetStepIndex: stepIdx - 1, cascadeConfig: record.cascadeConfig }));
      const ref = typeof ls?.getAllCascadeTrajectories === 'function' ? listSummaries(await ls.getAllCascadeTrajectories()).find((e) => e.cascadeId === summary.cascadeId) : null;
      if (ref && ref.stepCount <= stepIdx) {
        Object.assign(record, { status: ref.status, stepCount: ref.stepCount, ...(ref.lastUserInputStepIndex != null ? { lastUserInputStepIndex: ref.lastUserInputStepIndex } : {}), lastPingStepIndex: null, dirtyTail: 0, activityPending: false });
        healed = true;
      }
    } catch (err) { log('warn', 'orphaned ping self-heal revert failed', { cascadeId: summary.cascadeId, message: err?.message }); }
  }
  if (!healed) Object.assign(record, { status: summary.status, lastUserInputStepIndex: stepIdx, stepCount: summary.stepCount ?? record.stepCount, lastPingStepIndex: null, activityPending: false });
  return true;
}

async function verifyLiveIdleBeforeMutation({ ls, state, record, config, now, log, audit, forCompact = false, strict = forCompact, allowManual = false, onAudit = null }) {
  const localBlock = (atMs) => {
    if (record.paused === true) return { ok: false, result: { action: 'idle', reason: 'pre_flight_paused', waitMs: config.pollIntervalMs } };
    if (record.manualCompactInflight === true) return { ok: false, result: { action: 'idle', reason: 'pre_flight_manual_compact', waitMs: config.pollIntervalMs } };
    const sendWait = clientSendBarrierWaitMs(record, atMs);
    if (sendWait > 0) return { ok: false, result: { action: 'idle', reason: 'pre_flight_client_send', waitMs: Math.min(config.pollIntervalMs, Math.max(1000, sendWait)) } };
    const revWait = userRevertBarrierWaitMs(record, atMs);
    if (revWait > 0) return { ok: false, result: { action: 'idle', reason: 'pre_flight_user_revert', waitMs: Math.min(config.pollIntervalMs, Math.max(1000, revWait)) } };
    if (!allowManual && record.unansweredUserTurn === true) return { ok: false, result: { action: 'idle', reason: 'pre_flight_unanswered_user_turn', waitMs: config.pollIntervalMs } };
    return null;
  };
  const preBlock = localBlock(now);
  if (preBlock) return preBlock;
  if (typeof ls?.getAllCascadeTrajectories !== 'function') return { ok: true, live: null };
  let live;
  try {
    live = listSummaries(await ls.getAllCascadeTrajectories()).find((e) => e.cascadeId === record.cascadeId) ?? null;
  } catch {
    return strict
      ? { ok: false, result: { action: 'idle', reason: 'pre_flight_summary_failed', waitMs: config.pollIntervalMs } }
      : { ok: true, live: null };
  }
  const postBlock = localBlock(Date.now());
  if (postBlock && clientSendBarrierWaitMs(record, Date.now()) > 0) return postBlock;
  if (!live) {
    return strict
      ? { ok: false, result: { action: 'idle', reason: 'pre_flight_summary_missing', waitMs: config.pollIntervalMs } }
      : { ok: true, live: null };
  }
  if (hasUserTurnAdvanced(record, live)) {
    if (await absorbOrphanedEmberPing({ ls, state, record, summary: live, config, now, log })) return { ok: false, result: { action: 'idle', reason: 'pre_flight_orphaned_ping_healed', waitMs: config.pollIntervalMs } };
    applyUserReturn({ state, record, summary: live, now });
    if (audit) emitAudit(auditEvent('user_return', { cascadeId: record.cascadeId, stepCount: live.stepCount }, { now }), onAudit);
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_user_returned', waitMs: config.pollIntervalMs } };
  }
  if (isRunning(live.status)) { applyConversationRunning({ state, record, summary: live, now }); return { ok: false, result: { action: 'idle', reason: 'pre_flight_running', waitMs: config.pollIntervalMs } }; }
  if (Number.isFinite(live.stepCount) && live.stepCount > 0 && Number.isFinite(record.stepCount) && live.stepCount !== record.stepCount) {
    if (live.stepCount < record.stepCount && record.lastPingStepIndex == null) {
      bumpRecoveryEpoch(record, record.cascadeId, { maxStepCount: live.stepCount });
      record.lastUserRevertAt = iso(now); record.unansweredUserTurn = false;
    }
    record.activityPending = true; record.stepCount = live.stepCount; syncBackgroundWaitState(record, live, now);
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_step_changed', waitMs: config.pollIntervalMs } };
  }
  const liveBg = isWaitingOnBackground(live);
  if (forCompact && liveBg) { syncBackgroundWaitState(record, live, now); return { ok: false, result: { action: 'idle', reason: 'pre_flight_background_active', waitMs: config.pollIntervalMs } }; }
  if (record.waitingOnBackground === true && !liveBg) { syncBackgroundWaitState(record, live, now); return { ok: false, result: { action: 'idle', reason: 'pre_flight_background_settling', waitMs: Math.min(2500, config.pollIntervalMs) } }; }
  syncBackgroundWaitState(record, live, now);
  return { ok: true, live };
}

async function runPing({ ls, state, record, config, quota, quotaPercent, summaries, now, clock = () => now, log, audit, save = false, onMutation = null, onAudit = null }) {
  const guard = await verifyLiveIdleBeforeMutation({ ls, state, record, config, now: clock(), log, audit, forCompact: false, onAudit });
  if (!guard.ok) return guard.result;
  if (record.cascadeConfigStale === true || !record.cascadeConfig) {
    const liveCfg = await fetchLiveUserConfig({ ls, cascadeId: record.cascadeId, userInputStepIndex: record.lastUserInputStepIndex, model: record.model, pingText: config?.pingText });
    if (liveCfg) { record.cascadeConfig = liveCfg; record.cascadeConfigStale = false; record.cascadeConfigStepIndex = record.lastUserInputStepIndex ?? record.cascadeConfigStepIndex ?? null; }
  }
  const overlapping = Object.values(state.conversations).some((e) => e.pendingQuotaCheck);
  clearPendingQuotaChecks(state);
  const modelBefore = modelQuota(quota, record.model);
  const beforeFrac = modelBefore?.rawFraction ?? modelBefore?.remainingFraction ?? null;
  const startNow = clock();
  const gapMs = pingAnchorGapMs(record, startNow);
  const untilMs = startNow + Math.max(190000, (config.pingSettleTimeoutMs ?? 120000) + 15000);
  record.mutationInFlightUntil = iso(untilMs); record.lastPingStepIndex = record.stepCount;
  if (save) saveState(state, undefined, startNow);
  if (typeof onMutation === 'function') { try { await onMutation({ kind: 'ping', phase: 'start', cascadeId: record.cascadeId, pingText: config.pingText, untilMs }); } catch { /* ignore */ } }

  let outcome;
  try {
    const lateSendWait = clientSendBarrierWaitMs(record, clock());
    if (lateSendWait > 0 || record.manualCompactInflight === true || record.paused === true) {
      record.lastPingStepIndex = null;
      return { action: 'idle', reason: 'pre_flight_client_send', waitMs: Math.min(config.pollIntervalMs, Math.max(1000, lateSendWait || config.pollIntervalMs)) };
    }
    outcome = await pingConversation({
      ls, cascadeId: record.cascadeId, config, cascadeConfig: record.cascadeConfig, template: record.requestTemplate ?? null,
      stepCountBefore: record.stepCount, gapMs,
      wasWaitingOnBackground: Boolean(guard.live ? isWaitingOnBackground(guard.live) : record.waitingOnBackground),
      backgroundTaskCountBefore: Number(guard.live?.backgroundTaskCount ?? record.backgroundTaskCount ?? 0),
      now: Date.now, log: (lvl, msg, ex) => log(lvl, msg, ex),
    });
  } finally {
    record.mutationInFlightUntil = null;
    if (typeof onMutation === 'function') { try { await onMutation({ kind: 'ping', phase: 'end', cascadeId: record.cascadeId }); } catch { /* ignore */ } }
  }

  const doneNow = clock();
  const durationMs = Math.max(0, doneNow - startNow);
  if (outcome.reason === 'user_interrupted') {
    record.lastPingStepIndex = null;
    applyConversationRunning({ state, record, summary: { status: record.status }, now: doneNow });
    if (audit) emitAudit(auditEvent('ping', { cascadeId: record.cascadeId, ok: false, reason: 'user_interrupted', reverted: false, gapMs, durationMs, quotaBefore: beforeFrac, tripped: null }, { now: doneNow }), onAudit);
    return { action: 'ping', reason: 'ping_interrupted', waitMs: config.pollIntervalMs, usage: null, tripped: null };
  }

  const hitRate = cacheShare(outcome.usage);
  const hasUsage = outcome.ok && outcome.usage != null && Number.isFinite(hitRate);
  const obs = hasUsage ? recordPingObservation(state, record.model, { gapMs, usage: outcome.usage, config, label: record.modelLabel ?? modelBefore?.label ?? null }) : null;
  const ttlMs = obs?.ttlMs ?? resolveTtlMs(learnerFor(state, record.model), record.model, config.ttlFallbackMs, record.modelLabel ?? modelBefore?.label ?? '');
  const interval = obs?.pingIntervalMs ?? pingIntervalMs(ttlMs, config.pingIntervalRatio);
  const validHit = hasUsage && hitRate >= config.hitRateThreshold;
  const provenWarm = (record.validPingsInWindow ?? 0) > 0 || (Number.isFinite(record.turnHitRate) && record.turnHitRate >= config.hitRateThreshold);
  const validPingsInWindow = validHit ? (record.validPingsInWindow ?? 0) + 1 : (record.validPingsInWindow ?? 0);
  const coldPingsInWindow = validHit ? (record.coldPingsInWindow ?? 0) : (hasUsage ? (record.coldPingsInWindow ?? 0) + 1 : (record.coldPingsInWindow ?? 0));
  const consecutiveCacheMisses = validHit ? 0 : (hasUsage ? (record.consecutiveCacheMisses ?? 0) + 1 : (record.consecutiveCacheMisses ?? 0));
  const errorKind = classifyPingFailure(outcome);
  if (outcome.ok) markNetworkOnline(state, doneNow);
  else if (errorKind === 'network') markNetworkOffline(state, outcome.error ?? outcome.reason ?? 'network error', doneNow);

  const retryable = errorKind === 'network' || errorKind === 'timeout' || errorKind === 'transient';
  const consecutivePingErrors = outcome.ok ? 0 : (record.consecutivePingErrors ?? 0) + 1;
  const touch = lastTouchOf(record);
  const remHot = touch > 0 ? Math.max(0, touch + Math.round(ttlMs * 1.1) - doneNow) : 0;
  const nextDelayMs = outcome.ok ? interval
    : (retryable && consecutivePingErrors <= 8 && remHot > 4000 ? Math.min(consecutivePingErrors <= 1 ? 8000 : 10000, Math.max(3000, Math.floor(remHot / 2))) : (touch > 0 ? Math.max(1000, remHot + 500) : interval));

  let tripped = null; let evictionRewarmed = false;
  if (errorKind === 'quota_exhausted') tripped = 'budget_floor';
  else if (outcome.ok) {
    const v = evaluateGuard({ budgetPercent: quotaPercent, minQuotaPercent: config.minQuotaPercent, beforeFraction: beforeFrac, afterFraction: null, costPerPingThreshold: config.costPerPingThreshold, usage: outcome.usage, hitRateThreshold: config.hitRateThreshold });
    if (v.tripped) {
      if (v.reasons.length === 1 && v.reasons[0] === 'cache_miss' && provenWarm && consecutiveCacheMisses === 1 && coldPingsInWindow === 1) evictionRewarmed = true;
      else tripped = v.reasons[0];
    }
  }

  const touched = validHit || (outcome.ok && !hasUsage) || evictionRewarmed;
  const sDone = parseTime(outcome.completedAt);
  const touchAt = (sDone !== null && sDone <= doneNow + 5000 && (doneNow - sDone) < 600000) ? sDone : doneNow;

  Object.assign(record, {
    pings: outcome.ok ? (record.pings ?? 0) + 1 : (record.pings ?? 0), validPingsInWindow, coldPingsInWindow, consecutiveCacheMisses,
    lastPingAt: iso(doneNow), lastValidPingAt: validHit || (outcome.ok && !hasUsage) ? iso(touchAt) : record.lastValidPingAt ?? null,
    lastTouchAt: touched ? iso(touchAt) : record.lastTouchAt ?? null, lastGapMs: gapMs, ttlMs, pingIntervalMs: interval,
    nextPingAt: iso((touched ? touchAt : doneNow) + nextDelayMs), state: tripped ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM,
    tripReason: tripped ?? null, dirtyTail: outcome.dirtyTail ?? record.dirtyTail ?? 0,
    lastPingStepIndex: outcome.reverted ? null : (outcome.stepCountBefore ?? record.lastPingStepIndex ?? null),
    stepCount: outcome.reverted ? outcome.stepCountBefore : (outcome.stepCountAfter ?? record.stepCount),
    lastPingOk: outcome.ok, lastPingReason: outcome.ok ? null : (outcome.reason ?? null),
    lastPingErrorKind: outcome.ok ? null : errorKind, lastPingError: outcome.ok ? null : (outcome.error ?? null),
    lastHitRate: hasUsage ? hitRate : (record.lastHitRate ?? null), consecutivePingErrors,
    pendingQuotaCheck: !tripped && beforeFrac !== null && outcome.ok && !overlapping && !isCacheHitPing(outcome.usage, config.hitRateThreshold) && !summaries.some((s) => isRunning(s.status))
      ? { beforeFraction: beforeFrac, dueAt: iso(doneNow + config.quotaSettleMs), firstSample: null, usage: outcome.usage ?? null, evictionRewarmed: Boolean(evictionRewarmed), accountHash: state.accountHash ?? null, totalStepsAtPing: summaries.reduce((t, s) => t + s.stepCount, 0), stepsAtPing: Object.fromEntries(summaries.map(({ cascadeId, stepCount }) => [cascadeId, stepCount])) }
      : null,
  });

  if (audit) {
    emitAudit(auditEvent('ping', {
      cascadeId: record.cascadeId, ok: outcome.ok, reason: outcome.reason ?? null, error: outcome.error ?? null, ...(errorKind ? { errorKind } : {}),
      reverted: outcome.reverted ?? null, dirtyTail: outcome.dirtyTail ?? null,
      usage: outcome.usage ? { inputTokens: outcome.usage.inputTokens, cacheReadTokens: outcome.usage.cacheReadTokens ?? null, outputTokens: outcome.usage.outputTokens } : null,
      hitRate: record.lastHitRate, gapMs, durationMs, quotaBefore: beforeFrac, tripped, ...(evictionRewarmed ? { evictionRewarmed: true } : {}),
    }, { now: doneNow }), onAudit);
  }
  return { action: 'ping', reason: outcome.ok ? (tripped ? `ping_tripped:${tripped}` : 'ping_ok') : (tripped ? `ping_tripped:${tripped}` : `ping_failed:${outcome.reason}`), waitMs: tripped ? config.pollIntervalMs : nextDelayMs, usage: outcome.usage ?? null, tripped, learnerUpdated: Boolean(obs) };
}

function quotaCheckContaminated(p, state, summaries) {
  return (state && p.accountHash !== (state.accountHash ?? null))
    || summaries.some((s) => isRunning(s.status) || s.stepCount > (p.stepsAtPing?.[s.cascadeId] ?? (p.stepsAtPing ? 0 : Infinity)))
    || summaries.reduce((t, s) => t + s.stepCount, 0) > p.totalStepsAtPing;
}

export async function processPendingQuotaCheck({ ls, state, record, config, summaries = [], now = Date.now(), audit = true, log = () => {}, onAudit = null } = {}) {
  const p = record?.pendingQuotaCheck;
  if (!p) return null;
  const discard = () => { record.pendingQuotaCheck = null; return { stage: 'discarded' }; };
  if (quotaCheckContaminated(p, state, summaries)) return discard();
  const due = parseTime(p.dueAt);
  if (due === null || now < due) return null;

  const fresh = await readQuota(ls);
  if (fresh?.accountHash && p.accountHash && fresh.accountHash !== p.accountHash) { if (state) reconcileAccount({ state, quota: fresh, now, log, audit, onAudit }); return discard(); }
  const frac = modelQuota(fresh, record.model)?.rawFraction ?? modelQuota(fresh, record.model)?.remainingFraction ?? null;
  if (!Number.isFinite(frac)) { record.pendingQuotaCheck = null; return { stage: 'unreadable' }; }
  if (!Number.isFinite(p.firstSample) || Math.abs(p.firstSample - frac) > 1e-9) {
    const stage = Number.isFinite(p.firstSample) ? 'unsettled' : 'first';
    record.pendingQuotaCheck = { ...p, firstSample: frac, dueAt: iso(now + config.quotaSettleMs) };
    return { stage };
  }
  record.pendingQuotaCheck = null;
  const verdict = evaluateGuard({
    budgetPercent: budgetPercent(quotaWithGroups(fresh, state), record.model), minQuotaPercent: config.minQuotaPercent,
    beforeFraction: p.beforeFraction ?? null, afterFraction: frac, costPerPingThreshold: config.costPerPingThreshold,
    usage: p.usage ?? null, hitRateThreshold: p.evictionRewarmed ? 0 : config.hitRateThreshold,
  });
  if (verdict.tripped) {
    Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: verdict.reasons[0] });
    if (audit) emitAudit(auditEvent('trip', { cascadeId: record.cascadeId, reason: verdict.reasons[0], detail: 'settled_quota', quotaPercent: verdict.checks[0]?.detail?.budgetPercent }, { now }), onAudit);
  }
  return { stage: 'settled', verdict };
}

export async function runCompact({ ls, state, record, config, now = Date.now(), clock = () => now, log = () => {}, audit = true, decisionReason = 'manual', save = false, onMutation = null, onAudit = null, strictPreFlight = true, verifyRelay = null }) {
  const allowManual = decisionReason === 'manual';
  const guard = await verifyLiveIdleBeforeMutation({ ls, state, record, config, now: clock(), log, audit, forCompact: true, strict: strictPreFlight, allowManual, onAudit });
  if (!guard.ok) return guard.result;
  if (!record.cascadeConfig) {
    const liveCfg = await fetchLiveUserConfig({ ls, cascadeId: record.cascadeId, userInputStepIndex: record.lastUserInputStepIndex, model: record.model, pingText: config?.pingText });
    if (liveCfg) { record.cascadeConfig = liveCfg; record.cascadeConfigStale = false; }
  }
  clearPendingQuotaChecks(state);
  const stepBefore = record.stepCount;
  const prevCp = record.lastCheckpointIdx ?? null;
  const frozenRealMs = record.lastRealUserInputAtMs ?? null;
  const frozenRealCp = record.lastRealUserInputCheckpoint ?? null;
  record.state = SCHEDULER_STATE.PREHEAT_COMPACT;

  let snapshot = null;
  try { snapshot = await captureHandoffSnapshot({ ls, cascadeId: record.cascadeId, cwd: record.cwd ?? null, ignoreText: config?.pingText, prevCp, stepCountBefore: stepBefore }); } catch (err) { log('warn', 'pre-compact capture failed', { message: err?.message }); }

  const startNow = clock();
  const untilMs = startNow + Math.max(195000, (config.compactTimeoutMs ?? 180000) + 15000);
  record.mutationInFlightUntil = iso(untilMs);
  if (save) saveState(state, undefined, startNow);
  const notify = typeof onMutation === 'function' && decisionReason !== 'manual';
  if (notify) { try { await onMutation({ kind: 'compact', phase: 'start', cascadeId: record.cascadeId, untilMs }); } catch { /* ignore */ } }

  let outcome;
  try {
    const finalGuard = await verifyLiveIdleBeforeMutation({ ls, state, record, config, now: clock(), log, audit, forCompact: true, strict: strictPreFlight, allowManual, onAudit });
    if (!finalGuard.ok) {
      if (record.state === SCHEDULER_STATE.PREHEAT_COMPACT && !isRunning(record.status)) record.state = SCHEDULER_STATE.WARM;
      return finalGuard.result;
    }
    if (typeof verifyRelay === 'function' && !verifyRelay()) {
      if (record.state === SCHEDULER_STATE.PREHEAT_COMPACT && !isRunning(record.status)) record.state = SCHEDULER_STATE.WARM;
      return { action: 'compact', ok: false, reason: 'relay_ticket_invalidated', waitMs: config.pollIntervalMs };
    }
    outcome = await compactConversation({ ls, cascadeId: record.cascadeId, config, cascadeConfig: record.cascadeConfig, template: record.requestTemplate ?? null, stepCountBefore: stepBefore, now: Date.now, log: (lvl, m, ex) => log(lvl, m, ex) });
  } finally {
    record.mutationInFlightUntil = null;
    if (notify) { try { await onMutation({ kind: 'compact', phase: 'end', cascadeId: record.cascadeId }); } catch { /* ignore */ } }
  }

  const doneNow = clock();
  if (outcome.reason === 'user_interrupted') {
    applyConversationRunning({ state, record, summary: { status: RUN_STATUS.RUNNING }, now: doneNow });
    if (audit) emitAudit(auditEvent('compact', { cascadeId: record.cascadeId, ok: false, reason: 'user_interrupted', checkpoint: false, handoffFiles: 0 }, { now: doneNow }), onAudit);
    return { action: 'compact', ok: false, reason: 'compact_interrupted', waitMs: config.pollIntervalMs };
  }

  let handoff = null; let externalActivity = outcome.externalActivity === true;
  if (outcome.ok) {
    record.compactAt = iso(doneNow);
    const cpAfter = Number.isInteger(outcome.checkpointIndex) ? outcome.checkpointIndex : null;
    const effRealTurnAtMs = resolvePreCompactRealTurnMs({
      preCp: prevCp, confirmedCpIdx: cpAfter, stepCountBefore: stepBefore,
      cachedMs: frozenRealMs, cachedCp: frozenRealCp, snapshot, snapshotMs: snapshot?.lastRealTurnAtMs ?? null,
    });
    ({ handoff } = finalizeCompactionRecovery({
      state, record, cascadeId: record.cascadeId, snapshot, config, now: doneNow,
      reason: 'pre-compact', prevCp, cpAfter, lastRealTurnAtMs: effRealTurnAtMs, log,
    }));
    let ref = null;
    try { ref = await refreshConversation({ ls, record, config, now: doneNow, tailOnly: true, inCompaction: true }); } catch { record.contextTokens = null; record.contextSource = null; }
    if (!externalActivity && ref?.steps && Number.isInteger(ref.offset) && (ref.offset > stepBefore || isCompactInterrupted(ref.steps.slice(stepBefore - ref.offset)))) externalActivity = true;
    if (!externalActivity) {
      if (Number.isInteger(outcome.compactUserStepIndex)) record.lastUserInputStepIndex = outcome.compactUserStepIndex;
      if (Number.isInteger(outcome.stepCountAfter)) record.stepCount = Math.max(record.stepCount ?? 0, outcome.stepCountAfter);
    }
    Object.assign(record, { compactedRecently: true, state: SCHEDULER_STATE.HIBERNATING, nextPingAt: null, compactAt: iso(doneNow), compactFailedAtStepIndex: null, compactReason: outcome.reason ?? null, handoffFiles: handoff?.index?.files?.length ?? record.handoffFiles ?? 0 });
  } else {
    record.compactFailedAtStepIndex = record.stepCount;
    Object.assign(record, { state: SCHEDULER_STATE.HIBERNATING, hibernateReason: 'compact_failed', nextPingAt: null, compactReason: outcome.reason ?? null });
  }
  if (audit) emitAudit(auditEvent('compact', { cascadeId: record.cascadeId, ok: outcome.ok, reason: outcome.reason ?? null, checkpoint: outcome.checkpoint ?? false, handoffFiles: outcome.ok ? (record.handoffFiles ?? 0) : 0 }, { now: doneNow }), onAudit);
  return { action: 'compact', ok: outcome.ok, reason: outcome.ok ? 'compacted' : `compact_failed:${outcome.reason}`, externalActivity, waitMs: config.pollIntervalMs };
}

async function runHibernate({ ls, state, record, config, now, clock = () => now, log, audit, reason, onAudit = null }) {
  const lastW = parseTime(record.handoffAt);
  if (record.state === SCHEDULER_STATE.HIBERNATING && record.hibernateReason === reason && lastW !== null && now - lastW < 600000) return { action: 'hibernate', reason, waitMs: Infinity, skipped: true };
  let handoff = null;
  try { handoff = await writeHandoff({ ls, state, cascadeId: record.cascadeId, config, now, reason, armInjection: Boolean(record.compactAt || record.compactedRecently) }); } catch (err) { log('warn', 'handoff failed', { message: err?.message }); }
  const doneNow = clock();
  Object.assign(record, { state: SCHEDULER_STATE.HIBERNATING, hibernateReason: reason, handoffAt: iso(doneNow), handoffFiles: handoff?.index?.files?.length ?? record.handoffFiles ?? 0 });
  if (audit) emitAudit(auditEvent('hibernate', { cascadeId: record.cascadeId, reason, handoffFiles: record.handoffFiles }, { now: doneNow }), onAudit);
  return { action: 'hibernate', reason, waitMs: Infinity };
}

export async function runDaemon({ ls, state, config, log = () => {}, now = Date.now, sleepImpl = sleep, lockFile, lock: externalLock = null, shouldStop = () => false, runTick = tick, once = false, onWakeReady = null } = {}) {
  const ownsLock = !externalLock;
  const lock = externalLock ?? acquireLock(lockFile, { label: 'ember-daemon' });
  if (!lock?.ok) { log('info', 'another ember writer holds the lock; standing down', { reason: lock?.reason, holder: lock?.holder }); return { ok: false, reason: 'locked' }; }
  let wakeResolve = null;
  let wakePending = false;
  onWakeReady?.(() => {
    if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
    else { wakePending = true; }
  });
  const waitOrWake = (ms) => {
    if (wakePending) { wakePending = false; return Promise.resolve(); }
    if (!Number.isFinite(ms)) return new Promise((resolve) => { wakeResolve = () => { wakePending = false; resolve(); }; });
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); wakeResolve = null; wakePending = false; resolve(); };
      wakeResolve = done;
      const t = setTimeout(done, Math.max(500, ms));
      t.unref?.();
    });
  };

  let backoff = 5000;
  try {
    while (!shouldStop()) {
      let waitMs = Infinity;
      try { waitMs = (await runTick({ ls, state, config, now, log })).waitMs ?? Infinity; backoff = 5000; }
      catch (err) { log('error', 'tick failed', { message: err?.message, code: err?.code }); waitMs = backoff; backoff = Math.min(60000, backoff * 2); }
      lock.refresh?.();
      if (once || shouldStop()) break;
      await (sleepImpl === sleep ? waitOrWake(waitMs) : sleepImpl(Number.isFinite(waitMs) ? Math.max(500, waitMs) : config.pollIntervalMs));
    }
    return { ok: true };
  } finally { if (ownsLock) lock.release?.(); }
}
