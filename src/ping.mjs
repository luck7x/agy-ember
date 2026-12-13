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

import { lastUsage, errorStep, STEP } from './trajectory.mjs';
import { pollUntil, sleep } from './util.mjs';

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
  now = () => Date.now(),
  sleepImpl = sleep,
  log = () => {},
}) {
  const targetStepIndex = Math.max(0, stepCountBefore - 1);

  await ls.sendUserCascadeMessage(pingRequest({ cascadeId, config, cascadeConfig, template }));

  let firstAnsweredAt = null;
  const usageGraceMs = 5000;
  const settled = await pollUntil(async () => {
    const tail = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
    const steps = tail?.steps ?? [];
    if (!steps.length) return null;
    const failed = errorStep(steps);
    if (failed) return { steps, failed };
    if (lastUsage(steps)) return { steps, failed: null };
    // PLANNER_RESPONSE can appear while streaming before metadata.modelUsage is attached; reverting
    // immediately destroys the step before telemetry lands and turns a 99%-hit ping into usage=null.
    if (!steps.some((step) => step.type === STEP.PLANNER_RESPONSE)) return null;
    const t = now();
    if (firstAnsweredAt === null) firstAnsweredAt = t;
    return t - firstAnsweredAt >= usageGraceMs ? { steps, failed: null } : null;
  }, {
    timeoutMs: config.pingSettleTimeoutMs,
    intervalMs: Math.min(4000, Math.max(1000, Math.round(config.pollIntervalMs / 2))),
    now,
    sleepImpl,
  });

  const steps = settled.value?.steps ?? [];
  const usage = lastUsage(steps);
  const failed = settled.value?.failed ?? null;

  const revert = await revertTail({ ls, cascadeId, cascadeConfig, targetStepIndex, stepCountBefore, config, now, sleepImpl, log });

  if (failed) {
    return {
      ok: false,
      reason: 'send_error',
      error: failed.shortError,
      usage,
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
