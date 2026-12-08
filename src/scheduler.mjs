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
import { evaluateGuard } from './guard.mjs';
import { getConversation, isArmed, loadState, saveState, updateConversation } from './state.mjs';
import { cascadeConfigFor, contextTokens, isRunning, listSummaries, modelOf, numSteps } from './trajectory.mjs';
import { learnerTtlMs, observePing, pingIntervalMs, planWarm } from './ttl.mjs';
import { iso, sleep } from './util.mjs';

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

  if (quotaPercent !== null && quotaPercent !== undefined && quotaPercent < config.minQuotaPercent) {
    return { action: 'trip', reason: 'budget_floor', waitMs: config.pollIntervalMs };
  }

  const contextSize = record.contextTokens ?? 0;
  if (contextSize < config.warmMinTokens) return { action: 'idle', reason: 'below_warm_min_tokens' };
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

export function pickActive(state, summaries) {
  if (!summaries?.length) return null;
  const byId = new Map(summaries.map((summary) => [summary.cascadeId, summary]));
  if (state.activeCascadeId && byId.has(state.activeCascadeId)) return byId.get(state.activeCascadeId);
  const sorted = [...summaries].sort((a, b) => parseTime(b.lastUserInputTime) - parseTime(a.lastUserInputTime));
  const chosen = sorted[0] ?? null;
  return Number.isFinite(parseTime(chosen?.lastUserInputTime)) ? chosen : sorted[0] ?? null;
}

/** Attach = the one expensive read per conversation. Everything after that is tail reads. */
export async function attachConversation({ ls, state, cascadeId, config, now = Date.now() }) {
  const json = await ls.getCascadeTrajectory(cascadeId);
  const trajectory = json?.trajectory ?? {};
  const ttlMs = learnerTtlMs(state.learner, config.ttlFallbackMs);
  const plan = planWarm({
    targetWarmMinutes: config.targetWarmMinutes,
    ttlMs,
    ratio: config.pingIntervalRatio,
    expiringRatio: config.expiringRatio,
    nowMs: now,
  });
  const record = updateConversation(state, cascadeId, {
    model: modelOf(trajectory),
    cascadeConfig: cascadeConfigFor(trajectory),
    contextTokens: contextTokens(trajectory),
    stepCount: numSteps(json) || (trajectory.steps?.length ?? 0),
    generatorCount: trajectory.generatorMetadata?.length ?? 0,
    ttlMs,
    pingIntervalMs: plan.pingIntervalMs,
    windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt),
    nextPingAt: iso(now + plan.pingIntervalMs),
    state: SCHEDULER_STATE.WARM,
    tripReason: null,
    attachedAt: iso(now),
  }, now);
  return record;
}

/** A user message means the cache is warm for free and the budget window restarts. */
export function applyUserReturn({ state, record, summary, config, now = Date.now() }) {
  const plan = planWarm({
    targetWarmMinutes: config.targetWarmMinutes,
    ttlMs: record.ttlMs ?? config.ttlFallbackMs,
    ratio: config.pingIntervalRatio,
    expiringRatio: config.expiringRatio,
    nowMs: now,
  });
  Object.assign(record, {
    status: summary.status,
    lastUserInputStepIndex: summary.lastUserInputStepIndex ?? record.lastUserInputStepIndex,
    lastUserInputTime: summary.lastUserInputTime ?? record.lastUserInputTime,
    stepCount: summary.stepCount ?? record.stepCount,
    state: SCHEDULER_STATE.ACTIVE,
    windowEndsAt: iso(plan.windowEndsAt),
    expiringAt: iso(plan.expiringAt),
    nextPingAt: iso(now + plan.pingIntervalMs),
    pingIntervalMs: plan.pingIntervalMs,
    compactAt: null,
    lastSeenAt: iso(now),
  });
  state.activeCascadeId = record.cascadeId;
  return record;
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
export async function tick({
  ls,
  state,
  config,
  now = Date.now(),
  log = () => {},
  save = true,
  audit = true,
  reload = true,
} = {}) {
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
  const quotaPercent = budgetPercent(quota);
  const all = await ls.getAllCascadeTrajectories();
  const summaries = listSummaries(all);
  const active = pickActive(state, summaries);

  if (!active) {
    if (save) saveState(state);
    return { action: 'idle', reason: 'no_conversations', waitMs: config.pollIntervalMs };
  }

  state.activeCascadeId = active.cascadeId;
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
    if (save) saveState(state);
    return { action: 'idle', reason: 'user_returned', waitMs: config.pollIntervalMs };
  }

  if (!record.cascadeConfig || record.contextTokens === null || !record.model) {
    try {
      record = await attachConversation({ ls, state, cascadeId: active.cascadeId, config, now });
      if (audit) {
        appendAudit(auditEvent('attach', {
          cascadeId: active.cascadeId,
          model: record.model,
          contextTokens: record.contextTokens,
          stepCount: record.stepCount,
        }, { now }));
      }
    } catch (error) {
      log('warn', 'attach failed', { cascadeId: active.cascadeId, message: error?.message });
      if (save) saveState(state);
      return { action: 'idle', reason: 'attach_failed', waitMs: config.pollIntervalMs };
    }
  }

  const decision = decide({ record, config, nowMs: now, quotaPercent });
  log('debug', 'decision', { cascadeId: active.cascadeId, ...decision });

  let result = decision;
  switch (decision.action) {
    case 'trip': {
      Object.assign(record, { state: SCHEDULER_STATE.TRIPPED, tripReason: decision.reason });
      if (audit) appendAudit(auditEvent('trip', { cascadeId: active.cascadeId, reason: decision.reason, quotaPercent }, { now }));
      result = { ...decision, waitMs: config.pollIntervalMs };
      break;
    }
    case 'ping': {
      result = await runPing({ ls, state, record, config, quota, quotaPercent, now, log, audit });
      break;
    }
    case 'compact': {
      result = await runCompact({ ls, state, record, config, now, log, audit });
      break;
    }
    case 'hibernate': {
      result = await runHibernate({ ls, state, record, config, now, log, audit, reason: decision.reason });
      break;
    }
    default:
      result = { ...decision, waitMs: decision.waitMs ?? config.pollIntervalMs };
  }

  if (save) saveState(state);
  return result;
}

async function runPing({ ls, state, record, config, quota, quotaPercent, now, log, audit }) {
  const modelBefore = modelQuota(quota, record.model);
  const beforeFraction = modelBefore?.remainingFraction ?? null;
  const gapMs = parseTime(record.lastPingAt) === null ? null : now - parseTime(record.lastPingAt);

  const outcome = await pingConversation({
    ls,
    cascadeId: record.cascadeId,
    config,
    cascadeConfig: record.cascadeConfig,
    stepCountBefore: record.stepCount,
    gapMs,
    now: () => now,
    log: (level, message, extra) => log(level, message, extra),
  });

  const learner = outcome.ok ? observePing(state.learner, { gapMs: gapMs ?? config.ttlFallbackMs, usage: outcome.usage }) : state.learner;
  state.learner = learner;
  const ttlMs = learnerTtlMs(learner, config.ttlFallbackMs);
  const interval = pingIntervalMs(ttlMs, config.pingIntervalRatio);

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
  const outcome = await compactConversation({
    ls,
    cascadeId: record.cascadeId,
    config,
    cascadeConfig: record.cascadeConfig,
    stepCountBefore: record.stepCount,
    now: () => now,
    log: (level, message, extra) => log(level, message, extra),
  });

  let handoff = null;
  try {
    handoff = await writeHandoff({ ls, state, cascadeId: record.cascadeId, config, now, reason: 'compact' });
  } catch (error) {
    log('warn', 'handoff after compact failed', { message: error?.message });
  }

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
        const result = await tick({ ls, state, config, now, log });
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
