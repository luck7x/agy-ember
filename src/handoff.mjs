/** Lossless Mechanical Handoff Index (files + line ranges + commands, capped at `budget` chars). */
import { fileUriToPath, STEP } from './trajectory.mjs';

const EDIT_TOOL = /(write|edit|replace|create|apply|patch|insert|delete|remove)/i;
const PATH_KEYS = ['TargetFile', 'AbsolutePath', 'Path', 'path', 'targetFile', 'file', 'File', 'Uri', 'uri'];

export function extractIndex(trajectory, { cwd = null } = {}) {
  const steps = Array.isArray(trajectory?.steps) ? trajectory.steps : [];
  const files = new Map();
  const commands = [];
  const record = (rawPath, op, range, at) => {
    const p = normalizePath(rawPath, cwd);
    if (!p) return;
    const prev = files.get(p);
    if (!prev) { files.set(p, { path: p, op, ranges: range ? [range] : [], at }); return; }
    prev.op = op === 'edit' || prev.op === 'edit' ? 'edit' : op;
    prev.at = at ?? prev.at;
    if (range) prev.ranges = mergeRanges([...prev.ranges, range]);
  };
  for (const step of steps) {
    const at = step?.metadata?.createdAt ?? null;
    if (step?.type === STEP.VIEW_FILE) { record(fileUriToPath(step?.viewFile?.absolutePathUri), 'read', readRange(step?.viewFile), at); continue; }
    if (step?.type === STEP.RUN_COMMAND) {
      const cmd = step?.runCommand;
      if (cmd?.commandLine) commands.push({ commandLine: String(cmd.commandLine).trim(), cwd: cmd.cwd ?? null, exitCode: numeric(cmd.exitCode), shell: cmd.shellName ?? null, at });
      continue;
    }
    const toolName = step?.metadata?.toolCall?.name;
    if (toolName && EDIT_TOOL.test(toolName)) {
      const args = safeJson(step.metadata.toolCall.argumentsJson);
      record(PATH_KEYS.map((k) => args?.[k]).find((v) => typeof v === 'string' && v.trim()), 'edit', null, at);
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
  if (numLines !== null && numLines > 0) return { start: Math.max(1, endLine - numLines + 1), end: endLine };
  const match = /Showing lines (\d+)-(\d+)/.exec(String(viewFile.content ?? ''));
  return match ? { start: Number(match[1]), end: Number(match[2]) } : { start: 1, end: endLine };
}

function mergeRanges(ranges) {
  const merged = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged.slice(0, 2);
}

function dedupeCommands(commands) {
  const seen = new Set();
  return commands.filter((cmd) => {
    const key = `${cmd.cwd ?? ''}::${cmd.commandLine}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizePath(rawPath, cwd) {
  if (!rawPath) return null;
  let text = String(rawPath).trim().replace(/\\/g, '/');
  if (!text) return null;
  if (cwd) {
    const base = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
    if (base && text.toLowerCase().startsWith(`${base.toLowerCase()}/`)) text = text.slice(base.length + 1);
  }
  return text;
}

function numeric(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function formatRange(file) {
  if (file.op === 'edit' || !file.ranges?.length) return 'whole';
  const r = file.ranges[0];
  return `L${r.start}-${r.end}`;
}

function stamp(now) {
  const d = now instanceof Date ? now : new Date(now ?? Date.now());
  const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function renderSystemMessage(index, { budget = 300, now = Date.now(), reason = 'pre-compaction' } = {}) {
  const edits = index.files.filter((f) => f.op === 'edit');
  const reads = index.files.filter((f) => f.op !== 'edit');
  const groups = [];
  if (edits.length) groups.push({ prefix: 'edit: ', items: edits.map((f) => `${shorten(f.path)} (${formatRange(f)})`) });
  if (reads.length) groups.push({ prefix: 'read: ', items: reads.map((f) => `${shorten(f.path)} (${formatRange(f)})`) });
  if (index.commands.length) {
    groups.push({
      prefix: 'run: ',
      items: index.commands.map((c) => {
        const where = c.cwd ? ` @ ${shorten(c.cwd)}` : '';
        const code = c.exitCode === null ? '' : ` exit ${c.exitCode}`;
        return `\`${clip(c.commandLine, 60)}\`${code}${where}`;
      }),
    });
  }

  const lines = [`[ember] handoff ${stamp(now)} (${reason})`];
  for (const g of groups) {
    const rendered = `${g.prefix}${g.items.join(', ')}`;
    if (lines.join('\n').length + 1 + rendered.length <= budget) { lines.push(rendered); continue; }
    const kept = [];
    for (const item of g.items) {
      if (lines.join('\n').length + 1 + `${g.prefix}${[...kept, item].join(', ')}`.length > budget) break;
      kept.push(item);
    }
    if (kept.length) lines.push(`${g.prefix}${kept.join(', ')}`);
  }
  const text = lines.join('\n');
  return text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
}

export function renderUserMarkdown(index, { now = Date.now() } = {}) {
  const n = index.files.length;
  return n ? `**[ember]** restored ${n} file anchor${n === 1 ? '' : 's'} from the ${stamp(now)} handoff` : '';
}

function shorten(p) {
  const t = String(p);
  return t.length <= 42 ? t : `…/${t.split('/').slice(-2).join('/')}`;
}

function clip(t, max) {
  const v = String(t);
  return v.length <= max ? v : `${v.slice(0, max - 1)}…`;
}
