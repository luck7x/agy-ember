/**
 * Trajectory parsing, permanent 3-tier scope detection (`main | side_question | subagent`),
 * synthetic input filtering, and real-time trailing tool-output byte estimation for Mode B.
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

export const PROMPT_BASE_TOKENS = 12000;

export const RELAY_CONTINUE_TEXT = '[Ember 自动接力] 上下文已趁热压缩并无损恢复高信号记忆锚点，请严格依据 anchor.md 中的未完成清单与下一步指示继续自主执行，直至阶段目标全部达成。';

export const RUN_STATUS = {
  IDLE: 'CASCADE_RUN_STATUS_IDLE',
  RUNNING: 'CASCADE_RUN_STATUS_RUNNING',
  CANCELLED: 'CASCADE_RUN_STATUS_CANCELLED',
};

export const TRAJECTORY_TYPE = {
  CASCADE: 'CORTEX_TRAJECTORY_TYPE_CASCADE',
  SIDE_QUESTION: 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION',
};

export function stepTypeName(step) { return String(step?.type ?? '').replace('CORTEX_STEP_TYPE_', ''); }
export function summaryMap(json) { return json?.trajectorySummaries ?? {}; }
export function pickSummary(json, cid) { return summaryMap(json)[cid] ?? null; }

function parseAnnotations(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  }
  return null;
}

export function formatSideQuestionTitle(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const stripped = text.replace(/^(?:支线提问|侧边提问|Side\s+Question)\s*[：:]\s*/i, '').replace(/^支线\s*·\s*/, '').trim();
  return (!stripped || /^(?:支线提问|侧边提问|Side\s+Question)$/i.test(stripped)) ? '' : `支线 · ${stripped}`;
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
      for (const sideId of ann.sideQuestionCascadeIds) if (typeof sideId === 'string' && sideId) sideParents.set(sideId, cascadeId);
    }
    if (ann.sideQuestionTitles && typeof ann.sideQuestionTitles === 'object') {
      for (const [sideId, sideTitle] of Object.entries(ann.sideQuestionTitles)) {
        if (!sideId) continue;
        sideParents.set(sideId, sideParents.get(sideId) ?? cascadeId);
        if (typeof sideTitle === 'string' && sideTitle.trim()) sideTitles.set(sideId, sideTitle.trim());
      }
    }
  }

  return entries.map(([cascadeId, summary]) => {
    const isSideQuestion = (summary?.trajectoryType ?? '') === TRAJECTORY_TYPE.SIDE_QUESTION || sideTitles.has(cascadeId) || sideParents.has(cascadeId);
    const annTitle = typeof annotationsById.get(cascadeId)?.title === 'string' ? annotationsById.get(cascadeId).title.trim() : '';
    const title = isSideQuestion ? formatSideQuestionTitle(sideTitles.get(cascadeId) || annTitle) : (annTitle || (summary?.summary ?? ''));
    return {
      cascadeId, title, isSideQuestion, parentCascadeId: sideParents.get(cascadeId) ?? null,
      stepCount: numeric(summary?.stepCount) ?? 0, status: summary?.status ?? '',
      notFullyIdle: summary?.notFullyIdle === true, hasActivity: summary?.hasActivity === true,
      backgroundTaskCount: numeric(summary?.backgroundTaskCount) ?? 0,
      lastUserInputStepIndex: numeric(summary?.lastUserInputStepIndex),
      lastUserInputTime: summary?.lastUserInputTime ?? null,
      workspace: summary?.workspaceUri ?? summary?.workspace ?? null,
    };
  });
}

export function isSubagentPromptText(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return false;
  if (text.includes('<subagent_reminder>')) return true;
  return text.includes('<SYSTEM_MESSAGE>') && /\[Message\]\s+timestamp=\S+\s+[\s\S]*?\bsender=[0-9a-fA-F-]{8,}/.test(text);
}

function stepPromptText(step) {
  if (!step || typeof step !== 'object') return '';
  return userInputText(step) || String(step?.systemMessage?.systemMessage ?? step?.systemMessage?.message ?? '').trim();
}

/** Permanently classify a conversation into `main | side_question | subagent` (subagent is sticky). */
export function detectScope({ summary = null, steps = [], fromIndex = 0, existingScope = null } = {}) {
  if (existingScope === 'subagent') return 'subagent';
  if (summary?.isSideQuestion === true || existingScope === 'side_question') return 'side_question';
  if (fromIndex === 0 && Array.isArray(steps) && steps.length > 0) {
    const head = steps.slice(0, 3);
    if (head.some((s) => isSubagentPromptText(stepPromptText(s)))) return 'subagent';
    const first = steps[0];
    const hasInitialHumanInput = head.some((s) => s?.type === STEP.USER_INPUT);
    if (first?.type === STEP.SYSTEM_MESSAGE && !hasInitialHumanInput) {
      return 'subagent';
    }
  }
  return existingScope || 'main';
}

export function isRunning(status) { return status === RUN_STATUS.RUNNING; }

export function isWaitingOnBackground(entry) {
  if (!entry || isRunning(entry.status)) return false;
  return entry.notFullyIdle === true || Number(entry.backgroundTaskCount) > 0;
}

export function hasRunningBackgroundStep(steps) {
  return (steps ?? []).some((step) => step?.status === 'CORTEX_STEP_STATUS_RUNNING'
    && Boolean(step?.taskDetails || step?.runCommand || step?.invokeSubagent || step?.generic));
}

export function stepsOf(trajectory) { return Array.isArray(trajectory?.steps) ? trajectory.steps : []; }

export function numSteps(json) {
  const total = numeric(json?.numTotalSteps);
  return total !== null ? total : stepsOf(json?.trajectory).length;
}

export function lastStepIndex(trajectory) {
  const steps = stepsOf(trajectory);
  return steps.length === 0 ? -1 : steps.length - 1;
}

export function modelOf(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    if (generators[i]?.chatModel?.model) return generators[i].chatModel.model;
  }
  const steps = stepsOf(trajectory);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const m = steps[i]?.metadata?.modelUsage?.model ?? steps[i]?.userInput?.userConfig?.plannerConfig?.planModel;
    if (m) return m;
  }
  return null;
}

export function userInputText(step) {
  const items = step?.userInput?.items;
  if (!Array.isArray(items)) return '';
  return items.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('').trim();
}

export function isCompactSlashStep(step) {
  const items = step?.userInput?.items;
  if (Array.isArray(items) && items.some((it) => (it?.item?.slashCommand?.info?.name ?? it?.slashCommand?.info?.name) === 'compact')) return true;
  return (step?.userInput?.slashCommand?.info?.name ?? step?.slashCommand?.info?.name) === 'compact';
}

export function isIgnoredUserStep(step, ignoreText) {
  if (isCompactSlashStep(step)) return true;
  const text = userInputText(step);
  if (!text) return false;
  if (/^\/compact(?:\s|$)/i.test(text) || text === RELAY_CONTINUE_TEXT) return true;
  if (!ignoreText) return false;
  return Array.isArray(ignoreText)
    ? ignoreText.some((candidate) => candidate && text === String(candidate).trim())
    : text === String(ignoreText).trim();
}

export function cascadeConfigFor(trajectory, { model = null, ignoreText = null } = {}) {
  const ignoreList = Array.isArray(ignoreText)
    ? [...ignoreText, RELAY_CONTINUE_TEXT, '/compact']
    : [ignoreText, RELAY_CONTINUE_TEXT, '/compact'].filter(Boolean);
  const steps = stepsOf(trajectory);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (isIgnoredUserStep(steps[i], ignoreList)) continue;
    const cfg = steps[i]?.userInput?.userConfig;
    if (cfg && typeof cfg === 'object' && Object.keys(cfg).length) return JSON.parse(JSON.stringify(cfg));
  }
  const resolved = model ?? modelOf(trajectory);
  return resolved ? { plannerConfig: { planModel: resolved } } : null;
}

export function plannerConfigFromTrajectory(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    const cm = generators[i]?.chatModel ?? {};
    for (const c of [cm.plannerConfig, cm.conversationConfig?.plannerConfig, generators[i]?.plannerConfig]) {
      if (c && typeof c === 'object' && c.planModel) return JSON.parse(JSON.stringify(c));
    }
  }
  return null;
}

function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

/** True when `template` cannot safely replay `cascadeConfig` (model or explicit plannerConfig changed). */
export function isStaleRequestTemplate(template, cascadeConfig) {
  if (!template || typeof template !== 'object') return true;
  const prevCfg = template.cascadeConfig;
  if (!prevCfg || typeof prevCfg !== 'object') return true;
  if (!cascadeConfig || typeof cascadeConfig !== 'object') return false;
  const prev = prevCfg.plannerConfig;
  const cur = cascadeConfig.plannerConfig;
  if (prev?.planModel && cur?.planModel && prev.planModel !== cur.planModel) return true;
  if (cur && typeof cur === 'object') {
    const curKeys = Object.keys(cur).filter((k) => cur[k] !== undefined);
    if (curKeys.some((k) => k !== 'planModel') && canonicalJson(prev ?? {}) !== canonicalJson(cur)) return true;
  }
  for (const k of Object.keys(cascadeConfig)) {
    if (k === 'plannerConfig' || cascadeConfig[k] === undefined) continue;
    if (canonicalJson(prevCfg[k]) !== canonicalJson(cascadeConfig[k])) return true;
  }
  return false;
}

export function hasUserConfig(steps, { ignoreText = null } = {}) {
  const ignoreList = Array.isArray(ignoreText)
    ? [...ignoreText, RELAY_CONTINUE_TEXT, '/compact']
    : [ignoreText, RELAY_CONTINUE_TEXT, '/compact'].filter(Boolean);
  return (steps ?? []).some((step) => {
    if (isIgnoredUserStep(step, ignoreList)) return false;
    const cfg = step?.userInput?.userConfig;
    return Boolean(cfg && typeof cfg === 'object' && Object.keys(cfg).length);
  });
}

export function isRichPlannerConfig(config) {
  const planner = config?.plannerConfig;
  if (!planner || typeof planner !== 'object') return false;
  if (planner.toolConfig || planner.declarativeMixinConfig || planner.promptSectionCustomizationConfig) return true;
  return Object.keys(planner).length > 1;
}

export function contextTokens(trajectory) {
  const generators = Array.isArray(trajectory?.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = generators.length - 1; i >= 0; i -= 1) {
    const used = numeric(generators[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed);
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

export function usageOfStep(step) { return step?.metadata?.modelUsage ?? null; }

export function usageTokens(usage) {
  if (!usage) return null;
  const input = numeric(usage.inputTokens);
  const cached = numeric(usage.cacheReadTokens) ?? 0;
  return input === null && cached === 0 ? null : (input ?? 0) + cached;
}

export function lastCheckpointIndex(steps, fromIndex = 0) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.CHECKPOINT) return fromIndex + i;
  }
  return null;
}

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

export function estimateFromCheckpoint(step) {
  const usage = usageOfStep(step);
  const summaryTokens = numeric(usage?.outputTokens) ?? numeric(usage?.responseOutputTokens);
  const payload = step?.checkpoint;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  const textTokens = text && text.length > 2 ? Math.round(text.length / 3.5) : 0;
  const estimate = Math.max(summaryTokens ?? 0, textTokens) + PROMPT_BASE_TOKENS;
  return estimate > PROMPT_BASE_TOKENS ? estimate : null;
}

export function measureContext({ steps, fromIndex = 0, checkpointIdx = null } = {}) {
  const absCp = checkpointIdx ?? lastCheckpointIndex(steps, fromIndex);
  const after = absCp === null ? null : usageAfter(steps, absCp, fromIndex);
  if (after) return { tokens: after.tokens, source: 'usage', checkpointIdx: absCp, compactedRecently: false };

  if (absCp !== null) {
    const estimate = estimateFromCheckpoint(steps?.[absCp - fromIndex]);
    if (estimate) return { tokens: estimate, source: 'checkpoint', checkpointIdx: absCp, compactedRecently: true };
  }
  const newest = usageAfter(steps, -1, fromIndex);
  if (newest) return { tokens: newest.tokens, source: 'usage', checkpointIdx: null, compactedRecently: false };
  return { tokens: null, source: null, checkpointIdx: absCp, compactedRecently: false };
}

/**
 * Mode B real-time jump guard: estimate extra tokens added by tool steps (`VIEW_FILE`, `RUN_COMMAND`,
 * `GENERIC`) that landed AFTER the latest settled `PLANNER_RESPONSE` usage, without mutating usage stats.
 */
export function estimatePendingToolTokens(steps) {
  if (!Array.isArray(steps) || !steps.length) return 0;
  let lastUsageIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (usageOfStep(steps[i]) || steps[i]?.type === STEP.CHECKPOINT) {
      lastUsageIdx = i;
      break;
    }
  }
  let extraBytes = 0;
  for (let i = lastUsageIdx + 1; i < steps.length; i += 1) {
    const s = steps[i];
    if (!s || s.type === STEP.PLANNER_RESPONSE || s.type === STEP.USER_INPUT) continue;
    const text = s.viewFile?.content
      ?? s.runCommand?.combinedOutput?.full
      ?? s.runCommand?.output
      ?? s.generic?.output
      ?? '';
    if (typeof text === 'string' && text.length) extraBytes += Buffer.byteLength(text, 'utf8');
  }
  return Math.round(extraBytes / 3.5);
}

export function lastUsage(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const u = usageOfStep(steps[i]);
    if (u) return u;
  }
  return null;
}

export function stepTimestamp(step) {
  const m = step?.metadata;
  return m && typeof m === 'object' ? (m.finishedGeneratingAt ?? m.completedAt ?? m.createdAt ?? null) : null;
}

export function lastUsageTimestamp(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (usageOfStep(steps[i])) { const ts = stepTimestamp(steps[i]); if (ts) return ts; }
  }
  return null;
}

export function lastResponseUsageTimestamp(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.PLANNER_RESPONSE && usageOfStep(steps[i])) { const ts = stepTimestamp(steps[i]); if (ts) return ts; }
  }
  return null;
}

export function lastStepTimestamp(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const ts = stepTimestamp(steps[i]);
    if (ts) return ts;
  }
  return null;
}

export function lastUserInputIndex(steps, fromIndex = 0) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.USER_INPUT) return fromIndex + i;
  }
  return null;
}

export function isSystemWrappedUserText(raw) {
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (!t) return false;
  if (/^<(?:SYSTEM_MESSAGE|subagent_reminder)\b/i.test(t) || isSubagentPromptText(t)) return true;
  return /^(?:The following is a <SYSTEM_MESSAGE>|This is a system message)/i.test(t)
    || /(?:^|\n)\s*<SYSTEM_MESSAGE\b[^>]*>[\s\S]*<\/SYSTEM_MESSAGE>$/i.test(t);
}

export function lastRealUserInputTimestamp(steps, { beforeIndex = Infinity, fromIndex = 0, ignoreText = null } = {}) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(beforeIndex) && (fromIndex + i) >= beforeIndex) continue;
    const s = steps[i];
    if (s?.type !== STEP.USER_INPUT || isIgnoredUserStep(s, ignoreText) || isSystemWrappedUserText(userInputText(s))) continue;
    const raw = stepTimestamp(s) ?? s?.timestamp ?? s?.userInput?.timestamp ?? null;
    const ms = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Date.parse(raw) : NaN);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

export function hasCheckpoint(steps) { return (steps ?? []).some((s) => s?.type === STEP.CHECKPOINT); }

export function errorStep(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === STEP.ERROR_MESSAGE) {
      const err = steps[i]?.errorMessage?.error ?? {};
      return {
        shortError: err.shortError ?? err.userErrorMessage ?? 'unknown error',
        userErrorMessage: err.userErrorMessage ?? '',
        effect: steps[i]?.errorMessage?.effect ?? null,
        errorCode: numeric(err.errorCode),
      };
    }
  }
  return null;
}

export function isPingInputStep(step, ignoreText) {
  if (step?.type !== STEP.USER_INPUT || !ignoreText) return false;
  const text = userInputText(step);
  if (!text) return false;
  return Array.isArray(ignoreText)
    ? ignoreText.some((candidate) => candidate && text === String(candidate).trim())
    : text === String(ignoreText).trim();
}

function hasSubstantiveAssistantOutput(step) {
  if (!step || typeof step !== 'object') return false;
  if (usageOfStep(step)) return true;
  if (step.type === STEP.PLANNER_RESPONSE) {
    const pr = step.plannerResponse;
    if (String(pr?.response ?? pr?.modifiedResponse ?? '').trim().length > 0) return true;
    if (Array.isArray(pr?.toolCalls) && pr.toolCalls.length > 0) return true;
  }
  return step.type === STEP.VIEW_FILE || step.type === STEP.RUN_COMMAND || step.type === STEP.GENERIC;
}

export function inspectTurnTail(steps, { ignoreText = null } = {}) {
  if (!Array.isArray(steps) || !steps.length) {
    return {
      hasTurnBoundary: false, hasRealUserTurn: false, unansweredUserTurn: false,
      turnUsage: null, turnUsageTimestamp: null, hasTrailingError: false, trailingError: null,
    };
  }
  let foundIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.type === STEP.CHECKPOINT) { foundIdx = i; break; }
    if (step?.type === STEP.USER_INPUT && !isCompactSlashStep(step)
      && !/^\/compact(?:\s|$)/i.test(userInputText(step)) && !isPingInputStep(step, ignoreText)) {
      foundIdx = i;
      break;
    }
  }
  const hasTurnBoundary = foundIdx >= 0;
  const turnStart = hasTurnBoundary ? foundIdx : 0;
  const head = hasTurnBoundary ? steps[foundIdx] : null;
  const headText = head?.type === STEP.USER_INPUT ? userInputText(head) : '';
  const hasRealUserTurn = Boolean(head?.type === STEP.USER_INPUT && headText !== RELAY_CONTINUE_TEXT && !isSystemWrappedUserText(headText));
  const slice = steps.slice(turnStart);
  let lastUsageIdx = -1;
  let lastErrorIdx = -1;
  let answered = false;
  for (let i = 0; i < slice.length; i += 1) {
    if (i > 0 && isPingInputStep(slice[i], ignoreText)) break;
    if (usageOfStep(slice[i])) lastUsageIdx = i;
    if (slice[i]?.type === STEP.ERROR_MESSAGE) lastErrorIdx = i;
    if ((!hasTurnBoundary || i > 0) && hasSubstantiveAssistantOutput(slice[i])) answered = true;
  }
  const turnUsage = lastUsageIdx >= 0 ? usageOfStep(slice[lastUsageIdx]) : null;
  const turnUsageTimestamp = lastUsageIdx >= 0 ? stepTimestamp(slice[lastUsageIdx]) : null;
  const hasTrailingError = lastErrorIdx >= 0 && lastErrorIdx > lastUsageIdx;
  const trailingError = hasTrailingError ? errorStep([slice[lastErrorIdx]]) : null;
  const unansweredUserTurn = hasRealUserTurn && !answered && turnUsage === null;
  return {
    hasTurnBoundary, hasRealUserTurn, unansweredUserTurn,
    turnUsage, turnUsageTimestamp, hasTrailingError, trailingError,
  };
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
  try { text = decodeURIComponent(text); } catch { /* leave as-is */ }
  return text;
}

function numeric(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}
