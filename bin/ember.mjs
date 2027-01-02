#!/usr/bin/env node
/** `ember` CLI for agy-ember v5.2.1 (Named Pipe IPC-first with offline local fallback + on-demand `ember update`). */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { appendAudit, auditEvent, readAuditTail } from '../src/audit.mjs';
import { DEFAULTS, configFromEnv, mergeConfig, parseMinutes } from '../src/config.mjs';
import { describeEndpoint, discoverEndpoint } from '../src/discovery.mjs';
import { installPlugin, pluginVersion, readManifest } from '../src/install.mjs';
import { sendIpcRequest } from '../src/ipc.mjs';
import { acquireLock, describeLock, readLock } from '../src/lock.mjs';
import { createLogger } from '../src/log.mjs';
import { connect } from '../src/ls.mjs';
import { ANCHOR_MAX_BYTES, TRACK_MEMORY_MAX_BYTES, listTracks, readAnchor } from '../src/memory.mjs';
import { conversationArtifactDir, dataDir, ensureAnchorDataMigrated, handoffDir, handoffPath, installedPluginRoot, lockPath, pluginRoot, statePath } from '../src/paths.mjs';
import { writeHandoff } from '../src/scheduler.mjs';
import { arm, disarm, getConversation, listConversations, listLearners, loadState, normalizeState, saveState, setConfig } from '../src/state.mjs';
import { defaultTtlForModel, learnerTtlMs } from '../src/ttl.mjs';
import { formatDuration, iso } from '../src/util.mjs';

const log = createLogger('ember');
const loadConfig = (s) => mergeConfig(mergeConfig(DEFAULTS, s.config), configFromEnv());

function parseFlags(args) {
  const f = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]; if (!a.startsWith('-')) continue;
    const [k, v] = a.replace(/^--?/, '').split('=');
    if (v !== undefined) f[k] = v; else if (args[i + 1] && !args[i + 1].startsWith('-')) { f[k] = args[i + 1]; i += 1; } else f[k] = true;
  }
  return f;
}

function safeConnect() {
  try { process.stderr.write(`LS ${describeEndpoint(discoverEndpoint())}\n`); return connect(); }
  catch (err) { process.stderr.write(`cannot reach Antigravity language server: ${err?.message ?? err}\n`); return null; }
}

async function cmdStatus(flags) {
  const ipc = await sendIpcRequest({ type: 'cli', cmd: 'status' });
  const state = ipc.ok && ipc.response?.state ? normalizeState(ipc.response.state) : loadState();
  const cfg = loadConfig(state);
  const payload = {
    enabled: cfg.enabled, armed: state.armed === true, armedAt: state.armedAt ?? null, config: cfg,
    statePath: statePath(), dataDir: dataDir(), lock: readLock(lockPath()), activeCascadeId: state.activeCascadeId,
    learners: listLearners(state),
    conversations: listConversations(state).map((r) => ({
      cascadeId: r.cascadeId, title: r.title, scope: r.scope ?? 'main', state: r.state, model: r.model,
      modelLabel: r.modelLabel ?? null, budgetPercent: r.budgetPercent ?? null, contextTokens: r.contextTokens,
      pings: r.pings, tripReason: r.tripReason, autoResumeCount: r.autoResumeCount ?? 0,
      windowEndsAt: r.windowEndsAt, nextPingAt: r.nextPingAt, lastHitRate: r.lastHitRate, handoffAt: r.handoffAt, handoffFiles: r.handoffFiles,
    })),
  };
  if (flags.json) { process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`); return 0; }
  const out = [
    `agy-ember ${pluginVersion()} · ${cfg.enabled ? 'enabled' : 'disabled'} · ${state.armed ? 'armed' : 'NOT ARMED (run \`ember warm 45\`)'}`,
    `data     ${dataDir()}`, `lock     ${describeLock(payload.lock)}`,
    `tiers    warm>=${Math.round(cfg.warmMinTokens / 1000)}K · hot>=${Math.round(cfg.hotCompactMinTokens / 1000)}K · relay>=${Math.round(cfg.heavyCompactMinTokens / 1000)}K · autoRelay=${cfg.autoRelayEnabled ? 'on' : 'off'} · floor=${cfg.minQuotaPercent}%`,
  ];
  const learners = listLearners(state);
  out.push(learners.length ? `ttl      ${learners.map((e) => `${e.label ?? e.model}: ${formatDuration(learnerTtlMs(e, defaultTtlForModel(e.model, cfg.ttlFallbackMs, e.label ?? '')))} (${e.samples})`).join(' · ')}` : `ttl      ${formatDuration(cfg.ttlFallbackMs)} (no samples yet)`);
  if (!payload.conversations.length) out.push('', 'no conversations tracked yet');
  for (const r of payload.conversations) {
    out.push('', `${r.state.padEnd(15)} [${r.scope}] ${r.cascadeId}${r.title ? ` “${r.title}”` : ''}`);
    out.push(`  model    ${r.modelLabel ?? '未知模型'} · context ${r.contextTokens ?? '?'} tok · pings ${r.pings ?? 0} · hit ${r.lastHitRate == null ? 'n/a' : `${(r.lastHitRate * 100).toFixed(0)}%`} · budget ${r.budgetPercent == null ? 'n/a' : `${r.budgetPercent.toFixed(1)}%`}`);
    if (r.windowEndsAt) out.push(`  window   ends ${r.windowEndsAt} · next ping ${r.nextPingAt ?? 'n/a'}`);
    if (r.tripReason) out.push(`  tripped  ${r.tripReason}`);
    if (r.handoffAt) out.push(`  handoff  ${r.handoffAt} (${r.handoffFiles ?? 0} files)`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

async function withOfflineWriteLock(ipc, fn) {
  if (ipc?.ok && ipc.response && !ipc.response.ok) { process.stderr.write(`ember sidecar rejected command: ${ipc.response.error ?? 'error'}\n`); return 2; }
  if (ipc && !ipc.ok && ipc.offline !== true) { process.stderr.write(`ember sidecar busy or rejected IPC (${ipc.reason ?? 'error'}); refusing direct disk write\n`); return 4; }
  const lock = acquireLock(lockPath(), { label: 'ember-cli' });
  if (!lock.ok) { process.stderr.write(`another ember writer holds lock (${describeLock(lock.holder)}); refusing direct disk write\n`); return 4; }
  try { return await fn(); } finally { lock.release(); }
}

async function cmdWarm(minutesArg, flags) {
  if (minutesArg !== undefined && parseMinutes(minutesArg) === null) { process.stderr.write(`not a duration: ${minutesArg}\n`); return 2; }
  const ipc = await sendIpcRequest({ type: 'cli', cmd: 'warm', minutes: minutesArg, cid: flags.conversation ?? null });
  if (ipc.ok && ipc.response?.ok) {
    const { minutes, cid, windowEndsAt } = ipc.response;
    process.stdout.write(cid ? `warm budget ${minutes} min armed for ${cid} (window ends ${windowEndsAt})\n` : `time budget set to ${minutes} min; armed for next active chat\n`);
    return 0;
  }
  return withOfflineWriteLock(ipc, () => {
    const state = loadState(undefined, Date.now(), { strict: true }); const cfg = loadConfig(state);
    const mins = minutesArg === undefined ? cfg.targetWarmMinutes : parseMinutes(minutesArg);
    setConfig(state, { enabled: true, targetWarmMinutes: mins }); arm(state, Date.now());
    const cid = flags.conversation ?? state.activeCascadeId; const now = Date.now();
    if (!cid) { saveState(state); process.stdout.write(`time budget set to ${mins} min; armed for next active chat\n`); return 0; }
    const r = getConversation(state, cid, now);
    Object.assign(r, { state: 'ACTIVE', tripReason: null, compactAt: null, windowEndsAt: iso(now + mins * 60000), expiringAt: iso(now + mins * 60000 - Math.round((r.ttlMs ?? cfg.ttlFallbackMs) * cfg.expiringRatio)), nextPingAt: iso(now + (r.pingIntervalMs ?? cfg.ttlFallbackMs * cfg.pingIntervalRatio)) });
    saveState(state); process.stdout.write(`warm budget ${mins} min armed for ${cid} (window ends ${r.windowEndsAt})\n`); return 0;
  });
}

async function cmdHibernate(flags) {
  return withOfflineWriteLock(null, async () => {
    const state = loadState(undefined, Date.now(), { strict: true }); const cfg = loadConfig(state);
    const cid = flags.conversation ?? state.activeCascadeId;
    if (!cid) { process.stderr.write('no active conversation to hibernate\n'); return 2; }
    const ls = safeConnect(); if (!ls) return 3;
    const res = await writeHandoff({ ls, state, cascadeId: cid, config: cfg, now: Date.now(), reason: 'manual' });
    getConversation(state, cid).state = 'HIBERNATING'; saveState(state);
    appendAudit(auditEvent('hibernate', { cascadeId: cid, reason: 'manual', handoffFiles: res.index.files.length }));
    process.stdout.write(`hibernating ${cid} · ${res.index.files.length} file anchors -> ${handoffPath(cid)}\n${res.message}\n`);
    return 0;
  });
}

async function cmdHandoff(cidArg, flags) {
  const state = loadState();
  const cid = cidArg ?? flags.conversation ?? state.activeCascadeId;
  if (!cid) { process.stderr.write('no conversation given and none active\n'); return 2; }
  const file = handoffPath(cid);
  if (!flags.refresh && fs.existsSync(file)) { process.stdout.write(`${JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')), null, 2)}\n`); return 0; }
  return withOfflineWriteLock(null, async () => {
    const fresh = loadState(undefined, Date.now(), { strict: true }); const cfg = loadConfig(fresh);
    const ls = safeConnect(); if (!ls) return 3;
    const res = await writeHandoff({ ls, state: fresh, cascadeId: cid, config: cfg, now: Date.now(), reason: 'manual' });
    saveState(fresh); process.stdout.write(`${res.message}\n`); return 0;
  });
}

async function cmdDaemon(flags) {
  const state = loadState(); const cfg = loadConfig(state); const ls = safeConnect(); if (!ls) return 3;
  const lock = acquireLock(lockPath(), { label: 'ember-cli' });
  if (!lock.ok) { process.stderr.write(`another ember writer is active (${describeLock(lock.holder)})\n`); return 4; }
  lock.release();
  const sched = await import('../src/scheduler.mjs');
  if (flags.once) { process.stdout.write(`${JSON.stringify(await sched.tick({ ls, state, config: cfg, log: (l, m, e) => log[l](m, e) }), null, 2)}\n`); return 0; }
  let stop = false; process.on('SIGINT', () => { stop = true; }); process.on('SIGTERM', () => { stop = true; });
  await sched.runDaemon({ ls, state, config: cfg, lockFile: lockPath(), shouldStop: () => stop, log: (l, m, e) => log[l](m, e) });
  return 0;
}

async function cmdToggle(enabled) {
  const ipc = await sendIpcRequest({ type: 'cli', cmd: 'toggle', enabled });
  if (ipc.ok && ipc.response?.ok) { process.stdout.write(`agy-ember ${enabled ? 'enabled and armed' : 'disabled and disarmed'}\n`); return 0; }
  return withOfflineWriteLock(ipc, () => {
    const state = loadState(undefined, Date.now(), { strict: true });
    setConfig(state, { enabled }); if (enabled) arm(state, Date.now()); else disarm(state);
    saveState(state); process.stdout.write(`agy-ember ${enabled ? 'enabled and armed' : 'disabled and disarmed'}\n`); return 0;
  });
}

async function cmdConfig(args) {
  if (!args.length) {
    const ipc = await sendIpcRequest({ type: 'cli', cmd: 'status' });
    const state = ipc.ok && ipc.response?.state ? normalizeState(ipc.response.state) : loadState();
    process.stdout.write(`${JSON.stringify(loadConfig(state), null, 2)}\n`); return 0;
  }
  const patch = {};
  for (const a of args) { const [k, v] = a.split('='); if (v === undefined) { process.stderr.write(`expected key=value, got ${a}\n`); return 2; } patch[k] = v === 'true' ? true : v === 'false' ? false : v; }
  const ipc = await sendIpcRequest({ type: 'cli', cmd: 'config', patch });
  if (ipc.ok && ipc.response?.ok) { process.stdout.write(`${JSON.stringify(ipc.response.config, null, 2)}\n`); return 0; }
  return withOfflineWriteLock(ipc, () => {
    const state = loadState(undefined, Date.now(), { strict: true });
    const next = setConfig(state, patch); saveState(state); process.stdout.write(`${JSON.stringify(next, null, 2)}\n`); return 0;
  });
}

async function cmdClearTrip() {
  const ipc = await sendIpcRequest({ type: 'cli', cmd: 'clear-trip' });
  if (ipc.ok && ipc.response?.ok) { process.stdout.write(`cleared ${ipc.response.cleared} tripped conversation(s)\n`); return 0; }
  return withOfflineWriteLock(ipc, () => {
    const state = loadState(undefined, Date.now(), { strict: true }); let n = 0;
    for (const r of listConversations(state)) { if (r.state === 'TRIPPED') { r.state = 'ACTIVE'; n += 1; } if (r.tripReason) { r.tripReason = null; n += 1; } }
    saveState(state); process.stdout.write(`cleared ${n} tripped conversation(s)\n`); return 0;
  });
}

function cmdAudit(flags) {
  const lim = Number.parseInt(flags.n ?? flags.limit ?? '20', 10);
  const evs = readAuditTail(undefined, Number.isFinite(lim) ? lim : 20);
  if (flags.json) { process.stdout.write(`${JSON.stringify(evs, null, 2)}\n`); return 0; }
  if (!evs.length) { process.stdout.write('audit log is empty\n'); return 0; }
  for (const e of evs) {
    const d = e.type === 'ping' ? `ok=${e.ok} hit=${e.hitRate == null ? 'n/a' : `${(e.hitRate * 100).toFixed(0)}%`} in=${e.usage?.inputTokens ?? '?'} cached=${e.usage?.cacheReadTokens ?? 0}` : JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k]) => !['at', 'type'].includes(k))));
    process.stdout.write(`${e.at ?? '?'} ${String(e.type).padEnd(10)} ${d}\n`);
  }
  return 0;
}

async function cmdUi(flags) {
  const [{ readActivePort, listTargets, pickChatTargets, CdpClient }, { buildProbeScript }] = await Promise.all([import('../src/cdp.mjs'), import('../src/capsule.mjs')]);
  const port = readActivePort(); if (!port) { process.stderr.write('no DevToolsActivePort — is Antigravity running?\n'); return 3; }
  const chat = pickChatTargets(await listTargets(port.port)); const rows = [];
  for (const t of chat) {
    const row = { target: t.id, title: String(t.title ?? '').slice(0, 48), health: null, error: null };
    try { const c = await new CdpClient(t.webSocketDebuggerUrl).connect(); try { row.health = (await c.evaluate(buildProbeScript())).value; } finally { c.close(); } }
    catch (err) { row.error = err?.message ?? String(err); }
    rows.push(row);
  }
  if (flags.json) { process.stdout.write(`${JSON.stringify({ port, chatTargets: chat.length, rows }, null, 2)}\n`); return rows.some((r) => r.error) ? 1 : 0; }
  process.stdout.write(`devtools 127.0.0.1:${port.port} (${chat.length} chat target(s))\n`);
  for (const r of rows) process.stdout.write(r.error ? `  x ${r.target} ${r.error}\n` : `  ${r.health?.installed ? 'ok' : '..'} ${r.target} ${r.title} (v=${r.health?.version ?? '-'} build=${r.health?.build ?? '-'})\n`);
  return 0;
}

function cmdInstall(flags) {
  const r = installPlugin({ dryRun: Boolean(flags['dry-run']) });
  if (flags.json) { process.stdout.write(`${JSON.stringify(r, null, 2)}\n`); return 0; }
  process.stdout.write(`${r.dryRun ? 'would install' : 'installed'} ${r.files.length} file(s) -> ${r.target}${r.removed?.length ? ` (pruned ${r.removed.length} legacy file(s))` : ''}\n`);
  return 0;
}

function cmdUpdate(flags) {
  const target = installedPluginRoot();
  const manifest = readManifest(target);
  const gitDir = [manifest?.sourceRoot, pluginRoot()].find((d) => d && fs.existsSync(path.join(d, '.git'))) ?? null;
  if (!gitDir) {
    process.stderr.write('no git checkout found for ember update; clone repo and run `ember install`\n');
    return 2;
  }
  const prevVer = pluginVersion(target) !== '0.0.0' ? pluginVersion(target) : pluginVersion(gitDir);
  if (!flags['no-pull']) {
    const st = spawnSync('git', ['-C', gitDir, 'status', '--porcelain'], { encoding: 'utf8' });
    if (st.status !== 0) { process.stderr.write(`git status failed: ${(st.stderr || '').trim()}\n`); return 1; }
    if ((st.stdout || '').trim() && !flags.force) {
      process.stderr.write(`working tree dirty at ${gitDir}; commit/stash first or pass --force\n`);
      return 1;
    }
    if (!(st.stdout || '').trim()) {
      const pull = spawnSync('git', ['-C', gitDir, 'pull', '--ff-only'], { encoding: 'utf8' });
      if (pull.status !== 0) { process.stderr.write(`git pull --ff-only failed: ${(pull.stderr || '').trim()}\n`); return 1; }
    }
  }
  const res = installPlugin({ root: gitDir, target, dryRun: Boolean(flags['dry-run']) });
  const nextVer = pluginVersion(res.dryRun ? gitDir : target);
  if (flags.json) { process.stdout.write(`${JSON.stringify({ ok: true, gitDir, previousVersion: prevVer, version: nextVer, files: res.files.length, dryRun: res.dryRun }, null, 2)}\n`); return 0; }
  process.stdout.write(`updated agy-ember ${prevVer} -> ${nextVer} (${res.files.length} files -> ${target})\n`);
  return 0;
}

function cmdCheck(flags) {
  ensureAnchorDataMigrated();
  const problems = []; const lines = [];
  const rulesFile = path.join(pluginRoot(), 'rules', 'AGENTS.md');
  if (fs.existsSync(rulesFile)) {
    const n = fs.readFileSync(rulesFile, 'utf8').replace(/\r\n/g, '\n').trimEnd().split('\n').length;
    lines.push(`rules/AGENTS.md: ${n}/50 lines`);
    if (n > 50) problems.push(`rules/AGENTS.md exceeds 50 lines (${n})`);
  } else problems.push('rules/AGENTS.md missing');
  const state = loadState(); const cid = flags.conversation || state.viewCascadeId || state.activeCascadeId;
  if (cid) { const a = readAnchor(conversationArtifactDir(cid), cid); if (a.exists) { lines.push(`anchor.md (${cid.slice(0, 8)}): ${a.bytes}/${ANCHOR_MAX_BYTES} B (E${a.frontmatter.epoch || 1})`); if (a.bytes > ANCHOR_MAX_BYTES) problems.push(`anchor.md exceeds ${ANCHOR_MAX_BYTES} B`); } }
  const tracks = listTracks({ verifyFingerprints: false }); lines.push(`tracks: ${tracks.length}`);
  for (const t of tracks) if (t.bytes > TRACK_MEMORY_MAX_BYTES) problems.push(`track "${t.name}" exceeds ${TRACK_MEMORY_MAX_BYTES} B`);
  if (flags.json) process.stdout.write(`${JSON.stringify({ ok: !problems.length, lines, problems }, null, 2)}\n`);
  else { for (const l of lines) process.stdout.write(`  ${l}\n`); if (problems.length) for (const p of problems) process.stderr.write(`x ${p}\n`); else process.stdout.write(`ok: all agy-ember ${pluginVersion()} checks passed\n`); }
  return problems.length ? 1 : 0;
}

const HELP = () => process.stdout.write(`agy-ember ${pluginVersion()}\nusage: ember <status|warm|hibernate|handoff|daemon|on|off|config|clear-trip|audit|ui|check|install|update>\ndata: ${dataDir()}\nhandoff: ${handoffDir()}\n`);

async function main(argv) {
  const [cmd = 'status', ...rest] = argv; const flags = parseFlags(rest); const pos = rest.filter((a) => !a.startsWith('-'));
  const map = {
    status: () => cmdStatus(flags), warm: () => cmdWarm(pos[0], flags), hibernate: () => cmdHibernate(flags),
    handoff: () => cmdHandoff(pos[0], flags), daemon: () => cmdDaemon(flags), on: () => cmdToggle(true),
    off: () => cmdToggle(false), config: () => cmdConfig(pos), 'clear-trip': cmdClearTrip, audit: () => cmdAudit(flags),
    install: () => cmdInstall(flags), update: () => cmdUpdate(flags), ui: () => cmdUi(flags), check: () => cmdCheck(flags),
    help: () => { HELP(); return 0; }, '--help': () => { HELP(); return 0; }, '-h': () => { HELP(); return 0; },
  };
  if (map[cmd]) return map[cmd]();
  process.stderr.write(`unknown command: ${cmd}\n`); HELP(); return 2;
}

main(process.argv.slice(2)).then((c) => { process.exitCode = typeof c === 'number' ? c : 0; }).catch((e) => { process.stderr.write(`ember failed: ${e?.stack ?? e}\n`); process.exitCode = 1; });
