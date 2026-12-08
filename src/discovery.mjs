/**
 * Where is the language server, and what is its CSRF token?
 *
 * Two independent sources, in this order:
 *   1. `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` — injected by the official
 *      sidecar SDK, so a sidecar never has to guess.
 *   2. `~/.gemini/antigravity/daemon/hub_<httpPort>.json` — one file per LS instance,
 *      `{pid, httpsPort, httpPort, lsVersion, csrfToken}`. Stale files pile up, so a
 *      candidate only counts when its pid is still alive; ties are broken by mtime.
 *
 * Both tokens are accepted by the server (verified: hub token and env token both 200).
 */

import fs from 'node:fs';
import path from 'node:path';

import { daemonDir as defaultDaemonDir } from './paths.mjs';

export const HUB_FILE = /^hub_\d+\.json$/;

export function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** All hub files, newest first, with their parsed payload (unparseable files are skipped). */
export function candidateHubs(dir = defaultDaemonDir(), { fsImpl = fs } = {}) {
  let names = [];
  try {
    names = fsImpl.readdirSync(dir);
  } catch {
    return [];
  }
  const candidates = [];
  for (const name of names) {
    if (!HUB_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fsImpl.statSync(file);
      const data = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      candidates.push({ file, mtimeMs: stat.mtimeMs, data });
    } catch {
      // A half-written hub file is not an error worth reporting.
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function pickLiveHub(candidates, isAlive = defaultIsAlive) {
  for (const candidate of candidates) {
    if (isAlive(candidate.data?.pid)) return candidate;
  }
  return null;
}

export function addressOf(hub) {
  const port = hub?.data?.httpPort;
  if (!port) return null;
  return `localhost:${port}`;
}

/**
 * @returns {{address: string, token: string, source: string, httpPort: number, pid: number|null, version: string|null}}
 * @throws when neither the environment nor the daemon directory yields a live endpoint
 */
export function discoverEndpoint({
  env = process.env,
  dir = defaultDaemonDir(),
  isAlive = defaultIsAlive,
  fsImpl = fs,
} = {}) {
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) {
    const port = Number.parseInt(String(env.ANTIGRAVITY_LS_ADDRESS).split(':').pop(), 10);
    return {
      address: env.ANTIGRAVITY_LS_ADDRESS,
      token: env.ANTIGRAVITY_CSRF_TOKEN,
      source: 'env',
      httpPort: Number.isFinite(port) ? port : null,
      pid: null,
      version: null,
    };
  }

  const hub = pickLiveHub(candidateHubs(dir, { fsImpl }), isAlive);
  if (!hub) {
    const error = new Error(`no live Antigravity language server found in ${dir}`);
    error.code = 'NO_LS';
    throw error;
  }
  return {
    address: addressOf(hub),
    token: hub.data.csrfToken,
    source: hub.file,
    httpPort: hub.data.httpPort ?? null,
    pid: hub.data.pid ?? null,
    version: hub.data.lsVersion ?? null,
  };
}

export function describeEndpoint(endpoint) {
  if (!endpoint) return 'no endpoint';
  const origin = endpoint.source === 'env' ? 'env' : path.basename(endpoint.source);
  return `${endpoint.address} (${origin}${endpoint.version ? `, LS ${endpoint.version}` : ''})`;
}
