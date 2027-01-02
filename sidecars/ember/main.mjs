/**
 * agy-ember v5.2.1 Sidecar: CQRS RAM store, async 20-entry audit ring, single QuotaGate,
 * Browser-WS Per-Target CapsuleInjector, Named Pipe `Stop` settle + CLI RPC, single-flight Mode B poller.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (name) => import(pathToFileURL(path.join(pluginRoot, 'src', name)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopping = false;

async function runOnce(log) {
  const [
    { connect }, stateMod, sched, { mergeConfig, DEFAULTS, configFromEnv, parseMinutes }, paths, actionsMod,
    { CapsuleInjector }, uiStateMod, { createAuditRing },
    { listSummaries, isRunning, isWaitingOnBackground, lastCheckpointIndex }, anchorViewMod,
    { startIpcServer }, { readAnchor, readSessionsIndex, upsertSessionsIndex }, { acquireLock },
  ] = await Promise.all([
    src('ls.mjs'), src('state.mjs'), src('scheduler.mjs'), src('config.mjs'), src('paths.mjs'),
    src('actions.mjs'), src('inject.mjs'), src('ui-state.mjs'), src('audit.mjs'),
    src('trajectory.mjs'), src('anchor-view.mjs'), src('ipc.mjs'), src('memory.mjs'), src('lock.mjs'),
  ]);

  paths.ensureAnchorDataMigrated();
  paths.ensureDir(paths.relayDir());
  paths.ensureDir(paths.mailboxDir());

  const daemonLock = acquireLock(paths.lockPath(), { label: 'ember-daemon' });
  if (!daemonLock.ok) { log.info('another ember writer holds the lock; standing down', { reason: daemonLock.reason, holder: daemonLock.holder }); return { ok: false, reason: 'locked' }; }
  let ipcServer = null; let relayWatch = null; let relayDebounce = null;
  let watermarkPoller = null; let injector = null; let store = null; let auditRing = null;
  const viewHydrators = new Map();
  try {
  const ls = connect();
  log.info(`connected language server ${ls.describe?.() ?? ls.address}`);
  auditRing = createAuditRing(paths.auditPath(), { maxEntries: 20 });
  const quotaGate = sched.createQuotaGate({ ls, ttlMs: 30000 });
  let wakeScheduler = () => {};
  store = stateMod.createStateStore({
    file: paths.statePath(), debounceMs: 1500,
    getActiveViewIds: () => injector?.activeViewCascadeIds() ?? null,
    onChange: () => { if (injector) void injector.pushAll(); },
  });

  const configOf = (s = store.state) => mergeConfig(mergeConfig(DEFAULTS, s?.config), configFromEnv());
  const currentQuota = (s = store.state) => sched.quotaWithGroups(quotaGate.cached().quota, s);
  const logBridge = (lvl, msg, ex) => (log[lvl] ?? log.info)(msg, ex);

  let queue = Promise.resolve();
  const serialize = (fn) => { const n = queue.then(fn); queue = n.catch(() => {}); return n; };

  await quotaGate.get({ force: true }).then(({ quota }) => {
    if (quota && sched.reconcileAccount({ state: store.state, quota, log: logBridge, onAudit: (e) => auditRing.push(e) })) store.markDirty();
  }).catch(() => {});

  const recSig = (r) => `${r.stepCount ?? 0}|${r.contextTokens ?? ''}|${r.model ?? ''}|${r.title ?? ''}|${r.state ?? ''}|${r.lastCheckpointIdx ?? ''}|${r.scope ?? ''}|${r.cwd ?? ''}`;

  const anchorSync = createSidecarAnchorSync({ store, paths, anchorViewMod, readAnchor, readSessionsIndex, upsertSessionsIndex });
  const { anchorPillCache, syncSessionAnchorIndex } = anchorSync;

  const scheduleViewHydration = ({ targetId, cascadeId, panes }) => {
    const prev = viewHydrators.get(targetId);
    if (prev) { clearTimeout(prev.timer); prev.abort.abort(); }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      viewHydrators.delete(targetId);
      if (abort.signal.aborted || stopping) return;
      void serialize(async () => {
        if (abort.signal.aborted) return;
        const s = store.state; const cfg = configOf(s); let sumMap = null;
        const getSum = async (cid) => { if (!sumMap) sumMap = new Map(listSummaries(await ls.getAllCascadeTrajectories()).map((e) => [e.cascadeId, e])); return sumMap.get(cid) ?? null; };
        let changed = false;
        for (const cid of [...new Set([cascadeId, ...(panes ?? []).map((p) => p.cascadeId)].filter(Boolean))]) {
          if (abort.signal.aborted) return;
          const paneMeta = (panes ?? []).find((p) => p.cascadeId === cid) ?? null;
          const existed = Boolean(s.conversations?.[cid]);
          const rec = stateMod.getConversation(s, cid, Date.now());
          const before = existed ? recSig(rec) : '';
          if (paneMeta?.kind === 'side_question' && rec.scope !== 'subagent') { rec.isSideQuestion = true; rec.scope = 'side_question'; }
          try {
            if (sched.isUnattached(rec) || rec.lastUserInputStepIndex === null) {
              const sum = await getSum(cid);
              await sched.attachConversation({ ls, state: s, cascadeId: cid, config: cfg, quota: currentQuota(s), summary: sum, lastActiveAt: sum?.lastUserInputTime ?? null });
            } else if (cid === cascadeId) {
              await sched.refreshConversation({ ls, record: rec, config: cfg, tailOnly: true });
            }
          } catch (err) { log.debug('view hydration failed', { cascadeId: cid, message: err?.message }); }
          if (paneMeta?.title && (!rec.title || rec.title === '支线提问')) rec.title = paneMeta.title;
          syncSessionAnchorIndex(cid);
          if (!existed || recSig(rec) !== before) changed = true;
        }
        if (changed) store.markDirty();
        else if (injector) void injector.pushTarget(targetId).catch(() => {});
      });
    }, 300);
    timer.unref?.(); viewHydrators.set(targetId, { timer, abort });
  };

  const manualCompactWatchers = new Set();
  const handleManualCompact = async (cid) => {
    if (!cid || manualCompactWatchers.has(cid)) return;
    manualCompactWatchers.add(cid);
    const s = store.state; const rec = stateMod.getConversation(s, cid, Date.now());
    rec.manualCompactInflight = true;
    const prevCp = rec.lastCheckpointIdx ?? null;
    const stepBefore = (rec.stepCount ?? 0) > 0 ? rec.stepCount : null;
    const frozenRealMs = rec.lastRealUserInputAtMs ?? null;
    const frozenRealCp = rec.lastRealUserInputCheckpoint ?? null;
    let snap = null;
    try { snap = await sched.captureHandoffSnapshot({ ls, cascadeId: cid, cwd: rec.cwd ?? null, ignoreText: configOf(s).pingText, prevCp, stepCountBefore: stepBefore }); } catch { /* ignore */ }
    const deadline = Date.now() + 45000;
    void (async () => {
      try {
        while (!stopping && Date.now() < deadline) {
          await sleep(1000);
          const off = Math.max(0, (rec.stepCount ?? 0) - 5);
          const cp = lastCheckpointIndex((await ls.getTrajectorySteps(cid, off).catch(() => null))?.steps ?? [], off);
          if (cp !== null && (prevCp === null || cp > prevCp)) {
            await serialize(async () => {
              const doneNow = Date.now();
              const preCompactRealMs = sched.resolvePreCompactRealTurnMs({
                preCp: prevCp, confirmedCpIdx: cp, stepCountBefore: stepBefore,
                cachedMs: frozenRealMs, cachedCp: frozenRealCp, snapshot: snap, snapshotMs: snap?.lastRealTurnAtMs ?? null,
              });
              rec.compactAt = new Date(doneNow).toISOString();
              rec.compactedRecently = true;
              sched.finalizeCompactionRecovery({
                state: store.state, record: rec, cascadeId: cid, snapshot: snap, config: configOf(store.state),
                now: doneNow, reason: 'manual-compact', prevCp, cpAfter: cp, lastRealTurnAtMs: preCompactRealMs, log: logBridge,
              });
              await store.markDirty({ immediate: true });
            });
            return;
          }
        }
      } finally { delete rec.manualCompactInflight; manualCompactWatchers.delete(cid); }
    })();
  };

  const compact = async (cid, s) => {
    const cfg = configOf(s); const rec = s.conversations[cid];
    const blocked = { ok: false, error: '后台任务运行中、缓存已冷却、会话有新活动或额度不足，请待任务结束后再压缩' };
    const { quota } = await quotaGate.get({ maxAgeMs: 15000 });
    if (quota && sched.reconcileAccount({ state: s, quota, log: logBridge, onAudit: (e) => auditRing.push(e) })) store.markDirty();
    if (!uiStateMod.buildUiState({ state: s, config: cfg, quota: sched.quotaWithGroups(quota, s), viewCascadeId: cid }).view?.canHotCompact) return blocked;
    const sum = listSummaries(await ls.getAllCascadeTrajectories()).find((e) => e.cascadeId === cid);
    if (!sum || isRunning(sum.status) || isWaitingOnBackground(sum) || sum.stepCount !== rec.stepCount) return blocked;
    const res = await sched.runCompact({ ls, state: s, record: rec, config: cfg, log: logBridge, decisionReason: 'manual', save: false, onAudit: (e) => auditRing.push(e) });
    await store.markDirty({ immediate: true });
    return res.ok ? res : { ...res, error: '热压缩未成功，已停止保活' };
  };

  const act = actionsMod.createActions({
    readState: () => store.state, readConfig: () => configOf(store.state), persist: (_s, opts) => store.markDirty(opts),
    hibernate: (cid, s) => sched.writeHandoff({ ls, state: s, cascadeId: cid, config: configOf(s), reason: 'manual', armInjection: Boolean(s.conversations?.[cid]?.compactAt || s.conversations?.[cid]?.compactedRecently) }),
    compact, onManualCompact: handleManualCompact, onWake: () => wakeScheduler(), log: logBridge,
    ensureConfig: async (cid, rec) => { const c = await sched.fetchLiveUserConfig({ ls, cascadeId: cid, userInputStepIndex: rec.lastUserInputStepIndex, model: rec.model, pingText: configOf().pingText }); if (c) { rec.cascadeConfig = c; rec.cascadeConfigStale = false; } },
  });

  injector = createSidecarCapsuleInjector({
    CapsuleInjector, store, configOf, currentQuota, auditRing, anchorViewMod, uiStateMod, actionsMod, stateMod,
    quotaGate, act, scheduleViewHydration, wakeScheduler: () => wakeScheduler(), serialize, logBridge, anchorPillCache,
  });

  await injector.start();
  log.info('capsule injector started', injector.status());

  const projectCliState = (s) => ({
    version: s.version, armed: s.armed === true, armedAt: s.armedAt ?? null,
    activeCascadeId: s.activeCascadeId ?? null, viewCascadeId: s.viewCascadeId ?? null,
    config: s.config, learners: s.learners,
    conversations: Object.fromEntries(Object.entries(s.conversations ?? {}).map(([id, r]) => [id, {
      cascadeId: r.cascadeId ?? id, title: r.title, scope: r.scope ?? 'main', state: r.state,
      model: r.model, modelLabel: r.modelLabel ?? null, budgetPercent: r.budgetPercent ?? null,
      contextTokens: r.contextTokens, pings: r.pings ?? 0, tripReason: r.tripReason ?? null,
      autoResumeCount: r.autoResumeCount ?? 0, windowEndsAt: r.windowEndsAt ?? null,
      nextPingAt: r.nextPingAt ?? null, lastHitRate: r.lastHitRate ?? null,
      handoffAt: r.handoffAt ?? null, handoffFiles: r.handoffFiles ?? 0,
    }])),
  });

  ipcServer = await startIpcServer({
    dir: paths.dataDir(),
    onMessage: async (msg) => {
      if (!msg || typeof msg !== 'object') return { ok: false };
      if (msg.type === 'settled') {
        syncSessionAnchorIndex(msg.cid, msg.artifactDir);
        if (msg.cancelled || msg.voluntaryRelay || msg.relayReady || msg.fullyIdle !== true || fs.existsSync(paths.relayPath(msg.cid))) {
          void serialize(async () => {
            const changed = await sched.handleSettledRelay({ ls, state: store.state, config: configOf(store.state), settled: msg, log: logBridge });
            if (changed && changed.ok !== false && !changed.idempotent) { syncSessionAnchorIndex(msg.cid, msg.artifactDir); store.markDirty(); }
            wakeScheduler();
          });
        } else wakeScheduler();
        return { ok: true };
      }
      if (msg.type === 'cli') {
        return serialize(async () => {
          const s = store.state; const cfg = configOf(s); const now = Date.now();
          if (msg.cmd === 'status') return { ok: true, state: projectCliState(s) };
          if (msg.cmd === 'warm') {
            const mins = msg.minutes === undefined ? cfg.targetWarmMinutes : parseMinutes(msg.minutes);
            if (mins === null) return { ok: false, error: `not a duration: ${msg.minutes}` };
            stateMod.setConfig(s, { enabled: true, targetWarmMinutes: mins }); stateMod.arm(s, now);
            const cid = msg.cid ?? s.activeCascadeId;
            let windowEndsAt = null;
            if (cid) {
              const r = stateMod.getConversation(s, cid, now);
              windowEndsAt = new Date(now + mins * 60000).toISOString();
              Object.assign(r, {
                state: 'ACTIVE', tripReason: null, compactAt: null, windowEndsAt,
                expiringAt: new Date(now + mins * 60000 - Math.round((r.ttlMs ?? cfg.ttlFallbackMs) * cfg.expiringRatio)).toISOString(),
                nextPingAt: new Date(now + (r.pingIntervalMs ?? cfg.ttlFallbackMs * cfg.pingIntervalRatio)).toISOString(),
              });
            }
            await store.markDirty({ immediate: true }); wakeScheduler();
            return { ok: true, minutes: mins, cid: cid ?? null, windowEndsAt };
          }
          if (msg.cmd === 'toggle') {
            const en = Boolean(msg.enabled);
            stateMod.setConfig(s, { enabled: en });
            if (en) stateMod.arm(s, now); else stateMod.disarm(s);
            await store.markDirty({ immediate: true }); wakeScheduler();
            return { ok: true, enabled: en };
          }
          if (msg.cmd === 'config') {
            const next = stateMod.setConfig(s, msg.patch ?? {});
            await store.markDirty({ immediate: true }); wakeScheduler();
            return { ok: true, config: next };
          }
          if (msg.cmd === 'clear-trip') {
            let n = 0;
            for (const r of stateMod.listConversations(s)) {
              if (r.state === 'TRIPPED') { r.state = 'ACTIVE'; n += 1; }
              if (r.tripReason) { r.tripReason = null; n += 1; }
            }
            await store.markDirty({ immediate: true }); wakeScheduler();
            return { ok: true, cleared: n };
          }
          return { ok: false, error: `unknown cli cmd: ${msg.cmd}` };
        });
      }
      return { ok: false, error: 'unknown ipc type' };
    },
  });

  try { relayWatch = fs.watch(paths.relayDir(), () => { if (relayDebounce) clearTimeout(relayDebounce); relayDebounce = setTimeout(() => { relayDebounce = null; wakeScheduler(); }, 80); relayDebounce.unref?.(); }); } catch { /* ignore */ }
  watermarkPoller = sched.createActiveWatermarkPoller({
    ls, getState: () => store.state, getConfig: configOf, log: logBridge,
    onNotice: () => { store.markDirty(); },
  });
  return await sched.runDaemon({
    ls, state: store.state, config: configOf(store.state), lockFile: paths.lockPath(), lock: daemonLock,
    shouldStop: () => stopping, onWakeReady: (fn) => { wakeScheduler = fn; }, log: logBridge,
    runTick: (opts) => serialize(async () => {
      const res = await sched.tick({
        ...opts, state: store.state, config: configOf(store.state), reload: false, save: false, quotaGate,
        activeViewIds: injector.activeViewCascadeIds(),
        onAudit: (e) => auditRing.push(e),
        onMutation: (e) => injector.broadcast({ type: 'mutation', ...e }, { timeoutMs: 150 }),
      });
      watermarkPoller.sync(Boolean(res.hasHighWaterRunning));
      if (res.immediateFlush) await store.markDirty({ immediate: true });
      else if (res.mutated) store.markDirty();
      return res;
    }),
  });
  } finally {
    watermarkPoller?.stop();
    ipcServer?.close();
    if (relayDebounce) clearTimeout(relayDebounce);
    try { relayWatch?.close(); } catch { /* ignore */ }
    for (const h of viewHydrators.values()) { clearTimeout(h.timer); h.abort.abort(); }
    injector?.stop();
    if (store) await store.close();
    if (auditRing) await auditRing.flush();
    daemonLock.release?.();
  }
}

async function main() {
  const { createLogger } = await src('log.mjs');
  const log = createLogger('ember-sidecar');
  log.info(`starting v5.2.1 (root=${pluginRoot})`);
  try { await import('sidecar_sdk'); log.info('sidecar_sdk handshake ok'); } catch { log.info('sidecar_sdk unavailable — standalone'); }
  process.on('SIGTERM', () => { stopping = true; }); process.on('SIGINT', () => { stopping = true; });

  while (!stopping) {
    try {
      const r = await runOnce(log);
      if (r?.reason === 'locked') { log.info('another writer holds lock; standing down 60s'); await sleep(60000); continue; }
      break;
    } catch (err) { log.error('run failed, retrying in 30s', { message: err?.message ?? String(err) }); await sleep(30000); }
  }
}

export function createSidecarAnchorSync({ store, paths, anchorViewMod, readAnchor, readSessionsIndex, upsertSessionsIndex }) {
  const pillMtimeByCid = new Map();
  const indexedMtimeByCid = new Map();
  const anchorPillCache = anchorViewMod.createAnchorPillCache();
  const syncSessionAnchorIndex = (cid, artifactDirHint = null, { writeIndex = true } = {}) => {
    if (!paths.isValidSessionId(cid)) return;
    const rec = store.state.conversations?.[cid];
    if (rec?.scope === 'subagent') return;
    if (rec?.scope === 'side_question') {
      if (rec.parentCascadeId) syncSessionAnchorIndex(rec.parentCascadeId, null, { writeIndex });
      return;
    }
    const artDir = artifactDirHint || paths.conversationArtifactDir(cid);
    try {
      const mt = Math.trunc(fs.statSync(paths.anchorFilePath(artDir)).mtimeMs);
      const needPill = pillMtimeByCid.get(cid) !== mt;
      const needIdx = writeIndex !== false && indexedMtimeByCid.get(cid) !== mt;
      if (!needPill && !needIdx) return;
      const snap = readAnchor(artDir, cid);
      if (needPill) { anchorPillCache.setFromAnchor(cid, snap); pillMtimeByCid.set(cid, mt); }
      if (needIdx) {
        const res = upsertSessionsIndex({ cid, artifactDir: artDir, workspace: rec?.cwd ?? '', anchor: snap });
        if (res?.ok) { indexedMtimeByCid.set(cid, mt); anchorViewMod.bumpAnchorCache(); }
      }
    } catch { pillMtimeByCid.delete(cid); indexedMtimeByCid.delete(cid); anchorPillCache.delete(cid); }
  };
  const seeds = new Set([store.state.viewCascadeId, store.state.activeCascadeId].filter(Boolean));
  try { for (const item of readSessionsIndex?.() ?? []) if (item?.cid) seeds.add(item.cid); } catch { /* ignore */ }
  for (const cid of seeds) syncSessionAnchorIndex(cid, null, { writeIndex: false });
  return { pillMtimeByCid, indexedMtimeByCid, anchorPillCache, syncSessionAnchorIndex };
}

export function createSidecarCapsuleInjector({
  CapsuleInjector, store, configOf, currentQuota, auditRing, anchorViewMod, uiStateMod, actionsMod, stateMod,
  quotaGate, act, scheduleViewHydration, wakeScheduler, serialize, logBridge, anchorPillCache, injectorOpts = {},
}) {
  return new CapsuleInjector({
    log: logBridge, onViewChange: scheduleViewHydration, ...injectorOpts,
    getUiState: ({ viewCascadeId, viewPanes, mode, tab }) => {
      const s = store.state; const cfg = configOf(s); const isFull = mode === 'full';
      let anchor = null;
      if (isFull) {
        anchor = anchorViewMod.buildAnchorUiState({ cid: viewCascadeId, emberState: s, config: cfg, verifyFingerprints: tab === 'memory' });
        if (anchor?.activeCid && !anchor.inheritedFromParent) anchorPillCache.setFromAnchor(anchor.activeCid, anchor);
      } else {
        anchor = anchorPillCache.get(viewCascadeId, s);
      }
      return uiStateMod.buildUiState({
        state: s, config: cfg, quota: currentQuota(s), audit: isFull ? auditRing.tail(5) : [],
        anchor, viewCascadeId, viewPanes, mode, rev: store.revision,
      });
    },
    onRequest: async (method, payload = {}, meta = {}) => {
      const targetCid = meta?.targetCascadeId ?? null;
      const effCid = payload?.cascadeId ?? payload?.cid ?? targetCid;
      if (method === 'template' && effCid && payload?.template != null) {
        const rec = stateMod.getConversation(store.state, effCid, Date.now());
        rec.lastClientSendAt = new Date().toISOString();
        rec.unansweredUserTurn = false;
      } else if (method === 'action' && effCid && payload?.action === 'manual-compact') {
        const rec = stateMod.getConversation(store.state, effCid, Date.now());
        rec.manualCompactInflight = true;
        rec.lastClientSendAt = new Date().toISOString();
      } else if (method === 'action' && effCid && payload?.action === 'pause-conversation') {
        const rec = store.state.conversations?.[effCid];
        if (rec) rec.paused = true;
      }
      if (method === 'config') {
        const checked = actionsMod.validatePatch(payload.patch ?? {});
        if (!checked.ok) return checked;
        return serialize(async () => {
          const s = store.state; stateMod.setConfig(s, checked.patch);
          if (checked.patch.enabled === true) stateMod.arm(s, Date.now());
          if (checked.patch.enabled === false) stateMod.disarm(s);
          if (checked.patch.targetWarmMinutes !== undefined) actionsMod.syncDefaultWarmWindows(s, configOf(s), Date.now());
          await store.markDirty({ immediate: true }); wakeScheduler(); return { ok: true, applied: checked.patch };
        });
      }
      if (method === 'action') {
        if (!anchorViewMod.ANCHOR_ACTIONS.has(payload?.action) && ['compact-now', 'warm-conversation', 'arm'].includes(payload?.action)) await quotaGate.get({ maxAgeMs: 30000 }).catch(() => {});
        return serialize(() => act(payload.action, { ...payload, cascadeId: payload.cascadeId ?? targetCid }));
      }
      if (['template', 'quota-groups', 'ui'].includes(method)) return serialize(() => act(method, { ...payload, cascadeId: payload.cascadeId ?? targetCid }));
      return { ok: false, error: `unknown method: ${method}` };
    },
  });
}

const isEntrypoint = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => { try { process.stderr.write(`fatal (suppressed): ${err?.message ?? err}\n`); } catch { /* ignore */ } process.exitCode = 0; });
}
