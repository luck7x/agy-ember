/**
 * Lossless Handoff Index.
 *
 * Source of truth is the trajectory, not `transcript.jsonl`: the transcript only keeps
 * tool *results*, while the trajectory keeps structured calls —
 *   VIEW_FILE    → viewFile.{absolutePathUri, endLine, numLines}
 *   RUN_COMMAND  → runCommand.{commandLine, cwd, exitCode, shellName}
 *   tool steps   → metadata.toolCall.{name, argumentsJson}
 * so the index costs zero model tokens and needs no extra dependency.
 *
 * The rendered `systemMessage` is capped at `budget` characters (default 300) because it
 * is injected into the conversation *once* and then lives in the prefix forever.
 */

import { fileUriToPath, STEP } from './trajectory.mjs';

const EDIT_TOOL = /(write|edit|replace|create|apply|patch|insert|delete|remove)/i;
const PATH_KEYS = ['TargetFile', 'AbsolutePath', 'Path', 'path', 'targetFile', 'file', 'File', 'Uri', 'uri'];

export function extractIndex(trajectory, { cwd = null } = {}) {
  const steps = Array.isArray(trajectory?.steps) ? trajectory.steps : [];
  const files = new Map();
  const commands = [];

  const record = (rawPath, op, range, at) => {
    const path = normalizePath(rawPath, cwd);
    if (!path) return;
    const previous = files.get(path);
    if (!previous) {
      files.set(path, { path, op, ranges: range ? [range] : [], at });
      return;
    }
    previous.op = op === 'edit' || previous.op === 'edit' ? 'edit' : op;
    previous.at = at ?? previous.at;
    if (range) previous.ranges = mergeRanges([...previous.ranges, range]);
  };

  for (const step of steps) {
    const at = step?.metadata?.createdAt ?? null;

    if (step?.type === STEP.VIEW_FILE) {
      const path = fileUriToPath(step?.viewFile?.absolutePathUri);
      record(path, 'read', readRange(step?.viewFile), at);
      continue;
    }

    if (step?.type === STEP.RUN_COMMAND) {
      const command = step?.runCommand;
      if (command?.commandLine) {
        commands.push({
          commandLine: String(command.commandLine).trim(),
          cwd: command.cwd ?? null,
          exitCode: numeric(command.exitCode),
          shell: command.shellName ?? null,
          at,
        });
      }
      continue;
    }

    const toolName = step?.metadata?.toolCall?.name;
    if (toolName && EDIT_TOOL.test(toolName)) {
      const args = safeJson(step.metadata.toolCall.argumentsJson);
      const path = PATH_KEYS.map((key) => args?.[key]).find((value) => typeof value === 'string' && value.trim());
      record(path, 'edit', null, at);
    }
  }

  return {
    files: [...files.values()].sort((a, b) => String(b.at).localeCompare(String(a.at))),
    commands: dedupeCommands(commands).slice(-3).reverse(),
    stepCount: steps.length,
  };
}

function readRange(viewFile) {
  if (!viewFile) return null;
  const endLine = numeric(viewFile.endLine);
  const numLines = numeric(viewFile.numLines);
  if (endLine === null) return null;
  if (numLines !== null && numLines > 0) {
    return { start: Math.max(1, endLine - numLines + 1), end: endLine };
  }
  const match = /Showing lines (\d+)-(\d+)/.exec(String(viewFile.content ?? ''));
  if (match) return { start: Number(match[1]), end: Number(match[2]) };
  return { start: 1, end: endLine };
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged.slice(0, 2);
}

function dedupeCommands(commands) {
  const seen = new Set();
  const out = [];
  for (const command of commands) {
    const key = `${command.cwd ?? ''}::${command.commandLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(command);
  }
  return out;
}

function normalizePath(rawPath, cwd) {
  if (!rawPath) return null;
  let text = String(rawPath).trim();
  if (!text) return null;
  text = text.replace(/\\/g, '/');
  if (cwd) {
    const base = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
    if (base && text.toLowerCase().startsWith(`${base.toLowerCase()}/`)) text = text.slice(base.length + 1);
  }
  return text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseInt(value, 10);
  return Number.isFinite(num) ? num : null;
}

function safeJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function formatRange(file) {
  if (file.op === 'edit') return 'whole';
  if (!file.ranges?.length) return 'whole';
  const range = file.ranges[0];
  return `L${range.start}-${range.end}`;
}

function stamp(now) {
  const date = now instanceof Date ? now : new Date(now ?? Date.now());
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The one-shot injected message. Never longer than `budget` characters.
 * Edits are listed before reads, and commands last, so truncation drops the least useful part.
 */
export function renderSystemMessage(index, { budget = 300, now = Date.now(), reason = 'pre-compaction' } = {}) {
  const edits = index.files.filter((file) => file.op === 'edit');
  const reads = index.files.filter((file) => file.op !== 'edit');

  const header = `[ember] handoff ${stamp(now)} (${reason})`;
  const groups = [];

  if (edits.length) {
    groups.push({ prefix: 'edit: ', items: edits.map((file) => `${shorten(file.path)} (${formatRange(file)})`) });
  }
  if (reads.length) {
    groups.push({ prefix: 'read: ', items: reads.map((file) => `${shorten(file.path)} (${formatRange(file)})`) });
  }
  if (index.commands.length) {
    groups.push({
      prefix: 'run: ',
      items: index.commands.map((command) => {
        const where = command.cwd ? ` @ ${shorten(command.cwd)}` : '';
        const code = command.exitCode === null ? '' : ` exit ${command.exitCode}`;
        return `\`${clip(command.commandLine, 60)}\`${code}${where}`;
      }),
    });
  }

  const lines = [header];
  for (const group of groups) {
    const rendered = `${group.prefix}${group.items.join(', ')}`;
    if (lines.join('\n').length + 1 + rendered.length <= budget) {
      lines.push(rendered);
      continue;
    }
    // Trim item by item, keeping as many anchors as the budget allows.
    const kept = [];
    for (const item of group.items) {
      const candidate = `${group.prefix}${[...kept, item].join(', ')}`;
      if (lines.join('\n').length + 1 + candidate.length > budget) break;
      kept.push(item);
    }
    if (kept.length) lines.push(`${group.prefix}${kept.join(', ')}`);
  }

  const text = lines.join('\n');
  return text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
}

/** Rendered inline in the chat for the human; the model never reads it. */
export function renderUserMarkdown(index, { now = Date.now() } = {}) {
  const anchors = index.files.length;
  if (!anchors) return '';
  return `**[ember]** restored ${anchors} file anchor${anchors === 1 ? '' : 's'} from the ${stamp(now)} handoff`;
}

/** Full, unbudgeted rendering for `handoff/<cid>.md`. */
export function renderMarkdown(index, { cascadeId = null, now = Date.now() } = {}) {
  const lines = [`# Ember handoff — ${stamp(now)}`, ''];
  if (cascadeId) lines.push(`- conversation: \`${cascadeId}\``);
  lines.push(`- steps scanned: ${index.stepCount}`, '');

  lines.push('## Files', '');
  if (!index.files.length) lines.push('_none_');
  for (const file of index.files) {
    lines.push(`- \`${file.path}\` — ${file.op}, ${file.ranges.map((range) => `L${range.start}-${range.end}`).join(' + ') || 'whole'}`);
  }

  lines.push('', '## Commands', '');
  if (!index.commands.length) lines.push('_none_');
  for (const command of index.commands) {
    lines.push(`- \`${command.commandLine}\`${command.cwd ? ` @ ${command.cwd}` : ''}${command.exitCode === null ? '' : ` → exit ${command.exitCode}`}`);
  }
  lines.push('');
  return lines.join('\n');
}

function shorten(path) {
  const text = String(path);
  if (text.length <= 42) return text;
  const parts = text.split('/');
  return `…/${parts.slice(-2).join('/')}`;
}

function clip(text, max) {
  const value = String(text);
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
