/**
 * Filesystem layout for agy-ember.
 *
 * Three distinct roots matter:
 *   - the plugin root  (the checkout, or the installed plugin directory)
 *   - the data dir     (state.json / audit.jsonl / handoff files / the lock)
 *   - the Antigravity daemon dir (hub_<port>.json discovery files)
 *
 * Every root can be overridden by an environment variable so the test suite
 * never touches the real user profile.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'agy-ember';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHECKOUT_ROOT = path.resolve(SRC_DIR, '..');

export function homeDir() {
  return process.env.EMBER_HOME || os.homedir();
}

/** Root of the code we are currently running from. */
export function pluginRoot() {
  return process.env.PLUGIN_ROOT || CHECKOUT_ROOT;
}

/** Where `ember install` puts the plugin. */
export function installedPluginRoot() {
  return path.join(homeDir(), '.gemini', 'config', 'plugins', PLUGIN_ID);
}

/**
 * Persistent data. Antigravity hands installed plugins a PLUGIN_DATA env var;
 * outside Antigravity we fall back to the same directory the platform uses.
 */
export function dataDir() {
  if (process.env.EMBER_DATA_DIR) return process.env.EMBER_DATA_DIR;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  return path.join(homeDir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
}

export function daemonDir() {
  if (process.env.EMBER_DAEMON_DIR) return process.env.EMBER_DAEMON_DIR;
  return path.join(homeDir(), '.gemini', 'antigravity', 'daemon');
}

export function statePath() {
  return path.join(dataDir(), 'state.json');
}

export function auditPath() {
  return path.join(dataDir(), 'audit.jsonl');
}

export function lockPath() {
  return path.join(dataDir(), 'ember.lock');
}

export function handoffDir() {
  return path.join(dataDir(), 'handoff');
}

export function handoffPath(conversationId) {
  return path.join(handoffDir(), `${conversationId}.json`);
}

export function handoffMarkdownPath(conversationId) {
  return path.join(handoffDir(), `${conversationId}.md`);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
let writeSeq = 0;

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (SLEEP_BUFFER) {
    try {
      Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
      return;
    } catch {
      // fall through
    }
  }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* bounded fallback */ }
}

/**
 * Rename `src` onto `dest` with bounded retries for transient Windows NTFS sharing locks
 * (`EPERM` / `EBUSY` / `EACCES` from concurrent readers, hooks, or AV scanners).
 */
function renameWithRetry(src, dest, delays = [5, 10, 20, 40, 60, 100, 150, 200]) {
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (error) {
      lastError = error;
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt === delays.length) throw error;
      sleepSync(delays[attempt]);
    }
  }
  throw lastError;
}

/**
 * Discriminated JSON reader that distinguishes genuine `ENOENT` from transient Windows locks
 * (`EPERM`/`EBUSY`/`EACCES`) and corrupt bytes, retrying brief replace windows before giving up.
 *
 * @returns {{status: 'ok', data: any} | {status: 'missing'} | {status: 'corrupt', error: Error} | {status: 'error', error: Error}}
 */
export function readJsonFile(file, { retryDelays = [5, 15, 30, 60, 100] } = {}) {
  let enoentCount = 0;
  let lastError = null;
  let lastKind = 'error';

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (!raw.trim()) {
        const emptyErr = new SyntaxError('Empty JSON file');
        lastError = emptyErr;
        lastKind = 'corrupt';
        if (attempt < retryDelays.length) {
          sleepSync(retryDelays[attempt]);
          continue;
        }
        return { status: 'corrupt', error: emptyErr };
      }
      return { status: 'ok', data: JSON.parse(raw) };
    } catch (error) {
      lastError = error;
      if (error?.code === 'ENOENT') {
        enoentCount += 1;
        // Confirm ENOENT across a tiny gap so a Windows mid-replace window isn't mistaken for missing.
        if (enoentCount <= 2 && attempt < retryDelays.length) {
          sleepSync(retryDelays[attempt]);
          continue;
        }
        return { status: 'missing' };
      }
      if (TRANSIENT_FS_CODES.has(error?.code)) {
        lastKind = 'error';
        if (attempt < retryDelays.length) {
          sleepSync(retryDelays[attempt]);
          continue;
        }
        return { status: 'error', error };
      }
      if (error instanceof SyntaxError) {
        lastKind = 'corrupt';
        if (attempt < Math.min(2, retryDelays.length)) {
          sleepSync(retryDelays[attempt]);
          continue;
        }
        return { status: 'corrupt', error };
      }
      return { status: 'error', error };
    }
  }
  return { status: lastKind, error: lastError ?? new Error('read failed') };
}

export function readJson(file, fallback = null) {
  const result = readJsonFile(file);
  return result.status === 'ok' ? result.data : fallback;
}

/**
 * Snapshot a verified existing JSON file to `${file}.bak` before overwriting it.
 * Best-effort: never blocks the primary write and never overwrites a good `.bak` with corrupt bytes.
 */
function snapshotBackup(file) {
  const current = readJsonFile(file, { retryDelays: [5, 15] });
  if (current.status !== 'ok' || !current.data || typeof current.data !== 'object') return;
  const bak = `${file}.bak`;
  const bakTmp = `${bak}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
  try {
    fs.writeFileSync(bakTmp, `${JSON.stringify(current.data, null, 2)}\n`, 'utf8');
    renameWithRetry(bakTmp, bak, [5, 15, 30]);
  } catch {
    try { fs.rmSync(bakTmp, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Write JSON atomically: write to a unique sibling temp file, optionally snapshot the previous
 * verified file to `${file}.bak`, then rename with Windows lock retry and clean up on failure.
 */
export function writeJsonAtomic(file, value, { backup = false } = {}) {
  ensureDir(path.dirname(file));
  if (backup) snapshotBackup(file);
  const tmp = `${file}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameWithRetry(tmp, file);
    return file;
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export function appendLine(file, line) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${line}\n`, 'utf8');
}
