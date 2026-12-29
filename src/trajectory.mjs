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

/** Base prompt + tools, which the usage numbers never include. */
export const PROMPT_BASE_TOKENS = 12000;

export const RUN_STATUS = {
  IDLE: 'CASCADE_RUN_STATUS_IDLE',
  RUNNING: 'CASCADE_RUN_STATUS_RUNNING',
  CANCELLED: 'CASCADE_RUN_STATUS_CANCELLED',
};

export const TRAJECTORY_TYPE = {
  CASCADE: 'CORTEX_TRAJECTORY_TYPE_CASCADE',
  SIDE_QUESTION: 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION',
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

function parseAnnotations(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function formatSideQuestionTitle(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const stripped = text
    .replace(/^(?:支线提问|侧边提问|Side\s+Question)\s*[：:]\s*/i, '')
    .replace(/^支线\s*·\s*/, '')
    .trim();
  if (!stripped || /^(?:支线提问|侧边提问|Side\s+Question)$/i.test(stripped)) return '';
  return `支线 · ${stripped}`;
}

export function listSummaries(json) {
  const entries = Object.entries(summaryMap(json));
  const annotationsById = new Map();
  const sideTitles = new Map();
  const sideParents = new Map();

  for (const [cascadeId, summary] of entries) {
    const ann = parseAnnotations(summary?.annotations);
    if (!ann) continue;
    annotationsById.set(cascadeId, ann);
    if (Array.isArray(ann.sideQuestionCascadeIds)) {
      for (const sideId of ann.sideQuestionCascadeIds) {
        if (typeof sideId === 'string' && sideId) sideParents.set(sideId, cascadeId);
      }
    }
    if (ann.sideQuestionTitles && typeof ann.sideQuestionTitles === 'object') {
      for (const [sideId, sideTitle] of Object.entries(ann.sideQuestionTitles)) {
        if (!sideId) continue;
        sideParents.set(sideId, sideParents.get(sideId) ?? cascadeId);
        if (typeof sideTitle === 'string' && sideTitle.trim()) {
          sideTitles.set(sideId, sideTitle.trim());
        }
      }
    }
  }

  return entries.map(([cascadeId, summary]) => {
    const trajectoryType = summary?.trajectoryType ?? '';
    const isSideQuestion = trajectoryType === TRAJECTORY_TYPE.SIDE_QUESTION
      || sideTitles.has(cascadeId)
      || sideParents.has(cascadeId);
    const ann = annotationsById.get(cascadeId);
    const annTitle = typeof ann?.title === 'string' ? ann.title.trim() : '';
    const title = isSideQuestion
      ? formatSideQuestionTitle(sideTitles.get(cascadeId) || annTitle)
      : (annTitle || (summary?.summary ?? ''));
    return {
      cascadeId,
      title,
      isSideQuestion,
      parentCascadeId: sideParents.get(cascadeId) ?? null,
      stepCount: numeric(summary?.stepCount) ?? 0,
      status: summary?.status ?? '',
      notFullyIdle: summary?.notFullyIdle === true,
      hasActivity: summary?.hasActivity === true,
      backgroundTaskCount: numeric(summary?.backgroundTaskCount) ?? 0,
      lastUserInputStepIndex: numeric(summary?.lastUserInputStepIndex),
      lastUserInputTime: summary?.lastUserInputTime ?? null,
      workspace: summary?.workspaceUri ?? summary?.workspace ?? null,
    };
  });
}

export function isRunning(status) {
  return status === RUN_STATUS.RUNNING;
}

/**
 * True when the foreground LLM executor is IDLE, yet the conversation still has live
 * background processes, timers, or subagents (`notFullyIdle: true` / `backgroundTaskCount > 0`)
 * waiting to deliver an asynchronous wakeup.
 */
export function isWaitingOnBackground(entry) {
  if (!entry || isRunning(entry.status)) return false;
  return entry.notFullyIdle === true || (Number(entry.backgroundTaskCount) > 0);
}

/** True when any step in a page is still an actively running background tool/task step. */
export function hasRunningBackgroundStep(steps) {
  return (steps ?? []).some((step) => step?.status === 'CORTEX_STEP_STATUS_RUNNING'
    && Boolean(step?.taskDetails || step?.runCommand || step?.invokeSubagent || step?.generic));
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
function userInputText(step) {
  const items = step?.userInput?.items;
  if (!Array.isArray(items)) return '';
  return items.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('').trim();
}

function isIgnoredUserStep(step, ignoreText) {
  if (!ignoreText) return false;
  return userInputText(step) === String(ignoreText).trim();
}

export function cascadeConfigFor(trajectory, { model = null, ignoreText = null } = {}) {
  const steps = stepsOf(trajectory);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (isIgnoredUserStep(steps[i], ignoreText)) continue;
    const config = steps[i]?.userInput?.userConfig;
    if (config && typeof config === 'object' && Object.keys(config).length) {
      return JSON.parse(JSON.stringify(config));
    }
  }
  const resolved = model ?? modelOf(trajectory);
  return resolved ? { plannerConfig: { planModel: resolved } } : null;
}

/** The planner config that the renderer itself used, when a FULL trajectory exposes it. */
export function plannerConfigFromTrajectory(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    const chatModel = generators[i]?.chatModel ?? {};
    const candidates = [chatModel.plannerConfig, chatModel.conversationConfig?.plannerConfig, generators[i]?.plannerConfig];
    for (const candidate of candidates) {
      if (candidate && typeof candidate === 'object' && candidate.planModel) return JSON.parse(JSON.stringify(candidate));
    }
  }
  return null;
}

/** True when a step actually carries a user-supplied config (not our fallback shape). */
export function hasUserConfig(steps, { ignoreText = null } = {}) {
  return (steps ?? []).some((step) => {
    if (isIgnoredUserStep(step, ignoreText)) return false;
    const config = step?.userInput?.userConfig;
    return Boolean(config && typeof config === 'object' && Object.keys(config).length);
  });
}

/**
 * Is this the *real* planner config, or the 56-byte `{planModel}` stand-in?
 *
 * Measured 2026-12-11: our ping carried `{plannerConfig:{planModel}}` while the renderer's own turn
 * carried a 5,147-character plannerConfig with `declarativeMixinConfig` (prompt sections) and
 * `toolConfig`. The server keys its implicit cache on that prefix, so every ping was a different
 * request: 155,224 input tokens, `cacheReadTokens: null`, 0% hit.
 */
export function isRichPlannerConfig(config) {
  const planner = config?.plannerConfig;
  if (!planner || typeof planner !== 'object') return false;
  if (planner.toolConfig || planner.declarativeMixinConfig || planner.promptSectionCustomizationConfig) return true;
  return Object.keys(planner).length > 1;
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

/**
 * The true size of the request the model just answered: new tokens plus the cached prefix.
 * This is the most authoritative context measurement the protocol offers.
 */
export function usageTokens(usage) {
  if (!usage) return null;
  const input = numeric(usage.inputTokens);
  const cached = numeric(usage.cacheReadTokens) ?? 0;
  if (input === null && cached === 0) return null;
  return (input ?? 0) + cached;
}

/** Index (absolute) of the newest CHECKPOINT in a page of steps, or null. */
export function lastCheckpointIndex(steps, fromIndex = 0) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.CHECKPOINT) return fromIndex + i;
  }
  return null;
}

/** Newest step with modelUsage whose absolute index is greater than `afterIndex`. */
export function usageAfter(steps, afterIndex, fromIndex = 0) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const index = fromIndex + i;
    if (index <= afterIndex) break;
    const usage = usageOfStep(steps[i]);
    if (usage) return { usage, index, tokens: usageTokens(usage) };
  }
  return null;
}

/**
 * What a just-compacted conversation is worth before it says anything else.
 *
 * A CHECKPOINT carries the compaction call's own usage: `inputTokens` is the *old* size (472K) and
 * `outputTokens` is the summary that replaced it. The next request is roughly that summary plus the
 * fixed prompt base, which is why the first turn after a compaction measures ~23K.
 */
export function estimateFromCheckpoint(step) {
  const usage = usageOfStep(step);
  const summaryTokens = numeric(usage?.outputTokens) ?? numeric(usage?.responseOutputTokens);
  const payload = step?.checkpoint;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  const textTokens = text && text.length > 2 ? Math.round(text.length / 3.5) : 0;
  const estimate = Math.max(summaryTokens ?? 0, textTokens) + PROMPT_BASE_TOKENS;
  return estimate > PROMPT_BASE_TOKENS ? estimate : null;
}

/**
 * Measure a conversation's real context from a page of steps.
 *
 * Everything before the newest CHECKPOINT is dead: the model can no longer see it. So the context
 * is either the newest post-checkpoint request (in + cached), or — right after a compaction — an
 * estimate derived from the checkpoint itself.
 */
export function measureContext({ steps, fromIndex = 0, checkpointIdx = null } = {}) {
  const absoluteCheckpoint = checkpointIdx ?? lastCheckpointIndex(steps, fromIndex);
  const after = absoluteCheckpoint === null ? null : usageAfter(steps, absoluteCheckpoint, fromIndex);
  if (after) return { tokens: after.tokens, source: 'usage', checkpointIdx: absoluteCheckpoint, compactedRecently: false };

  if (absoluteCheckpoint !== null) {
    const local = absoluteCheckpoint - fromIndex;
    const step = steps?.[local];
    const estimate = estimateFromCheckpoint(step);
    if (estimate) return { tokens: estimate, source: 'checkpoint', checkpointIdx: absoluteCheckpoint, compactedRecently: true };
  }

  // No checkpoint at all: the newest request in the page is the context.
  const newest = usageAfter(steps, -1, fromIndex);
  if (newest) return { tokens: newest.tokens, source: 'usage', checkpointIdx: null, compactedRecently: false };

  return { tokens: null, source: null, checkpointIdx: absoluteCheckpoint, compactedRecently: false };
}

export function lastUsage(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const usage = usageOfStep(steps[i]);
    if (usage) return usage;
  }
  return null;
}

/** True server completion timestamp for a step (falls back to createdAt when older builds omit it). */
export function stepTimestamp(step) {
  const meta = step?.metadata;
  if (!meta || typeof meta !== 'object') return null;
  return meta.finishedGeneratingAt ?? meta.completedAt ?? meta.createdAt ?? null;
}

/** Server completion timestamp of the newest step carrying modelUsage. */
export function lastUsageTimestamp(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (usageOfStep(steps[i])) {
      const ts = stepTimestamp(steps[i]);
      if (ts) return ts;
    }
  }
  return null;
}

/** Server timestamp of the newest step in a page. */
export function lastStepTimestamp(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const ts = stepTimestamp(steps[i]);
    if (ts) return ts;
  }
  return null;
}

/** Absolute index of the newest USER_INPUT step in a page, or null. */
export function lastUserInputIndex(steps, fromIndex = 0) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.USER_INPUT) return fromIndex + i;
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
        effect: steps[i]?.errorMessage?.effect ?? null,
        errorCode: numeric(error.errorCode),
      };
    }
  }
  return null;
}

/**
 * Inspect the latest turn in a tail page of steps so `settle` never mistakes a network-crashed
 * turn (`ERROR_EFFECT_TERMINAL` with zero new `modelUsage`) for a fresh KV-cache touch.
 */
export function inspectTurnTail(steps, { ignoreText = null } = {}) {
  if (!Array.isArray(steps) || !steps.length) {
    return { turnUsage: null, turnUsageTimestamp: null, hasTrailingError: false, trailingError: null };
  }
  let turnStart = 0;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.type === STEP.CHECKPOINT) {
      turnStart = i;
      break;
    }
    if (step?.type === STEP.USER_INPUT && !isIgnoredUserStep(step, ignoreText)) {
      turnStart = i;
      break;
    }
  }
  const slice = steps.slice(turnStart);
  let lastUsageIdx = -1;
  let lastErrorIdx = -1;
  for (let i = 0; i < slice.length; i += 1) {
    if (usageOfStep(slice[i])) lastUsageIdx = i;
    if (slice[i]?.type === STEP.ERROR_MESSAGE) lastErrorIdx = i;
  }
  const turnUsage = lastUsageIdx >= 0 ? usageOfStep(slice[lastUsageIdx]) : null;
  const turnUsageTimestamp = lastUsageIdx >= 0 ? stepTimestamp(slice[lastUsageIdx]) : null;
  const hasTrailingError = lastErrorIdx >= 0 && lastErrorIdx > lastUsageIdx;
  const trailingError = hasTrailingError ? errorStep([slice[lastErrorIdx]]) : null;
  return { turnUsage, turnUsageTimestamp, hasTrailingError, trailingError };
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
