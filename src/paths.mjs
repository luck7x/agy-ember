/** Unified filesystem layout & non-blocking atomic JSON/text helpers for agy-ember v5.x. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'agy-ember';
export const TRACK_NAME_RE = /^[a-z0-9_-]+$/;
export const RESERVED_TRACK_NAMES = new Set(['_archived']);
export const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const CHECKOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
let writeSeq = 0; let migrationChecked = false; let migratedFromLegacy = false;

export const homeDir = () => process.env.EMBER_HOME || process.env.ANCHOR_HOME || os.homedir();
export const pluginRoot = () => process.env.PLUGIN_ROOT || CHECKOUT_ROOT;
export const installedPluginRoot = () => path.join(homeDir(), '.gemini', 'config', 'plugins', PLUGIN_ID);
export const dataDir = () => process.env.EMBER_DATA_DIR || process.env.PLUGIN_DATA || path.join(homeDir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
export const daemonDir = () => process.env.EMBER_DAEMON_DIR || path.join(homeDir(), '.gemini', 'antigravity', 'daemon');
export const statePath = () => path.join(dataDir(), 'state.json');
export const auditPath = () => path.join(dataDir(), 'audit.jsonl');
export const lockPath = () => path.join(dataDir(), 'ember.lock');
export const handoffDir = () => path.join(dataDir(), 'handoff');
export const handoffPath = (cid) => { assertValidSessionId(cid); return path.join(handoffDir(), `${cid}.json`); };
export const mailboxDir = () => path.join(dataDir(), 'mailbox');
export const mailboxPath = (cid) => { assertValidSessionId(cid); return path.join(mailboxDir(), `${cid}.json`); };
export const mailboxRecoveryPath = (cid) => { assertValidSessionId(cid); return path.join(mailboxDir(), `${cid}.recovery.json`); };
export const mailboxNoticePath = (cid) => { assertValidSessionId(cid); return path.join(mailboxDir(), `${cid}.notice.json`); };
export const relayDir = () => path.join(dataDir(), 'relay');
export const relayPath = (cid) => { assertValidSessionId(cid); return path.join(relayDir(), `${cid}.json`); };
export const legacyAnchorDataDir = () => path.join(homeDir(), '.gemini', 'antigravity', 'plugin_data', 'agy-anchor');
export const anchorDataDir = () => process.env.ANCHOR_DATA_DIR || path.join(dataDir(), 'anchor');
export const brainDir = () => process.env.ANCHOR_BRAIN_DIR || path.join(homeDir(), '.gemini', 'antigravity', 'brain');

function copyDirIfMissing(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return false;
  let copied = false;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name); const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) { if (copyDirIfMissing(src, dst)) copied = true; }
    else if (entry.isFile() && !fs.existsSync(dst)) { fs.copyFileSync(src, dst); copied = true; }
  }
  return copied;
}

export function ensureAnchorDataMigrated() {
  if (migrationChecked) return { migrated: migratedFromLegacy };
  migrationChecked = true;
  if (process.env.ANCHOR_DATA_DIR || process.env.EMBER_DATA_DIR || process.env.ANCHOR_DISABLE_MIGRATION === '1') return { migrated: false };
  try {
    const legacy = legacyAnchorDataDir(); const target = anchorDataDir();
    if (!fs.existsSync(legacy) || path.resolve(legacy) === path.resolve(target)) return { migrated: false };
    const marker = path.join(target, '.migrated-from-agy-anchor');
    if (fs.existsSync(marker)) { migratedFromLegacy = true; return { migrated: true }; }
    let changed = copyDirIfMissing(path.join(legacy, 'tracks'), path.join(target, 'tracks'));
    const srcIdx = path.join(legacy, 'sessions-index.json'); const dstIdx = path.join(target, 'sessions-index.json');
    if (fs.existsSync(srcIdx) && !fs.existsSync(dstIdx)) { fs.mkdirSync(target, { recursive: true }); fs.copyFileSync(srcIdx, dstIdx); changed = true; }
    if (changed) { fs.mkdirSync(target, { recursive: true }); fs.writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8'); migratedFromLegacy = true; }
  } catch { /* fail-open */ }
  return { migrated: migratedFromLegacy };
}

export const isValidTrackName = (n) => typeof n === 'string' && n.length >= 1 && n.length <= 64 && !RESERVED_TRACK_NAMES.has(n) && TRACK_NAME_RE.test(n);
export function assertValidTrackName(name) {
  if (!isValidTrackName(name)) throw new Error(`Invalid track name "${String(name)}": must match /^[a-z0-9_-]+$/ (1..64 chars)`);
  const base = path.resolve(tracksDir()); const rel = path.relative(base, path.resolve(base, name));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) throw new Error(`Track path traversal blocked: "${name}"`);
  return name;
}

export const isValidSessionId = (cid) => typeof cid === 'string' && SESSION_ID_RE.test(cid);
export function assertValidSessionId(cid) { if (!isValidSessionId(cid)) throw new Error(`Invalid session ID "${String(cid)}"`); return cid; }

export const tracksDir = () => path.join(anchorDataDir(), 'tracks');
export const archivedTracksDir = () => path.join(tracksDir(), '_archived');
export const tracksIndexPath = () => path.join(tracksDir(), 'index.md');
export const trackDir = (name) => { assertValidTrackName(name); return path.join(tracksDir(), name); };
export const trackMemoryPath = (name) => path.join(trackDir(name), 'memory.md');
export const trackInboxPath = (name) => path.join(trackDir(name), 'inbox.md');
export const trackFingerprintsPath = (name) => path.join(trackDir(name), '.fingerprints.json');
export const sessionsIndexPath = () => path.join(anchorDataDir(), 'sessions-index.json');
export const conversationArtifactDir = (cid) => { assertValidSessionId(cid); return path.join(brainDir(), cid); };
export const anchorFilePath = (artifactDir) => path.join(artifactDir, 'scratch', 'anchor.md');
export const isWindowsAbsolute = (raw) => /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
export const isAnyAbsolute = (raw) => typeof raw === 'string' && (raw.startsWith('/') || isWindowsAbsolute(raw));

export function normalizePathKey(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== 'string') return '';
  let cleaned = rawPath.trim().replace(/^['"`]|['"`]$/g, '').replace(/\\/g, '/');
  if (!cleaned) return '';
  const unc = cleaned.startsWith('//');
  cleaned = path.posix.normalize(cleaned);
  if (unc && !cleaned.startsWith('//')) cleaned = `/${cleaned}`;
  if (cleaned.length > 1 && cleaned.endsWith('/') && !/^[a-zA-Z]:\/$/.test(cleaned)) cleaned = cleaned.slice(0, -1);
  if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  return platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function resolveFileReference(rawRef, workspaceDir, { platform = process.platform } = {}) {
  const trimmed = typeof rawRef === 'string' ? rawRef.trim().replace(/^['"`]|['"`]$/g, '') : '';
  if (!trimmed) return null;
  if (isAnyAbsolute(trimmed)) {
    const key = normalizePathKey(trimmed, { platform });
    const diskPath = platform === 'win32' ? path.win32.normalize(trimmed) : path.posix.normalize(trimmed);
    return { key, diskPath, isAbsolute: true, escaped: false };
  }
  const posixRel = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (posixRel === '..' || posixRel.startsWith('../')) {
    return { key: normalizePathKey(posixRel, { platform }), diskPath: null, isAbsolute: false, escaped: true };
  }
  return {
    key: normalizePathKey(posixRel, { platform }),
    diskPath: workspaceDir ? path.resolve(workspaceDir, posixRel) : null,
    isAbsolute: false,
    escaped: false,
  };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Fast non-blocking JSON reader. `ENOENT` returns immediately with zero sleep. */
export function readJsonFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return { status: 'corrupt', error: new SyntaxError('Empty JSON file') };
    return { status: 'ok', data: JSON.parse(raw) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    if (error instanceof SyntaxError) return { status: 'corrupt', error };
    return { status: 'error', error };
  }
}

export function readJson(file, fallback = null) {
  const res = readJsonFile(file);
  return res.status === 'ok' ? res.data : fallback;
}

export function writeJsonAtomic(file, value, { compact = true } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
  const text = compact ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
    return file;
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/** Non-blocking libuv threadpool atomic write with async NTFS transient-lock retry. */
export async function writeJsonAtomicAsync(file, value, { compact = true } = {}) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
  const text = compact ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
  const delays = [12, 35, 90];
  try {
    await fs.promises.writeFile(tmp, text, 'utf8');
    for (let i = 0; i <= delays.length; i += 1) {
      try {
        await fs.promises.rename(tmp, file);
        return file;
      } catch (error) {
        if (!TRANSIENT_FS_CODES.has(error?.code) || i === delays.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, delays[i]));
      }
    }
    return file;
  } catch (error) {
    try { await fs.promises.rm(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export function writeTextAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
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
