/**
 * Every action that can cost money writes one line here. No content, no prompts,
 * no file bodies — only ids, numbers and decisions, so the log is safe to paste
 * into an issue.
 */

import fs from 'node:fs';

import { appendLine, auditPath, ensureDir } from './paths.mjs';
import { DEFAULTS } from './config.mjs';

export function auditEvent(type, fields = {}, { now = Date.now() } = {}) {
  return {
    at: new Date(now).toISOString(),
    type,
    ...fields,
  };
}

export function appendAudit(event, file = auditPath()) {
  appendLine(file, JSON.stringify(event));
  return event;
}

/** Keep the file bounded; called before appending, cheap because it stats first. */
export function rotateAudit(file = auditPath(), maxBytes = DEFAULTS.auditMaxBytes) {
  try {
    const stat = fs.statSync(file);
    if (stat.size <= maxBytes) return false;
    const backup = `${file}.1`;
    fs.rmSync(backup, { force: true });
    fs.renameSync(file, backup);
    return true;
  } catch {
    return false;
  }
}

export function readAuditTail(file = auditPath(), limit = 20) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    return lines.slice(-limit).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
  } catch {
    return [];
  }
}

export function ensureAuditDir(file = auditPath()) {
  const dir = file.replace(/[\\/][^\\/]+$/, '');
  if (dir) ensureDir(dir);
  return file;
}
