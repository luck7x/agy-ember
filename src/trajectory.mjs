/**
 * Reading trajectories without paying for them.
 *
 * Two very different reads:
 *   GetAllCascadeTrajectories      5 KB for the whole account → stepCount / status / last input
 *   GetCascadeTrajectorySteps      ~6 KB for the tail      → the new step's usage
 *   GetCascadeTrajectory           1.6 MB for 132 steps    → only once, when we attach
 *
 * Verified field paths (LS 2.38.0):
 *   trajectorySummaries[cid].{stepCount, status, summary, lastUserInputStepIndex, lastUserInputTime}
 *   trajectory.steps[].{type, status, metadata, userInput, viewFile, runCommand, plannerResponse}
 *   steps[].metadata.{modelUsage, generatorModel, sourceTrajectoryStepInfo, toolCall}
 *   trajectory.generatorMetadata[].chatModel.{model, usage, chatStartMetadata.contextWindowMetadata}
 */

export const STEP = {
  USER_INPUT: 'CORTEX_STEP_TYPE_USER_INPUT',
  PLANNER_RESPONSE: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  VIEW_FILE: 'CORTEX_STEP_TYPE_VIEW_FILE',
  RUN_COMMAND: 'CORTEX_STEP_TYPE_RUN_COMMAND',
  GENERIC: 'CORTEX_STEP_TYPE_GENERIC',
  SYSTEM_MESSAGE: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  ERROR_MESSAGE: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
  CHECKPOINT: 'CORTEX_STEP_TYPE_CHECKPOINT',
};

export const RUN_STATUS = {
  IDLE: 'CASCADE_RUN_STATUS_IDLE',
  RUNNING: 'CASCADE_RUN_STATUS_RUNNING',
  CANCELLED: 'CASCADE_RUN_STATUS_CANCELLED',
};

export function stepTypeName(step) {
  return String(step?.type ?? '').replace('CORTEX_STEP_TYPE_', '');
}

export function summaryMap(json) {
  return json?.trajectorySummaries ?? {};
}

export function pickSummary(json, cascadeId) {
  const summary = summaryMap(json)[cascadeId];
  return summary ?? null;
}

export function listSummaries(json) {
  return Object.entries(summaryMap(json)).map(([cascadeId, summary]) => ({
    cascadeId,
    title: summary?.summary ?? '',
    stepCount: numeric(summary?.stepCount) ?? 0,
    status: summary?.status ?? '',
    lastUserInputStepIndex: numeric(summary?.lastUserInputStepIndex),
    lastUserInputTime: summary?.lastUserInputTime ?? null,
    workspace: summary?.workspaceUri ?? summary?.workspace ?? null,
  }));
}

export function isRunning(status) {
  return status === RUN_STATUS.RUNNING;
}

export function stepsOf(trajectory) {
  return Array.isArray(trajectory?.steps) ? trajectory.steps : [];
}

export function numSteps(json) {
  const total = numeric(json?.numTotalSteps);
  if (total !== null) return total;
  return stepsOf(json?.trajectory).length;
}

export function lastStepIndex(trajectory) {
  const steps = stepsOf(trajectory);
  return steps.length === 0 ? -1 : steps.length - 1;
}

/** The model this conversation actually ran on. */
export function modelOf(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    const model = generators[i]?.chatModel?.model;
    if (model) return model;
  }
  const steps = stepsOf(trajectory);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    const usageModel = step?.metadata?.modelUsage?.model;
    if (usageModel) return usageModel;
    const configured = step?.userInput?.userConfig?.plannerConfig?.planModel;
    if (configured) return configured;
  }
  return null;
}

/**
 * The config a write RPC must carry.
 *
 * Measured: `SendUserCascadeMessage` with no `cascadeConfig` fails hard —
 *   "failed to construct executor: plan model not specified; you must specify a valid model"
 * and the conversation gets a CORTEX_STEP_TYPE_ERROR_MESSAGE step. With
 * `{plannerConfig:{planModel}}` it succeeds and produces a normal PLANNER_RESPONSE.
 *
 * But `plannerConfig.planModel` alone is *not* the user's real config: a UI-sent message carries
 * `userConfig` with the thinking tier and other fields, and pinging with a stripped config would
 * change the request shape and risk the prefix. So whatever the trajectory gives us is deep-copied
 * verbatim; the caller decides whether a fallback is allowed (see refreshConversation).
 */
export function cascadeConfigFor(trajectory, { model = null } = {}) {
  const steps = stepsOf(trajectory);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const config = steps[i]?.userInput?.userConfig;
    if (config && typeof config === 'object' && Object.keys(config).length) {
      return JSON.parse(JSON.stringify(config));
    }
  }
  const resolved = model ?? modelOf(trajectory);
  return resolved ? { plannerConfig: { planModel: resolved } } : null;
}

/** True when a step actually carries a user-supplied config (not our fallback shape). */
export function hasUserConfig(steps) {
  return (steps ?? []).some((step) => {
    const config = step?.userInput?.userConfig;
    return Boolean(config && typeof config === 'object' && Object.keys(config).length);
  });
}

/** Context size the model saw last, straight from the generator metadata. */
export function contextTokens(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    const context = generators[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata;
    const used = numeric(context?.estimatedTokensUsed);
    if (used !== null) return used;
  }
  return null;
}

export function maxContextTokens(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    const max = numeric(generators[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata?.maxContextTokens);
    if (max !== null) return max;
  }
  return null;
}

/** `metadata.modelUsage` is present on PLANNER_RESPONSE steps — cheaper than generator metadata. */
export function usageOfStep(step) {
  return step?.metadata?.modelUsage ?? null;
}

export function lastUsage(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const usage = usageOfStep(steps[i]);
    if (usage) return usage;
  }
  return null;
}

export function hasCheckpoint(steps) {
  return (steps ?? []).some((step) => step?.type === STEP.CHECKPOINT);
}

export function errorStep(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.ERROR_MESSAGE) {
      const error = steps[i]?.errorMessage?.error ?? {};
      return {
        shortError: error.shortError ?? error.userErrorMessage ?? 'unknown error',
        userErrorMessage: error.userErrorMessage ?? '',
      };
    }
  }
  return null;
}

export function summarizeTrajectory(trajectory) {
  const steps = stepsOf(trajectory);
  return {
    stepCount: steps.length,
    lastStepIndex: steps.length - 1,
    generatorCount: Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata.length : 0,
    model: modelOf(trajectory),
    contextTokens: contextTokens(trajectory),
    maxContextTokens: maxContextTokens(trajectory),
    usage: lastUsage(steps),
    types: steps.map(stepTypeName),
  };
}

export function fileUriToPath(uri) {
  if (!uri) return null;
  let text = String(uri);
  if (text.startsWith('file:///')) text = text.slice('file:///'.length);
  else if (text.startsWith('file://')) text = text.slice('file://'.length);
  text = text.replace(/\//g, '\\');
  try {
    text = decodeURIComponent(text);
  } catch {
    // leave it as-is
  }
  return text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseInt(value, 10);
  return Number.isFinite(num) ? num : null;
}
