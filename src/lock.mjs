/**
 * One writer per data directory.
 *
 * The sidecar (`sidecars/ember/main.mjs`) and a hand-started `ember daemon` must never
 * run at the same time: two schedulers would double-ping and double-spend. Both take
 * this lock, and both exit politely when somebody else holds it.
 *
 * The lock is a JSON file created with O_EXCL plus a heartbeat. A holder that died
 * without releasing (crash, killed terminal) is detected by pid liveness first; the
 * heartbeat is only a safety net for the rare case of a recycled pid. It is generous
 * on purpose: a single tick can legitimately block for minutes (compaction waits up
 * to 180 s, a settled quota sample up to 50 s) and losing the lock mid-tick would let
 * a second writer start double-spending.
 */

import fs from 'node:fs';

import { ensureDir, lockPath } from './paths.mjs';

export const DEFAULT_STALE_MS = 600000;

export function readLock(file = lockPath()) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function writeLock(file, payload) {
  ensureDir(file.replace(/[\\/][^\\/]+$/, ''));
  const handle = fs.openSync(file, 'wx');
  try {
    fs.writeSync(handle, `${JSON.stringify(payload)}\n`);
  } finally {
    fs.closeSync(handle);
  }
}

export function isStale(holder, { now = Date.now(), staleMs = DEFAULT_STALE_MS, isAliveImpl = isAlive } = {}) {
  if (!holder) return true;
  if (holder.pid && holder.pid !== process.pid && !isAliveImpl(holder.pid)) return true;
  const heartbeat = Date.parse(holder.heartbeatAt ?? holder.startedAt ?? '');
  if (Number.isFinite(heartbeat) && now - heartbeat > staleMs) return true;
  return false;
}

/**
 * @returns {{ok: boolean, reason?: string, holder?: object, release: () => void, refresh: () => void}}
 */
export function acquireLock(file = lockPath(), {
  pid = process.pid,
  label = 'ember',
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  isAliveImpl = isAlive,
} = {}) {
  const payload = () => ({
    pid,
    label,
    startedAt: new Date(now).toISOString(),
    heartbeatAt: new Date().toISOString(),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeLock(file, payload());
      return {
        ok: true,
        release: () => releaseLock(file, pid),
        refresh: () => refreshLock(file, pid),
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const holder = readLock(file);
      if (holder && !isStale(holder, { now, staleMs, isAliveImpl })) {
        return { ok: false, reason: 'held', holder, release: () => {}, refresh: () => {} };
      }
      // Stale holder: remove and retry exactly once.
      try {
        fs.rmSync(file, { force: true });
      } catch {
        return { ok: false, reason: 'stuck', holder, release: () => {}, refresh: () => {} };
      }
    }
  }
  return { ok: false, reason: 'held', holder: readLock(file), release: () => {}, refresh: () => {} };
}

export function refreshLock(file = lockPath(), pid = process.pid) {
  const holder = readLock(file);
  if (!holder || holder.pid !== pid) return false;
  try {
    fs.writeFileSync(file, `${JSON.stringify({ ...holder, heartbeatAt: new Date().toISOString() })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(file = lockPath(), pid = process.pid) {
  const holder = readLock(file);
  if (holder && holder.pid !== pid) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function describeLock(holder) {
  if (!holder) return 'no lock';
  return `lock held by ${holder.label ?? 'unknown'} pid ${holder.pid} since ${holder.startedAt ?? '?'}`;
}
