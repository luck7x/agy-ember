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

import { STEP, hasCheckpoint, errorStep } from './trajectory.mjs';
import { pollUntil, sleep } from './util.mjs';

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

  const settled = await pollUntil(async () => {
    const tail = await ls.getTrajectorySteps(cascadeId, stepCountBefore);
    const steps = tail?.steps ?? [];
    if (!steps.length) return null;
    if (hasCheckpoint(steps)) return { steps, checkpoint: true, failed: null };
    const failed = errorStep(steps);
    if (failed) return { steps, checkpoint: false, failed };
    return null;
  }, {
    timeoutMs: config.compactTimeoutMs,
    intervalMs: Math.max(2000, Math.round(config.pollIntervalMs)),
    now,
    sleepImpl,
  });

  const value = settled.value ?? {};
  if (value.failed) {
    log('warn', 'compact produced an error step', { cascadeId, error: value.failed.shortError });
    return { ok: false, reason: 'compact_error', error: value.failed.shortError, checkpoint: false };
  }
  if (!settled.ok) {
    log('warn', 'compact did not produce a checkpoint step', { cascadeId });
    return { ok: false, reason: 'no_checkpoint', checkpoint: false };
  }
  return { ok: true, reason: 'compacted', checkpoint: true, steps: value.steps?.map((step) => step.type) ?? [] };
}

export function isCheckpointStep(step) {
  return step?.type === STEP.CHECKPOINT;
}
