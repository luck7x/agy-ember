/**
 * Hot compaction.
 *
 * There is no `CompactConversation` RPC in this build (404, and the string is absent from
 * the 13.8 MB renderer bundle). The only path is the system slash command, sent as a
 * scope item exactly the way the composer does it:
 *
 *   items: [{ item: { slashCommand: {
 *     info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' },
 *     argumentValues: {} } } }]
 *
 * `GetSlashCommands` confirms `compact` is advertised on every conversation (it works
 * without any cascadeConfig, verified 200). Compaction is the one irreversible semantic
 * operation in this plugin, so it is only ever attempted while the cache is still hot,
 * and the result is verified against the trajectory: no CHECKPOINT step → report failure,
 * never retry blind.
 */

import { errorStep, hasCheckpoint, isRunning, RUN_STATUS, STEP } from './trajectory.mjs';
import { sleep } from './util.mjs';

export const COMPACT_COMMAND = 'compact';

export function compactItems() {
  return [
    {
      item: {
        slashCommand: {
          info: { name: COMPACT_COMMAND, type: 'SLASH_COMMAND_TYPE_SYSTEM' },
          argumentValues: {},
        },
      },
    },
  ];
}

export function compactRequest({ cascadeId, cascadeConfig, template = null }) {
  const previousModel = template?.cascadeConfig?.plannerConfig?.planModel;
  const currentModel = cascadeConfig?.plannerConfig?.planModel;
  const stale = previousModel && currentModel && previousModel !== currentModel;
  const replay = !stale && template && typeof template === 'object' ? { ...template } : {};
  delete replay.items;
  delete replay.cascadeId;
  const effectiveConfig = replay.cascadeConfig ?? cascadeConfig;
  if (!effectiveConfig?.plannerConfig?.planModel) {
    throw new Error('compact requires cascadeConfig.plannerConfig.planModel (the server rejects it otherwise)');
  }
  return { ...replay, cascadeId, items: compactItems(), cascadeConfig: effectiveConfig };
}

export function findCompactCommand(json) {
  const commands = json?.commands ?? json?.slashCommands ?? [];
  const list = Array.isArray(commands) ? commands : Object.values(commands);
  return list.find((entry) => entry?.info?.name === COMPACT_COMMAND) ?? null;
}

function userStepText(step) {
  const items = step?.userInput?.items;
  if (!Array.isArray(items)) return '';
  return items.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('').trim();
}

function isAsyncSystemWakeup(step) {
  if (step?.type !== STEP.SYSTEM_MESSAGE) return false;
  const source = step?.metadata?.source ?? '';
  if (source === 'CORTEX_STEP_SOURCE_SYSTEM') return true;
  if (source === 'CORTEX_STEP_SOURCE_SYSTEM_SDK') return false;
  const msg = step?.systemMessage?.systemMessage ?? step?.systemMessage?.message ?? '';
  const text = typeof msg === 'string' ? msg.trim() : '';
  return Boolean(text) && !text.startsWith('[ember] handoff');
}

/**
 * True when the user sent a real message or an async runtime wakeup arrived while `/compact`
 * was running. Continuing to wait 180 s would freeze the pool and overwrite active state.
 */
export function isCompactInterrupted(steps) {
  const list = steps ?? [];
  const inputs = list.filter((step) => step?.type === STEP.USER_INPUT);
  if (inputs.length > 1) return true;
  if (inputs.length === 1) {
    const text = userStepText(inputs[0]);
    if (text && text !== '/compact') return true;
  }
  return list.some(isAsyncSystemWakeup);
}

export async function compactConversation({
  ls,
  cascadeId,
  config,
  cascadeConfig,
  template = null,
  stepCountBefore,
  now = () => Date.now(),
  sleepImpl = sleep,
  log = () => {},
}) {
  await ls.sendUserCascadeMessage(compactRequest({ cascadeId, cascadeConfig, template }));

  const timeoutMs = Math.max(1000, config.compactTimeoutMs);
  const intervalMs = Math.max(2000, Math.round(config.pollIntervalMs));
  const idleGraceMs = Math.min(15000, Math.max(4000, Math.round(timeoutMs / 4)));
  const start = now();
  let consecutiveIdle = 0;

  while (true) {
    const current = now();
    const elapsed = current - start;
    const tail = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
    const steps = tail?.steps ?? [];
    if (steps.length) {
      if (hasCheckpoint(steps)) {
        return { ok: true, reason: 'compacted', checkpoint: true, steps: steps.map((step) => step.type) };
      }
      if (isCompactInterrupted(steps)) {
        log('info', 'compact interrupted by external activity', { cascadeId });
        return { ok: false, reason: 'user_interrupted', checkpoint: false };
      }
      const failed = errorStep(steps);
      if (failed) {
        log('warn', 'compact produced an error step', { cascadeId, error: failed.shortError });
        return { ok: false, reason: 'compact_error', error: failed.shortError, checkpoint: false };
      }
    }

    if (elapsed >= idleGraceMs && typeof ls.getAllCascadeTrajectories === 'function') {
      let status = null;
      try {
        const all = await ls.getAllCascadeTrajectories();
        status = all?.trajectorySummaries?.[cascadeId]?.status ?? null;
      } catch {
        status = null;
      }
      if (status === RUN_STATUS.IDLE) {
        consecutiveIdle += 1;
        if (consecutiveIdle >= 2) break;
      } else if (isRunning(status)) {
        consecutiveIdle = 0;
      }
    }

    if (elapsed >= timeoutMs) break;
    await sleepImpl(intervalMs);
  }

  log('warn', 'compact did not produce a checkpoint step', { cascadeId });
  return { ok: false, reason: 'no_checkpoint', checkpoint: false };
}

export function isCheckpointStep(step) {
  return step?.type === STEP.CHECKPOINT;
}
