/**
 * Sidecar entry point.
 *
 * Antigravity starts this with its own Electron binary in node mode and a loader that
 * registers `sidecar_sdk`. We do not depend on that SDK for anything functional — the
 * LS address and CSRF token it injects are enough — but we do try the handshake first so
 * that a future SDK-side change is visible in the log instead of silent.
 *
 * Under `restart_policy: always` a throwing sidecar becomes a crash loop, so this file
 * never throws: every failure is logged and retried with backoff.
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, '..', '..');

function write(line) {
  try {
    process.stderr.write(`${new Date().toISOString()} [ember-sidecar] ${line}\n`);
  } catch {
    // stderr gone: nothing sensible to do
  }
}

function src(name) {
  return import(pathToFileURL(path.join(pluginRoot, 'src', name)).href);
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

let stopping = false;

async function handshake() {
  try {
    await import('sidecar_sdk');
    write('sidecar_sdk handshake ok');
    return true;
  } catch (error) {
    write(`sidecar_sdk unavailable (${error?.code ?? error?.message ?? 'unknown'}) — running standalone`);
    return false;
  }
}

async function runOnce() {
  const [{ connect }, { loadState }, { runDaemon }, { mergeConfig, DEFAULTS, configFromEnv }, { lockPath }] = await Promise.all([
    src('ls.mjs'),
    src('state.mjs'),
    src('scheduler.mjs'),
    src('config.mjs'),
    src('paths.mjs'),
  ]);

  const ls = connect();
  write(`language server ${ls.describe?.() ?? ls.address}`);

  const state = loadState();
  const config = mergeConfig(mergeConfig(DEFAULTS, state.config), configFromEnv());

  return runDaemon({
    ls,
    state,
    config,
    lockFile: lockPath(),
    shouldStop: () => stopping,
    log: (level, message, extra) => write(`${level} ${message}${extra ? ` ${safe(extra)}` : ''}`),
  });
}

function safe(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function main() {
  write(`starting (root=${pluginRoot})`);
  await handshake();

  process.on('SIGTERM', () => { stopping = true; write('SIGTERM'); });
  process.on('SIGINT', () => { stopping = true; write('SIGINT'); });

  for (;;) {
    if (stopping) break;
    try {
      const result = await runOnce();
      if (result?.reason === 'locked') {
        write('another ember writer holds the lock; standing down for 60s');
        await sleep(60000);
        continue;
      }
      write('scheduler returned; exiting');
      break;
    } catch (error) {
      write(`run failed, retrying in 30s: ${error?.message ?? error}`);
      await sleep(30000);
    }
  }
  write('stopped');
}

main().catch((error) => {
  write(`fatal (suppressed): ${error?.message ?? error}`);
  process.exitCode = 0;
});
