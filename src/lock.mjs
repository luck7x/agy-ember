/** One writer per data directory (sidecar & CLI lock via O_EXCL; live PID never preempted by heartbeat age). */
import fs from 'node:fs';
import { ensureDir, lockPath } from './paths.mjs';

export const DEFAULT_STALE_MS = 600000;

export function readLock(file = lockPath()) {
  try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); return data && typeof data === 'object' ? data : null; }
  catch { return null; }
}
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}
function writeLock(file, payload) {
  ensureDir(file.replace(/[\\/][^\\/]+$/, ''));
  const handle = fs.openSync(file, 'wx');
  try { fs.writeSync(handle, `${JSON.stringify(payload)}\n`); } finally { fs.closeSync(handle); }
}

export function isStale(holder, { now = Date.now(), staleMs = DEFAULT_STALE_MS, isAliveImpl = isAlive } = {}) {
  if (!holder) return true;
  if (Number.isInteger(holder.pid) && holder.pid > 0) return holder.pid !== process.pid && !isAliveImpl(holder.pid);
  const heartbeat = Date.parse(holder.heartbeatAt ?? holder.startedAt ?? '');
  return Number.isFinite(heartbeat) && now - heartbeat > staleMs;
}

export function acquireLock(file = lockPath(), { pid = process.pid, label = 'ember', now = Date.now(), staleMs = DEFAULT_STALE_MS, isAliveImpl = isAlive } = {}) {
  const payload = () => ({ pid, label, startedAt: new Date(now).toISOString(), heartbeatAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeLock(file, payload());
      return { ok: true, release: () => releaseLock(file, pid), refresh: () => refreshLock(file, pid) };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const holder = readLock(file);
      if (holder && !isStale(holder, { now, staleMs, isAliveImpl })) return { ok: false, reason: 'held', holder, release: () => {}, refresh: () => {} };
      try { fs.rmSync(file, { force: true }); }
      catch { return { ok: false, reason: 'stuck', holder, release: () => {}, refresh: () => {} }; }
    }
  }
  return { ok: false, reason: 'held', holder: readLock(file), release: () => {}, refresh: () => {} };
}

export function refreshLock(file = lockPath(), pid = process.pid) {
  const holder = readLock(file);
  if (!holder || holder.pid !== pid) return false;
  try { fs.writeFileSync(file, `${JSON.stringify({ ...holder, heartbeatAt: new Date().toISOString() })}\n`, 'utf8'); return true; }
  catch { return false; }
}
export function releaseLock(file = lockPath(), pid = process.pid) {
  const holder = readLock(file);
  if (holder && holder.pid !== pid) return false;
  try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
}

export const describeLock = (holder) => (!holder ? 'no lock' : `lock held by ${holder.label ?? 'unknown'} pid ${holder.pid} since ${holder.startedAt ?? '?'}`);
