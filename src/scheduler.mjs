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
import { pingConversation } from './ping.mjs';
import { budgetPercent, modelQuota, parseUserStatus, sampleSettled } from './quota.mjs';
import { evaluateGuard, cacheHitRate } from './guard.mjs';
import { getConversation, isArmed, learnerFor, loadState, saveState, setLearner, updateConversation } from './state.mjs';
import {
  cascadeConfigFor, contextTokens, hasUserConfig, isRunning, lastCheckpointIndex, lastUsage, listSummaries,
  measureContext, modelOf, numSteps,
} from './trajectory.mjs';
import { defaultTtlForModel, learnerTtlMs, maxTtlForModel, observePing, pingIntervalMs, planWarm, resolveTtlMs } from './ttl.mjs';
import { iso, sleep } from './util.mjs';

/** Above this the server stops serving the prefix from cache, even for the user's own turns. */
export const SERVER_CACHE_LIMIT_TOKENS = 300000;

export const SCHEDULER_STATE = {
  ACTIVE: 'ACTIVE',
  WARM: 'WARM',
  EXPIRING: 'EXPIRING',
  PREHEAT_COMPACT: 'PREHEAT_COMPACT',
  HIBERNATING: 'HIBERNATING',
  TRIPPED: 'TRIPPED',
};

/**
 * Pure decision function — this is what the tests drive.
 * @returns {{action: 'idle'|'ping'|'compact'|'hibernate'|'trip', reason: string, waitMs?: number}}
 */
export function decide({ record, config, nowMs = Date.now(), quotaPercent = null } = {}) {
  if (!config?.enabled) return { action: 'idle', reason: 'disabled' };
  if (!record) return { action: 'idle', reason: 'no_active_conversation' };
  if (record.state === SCHEDULER_STATE.TRIPPED) return { action: 'idle', reason: `tripped:${record.tripReason ?? 'unknown'}` };
  if (isRunning(record.status)) return { action: 'idle', reason: 'conversation_busy' };
  // A brand-new account has no cache for this conversation: the first ping would be a full-price
  // 300K read. Wait for the user's own first message to warm the prefix.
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

  const windowEndsAt = parseTime(record.windowEndsAt);
  if (windowEndsAt === null) return { action: 'idle', reason: 'no_window' };

  const remaining = windowEndsAt - nowMs;
  if (remaining <= 0) return { action: 'hibernate', reason: 'window_closed' };

  const expiringAt = parseTime(record.expiringAt) ?? windowEndsAt;
  if (nowMs >= expiringAt) {
    const bigEnough = contextSize >= config.hotCompactMinTokens;
    if (config.hotCompactEnabled && bigEnough && !record.compactAt) {
      return { action: 'compact', reason: 'window_expiring_hot' };
    }
    return { action: 'hibernate', reason: 'window_expiring' };
  }

  const nextPingAt = parseTime(record.nextPingAt);
  if (nextPingAt !== null && nowMs < nextPingAt) {
    return { action: 'idle', reason: 'not_yet', waitMs: Math.max(1000, nextPingAt - nowMs) };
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
export async function attachConversation({ ls, state, cascadeId, config, quota = null, lastActiveAt = null, now = Date.now() }) {
  const json = await ls.getCascadeTrajectory(cascadeId);
  const trajectory = json?.trajectory ?? {};
  const steps = trajectory.steps ?? [];
  const model = modelOf(trajectory);
  const modelLabel = modelQuota(quota, model)?.label ?? null;
  const ttlMs = resolveTtlMs(learnerFor(state, model), model, config.ttlFallbackMs, modelLabel);
  const checkpointIdx = lastCheckpointIndex(steps, 0);
  const measured = measureContext({ steps, fromIndex: 0, checkpointIdx });

  // Anchor the budget window on the conversation's *real* last activity, not on "now". A history
  // conversation from yesterday would otherwise get a fresh 45-minute window and be pinged for
  // nothing; if its window is already over it goes straight to sleep.
  const existing = state.conversations?.[cascadeId] ?? null;
  const forced = existing?.manualWarm === true;
  const lastStepAt = parseTime(steps.length ? steps[steps.length - 1]?.metadata?.createdAt : null);
  const anchor = Math.max(lastStepAt ?? 0, parseTime(lastActiveAt) ?? 0) || now;
  const windowMs = Math.max(1, config.targetWarmMinutes) * 60000;
  const expired = !forced && (now - anchor) > windowMs;

  const plan = planWarm({
    targetWarmMinutes: config.targetWarmMinutes,
    ttlMs,
    ratio: config.pingIntervalRatio,
    expiringRatio: config.expiringRatio,
    nowMs: anchor,
  });
  const record = updateConversation(state, cascadeId, {
    model,
    modelLabel,
    cascadeConfig: cascadeConfigFor(trajectory),
    contextTokens: measured.tokens ?? contextTokens(trajectory),
    contextSource: measured.source ?? 'generator',
    compactedRecently: measured.compactedRecently === true,
    lastCheckpointIdx: checkpointIdx,
    stepCount: numSteps(json) || steps.length,
    generatorCount: trajectory.generatorMetadata?.length ?? 0,
    turnHitRate: cacheHitRate(lastUsage(steps)) ?? null,
    ttlMs,
    pingIntervalMs: plan.pingIntervalMs,
    windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt),
    nextPingAt: expired ? null : iso(anchor + plan.pingIntervalMs),
    state: expired ? SCHEDULER_STATE.HIBERNATING : SCHEDULER_STATE.WARM,
    tripReason: null,
    activityPending: false,
    attachedAt: iso(now),
  }, now);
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
  const trip = record.tripReason;
  // A user message re-warms the cache by itself, so a cache_miss trip is meaningless now. A quota
  // trip and an expensive-ping trip are not: those stay until they clear on their own or a human
  // clears them.
  const clearTrip = record.state === SCHEDULER_STATE.TRIPPED && trip === 'cache_miss';
  const keepTrip = record.state === SCHEDULER_STATE.TRIPPED && !clearTrip;
  const wasAwaiting = record.awaitingAccountWarm === true;

  Object.assign(record, {
    status: summary.status,
    lastUserInputStepIndex: summary.lastUserInputStepIndex ?? record.lastUserInputStepIndex,
    lastUserInputTime: summary.lastUserInputTime ?? record.lastUserInputTime,
    stepCount: summary.stepCount ?? record.stepCount,
    contextTokens: null,
    turnGapMs: previousInputAt ? Math.max(0, now - previousInputAt) : null,
    // The user spoke: whatever account warm-up we were waiting for just happened.
    awaitingAccountWarm: false,
    settledAfterAccountSwitch: wasAwaiting,
    contextOverCacheLimit: false,
    state: keepTrip ? SCHEDULER_STATE.TRIPPED : SCHEDULER_STATE.ACTIVE,
    tripReason: keepTrip ? trip : null,
    activityPending: true,
    compactAt: null,
    lastSeenAt: iso(now),
  });
  state.activeCascadeId = record.cascadeId;
  return record;
}

/**
 * Start (or restart) the budget window from `now`. Callers pass the per-model learner so a
 * Carbon conversation never inherits a Neon-sized interval.
 */
export function startWindow({ record, config, learner = null, now = Date.now() }) {
  const ttlMs = resolveTtlMs(learner, record.model, config.ttlFallbackMs, record.modelLabel ?? '');
  const plan = planWarm({
    targetWarmMinutes: config.targetWarmMinutes,
    ttlMs,
    ratio: config.pingIntervalRatio,
    expiringRatio: config.expiringRatio,
    nowMs: now,
  });
  Object.assign(record, {
    ttlMs,
    pingIntervalMs: plan.pingIntervalMs,
    windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt),
    nextPingAt: iso(now + plan.pingIntervalMs),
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
export async function refreshConversation({ ls, record, now = Date.now() }) {
  const stepCount = record.stepCount ?? 0;
  const base = Math.max(0, stepCount - 1);
  const checkpointIdx = record.lastCheckpointIdx ?? null;
  const wanted = Math.min(
    record.lastUserInputStepIndex ?? base,
    checkpointIdx ?? base,
    Math.max(0, stepCount - 8),
  );
  const offset = Math.max(0, Math.min(base, wanted));

  const tail = await ls.getTrajectorySteps(record.cascadeId, offset);
  const steps = tail?.steps ?? [];
  if (!steps.length) throw new Error('empty trajectory tail');

  const model = modelOf({ steps }) ?? record.model ?? null;
  const modelChanged = Boolean(model && record.model && model !== record.model);

  let cascadeConfig;
  if (hasUserConfig(steps)) {
    cascadeConfig = cascadeConfigFor({ steps });
  } else if (!modelChanged && record.cascadeConfig) {
    cascadeConfig = record.cascadeConfig;
  } else {
    cascadeConfig = model ? { plannerConfig: { planModel: model } } : record.cascadeConfig ?? null;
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
    contextTokens: context ?? record.contextTokens ?? null,
    contextSource: source ?? record.contextSource ?? null,
    compactedRecently: measured.compactedRecently === true,
    lastCheckpointIdx: effectiveCheckpoint,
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
  const maxTtl = maxTtlForModel(model, label ?? '');
  const learner = observePing(current, {
    gapMs,
    usage,
    hitRateThreshold: config.hitRateThreshold ?? 0.5,
    maxTtlMs: maxTtl,
  });
  const fallbackTtl = defaultTtlForModel(model, config.ttlFallbackMs, label ?? '');
  let ttlMs = learnerTtlMs(learner, fallbackTtl);
  // A cold miss may only ever *lower* the estimate, and nothing may exceed the model's ceiling.
  const cached = Number(usage?.cacheReadTokens ?? 0);
  const hitRate = cacheHitRate(usage);
  const warmEnough = Number.isFinite(hitRate) && hitRate >= (config.hitRateThreshold ?? 0.5);
  if (!(cached > 0) || !warmEnough) ttlMs = Math.min(ttlMs, fallbackTtl);
  ttlMs = Math.min(ttlMs, maxTtl);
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
  if (hashChanged) return { switched: true, reason: 'account_changed' };

  // The fallback runs whether or not an account field exists: usage only ever goes down, so a
  // jump of more than 10 points means a different account (or a monthly reset).
  const fractions = (quota.models ?? [])
    .map((entry) => entry.remainingFraction)
    .filter((value) => Number.isFinite(value));
  if (!fractions.length) return { switched: false, reason: incoming ? 'account_same' : 'no-signal' };

  const worst = Math.min(...fractions);
  const previous = state.lastRemainingFraction;
  state.lastRemainingFraction = worst;
  if (Number.isFinite(previous) && worst - previous > 0.10) return { switched: true, reason: 'quota_jump' };
  return { switched: false, reason: incoming ? 'account_same' : 'no-signal' };
}

/** Clear the trips a new account invalidates; the rest stay sticky. */
export function clearAccountTrips(state) {
  let cleared = 0;
  for (const record of Object.values(state.conversations ?? {})) {
    const reason = record.tripReason;
    if (record.state !== SCHEDULER_STATE.TRIPPED) continue;
    if (reason !== 'budget_floor' && reason !== 'cache_miss') continue;
    record.state = SCHEDULER_STATE.ACTIVE;
    record.tripReason = null;
    record.contextOverCacheLimit = false;
    cleared += 1;
  }
  return cleared;
}

/** Write the handoff index and re-arm the one-shot injection. */
export async function writeHandoff({ ls, state, cascadeId, config, now = Date.now(), reason = 'hibernate' }) {
  const record = getConversation(state, cascadeId, now);
  const json = await ls.getCascadeTrajectory(cascadeId);
  const trajectory = json?.trajectory ?? {};
  const index = extractIndex(trajectory, { cwd: record.cwd ?? null });
  const payload = {
    cascadeId,
    createdAt: iso(now),
    reason,
    model: modelOf(trajectory),
    contextTokens: contextTokens(trajectory),
    stepCount: trajectory.steps?.length ?? 0,
    files: index.files,
    commands: index.commands,
  };
  writeJsonAtomic(handoffPath(cascadeId), payload);
  const markdownFile = handoffMarkdownPath(cascadeId);
  ensureDir(path.dirname(markdownFile));
  fs.writeFileSync(markdownFile, renderMarkdown(index, { cascadeId, now }), 'utf8');

  Object.assign(record, {
    handoffAt: iso(now),
    handoffFiles: index.files.length,
    handoffMessage: renderSystemMessage(index, { budget: config.handoffBudget, now, reason }),
    injectedAtStepIndex: null,
    injectedAt: null,
  });
  return { index, message: record.handoffMessage };
}

export async function readQuota(ls) {
  try {
    const json = await ls.getUserStatus();
    return parseUserStatus(json);
  } catch {
    return null;
  }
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
    const fresh = lastAt !== null && (now - lastAt) <= windowMs;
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
} = {}) {
  // Callers hand us either a timestamp or a clock. Accept both: the daemon passes its clock so a
  // test can freeze time, the CLI passes nothing.
  if (typeof now === 'function') now = now();

  // state.json is the source of truth, not this process's memory: `ember warm` arms a sidecar
  // that is already running, and `ember off` disarms it, without a restart.
  if (reload) {
    try {
      const fresh = loadState(undefined, now);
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

  const quota = await readQuota(ls);

  // A different account has no cache for these conversations: clear the trips that switch
  // invalidates, and wait for the user's own first message to warm the prefix instead of firing a
  // guaranteed-cold 300K ping.
  const accountEvent = detectAccountSwitch(state, quota);
  if (accountEvent.switched) {
    const cleared = clearAccountTrips(state);
    let waiting = 0;
    for (const entry of Object.values(state.conversations ?? {})) {
      if (entry.state === SCHEDULER_STATE.TRIPPED) continue;
      entry.awaitingAccountWarm = true;
      waiting += 1;
    }
    if (audit) appendAudit(auditEvent('account_switch', { reason: accountEvent.reason, cleared, waiting }, { now }));
    log('info', 'account switch detected', { reason: accountEvent.reason, cleared, waiting });
  }

  const all = await ls.getAllCascadeTrajectories();
  const summaries = listSummaries(all);
  if (!summaries.length) {
    if (save) saveState(state);
    return { action: 'idle', reason: 'no_conversations', waitMs: config.pollIntervalMs };
  }

  const pool = selectPool(state, summaries, config, now);
  const results = [];
  for (const summary of pool) {
    try {
      results.push(await tickConversation({ ls, state, config, quota, summary, now, log, audit }));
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

/** One conversation's slice of a tick. Pure enough to test with a fake client. */
export async function tickConversation({ ls, state, config, quota, summary, now = Date.now(), log = () => {}, audit = true } = {}) {
  const active = summary;
  let record = getConversation(state, active.cascadeId, now);
  record.status = active.status;
  record.title = active.title || record.title;

  const lastKnownIndex = record.lastUserInputStepIndex;
  const userReturned = active.lastUserInputStepIndex !== null
    && active.lastUserInputStepIndex !== undefined
    && active.lastUserInputStepIndex !== lastKnownIndex;

  if (userReturned) {
    applyUserReturn({ state, record, summary: active, config, now });
    if (audit) appendAudit(auditEvent('user_return', { cascadeId: active.cascadeId, stepCount: active.stepCount }, { now }));
    return { action: 'idle', reason: 'user_returned', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
  }

  // While the agent runs, it keeps refreshing the cache itself, so the idle window must not
  // start yet — a long tool chain would otherwise burn the budget on a conversation that was
  // never idle. Its context is still worth measuring: a running conversation shows a live K.
  if (isRunning(active.status)) {
    record.activityPending = true;
    const grew = Number.isFinite(active.stepCount) && active.stepCount > (record.stepCount ?? 0);
    if (record.contextTokens === null || grew) {
      try {
        await refreshConversation({ ls, record, now });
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
      refreshed = await refreshConversation({ ls, record, now });
    } catch (error) {
      log('warn', 'tail refresh failed; falling back to a full attach', { message: error?.message });
    }
    if (refreshed) {
      // The agent has settled: this is the moment the idle clock starts.
      annotateQuota(record, quota);

      // Did the user's own just-finished turn also come back cold at a huge context? If the cache
      // is genuinely above the server's limit, pinging would only buy cold reads — say so instead.
      const usage = refreshed.usage;
      const cached = Number(usage?.cacheReadTokens ?? 0);
      const continued = Number.isFinite(record.turnGapMs) && record.turnGapMs < 120000;
      const huge = (record.contextTokens ?? 0) > SERVER_CACHE_LIMIT_TOKENS;
      if (!cached && continued && huge && record.settledAfterAccountSwitch !== true && record.compactedRecently !== true) {
        record.contextOverCacheLimit = true;
      }
      record.settledAt = iso(now);
      record.lastResponseAt = iso(now);
      record.turnHitRate = cacheHitRate(usage) ?? record.turnHitRate ?? null;
      // A new window means the previous window's ping no longer describes this conversation.
      record.lastHitRate = null;
      record.settledAfterAccountSwitch = false;

      // The user's own turn just finished, so the cache question is settled: a cache_miss trip from
      // before it is stale. (A cold, huge, continuous turn is handled by the notice above instead.)
      if (record.state === SCHEDULER_STATE.TRIPPED && record.tripReason === 'cache_miss') {
        record.state = SCHEDULER_STATE.WARM;
        record.tripReason = null;
      }

      startWindow({ record, config, learner: learnerFor(state, record.model), now });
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
        }, { now }));
      }
      return { action: 'idle', reason: 'settled', waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
  }

  if (!record.cascadeConfig || record.contextTokens === null || !record.model) {
    try {
      record = await attachConversation({ ls, state, cascadeId: active.cascadeId, config, quota, lastActiveAt: active.lastUserInputTime, now });
      if (audit) {
        appendAudit(auditEvent('attach', {
          cascadeId: active.cascadeId,
          model: record.model,
          contextTokens: record.contextTokens,
          contextSource: record.contextSource ?? null,
          stepCount: record.stepCount,
        }, { now }));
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
  // account, or a lowered slider. cache_miss clears on the user's next message; marginal_cost
  // stays sticky on purpose.
  if (record.state === SCHEDULER_STATE.TRIPPED && record.tripReason === 'budget_floor'
    && Number.isFinite(quotaPercent) && quotaPercent >= config.minQuotaPercent) {
    record.state = SCHEDULER_STATE.WARM;
    record.tripReason = null;
    if (audit) appendAudit(auditEvent('recover', { cascadeId: active.cascadeId, reason: 'budget_recovered', budgetPercent: quotaPercent }, { now }));
  }

  const decision = decide({ record, config, nowMs: now, quotaPercent });
  log('debug', 'decision', { cascadeId: active.cascadeId, ...decision });

  switch (decision.action) {
    case 'trip': {
      Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: decision.reason });
      if (audit) appendAudit(auditEvent('trip', { cascadeId: active.cascadeId, reason: decision.reason, quotaPercent }, { now }));
      return { ...decision, waitMs: config.pollIntervalMs, cascadeId: active.cascadeId };
    }
    case 'ping': {
      return { ...(await runPing({ ls, state, record, config, quota, quotaPercent, now, log, audit })), cascadeId: active.cascadeId };
    }
    case 'compact': {
      return { ...(await runCompact({ ls, state, record, config, now, log, audit })), cascadeId: active.cascadeId };
    }
    case 'hibernate': {
      return { ...(await runHibernate({ ls, state, record, config, now, log, audit, reason: decision.reason })), cascadeId: active.cascadeId };
    }
    default:
      return { ...decision, waitMs: decision.waitMs ?? config.pollIntervalMs, cascadeId: active.cascadeId };
  }
}

/**
 * The real idle gap before a ping.
 *
 * Measured 2026-12-10: a conversation pinged yesterday, then talked through many turns today, was
 * measured against the *old* `lastPingAt` and produced a 47,262,210 ms (13 h) "gap". The anchor must
 * be the last moment the server's cache was touched — the newest of the ping, the settle and the last
 * model response.
 */
export function pingAnchorGapMs(record, now = Date.now()) {
  const anchor = Math.max(
    parseTime(record?.lastPingAt) ?? 0,
    parseTime(record?.settledAt) ?? 0,
    parseTime(record?.lastResponseAt) ?? 0,
  );
  return anchor > 0 ? Math.max(0, now - anchor) : 0;
}

async function runPing({ ls, state, record, config, quota, quotaPercent, now, log, audit }) {
  const modelBefore = modelQuota(quota, record.model);
  const beforeFraction = modelBefore?.remainingFraction ?? null;
  const gapMs = pingAnchorGapMs(record, now);

  const outcome = await pingConversation({
    ls,
    cascadeId: record.cascadeId,
    config,
    cascadeConfig: record.cascadeConfig,
    stepCountBefore: record.stepCount,
    gapMs,
    // Polling must use the real clock: a frozen `now` would make the settle timeout unreachable.
    now: Date.now,
    log: (level, message, extra) => log(level, message, extra),
  });

  const observation = outcome.ok
    ? recordPingObservation(state, record.model, {
      gapMs,
      usage: outcome.usage,
      config,
      label: record.modelLabel ?? modelBefore?.label ?? null,
    })
    : null;
  const ttlMs = observation?.ttlMs ?? learnerTtlMs(learnerFor(state, record.model), defaultTtlForModel(record.model, config.ttlFallbackMs));
  const interval = observation?.pingIntervalMs ?? pingIntervalMs(ttlMs, config.pingIntervalRatio);

  Object.assign(record, {
    pings: (record.pings ?? 0) + 1,
    lastPingAt: iso(now),
    lastGapMs: gapMs,
    ttlMs,
    pingIntervalMs: interval,
    nextPingAt: iso(now + interval),
    state: SCHEDULER_STATE.WARM,
    dirtyTail: outcome.dirtyTail ?? record.dirtyTail ?? 0,
    stepCount: outcome.reverted ? outcome.stepCountBefore : (outcome.stepCountAfter ?? record.stepCount),
    lastPingOk: outcome.ok,
    lastPingReason: outcome.reason ?? null,
    lastHitRate: cacheShare(outcome.usage),
  });

  let tripped = null;
  if (outcome.ok) {
    let afterFraction = null;
    if (beforeFraction !== null) {
      const settled = await sampleSettled(async () => {
        const fresh = await readQuota(ls);
        return modelQuota(fresh, record.model)?.remainingFraction ?? null;
      }, {
        settleMs: config.quotaSettleMs,
        confirmations: config.quotaSettleConfirmations,
        attempts: Math.max(2, config.quotaSettleConfirmations + 1),
      });
      afterFraction = settled.value;
    }
    const verdict = evaluateGuard({
      budgetPercent: quotaPercent,
      minQuotaPercent: config.minQuotaPercent,
      beforeFraction,
      afterFraction,
      costPerPingThreshold: config.costPerPingThreshold,
      usage: outcome.usage,
      hitRateThreshold: config.hitRateThreshold,
    });
    if (verdict.tripped) {
      tripped = verdict.reasons[0];
      Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: tripped });
    }
  }

  if (audit) {
    appendAudit(auditEvent('ping', {
      cascadeId: record.cascadeId,
      ok: outcome.ok,
      reason: outcome.reason ?? null,
      error: outcome.error ?? null,
      reverted: outcome.reverted ?? null,
      dirtyTail: outcome.dirtyTail ?? null,
      usage: outcome.usage ? {
        inputTokens: outcome.usage.inputTokens,
        cacheReadTokens: outcome.usage.cacheReadTokens ?? null,
        outputTokens: outcome.usage.outputTokens,
      } : null,
      hitRate: record.lastHitRate,
      gapMs,
      quotaBefore: beforeFraction,
      tripped,
    }, { now }));
  }

  if (!outcome.ok) log('warn', 'ping did not complete', { reason: outcome.reason, error: outcome.error });
  return {
    action: 'ping',
    reason: outcome.ok ? (tripped ? `ping_tripped:${tripped}` : 'ping_ok') : `ping_failed:${outcome.reason}`,
    waitMs: tripped ? config.pollIntervalMs : interval,
    usage: outcome.usage ?? null,
    tripped,
  };
}

async function runCompact({ ls, state, record, config, now, log, audit }) {
  Object.assign(record, { state: SCHEDULER_STATE.PREHEAT_COMPACT });

  // Write the handoff BEFORE compacting. A future language server may prune old steps once a
  // checkpoint exists, and the pre-compaction file/line anchors are the entire point of the
  // index — so they are captured while the steps are still there.
  let handoff = null;
  try {
    handoff = await writeHandoff({ ls, state, cascadeId: record.cascadeId, config, now, reason: 'pre-compact' });
  } catch (error) {
    log('warn', 'pre-compact handoff failed', { message: error?.message });
  }

  const outcome = await compactConversation({
    ls,
    cascadeId: record.cascadeId,
    config,
    cascadeConfig: record.cascadeConfig,
    stepCountBefore: record.stepCount,
    now: Date.now,
    log: (level, message, extra) => log(level, message, extra),
  });

  Object.assign(record, {
    state: SCHEDULER_STATE.HIBERNATING,
    compactAt: outcome.ok ? iso(now) : record.compactAt ?? null,
    compactReason: outcome.reason ?? null,
    handoffFiles: handoff?.index?.files?.length ?? record.handoffFiles ?? 0,
  });

  if (audit) {
    appendAudit(auditEvent('compact', {
      cascadeId: record.cascadeId,
      ok: outcome.ok,
      reason: outcome.reason ?? null,
      checkpoint: outcome.checkpoint ?? false,
      handoffFiles: record.handoffFiles,
    }, { now }));
  }

  return {
    action: 'compact',
    reason: outcome.ok ? 'compacted' : `compact_failed:${outcome.reason}`,
    waitMs: config.pollIntervalMs,
  };
}

async function runHibernate({ ls, state, record, config, now, log, audit, reason }) {
  let handoff = null;
  try {
    handoff = await writeHandoff({ ls, state, cascadeId: record.cascadeId, config, now, reason });
  } catch (error) {
    log('warn', 'handoff failed', { message: error?.message });
  }
  Object.assign(record, {
    state: SCHEDULER_STATE.HIBERNATING,
    hibernateReason: reason,
    handoffFiles: handoff?.index?.files?.length ?? record.handoffFiles ?? 0,
  });
  if (audit) {
    appendAudit(auditEvent('hibernate', { cascadeId: record.cascadeId, reason, handoffFiles: record.handoffFiles }, { now }));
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
        const result = await tick({ ls, state, config, now: typeof now === 'function' ? now() : now, log });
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
