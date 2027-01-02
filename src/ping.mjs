/**
 * Keep-warm ping: append one tiny user turn, read cache usage, verify executor idle & un-interrupted
 * fresh summary + tail steps on EVERY revert attempt (including attempt 0), and revert cleanly.
 */

import {
  errorStep, isRunning, isStaleRequestTemplate, isWaitingOnBackground, lastStepTimestamp,
  lastUsage, lastUsageTimestamp, RUN_STATUS, STEP,
} from './trajectory.mjs';
import { pollUntil, sleep } from './util.mjs';

const userStepText = (step) => (Array.isArray(step?.userInput?.items)
  ? step.userInput.items.map((i) => (typeof i?.text === 'string' ? i.text : '')).join('').trim()
  : '');

function isAsyncSystemWakeup(step) {
  if (step?.type !== STEP.SYSTEM_MESSAGE) return false;
  const src = step?.metadata?.source ?? '';
  if (src === 'CORTEX_STEP_SOURCE_SYSTEM') return true;
  if (src === 'CORTEX_STEP_SOURCE_SYSTEM_SDK') return false;
  const msg = String(step?.systemMessage?.systemMessage ?? step?.systemMessage?.message ?? '').trim();
  return Boolean(msg) && !msg.startsWith('[ember] handoff');
}

export function isExternalInterruption(steps, pingText) {
  const list = steps ?? [];
  const inputs = list.filter((s) => s?.type === STEP.USER_INPUT);
  if (inputs.length > 1) return true;
  if (inputs.length === 1) {
    const t = userStepText(inputs[0]);
    if (t && t !== String(pingText ?? '').trim()) return true;
  }
  const responses = list.filter((s) => s?.type === STEP.PLANNER_RESPONSE);
  if (responses.length > 1) return true;
  if (responses.some((s) => Array.isArray(s?.plannerResponse?.toolCalls) && s.plannerResponse.toolCalls.length > 0)) return true;
  return list.some(isAsyncSystemWakeup);
}

export function isPingOnlySteps(steps, pingText) {
  const list = Array.isArray(steps) ? steps : [];
  const expected = String(pingText ?? '').trim();
  return Boolean(list.length && expected && list[0]?.type === STEP.USER_INPUT
    && userStepText(list[0]) === expected && !isExternalInterruption(list, expected));
}

export const pingItems = (config) => [{ text: config.pingText }];

export function pingRequest({ cascadeId, config, cascadeConfig, template = null }) {
  const stale = isStaleRequestTemplate(template, cascadeConfig);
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

const interruptedResult = (stepCountBefore, stepCountAfter, gapMs) => ({
  ok: false, reason: 'user_interrupted', error: null, usage: null, completedAt: null,
  reverted: false, dirtyTail: 0, stepCountBefore, stepCountAfter, gapMs,
});

async function readTailStepsStrict(ls, cascadeId, stepCountBefore) {
  if (typeof ls?.getTrajectorySteps !== 'function') return { ok: true, steps: [] };
  try {
    const res = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
    return Array.isArray(res?.steps) ? { ok: true, steps: res.steps } : { ok: false, steps: [] };
  } catch {
    return { ok: false, steps: [] };
  }
}

function isStepCountConsistent(summary, tailSteps, stepCountBefore) {
  if (!summary || !Number.isFinite(summary.stepCount)) return true;
  if (tailSteps.length === 0) return summary.stepCount <= stepCountBefore;
  const hasUserHead = tailSteps[0]?.type === STEP.USER_INPUT;
  const maxExpected = stepCountBefore + (hasUserHead ? tailSteps.length : Math.max(tailSteps.length, 2));
  return summary.stepCount <= maxExpected;
}

export async function verifySafeToRevert({ ls, cascadeId, stepCountBefore, config }) {
  let summary = null;
  if (typeof ls?.getAllCascadeTrajectories === 'function') {
    try { summary = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId] ?? null; }
    catch { return { safe: false, steps: [], summary: null }; }
    if (!summary || isRunning(summary.status)) return { safe: false, steps: [], summary };
    if (Number.isInteger(summary.lastUserInputStepIndex) && summary.lastUserInputStepIndex > stepCountBefore) return { safe: false, steps: [], summary };
  }
  const tail = await readTailStepsStrict(ls, cascadeId, stepCountBefore);
  const safe = tail.ok && !isExternalInterruption(tail.steps, config.pingText) && isStepCountConsistent(summary, tail.steps, stepCountBefore);
  return { safe, steps: tail.steps, summary };
}

export async function pingConversation({
  ls, cascadeId, config, cascadeConfig, template = null, stepCountBefore, gapMs = null,
  wasWaitingOnBackground = false, backgroundTaskCountBefore = 0,
  now = () => Date.now(), sleepImpl = sleep, log = () => {},
}) {
  const targetStepIndex = Math.max(0, stepCountBefore - 1);
  await ls.sendUserCascadeMessage(pingRequest({ cascadeId, config, cascadeConfig, template }));

  let firstAnsweredAt = null;
  const baseTimeoutMs = Math.max(1000, config.pingSettleTimeoutMs);
  const runningCeilingMs = Math.max(baseTimeoutMs, 180000);
  const idleGraceMs = Math.min(15000, Math.max(4000, Math.round(baseTimeoutMs / 4)));
  const pollIntervalMs = Math.min(4000, Math.max(1000, Math.round(config.pollIntervalMs / 2)));
  const start = now();
  let consecutiveIdle = 0; let lastStatus = null;
  let settled = { ok: false, value: null, interrupted: false };

  while (true) {
    const current = now(); const elapsed = current - start;
    const steps = (await ls.getTrajectorySteps(cascadeId, stepCountBefore))?.steps ?? [];
    if (steps.length) {
      if (isExternalInterruption(steps, config.pingText)) { settled = { ok: false, value: { steps, failed: null }, interrupted: true }; break; }
      const failed = errorStep(steps);
      if (failed) { settled = { ok: true, value: { steps, failed }, interrupted: false }; break; }
      if (lastUsage(steps)) { settled = { ok: true, value: { steps, failed: null }, interrupted: false }; break; }
      if (steps.some((s) => s.type === STEP.PLANNER_RESPONSE)) {
        if (firstAnsweredAt === null) firstAnsweredAt = current;
        if (current - firstAnsweredAt >= 5000) { settled = { ok: true, value: { steps, failed: null }, interrupted: false }; break; }
      }
    }
    if (elapsed >= idleGraceMs && typeof ls.getAllCascadeTrajectories === 'function') {
      try { lastStatus = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId]?.status ?? null; } catch { lastStatus = null; }
      if (lastStatus === RUN_STATUS.IDLE && firstAnsweredAt === null) { if ((consecutiveIdle += 1) >= 2) break; }
      else consecutiveIdle = 0;
    }
    if (elapsed >= (isRunning(lastStatus) ? runningCeilingMs : baseTimeoutMs)) break;
    await sleepImpl(pollIntervalMs);
  }

  const steps = settled.value?.steps ?? [];
  const usage = lastUsage(steps);
  const failed = settled.value?.failed ?? null;
  const completedAt = lastUsageTimestamp(steps) ?? lastStepTimestamp(steps) ?? null;
  if (settled.interrupted) return interruptedResult(stepCountBefore, stepCountBefore + steps.length, gapMs);

  if (failed || !settled.ok) {
    const c = await cancelRunningPingBeforeRevert({ ls, cascadeId, stepCountBefore, config, sleepImpl, log });
    if (c.interrupted) return interruptedResult(stepCountBefore, stepCountBefore + (c.steps?.length ? c.steps : steps).length, gapMs);
  } else {
    const p = await awaitExecutorIdleBeforeRevert({ ls, cascadeId, stepCountBefore, config, wasWaitingOnBackground, backgroundTaskCountBefore, sleepImpl });
    if (p.interrupted) return interruptedResult(stepCountBefore, p.stepCountAfter ?? (stepCountBefore + (p.steps?.length ? p.steps : steps).length), gapMs);
  }

  const revert = await revertTail({ ls, cascadeId, cascadeConfig, targetStepIndex, stepCountBefore, config, now, sleepImpl, log });
  if (revert.interrupted) return interruptedResult(stepCountBefore, revert.stepCountAfter, gapMs);
  if (failed) {
    const error = failed.shortError && failed.shortError !== 'unknown error' ? failed.shortError : (failed.userErrorMessage || failed.shortError);
    return { ok: false, reason: 'send_error', error, usage, completedAt, reverted: revert.reverted, dirtyTail: revert.dirtyTail, stepCountBefore, stepCountAfter: revert.stepCountAfter, gapMs };
  }
  if (!settled.ok) return { ok: false, reason: 'no_response', usage, completedAt: null, reverted: revert.reverted, dirtyTail: revert.dirtyTail, stepCountBefore, stepCountAfter: revert.stepCountAfter, gapMs };
  return { ok: true, usage, completedAt, error: null, reverted: revert.reverted, dirtyTail: revert.dirtyTail, stepCountBefore, stepCountAfter: revert.stepCountAfter, gapMs };
}

async function revertTail({ ls, cascadeId, cascadeConfig, targetStepIndex, stepCountBefore, config, now, sleepImpl, log }) {
  let lastCount = null;
  const attempts = 1 + Math.max(0, config.revertRetries);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0 && typeof ls.cancelCascadeInvocation === 'function' && typeof ls.getAllCascadeTrajectories === 'function') {
      const tailTry = await readTailStepsStrict(ls, cascadeId, stepCountBefore);
      if (!tailTry.ok || isExternalInterruption(tailTry.steps, config.pingText)) return { reverted: false, interrupted: true, dirtyTail: 0, stepCountAfter: stepCountBefore + tailTry.steps.length };
      try {
        const sum = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId];
        if (isRunning(sum?.status) && !(Number.isInteger(sum?.lastUserInputStepIndex) && sum.lastUserInputStepIndex > stepCountBefore)) {
          await ls.cancelCascadeInvocation({ cascadeId, killBackgroundTasks: false }); await sleepImpl(250);
        }
      } catch { /* verified below */ }
    }
    const pre = await verifySafeToRevert({ ls, cascadeId, stepCountBefore, config });
    if (!pre.safe) return { reverted: false, interrupted: true, dirtyTail: 0, stepCountAfter: pre.summary?.stepCount ?? (stepCountBefore + pre.steps.length) };
    try { await ls.revertToCascadeStep(revertRequest({ cascadeId, targetStepIndex, cascadeConfig })); }
    catch (error) { log('warn', 'revert request failed', { attempt, message: error?.message }); }
    const verified = await pollUntil(async () => {
      lastCount = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId]?.stepCount ?? null;
      return lastCount !== null && lastCount <= stepCountBefore ? { stepCount: lastCount } : null;
    }, { timeoutMs: Math.min(15000, config.pingSettleTimeoutMs), intervalMs: 1000, now, sleepImpl });
    if (verified.ok) return { reverted: true, dirtyTail: 0, stepCountAfter: verified.value.stepCount };
  }
  const dirty = lastCount === null ? null : Math.max(0, lastCount - stepCountBefore);
  log('warn', 'revert did not truncate the tail', { cascadeId, stepCountBefore, stepCountAfter: lastCount });
  return { reverted: false, dirtyTail: dirty, stepCountAfter: lastCount };
}

async function awaitExecutorIdleBeforeRevert({ ls, cascadeId, stepCountBefore, config, wasWaitingOnBackground = false, backgroundTaskCountBefore = 0, sleepImpl = sleep }) {
  if (typeof ls?.getAllCascadeTrajectories !== 'function') {
    const tail = await readTailStepsStrict(ls, cascadeId, stepCountBefore);
    return { interrupted: !tail.ok || isExternalInterruption(tail.steps, config.pingText), steps: tail.steps };
  }
  let dropPolls = 0;
  for (let poll = 0; poll < 12; poll += 1) {
    let summary = null;
    try { summary = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId] ?? null; }
    catch { return { interrupted: true, steps: null }; }
    if (!summary) return { interrupted: true, steps: null };
    if (Number.isInteger(summary.lastUserInputStepIndex) && summary.lastUserInputStepIndex > stepCountBefore) {
      return { interrupted: true, steps: null, stepCountAfter: summary.stepCount };
    }

    const tail = await readTailStepsStrict(ls, cascadeId, stepCountBefore);
    if (!tail.ok || isExternalInterruption(tail.steps, config.pingText) || !isStepCountConsistent(summary, tail.steps, stepCountBefore)) {
      return { interrupted: true, steps: tail.steps, stepCountAfter: summary.stepCount };
    }

    const running = isRunning(summary.status);
    const bgDropped = !running && ((wasWaitingOnBackground && !isWaitingOnBackground(summary)) || (backgroundTaskCountBefore > 0 && (Number(summary.backgroundTaskCount) || 0) < backgroundTaskCountBefore));
    if (!running && !bgDropped) return { interrupted: false, steps: tail.steps };
    if (!running && bgDropped && (dropPolls += 1) >= 5) return { interrupted: false, steps: tail.steps };

    if (poll + 1 < 12) await sleepImpl(250);
    else return { interrupted: true, steps: tail.steps, stepCountAfter: summary.stepCount };
  }
  return { interrupted: true, steps: null };
}

async function cancelRunningPingBeforeRevert({ ls, cascadeId, stepCountBefore, config, sleepImpl = sleep, log = () => {} }) {
  if (typeof ls?.getAllCascadeTrajectories !== 'function') return { interrupted: false, steps: null };
  let tail = await readTailStepsStrict(ls, cascadeId, stepCountBefore);
  if (!tail.ok || isExternalInterruption(tail.steps, config.pingText)) return { interrupted: true, steps: tail.steps };
  let summary = null;
  try { summary = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId] ?? null; }
  catch { return { interrupted: true, steps: tail.steps }; }
  if (!summary) return { interrupted: true, steps: tail.steps };
  if (Number.isInteger(summary.lastUserInputStepIndex) && summary.lastUserInputStepIndex > stepCountBefore) {
    return { interrupted: true, steps: tail.steps };
  }
  if (!isRunning(summary.status)) return { interrupted: false, steps: tail.steps };
  if (typeof ls.cancelCascadeInvocation === 'function') {
    try { await ls.cancelCascadeInvocation({ cascadeId, killBackgroundTasks: false }); }
    catch (error) { log('warn', 'cancel ping invocation failed', { cascadeId, message: error?.message }); }
  }
  for (let poll = 0; poll < 24; poll += 1) {
    await sleepImpl(250);
    tail = await readTailStepsStrict(ls, cascadeId, stepCountBefore);
    if (!tail.ok || isExternalInterruption(tail.steps, config.pingText)) return { interrupted: true, steps: tail.steps };
    try { summary = (await ls.getAllCascadeTrajectories())?.trajectorySummaries?.[cascadeId] ?? null; }
    catch { return { interrupted: true, steps: tail.steps }; }
    if (!summary || (Number.isInteger(summary.lastUserInputStepIndex) && summary.lastUserInputStepIndex > stepCountBefore)) {
      return { interrupted: true, steps: tail.steps };
    }
    if (!isRunning(summary.status)) return { interrupted: false, steps: tail.steps };
  }
  return { interrupted: true, steps: tail.steps };
}
