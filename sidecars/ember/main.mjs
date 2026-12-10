/**
 * Sidecar entry point.
 *
 * Three things run here, and none of them is allowed to take the others down:
 *   1. the scheduler (`runDaemon`) — the only component that spends quota;
 *   2. the native Aux Pane panel (`startUiServer`) — the no-CDP fallback surface;
 *   3. the CDP capsule injector (`CapsuleInjector`) — the in-page surface.
 *
 * Under `restart_policy: always` a throwing entry point becomes a crash loop, so every failure is
 * logged and retried with backoff; nothing in this file throws.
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

function safe(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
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
  const [
    { connect },
    stateModule,
    { runDaemon },
    { mergeConfig, DEFAULTS, configFromEnv },
    { lockPath },
    apiModule,
    uiModule,
    { CapsuleInjector },
    uiStateModule,
    auditModule,
    panelModule,
    { writeHandoff },
  ] = await Promise.all([
    src('ls.mjs'),
    src('state.mjs'),
    src('scheduler.mjs'),
    src('config.mjs'),
    src('paths.mjs'),
    src('api.mjs'),
    src('sidecar-ui.mjs'),
    src('inject.mjs'),
    src('ui-state.mjs'),
    src('audit.mjs'),
    src('panel.mjs'),
    src('scheduler.mjs'),
  ]);

  const ls = connect();
  write(`language server ${ls.describe?.() ?? ls.address}`);

  const readState = () => stateModule.loadState();
  const readConfig = () => mergeConfig(mergeConfig(DEFAULTS, readState().config), configFromEnv());
  const persist = (state) => stateModule.saveState(state);
  const log = (level, message, extra) => write(`${level} ${message}${extra ? ` ${safe(extra)}` : ''}`);

  const hibernate = async (cascadeId) => {
    const state = readState();
    await writeHandoff({ ls, state, cascadeId, config: readConfig(), now: Date.now(), reason: 'manual' });
    stateModule.saveState(state);
  };

  const act = apiModule.createActions({ readState, readConfig, persist, hibernate, log });
  const handler = apiModule.createApi({
    readState,
    readConfig,
    readAudit: (limit) => auditModule.readAuditTail(undefined, limit),
    persist,
    act,
    panelHtml: panelModule.renderPanelHtml,
  });

  const ui = await uiModule.startUiServer({ handler, log });

  const injector = new CapsuleInjector({
    log,
    getUiState: () => uiStateModule.buildUiState({
      state: readState(),
      config: readConfig(),
      audit: auditModule.readAuditTail(undefined, 5),
      now: Date.now(),
    }),
    onRequest: async (method, payload = {}) => {
      if (method === 'view') {
        // The window switched conversations (or panes): show *that* one, remember every visible pane,
        // and measure it right away so the capsule's K number is never stale.
        const cascadeId = typeof payload.cascadeId === 'string' ? payload.cascadeId : null;
        if (!cascadeId) return { ok: false, error: '需要 cascadeId' };
        const state = readState();
        state.viewCascadeId = cascadeId;
        if (Array.isArray(payload.panes)) {
          state.viewPanes = payload.panes
            .filter((pane) => pane && typeof pane.cascadeId === 'string' && pane.cascadeId)
            .slice(0, 4)
            .map((pane) => ({
              cascadeId: pane.cascadeId,
              title: typeof pane.title === 'string' ? pane.title.slice(0, 120) : '',
              focused: pane.cascadeId === cascadeId,
            }));
        }
        const record = stateModule.getConversation(state, cascadeId, Date.now());
        try {
          const { refreshConversation } = await src('scheduler.mjs');
          await refreshConversation({ ls, record, now: Date.now() });
        } catch (error) {
          write(`view refresh failed ${safe({ cascadeId, message: error?.message })}`);
        }
        stateModule.saveState(state);
        return { ok: true, cascadeId, panes: state.viewPanes?.length ?? 0 };
      }
      if (method === 'config') {
        const checked = apiModule.validatePatch(payload.patch ?? {});
        if (!checked.ok) return checked;
        const state = readState();
        stateModule.setConfig(state, checked.patch);
        if (checked.patch.enabled === true) stateModule.arm(state, Date.now());
        if (checked.patch.enabled === false) stateModule.disarm(state);
        stateModule.saveState(state);
        return { ok: true, applied: checked.patch };
      }
      if (method === 'action') return act(payload.action, payload);
      return { ok: false, error: `unknown method: ${method}` };
    },
  });
  await injector.start();
  const injection = injector.status();
  write(`capsule injector ${injection.running ? 'running' : 'idle'} (${injection.targets.length} target(s))`);

  try {
    return await runDaemon({
      ls,
      state: readState(),
      config: readConfig(),
      lockFile: lockPath(),
      shouldStop: () => stopping,
      log,
    });
  } finally {
    injector.stop();
    await ui.close();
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
