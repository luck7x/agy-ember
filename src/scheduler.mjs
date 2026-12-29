/**
 * The scheduler: time-first, one conversation at a time, and it stops on its own.
 *
 *   ACTIVE ──(idle > warmMinTokens)──> WARM ──(pings every ttl×0.85)──> …
 *      │                                │
 *      │                                └─(window enters last 15%)──> PREHEAT_COMPACT ──> HIBERNATING
 *      │                                                                  (ctx ≥ hotCompactMinTokens)
 *      │                                └─(window enters last 15%, small ctx)──> HIBERNATING
 *      └─(guard trips)──> TRIPPED   (no more paid pings until the user clears it)
 *
 * Rules that come straight from the measurements:
 *   - never compact after the window closes (cold cache = full-price read)
 *   - never ping while the conversation is running (the user is driving it)
 *   - never ping a conversation smaller than `warmMinTokens` (nothing to save)
 *   - one conversation at a time (`maxConcurrentSessions: 1`)
 */

import fs from 'node:fs';
import path from 'node:path';

import { appendAudit, auditEvent } from './audit.mjs';
import { compactConversation } from './compact.mjs';
import { extractIndex, renderMarkdown, renderSystemMessage } from './handoff.mjs';
import { acquireLock } from './lock.mjs';
import { ensureDir, handoffMarkdownPath, handoffPath, writeJsonAtomic } from './paths.mjs';
import { isPingOnlySteps, pingConversation, revertRequest } from './ping.mjs';
import { budgetPercent, mergeQuotaGroups, modelQuota, parseUserStatus } from './quota.mjs';
import { evaluateGuard, cacheHitRate, isCacheHitPing } from './guard.mjs';
import { getConversation, isArmed, learnerFor, loadState, normalizeNetworkState, saveState, setLearner, updateConversation } from './state.mjs';
import {
  cascadeConfigFor, contextTokens, errorStep, hasRunningBackgroundStep, hasUserConfig, inspectTurnTail, isRunning,
  isWaitingOnBackground, lastCheckpointIndex, lastStepTimestamp, lastUsage, lastUsageTimestamp, lastUserInputIndex,
  listSummaries, measureContext, modelOf, numSteps, plannerConfigFromTrajectory, isRichPlannerConfig,
} from './trajectory.mjs';
import { defaultTtlForModel, effectiveWarmMinutes, learnerTtlMs, maxTtlForModel, minTtlForModel, observePing, pingIntervalMs, planWarm, resolveTtlMs } from './ttl.mjs';
import { iso, sleep } from './util.mjs';

/** Above this the server stops serving the prefix from cache, even for the user's own turns. */
export const SERVER_CACHE_LIMIT_TOKENS = 300000;

/**
 * Quiet grace window right after a background task/timer/subagent finishes (`waitingOnBackground`
 * transitions `true -> false`) so the Language Server's reactive wakeup executor can enqueue its
 * `SYSTEM_MESSAGE` and start running without colliding with an incoming ping or hot compaction.
 */
export const POST_BACKGROUND_GRACE_MS = 12000;

/** Reuse a live healthy upstream probe across sibling panes in the same keep-warm wave. */
export const ONLINE_PROBE_TTL_MS = 15000;
/** Throttle read-only recovery probes while the offline Flag is latched (`state.network.offline === true`). */
export const OFFLINE_PROBE_COOLDOWN_MS = 4000;

export const SCHEDULER_STATE = {
  ACTIVE: 'ACTIVE',
  WARM: 'WARM',
  EXPIRING: 'EXPIRING',
  PREHEAT_COMPACT: 'PREHEAT_COMPACT',
  HIBERNATING: 'HIBERNATING',
  TRIPPED: 'TRIPPED',
};

/**
 * The newest moment the server's cache was *actually* touched by this conversation.
 * Prefers direct server-touch timestamps (`lastValidPingAt`, `lastResponseAt`, `lastTouchAt`)
 * over `settledAt` (which includes client poll latency), falling back to `settledAt` only when
 * no direct timestamp exists.
 */
export function lastTouchOf(record) {
  const response = parseTime(record?.lastResponseAt) ?? 0;
  const settled = parseTime(record?.settledAt) ?? 0;
  const turnTouch = response > 0 ? response : settled;
  return Math.max(
    parseTime(record?.lastValidPingAt) ?? 0,
    parseTime(record?.lastTouchAt) ?? 0,
    turnTouch,
  );
}

/** True when a record is a blank skeleton that has never been attached to its trajectory. */
export function isUnattached(record) {
  return Boolean(record)
    && !record.cascadeConfig
    && !record.model
    && record.lastUserInputStepIndex === null
    && (record.stepCount ?? 0) === 0;
}

/**
 * Pure decision function — this is what the tests drive.
 * @returns {{action: 'idle'|'ping'|'compact'|'hibernate'|'trip', reason: string, waitMs?: number}}
 */
export function decide({ record, config, nowMs = Date.now(), quotaPercent = null } = {}) {
  if (!config?.enabled) return { action: 'idle', reason: 'disabled' };
  if (!record) return { action: 'idle', reason: 'no_active_conversation' };
  if (record.state === SCHEDULER_STATE.TRIPPED) return { action: 'idle', reason: `tripped:${record.tripReason ?? 'unknown'}` };
  if (isRunning(record.status)) return { action: 'idle', reason: 'conversation_busy' };

  const windowEndsAt = parseTime(record.windowEndsAt);
  if (windowEndsAt === null) return { action: 'idle', reason: 'no_window' };
  const remaining = windowEndsAt - nowMs;
  // v3: an expired window is settled first — before the account-warm wait and the cache-limit
  // notice — so a conversation that expired hours ago can never sit in WARM saying "保活中 00:00".
  // A record already hibernating stays quiet: its breakpoint was written once, not every tick
  // (measured 2026-12-11: four identical breakpoints in twelve seconds).
  if (remaining <= 0) {
    return record.state === SCHEDULER_STATE.HIBERNATING
      ? { action: 'idle', reason: 'hibernating' }
      : { action: 'hibernate', reason: 'window_closed' };
  }

  if (record.awaitingAccountWarm === true) return { action: 'idle', reason: 'awaiting_account_warm' };
  // The server stopped caching this context; pinging would just buy cold reads.
  if (record.contextOverCacheLimit === true) return { action: 'idle', reason: 'context_over_cache_limit' };

  if (quotaPercent !== null && quotaPercent !== undefined && quotaPercent < config.minQuotaPercent) {
    return { action: 'trip', reason: 'budget_floor', waitMs: config.pollIntervalMs };
  }

  const contextSize = record.contextTokens ?? 0;
  // A conversation the user explicitly asked to keep warm bypasses the automatic gate.
  if (contextSize < config.warmMinTokens && record.manualWarm !== true) return { action: 'idle', reason: 'below_warm_min_tokens' };
  if (record.state === SCHEDULER_STATE.HIBERNATING) return { action: 'idle', reason: 'hibernating' };

  const ttlMs = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
  const interval = Number.isFinite(record.pingIntervalMs) && record.pingIntervalMs > 0
    ? record.pingIntervalMs
    : Math.max(30000, Math.round(ttlMs * config.pingIntervalRatio));
  const touch = lastTouchOf(record);
  const sinceTouch = touch > 0 ? Math.max(0, nowMs - touch) : null;
  const physicallyHot = sinceTouch === null || sinceTouch < ttlMs * 0.95;
  const waitingBg = record.waitingOnBackground === true;
  const bgActiveAt = parseTime(record.lastBackgroundActiveAt) ?? 0;
  const sinceBgActiveMs = !waitingBg && bgActiveAt > 0 ? Math.max(0, nowMs - bgActiveAt) : null;
  const inPostBgGrace = sinceBgActiveMs !== null && sinceBgActiveMs < POST_BACKGROUND_GRACE_MS;

  // "Idle" for the heavy-compaction rule means BOTH the user AND any background task/timer/subagent
  // have stopped — never fire `/compact` (`TERMINAL_CUSTOM_HOOK`) while the conversation is parked
  // waiting on an asynchronous background wakeup.
  const userTouch = Math.max(
    parseTime(record.settledAt) ?? 0,
    parseTime(record.lastResponseAt) ?? 0,
    bgActiveAt,
  );
  const userIdleMs = userTouch > 0 ? Math.max(0, nowMs - userTouch) : null;
  const compactAllowed = config.hotCompactEnabled
    && !waitingBg
    && !inPostBgGrace
    && !record.compactAt
    && (record.compactFailedAtStepIndex === null || record.compactFailedAtStepIndex === undefined || record.compactFailedAtStepIndex !== record.stepCount)
    && contextSize >= config.hotCompactMinTokens;

  // Heavy conversations are compacted as soon as the user has been idle a few minutes (our pings kept
  // the cache warm), instead of burning a dozen 390K pings for 45 minutes.
  if (compactAllowed) {
    const heavyIdleMs = Math.max(1, config.heavyCompactIdleMinutes ?? 6) * 60000;
    if (contextSize >= (config.heavyCompactMinTokens ?? 320000)
      && userIdleMs !== null && userIdleMs >= heavyIdleMs
      && physicallyHot) {
      return { action: 'compact', reason: 'heavy_hot_compaction' };
    }
  }

  // Last-Hot-Slot: compact when the budget window has less time left than one more full ping needs,
  // while the cache is still physically warm — instead of the old 60-second needle.
  if (compactAllowed && remaining <= interval * 1.15 && physicallyHot) {
    return { action: 'compact', reason: 'last_hot_slot' };
  }

  const nextPingAt = parseTime(record.nextPingAt);
  if (nextPingAt !== null && nowMs < nextPingAt) {
    return { action: 'idle', reason: 'not_yet', waitMs: Math.max(1000, nextPingAt - nowMs) };
  }
  if (inPostBgGrace) {
    return {
      action: 'idle',
      reason: 'background_settling',
      waitMs: Math.min(2500, Math.max(1000, POST_BACKGROUND_GRACE_MS - sinceBgActiveMs)),
    };
  }
  return { action: 'ping', reason: 'keep_warm' };
}

/**
 * Which conversation is "the one" right now.
 *
 * An explicit pin wins; otherwise the newest real user message wins. The old version locked onto
 * `activeCascadeId` forever — bind once to an old conversation and the plugin would keep warming it
 * even after the user moved to a different chat. `activeCascadeId` is now only an output of this
 * function (and a fallback when no timestamps are usable), never an input.
 */
export function pickActive(state, summaries) {
  if (!summaries?.length) return null;
  const byId = new Map(summaries.map((summary) => [summary.cascadeId, summary]));

  const pinned = state.pinnedCascadeId ? byId.get(state.pinnedCascadeId) : null;
  if (pinned) return pinned;

  const sorted = [...summaries].sort((a, b) => (parseTime(b.lastUserInputTime) ?? 0) - (parseTime(a.lastUserInputTime) ?? 0));
  const newest = sorted[0] ?? null;
  if (newest && Number.isFinite(parseTime(newest.lastUserInputTime))) return newest;

  const fallback = state.activeCascadeId ? byId.get(state.activeCascadeId) : null;
  return fallback ?? newest;
}

/** Attach = the one expensive read per conversation. Everything after that is tail reads. */
export async function attachConversation({ ls, state, cascadeId, config, quota = null, summary = null, lastActiveAt = null, now = Date.now() }) {
  const json = await ls.getCascadeTrajectory(cascadeId);
  const trajectory = json?.trajectory ?? {};
  let steps = trajectory.steps ?? [];
  let fromIndex = 0;
  const totalSteps = numSteps(json);
  if (totalSteps > steps.length) {
    const tailOffset = Math.max(0, totalSteps - 20);
    try {
      const tail = await ls.getTrajectorySteps(cascadeId, tailOffset);
      if (tail?.steps?.length) {
        steps = tail.steps;
        fromIndex = tailOffset;
      }
    } catch { /* keep the available page */ }
  }
  const model = modelOf({ steps }) ?? modelOf(trajectory);
  const modelLabel = modelQuota(quota, model)?.label ?? null;
  const ttlMs = resolveTtlMs(learnerFor(state, model), model, config.ttlFallbackMs, modelLabel);
  const checkpointIdx = lastCheckpointIndex(steps, fromIndex);
  const measured = measureContext({ steps, fromIndex, checkpointIdx });

  const existing = state.conversations?.[cascadeId] ?? null;
  const userIdx = summary?.lastUserInputStepIndex ?? lastUserInputIndex(steps, fromIndex) ?? existing?.lastUserInputStepIndex ?? null;
  const ignoreText = config?.pingText ?? 'Reply OK only. Do not call any tools.';

  // Extract the renderer's exact `userInput.userConfig` (preferring a cheap tail-only FULL RPC
  // so prompt sections, tool config, and thinking tier match byte-for-byte).
  let cascadeConfig = cascadeConfigFor(
    hasUserConfig(steps, { ignoreText }) ? { steps } : trajectory,
    { model, ignoreText },
  );
  let configSynced = isRichPlannerConfig(cascadeConfig);
  if (!configSynced) {
    const liveConfig = await fetchLiveUserConfig({
      ls,
      cascadeId,
      userInputStepIndex: userIdx,
      model,
      pingText: ignoreText,
    });
    if (liveConfig) {
      cascadeConfig = liveConfig;
      configSynced = true;
    } else {
      try {
        const full = await ls.getCascadeTrajectory(cascadeId, { verbosity: 3 });
        const richer = plannerConfigFromTrajectory(full?.trajectory ?? {});
        if (richer) {
          cascadeConfig = { ...(cascadeConfig ?? {}), plannerConfig: { ...(cascadeConfig?.plannerConfig ?? {}), ...richer } };
          configSynced = isRichPlannerConfig(cascadeConfig);
        }
      } catch {
        // verbosity FULL is a bonus, not a requirement.
      }
    }
  }

  // Anchor the budget window on the conversation's *real* last activity, not on "now". A history
  // conversation from yesterday would otherwise get a fresh 45-minute window and be pinged for
  // nothing; if its window is already over it goes straight to sleep.
  const forced = existing?.manualWarm === true;
  const running = isRunning(summary?.status);
  // Prefer the real server completion timestamp from the newest usage/step in the tail.
  const lastStepAt = parseTime(lastUsageTimestamp(steps)) ?? parseTime(lastStepTimestamp(steps));
  const anchor = Math.max(lastStepAt ?? 0, parseTime(lastActiveAt ?? summary?.lastUserInputTime) ?? 0) || now;
  const targetWarmMinutes = effectiveWarmMinutes(existing, config);
  const windowMs = targetWarmMinutes * 60000;
  const expired = !forced && !running && (now - anchor) > windowMs;

  const plan = planWarm({
    targetWarmMinutes,
    ttlMs,
    ratio: config.pingIntervalRatio,
    expiringRatio: config.expiringRatio,
    nowMs: anchor,
  });
  const userTime = summary?.lastUserInputTime ?? existing?.lastUserInputTime ?? null;
  const waitingBg = isWaitingOnBackground(summary) || (!running && hasRunningBackgroundStep(steps));
  const bgCount = Math.max(0, Number(summary?.backgroundTaskCount) || (waitingBg ? 1 : 0));
  const isSideQuestion = Boolean(summary?.isSideQuestion ?? existing?.isSideQuestion);
  const fallbackExistingTitle = isSideQuestion && !existing?.isSideQuestion ? '' : (existing?.title || '');
  const record = updateConversation(state, cascadeId, {
    title: summary?.title || fallbackExistingTitle,
    isSideQuestion,
    parentCascadeId: summary?.parentCascadeId ?? existing?.parentCascadeId ?? null,
    status: summary?.status ?? existing?.status ?? null,
    waitingOnBackground: waitingBg,
    backgroundTaskCount: bgCount,
    lastBackgroundActiveAt: waitingBg ? iso(now) : (existing?.lastBackgroundActiveAt ?? null),
    lastUserInputStepIndex: userIdx,
    lastUserInputTime: userTime,
    model,
    modelLabel,
    cascadeConfig,
    cascadeConfigStale: !configSynced,
    cascadeConfigStepIndex: configSynced ? userIdx : null,
    contextTokens: measured.tokens ?? contextTokens(trajectory),
    contextSource: measured.source ?? 'generator',
    compactedRecently: measured.compactedRecently === true,
    lastCheckpointIdx: checkpointIdx,
    stepCount: Math.max(totalSteps, fromIndex + steps.length, summary?.stepCount ?? 0),
    settledAt: lastStepAt === null && !lastActiveAt && !summary?.lastUserInputTime ? existing?.settledAt ?? null : iso(anchor),
    lastResponseAt: lastStepAt === null ? (lastActiveAt || summary?.lastUserInputTime ? iso(anchor) : null) : iso(lastStepAt),
    lastTouchAt: lastStepAt === null && !lastActiveAt && !summary?.lastUserInputTime ? existing?.lastTouchAt ?? null : iso(anchor),
    generatorCount: trajectory.generatorMetadata?.length ?? 0,
    turnHitRate: cacheHitRate(lastUsage(steps)) ?? null,
    ttlMs,
    pingIntervalMs: plan.pingIntervalMs,
    windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt),
    nextPingAt: (expired || running) ? null : iso(anchor + plan.pingIntervalMs),
    state: running
      ? SCHEDULER_STATE.ACTIVE
      : (expired ? SCHEDULER_STATE.HIBERNATING : SCHEDULER_STATE.WARM),
    hibernateReason: expired ? 'window_closed' : existing?.hibernateReason ?? null,
    tripReason: null,
    activityPending: running,
    validPingsInWindow: 0,
    coldPingsInWindow: 0,
    consecutiveCacheMisses: 0,
    consecutivePingErrors: 0,
    compactFailedAtStepIndex: null,
    mutationInFlightUntil: null,
    attachedAt: iso(now),
  }, now);
  return record;
}

const SOFT_TRIPS = new Set(['cache_miss', 'marginal_cost']);

/**
 * Unified transition for any active execution (new user message OR background-task / subagent
 * wakeup). Active execution writes fresh KV cache on the server, so prior session-level soft trips
 * and stale hit-rate readings no longer describe this conversation.
 */
export function applyConversationRunning({ state, record, summary, now = Date.now() }) {
  const trip = record.tripReason;
  const keepTrip = record.state === SCHEDULER_STATE.TRIPPED && !SOFT_TRIPS.has(trip);
  if (state) clearPendingQuotaChecks(state);

  Object.assign(record, {
    status: summary?.status ?? record.status,
    waitingOnBackground: false,
    backgroundTaskCount: 0,
    state: keepTrip ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.ACTIVE,
    tripReason: keepTrip ? trip : null,
    activityPending: true,
    awaitingAccountWarm: false,
    contextOverCacheLimit: false,
    compactAt: null,
    compactFailedAtStepIndex: null,
    mutationInFlightUntil: null,
    lastHitRate: null,
    lastPingOk: null,
    lastPingReason: null,
    lastPingErrorKind: null,
    lastPingError: null,
    coldPingsInWindow: 0,
    consecutiveCacheMisses: 0,
    consecutivePingErrors: 0,
    lastSeenAt: iso(now),
  });
  return record;
}

/**
 * A user message means the cache is warm for free — but it also means the conversation may have
 * grown or the user may have switched models. The cached numbers are thrown away here, and the
 * budget window is NOT started yet: the idle clock begins when the agent actually settles, not
 * when the user's message landed.
 */
export function applyUserReturn({ state, record, summary, config, now = Date.now() }) {
  const previousInputAt = parseTime(record.lastUserInputTime);
  const wasAwaiting = record.awaitingAccountWarm === true;
  applyConversationRunning({ state, record, summary, now });

  Object.assign(record, {
    lastUserInputStepIndex: summary.lastUserInputStepIndex ?? record.lastUserInputStepIndex,
    lastUserInputTime: summary.lastUserInputTime ?? record.lastUserInputTime,
    stepCount: summary.stepCount ?? record.stepCount,
    contextTokens: null,
    turnGapMs: previousInputAt ? Math.max(0, now - previousInputAt) : null,
    // The user spoke: whatever account warm-up we were waiting for just happened.
    settledAfterAccountSwitch: wasAwaiting,
    validPingsInWindow: 0,
    coldPingsInWindow: 0,
  });
  state.activeCascadeId = record.cascadeId;
  return record;
}

/**
 * Start (or restart) the budget window from `now`. Callers pass the per-model learner so a
 * Carbon conversation never inherits a Neon-sized interval. When `cacheAnchorMs` is provided (the
 * real server completion timestamp), the first ping is anchored to it while the user's budget
 * window still starts at `now`.
 */
export function startWindow({ record, config, learner = null, now = Date.now(), cacheAnchorMs = null }) {
  const ttlMs = resolveTtlMs(learner, record.model, config.ttlFallbackMs, record.modelLabel ?? '');
  const plan = planWarm({
    targetWarmMinutes: effectiveWarmMinutes(record, config),
    ttlMs,
    ratio: config.pingIntervalRatio,
    expiringRatio: config.expiringRatio,
    nowMs: now,
  });
  const pingAnchor = (Number.isFinite(cacheAnchorMs) && cacheAnchorMs <= now) ? cacheAnchorMs : now;
  const nextPingMs = Math.max(now + 5000, pingAnchor + plan.pingIntervalMs);
  Object.assign(record, {
    ttlMs,
    pingIntervalMs: plan.pingIntervalMs,
    windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt),
    nextPingAt: iso(nextPingMs),
  });
  return record;
}

/** Resolve the readable label and the real budget for the record's current model. */
export function annotateQuota(record, quota) {
  const entry = modelQuota(quota, record.model);
  Object.assign(record, {
    modelLabel: entry?.label ?? record.modelLabel ?? null,
    budgetPercent: budgetPercent(quota, record.model),
    modelRemainingFraction: entry?.remainingFraction ?? null,
  });
  return record;
}

/**
 * Fetch the real user's latest `userInput.userConfig` using a cheap tail-only `FULL` RPC (~5 KB
 * instead of the 1.6 MB full trajectory), ignoring Ember's own ping messages so a reverted or
 * interrupted ping can never overwrite the real user's prompt-section / tool configuration.
 */
async function fetchLiveUserConfig({ ls, cascadeId, userInputStepIndex, model = null, pingText = null }) {
  const ignoreText = pingText ?? 'Reply OK only. Do not call any tools.';
  if (Number.isInteger(userInputStepIndex) && userInputStepIndex >= 0 && typeof ls?.getTrajectorySteps === 'function') {
    try {
      const fullTail = await ls.getTrajectorySteps(cascadeId, userInputStepIndex, { verbosity: 3 });
      const rich = cascadeConfigFor({ steps: fullTail?.steps ?? [] }, { model, ignoreText });
      if (isRichPlannerConfig(rich) && (!model || rich.plannerConfig.planModel === model)) {
        return rich;
      }
    } catch { /* fall through to full trajectory fallback */ }
  }
  if (typeof ls?.getCascadeTrajectory === 'function') {
    try {
      const full = await ls.getCascadeTrajectory(cascadeId, { verbosity: 3 });
      const rich = cascadeConfigFor(full?.trajectory, { model, ignoreText });
      if (isRichPlannerConfig(rich) && (!model || rich.plannerConfig.planModel === model)) {
        return rich;
      }
    } catch { /* keep existing config */ }
  }
  return null;
}

/**
 * Cheap refresh after the conversation moved on: tail steps for the model, the user's config and the
 * real context size.
 *
 * The tail is chosen to cover the newest USER_INPUT **and** the newest CHECKPOINT, because a manual
 * `/compact` invalidates every older measurement. The context then comes from the newest request
 * after the checkpoint (`inputTokens + cacheReadTokens`), or — right after a compaction — from the
 * checkpoint's own summary size. Generator metadata is only a last resort: after a compaction it
 * still reports the pre-compaction size (measured: 458K for a conversation that was just squashed to
 * ~27K).
 */
export async function refreshConversation({ ls, record, config = {}, now = Date.now(), tailOnly = false }) {
  let stepCount = record.stepCount ?? 0;
  const unknownCount = stepCount === 0;
  if (unknownCount) {
    try {
      stepCount = listSummaries(await ls.getAllCascadeTrajectories())
        .find((summary) => summary.cascadeId === record.cascadeId)?.stepCount ?? 0;
    } catch { /* fall back to the first page */ }
  }
  const base = Math.max(0, stepCount - 1);
  const checkpointIdx = record.lastCheckpointIdx ?? null;
  const wanted = Math.min(record.lastUserInputStepIndex ?? base, checkpointIdx ?? base, Math.max(0, stepCount - 8));
  const endOffset = Math.max(0, stepCount - 20);
  let offset = tailOnly || unknownCount ? endOffset : Math.max(0, Math.min(base, wanted));
  let tail = await ls.getTrajectorySteps(record.cascadeId, offset);
  if (offset < endOffset && offset + (tail?.steps?.length ?? 0) < stepCount) {
    offset = endOffset;
    tail = await ls.getTrajectorySteps(record.cascadeId, offset);
  }
  const steps = tail?.steps ?? [];
  if (!steps.length) throw new Error('empty trajectory tail');

  const ignoreText = config?.pingText ?? 'Reply OK only. Do not call any tools.';
  const model = modelOf({ steps }) ?? record.model ?? null;
  const modelChanged = Boolean(model && record.model && model !== record.model);
  if (modelChanged && record.requestTemplate?.cascadeConfig?.plannerConfig?.planModel !== model) {
    record.requestTemplate = null;
  }

  const foundUserIdx = lastUserInputIndex(steps, offset);
  const userIdx = record.lastUserInputStepIndex ?? foundUserIdx;
  const userTurnAdvanced = Number.isInteger(userIdx) && userIdx !== record.cascadeConfigStepIndex;

  let cascadeConfig;
  let configSynced = false;
  if (hasUserConfig(steps, { ignoreText })) {
    cascadeConfig = cascadeConfigFor({ steps }, { model, ignoreText });
    configSynced = isRichPlannerConfig(cascadeConfig);
  } else if (!modelChanged && record.cascadeConfig) {
    cascadeConfig = record.cascadeConfig;
  } else {
    cascadeConfig = model ? { plannerConfig: { planModel: model } } : record.cascadeConfig ?? null;
  }

  // v3.5: PROD_UI step tails strip `userInput.userConfig`. Re-fetch the live `FULL` userConfig
  // whenever we lack a rich config, whenever plugins/accounts marked it stale, OR whenever a new
  // real user turn landed — otherwise a stale config from before a plugin/client update keeps a
  // different system prompt prefix and guarantees 0% cache hits on every ping.
  if (!configSynced && (!isRichPlannerConfig(cascadeConfig) || record.cascadeConfigStale === true || userTurnAdvanced)) {
    const liveConfig = await fetchLiveUserConfig({
      ls,
      cascadeId: record.cascadeId,
      userInputStepIndex: userIdx,
      model,
      pingText: ignoreText,
    });
    if (liveConfig) {
      cascadeConfig = liveConfig;
      configSynced = true;
    }
  }

  const foundCheckpoint = lastCheckpointIndex(steps, offset);
  const effectiveCheckpoint = foundCheckpoint ?? checkpointIdx;
  const measured = measureContext({ steps, fromIndex: offset, checkpointIdx: effectiveCheckpoint });

  let context = measured.tokens;
  let source = measured.source;
  let generatorCount = record.generatorCount ?? 0;
  // Only when the steps tell us nothing at all do we trust the (possibly stale) generator metadata.
  if (context === null && effectiveCheckpoint === null) {
    try {
      const from = Math.max(0, generatorCount - 1);
      const generator = await ls.getGeneratorMetadata(record.cascadeId, from);
      const entries = generator?.generatorMetadata ?? [];
      if (entries.length) {
        generatorCount = from + entries.length;
        context = contextTokens({ generatorMetadata: entries }) ?? null;
        if (context !== null) source = 'generator';
      }
    } catch {
      // keep whatever we had
    }
  }

  Object.assign(record, {
    model,
    cascadeConfig,
    ...(configSynced ? { cascadeConfigStale: false, cascadeConfigStepIndex: userIdx ?? record.cascadeConfigStepIndex ?? null } : {}),
    contextTokens: context ?? record.contextTokens ?? null,
    contextSource: source ?? record.contextSource ?? null,
    compactedRecently: measured.compactedRecently === true,
    lastCheckpointIdx: effectiveCheckpoint,
    lastUserInputStepIndex: userIdx,
    generatorCount,
    stepCount: offset + steps.length,
    lastSeenAt: iso(now),
    turnHitRate: cacheHitRate(lastUsage(steps)) ?? record.turnHitRate ?? null,
  });
  return { record, steps, usage: lastUsage(steps), measured };
}

/** Fold one ping observation into the right per-model bucket. */
export function recordPingObservation(state, model, { gapMs, usage, config, label = null }) {
  const current = learnerFor(state, model);
  const minTtl = minTtlForModel(model, label ?? '');
  const maxTtl = maxTtlForModel(model, label ?? '');
  const fallbackTtl = defaultTtlForModel(model, config.ttlFallbackMs, label ?? '');
  const learner = observePing(current, {
    gapMs,
    usage,
    hitRateThreshold: config.hitRateThreshold ?? 0.5,
    minTtlMs: minTtl,
    maxTtlMs: maxTtl,
    defaultTtlMs: fallbackTtl,
  });
  let ttlMs = learnerTtlMs(learner, fallbackTtl);
  // A cold miss may only ever *lower* the estimate, and nothing may leave [minTtl, maxTtl].
  const cached = Number(usage?.cacheReadTokens ?? 0);
  const hitRate = cacheHitRate(usage);
  const warmEnough = Number.isFinite(hitRate) && hitRate >= (config.hitRateThreshold ?? 0.5);
  if (!(cached > 0) || !warmEnough) ttlMs = Math.min(ttlMs, fallbackTtl);
  ttlMs = Math.min(Math.max(ttlMs, minTtl), maxTtl);
  setLearner(state, model, { ...learner, label: label ?? current.label ?? null });
  return { learner, ttlMs, pingIntervalMs: pingIntervalMs(ttlMs, config.pingIntervalRatio) };
}

/**
 * Did the signed-in account change?
 *
 * Primary signal: a short hash of the account identity. Fallback for builds that expose no account
 * field: every model's remainingFraction jumping up by more than 10 points (usage only goes down,
 * so a jump means a different account).
 */
export function detectAccountSwitch(state, quota) {
  if (!quota) return { switched: false, reason: 'no-quota' };

  const incoming = quota.accountHash ?? null;
  const known = state.accountHash ?? null;
  const hashChanged = Boolean(incoming && known && incoming !== known);
  if (incoming) state.accountHash = incoming;
  if (hashChanged) {
    state.quotaGroups = null;
    return { switched: true, reason: 'account_changed' };
  }

  // v3: when both hashes exist and agree, this is the *same* account — a rising remainingFraction is
  // the 5-hour window resetting, never a switch. The quota-jump heuristic is only for builds that
  // expose no account identity at all.
  if (incoming && known) return { switched: false, reason: 'account_same' };

  // Neither hash is available. A rising remainingFraction can never distinguish a new account from
  // the 5-hour window rolling over (both jump upward, and a reset can start from any fraction), so a
  // fraction jump alone is not evidence of a switch. Staying armed is the cheaper mistake: a
  // genuinely cold prefix is caught by the zero cold-ping gate on the first real ping.
  const fractions = (quota.models ?? [])
    .map((entry) => entry.remainingFraction)
    .filter((value) => Number.isFinite(value));
  if (fractions.length) state.lastRemainingFraction = Math.min(...fractions);
  return { switched: false, reason: incoming || known ? 'account_same' : 'no-signal' };
}

/** Clear the trips a new account invalidates; the rest stay sticky. */
function clearPendingQuotaChecks(state) {
  for (const record of Object.values(state.conversations ?? {})) record.pendingQuotaCheck = null;
}

export function clearAccountTrips(state, now = Date.now()) {
  state.quotaGroups = null;
  state.quotaAccountChangedAt = now;
  clearPendingQuotaChecks(state);
  let cleared = 0;
  for (const record of Object.values(state.conversations ?? {})) {
    record.budgetPercent = null;
    record.modelRemainingFraction = null;
    if (record.state !== SCHEDULER_STATE.TRIPPED) continue;
    if (!['budget_floor', 'cache_miss', 'marginal_cost'].includes(record.tripReason)) continue;
    record.state = SCHEDULER_STATE.ACTIVE;
    record.tripReason = null;
    record.contextOverCacheLimit = false;
    cleared += 1;
  }
  return cleared;
}

export function reconcileAccount({ state, quota, now = Date.now(), audit = true, log = () => {} }) {
  const previous = state.accountHash;
  const event = detectAccountSwitch(state, quota);
  if (event.switched) {
    const cleared = clearAccountTrips(state, now);
    let waiting = 0;
    for (const record of Object.values(state.conversations ?? {})) {
      record.requestTemplate = null;
      record.cascadeConfigStale = true;
      if (record.state === SCHEDULER_STATE.TRIPPED) continue;
      record.awaitingAccountWarm = true;
      waiting += 1;
    }
    if (audit) appendAudit(auditEvent('account_switch', { reason: event.reason, cleared, waiting }, { now }));
    log('info', 'account switch detected', { cleared, waiting });
  }
  return previous !== state.accountHash;
}

export function quotaWithGroups(quota, state) {
  if (quota?.groupFallback?.length) return quota; // direct LS samples win over cached renderer data
  const saved = state?.quotaGroups;
  return quota?.accountHash && saved?.accountHash === quota.accountHash
    ? mergeQuotaGroups(quota, saved.groups) : quota;
}

/** Capture pre-compaction / hibernation file & command anchors in memory before mutating. */
export async function captureHandoffSnapshot({ ls, cascadeId, cwd = null }) {
  const json = await ls.getCascadeTrajectory(cascadeId);
  const trajectory = json?.trajectory ?? {};
  let steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  const totalSteps = numSteps(json);
  if (totalSteps > steps.length && typeof ls.getTrajectorySteps === 'function') {
    const tailOffset = Math.max(steps.length, totalSteps - 60);
    try {
      const tail = await ls.getTrajectorySteps(cascadeId, tailOffset);
      if (tail?.steps?.length) steps = [...steps, ...tail.steps];
    } catch { /* keep available steps */ }
  }
  const mergedTrajectory = steps === trajectory.steps ? trajectory : { ...trajectory, steps };
  const index = extractIndex(mergedTrajectory, { cwd });
  return {
    index,
    model: modelOf(mergedTrajectory),
    contextTokens: contextTokens(mergedTrajectory),
    stepCount: Math.max(totalSteps, steps.length),
  };
}

/** Persist a captured handoff snapshot and optionally arm one-shot `PreInvocation` injection. */
export function commitHandoff({ state, cascadeId, snapshot, config, now = Date.now(), reason = 'hibernate', armInjection = true }) {
  const record = getConversation(state, cascadeId, now);
  const createdAt = iso(now);
  const message = renderSystemMessage(snapshot.index, { budget: config.handoffBudget, now, reason });
  const payload = {
    cascadeId,
    createdAt,
    reason,
    armed: Boolean(armInjection),
    injectedAt: null,
    injectedAtStepIndex: null,
    model: snapshot.model,
    contextTokens: snapshot.contextTokens,
    stepCount: snapshot.stepCount,
    files: snapshot.index.files,
    commands: snapshot.index.commands,
    message,
  };
  writeJsonAtomic(handoffPath(cascadeId), payload);
  const markdownFile = handoffMarkdownPath(cascadeId);
  ensureDir(path.dirname(markdownFile));
  fs.writeFileSync(markdownFile, renderMarkdown(snapshot.index, { cascadeId, now }), 'utf8');

  Object.assign(record, {
    handoffAt: createdAt,
    handoffFiles: snapshot.index.files.length,
    handoffMessage: armInjection ? message : '',
    injectedAtStepIndex: armInjection ? null : (record.injectedAtStepIndex ?? null),
    injectedAt: armInjection ? null : (record.injectedAt ?? null),
  });
  return { index: snapshot.index, message: record.handoffMessage };
}

/** Write the handoff index and (when `armInjection` is true) arm the one-shot injection. */
export async function writeHandoff({ ls, state, cascadeId, config, now = Date.now(), reason = 'hibernate', armInjection = true }) {
  const record = getConversation(state, cascadeId, now);
  const snapshot = await captureHandoffSnapshot({ ls, cascadeId, cwd: record.cwd ?? null });
  return commitHandoff({ state, cascadeId, snapshot, config, now, reason, armInjection });
}

/**
 * Read user quota while also detecting whether the Language Server could reach Google's upstream
 * API. When `GetUserStatus` rejects (e.g. local network drop, proxy restart, `loadCodeAssist: EOF`),
 * we know upstream is offline BEFORE mutating any trajectory with `SendUserCascadeMessage`.
 */
export async function probeQuota(ls) {
  if (typeof ls?.getUserStatus !== 'function') {
    return { quota: null, upstreamOffline: false, upstreamError: null };
  }
  const [status, summary] = await Promise.allSettled([
    Promise.resolve().then(() => ls.getUserStatus()),
    Promise.resolve().then(() => ls.getUserQuotaSummary?.()),
  ]);
  if (status.status !== 'fulfilled') {
    const err = status.reason;
    const message = err?.message ?? String(err ?? 'GetUserStatus failed');
    return { quota: null, upstreamOffline: true, upstreamError: message };
  }
  if (typeof ls?.getUserQuotaSummary === 'function' && summary.status === 'rejected' && isUpstreamConnectivityFailure(summary.reason)) {
    const err = summary.reason;
    const message = err?.message ?? String(err ?? 'RetrieveUserQuotaSummary failed');
    return { quota: null, upstreamOffline: true, upstreamError: message };
  }
  const parsed = parseUserStatus(status.value);
  const response = summary.status === 'fulfilled' ? summary.value : null;
  const quota = mergeQuotaGroups(parsed, response?.response?.groups ?? response?.data?.groups ?? response?.groups);
  return { quota, upstreamOffline: false, upstreamError: null };
}

export async function readQuota(ls) {
  return (await probeQuota(ls)).quota;
}

/**
 * Classify a failed ping into an actionable failure category rather than treating all errors alike.
 * @returns {'user_interrupted'|'quota_exhausted'|'permanent'|'network'|'timeout'|'transient'|null}
 */
export function classifyPingFailure(outcome) {
  if (!outcome || outcome.ok) return null;
  if (outcome.reason === 'user_interrupted') return 'user_interrupted';
  if (outcome.reason === 'no_response') return 'timeout';
  const err = String(outcome.error ?? '');
  if (/RESOURCE_EXHAUSTED|\b429\b|quota\s+reached/i.test(err)) return 'quota_exhausted';
  if (/UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT|\b400\b|\b401\b|\b403\b|plan model not specified/i.test(err)) {
    return 'permanent';
  }
  if (/\bEOF\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|connection reset|connection refused|dial tcp|no such host|TLS|loadCodeAssist|network issue connecting to the server|context deadline exceeded|request failed|fetch failed|UNAVAILABLE|\b502\b|\b503\b|\b504\b/i.test(err)) {
    return 'network';
  }
  return 'transient';
}

/**
 * True when an RPC error indicates the Language Server cannot reach Google's upstream CloudCode API
 * (as opposed to `404/unimplemented` on an older build or `401/403` permanent auth failure).
 */
export function isUpstreamConnectivityFailure(error) {
  if (!error) return false;
  const status = error?.status ?? null;
  const code = String(error?.code ?? '').toLowerCase();
  if (status === 404 || code === 'unimplemented' || code === 'not_found') return false;
  const msg = String(error?.message ?? error);
  if (status === 400 || status === 401 || status === 403 || /UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT/i.test(msg)) {
    return false;
  }
  if (status === null || status >= 500 || ['unknown', 'internal', 'unavailable', 'deadline_exceeded', 'aborted'].includes(code)) {
    return true;
  }
  if (classifyPingFailure({ ok: false, reason: 'send_error', error: msg }) === 'network') return true;
  return /AbortError|TimeoutError|timed out|returned no response/i.test(msg);
}

/** Latch the global upstream-offline Flag (`1`) so no conversation mutates trajectories while offline. */
export function markNetworkOffline(state, errorText = null, now = Date.now()) {
  if (!state || typeof state !== 'object') return null;
  const prev = normalizeNetworkState(state.network);
  state.network = {
    offline: true,
    checkedAt: iso(now),
    sinceAt: prev.offline && prev.sinceAt ? prev.sinceAt : iso(now),
    error: String(errorText || prev.error || 'upstream unreachable'),
  };
  return state.network;
}

/** Reset the global upstream-offline Flag (`0`) once live upstream reachability is confirmed. */
export function markNetworkOnline(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return null;
  state.network = {
    offline: false,
    checkedAt: iso(now),
    sinceAt: null,
    error: null,
  };
  return state.network;
}

/**
 * Zero-token pre-mutation upstream connectivity gate (`GetLoadCodeAssist({ forceRefresh: true })`).
 *
 * Never called on 5-second idle ticks: runs ONLY right before an actual `SendUserCascadeMessage`
 * (ping or hot compaction) while the KV cache still has hot headroom.
 * - Normal (`Flag = 0`): memoized for 15 s across sibling panes; even the very first offline shot is
 *   caught before mutating the trajectory and immediately latches `Flag = 1`.
 * - Offline (`Flag = 1`): blocks all mutations and runs read-only recovery probes (4 s cooldown across
 *   panes) until either upstream answers (`Flag -> 0`) or the hot cache window expires into hibernation.
 */
export async function probeUpstreamConnectivity({
  ls,
  state,
  now = Date.now(),
  upstreamOffline = false,
  upstreamError = null,
  log = () => {},
} = {}) {
  const net = normalizeNetworkState(state?.network);
  if (state && typeof state === 'object') state.network = net;

  if (upstreamOffline) {
    markNetworkOffline(state, upstreamError, now);
    return { online: false, error: state?.network?.error ?? upstreamError ?? 'upstream unreachable', source: 'quota_probe' };
  }

  if (typeof ls?.getLoadCodeAssist !== 'function') {
    if (net.offline && typeof ls?.getUserStatus === 'function') {
      markNetworkOnline(state, now);
    }
    return { online: !state?.network?.offline, error: state?.network?.error ?? null, source: 'stub' };
  }

  const lastChecked = parseTime(net.checkedAt) ?? 0;
  const ageMs = lastChecked > 0 ? Math.max(0, now - lastChecked) : Infinity;

  if (net.offline) {
    if (ageMs < OFFLINE_PROBE_COOLDOWN_MS) {
      return { online: false, error: net.error ?? 'upstream unreachable', source: 'cached_offline' };
    }
  } else if (ageMs < ONLINE_PROBE_TTL_MS) {
    return { online: true, error: null, source: 'cached_online' };
  }

  try {
    const res = await ls.getLoadCodeAssist({ forceRefresh: true }, { timeoutMs: 6000 });
    if (!res || typeof res !== 'object' || (!res.response && Object.keys(res).length === 0)) {
      const msg = 'GetLoadCodeAssist returned empty response';
      markNetworkOffline(state, msg, now);
      return { online: false, error: msg, source: 'live_empty' };
    }
    if (net.offline) {
      log('info', 'upstream connectivity restored; clearing offline flag', { sinceAt: net.sinceAt });
    }
    markNetworkOnline(state, now);
    return { online: true, error: null, source: net.offline ? 'live_recovered' : 'live_online' };
  } catch (error) {
    if (!isUpstreamConnectivityFailure(error)) {
      markNetworkOnline(state, now);
      return { online: true, error: null, source: 'unsupported' };
    }
    const msg = error?.message ?? String(error ?? 'GetLoadCodeAssist failed');
    markNetworkOffline(state, msg, now);
    return { online: false, error: msg, source: 'live_offline' };
  }
}

/**
 * Determine the truthful hibernation cause when the Zero Cold-Ping Gate fires (`sinceTouch > ttl*1.1`).
 * Only attributes the expiry to a network/ping failure when upstream is offline right now OR the
 * failure actually occurred after the last valid cache touch (inside this idle stretch).
 */
export function hibernateReasonAfterExpiry(record, { upstreamOffline = false } = {}) {
  if (upstreamOffline) return 'network_offline';
  if (record?.lastPingOk === false) {
    const touchMs = lastTouchOf(record);
    const failMs = parseTime(record.lastPingAt) ?? 0;
    if (failMs >= touchMs) {
      const kind = record.lastPingErrorKind ?? classifyPingFailure({
        ok: false,
        reason: record.lastPingReason,
        error: record.lastPingError,
      });
      if (kind === 'network' || record.lastPingReason === 'network_offline') return 'network_offline';
      if (kind === 'timeout' || record.lastPingReason === 'no_response') return 'ping_timeout';
      return 'ping_error';
    }
  }
  return 'cache_expired_idle';
}

/** One scheduling pass. Returns the decision plus a suggested wait. */
/**
 * The warming pool.
 *
 * `maxConcurrentSessions: 0` means **no limit**: every conversation that is genuinely in play is
 * warmed at the same time. "In play" is one of:
 *   - running right now;
 *   - already in a warming state (WARM / PREHEAT_COMPACT / pending settle / force-warmed) with its
 *     window still open;
 *   - really spoken in within the last `targetWarmMinutes`;
 *   - the conversation this window is looking at.
 * A conversation from yesterday never satisfies any of those, so it is never woken up to burn quota.
 * A positive `maxConcurrentSessions` still caps the pool to that many.
 */
export function selectPool(state, summaries, config, now = Date.now()) {
  const rawLimit = Number(config.maxConcurrentSessions ?? 0);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(10, Math.round(rawLimit)) : 0;
  const windowMs = Math.max(1, config.targetWarmMinutes ?? 45) * 60000;
  const rows = [];

  for (const summary of summaries ?? []) {
    const record = state.conversations?.[summary.cascadeId] ?? null;
    if (record?.paused === true) continue;

    const lastAt = parseTime(summary.lastUserInputTime);
    const running = isRunning(summary.status);
    const convWindowMs = effectiveWarmMinutes(record, config) * 60000;
    const fresh = lastAt !== null && (now - lastAt) <= convWindowMs;
    const warmish = Boolean(record) && (
      record.state === SCHEDULER_STATE.WARM
      || record.state === SCHEDULER_STATE.PREHEAT_COMPACT
      || record.activityPending === true
      || record.manualWarm === true
    );
    const viewed = state.viewCascadeId === summary.cascadeId;

    if (!running && !warmish && !fresh && !viewed) continue;
    rows.push({ summary, record, tripped: record?.state === SCHEDULER_STATE.TRIPPED, at: lastAt ?? 0 });
  }

  // Newest first, but a tripped conversation always ranks behind a healthy one: it is cheap to tick
  // (decide() returns idle) yet it must never take a slot from a conversation that is actually warm.
  rows.sort((a, b) => (a.tripped === b.tripped ? b.at - a.at : a.tripped ? 1 : -1));

  if (limit === 0) return rows.map((row) => row.summary);

  const pool = rows.slice(0, limit).map((row) => row.summary);
  const viewed = state.viewCascadeId ? (summaries ?? []).find((s) => s.cascadeId === state.viewCascadeId) : null;
  if (viewed && !pool.some((s) => s.cascadeId === viewed.cascadeId)) pool.push(viewed);
  return pool;
}

export async function tick({
  ls,
  state,
  config,
  now = Date.now,
  log = () => {},
  save = true,
  audit = true,
  reload = true,
  onMutation = null,
} = {}) {
  // Callers hand us either a timestamp or a clock. Preserve the clock function so long async
  // operations (e.g. a 60–90 s ping under server congestion) and later conversations in the pool
  // read the real current time instead of a minute-old tick start timestamp.
  const clock = typeof now === 'function' ? now : () => now;
  const tickNow = clock();

  // state.json is the source of truth, not this process's memory: `ember warm` arms a sidecar
  // that is already running, and `ember off` disarms it, without a restart.
  if (reload) {
    try {
      const fresh = loadState(undefined, tickNow, { strict: true });
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, fresh);
    } catch (error) {
      log('warn', 'could not reload state, keeping the in-memory copy', { message: error?.message });
    }
  }

  // Nothing touches the language server until a human arms ember. Antigravity starts the
  // sidecar as soon as the plugin directory exists, so "installed" must not mean "spending".
  if (!isArmed(state)) {
    return { action: 'idle', reason: 'not_armed', waitMs: Math.max(config.pollIntervalMs, 15000) };
  }

  const { quota: rawQuota, upstreamOffline, upstreamError } = await probeQuota(ls);
  if (upstreamOffline) markNetworkOffline(state, upstreamError, tickNow);
  reconcileAccount({ state, quota: rawQuota, now: tickNow, audit, log });
  const quota = quotaWithGroups(rawQuota, state);

  const all = await ls.getAllCascadeTrajectories();
  const summaries = listSummaries(all);
  if (!summaries.length) {
    if (save) saveState(state);
    return { action: 'idle', reason: 'no_conversations', waitMs: config.pollIntervalMs };
  }

  // Discard contaminated samples even for conversations that will not be selected this tick.
  for (const record of Object.values(state.conversations ?? {})) {
    if (record.pendingQuotaCheck && quotaCheckContaminated(record.pendingQuotaCheck, state, summaries)) {
      record.pendingQuotaCheck = null;
    }
  }
  const pool = selectPool(state, summaries, config, tickNow);
  // Run fast non-compaction passes (pings, settles, hibernations) before any slow 40–60 s hot
  // compaction so a heavy compaction on Conversation A never starves Conversation B past its TTL.
  const fastPool = [];
  const compactPool = [];
  for (const summary of pool) {
    const candidate = state.conversations?.[summary.cascadeId] ?? null;
    const candidateForOrder = candidate && isWaitingOnBackground(summary)
      ? { ...candidate, waitingOnBackground: true, lastBackgroundActiveAt: iso(tickNow) }
      : candidate;
    const willCompact = Boolean(candidateForOrder)
      && !isUnattached(candidateForOrder)
      && !isRunning(summary.status)
      && decide({ record: candidateForOrder, config, nowMs: tickNow, quotaPercent: candidateForOrder.budgetPercent }).action === 'compact';
    if (willCompact) compactPool.push(summary);
    else fastPool.push(summary);
  }
  const orderedPool = [...fastPool, ...compactPool];
  const results = [];
  for (const summary of orderedPool) {
    try {
      results.push(await tickConversation({ ls, state, config, quota, upstreamOffline, upstreamError, summary, summaries, now: clock, log, audit, save, onMutation }));
    } catch (error) {
      log('warn', 'conversation tick failed', { cascadeId: summary.cascadeId, message: error?.message });
      results.push({ action: 'idle', reason: 'error', cascadeId: summary.cascadeId });
    }
  }

  if (save) saveState(state);
  const busy = results.find((result) => result.action !== 'idle');
  // Sleep until the *soonest* conversation needs attention, never past the poll interval. Taking
  // `busy.waitMs` alone would oversleep when one conversation is 3 minutes out and another is 10
  // seconds out.
  const waits = results
    .map((result) => result.waitMs)
    .filter((value) => Number.isFinite(value) && value > 0);
  const wait = Math.min(config.pollIntervalMs, ...waits);
  return { ...(busy ?? results[0] ?? { action: 'idle', reason: 'no_conversations' }), pool: results.length, results, waitMs: wait };
}

/**
 * Synchronize background-process wait state (`notFullyIdle` / `backgroundTaskCount > 0`) from the
 * latest `GetAllCascadeTrajectories` summary onto the persisted conversation record.
 */
export function syncBackgroundWaitState(record, summary, nowMs, steps = null) {
  if (!record) return false;
  const summaryHasBgFields = Boolean(summary) && ('notFullyIdle' in summary || 'backgroundTaskCount' in summary);
  const waitingFromSummary = isWaitingOnBackground(summary);
  const waitingFromSteps = !isRunning(summary?.status ?? record.status) && hasRunningBackgroundStep(steps);
  const waiting = waitingFromSummary || (!summaryHasBgFields && waitingFromSteps);
  const bgCount = Math.max(0, Number(summary?.backgroundTaskCount) || (waiting ? 1 : 0));

  if (waiting) {
    record.waitingOnBackground = true;
    record.backgroundTaskCount = bgCount;
    record.lastBackgroundActiveAt = iso(nowMs);
    return true;
  }
  if (record.waitingOnBackground === true) {
    // Background work just exited: stamp exit time so `POST_BACKGROUND_GRACE_MS` protects the
    // reactive wakeup executor before any ping or compaction can race it.
    record.waitingOnBackground = false;
    record.backgroundTaskCount = 0;
    record.lastBackgroundActiveAt = iso(nowMs);
    return false;
  }
  record.waitingOnBackground = false;
  record.backgroundTaskCount = 0;
  return false;
}

/** One conversation's slice of a tick. Pure enough to test with a fake client. */
export async function tickConversation({ ls, state, config, quota, upstreamOffline = false, upstreamError = null, summary, summaries = [summary], now = Date.now, log = () => {}, audit = true, save = false, onMutation = null } = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const nowMs = clock();
  let active = summary;
  let record = getConversation(state, active.cascadeId, nowMs);
  const wasSideQuestion = record.isSideQuestion === true;
  if (active.isSideQuestion !== undefined) record.isSideQuestion = Boolean(active.isSideQuestion);
  if (active.parentCascadeId) record.parentCascadeId = active.parentCascadeId;
  record.status = active.status;
  if (active.title) record.title = active.title;
  else if (record.isSideQuestion && !wasSideQuestion) record.title = '';
  syncBackgroundWaitState(record, active, nowMs);

  // First observation of a conversation must attach from its real trajectory history BEFORE any
  // user_return comparison. Otherwise opening a 13-day-old chat sees `lastUserInputStepIndex: null`
  // vs `124`, misclassifies it as "user just spoke", opens a fresh 45-min window, and fires a cold ping.
  if (isUnattached(record)) {
    try {
      record = await attachConversation({
        ls,
        state,
        cascadeId: active.cascadeId,
        config,
        quota,
        summary: active,
        lastActiveAt: active.lastUserInputTime,
        now: nowMs,
      });
      if (audit) {
        appendAudit(auditEvent('attach', {
          cascadeId: active.cascadeId,
          model: record.model,
          contextTokens: record.contextTokens,
          contextSource: record.contextSource ?? null,
          stepCount: record.stepCount,
        }, { now: nowMs }));
      }
    } catch (error) {
      log('warn', 'attach failed', { cascadeId: active.cascadeId, message: error?.message });
      return { action: 'idle', reason: 'attach_failed', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
    if (isRunning(active.status)) {
      return { action: 'idle', reason: 'conversation_busy', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
  }

  const lastKnownIndex = record.lastUserInputStepIndex;
  const userReturned = lastKnownIndex !== null
    && lastKnownIndex !== undefined
    && active.lastUserInputStepIndex !== null
    && active.lastUserInputStepIndex !== undefined
    && active.lastUserInputStepIndex !== lastKnownIndex;
  // Legacy / view-seeded record missing lastUserInputStepIndex: seed quietly without inventing a turn.
  if (lastKnownIndex === null && active.lastUserInputStepIndex !== null && active.lastUserInputStepIndex !== undefined) {
    record.lastUserInputStepIndex = active.lastUserInputStepIndex;
    if (!record.lastUserInputTime && active.lastUserInputTime) record.lastUserInputTime = active.lastUserInputTime;
  }

  if (userReturned) {
    const absorbed = await absorbOrphanedEmberPing({
      ls,
      state,
      record,
      summary: active,
      config,
      now: nowMs,
      log,
    });
    if (!absorbed) {
      applyUserReturn({ state, record, summary: active, config, now: nowMs });
      if (audit) appendAudit(auditEvent('user_return', { cascadeId: active.cascadeId, stepCount: active.stepCount }, { now: nowMs }));
      return { action: 'idle', reason: 'user_returned', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
    active = {
      ...active,
      status: record.status,
      stepCount: record.stepCount,
      lastUserInputStepIndex: record.lastUserInputStepIndex,
    };
    if (isRunning(record.status)) {
      return { action: 'idle', reason: 'conversation_busy', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
  }

  // While the agent runs (user turn OR background-task/subagent callback wakeup), it keeps
  // refreshing the cache itself. Transition through the unified running state so stale soft trips
  // and expired hit rates clear immediately rather than staying frozen on screen until settle.
  if (isRunning(active.status)) {
    applyConversationRunning({ state, record, summary: active, now: nowMs });
    const grew = Number.isFinite(active.stepCount) && active.stepCount > (record.stepCount ?? 0);
    if (record.contextTokens === null || grew) {
      try {
        await refreshConversation({ ls, record, config, now: clock() });
      } catch (error) {
        log('debug', 'running tail refresh failed', { cascadeId: active.cascadeId, message: error?.message });
      }
    }
    return { action: 'idle', reason: 'conversation_busy', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
  }

  const grew = Number.isFinite(active.stepCount) && active.stepCount > (record.stepCount ?? 0);
  if (record.activityPending === true || grew) {
    let refreshed = null;
    try {
      refreshed = await refreshConversation({ ls, record, config, now: nowMs });
    } catch (error) {
      log('warn', 'tail refresh failed; falling back to a full attach', { message: error?.message });
    }
    if (refreshed) {
      const settleNow = clock();
      clearPendingQuotaChecks(state);
      // The agent has settled: anchor the cache clock on the server's real completion timestamp
      // (`finishedGeneratingAt` / `completedAt`), not the delayed poll-discovery time.
      annotateQuota(record, quota);

      // Did the user's own just-finished turn also come back cold at a huge context? If the cache
      // is genuinely above the server's limit, pinging would only buy cold reads — say so instead.
      const tailInfo = inspectTurnTail(refreshed.steps, { ignoreText: config?.pingText });
      const usage = tailInfo.hasTrailingError ? tailInfo.turnUsage : refreshed.usage;
      const cached = Number(usage?.cacheReadTokens ?? 0);
      const userTurnProducedUsage = usage !== null && usage !== undefined
        && (cached > 0 || Number(usage.inputTokens ?? 0) > 0 || Number(usage.outputTokens ?? 0) > 0);

      if (tailInfo.hasTrailingError) {
        const errText = `${tailInfo.trailingError?.shortError ?? ''} ${tailInfo.trailingError?.userErrorMessage ?? ''}`.trim();
        const errKind = classifyPingFailure({ ok: false, reason: 'send_error', error: errText });
        const partialDoneAt = parseTime(tailInfo.turnUsageTimestamp);
        if (userTurnProducedUsage && partialDoneAt !== null && partialDoneAt <= settleNow) {
          record.lastResponseAt = iso(partialDoneAt);
          record.lastTouchAt = iso(partialDoneAt);
          record.turnHitRate = cacheHitRate(usage) ?? record.turnHitRate ?? null;
        }
        record.settledAt = iso(settleNow);
        record.activityPending = false;
        record.settledAfterAccountSwitch = false;
        if (errKind === 'network') {
          const shortErr = tailInfo.trailingError?.shortError || errText || 'upstream unreachable';
          markNetworkOffline(state, shortErr, settleNow);
          record.lastPingOk = false;
          record.lastPingReason = 'network_offline';
          record.lastPingErrorKind = 'network';
          record.lastPingError = shortErr;
          record.lastPingAt = iso(settleNow);
        }
        const realTouch = Math.max(
          parseTime(record.lastValidPingAt) ?? 0,
          parseTime(record.lastTouchAt) ?? 0,
          parseTime(record.lastResponseAt) ?? 0,
        );
        const ttl = resolveTtlMs(learnerFor(state, record.model), record.model, config.ttlFallbackMs, record.modelLabel ?? '');
        const cacheStillAlive = realTouch > 0 && (settleNow - realTouch) <= Math.round(ttl * 1.1);
        if (!cacheStillAlive) {
          const hibReason = errKind === 'network' ? 'network_offline' : 'ping_error';
          return {
            ...(await runHibernate({ ls, state, record, config, now: settleNow, clock, log, audit, reason: hibReason })),
            cascadeId: active.cascadeId,
            waitMs: config.pollIntervalMs,
          };
        }
        startWindow({ record, config, learner: learnerFor(state, record.model), now: settleNow, cacheAnchorMs: realTouch });
        record.state = record.state === SCHEDULER_STATE.TRIPPED ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM;
        record.compactAt = null;
        if (audit) {
          appendAudit(auditEvent('settle', {
            cascadeId: active.cascadeId,
            stepCount: record.stepCount,
            model: record.model,
            contextTokens: record.contextTokens,
            contextSource: record.contextSource ?? null,
            userTurnCached: Boolean(cached),
            turnErrorKind: errKind,
          }, { now: settleNow }));
        }
        return { action: 'idle', reason: 'settled', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
      }

      if (userTurnProducedUsage) {
        markNetworkOnline(state, settleNow);
      }
      const continued = Number.isFinite(record.turnGapMs) && record.turnGapMs < 120000;
      const huge = (record.contextTokens ?? 0) > SERVER_CACHE_LIMIT_TOKENS;
      if (!cached && continued && huge && record.settledAfterAccountSwitch !== true && record.compactedRecently !== true) {
        record.contextOverCacheLimit = true;
      }
      const serverDoneAt = parseTime(lastUsageTimestamp(refreshed.steps)) ?? parseTime(lastStepTimestamp(refreshed.steps));
      const responseAt = (serverDoneAt !== null && serverDoneAt <= settleNow && (settleNow - serverDoneAt) < 10 * 60000)
        ? serverDoneAt
        : settleNow;
      record.settledAt = iso(settleNow);
      record.lastResponseAt = iso(responseAt);
      record.lastTouchAt = iso(responseAt);
      record.turnHitRate = cacheHitRate(usage) ?? record.turnHitRate ?? null;
      // A new window means the previous window's ping no longer describes this conversation.
      record.lastHitRate = null;
      record.lastPingOk = null;
      record.lastPingReason = null;
      record.lastPingErrorKind = null;
      record.lastPingError = null;
      record.settledAfterAccountSwitch = false;
      record.validPingsInWindow = 0;
      record.coldPingsInWindow = 0;
      record.consecutiveCacheMisses = 0;
      record.consecutivePingErrors = 0;

      // A previous ping's hit and cost no longer describe this user turn. Also on unmetered
      // accounts (e.g. Team admin-managed quota where no numeric floor exists), a successful user
      // turn proves a previous 429 rate-limit has lifted.
      const clearUnmeteredBudgetFloor = record.tripReason === 'budget_floor'
        && Boolean(quota) && record.budgetPercent === null && userTurnProducedUsage;
      if (record.state === SCHEDULER_STATE.TRIPPED && (SOFT_TRIPS.has(record.tripReason) || clearUnmeteredBudgetFloor)) {
        record.state = SCHEDULER_STATE.WARM;
        record.tripReason = null;
      }

      startWindow({ record, config, learner: learnerFor(state, record.model), now: settleNow, cacheAnchorMs: responseAt });
      Object.assign(record, {
        activityPending: false,
        state: record.state === SCHEDULER_STATE.TRIPPED ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM,
        compactAt: null,
      });
      if (audit) {
        appendAudit(auditEvent('settle', {
          cascadeId: active.cascadeId,
          stepCount: record.stepCount,
          model: record.model,
          contextTokens: record.contextTokens,
          contextSource: record.contextSource ?? null,
          userTurnCached: Boolean(cached),
        }, { now: settleNow }));
      }
      return { action: 'idle', reason: 'settled', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
  }

  if (!record.cascadeConfig || record.contextTokens === null || !record.model) {
    try {
      record = await attachConversation({
        ls,
        state,
        cascadeId: active.cascadeId,
        config,
        quota,
        summary: active,
        lastActiveAt: active.lastUserInputTime,
        now: nowMs,
      });
      if (audit) {
        appendAudit(auditEvent('attach', {
          cascadeId: active.cascadeId,
          model: record.model,
          contextTokens: record.contextTokens,
          contextSource: record.contextSource ?? null,
          stepCount: record.stepCount,
        }, { now: nowMs }));
      }
    } catch (error) {
      log('warn', 'attach failed', { cascadeId: active.cascadeId, message: error?.message });
      return { action: 'idle', reason: 'attach_failed', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
  }

  // The budget floor is judged on the conversation's own model, because the legacy plan pair
  // (availablePromptCredits) is a static placeholder on 2.0.
  annotateQuota(record, quota);
  const quotaPercent = record.budgetPercent;

  // (a) budget_floor clears itself the moment the real budget is back above the floor — a new
  // account, or a lowered slider. On unmetered accounts (e.g. Workspace Teams where no numeric
  // quota exists), any stale floor trip not caused by a real 429 exhaustion clears automatically.
  // cache_miss clears on the user's next message; marginal_cost stays sticky on purpose.
  if (record.state === SCHEDULER_STATE.TRIPPED && record.tripReason === 'budget_floor') {
    const numericRecovered = Number.isFinite(quotaPercent) && quotaPercent >= config.minQuotaPercent;
    const unmeteredClear = Boolean(quota) && quotaPercent === null && record.lastPingErrorKind !== 'quota_exhausted';
    if (numericRecovered || unmeteredClear) {
      record.state = SCHEDULER_STATE.WARM;
      record.tripReason = null;
      if (audit) {
        appendAudit(auditEvent('recover', {
          cascadeId: active.cascadeId,
          reason: numericRecovered ? 'budget_recovered' : 'budget_unmetered',
          budgetPercent: quotaPercent,
        }, { now: nowMs }));
      }
    }
  }

  // Settle the previous ping before deciding whether we can send another paid action.
  try {
    await processPendingQuotaCheck({ ls, state, record, config, summaries, now: nowMs, audit, log });
  } catch (error) {
    log('warn', 'quota check failed', { cascadeId: active.cascadeId, message: error?.message });
  }
  const decideNow = clock();
  const decision = decide({ record, config, nowMs: decideNow, quotaPercent });
  log('debug', 'decision', { cascadeId: active.cascadeId, ...decision });

  switch (decision.action) {
    case 'trip': {
      Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: decision.reason });
      if (audit) appendAudit(auditEvent('trip', { cascadeId: active.cascadeId, reason: decision.reason, quotaPercent }, { now: decideNow }));
      return { ...decision, waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
    case 'ping': {
      // Zero Cold-Ping Gate: if the cache is physically dead (sleep, restart, outage, long pause),
      // the ping is guaranteed to be a full-price cold read. Hibernate with the truthful cause instead.
      const touch = lastTouchOf(record);
      const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
      const sinceTouch = touch > 0 ? decideNow - touch : 0;
      const hotDeadlineMs = touch > 0 ? touch + Math.round(ttl * 1.1) : 0;
      const remainingHotMs = touch > 0 ? Math.max(0, hotDeadlineMs - decideNow) : 0;
      if (touch > 0 && sinceTouch > ttl * 1.1) {
        const reason = hibernateReasonAfterExpiry(record, {
          upstreamOffline: upstreamOffline || state.network?.offline === true,
        });
        log('info', 'cache expired before the ping; sleeping instead', { cascadeId: active.cascadeId, sinceTouch, ttl, reason });
        return {
          ...(await runHibernate({ ls, state, record, config, now: decideNow, clock, log, audit, reason })),
          cascadeId: active.cascadeId,
          waitMs: config.pollIntervalMs,
        };
      }
      // Zero-Mutation Upstream Connectivity Gate: probe read-only `GetLoadCodeAssist({ forceRefresh: true })`
      // right before sending (and while `state.network.offline === true` Flag is latched). Never mutate
      // the trajectory with a doomed SendUserCascadeMessage; resume immediately when connectivity returns.
      const connectivity = await probeUpstreamConnectivity({
        ls,
        state,
        now: clock(),
        upstreamOffline,
        upstreamError,
        log,
      });
      if (!connectivity.online) {
        const offlineNow = clock();
        const postProbeRemainingMs = touch > 0 ? Math.max(0, hotDeadlineMs - offlineNow) : 0;
        Object.assign(record, {
          lastPingOk: false,
          lastPingReason: 'network_offline',
          lastPingErrorKind: 'network',
          lastPingError: connectivity.error ?? upstreamError ?? 'upstream unreachable',
          lastPingAt: iso(offlineNow),
        });
        const waitMs = postProbeRemainingMs > 0
          ? Math.min(config.pollIntervalMs, Math.max(2000, Math.floor(postProbeRemainingMs / 2)))
          : config.pollIntervalMs;
        log('warn', 'upstream offline; deferring ping without mutating trajectory', {
          cascadeId: active.cascadeId,
          remainingHotMs: postProbeRemainingMs,
          source: connectivity.source,
        });
        return { action: 'idle', reason: 'upstream_offline', waitMs, cascadeId: active.cascadeId };
      }
      return { ...(await runPing({ ls, state, record, config, quota, quotaPercent, summaries, now: clock(), clock, log, audit, save, onMutation })), cascadeId: active.cascadeId };
    }
    case 'compact': {
      const touch = lastTouchOf(record);
      const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
      const sinceTouch = touch > 0 ? decideNow - touch : 0;
      const hotDeadlineMs = touch > 0 ? touch + Math.round(ttl * 1.1) : 0;
      if (touch > 0 && sinceTouch > ttl * 1.1) {
        const reason = hibernateReasonAfterExpiry(record, {
          upstreamOffline: upstreamOffline || state.network?.offline === true,
        });
        return {
          ...(await runHibernate({ ls, state, record, config, now: decideNow, clock, log, audit, reason })),
          cascadeId: active.cascadeId,
          waitMs: config.pollIntervalMs,
        };
      }
      const connectivity = await probeUpstreamConnectivity({
        ls,
        state,
        now: clock(),
        upstreamOffline,
        upstreamError,
        log,
      });
      if (!connectivity.online) {
        const offlineNow = clock();
        const remainingHotMs = touch > 0 ? Math.max(0, hotDeadlineMs - offlineNow) : 0;
        Object.assign(record, {
          lastPingOk: false,
          lastPingReason: 'network_offline',
          lastPingErrorKind: 'network',
          lastPingError: connectivity.error ?? upstreamError ?? 'upstream unreachable',
          lastPingAt: iso(offlineNow),
        });
        const waitMs = remainingHotMs > 0
          ? Math.min(config.pollIntervalMs, Math.max(2000, Math.floor(remainingHotMs / 2)))
          : config.pollIntervalMs;
        log('warn', 'upstream offline; deferring hot compaction', {
          cascadeId: active.cascadeId,
          remainingHotMs,
          source: connectivity.source,
        });
        return { action: 'idle', reason: 'upstream_offline', waitMs, cascadeId: active.cascadeId };
      }
      return { ...(await runCompact({ ls, state, record, config, now: clock(), clock, log, audit, decisionReason: decision.reason, save, onMutation })), cascadeId: active.cascadeId };
    }
    case 'hibernate': {
      return { ...(await runHibernate({ ls, state, record, config, now: decideNow, clock, log, audit, reason: decision.reason })), cascadeId: active.cascadeId };
    }
    default:
      return { ...decision, waitMs: decision.waitMs ?? config.pollIntervalMs, cascadeId: active.cascadeId };
  }
}

/**
 * The real idle gap before a ping. Anchored on the newest moment the cache was touched — a ping,
 * a settle or the last model response — because an old `lastPingAt` from yesterday produced a
 * 47,262,210 ms "gap" on this machine (measured 2026-12-10).
 */
export function pingAnchorGapMs(record, now = Date.now()) {
  const anchor = lastTouchOf(record);
  return anchor > 0 ? Math.max(0, now - anchor) : 0;
}

/**
 * Detect and self-heal an orphaned Ember keep-warm ping step (`config.pingText`) that was left
 * un-reverted (e.g. after a crash or transient retry storm) so Ember NEVER mistakes its own ping
 * for a real `user_return` and NEVER resets the 45-minute keep-warm window in an infinite loop.
 */
async function absorbOrphanedEmberPing({ ls, state, record, summary, config, now, log = () => {} }) {
  const stepIdx = summary?.lastUserInputStepIndex;
  if (!Number.isInteger(stepIdx) || stepIdx < 0) return false;

  let tailSteps = null;
  if (typeof ls?.getTrajectorySteps === 'function') {
    try {
      const page = await ls.getTrajectorySteps(summary.cascadeId, stepIdx);
      tailSteps = Array.isArray(page?.steps) ? page.steps : [];
    } catch {
      tailSteps = null;
    }
  }

  const matchedRecorded = Number.isInteger(record?.lastPingStepIndex) && record.lastPingStepIndex === stepIdx;
  const isOrphan = Array.isArray(tailSteps) && tailSteps.length > 0
    ? isPingOnlySteps(tailSteps, config?.pingText)
    : matchedRecorded;
  if (!isOrphan) return false;

  const tailErr = Array.isArray(tailSteps) ? errorStep(tailSteps) : null;
  if (tailErr) {
    const errText = `${tailErr.shortError ?? ''} ${tailErr.userErrorMessage ?? ''}`.trim();
    const errKind = classifyPingFailure({ ok: false, reason: 'send_error', error: errText });
    if (errKind === 'network') {
      markNetworkOffline(state, tailErr.shortError || errText, now);
      record.lastPingOk = false;
      record.lastPingReason = 'network_offline';
      record.lastPingErrorKind = 'network';
      record.lastPingError = tailErr.shortError || errText;
      record.lastPingAt = iso(now);
    }
  }

  // Self-heal: if the orphaned ping is idle (or stuck in an error retry loop), cancel and revert it.
  let healed = false;
  if (stepIdx > 0 && typeof ls?.revertToCascadeStep === 'function' && (!isRunning(summary.status) || Boolean(tailErr))) {
    if (isRunning(summary.status) && tailErr && typeof ls?.cancelCascadeInvocation === 'function') {
      try {
        await ls.cancelCascadeInvocation({ cascadeId: summary.cascadeId, killBackgroundTasks: false });
        await sleep(250);
      } catch { /* best-effort */ }
    }
    try {
      await ls.revertToCascadeStep(revertRequest({
        cascadeId: summary.cascadeId,
        targetStepIndex: stepIdx - 1,
        cascadeConfig: record.cascadeConfig,
      }));
      if (typeof ls?.getAllCascadeTrajectories === 'function') {
        const refreshedAll = await ls.getAllCascadeTrajectories();
        const refreshedSummary = listSummaries(refreshedAll).find((entry) => entry.cascadeId === summary.cascadeId) ?? null;
        if (refreshedSummary && refreshedSummary.stepCount <= stepIdx) {
          record.status = refreshedSummary.status;
          record.stepCount = refreshedSummary.stepCount;
          if (refreshedSummary.lastUserInputStepIndex !== null && refreshedSummary.lastUserInputStepIndex !== undefined) {
            record.lastUserInputStepIndex = refreshedSummary.lastUserInputStepIndex;
          }
          record.lastPingStepIndex = null;
          record.dirtyTail = 0;
          record.activityPending = false;
          healed = true;
        }
      }
    } catch (error) {
      log('warn', 'orphaned ping self-heal revert failed', { cascadeId: summary.cascadeId, message: error?.message });
    }
  }

  if (!healed) {
    record.status = summary.status;
    record.lastUserInputStepIndex = stepIdx;
    record.stepCount = summary.stepCount ?? record.stepCount;
    record.lastPingStepIndex = null;
    record.activityPending = false;
  }

  log('warn', 'absorbed orphaned keep-warm ping without resetting warm window', {
    cascadeId: summary.cascadeId,
    stepIdx,
    healed,
  });
  return true;
}

/**
 * Zero-race pre-flight guard before mutating a trajectory (`SendUserCascadeMessage`).
 *
 * In a multi-conversation pool, an earlier conversation's ping can take 10–30 s; by the time the
 * loop reaches the next conversation, the tick-start snapshot may already be stale and the user may
 * have started typing. Re-check live LS status & stepCount right before sending so we NEVER inject
 * `"Reply OK only"` into an actively running conversation.
 */
async function verifyLiveIdleBeforeMutation({ ls, state, record, config, now, log, audit, forCompact = false }) {
  if (typeof ls?.getAllCascadeTrajectories !== 'function') return { ok: true, live: null };
  let live;
  try {
    const all = await ls.getAllCascadeTrajectories();
    live = listSummaries(all).find((entry) => entry.cascadeId === record.cascadeId) ?? null;
  } catch {
    return { ok: true, live: null };
  }
  if (!live) return { ok: true, live: null };

  const userMoved = live.lastUserInputStepIndex !== null
    && live.lastUserInputStepIndex !== undefined
    && record.lastUserInputStepIndex !== null
    && record.lastUserInputStepIndex !== undefined
    && live.lastUserInputStepIndex !== record.lastUserInputStepIndex;
  if (userMoved) {
    const absorbed = await absorbOrphanedEmberPing({ ls, state, record, summary: live, config, now, log });
    if (absorbed) {
      return { ok: false, result: { action: 'idle', reason: 'pre_flight_orphaned_ping_healed', waitMs: config.pollIntervalMs } };
    }
    applyUserReturn({ state, record, summary: live, config, now });
    if (audit) appendAudit(auditEvent('user_return', { cascadeId: record.cascadeId, stepCount: live.stepCount }, { now }));
    log('info', 'aborted mutation before send: user started a new turn', { cascadeId: record.cascadeId, stepCount: live.stepCount });
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_user_returned', waitMs: config.pollIntervalMs } };
  }
  if (isRunning(live.status)) {
    applyConversationRunning({ state, record, summary: live, now });
    log('info', 'aborted mutation before send: conversation is running', { cascadeId: record.cascadeId });
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_running', waitMs: config.pollIntervalMs } };
  }
  if (Number.isFinite(live.stepCount) && Number.isFinite(record.stepCount) && live.stepCount > record.stepCount) {
    record.activityPending = true;
    record.stepCount = live.stepCount;
    syncBackgroundWaitState(record, live, now);
    log('info', 'aborted mutation before send: step count advanced', { cascadeId: record.cascadeId, stepCount: live.stepCount });
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_step_changed', waitMs: config.pollIntervalMs } };
  }
  const liveWaitingBg = isWaitingOnBackground(live);
  if (forCompact && liveWaitingBg) {
    syncBackgroundWaitState(record, live, now);
    log('info', 'aborted compact before send: background task active', {
      cascadeId: record.cascadeId,
      backgroundTaskCount: live.backgroundTaskCount ?? 0,
    });
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_background_active', waitMs: config.pollIntervalMs } };
  }
  if (record.waitingOnBackground === true && !liveWaitingBg) {
    syncBackgroundWaitState(record, live, now);
    log('info', 'aborted mutation before send: background task just finished; awaiting wakeup', { cascadeId: record.cascadeId });
    return { ok: false, result: { action: 'idle', reason: 'pre_flight_background_settling', waitMs: Math.min(2500, config.pollIntervalMs) } };
  }
  syncBackgroundWaitState(record, live, now);
  return { ok: true, live };
}

async function runPing({ ls, state, record, config, quota, quotaPercent, summaries, now, clock = () => now, log, audit, save = false, onMutation = null }) {
  const liveGuard = await verifyLiveIdleBeforeMutation({ ls, state, record, config, now: clock(), log, audit, forCompact: false });
  if (!liveGuard.ok) return liveGuard.result;

  // If the stored cascadeConfig was flagged stale (e.g. after client/plugin update or account
  // switch), sync the live FULL userConfig before firing a ping so we never send a mismatched
  // system-prompt prefix.
  if (record.cascadeConfigStale === true) {
    const liveConfig = await fetchLiveUserConfig({
      ls,
      cascadeId: record.cascadeId,
      userInputStepIndex: record.lastUserInputStepIndex,
      model: record.model,
      pingText: config?.pingText,
    });
    if (liveConfig) {
      record.cascadeConfig = liveConfig;
      record.cascadeConfigStale = false;
      record.cascadeConfigStepIndex = record.lastUserInputStepIndex ?? record.cascadeConfigStepIndex ?? null;
    }
  }

  const overlapping = Object.values(state.conversations).some((entry) => entry.pendingQuotaCheck);
  clearPendingQuotaChecks(state);
  const modelBefore = modelQuota(quota, record.model);
  const beforeFraction = modelBefore?.rawFraction ?? modelBefore?.remainingFraction ?? null;
  const startNow = clock();
  const gapMs = pingAnchorGapMs(record, startNow);

  const untilMs = startNow + Math.max(190000, (config.pingSettleTimeoutMs ?? 120000) + 15000);
  record.mutationInFlightUntil = iso(untilMs);
  record.lastPingStepIndex = record.stepCount;
  if (save) saveState(state, undefined, startNow);

  if (typeof onMutation === 'function') {
    try {
      await onMutation({
        kind: 'ping',
        phase: 'start',
        cascadeId: record.cascadeId,
        pingText: config.pingText,
        untilMs,
      });
    } catch { /* never let UI notification stall a ping */ }
  }

  let outcome;
  try {
    outcome = await pingConversation({
      ls,
      cascadeId: record.cascadeId,
      config,
      cascadeConfig: record.cascadeConfig,
      // The renderer's own request template wins: replaying it keeps the system prompt, tools and
      // thinking tier byte-identical, which is the whole cache-hit story.
      template: record.requestTemplate ?? null,
      stepCountBefore: record.stepCount,
      gapMs,
      wasWaitingOnBackground: Boolean(liveGuard.live ? isWaitingOnBackground(liveGuard.live) : record.waitingOnBackground),
      backgroundTaskCountBefore: Number(liveGuard.live?.backgroundTaskCount ?? record.backgroundTaskCount ?? 0),
      // Polling must use the real clock: a frozen `now` would make the settle timeout unreachable.
      now: Date.now,
      log: (level, message, extra) => log(level, message, extra),
    });
  } finally {
    record.mutationInFlightUntil = null;
    if (typeof onMutation === 'function') {
      try {
        await onMutation({
          kind: 'ping',
          phase: 'end',
          cascadeId: record.cascadeId,
        });
      } catch { /* ignore */ }
    }
  }

  // Always read the true post-I/O clock after pingConversation returns (which may take 60-100 s
  // under server congestion). Using pre-ping `now` would anchor `lastTouchAt` a minute too early
  // and schedule fast retries in the past.
  const doneNow = clock();
  const durationMs = Math.max(0, doneNow - startNow);

  if (outcome.reason === 'user_interrupted') {
    record.lastPingStepIndex = null;
    applyConversationRunning({ state, record, summary: { status: record.status }, now: doneNow });
    if (audit) {
      appendAudit(auditEvent('ping', {
        cascadeId: record.cascadeId,
        ok: false,
        reason: 'user_interrupted',
        error: null,
        reverted: false,
        dirtyTail: 0,
        usage: null,
        hitRate: record.lastHitRate ?? null,
        gapMs,
        durationMs,
        quotaBefore: beforeFraction,
        tripped: null,
      }, { now: doneNow }));
    }
    return {
      action: 'ping',
      reason: 'ping_interrupted',
      waitMs: config.pollIntervalMs,
      usage: null,
      tripped: null,
    };
  }

  const hitRate = cacheShare(outcome.usage);
  const hasUsage = outcome.ok && outcome.usage !== null && outcome.usage !== undefined && Number.isFinite(hitRate);
  const observation = hasUsage
    ? recordPingObservation(state, record.model, {
      gapMs,
      usage: outcome.usage,
      config,
      label: record.modelLabel ?? modelBefore?.label ?? null,
    })
    : null;
  const label = record.modelLabel ?? modelBefore?.label ?? '';
  const ttlMs = observation?.ttlMs ?? resolveTtlMs(learnerFor(state, record.model), record.model, config.ttlFallbackMs, label);
  const interval = observation?.pingIntervalMs ?? pingIntervalMs(ttlMs, config.pingIntervalRatio);
  const validHit = hasUsage && hitRate >= config.hitRateThreshold;
  const provenWarm = (record.validPingsInWindow ?? 0) > 0
    || (Number.isFinite(record.turnHitRate) && record.turnHitRate >= config.hitRateThreshold);
  const validPingsInWindow = validHit ? (record.validPingsInWindow ?? 0) + 1 : (record.validPingsInWindow ?? 0);
  const coldPingsInWindow = validHit
    ? (record.coldPingsInWindow ?? 0)
    : (hasUsage ? (record.coldPingsInWindow ?? 0) + 1 : (record.coldPingsInWindow ?? 0));
  const consecutiveCacheMisses = validHit
    ? 0
    : (hasUsage ? (record.consecutiveCacheMisses ?? 0) + 1 : (record.consecutiveCacheMisses ?? 0));
  const errorKind = classifyPingFailure(outcome);
  if (outcome.ok) {
    markNetworkOnline(state, doneNow);
  } else if (errorKind === 'network') {
    markNetworkOffline(state, outcome.error ?? outcome.reason ?? 'network error', doneNow);
  }
  const retryableError = errorKind === 'network' || errorKind === 'timeout' || errorKind === 'transient';
  const consecutivePingErrors = outcome.ok ? 0 : (record.consecutivePingErrors ?? 0) + 1;
  const touch = lastTouchOf(record);
  const hotDeadlineMs = touch > 0 ? touch + Math.round(ttlMs * 1.1) : 0;
  const remainingHotMs = touch > 0 ? Math.max(0, hotDeadlineMs - doneNow) : 0;
  // Time-bounded retry across the remaining hot cache window: never cut off arbitrarily at 2
  // attempts and sleep a full ping interval (161.5 s) while hot headroom still remains, and never
  // pretend to stay WARM for minutes after the hot window has actually expired during an outage.
  const canFastRetry = retryableError && consecutivePingErrors <= 8 && remainingHotMs > 4000;
  const maxRetryDelay = consecutivePingErrors <= 1 ? 8000 : 10000;
  const nextDelayMs = outcome.ok
    ? interval
    : canFastRetry
      ? Math.min(maxRetryDelay, Math.max(3000, Math.floor(remainingHotMs / 2)))
      : (touch > 0 ? Math.max(1000, remainingHotMs + 500) : interval);

  let tripped = null;
  let evictionRewarmed = false;
  if (errorKind === 'quota_exhausted') {
    tripped = 'budget_floor';
  } else if (outcome.ok) {
    const verdict = evaluateGuard({
      budgetPercent: quotaPercent,
      minQuotaPercent: config.minQuotaPercent,
      beforeFraction,
      afterFraction: null, // the settled sample arrives on a later tick
      costPerPingThreshold: config.costPerPingThreshold,
      usage: outcome.usage,
      hitRateThreshold: config.hitRateThreshold,
    });
    if (verdict.tripped) {
      // On a conversation that already proved it caches cleanly, at most ONE isolated miss per
      // warm window is forgiven as a stochastic server-side LRU eviction. A second cold ping in
      // the same window — whether consecutive or Hit->Miss->Hit->Miss 2-replica round-robin thrash
      // where 2×interval exceeds replica TTL — proves keep-warm is unprofitable and trips immediately.
      const onlyCacheMiss = verdict.reasons.length === 1 && verdict.reasons[0] === 'cache_miss';
      if (onlyCacheMiss && provenWarm && consecutiveCacheMisses === 1 && coldPingsInWindow === 1) {
        evictionRewarmed = true;
      } else {
        tripped = verdict.reasons[0];
      }
    }
  }

  // A completed ping touches the server cache on a hit, on missing-telemetry completion, or when an
  // isolated eviction ping just re-warmed a proven-warm session. Anchor on the server's actual
  // completion timestamp (`finishedGeneratingAt` / `completedAt`), falling back to `doneNow`.
  const touched = validHit || (outcome.ok && !hasUsage) || evictionRewarmed;
  const serverDoneAt = parseTime(outcome.completedAt);
  const touchAt = (serverDoneAt !== null && serverDoneAt <= doneNow + 5000 && (doneNow - serverDoneAt) < 10 * 60000)
    ? serverDoneAt
    : doneNow;

  Object.assign(record, {
    pings: outcome.ok ? (record.pings ?? 0) + 1 : (record.pings ?? 0),
    validPingsInWindow,
    coldPingsInWindow,
    consecutiveCacheMisses,
    lastPingAt: iso(doneNow),
    lastValidPingAt: validHit || (outcome.ok && !hasUsage) ? iso(touchAt) : record.lastValidPingAt ?? null,
    lastTouchAt: touched ? iso(touchAt) : record.lastTouchAt ?? null,
    lastGapMs: gapMs,
    ttlMs,
    pingIntervalMs: interval,
    nextPingAt: iso((touched ? touchAt : doneNow) + nextDelayMs),
    state: tripped ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.WARM,
    tripReason: tripped ?? null,
    dirtyTail: outcome.dirtyTail ?? record.dirtyTail ?? 0,
    lastPingStepIndex: outcome.reverted ? null : (outcome.stepCountBefore ?? record.lastPingStepIndex ?? null),
    stepCount: outcome.reverted ? outcome.stepCountBefore : (outcome.stepCountAfter ?? record.stepCount),
    lastPingOk: outcome.ok,
    lastPingReason: outcome.ok ? null : (outcome.reason ?? null),
    lastPingErrorKind: outcome.ok ? null : errorKind,
    lastPingError: outcome.ok ? null : (outcome.error ?? null),
    lastHitRate: hasUsage ? hitRate : (record.lastHitRate ?? null),
    consecutivePingErrors,
    // Quota settles late; the check runs on a later tick instead of blocking this one for 50-75 s.
    // Never skip marginal-cost verification on an evictionRewarmed cold ping: if that single cold
    // read exceeded costPerPingThreshold, settled quota still trips marginal_cost cleanly.
    pendingQuotaCheck: !tripped && beforeFraction !== null && outcome.ok && !overlapping && !isCacheHitPing(outcome.usage, config.hitRateThreshold)
      && !summaries.some((summary) => isRunning(summary.status))
      ? {
        beforeFraction, dueAt: iso(doneNow + config.quotaSettleMs), firstSample: null, usage: outcome.usage ?? null,
        evictionRewarmed: Boolean(evictionRewarmed),
        accountHash: state.accountHash ?? null,
        totalStepsAtPing: summaries.reduce((total, summary) => total + summary.stepCount, 0),
        stepsAtPing: Object.fromEntries(summaries.map(({ cascadeId, stepCount }) => [cascadeId, stepCount])),
      }
      : null,
  });

  if (audit) {
    appendAudit(auditEvent('ping', {
      cascadeId: record.cascadeId,
      ok: outcome.ok,
      reason: outcome.reason ?? null,
      error: outcome.error ?? null,
      ...(errorKind ? { errorKind } : {}),
      reverted: outcome.reverted ?? null,
      dirtyTail: outcome.dirtyTail ?? null,
      usage: outcome.usage ? {
        inputTokens: outcome.usage.inputTokens,
        cacheReadTokens: outcome.usage.cacheReadTokens ?? null,
        outputTokens: outcome.usage.outputTokens,
      } : null,
      hitRate: record.lastHitRate,
      gapMs,
      durationMs,
      quotaBefore: beforeFraction,
      tripped,
      ...(evictionRewarmed ? { evictionRewarmed: true } : {}),
    }, { now: doneNow }));
  }

  if (!outcome.ok) log('warn', 'ping did not complete', { reason: outcome.reason, errorKind, error: outcome.error });
  return {
    action: 'ping',
    reason: outcome.ok
      ? (tripped ? `ping_tripped:${tripped}` : 'ping_ok')
      : (tripped ? `ping_tripped:${tripped}` : `ping_failed:${outcome.reason}`),
    waitMs: tripped ? config.pollIntervalMs : nextDelayMs,
    usage: outcome.usage ?? null,
    tripped,
  };
}

/**
 * Settle a previous ping's quota sample without blocking the tick.
 *
 * The old code slept 50-75 s inside `runPing` (two 25 s samples), freezing every other conversation
 * in the pool. Now the ping records `pendingQuotaCheck` and a later tick reads the settled fraction:
 * first read at `dueAt`, second read one `quotaSettleMs` later, then the marginal-cost and hit-rate
 * tiers are evaluated.
 */
function quotaCheckContaminated(pending, state, summaries) {
  return (state && pending.accountHash !== (state.accountHash ?? null))
    || summaries.some((summary) => isRunning(summary.status)
      || summary.stepCount > (pending.stepsAtPing?.[summary.cascadeId] ?? (pending.stepsAtPing ? 0 : Infinity)))
    || summaries.reduce((total, summary) => total + summary.stepCount, 0) > pending.totalStepsAtPing;
}

export async function processPendingQuotaCheck({ ls, state, record, config, summaries = [], now = Date.now(), audit = true, log = () => {} } = {}) {
  const pending = record?.pendingQuotaCheck;
  if (!pending) return null;
  const discard = () => { record.pendingQuotaCheck = null; return { stage: 'discarded' }; };
  if (quotaCheckContaminated(pending, state, summaries)) return discard();
  const due = parseTime(pending.dueAt);
  if (due === null || now < due) return null;

  const fresh = await readQuota(ls);
  if (fresh?.accountHash && pending.accountHash && fresh.accountHash !== pending.accountHash) {
    if (state) reconcileAccount({ state, quota: fresh, now, log, audit });
    return discard();
  }
  const model = modelQuota(fresh, record.model);
  const fraction = model?.rawFraction ?? model?.remainingFraction ?? null;
  if (!Number.isFinite(fraction)) {
    record.pendingQuotaCheck = null;
    return { stage: 'unreadable' };
  }
  if (!Number.isFinite(pending.firstSample)) {
    record.pendingQuotaCheck = { ...pending, firstSample: fraction, dueAt: iso(now + config.quotaSettleMs) };
    return { stage: 'first' };
  }
  if (Math.abs(pending.firstSample - fraction) > 1e-9) {
    // Not settled yet: take this reading as the new candidate and ask for one more.
    record.pendingQuotaCheck = { ...pending, firstSample: fraction, dueAt: iso(now + config.quotaSettleMs) };
    return { stage: 'unsettled' };
  }

  record.pendingQuotaCheck = null;
  const verdict = evaluateGuard({
    budgetPercent: budgetPercent(quotaWithGroups(fresh, state), record.model),
    minQuotaPercent: config.minQuotaPercent,
    beforeFraction: pending.beforeFraction ?? null,
    afterFraction: fraction,
    costPerPingThreshold: config.costPerPingThreshold,
    usage: pending.usage ?? null,
    // If this ping was already granted its one-time isolated eviction forgiveness, settle only
    // budget_floor and marginal_cost rather than re-tripping the already-accounted cache_miss.
    hitRateThreshold: pending.evictionRewarmed ? 0 : config.hitRateThreshold,
  });
  if (verdict.tripped) {
    Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: verdict.reasons[0] });
    if (audit) appendAudit(auditEvent('trip', {
      cascadeId: record.cascadeId, reason: verdict.reasons[0], detail: 'settled_quota', quotaPercent: verdict.checks[0]?.detail?.budgetPercent,
    }, { now }));
    log('warn', 'settled quota tripped the guard', { cascadeId: record.cascadeId, reasons: verdict.reasons });
  }
  return { stage: 'settled', verdict };
}

export async function runCompact({
  ls,
  state,
  record,
  config,
  now = Date.now(),
  clock = () => now,
  log = () => {},
  audit = true,
  decisionReason = 'manual',
  save = false,
  onMutation = null,
}) {
  const liveGuard = await verifyLiveIdleBeforeMutation({ ls, state, record, config, now: clock(), log, audit, forCompact: true });
  if (!liveGuard.ok) return liveGuard.result;
  clearPendingQuotaChecks(state);
  const stepBeforeCompact = record.stepCount;
  Object.assign(record, { state: SCHEDULER_STATE.PREHEAT_COMPACT });

  // Capture pre-compaction file/command anchors in memory BEFORE sending `/compact` (so anchors are
  // preserved if the LS prunes pre-checkpoint steps), but ONLY persist & arm PreInvocation injection
  // after `/compact` confirms a real CHECKPOINT step.
  let snapshot = null;
  try {
    snapshot = await captureHandoffSnapshot({ ls, cascadeId: record.cascadeId, cwd: record.cwd ?? null });
  } catch (error) {
    log('warn', 'pre-compact handoff capture failed', { message: error?.message });
  }

  const startNow = clock();
  const untilMs = startNow + Math.max(195000, (config.compactTimeoutMs ?? 180000) + 15000);
  record.mutationInFlightUntil = iso(untilMs);
  if (save) saveState(state, undefined, startNow);

  const notifyCompactGuard = typeof onMutation === 'function' && decisionReason !== 'manual';
  if (notifyCompactGuard) {
    try {
      await onMutation({
        kind: 'compact',
        phase: 'start',
        cascadeId: record.cascadeId,
        untilMs,
      });
    } catch { /* ignore */ }
  }

  let outcome;
  try {
    outcome = await compactConversation({
      ls,
      cascadeId: record.cascadeId,
      config,
      cascadeConfig: record.cascadeConfig,
      template: record.requestTemplate ?? null,
      stepCountBefore: stepBeforeCompact,
      now: Date.now,
      log: (level, message, extra) => log(level, message, extra),
    });
  } finally {
    record.mutationInFlightUntil = null;
    if (notifyCompactGuard) {
      try {
        await onMutation({
          kind: 'compact',
          phase: 'end',
          cascadeId: record.cascadeId,
        });
      } catch { /* ignore */ }
    }
  }

  const doneNow = clock();
  if (outcome.reason === 'user_interrupted') {
    applyConversationRunning({ state, record, summary: { status: 'CASCADE_RUN_STATUS_RUNNING' }, now: doneNow });
    if (audit) {
      appendAudit(auditEvent('compact', {
        cascadeId: record.cascadeId,
        ok: false,
        reason: 'user_interrupted',
        checkpoint: false,
        handoffFiles: 0,
      }, { now: doneNow }));
    }
    return {
      action: 'compact',
      ok: false,
      reason: 'compact_interrupted',
      waitMs: config.pollIntervalMs,
    };
  }

  let handoff = null;
  if (outcome.ok) {
    if (snapshot) {
      try {
        handoff = commitHandoff({
          state,
          cascadeId: record.cascadeId,
          snapshot,
          config,
          now: doneNow,
          reason: 'pre-compact',
          armInjection: true,
        });
      } catch (error) {
        log('warn', 'post-compact handoff write failed', { message: error?.message });
      }
    }
    try {
      await refreshConversation({ ls, record, config, now: doneNow, tailOnly: true });
    } catch (error) {
      log('warn', 'post-compact refresh failed', { message: error?.message });
      record.contextTokens = null;
      record.contextSource = null;
    }
    record.compactedRecently = true;
    Object.assign(record, {
      state: SCHEDULER_STATE.HIBERNATING,
      nextPingAt: null,
      compactAt: iso(doneNow),
      compactFailedAtStepIndex: null,
      compactReason: outcome.reason ?? null,
      handoffFiles: handoff?.index?.files?.length ?? record.handoffFiles ?? 0,
    });
  } else {
    // Compaction failed without producing a checkpoint: never arm a bogus pre-compact handoff on an
    // uncompacted conversation, and mark this stepCount so decide() does not loop every 5 minutes.
    record.compactFailedAtStepIndex = record.stepCount;
    const windowEndsAt = parseTime(record.windowEndsAt);
    const ttl = Number.isFinite(record.ttlMs) && record.ttlMs > 0 ? record.ttlMs : config.ttlFallbackMs;
    const interval = Number.isFinite(record.pingIntervalMs) && record.pingIntervalMs > 0
      ? record.pingIntervalMs
      : Math.max(30000, Math.round(ttl * config.pingIntervalRatio));
    const touch = lastTouchOf(record);
    const stillHot = touch > 0 && (doneNow - touch) <= ttl * 1.1;
    const keepWarming = decisionReason === 'heavy_hot_compaction'
      && windowEndsAt !== null
      && windowEndsAt > doneNow + 5000
      && stillHot;

    if (keepWarming) {
      Object.assign(record, {
        state: SCHEDULER_STATE.WARM,
        nextPingAt: iso(Math.max(doneNow + 5000, touch + interval)),
        compactReason: outcome.reason ?? null,
      });
    } else {
      Object.assign(record, {
        state: SCHEDULER_STATE.HIBERNATING,
        hibernateReason: 'compact_failed',
        nextPingAt: null,
        compactReason: outcome.reason ?? null,
      });
    }
  }

  if (audit) {
    appendAudit(auditEvent('compact', {
      cascadeId: record.cascadeId,
      ok: outcome.ok,
      reason: outcome.reason ?? null,
      checkpoint: outcome.checkpoint ?? false,
      handoffFiles: outcome.ok ? (record.handoffFiles ?? 0) : 0,
    }, { now: doneNow }));
  }

  return {
    action: 'compact',
    ok: outcome.ok,
    reason: outcome.ok ? 'compacted' : `compact_failed:${outcome.reason}`,
    waitMs: config.pollIntervalMs,
  };
}

async function runHibernate({ ls, state, record, config, now, clock = () => now, log, audit, reason }) {
  const lastWrite = Number.isFinite(Date.parse(record.handoffAt ?? '')) ? Date.parse(record.handoffAt) : null;
  if (record.state === SCHEDULER_STATE.HIBERNATING && record.hibernateReason === reason
    && lastWrite !== null && now - lastWrite < 10 * 60000) {
    return { action: 'hibernate', reason, waitMs: config.pollIntervalMs, skipped: true };
  }
  let handoff = null;
  try {
    // Automatic hibernation saves the lossless breakpoint files to disk, without arming a
    // `SYSTEM_MESSAGE` injection on an uncompacted trajectory whose raw steps are still intact.
    handoff = await writeHandoff({
      ls,
      state,
      cascadeId: record.cascadeId,
      config,
      now,
      reason,
      armInjection: Boolean(record.compactAt || record.compactedRecently),
    });
  } catch (error) {
    log('warn', 'handoff failed', { message: error?.message });
  }
  const doneNow = clock();
  Object.assign(record, {
    state: SCHEDULER_STATE.HIBERNATING,
    hibernateReason: reason,
    handoffAt: new Date(doneNow).toISOString(),
    handoffFiles: handoff?.index?.files?.length ?? record.handoffFiles ?? 0,
  });
  if (audit) {
    appendAudit(auditEvent('hibernate', { cascadeId: record.cascadeId, reason, handoffFiles: record.handoffFiles }, { now: doneNow }));
  }
  return { action: 'hibernate', reason, waitMs: config.pollIntervalMs };
}

function cacheShare(usage) {
  if (!usage) return null;
  const input = Number.parseFloat(usage.inputTokens ?? '0');
  const cached = Number.parseFloat(usage.cacheReadTokens ?? '0');
  const total = (Number.isFinite(input) ? input : 0) + (Number.isFinite(cached) ? cached : 0);
  if (total <= 0) return null;
  return cached / total;
}

function parseTime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Long-running loop used by both the sidecar and `ember daemon`.
 * Never throws out of the loop: a crash-looping sidecar under `restart_policy: always`
 * would be worse than a sleeping one.
 */
export async function runDaemon({
  ls,
  state,
  config,
  log = () => {},
  now = Date.now,
  sleepImpl = sleep,
  lockFile,
  shouldStop = () => false,
  runTick = tick,
  once = false,
} = {}) {
  const lock = acquireLock(lockFile, { label: 'ember-daemon' });
  if (!lock.ok) {
    log('info', 'another ember writer holds the lock; standing down', { reason: lock.reason, holder: lock.holder });
    return { ok: false, reason: 'locked' };
  }

  let backoffMs = 5000;
  let announcedIdle = false;
  try {
    while (!shouldStop()) {
      let waitMs = config.pollIntervalMs;
      try {
        const result = await runTick({ ls, state, config, now, log });
        waitMs = result.waitMs ?? config.pollIntervalMs;
        backoffMs = 5000;
        if (result.reason === 'not_armed') {
          if (!announcedIdle) {
            log('info', 'ember is installed but not armed; run `ember warm <minutes>` to start', {});
            announcedIdle = true;
          }
        } else {
          announcedIdle = false;
          log('debug', 'tick', { action: result.action, reason: result.reason });
        }
      } catch (error) {
        log('error', 'tick failed', { message: error?.message, code: error?.code });
        waitMs = backoffMs;
        backoffMs = Math.min(60000, backoffMs * 2);
      }
      lock.refresh?.();
      if (once) break;
      await sleepImpl(Math.max(1000, waitMs));
    }
    return { ok: true };
  } finally {
    lock.release?.();
  }
}
