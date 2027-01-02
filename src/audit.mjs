/** Bounded audit log with automatic size rotation, 16 KB seek-tail reads, and 20-entry RAM ring buffer. */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from './config.mjs';
import { appendLine, auditPath, ensureDir } from './paths.mjs';

const TAIL_READ_BYTES = 16384;
export const auditEvent = (type, fields = {}, { now = Date.now() } = {}) => ({ at: new Date(now).toISOString(), type, ...fields });

export function rotateAudit(file = auditPath(), maxBytes = DEFAULTS.auditMaxBytes) {
  try {
    if (fs.statSync(file).size <= maxBytes) return false;
    const backup = `${file}.1`; fs.rmSync(backup, { force: true }); fs.renameSync(file, backup); return true;
  } catch { return false; }
}

export function appendAudit(event, file = auditPath(), maxBytes = DEFAULTS.auditMaxBytes) {
  rotateAudit(file, maxBytes); appendLine(file, JSON.stringify(event)); return event;
}

export function readAuditTail(file = auditPath(), limit = 20) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size; if (size <= 0) return [];
    const bytesToRead = Math.min(size, Math.max(TAIL_READ_BYTES, limit * 512));
    const offset = Math.max(0, size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    let text = buf.subarray(0, fs.readSync(fd, buf, 0, bytesToRead, offset)).toString('utf8');
    if (offset > 0) { const nl = text.indexOf('\n'); if (nl >= 0) text = text.slice(nl + 1); }
    return text.trim().split('\n').filter(Boolean).slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
  } catch { return []; }
  finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

export async function appendAuditAsync(event, file = auditPath(), maxBytes = DEFAULTS.auditMaxBytes) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    if ((await fs.promises.stat(file)).size > maxBytes) {
      const backup = `${file}.1`;
      await fs.promises.rm(backup, { force: true }).catch(() => {});
      await fs.promises.rename(file, backup).catch(() => {});
    }
  } catch { /* ENOENT on first write */ }
  await fs.promises.appendFile(file, `${JSON.stringify(event)}\n`, 'utf8');
  return event;
}

export function createAuditRing(file = auditPath(), { maxEntries = 20, maxBytes = DEFAULTS.auditMaxBytes } = {}) {
  const entries = readAuditTail(file, maxEntries); let writeChain = Promise.resolve();
  return {
    push(event) {
      entries.push(event); if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries);
      writeChain = writeChain.then(() => appendAuditAsync(event, file, maxBytes)).catch(() => {});
      return event;
    },
    tail: (limit = 5) => entries.slice(-Math.max(1, limit)),
    flush: () => writeChain,
  };
}

export function ensureAuditDir(file = auditPath()) {
  const dir = file.replace(/[\\/][^\\/]+$/, ''); if (dir) ensureDir(dir); return file;
}
