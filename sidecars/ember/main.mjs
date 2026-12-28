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
    { runDaemon, tick, runCompact, writeHandoff, attachConversation, isUnattached, refreshConversation, readQuota, reconcileAccount, quotaWithGroups },
    { mergeConfig, DEFAULTS, configFromEnv },
    { installedPluginRoot, lockPath },
    apiModule,
    uiModule,
    { CapsuleInjector },
    uiStateModule,
    auditModule,
    panelModule,
    { listSummaries, isRunning, isWaitingOnBackground },
    { pluginVersion },
    updateModule,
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
    src('trajectory.mjs'),
    src('install.mjs'),
    src('update.mjs'),
  ]);

  const ls = connect();
  write(`language server ${ls.describe?.() ?? ls.address}`);

  let lastGoodState = null;
  const configOf = (state) => mergeConfig(mergeConfig(DEFAULTS, state?.config), configFromEnv());
  const readState = () => {
    const state = stateModule.loadState(undefined, Date.now(), { strict: true });
    lastGoodState = state;
    return state;
  };
  const readStateSafe = () => {
    try {
      return readState();
    } catch (error) {
      if (lastGoodState) {
        write(`warn state read failed, reusing last good snapshot: ${error?.message ?? error}`);
        return lastGoodState;
      }
      throw error;
    }
  };
  const readConfig = () => configOf(readStateSafe());
  const persist = (state) => {
    stateModule.saveState(state);
    lastGoodState = state;
    return state;
  };
  const log = (level, message, extra) => write(`${level} ${message}${extra ? ` ${safe(extra)}` : ''}`);

  // API actions and scheduler writes share one queue, so an awaited LS call cannot save a stale
  // copy over an account switch, a new quota snapshot, or a user action.
  let writes = Promise.resolve();
  const serialize = (fn) => {
    const next = writes.then(fn);
    writes = next.catch(() => {});
    return next;
  };
  let rawQuota = null;
  let latestQuota = null;
  let sampledAt = 0;
  let sampling;
  const currentQuota = (state = readStateSafe()) => {
    latestQuota = quotaWithGroups(rawQuota, state);
    return latestQuota;
  };
  const refreshQuota = (maxAge = 2000) => {
    if (sampling) return sampling;
    if (Date.now() - sampledAt < maxAge) return Promise.resolve();
    sampling = readQuota(ls).then(async (quota) => {
      sampledAt = Date.now();
      if (!quota) return;
      rawQuota = quota;
      const snapshot = readStateSafe();
      currentQuota(snapshot);
      if (quota.accountHash && quota.accountHash !== snapshot.accountHash) {
        await serialize(() => {
          const state = readState();
          if (reconcileAccount({ state, quota, log })) persist(state);
          currentQuota(state);
        });
      }
    }).finally(() => { sampling = null; });
    return sampling;
  };

  const hibernate = (cascadeId, state) => writeHandoff({
    ls,
    state,
    cascadeId,
    config: readConfig(),
    reason: 'manual',
    armInjection: Boolean(state.conversations?.[cascadeId]?.compactAt || state.conversations?.[cascadeId]?.compactedRecently),
  });
  const compact = async (cascadeId, state) => {
    const config = readConfig();
    const record = state.conversations[cascadeId];
    const blocked = { ok: false, error: '后台任务运行中、缓存已冷却、会话有新活动或额度不足，请待任务结束后再压缩' };
    const eligible = (quota) => uiStateModule.buildUiState({
      state: { ...state, viewCascadeId: cascadeId }, config, quota,
    }).view?.canHotCompact;
    if (!eligible(currentQuota(state))) return blocked;
    const summary = listSummaries(await ls.getAllCascadeTrajectories()).find((entry) => entry.cascadeId === cascadeId);
    const quota = await readQuota(ls);
    if (reconcileAccount({ state, quota, log })) persist(state);
    if (!summary || isRunning(summary.status) || isWaitingOnBackground(summary) || summary.stepCount !== record.stepCount
      || !quota || !eligible(quotaWithGroups(quota, state))) return blocked;
    const result = await runCompact({ ls, state, record, config, log, decisionReason: 'manual', save: true });
    persist(state);
    return result.ok ? result : { ...result, error: '热压缩未成功，已停止保活' };
  };

  let updateInFlight = null;
  const syncInstalledVersion = () => serialize(() => {
    const state = readState();
    const current = pluginVersion(pluginRoot);
    const normalized = updateModule.normalizeUpdateState(state.update, current);
    if (JSON.stringify(state.update) !== JSON.stringify(normalized)) {
      state.update = normalized;
      persist(state);
    }
  }).catch(() => {});

  const runUpdateCheck = async ({ force = false } = {}) => {
    if (updateInFlight) return updateInFlight;
    const snap = readStateSafe();
    const cfg = configOf(snap);
    if (!force && !updateModule.shouldAutoCheck(snap.update, cfg)) {
      return { ok: true, skipped: true, update: snap.update };
    }
    updateInFlight = (async () => {
      const current = pluginVersion(pluginRoot);
      const checked = await updateModule.checkForUpdates({ root: pluginRoot, currentVersion: current });
      let nextUpdate = null;
      await serialize(() => {
        const state = readState();
        const prev = updateModule.normalizeUpdateState(state.update, current);
        nextUpdate = updateModule.normalizeUpdateState({
          ...prev,
          currentVersion: current,
          latestVersion: checked.latestVersion ?? prev.latestVersion,
          releaseUrl: checked.releaseUrl ?? prev.releaseUrl,
          downloadUrl: checked.downloadUrl ?? prev.downloadUrl,
          notes: checked.notes ?? (checked.ok ? null : prev.notes),
          source: checked.source ?? prev.source,
          checkedAt: checked.checkedAt,
          error: checked.ok ? null : checked.error,
          status: checked.ok ? 'idle' : 'error',
        }, current);
        state.update = nextUpdate;
        persist(state);
        if (checked.ok && nextUpdate.hasUpdate && prev.latestVersion !== nextUpdate.latestVersion) {
          log('info', 'update available', { current, latest: nextUpdate.latestVersion });
        }
      });
      return checked.ok ? { ok: true, update: nextUpdate } : { ok: false, error: checked.error, update: nextUpdate };
    })().finally(() => { updateInFlight = null; });
    return updateInFlight;
  };

  const applyUpdateAction = async (_state, payload = {}) => {
    if (updateInFlight) return { ok: false, error: '正在检查或安装更新，请稍候' };
    updateInFlight = (async () => {
      const result = await updateModule.performUpdate({
        root: pluginRoot,
        target: installedPluginRoot(),
        force: Boolean(payload?.force),
      });
      const state = readState();
      if (result.ok && result.updated) {
        state.update = updateModule.normalizeUpdateState({
          ...(state.update ?? {}),
          currentVersion: result.version,
          latestVersion: result.version,
          hasUpdate: false,
          status: 'updated',
          error: null,
          dismissedVersion: null,
          updatedTo: result.version,
          updatedAt: new Date().toISOString(),
        }, result.version);
        persist(state);
        log('info', 'update applied; restarting sidecar', { from: result.previousVersion, to: result.version, method: result.method });
        setTimeout(() => {
          stopping = true;
          setTimeout(() => process.exit(0), 250).unref?.();
        }, 450).unref?.();
        return { ok: true, updated: true, version: result.version, method: result.method, restarting: true };
      }
      if (result.ok && result.upToDate) {
        const current = pluginVersion(pluginRoot);
        state.update = updateModule.normalizeUpdateState({
          ...(state.update ?? {}),
          ...(result.check ?? {}),
          currentVersion: current,
          status: 'idle',
          error: null,
        }, current);
        persist(state);
        return { ok: true, updated: false, upToDate: true, version: current };
      }
      state.update = updateModule.normalizeUpdateState({
        ...(state.update ?? {}),
        status: 'error',
        error: result.error ?? '更新失败',
      }, pluginVersion(pluginRoot));
      persist(state);
      return { ok: false, error: result.error ?? '更新失败' };
    })().finally(() => { updateInFlight = null; });
    return updateInFlight;
  };

  await syncInstalledVersion();

  const act = apiModule.createActions({
    readState,
    readConfig,
    persist,
    hibernate,
    compact,
    checkUpdate: () => runUpdateCheck({ force: true }),
    applyUpdate: applyUpdateAction,
    log,
  });
  const api = apiModule.createApi({
    readState,
    readConfig,
    readQuota: () => currentQuota(),
    readAudit: (limit) => auditModule.readAuditTail(undefined, limit),
    persist,
    act,
    panelHtml: panelModule.renderPanelHtml,
  });

  const handler = async (request) => {
    if (request.method !== 'POST') return api(request);
    await refreshQuota();
    return serialize(() => api(request));
  };
  await refreshQuota();
  const ui = await uiModule.startUiServer({ handler, log });

  const injector = new CapsuleInjector({
    log,
    getUiState: () => {
      const state = readStateSafe();
      return uiStateModule.buildUiState({
        state,
        config: configOf(state),
        quota: currentQuota(state),
        audit: auditModule.readAuditTail(undefined, 5),
        now: Date.now(),
      });
    },
    onRequest: async (method, payload = {}) => {
      const skipQuota = method === 'action' && ['check-update', 'apply-update', 'dismiss-update', 'ui'].includes(payload?.action);
      if (!skipQuota && ['view', 'action', 'config', 'quota-groups'].includes(method)) await refreshQuota();
      if (method === 'action' && ['check-update', 'apply-update'].includes(payload?.action)) {
        return handleRequest(method, payload);
      }
      return serialize(() => handleRequest(method, payload));
    },
  });

  async function handleRequest(method, payload) {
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
              kind: pane.kind === 'side_question' ? 'side_question' : 'tiling',
              title: typeof pane.title === 'string' ? pane.title.slice(0, 120) : '',
              focused: pane.cascadeId === cascadeId,
            }));
        }
        const paneIds = [cascadeId, ...(state.viewPanes ?? []).map((p) => p.cascadeId)];
        const uniquePaneIds = [...new Set(paneIds)];
        try {
          let summariesById = null;
          const loadSummaries = async () => {
            if (!summariesById) {
              summariesById = new Map(listSummaries(await ls.getAllCascadeTrajectories()).map((entry) => [entry.cascadeId, entry]));
            }
            return summariesById;
          };
          for (const paneId of uniquePaneIds) {
            const paneMeta = (state.viewPanes ?? []).find((p) => p.cascadeId === paneId) ?? null;
            const paneRecord = stateModule.getConversation(state, paneId, Date.now());
            if (paneMeta?.kind === 'side_question') paneRecord.isSideQuestion = true;
            if (isUnattached(paneRecord) || paneRecord.lastUserInputStepIndex === null) {
              const summary = (await loadSummaries()).get(paneId) ?? null;
              await attachConversation({
                ls,
                state,
                cascadeId: paneId,
                config: readConfig(),
                quota: currentQuota(state),
                summary,
                lastActiveAt: summary?.lastUserInputTime ?? null,
                now: Date.now(),
              });
            } else if (paneId === cascadeId) {
              await refreshConversation({ ls, record: paneRecord, now: Date.now() });
            }
            const updated = state.conversations?.[paneId];
            if (updated && paneMeta?.title && (!updated.title || updated.title === '支线提问')) {
              updated.title = paneMeta.title;
            }
          }
        } catch (error) {
          write(`view refresh failed ${safe({ cascadeId, message: error?.message })}`);
        }
        persist(state);
        return { ok: true, cascadeId, panes: state.viewPanes?.length ?? 0 };
      }
      if (method === 'config') {
        const checked = apiModule.validatePatch(payload.patch ?? {});
        if (!checked.ok) return checked;
        const state = readState();
        stateModule.setConfig(state, checked.patch);
        if (checked.patch.enabled === true) stateModule.arm(state, Date.now());
        if (checked.patch.enabled === false) stateModule.disarm(state);
        if (checked.patch.targetWarmMinutes !== undefined) {
          apiModule.syncDefaultWarmWindows(state, mergeConfig(mergeConfig(DEFAULTS, state.config), configFromEnv()), Date.now());
        }
        persist(state);
        return { ok: true, applied: checked.patch };
      }
      if (method === 'ui') return act('ui', payload);
      if (method === 'action') return act(payload.action, payload);
      if (method === 'template') return act('template', payload);
      if (method === 'quota-groups') {
        await act(method, payload);
        currentQuota();
        return { ok: true }; // stale/passive telemetry must not surface as a user-action error
      }
      return { ok: false, error: `unknown method: ${method}` };
  }
  await injector.start();
  const injection = injector.status();
  write(`capsule injector ${injection.running ? 'running' : 'idle'} (${injection.targets.length} target(s))`);

  const quotaTimer = setInterval(() => refreshQuota(0).catch(() => {}), 5000);
  const startupUpdateTimer = setTimeout(() => runUpdateCheck().catch(() => {}), 15000);
  startupUpdateTimer.unref?.();
  const updateTimer = setInterval(() => runUpdateCheck().catch(() => {}), 30 * 60 * 1000);
  updateTimer.unref?.();
  try {
    return await runDaemon({
      ls,
      state: readState(),
      config: readConfig(),
      lockFile: lockPath(),
      shouldStop: () => stopping,
      runTick: (options) => serialize(() => tick({
        ...options,
        config: readConfig(),
        onMutation: (event) => injector.broadcast({ type: 'mutation', ...event }, { timeoutMs: 150 }),
      })),
      log,
    });
  } finally {
    clearTimeout(startupUpdateTimer);
    clearInterval(updateTimer);
    clearInterval(quotaTimer);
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
