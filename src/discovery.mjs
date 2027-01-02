/** Language Server endpoint discovery (env first, then lazy mtime-ordered `daemon/hub_<port>.json`). */
import fs from 'node:fs';
import path from 'node:path';

import { daemonDir as defaultDaemonDir } from './paths.mjs';

export const HUB_FILE = /^hub_\d+\.json$/;

export function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function sortedHubStats(dir, fsImpl) {
  let names = [];
  try { names = fsImpl.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!HUB_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try { out.push({ file, mtimeMs: fsImpl.statSync(file).mtimeMs }); } catch { /* ignore */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function candidateHubs(dir = defaultDaemonDir(), { fsImpl = fs } = {}) {
  const out = [];
  for (const entry of sortedHubStats(dir, fsImpl)) {
    try { out.push({ ...entry, data: JSON.parse(fsImpl.readFileSync(entry.file, 'utf8')) }); } catch { /* skip */ }
  }
  return out;
}

export const pickLiveHub = (candidates, isAlive = defaultIsAlive) => candidates.find((c) => isAlive(c.data?.pid)) ?? null;
export const addressOf = (hub) => (hub?.data?.httpPort ? `localhost:${hub.data.httpPort}` : null);

export function discoverEndpoint({ env = process.env, dir = defaultDaemonDir(), isAlive = defaultIsAlive, fsImpl = fs } = {}) {
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) {
    const port = Number.parseInt(String(env.ANTIGRAVITY_LS_ADDRESS).split(':').pop(), 10);
    return { address: env.ANTIGRAVITY_LS_ADDRESS, token: env.ANTIGRAVITY_CSRF_TOKEN, source: 'env', httpPort: Number.isFinite(port) ? port : null, pid: null, version: null };
  }
  let hub = null;
  for (const entry of sortedHubStats(dir, fsImpl)) {
    try { const data = JSON.parse(fsImpl.readFileSync(entry.file, 'utf8')); if (isAlive(data?.pid)) { hub = { ...entry, data }; break; } } catch { /* skip */ }
  }
  if (!hub) { const error = new Error(`no live Antigravity language server found in ${dir}`); error.code = 'NO_LS'; throw error; }
  return { address: addressOf(hub), token: hub.data.csrfToken, source: hub.file, httpPort: hub.data.httpPort ?? null, pid: hub.data.pid ?? null, version: hub.data.lsVersion ?? null };
}

export function describeEndpoint(endpoint) {
  if (!endpoint) return 'no endpoint';
  const origin = endpoint.source === 'env' ? 'env' : path.basename(endpoint.source);
  return `${endpoint.address} (${origin}${endpoint.version ? `, LS ${endpoint.version}` : ''})`;
}
