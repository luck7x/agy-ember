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

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Write JSON atomically: a full write to a sibling temp file, then a rename.
 * A crash mid-write can therefore never leave a truncated state.json behind.
 */
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

export function appendLine(file, line) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${line}\n`, 'utf8');
}
