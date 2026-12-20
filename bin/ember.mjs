#!/usr/bin/env node
/**
 * `ember` — the only interface. Headless by design: no web UI, no iframe, no MCP.
 *
 *   ember status                 what is warm, what is hibernating, what tripped
 *   ember warm [minutes]         set the time budget and re-arm the active conversation
 *   ember hibernate              stop now and write the handoff index
 *   ember handoff [cid]          print (or regenerate) the handoff index
 *   ember daemon [--once]        run the scheduler in this terminal
 *   ember on | off               enable / disable all paid activity
 *   ember config [k=v ...]       show or change config
 *   ember clear-trip             forget a tripped guard
 *   ember audit [-n N]           recent paid actions
 *   ember install [--dry-run]    copy the plugin into ~/.gemini/config/plugins/agy-ember
 *   ember update [--check]       check GitHub for updates and install if newer
 */

import fs from 'node:fs';
import path from 'node:path';

import { DEFAULTS, configFromEnv, mergeConfig, parseMinutes } from '../src/config.mjs';
import { appendAudit, auditEvent, readAuditTail } from '../src/audit.mjs';
import { discoverEndpoint, describeEndpoint } from '../src/discovery.mjs';
import { installPlugin, pluginVersion } from '../src/install.mjs';
import { checkForUpdates, normalizeUpdateState, performUpdate } from '../src/update.mjs';
import { connect } from '../src/ls.mjs';
import { acquireLock, describeLock, readLock } from '../src/lock.mjs';
import { createLogger } from '../src/log.mjs';
import {
  dataDir, handoffDir, handoffMarkdownPath, handoffPath, installedPluginRoot, lockPath, statePath,
} from '../src/paths.mjs';
import { writeHandoff } from '../src/scheduler.mjs';
import { arm, disarm, getConversation, listConversations, listLearners, loadState, saveState, setConfig } from '../src/state.mjs';
import { defaultTtlForModel, learnerTtlMs } from '../src/ttl.mjs';
import { formatDuration, iso } from '../src/util.mjs';

const log = createLogger('ember');

async function main(argv) {
  const [command = 'status', ...rest] = argv;
  const flags = parseFlags(rest);
  const positional = rest.filter((arg) => !arg.startsWith('-'));

  switch (command) {
    case 'status': return cmdStatus(flags);
    case 'warm': return cmdWarm(positional[0], flags);
    case 'hibernate': return cmdHibernate(flags);
    case 'handoff': return cmdHandoff(positional[0], flags);
    case 'daemon': return cmdDaemon(flags);
    case 'on': return cmdToggle(true);
    case 'off': return cmdToggle(false);
    case 'config': return cmdConfig(positional);
    case 'clear-trip': return cmdClearTrip();
    case 'audit': return cmdAudit(flags);
    case 'install': return cmdInstall(flags);
    case 'update': return cmdUpdate(flags);
    case 'ui': return cmdUi(flags);
    case 'help': case '--help': case '-h': printHelp(); return 0;
    default:
      process.stderr.write(`unknown command: ${command}\n`);
      printHelp();
      return 2;
  }
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('-')) continue;
    const [rawKey, inline] = arg.replace(/^--?/, '').split('=');
    const key = rawKey;
    if (inline !== undefined) flags[key] = inline;
    else if (args[i + 1] && !args[i + 1].startsWith('-')) { flags[key] = args[i + 1]; i += 1; } else flags[key] = true;
  }
  return flags;
}

function loadConfig(state) {
  return mergeConfig(mergeConfig(DEFAULTS, state.config), configFromEnv());
}

function cmdStatus(flags) {
  const state = loadState();
  const config = loadConfig(state);
  const payload = {
    enabled: config.enabled,
    armed: state.armed === true,
    armedAt: state.armedAt ?? null,
    config,
    statePath: statePath(),
    dataDir: dataDir(),
    lock: readLock(lockPath()),
    activeCascadeId: state.activeCascadeId,
    update: normalizeUpdateState(state.update, pluginVersion()),
    learner: state.learner ?? null,
    learners: listLearners(state),
    conversations: listConversations(state).map((record) => ({
      cascadeId: record.cascadeId,
      title: record.title,
      state: record.state,
      model: record.model,
      modelLabel: record.modelLabel ?? null,
      budgetPercent: record.budgetPercent ?? null,
      contextTokens: record.contextTokens,
      pings: record.pings,
      tripReason: record.tripReason,
      dirtyTail: record.dirtyTail,
      windowEndsAt: record.windowEndsAt,
      nextPingAt: record.nextPingAt,
      lastHitRate: record.lastHitRate,
      handoffAt: record.handoffAt,
      handoffFiles: record.handoffFiles,
    })),
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  const out = [];
  out.push(`agy-ember ${pluginVersion()} · ${config.enabled ? 'enabled' : 'disabled'} · ${state.armed ? 'armed' : 'NOT ARMED (run `ember warm 45`)'}`);
  if (payload.update?.hasUpdate && payload.update.latestVersion) {
    out.push(`update   v${payload.update.latestVersion} available (current ${payload.update.currentVersion}) — run \`ember update\``);
  }
  out.push(`data     ${dataDir()}`);
  out.push(`lock     ${describeLock(payload.lock)}`);
  out.push(`budget   ${config.targetWarmMinutes} min · warm≥${config.warmMinTokens} tok · compact≥${config.hotCompactMinTokens} tok ${config.hotCompactEnabled ? 'on' : 'off'} · floor ${config.minQuotaPercent}%`);
  const learners = listLearners(state);
  if (learners.length) {
    out.push(`ttl      ${learners.map((entry) => `${entry.label ?? entry.model}: ${formatDuration(learnerTtlMs(entry, defaultTtlForModel(entry.model, config.ttlFallbackMs, entry.label ?? '')))} (${entry.samples})`).join(' · ')}`);
  } else {
    out.push(`ttl      ${formatDuration(config.ttlFallbackMs)} (no samples yet; carbon ${formatDuration(defaultTtlForModel('carbon', config.ttlFallbackMs))}, neon ${formatDuration(defaultTtlForModel('neon', config.ttlFallbackMs))})`);
  }

  if (!payload.conversations.length) out.push('', 'no conversations tracked yet — run `ember daemon` or open a chat');
  for (const record of payload.conversations) {
    const title = record.title ? ` “${record.title}”` : '';
    out.push('', `${record.state.padEnd(15)} ${record.cascadeId}${title}`);
    // Never show the internal enum here either — the label is the only readable name.
    const modelText = record.modelLabel ?? '未知模型';
    const hitText = record.lastHitRate === null || record.lastHitRate === undefined ? 'n/a' : `${(record.lastHitRate * 100).toFixed(0)}%`;
    const budgetText = record.budgetPercent === null || record.budgetPercent === undefined ? 'n/a' : `${record.budgetPercent.toFixed(1)}%`;
    out.push(`  model    ${modelText}${record.ttlMs ? ` · 周期 ${(record.ttlMs / 60000).toFixed(1)}分` : ''}`);
    out.push(`  context  ${record.contextTokens ?? '?'} tok · pings ${record.pings ?? 0} · hit ${hitText} · budget ${budgetText}`);
    if (record.windowEndsAt) out.push(`  window   ends ${record.windowEndsAt} · next ping ${record.nextPingAt ?? 'n/a'}`);
    if (record.tripReason) out.push(`  tripped  ${record.tripReason}`);
    if (record.dirtyTail) out.push(`  dirty    ${record.dirtyTail} unreverted tail step(s)`);
    if (record.handoffAt) out.push(`  handoff  ${record.handoffAt} (${record.handoffFiles ?? 0} files)`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

async function cmdWarm(minutesArg, flags) {
  const state = loadState(undefined, Date.now(), { strict: true });
  const config = loadConfig(state);
  const minutes = minutesArg === undefined ? config.targetWarmMinutes : parseMinutes(minutesArg);
  if (minutes === null) {
    process.stderr.write(`not a duration: ${minutesArg}\n`);
    return 2;
  }

  const next = setConfig(state, { enabled: true, targetWarmMinutes: minutes });
  arm(state, Date.now());
  void next;
  const cascadeId = flags.conversation ?? state.activeCascadeId;
  const now = Date.now();

  if (!cascadeId) {
    saveState(state);
    process.stdout.write(`time budget set to ${minutes} min; no conversation selected yet — it will apply to the next active chat\n`);
    return 0;
  }

  const record = getConversation(state, cascadeId, now);
  record.state = 'ACTIVE';
  record.tripReason = null;
  record.compactAt = null;
  record.windowEndsAt = iso(now + minutes * 60000);
  record.expiringAt = iso(now + minutes * 60000 - Math.round((record.ttlMs ?? config.ttlFallbackMs) * config.expiringRatio));
  record.nextPingAt = iso(now + (record.pingIntervalMs ?? config.ttlFallbackMs * config.pingIntervalRatio));
  saveState(state);
  process.stdout.write(`warm budget ${minutes} min armed for ${cascadeId} (window ends ${record.windowEndsAt})\n`);
  return 0;
}

async function cmdHibernate(flags) {
  const state = loadState(undefined, Date.now(), { strict: true });
  const config = loadConfig(state);
  const cascadeId = flags.conversation ?? state.activeCascadeId;
  if (!cascadeId) {
    process.stderr.write('no active conversation to hibernate\n');
    return 2;
  }
  const ls = safeConnect();
  if (!ls) return 3;
  const result = await writeHandoff({ ls, state, cascadeId, config, now: Date.now(), reason: 'manual' });
  const record = getConversation(state, cascadeId);
  record.state = 'HIBERNATING';
  saveState(state);
  appendAudit(auditEvent('hibernate', { cascadeId, reason: 'manual', handoffFiles: result.index.files.length }));
  process.stdout.write(`hibernating ${cascadeId} · ${result.index.files.length} file anchors → ${handoffPath(cascadeId)}\n`);
  process.stdout.write(`${result.message}\n`);
  return 0;
}

async function cmdHandoff(cascadeIdArg, flags) {
  const state = loadState();
  const config = loadConfig(state);
  const cascadeId = cascadeIdArg ?? flags.conversation ?? state.activeCascadeId;
  if (!cascadeId) {
    process.stderr.write('no conversation given and none active\n');
    return 2;
  }

  const file = handoffPath(cascadeId);
  if (!flags.refresh && fs.existsSync(file)) {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    const markdown = handoffMarkdownPath(cascadeId);
    if (fs.existsSync(markdown)) process.stdout.write(`\n${fs.readFileSync(markdown, 'utf8')}`);
    return 0;
  }

  const ls = safeConnect();
  if (!ls) return 3;
  const result = await writeHandoff({ ls, state, cascadeId, config, now: Date.now(), reason: 'manual' });
  saveState(state);
  process.stdout.write(`${result.message}\n`);
  return 0;
}

async function cmdDaemon(flags) {
  const state = loadState();
  const config = loadConfig(state);
  const ls = safeConnect();
  if (!ls) return 3;

  const lock = acquireLock(lockPath(), { label: 'ember-cli' });
  if (!lock.ok) {
    process.stderr.write(`another ember writer is active (${describeLock(lock.holder)})\n`);
    return 4;
  }
  lock.release();

  process.stderr.write(`ember daemon · ${describeEndpoint(ls.endpoint)} · poll ${config.pollIntervalMs}ms\n`);
  if (flags.once) {
    const { tick } = await import('../src/scheduler.mjs');
    const result = await tick({ ls, state, config, log: (level, message, extra) => log[level](message, extra) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const { runDaemon } = await import('../src/scheduler.mjs');
  await runDaemon({
    ls,
    state,
    config,
    lockFile: lockPath(),
    shouldStop: () => stopping,
    log: (level, message, extra) => log[level](message, extra),
  });
  process.stderr.write('ember daemon stopped\n');
  return 0;
}

function cmdToggle(enabled) {
  const state = loadState(undefined, Date.now(), { strict: true });
  setConfig(state, { enabled });
  if (enabled) arm(state, Date.now());
  else disarm(state);
  saveState(state);
  process.stdout.write(`agy-ember ${enabled ? 'enabled and armed' : 'disabled and disarmed'}\n`);
  return 0;
}

function cmdConfig(args) {
  const state = loadState(undefined, Date.now(), { strict: args.length > 0 });
  if (!args.length) {
    process.stdout.write(`${JSON.stringify(loadConfig(state), null, 2)}\n`);
    return 0;
  }
  const patch = {};
  for (const arg of args) {
    const [key, rawValue] = arg.split('=');
    if (rawValue === undefined) {
      process.stderr.write(`expected key=value, got ${arg}\n`);
      return 2;
    }
    patch[key] = rawValue === 'true' ? true : rawValue === 'false' ? false : rawValue;
  }
  const next = setConfig(state, patch);
  saveState(state);
  process.stdout.write(`${JSON.stringify(next, null, 2)}\n`);
  return 0;
}

function cmdClearTrip() {
  const state = loadState(undefined, Date.now(), { strict: true });
  let cleared = 0;
  for (const record of listConversations(state)) {
    const wasTripped = record.state === 'TRIPPED';
    if (wasTripped) {
      record.state = 'ACTIVE';
      cleared += 1;
    }
    if (record.tripReason) {
      record.tripReason = null;
      if (!wasTripped) cleared += 1;
    }
  }
  saveState(state);
  process.stdout.write(`cleared ${cleared} tripped conversation(s)\n`);
  return 0;
}

function cmdAudit(flags) {
  const limit = Number.parseInt(flags.n ?? flags.limit ?? '20', 10);
  const events = readAuditTail(undefined, Number.isFinite(limit) ? limit : 20);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(events, null, 2)}\n`);
    return 0;
  }
  if (!events.length) {
    process.stdout.write('audit log is empty\n');
    return 0;
  }
  for (const event of events) {
    const detail = event.type === 'ping'
      ? `ok=${event.ok} hit=${event.hitRate === null || event.hitRate === undefined ? 'n/a' : `${(event.hitRate * 100).toFixed(0)}%`} in=${event.usage?.inputTokens ?? '?'} cached=${event.usage?.cacheReadTokens ?? 0}`
      : JSON.stringify(Object.fromEntries(Object.entries(event).filter(([key]) => !['at', 'type'].includes(key))));
    process.stdout.write(`${event.at ?? '?'} ${String(event.type).padEnd(10)} ${detail}\n`);
  }
  return 0;
}

async function cmdUi(flags) {
  const [{ readActivePort, listTargets, pickChatTargets, CdpClient }, { buildProbeScript }] = await Promise.all([
    import('../src/cdp.mjs'),
    import('../src/capsule.mjs'),
  ]);

  if (flags.serve) {
    const port = Number.parseInt(flags.port ?? process.env.EMBER_UI_PORT ?? '17381', 10);
    const { createApi } = await import('../src/api.mjs');
    const { startHttpServer } = await import('../src/sidecar-ui.mjs');
    const { renderPanelHtml } = await import('../src/panel.mjs');
    const { readAuditTail } = await import('../src/audit.mjs');
    const { mergeConfig, DEFAULTS, configFromEnv } = await import('../src/config.mjs');
    const handler = createApi({
      readState: () => loadState(),
      readConfig: () => mergeConfig(mergeConfig(DEFAULTS, loadState().config), configFromEnv()),
      readAudit: (limit) => readAuditTail(undefined, limit),
      persist: (state) => saveState(state),
      panelHtml: renderPanelHtml,
    });
    const server = await startHttpServer({ handler, port, log });
    process.stdout.write(`ember panel: ${server.url}\n`);
    await new Promise((resolve) => { process.on('SIGINT', resolve); process.on('SIGTERM', resolve); });
    await server.close();
    return 0;
  }

  const port = readActivePort();
  if (!port) {
    process.stderr.write('no DevToolsActivePort — is Antigravity running?\n');
    return 3;
  }
  const targets = await listTargets(port.port);
  const chat = pickChatTargets(targets);
  const rows = [];
  for (const target of chat) {
    const row = { target: target.id, title: String(target.title ?? '').slice(0, 48), health: null, error: null };
    try {
      const client = await new CdpClient(target.webSocketDebuggerUrl).connect();
      try {
        const probe = await client.evaluate(buildProbeScript());
        row.health = probe.value;
      } finally {
        client.close();
      }
    } catch (error) {
      row.error = error?.message ?? String(error);
    }
    rows.push(row);
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ port, chatTargets: chat.length, rows }, null, 2)}\n`);
    return rows.some((row) => row.error) ? 1 : 0;
  }

  process.stdout.write(`devtools 127.0.0.1:${port.port} (${port.file})\n`);
  process.stdout.write(`chat pages ${chat.length} of ${targets.length} targets\n`);
  if (!rows.length) process.stdout.write('no chat page attached yet — open a conversation in Antigravity\n');
  for (const row of rows) {
    if (row.error) {
      process.stdout.write(`  ✖ ${row.target} ${row.error}\n`);
      continue;
    }
    const h = row.health ?? {};
    process.stdout.write(`  ${h.installed ? '✔' : '·'} ${row.target} ${row.title}\n`);
    process.stdout.write(`    installed=${h.installed} version=${h.version ?? '—'} bridge=${h.bridge} status=${h.status ?? '—'} theme=${h.theme ?? '—'}\n`);
    if (h.rect) {
      const panelPart = h.panelRect ? ` · panel ${h.panelRect.x},${h.panelRect.y} ${h.panelRect.w}×${h.panelRect.h}` : '';
      const viewPart = h.viewport ? ` · viewport ${h.viewport.w}×${h.viewport.h}` : '';
      process.stdout.write(`    rect ${h.rect.x},${h.rect.y} ${h.rect.w}×${h.rect.h}${panelPart}${viewPart} · nodes ${h.nodes}\n`);
    }
  }
  return 0;
}

function cmdInstall(flags) {
  const result = installPlugin({ dryRun: Boolean(flags['dry-run']) });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  const verb = result.dryRun ? 'would install' : 'installed';
  process.stdout.write(`${verb} ${result.files.length} file(s) → ${result.target}\n`);
  process.stdout.write('note: enable it in Antigravity → Plugins. ember never edits ~/.gemini/config/config.json.\n');
  return 0;
}

async function cmdUpdate(flags) {
  const target = installedPluginRoot();
  const current = pluginVersion(target) !== '0.0.0' ? pluginVersion(target) : pluginVersion();
  const state = loadState();

  if (flags.check) {
    const check = await checkForUpdates({ currentVersion: current });
    state.update = normalizeUpdateState({
      ...(state.update ?? {}),
      ...check,
      currentVersion: current,
    }, current);
    saveState(state);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(check, null, 2)}\n`);
      return check.ok ? 0 : 1;
    }
    if (!check.ok) {
      process.stderr.write(`update check failed: ${check.error}\n`);
      return 1;
    }
    if (check.hasUpdate) {
      process.stdout.write(`v${check.latestVersion} available (current v${current}) · ${check.releaseUrl}\n`);
      if (check.notes) process.stdout.write(`notes: ${check.notes}\n`);
      process.stdout.write('run `ember update` to install.\n');
    } else {
      process.stdout.write(`agy-ember is up to date (v${current}).\n`);
    }
    return 0;
  }

  const result = await performUpdate({ target, force: Boolean(flags.force) });
  if (result.ok && result.updated) {
    state.update = normalizeUpdateState({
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
    saveState(state);
  } else if (result.check) {
    state.update = normalizeUpdateState({
      ...(state.update ?? {}),
      ...result.check,
      currentVersion: current,
      status: result.ok ? 'idle' : 'error',
      error: result.ok ? null : result.error,
    }, current);
    saveState(state);
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    process.stderr.write(`update failed: ${result.error}\n`);
    return 1;
  }
  if (result.upToDate) {
    process.stdout.write(`agy-ember is already up to date (v${result.currentVersion}).\n`);
    return 0;
  }
  process.stdout.write(`updated agy-ember v${result.previousVersion} → v${result.version} (${result.method}, ${result.files} file(s) → ${result.target})\n`);
  process.stdout.write('note: restart Antigravity (or let the sidecar restart) to run the new version.\n');
  return 0;
}

function safeConnect() {
  try {
    const endpoint = discoverEndpoint();
    process.stderr.write(`LS ${describeEndpoint(endpoint)}\n`);
    return connect();
  } catch (error) {
    process.stderr.write(`cannot reach the Antigravity language server: ${error?.message ?? error}\n`);
    process.stderr.write('start Antigravity (or set ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN) and retry\n');
    return null;
  }
}

function printHelp() {
  process.stdout.write(`agy-ember ${pluginVersion()}

usage: ember <command> [options]

  status [--json]              warm / hibernating / tripped conversations
  warm [minutes] [--conversation <id>]
                               set the time budget (default 45) and re-arm the window
  hibernate [--conversation <id>]
                               stop now, write the handoff index
  handoff [id] [--refresh]     print or regenerate the handoff index
  daemon [--once]              run the scheduler here
  on | off                     arm+enable / disarm+disable all paid activity
  config [key=value ...]       show or change config
  clear-trip                   forget a tripped guard
  audit [-n 20]                recent paid actions
  install [--dry-run]          deploy into ${installedPluginRoot()}
  update [--check] [--force]   check GitHub for updates and install if newer
  ui [--json]                  CDP discovery + capsule health on the live chat page
  ui --serve [--port 17381]    serve the panel over plain HTTP (no Antigravity needed)

data: ${dataDir()}
handoff: ${handoffDir()}
`);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = typeof code === 'number' ? code : 0;
}).catch((error) => {
  process.stderr.write(`ember failed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
