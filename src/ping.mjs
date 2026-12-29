/**
 * The ping: append one tiny user message, read its usage, revert it.
 *
 * Measured on LS 2.38.0 with a throwaway conversation:
 *   - sending WITHOUT `cascadeConfig` fails: the conversation gets a
 *     CORTEX_STEP_TYPE_ERROR_MESSAGE step reading
 *     "failed to construct executor: plan model not specified; you must specify a valid model".
 *     So a ping must always carry `cascadeConfig.plannerConfig.planModel`.
 *   - sending WITH it appends USER_INPUT + PLANNER_RESPONSE and produces a
 *     `generatorMetadata` entry with `usage.{inputTokens, cacheReadTokens?}`.
 *
 * Cache safety: appending at the tail never invalidates the cached prefix, and the
 * reverted tail is cosmetic. A failed revert is a hygiene problem, not a cache killer,
 * so we retry twice, then record `dirtyTail` and move on.
 */

import {
  errorStep, isRunning, isWaitingOnBackground, lastStepTimestamp, lastUsage, lastUsageTimestamp, RUN_STATUS, STEP,
} from './trajectory.mjs';
import { pollUntil, sleep } from './util.mjs';

function userStepText(step) {
  const items = step?.userInput?.items;
  if (!Array.isArray(items)) return '';
  return items.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('').trim();
}

function systemStepText(step) {
  const msg = step?.systemMessage?.systemMessage ?? step?.systemMessage?.message ?? '';
  return typeof msg === 'string' ? msg.trim() : '';
}

function isAsyncSystemWakeup(step) {
  if (step?.type !== STEP.SYSTEM_MESSAGE) return false;
  const source = step?.metadata?.source ?? '';
  if (source === 'CORTEX_STEP_SOURCE_SYSTEM') return true;
  if (source === 'CORTEX_STEP_SOURCE_SYSTEM_SDK') return false;
  const text = systemStepText(step);
  return Boolean(text) && !text.startsWith('[ember] handoff');
}

/**
 * True when the user sent a real message or an asynchronous runtime wakeup (background task,
 * subagent, timer `CORTEX_STEP_SOURCE_SYSTEM`) landed after `stepCountBefore` while our ping was
 * in flight. Reverting in either situation would destroy live conversation steps.
 */
export function isExternalInterruption(steps, pingText) {
  const list = steps ?? [];
  const inputs = list.filter((step) => step?.type === STEP.USER_INPUT);
  if (inputs.length > 1) return true;
  if (inputs.length === 1) {
    const text = userStepText(inputs[0]);
    if (text && text !== String(pingText ?? '').trim()) return true;
  }
  const responses = list.filter((step) => step?.type === STEP.PLANNER_RESPONSE);
  if (responses.length > 1) return true;
  if (responses.some((step) => Array.isArray(step?.plannerResponse?.toolCalls) && step.plannerResponse.toolCalls.length > 0)) {
    return true;
  }
  return list.some(isAsyncSystemWakeup);
}

function isUserInterrupted(steps, pingText) {
  return isExternalInterruption(steps, pingText);
}

/**
 * True when a slice starting at `lastUserInputStepIndex` consists exclusively of Ember's own
 * keep-warm ping (`config.pingText`) plus optional single ping answer or transient/terminal error
 * steps, with zero external user messages, tool calls, or async runtime wakeups after it.
 */
export function isPingOnlySteps(steps, pingText) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length || list[0]?.type !== STEP.USER_INPUT) return false;
  const expected = String(pingText ?? '').trim();
  if (!expected || userStepText(list[0]) !== expected) return false;
  return !isExternalInterruption(list, expected);
}

export function pingItems(config) {
  return [{ text: config.pingText }];
}

export function pingRequest({ cascadeId, config, cascadeConfig, template = null }) {
  const previousModel = template?.cascadeConfig?.plannerConfig?.planModel;
  const currentModel = cascadeConfig?.plannerConfig?.planModel;
  const stale = previousModel && currentModel && previousModel !== currentModel;
  const replay = !stale && template && typeof template === 'object' ? { ...template } : {};
  delete replay.items;
  delete replay.cascadeId;
  const effectiveConfig = replay.cascadeConfig ?? cascadeConfig;
  if (!effectiveConfig?.plannerConfig?.planModel) {
    throw new Error('ping requires cascadeConfig.plannerConfig.planModel (the server rejects it otherwise)');
  }
  return { ...replay, cascadeId, items: pingItems(config), cascadeConfig: effectiveConfig };
}

export function revertRequest({ cascadeId, targetStepIndex, cascadeConfig }) {
  const body = { cascadeId, stepIndex: Math.max(0, targetStepIndex), conversationOnly: true };
  if (cascadeConfig?.plannerConfig?.planModel) body.overrideConfig = cascadeConfig;
  return body;
}

/**
 * @returns {Promise<{ok: boolean, reason?: string, usage?: object|null, reverted?: boolean,
 *   dirtyTail?: number, stepCountBefore?: number, stepCountAfter?: number, error?: string|null}>}
 */
export async function pingConversation({
  ls,
  cascadeId,
  config,
  cascadeConfig,
  template = null,
  stepCountBefore,
  gapMs = null,
  wasWaitingOnBackground = false,
  backgroundTaskCountBefore = 0,
  now = () => Date.now(),
  sleepImpl = sleep,
  log = () => {},
}) {
  const targetStepIndex = Math.max(0, stepCountBefore - 1);

  await ls.sendUserCascadeMessage(pingRequest({ cascadeId, config, cascadeConfig, template }));

  let firstAnsweredAt = null;
  const usageGraceMs = 5000;
  const baseTimeoutMs = Math.max(1000, config.pingSettleTimeoutMs);
  // While the LS explicitly reports CASCADE_RUN_STATUS_RUNNING (high server TTFT, e.g. 60-100 s),
  // never kill an active generation mid-flight — allow up to 180 s before giving up.
  const runningCeilingMs = Math.max(baseTimeoutMs, 180000);
  // If the LS explicitly reports IDLE twice in a row after a short startup grace with no response,
  // fail fast so the scheduler can retry while the cache still has hot headroom.
  const idleGraceMs = Math.min(15000, Math.max(4000, Math.round(baseTimeoutMs / 4)));
  const pollIntervalMs = Math.min(4000, Math.max(1000, Math.round(config.pollIntervalMs / 2)));

  const start = now();
  let consecutiveIdle = 0;
  let lastStatus = null;
  let settled = { ok: false, value: null, interrupted: false };

  while (true) {
    const current = now();
    const elapsed = current - start;
    const tail = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
    const steps = tail?.steps ?? [];
    if (steps.length) {
      if (isUserInterrupted(steps, config.pingText)) {
        settled = { ok: false, value: { steps, failed: null }, interrupted: true };
        break;
      }
      const failed = errorStep(steps);
      if (failed) {
        settled = { ok: true, value: { steps, failed }, interrupted: false };
        break;
      }
      if (lastUsage(steps)) {
        settled = { ok: true, value: { steps, failed: null }, interrupted: false };
        break;
      }
      // PLANNER_RESPONSE can appear while streaming before metadata.modelUsage is attached; reverting
      // immediately destroys the step before telemetry lands and turns a 99%-hit ping into usage=null.
      if (steps.some((step) => step.type === STEP.PLANNER_RESPONSE)) {
        if (firstAnsweredAt === null) firstAnsweredAt = current;
        if (current - firstAnsweredAt >= usageGraceMs) {
          settled = { ok: true, value: { steps, failed: null }, interrupted: false };
          break;
        }
      }
    }

    if (elapsed >= idleGraceMs && typeof ls.getAllCascadeTrajectories === 'function') {
      try {
        const all = await ls.getAllCascadeTrajectories();
        lastStatus = all?.trajectorySummaries?.[cascadeId]?.status ?? null;
      } catch {
        lastStatus = null;
      }
      if (lastStatus === RUN_STATUS.IDLE && firstAnsweredAt === null) {
        consecutiveIdle += 1;
        if (consecutiveIdle >= 2) break;
      } else {
        consecutiveIdle = 0;
      }
    }

    const effectiveLimit = isRunning(lastStatus) ? runningCeilingMs : baseTimeoutMs;
    if (elapsed >= effectiveLimit) break;
    await sleepImpl(pollIntervalMs);
  }

  const steps = settled.value?.steps ?? [];
  const usage = lastUsage(steps);
  const failed = settled.value?.failed ?? null;
  const completedAt = lastUsageTimestamp(steps) ?? lastStepTimestamp(steps) ?? null;

  // Never revert if the user sent a real message while our ping was running.
  if (settled.interrupted) {
    return {
      ok: false,
      reason: 'user_interrupted',
      error: null,
      usage: null,
      completedAt: null,
      reverted: false,
      dirtyTail: 0,
      stepCountBefore,
      stepCountAfter: stepCountBefore + steps.length,
      gapMs,
    };
  }

  if (failed || !settled.ok) {
    // When a ping hits Attempt 1 `ERROR_EFFECT_RETRY_TRANSIENT` (e.g. `loadCodeAssist: EOF`) or
    // times out on a hung socket, the Language Server stays `CASCADE_RUN_STATUS_RUNNING` for ~7 min
    // across 8 exponential backoff retries. Cancel the doomed foreground invocation (preserving all
    // background tasks) and wait briefly for it to stop BEFORE reverting, so the `"Reply OK only"`
    // bubble is always erased cleanly instead of being misclassified as `user_interrupted`.
    const cancelled = await cancelRunningPingBeforeRevert({
      ls,
      cascadeId,
      stepCountBefore,
      config,
      sleepImpl,
      log,
    });
    if (cancelled.interrupted) {
      const finalSteps = cancelled.steps?.length ? cancelled.steps : steps;
      return {
        ok: false,
        reason: 'user_interrupted',
        error: null,
        usage: null,
        completedAt: null,
        reverted: false,
        dirtyTail: 0,
        stepCountBefore,
        stepCountAfter: stepCountBefore + finalSteps.length,
        gapMs,
      };
    }
  } else if (settled.ok) {
    // Wait for the cascade executor to finish `postInvocationHooks` (`message_continue_check`) and
    // transition out of `CASCADE_RUN_STATUS_RUNNING` (plus a brief settle grace when a background
    // task finished mid-ping). Firing `RevertToCascadeStep` 10 ms after `PLANNER_RESPONSE` finishes
    // kills `message_continue_check` mid-flight and strands background-task wakeup messages in inbox.
    const postIdle = await awaitExecutorIdleBeforeRevert({
      ls,
      cascadeId,
      stepCountBefore,
      config,
      wasWaitingOnBackground,
      backgroundTaskCountBefore,
      sleepImpl,
    });
    if (postIdle.interrupted) {
      const finalSteps = postIdle.steps?.length ? postIdle.steps : steps;
      return {
        ok: false,
        reason: 'user_interrupted',
        error: null,
        usage: null,
        completedAt: null,
        reverted: false,
        dirtyTail: 0,
        stepCountBefore,
        stepCountAfter: stepCountBefore + finalSteps.length,
        gapMs,
      };
    }
  }

  const revert = await revertTail({ ls, cascadeId, cascadeConfig, targetStepIndex, stepCountBefore, config, now, sleepImpl, log });
  if (revert.interrupted) {
    return {
      ok: false,
      reason: 'user_interrupted',
      error: null,
      usage: null,
      completedAt: null,
      reverted: false,
      dirtyTail: 0,
      stepCountBefore,
      stepCountAfter: revert.stepCountAfter,
      gapMs,
    };
  }

  if (failed) {
    const errorMessage = failed.shortError && failed.shortError !== 'unknown error'
      ? failed.shortError
      : (failed.userErrorMessage || failed.shortError);
    return {
      ok: false,
      reason: 'send_error',
      error: errorMessage,
      usage,
      completedAt,
      reverted: revert.reverted,
      dirtyTail: revert.dirtyTail,
      stepCountBefore,
      stepCountAfter: revert.stepCountAfter,
      gapMs,
    };
  }

  if (!settled.ok) {
    return {
      ok: false,
      reason: 'no_response',
      usage,
      completedAt: null,
      reverted: revert.reverted,
      dirtyTail: revert.dirtyTail,
      stepCountBefore,
      stepCountAfter: revert.stepCountAfter,
      gapMs,
    };
  }

  return {
    ok: true,
    usage,
    completedAt,
    error: null,
    reverted: revert.reverted,
    dirtyTail: revert.dirtyTail,
    stepCountBefore,
    stepCountAfter: revert.stepCountAfter,
    gapMs,
  };
}

async function revertTail({
  ls,
  cascadeId,
  cascadeConfig,
  targetStepIndex,
  stepCountBefore,
  config,
  now,
  sleepImpl,
  log,
}) {
  let lastCount = null;
  const attempts = 1 + Math.max(0, config.revertRetries);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      if (typeof ls.getTrajectorySteps === 'function') {
        try {
          const latest = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
          const latestSteps = latest?.steps ?? [];
          if (isExternalInterruption(latestSteps, config.pingText)) {
            return {
              reverted: false,
              interrupted: true,
              dirtyTail: 0,
              stepCountAfter: stepCountBefore + latestSteps.length,
            };
          }
        } catch {
          // proceed with revert verification
        }
      }
      if (typeof ls.cancelCascadeInvocation === 'function' && typeof ls.getAllCascadeTrajectories === 'function') {
        try {
          const all = await ls.getAllCascadeTrajectories();
          if (isRunning(all?.trajectorySummaries?.[cascadeId]?.status)) {
            await ls.cancelCascadeInvocation({ cascadeId, killBackgroundTasks: false });
            await sleepImpl(250);
          }
        } catch {
          // best-effort stop before retry revert
        }
      }
    }
    try {
      await ls.revertToCascadeStep(revertRequest({ cascadeId, targetStepIndex, cascadeConfig }));
    } catch (error) {
      log('warn', 'revert request failed', { attempt, message: error?.message });
    }

    const verified = await pollUntil(async () => {
      const json = await ls.getAllCascadeTrajectories();
      const summary = json?.trajectorySummaries?.[cascadeId];
      lastCount = summary?.stepCount ?? null;
      return lastCount !== null && lastCount <= stepCountBefore ? { stepCount: lastCount } : null;
    }, {
      timeoutMs: Math.min(15000, config.pingSettleTimeoutMs),
      intervalMs: 1000,
      now,
      sleepImpl,
    });

    if (verified.ok) return { reverted: true, dirtyTail: 0, stepCountAfter: verified.value.stepCount };
  }

  const dirty = lastCount === null ? null : Math.max(0, lastCount - stepCountBefore);
  log('warn', 'revert did not truncate the tail', { cascadeId, stepCountBefore, stepCountAfter: lastCount });
  return { reverted: false, dirtyTail: dirty, stepCountAfter: lastCount };
}

async function awaitExecutorIdleBeforeRevert({
  ls,
  cascadeId,
  stepCountBefore,
  config,
  wasWaitingOnBackground = false,
  backgroundTaskCountBefore = 0,
  sleepImpl = sleep,
}) {
  if (typeof ls?.getAllCascadeTrajectories !== 'function') return { interrupted: false, steps: null };

  const checkIntervalMs = 250;
  const maxRunningPolls = 12;
  const maxDropGracePolls = 5;
  let dropPolls = 0;

  for (let poll = 0; poll < maxRunningPolls; poll += 1) {
    let summary = null;
    try {
      const all = await ls.getAllCascadeTrajectories();
      summary = all?.trajectorySummaries?.[cascadeId] ?? null;
    } catch {
      return { interrupted: false, steps: null };
    }
    if (!summary) return { interrupted: false, steps: null };

    const running = isRunning(summary.status);
    const liveBgCount = Number(summary.backgroundTaskCount) || 0;
    const liveWaitingBg = isWaitingOnBackground(summary);
    const bgDroppedMidPing = !running && (
      (wasWaitingOnBackground && !liveWaitingBg)
      || (backgroundTaskCountBefore > 0 && liveBgCount < backgroundTaskCountBefore)
    );

    if (!running && !bgDroppedMidPing) {
      return { interrupted: false, steps: null };
    }

    if (typeof ls.getTrajectorySteps === 'function') {
      try {
        const latest = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
        const latestSteps = latest?.steps ?? [];
        if (isExternalInterruption(latestSteps, config.pingText)) {
          return { interrupted: true, steps: latestSteps };
        }
      } catch {
        // keep polling
      }
    }

    if (!running && bgDroppedMidPing) {
      dropPolls += 1;
      if (dropPolls >= maxDropGracePolls) {
        return { interrupted: false, steps: null };
      }
    }

    if (poll + 1 < maxRunningPolls) {
      await sleepImpl(checkIntervalMs);
    } else if (running) {
      let latestSteps = [];
      if (typeof ls.getTrajectorySteps === 'function') {
        try {
          latestSteps = (await ls.getTrajectorySteps(cascadeId, stepCountBefore))?.steps ?? [];
        } catch {
          // ignore
        }
      }
      return { interrupted: isExternalInterruption(latestSteps, config.pingText), steps: latestSteps };
    }
  }

  return { interrupted: false, steps: null };
}

async function cancelRunningPingBeforeRevert({
  ls,
  cascadeId,
  stepCountBefore,
  config,
  sleepImpl = sleep,
  log = () => {},
}) {
  if (typeof ls?.getAllCascadeTrajectories !== 'function') return { interrupted: false, steps: null };

  const readLatestSteps = async () => {
    if (typeof ls.getTrajectorySteps !== 'function') return [];
    try {
      return (await ls.getTrajectorySteps(cascadeId, stepCountBefore))?.steps ?? [];
    } catch {
      return [];
    }
  };

  const initialSteps = await readLatestSteps();
  if (isExternalInterruption(initialSteps, config.pingText)) {
    return { interrupted: true, steps: initialSteps };
  }

  let summary = null;
  try {
    summary = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId] ?? null;
  } catch {
    return { interrupted: false, steps: initialSteps };
  }
  if (!isRunning(summary?.status)) {
    return { interrupted: false, steps: initialSteps };
  }

  if (typeof ls.cancelCascadeInvocation === 'function') {
    try {
      await ls.cancelCascadeInvocation({ cascadeId, killBackgroundTasks: false });
    } catch (error) {
      log('warn', 'cancel ping invocation failed', { cascadeId, message: error?.message });
    }
  }

  const checkIntervalMs = 250;
  const maxCancelPolls = 24;
  let latestSteps = initialSteps;
  for (let poll = 0; poll < maxCancelPolls; poll += 1) {
    await sleepImpl(checkIntervalMs);
    latestSteps = await readLatestSteps();
    if (isExternalInterruption(latestSteps, config.pingText)) {
      return { interrupted: true, steps: latestSteps };
    }
    try {
      summary = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId] ?? null;
    } catch {
      break;
    }
    if (!isRunning(summary?.status)) {
      return { interrupted: false, steps: latestSteps };
    }
  }

  return { interrupted: false, steps: latestSteps };
}
