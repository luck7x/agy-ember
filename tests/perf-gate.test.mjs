/**
 * agy-ember v5.2.0 — 8 Mandatory Automated Performance & Correctness Gates (E01–E09 + H-1–H-6 + v5.2 Pillars 1–4).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createActions, validatePatch } from '../src/actions.mjs';
import { buildAnchorUiState, createAnchorPillCache, runAnchorAction } from '../src/anchor-view.mjs';
import * as anchorViewMod from '../src/anchor-view.mjs';
import { appendAudit, createAuditRing, readAuditTail } from '../src/audit.mjs';
import { compactItems, compactRequest } from '../src/compact.mjs';
import { DEFAULTS, mergeConfig } from '../src/config.mjs';
import { CapsuleInjector } from '../src/inject.mjs';
import { ipcEndpoint, ipcTokenPath, sendIpcRequest, startIpcServer } from '../src/ipc.mjs';
import { acquireLock } from '../src/lock.mjs';
import {
  advanceMailboxEpoch, armRelayListening, buildRecoveryEnvelope, clearWatermarkNotice, consumeMailboxAtomic, readRelay, recoveryFloorPath, updateRelay, watermarkFloorPath, writeMailbox,
} from '../src/mailbox.mjs';
import { createTrack, defaultAnchorTemplate, mountTrackToSession, readAnchor, readSessionsIndex, upsertSessionsIndex } from '../src/memory.mjs';
import * as pathsMod from '../src/paths.mjs';
import {
  anchorFilePath, dataDir, handoffPath, lockPath, mailboxNoticePath, mailboxPath, mailboxRecoveryPath,
  relayPath, statePath, writeTextAtomic,
} from '../src/paths.mjs';
import { pingConversation, pingRequest } from '../src/ping.mjs';
import {
  applyUserReturn, attachConversation, commitHandoff, computeNextWakeMs, createQuotaGate, decide, evaluateActiveWatermark,
  executeRelayCompactAndResume, finalizeCompactionRecovery, handleSettledRelay, refreshConversation, relayContinueRequest,
  resolvePreCompactRealTurnMs, runCompact, runDaemon, selectPool, tick,
} from '../src/scheduler.mjs';
import { createSidecarAnchorSync, createSidecarCapsuleInjector } from '../sidecars/ember/main.mjs';
import * as stateMod from '../src/state.mjs';
import { arm, createStateStore, defaultState, getConversation, loadState, packStateForDisk, saveState, setConfig } from '../src/state.mjs';
import { detectScope, isIgnoredUserStep, lastRealUserInputTimestamp, RELAY_CONTINUE_TEXT, STEP } from '../src/trajectory.mjs';
import * as uiStateMod from '../src/ui-state.mjs';
import { buildUiState } from '../src/ui-state.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const sha12 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

function runHookAsync(script, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`hook timed out after ${timeoutMs}ms: ${script}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out.trim(), stderr: err.trim() }); });
    child.stdin.end(JSON.stringify(payload));
  });
}

function makeTmpEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-v51-perf-'));
  const prevData = process.env.EMBER_DATA_DIR;
  const prevBrain = process.env.ANCHOR_BRAIN_DIR;
  process.env.EMBER_DATA_DIR = path.join(dir, 'data');
  process.env.ANCHOR_BRAIN_DIR = path.join(dir, 'brain');
  t.after(() => {
    if (prevData === undefined) delete process.env.EMBER_DATA_DIR; else process.env.EMBER_DATA_DIR = prevData;
    if (prevBrain === undefined) delete process.env.ANCHOR_BRAIN_DIR; else process.env.ANCHOR_BRAIN_DIR = prevBrain;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Gate 1: Idle Zero-I/O, <120K Zero 1Hz Spin, & runDaemon wakePending Latch (E05 + H-1)
test('Gate 1 [idle-zero-io]: disarmed, hibernating, and <120K WARM chats write 0 bytes & sleep at Infinity (0 1Hz spin)', async (t) => {
  makeTmpEnv(t);
  const store = createStateStore({ file: statePath(), debounceMs: 50 });
  t.after(() => store.close());

  const now = Date.now();
  assert.equal(computeNextWakeMs({ state: store.state, config: DEFAULTS, now }), Infinity);
  assert.equal(fs.existsSync(statePath()), false, 'disarmed idle store must write 0 bytes to disk');

  arm(store.state);
  const hib = getConversation(store.state, 'hib-1');
  hib.state = 'HIBERNATING';
  assert.equal(computeNextWakeMs({ state: store.state, config: DEFAULTS, now }), Infinity);

  // H-1: <120K WARM chat with expired nextPingAt must sleep at Infinity, NEVER degrade into 1000ms busy-poll!
  const smallWarm = getConversation(store.state, 'small-warm-20k');
  Object.assign(smallWarm, {
    state: 'WARM',
    contextTokens: 20000,
    windowEndsAt: new Date(now + 40 * 60000).toISOString(),
    expiringAt: new Date(now - 5000).toISOString(),
    nextPingAt: new Date(now - 10000).toISOString(),
  });
  assert.equal(computeNextWakeMs({ state: store.state, config: DEFAULTS, now }), Infinity, '<120K WARM chat must sleep Infinity');

  // >=120K but <180K WARM chat with past expiringAt must wait until future nextPingAt (never 1000ms spin on past expiringAt)
  const midWarm = getConversation(store.state, 'mid-warm-150k');
  Object.assign(midWarm, {
    state: 'WARM',
    contextTokens: 150000,
    windowEndsAt: new Date(now + 45000).toISOString(),
    expiringAt: new Date(now - 15000).toISOString(),
    nextPingAt: new Date(now + 30000).toISOString(),
  });
  assert.ok(computeNextWakeMs({ state: store.state, config: DEFAULTS, now }) >= 29000);

  // E05: wake() arriving mid-runTick is latched via wakePending and never dropped
  let ticks = 0;
  let triggerWake = null;
  await runDaemon({
    ls: {},
    state: store.state,
    config: DEFAULTS,
    lockFile: path.join(dataDir(), 'ember.lock'),
    onWakeReady: (fn) => { triggerWake = fn; },
    shouldStop: () => ticks >= 2,
    runTick: async () => {
      ticks += 1;
      if (ticks === 1) triggerWake?.(); // arrives while runTick #1 is still in-flight!
      return { waitMs: Infinity };
    },
  });
  assert.equal(ticks, 2, 'wakePending latch must immediately trigger tick #2 without sleeping Infinity');

  // v5.2 Gate 1: 230K idle 10min NEVER steal-compacts; 310K or unknown lastTouch NEVER triggers last_hot_slot
  const idle230k = Object.assign(getConversation(store.state, 'idle-230k'), {
    state: 'WARM', status: 'CASCADE_RUN_STATUS_IDLE', contextTokens: 230000, ttlMs: 165000, pingIntervalMs: 140250,
    windowEndsAt: new Date(now + 35 * 60000).toISOString(), nextPingAt: new Date(now - 1000).toISOString(),
    settledAt: new Date(now - 10 * 60000).toISOString(), lastResponseAt: new Date(now - 10 * 60000).toISOString(),
    lastValidPingAt: new Date(now - 30000).toISOString(),
  });
  assert.equal(decide({ record: idle230k, config: DEFAULTS, nowMs: now }).action, 'ping', '230K idle 10min must keep warming, never steal-compact');

  const over310k = Object.assign(getConversation(store.state, 'over-310k'), {
    state: 'WARM', status: 'CASCADE_RUN_STATUS_IDLE', contextTokens: 310000, ttlMs: 165000, pingIntervalMs: 140250,
    windowEndsAt: new Date(now + 60000).toISOString(), nextPingAt: new Date(now - 1000).toISOString(),
    lastValidPingAt: new Date(now - 20000).toISOString(),
  });
  assert.notEqual(decide({ record: over310k, config: DEFAULTS, nowMs: now }).action, 'compact', '>=300K must never trigger last_hot_slot');

  const unknownHot310k = Object.assign(getConversation(store.state, 'unknown-hot-220k'), {
    state: 'WARM', status: 'CASCADE_RUN_STATUS_IDLE', contextTokens: 220000, ttlMs: 165000, pingIntervalMs: 140250,
    windowEndsAt: new Date(now + 60000).toISOString(), nextPingAt: new Date(now - 1000).toISOString(),
    lastValidPingAt: null, lastTouchAt: null, lastResponseAt: null, settledAt: null,
  });
  assert.notEqual(decide({ record: unknownHot310k, config: DEFAULTS, nowMs: now }).action, 'compact', 'unknown lastTouch must never trigger last_hot_slot');
});

// Gate 2: Zero-Disk Stop Hook IPC Settle Wakeup & Mode B Strict Relay Gates (E05 + E06 + H-4)
test('Gate 2 [armed-settle-to-warm-zero-poll]: Stop Hook wakes Sidecar via Named Pipe (0 disk writes) & Mode B rejects paused/cold/expired/stale-mtime', async (t) => {
  makeTmpEnv(t);
  const stopScript = path.join(ROOT, 'hooks', 'stop.mjs');
  const cid = 'settle-main-01';
  const artDir = path.join(process.env.ANCHOR_BRAIN_DIR, cid);
  writeTextAtomic(anchorFilePath(artDir), defaultAnchorTemplate({ title: 'Zero Poll Task' }));

  const settledEvents = [];
  const ipc = await startIpcServer({
    dir: dataDir(),
    onMessage: (msg) => {
      if (msg?.type === 'settled') {
        settledEvents.push(msg);
        upsertSessionsIndex({ cid: msg.cid, artifactDir: msg.artifactDir || artDir, workspace: 'D:\\ws\\proj' });
      }
      return { ok: true };
    },
  });
  t.after(() => ipc.close());

  // Normal Stop (no relay file): 0 relay files written, Sidecar woken via Pipe + sessions-index updated!
  await runHookAsync(stopScript, { conversationId: cid, artifactDirectoryPath: artDir, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0].cid, cid);
  assert.equal(settledEvents[0].fullyIdle, true);
  assert.equal(readSessionsIndex()[0]?.title, 'Zero Poll Task');

  // E06: Stop Hook rejects anchor.md older than armedAtMs - 50ms (no longer allows -1000ms stale writes)
  const rCid = 'relay-strict-01';
  const rArt = path.join(process.env.ANCHOR_BRAIN_DIR, rCid);
  writeTextAtomic(anchorFilePath(rArt), '---\ntitle: T\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- go\n');
  const oldMtime = Date.now() - 400;
  fs.utimesSync(anchorFilePath(rArt), oldMtime / 1000, oldMtime / 1000);
  armRelayListening(rCid, { armedAtMs: Date.now(), artifactDir: rArt, cycle: 0 });
  await runHookAsync(stopScript, { conversationId: rCid, artifactDirectoryPath: rArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  assert.equal(fs.existsSync(relayPath(rCid)), false, '400ms older anchor.md must be rejected by -50ms gate');

  // Fresh write passes, promotes ticket first, and strips next_action
  const armedAt = Date.now();
  armRelayListening(rCid, { armedAtMs: armedAt, artifactDir: rArt, cycle: 0, userTurnId: 4, thresholdTokens: 230000 });
  writeTextAtomic(anchorFilePath(rArt), '---\ntitle: T\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- go\n');
  await runHookAsync(stopScript, { conversationId: rCid, artifactDirectoryPath: rArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  assert.equal(readRelay(rCid)?.status, 'ready_to_compact');
  assert.equal(readAnchor(rArt, rCid).frontmatter.next_action, '');

  // Mode B execution rejects paused, cold-cache, and expired tickets
  const state = defaultState(armedAt);
  arm(state, armedAt);
  const rec = Object.assign(getConversation(state, rCid, armedAt), {
    scope: 'main', contextTokens: 245000, ttlMs: 165000, lastUserInputStepIndex: 4, lastCheckpointIdx: 0,
    lastTouchAt: new Date(armedAt - 10000).toISOString(), paused: true,
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  assert.equal((await executeRelayCompactAndResume({ ls: {}, state, record: rec, config: DEFAULTS, now: armedAt })).reason, 'conversation_paused');

  rec.paused = false;
  rec.lastTouchAt = new Date(armedAt - 5000).toISOString();
  rec.settledAt = rec.lastTouchAt;
  // Missing or listening-only ticket must NEVER synthesize a compacting ticket or compact!
  assert.equal((await executeRelayCompactAndResume({ ls: {}, state, record: rec, config: DEFAULTS, now: armedAt })).reason, 'missing_relay_ticket');
  armRelayListening(rCid, { armedAtMs: armedAt, expiresAtMs: armedAt + 180000, artifactDir: rArt, userTurnId: 4, checkpoint: 0 });
  assert.equal((await executeRelayCompactAndResume({ ls: {}, state, record: rec, config: DEFAULTS, now: armedAt })).reason, 'missing_relay_ticket');

  armRelayListening(rCid, { armedAtMs: armedAt, expiresAtMs: armedAt + 180000, artifactDir: rArt, userTurnId: 4, checkpoint: 0 });
  updateRelay(rCid, { status: 'ready_to_compact' });
  rec.lastTouchAt = new Date(armedAt - 600000).toISOString();
  rec.settledAt = rec.lastTouchAt;
  assert.equal((await executeRelayCompactAndResume({ ls: {}, state, record: rec, config: DEFAULTS, now: armedAt })).reason, 'cache_cold');

  rec.lastTouchAt = new Date(armedAt + 500000 - 5000).toISOString();
  armRelayListening(rCid, { armedAtMs: armedAt, expiresAtMs: armedAt + 180000, artifactDir: rArt, userTurnId: 4, checkpoint: 0 });
  updateRelay(rCid, { status: 'ready_to_compact' });
  assert.equal((await executeRelayCompactAndResume({ ls: {}, state, record: rec, config: DEFAULTS, now: armedAt + 500000 })).reason, 'relay_ticket_expired');

  // E06 / H-4 (2nd-round): hard 300K cache-cliff guard & post-compact ticket invalidation guard
  rec.contextTokens = 300000;
  rec.contextOverCacheLimit = false;
  rec.lastTouchAt = new Date(armedAt - 5000).toISOString();
  assert.equal(evaluateActiveWatermark({ state, record: rec, config: DEFAULTS })?.kind, 'silent_flush', '>=300K must degrade to silent_flush');
  assert.equal((await executeRelayCompactAndResume({ ls: {}, state, record: rec, config: DEFAULTS, now: armedAt })).reason, 'context_over_cache_limit');

  rec.contextTokens = 245000;
  rec.stepCount = 10;
  rec.relayWarnedCycle = null;
  let resumeSent = 0;
  let compactedMock = false;
  armRelayListening(rCid, { armedAtMs: armedAt, expiresAtMs: armedAt + 180000, artifactDir: rArt, userTurnId: 4, checkpoint: 0 });
  updateRelay(rCid, { status: 'ready_to_compact' });
  const invalidatedRes = await executeRelayCompactAndResume({
    ls: {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() { return { trajectorySummaries: { [rCid]: { stepCount: compactedMock ? 11 : 10, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 4 } } }; },
      async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
      async sendUserCascadeMessage(body) {
        if (body?.items?.[0]?.item?.slashCommand) {
          compactedMock = true;
          fs.rmSync(relayPath(rCid), { force: true }); // ticket invalidated mid-compact!
        } else resumeSent += 1;
      },
      async getTrajectorySteps(_id, offset) {
        return { steps: offset === 10 ? [{ type: STEP.CHECKPOINT, checkpoint: 'ok' }] : [...Array(10).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'ok' }] };
      },
    },
    state, record: rec, config: DEFAULTS, now: armedAt, audit: false,
  });
  assert.equal(invalidatedRes.reason, 'relay_ticket_invalidated');
  assert.equal(resumeSent, 0, 'must NEVER send relayContinueRequest if ticket was invalidated during runCompact');

  // v5.2 Gate 2A: Multi-tier non-inverting watermarks & jump-to-highest-tier
  const tierRec = Object.assign(getConversation(state, 'tier-cid', armedAt), {
    scope: 'main', state: 'ACTIVE', contextTokens: 165000, lastUserInputStepIndex: 1, lastCheckpointIdx: 0,
  });
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: DEFAULTS })?.tier, 'soft');
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: DEFAULTS }), null, 'deduped within same tier');
  tierRec.contextTokens = 185000;
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: DEFAULTS })?.tier, 'hot');
  tierRec.contextTokens = 235000;
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: DEFAULTS })?.tier, 'heavy');
  tierRec.contextTokens = 265000;
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: DEFAULTS })?.tier, 'cliff');
  tierRec.contextTokens = 305000;
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: DEFAULTS })?.kind, 'silent_flush');
  applyUserReturn({ state, record: tierRec, summary: { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 3, stepCount: 6 }, now: armedAt + 1000 });
  tierRec.contextTokens = 278000;
  assert.equal(evaluateActiveWatermark({ state, record: tierRec, config: { ...DEFAULTS, heavyCompactMinTokens: 275000 } })?.tier, 'heavy', 'heavy=275K has zero tier inversion');

  // v5.2 Gate 2B: >45s delayed 185K voluntary stage-boundary relay succeeds + old anchorSig replay rejected
  const vCid = 'voluntary-185k';
  const vArt = path.join(process.env.ANCHOR_BRAIN_DIR, vCid);
  const vBody = '---\ntitle: Voluntary Stage\nepoch: 2\nnext_action: relay\n---\n## 1. Goal\n- stage 2\n';
  writeTextAtomic(anchorFilePath(vArt), vBody);
  const delayedMtime = armedAt - 65000; // >45s old mtime must NOT be killed!
  fs.utimesSync(anchorFilePath(vArt), delayedMtime / 1000, delayedMtime / 1000);
  const vRec = Object.assign(getConversation(state, vCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 185000, ttlMs: 165000, stepCount: 12,
    lastUserInputStepIndex: 5, lastCheckpointIdx: 0, lastTouchAt: new Date(armedAt - 4000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  settledEvents.length = 0;
  await runHookAsync(stopScript, { conversationId: vCid, artifactDirectoryPath: vArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  const volMsg = settledEvents[settledEvents.length - 1];
  assert.equal(volMsg.voluntaryRelay, true);
  assert.ok(volMsg.anchorSig);
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: volMsg, now: armedAt }), true);
  assert.equal(readRelay(vCid)?.status, 'ready_to_compact');
  assert.equal(readRelay(vCid)?.voluntary, true);
  assert.equal(readAnchor(vArt, vCid).frontmatter.next_action, '');

  let volResumed = 0;
  let volCompacted = false;
  const volExec = await executeRelayCompactAndResume({
    ls: {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() { return { trajectorySummaries: { [vCid]: { stepCount: volCompacted ? 13 : 12, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 5 } } }; },
      async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
      async sendUserCascadeMessage(b) { if (b?.items?.[0]?.item?.slashCommand) volCompacted = true; else if (b?.items?.[0]?.text === RELAY_CONTINUE_TEXT) volResumed += 1; },
      async getTrajectorySteps(_id, offset) {
        return { steps: offset === 12 ? [{ type: STEP.CHECKPOINT, checkpoint: 'vol-ok' }] : [...Array(12).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'vol-ok' }] };
      },
    },
    state, record: vRec, config: DEFAULTS, now: armedAt, audit: false,
  });
  assert.equal(volExec.ok, true);
  assert.equal(volResumed, 1);

  // Replay of exact same anchor content (same anchorSig) must be rejected!
  writeTextAtomic(anchorFilePath(vArt), vBody);
  vRec.state = 'WARM'; vRec.contextTokens = 190000;
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: volMsg, now: armedAt + 1000 }), false, 'replayed anchorSig must be rejected');
  assert.equal(readRelay(vCid), null);

  // v5.2 Gate 2C: fullyIdle:false -> waiting -> (no new steps => ready) & (new steps => single relay_refresh) & cancel/new-input invalidates
  const wCid = 'waiting-subagent-01';
  const wArt = path.join(process.env.ANCHOR_BRAIN_DIR, wCid);
  writeTextAtomic(anchorFilePath(wArt), '---\ntitle: Wait Sub\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- subagent\n');
  const wRec = Object.assign(getConversation(state, wCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 195000, ttlMs: 165000, stepCount: 20,
    lastUserInputStepIndex: 6, lastCheckpointIdx: 0, lastTouchAt: new Date(armedAt - 3000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  settledEvents.length = 0;
  await runHookAsync(stopScript, { conversationId: wCid, artifactDirectoryPath: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: false });
  const waitMsg1 = settledEvents[settledEvents.length - 1];
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: waitMsg1, now: armedAt }), true);
  assert.equal(readRelay(wCid)?.status, 'waiting');
  assert.equal(readAnchor(wArt, wCid).frontmatter.next_action, 'relay', 'waiting must NOT strip next_action prematurely');

  // Subagent returned adding 3 new steps while anchorSig is unchanged -> emits single relay_refresh instead of compacting stale anchor!
  wRec.stepCount = 23;
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { ...waitMsg1, fullyIdle: true }, now: armedAt + 5000 }), true);
  assert.equal(readRelay(wCid)?.status, 'waiting');
  assert.equal(readRelay(wCid)?.refreshSent, true);
  const refreshNotice = consumeMailboxAtomic(wCid, { scope: 'main', rawInputText: 'wakeup' });
  assert.equal(refreshNotice?.kind, 'relay_refresh');
  // Second idle with still-unchanged anchorSig must NOT spam a duplicate relay_refresh
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { ...waitMsg1, fullyIdle: true }, now: armedAt + 6000 }), false);
  assert.equal(fs.existsSync(mailboxNoticePath(wCid)), false);

  // F02-a: while waiting + relay_refresh is pending, higher-tier watermark NEVER overwrites relay_refresh & armRelayListening NEVER downgrades waiting!
  wRec.contextTokens = 270000;
  writeMailbox(wCid, { kind: 'relay_refresh', cycle: 0, checkpoint: 0, systemMessage: '[EMBER RELAY REFRESH REQUIRED]' });
  assert.equal(evaluateActiveWatermark({ state, record: wRec, config: DEFAULTS }), null, 'active waiting ticket suppresses generic watermark');
  assert.equal(writeMailbox(wCid, { kind: 'relay_warn', tier: 'cliff', cycle: 0, checkpoint: 0, systemMessage: '[CLIFF]' }), false, 'relay_refresh cannot be overwritten by generic relay_warn');
  assert.equal(armRelayListening(wCid, { armedAtMs: armedAt + 6100, userTurnId: 6, checkpoint: 0 }), false, 'armRelayListening must NEVER downgrade waiting ticket');
  assert.equal(readRelay(wCid)?.status, 'waiting');
  assert.equal(readRelay(wCid)?.refreshSent, true);
  assert.equal(consumeMailboxAtomic(wCid, { scope: 'main', rawInputText: 'wakeup2' })?.kind, 'relay_refresh');

  // Once AI updates anchor.md with subagent findings (new anchorSig) -> promotes to ready_to_compact!
  const mergedDoc = '---\ntitle: Wait Sub\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- subagent merged\n';
  writeTextAtomic(anchorFilePath(wArt), mergedDoc);
  // F01-a: if anchor.md changed mid-queue (settled.anchorSig !== liveSig), Sidecar MUST refuse to silently sign the mutated file!
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: 'deadbeef0000' }, now: armedAt + 6500 }), false);
  assert.equal(readRelay(wCid)?.status, 'waiting');
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(mergedDoc) }, now: armedAt + 7000 }), true);
  assert.equal(readRelay(wCid)?.status, 'ready_to_compact');
  assert.equal(readAnchor(wArt, wCid).frontmatter.next_action, '');

  // Background finishes with ZERO new steps -> directly promotes waiting -> ready_to_compact; and cancel invalidates waiting
  const zeroDoc = '---\ntitle: Wait ZeroStep\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- bg zero step\n';
  writeTextAtomic(anchorFilePath(wArt), zeroDoc);
  await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: false, voluntaryRelay: true, anchorSig: sha12(zeroDoc) }, now: armedAt + 8000 });
  assert.equal(readRelay(wCid)?.status, 'waiting');
  await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(zeroDoc) }, now: armedAt + 9000 });
  assert.equal(readRelay(wCid)?.status, 'ready_to_compact', 'zero new steps promotes directly to ready_to_compact');

  const cancelDoc = '---\ntitle: Wait Cancel\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- cancel me\n';
  writeTextAtomic(anchorFilePath(wArt), cancelDoc);
  await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: false, voluntaryRelay: true, anchorSig: sha12(cancelDoc) }, now: armedAt + 10000 });
  assert.equal(readRelay(wCid)?.status, 'waiting');
  await runHookAsync(stopScript, { conversationId: wCid, artifactDirectoryPath: wArt, terminationReason: 'USER_CANCELLED', fullyIdle: false });
  const cancelMsg = settledEvents[settledEvents.length - 1];
  assert.equal(cancelMsg.cancelled, true);
  await handleSettledRelay({ state, config: DEFAULTS, settled: cancelMsg, now: armedAt + 11000 });
  assert.equal(readRelay(wCid), null, 'cancellation immediately invalidates waiting ticket');

  // F01-b & F01-c: cancelled sig, applyUserReturn leftover sig, and waiting-timeout sig can NEVER re-sign in later turns!
  writeTextAtomic(anchorFilePath(wArt), cancelDoc);
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(cancelDoc) }, now: armedAt + 12000 }), false, 'cancelled sig must remain banished');

  const turnLeakDoc = '---\ntitle: Leftover Turn\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- old turn intent\n';
  writeTextAtomic(anchorFilePath(wArt), turnLeakDoc);
  applyUserReturn({ state, record: wRec, summary: { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 30, stepCount: 31 }, now: armedAt + 13000 });
  assert.equal(readAnchor(wArt, wCid).frontmatter.next_action, '', 'applyUserReturn strips leftover next_action');
  writeTextAtomic(anchorFilePath(wArt), turnLeakDoc); // even if restored verbatim, sig is banished!
  wRec.state = 'WARM'; wRec.contextTokens = 195000; wRec.lastTouchAt = new Date(armedAt + 13000).toISOString();
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(turnLeakDoc) }, now: armedAt + 14000 }), false, 'old-turn sig must never re-sign after applyUserReturn');

  const timeoutDoc = '---\ntitle: Timeout Wait\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- wait expired\n';
  writeTextAtomic(anchorFilePath(wArt), timeoutDoc);
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: false, voluntaryRelay: true, anchorSig: sha12(timeoutDoc) }, now: armedAt + 15000 }), true);
  wRec.lastTouchAt = new Date(armedAt + 700000).toISOString();
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(timeoutDoc) }, now: armedAt + 700000 }), false, 'expired waiting ticket returns false');
  assert.equal(readRelay(wCid), null);
  writeTextAtomic(anchorFilePath(wArt), timeoutDoc);
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: wCid, artifactDir: wArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(timeoutDoc) }, now: armedAt + 701000 }), false, 'timed-out sig is permanently banished');

  // F02-b: handleSettledRelay updates lastTouchAt from just-completed turn tail so long (>TTL) turns are NOT misjudged cold!
  const freshTailCid = 'fresh-tail-hot';
  const freshTailArt = path.join(process.env.ANCHOR_BRAIN_DIR, freshTailCid);
  const freshTailDoc = '---\ntitle: Long Turn\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- long tool turn\n';
  writeTextAtomic(anchorFilePath(freshTailArt), freshTailDoc);
  const freshTailRec = Object.assign(getConversation(state, freshTailCid, armedAt), {
    scope: 'main', state: 'ACTIVE', contextTokens: 192000, ttlMs: 165000, stepCount: 10,
    lastUserInputStepIndex: 2, lastCheckpointIdx: 0,
    lastTouchAt: new Date(armedAt - 420000).toISOString(), // 7 min ago at turn start (> 165s TTL)!
    lastResponseAt: new Date(armedAt - 420000).toISOString(),
  });
  const freshTailOk = await handleSettledRelay({
    ls: {
      async getTrajectorySteps() {
        return { steps: [{ type: STEP.PLANNER_RESPONSE, metadata: { completedAt: new Date(armedAt - 1500).toISOString(), modelUsage: { inputTokens: '2000', cacheReadTokens: '190000' } } }] };
      },
    },
    state, config: DEFAULTS,
    settled: { cid: freshTailCid, artifactDir: freshTailArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(freshTailDoc) },
    now: armedAt,
  });
  assert.equal(freshTailOk, true, 'just-completed turn step timestamp must refresh lastTouchAt before hotness check');
  assert.equal(Date.parse(freshTailRec.lastTouchAt), armedAt - 1500);
  assert.equal(readRelay(freshTailCid)?.status, 'ready_to_compact');

  // F06: User speaking (or relay ticket invalidation) DURING captureHandoffSnapshot aborts BEFORE sending /compact!
  const snapRaceCid = 'snap-pre-send-race';
  const snapRaceRec = Object.assign(getConversation(state, snapRaceCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 220000, ttlMs: 165000, stepCount: 14,
    lastUserInputStepIndex: 7, lastCheckpointIdx: 0, lastTouchAt: new Date(armedAt - 2000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  let userSpokeMidSnap = false;
  let compactRpcSent = 0;
  const f06Res = await runCompact({
    ls: {
      async getAllCascadeTrajectories() {
        return { trajectorySummaries: { [snapRaceCid]: { stepCount: userSpokeMidSnap ? 16 : 14, status: userSpokeMidSnap ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: userSpokeMidSnap ? 15 : 7 } } };
      },
      async getCascadeTrajectory() { userSpokeMidSnap = true; return { trajectory: { steps: [] } }; },
      async getTrajectorySteps() { return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: '别压缩！' }] } }] }; },
      async sendUserCascadeMessage() { compactRpcSent += 1; },
    },
    state, record: snapRaceRec, config: DEFAULTS, now: armedAt, audit: false,
  });
  assert.equal(f06Res.reason, 'pre_flight_user_returned');
  assert.equal(compactRpcSent, 0, 'F06: must NEVER send /compact if user spoke during captureHandoffSnapshot');

  // v5.2 Gate 2D: CHECKPOINT arriving in same batch as human message aborts auto-Continue!
  const raceCid = 'same-batch-race';
  const raceRec = Object.assign(getConversation(state, raceCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 240000, ttlMs: 165000, stepCount: 15,
    lastUserInputStepIndex: 8, lastCheckpointIdx: 0, lastTouchAt: new Date(armedAt - 3000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  armRelayListening(raceCid, { armedAtMs: armedAt, expiresAtMs: armedAt + 180000, userTurnId: 8, checkpoint: 0, thresholdTokens: 230000 });
  updateRelay(raceCid, { status: 'ready_to_compact', stoppedAtMs: armedAt });
  let raceContinues = 0;
  const sameBatchRes = await executeRelayCompactAndResume({
    ls: {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() { return { trajectorySummaries: { [raceCid]: { stepCount: 15, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 8 } } }; },
      async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
      async sendUserCascadeMessage(b) { if (!b?.items?.[0]?.item?.slashCommand) raceContinues += 1; },
      async getTrajectorySteps() {
        return {
          steps: [
            { type: STEP.USER_INPUT, userInput: { items: compactItems() } },
            { type: STEP.CHECKPOINT, checkpoint: 'cp-race' },
            { type: STEP.USER_INPUT, userInput: { items: [{ text: '等一下，换个方案' }] } },
          ],
        };
      },
    },
    state, record: raceRec, config: DEFAULTS, now: armedAt, audit: false,
  });
  assert.equal(sameBatchRes.ok, false);
  assert.equal(sameBatchRes.reason, 'post_compact_external_activity');
  assert.equal(raceContinues, 0, 'must NEVER send auto-Continue when human spoke in same batch as CHECKPOINT');

  // F01-r2 (Production Path): Channel A duplicate Stop is idempotent on unexecuted `ready_to_compact` ticket,
  // allows `tick()` to compact+resume normally, and rejects subsequent new ticket forged from the consumed sig!
  const chADupCid = 'cha-dup-stop-01';
  const hookScript = path.join(ROOT, 'hooks', 'pre-invocation.mjs');
  const chADupArt = path.join(process.env.ANCHOR_BRAIN_DIR, chADupCid);
  const chADupRec = Object.assign(getConversation(state, chADupCid, armedAt), {
    scope: 'main', state: 'ACTIVE', status: 'CASCADE_RUN_STATUS_RUNNING',
    contextTokens: 245000, ttlMs: 165000, stepCount: 18,
    lastUserInputStepIndex: 9, lastCheckpointIdx: 0, lastTouchAt: new Date(armedAt - 2000).toISOString(),
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  assert.equal(evaluateActiveWatermark({ state, record: chADupRec, config: DEFAULTS })?.kind, 'relay_warn');
  await runHookAsync(hookScript, { conversationId: chADupCid, artifactDirectoryPath: chADupArt, invocationNum: 1, lastUserInput: '继续跑长任务' });
  assert.equal(readRelay(chADupCid)?.status, 'listening', 'PreInvocation armed Channel A listening ticket');
  const chADupDoc = '---\ntitle: Channel A Dup\nepoch: 3\nnext_action: relay\n---\n## 1. Goal\n- keep ticket alive\n';
  writeTextAtomic(anchorFilePath(chADupArt), chADupDoc);
  settledEvents.length = 0;
  await runHookAsync(stopScript, { conversationId: chADupCid, artifactDirectoryPath: chADupArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  const chASettled1 = settledEvents[settledEvents.length - 1];
  assert.equal(chASettled1.relayReady, true);
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: chASettled1, now: armedAt + 1000 }), true);
  assert.equal(readRelay(chADupCid)?.status, 'ready_to_compact');
  // Duplicate Stop #2 fires BEFORE tick claims the ticket -> must idempotently keep the ticket!
  await runHookAsync(stopScript, { conversationId: chADupCid, artifactDirectoryPath: chADupArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  const chASettled2 = settledEvents[settledEvents.length - 1];
  assert.equal(chASettled2.relayReady, true);
  const dupAck = await handleSettledRelay({ state, config: DEFAULTS, settled: chASettled2, now: armedAt + 1200 });
  assert.deepEqual(dupAck, { ok: true, idempotent: true }, 'duplicate Stop ACK must return { ok:true, idempotent:true }');
  assert.equal(readRelay(chADupCid)?.status, 'ready_to_compact', 'duplicate Stop must NEVER delete valid unexecuted ticket');
  let chACompacted = false; let chAResumed = 0;
  chADupRec.status = 'CASCADE_RUN_STATUS_IDLE'; chADupRec.state = 'WARM';
  const chATick = await tick({
    ls: {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() {
        return { trajectorySummaries: { [chADupCid]: { cascadeId: chADupCid, stepCount: chACompacted ? 19 : 18, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 9, lastUserInputTime: new Date(armedAt - 5000).toISOString() } } };
      },
      async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
      async sendUserCascadeMessage(b) { if (b?.items?.[0]?.item?.slashCommand) chACompacted = true; else if (b?.items?.[0]?.text === RELAY_CONTINUE_TEXT) chAResumed += 1; },
      async getTrajectorySteps(_id, off) { return { steps: off >= 18 ? [{ type: STEP.CHECKPOINT, checkpoint: 'cha-cp' }] : [...Array(18).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'cha-cp' }] }; },
    },
    state, config: DEFAULTS, now: armedAt + 1500, save: false, reload: false, audit: false,
  });
  assert.equal(chATick.ok, true);
  assert.equal(chAResumed, 1, 'tick() executed preserved Channel A ready_to_compact ticket');
  // Forging a brand-new Channel A ticket later with the already-consumed chADupDoc sig MUST be rejected!
  armRelayListening(chADupCid, { armedAtMs: armedAt + 5000, userTurnId: chADupRec.lastUserInputStepIndex, checkpoint: chADupRec.lastCheckpointIdx });
  writeTextAtomic(anchorFilePath(chADupArt), chADupDoc);
  await runHookAsync(stopScript, { conversationId: chADupCid, artifactDirectoryPath: chADupArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  const chAForged = settledEvents[settledEvents.length - 1];
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: chAForged, now: armedAt + 5500 }), false, 'new ticket reusing consumed sig must be rejected');
  assert.equal(readRelay(chADupCid), null);

  // F02-r2 (Production Path): Background tool/CHECKPOINT steps WITHOUT modelUsage must NEVER refresh lastTouchAt or sign cold ticket!
  const coldToolCid = 'cold-tool-only-01';
  const coldToolArt = path.join(process.env.ANCHOR_BRAIN_DIR, coldToolCid);
  const coldToolDoc = '---\ntitle: Cold Tool Only\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- must stay cold\n';
  writeTextAtomic(anchorFilePath(coldToolArt), coldToolDoc);
  const coldTouchIso = new Date(armedAt - 600000).toISOString(); // 10 min ago (>165s TTL)
  const coldToolRec = Object.assign(getConversation(state, coldToolCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 196000, ttlMs: 165000, stepCount: 11,
    lastUserInputStepIndex: 4, lastCheckpointIdx: 0, lastTouchAt: coldTouchIso, lastResponseAt: coldTouchIso,
  });
  await runHookAsync(stopScript, { conversationId: coldToolCid, artifactDirectoryPath: coldToolArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  const coldSettledMsg = settledEvents[settledEvents.length - 1];
  const coldSigned = await handleSettledRelay({
    ls: {
      async getTrajectorySteps() {
        return {
          steps: [
            { type: STEP.RUN_COMMAND, metadata: { completedAt: new Date(armedAt - 400).toISOString() }, runCommand: { output: 'bg done' } },
            { type: STEP.GENERIC, metadata: { createdAt: new Date(armedAt - 200).toISOString() } },
          ],
        };
      },
    },
    state, config: DEFAULTS, settled: coldSettledMsg, now: armedAt,
  });
  assert.equal(coldSigned, false, 'F02-r2: tool-only completion without modelUsage must NOT sign a cold relay ticket');
  assert.equal(coldToolRec.lastTouchAt, coldTouchIso, 'F02-r2: lastTouchAt must remain unchanged when no modelUsage exists');
  assert.equal(readRelay(coldToolCid), null);

  // F01-r3: Delayed Stop notification from old Ticket A must NEVER revoke newly seated Ticket B!
  const lateCid = 'late-stop-keep-b';
  const lateArt = path.join(process.env.ANCHOR_BRAIN_DIR, lateCid);
  const docA = '---\ntitle: Ticket A\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- old ticket A\n';
  const docB = '---\ntitle: Ticket B\nepoch: 2\nnext_action: relay\n---\n## 1. Goal\n- new ticket B\n';
  writeTextAtomic(anchorFilePath(lateArt), docB);
  const lateRec = Object.assign(getConversation(state, lateCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 198000, ttlMs: 165000, stepCount: 15,
    lastUserInputStepIndex: 7, lastCheckpointIdx: 0, lastTouchAt: new Date(armedAt - 1500).toISOString(),
  });
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: lateCid, artifactDir: lateArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(docB) }, now: armedAt + 2000 }), true);
  assert.equal(readRelay(lateCid)?.status, 'ready_to_compact');
  assert.equal(readRelay(lateCid)?.anchorSig, sha12(docB));
  // Delayed Stop from old Ticket A arrives with anchorSig=sha12(docA) -> ignored, Ticket B untouched!
  const staleRes = await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: lateCid, artifactDir: lateArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, relayReady: true, anchorSig: sha12(docA), armedAtMs: armedAt + 500 }, now: armedAt + 2100 });
  assert.deepEqual(staleRes, { ok: false, reason: 'stale_stop_ignored' });
  assert.equal(readRelay(lateCid)?.status, 'ready_to_compact', 'F01-r3: new Ticket B must remain intact');
  assert.equal(readRelay(lateCid)?.anchorSig, sha12(docB));
  assert.equal(lateRec.relayStatus, 'ready');

  // F02-r3: Cold session whose tail step is a CHECKPOINT carrying summarizer modelUsage must NOT refresh lastTouchAt or sign cold ticket!
  const coldCpCid = 'cold-checkpoint-usage-01';
  const coldCpArt = path.join(process.env.ANCHOR_BRAIN_DIR, coldCpCid);
  const coldCpDoc = '---\ntitle: Cold CP Usage\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- cp usage is not warm\n';
  writeTextAtomic(anchorFilePath(coldCpArt), coldCpDoc);
  const coldCpRec = Object.assign(getConversation(state, coldCpCid, armedAt), {
    scope: 'main', state: 'WARM', contextTokens: 192000, ttlMs: 165000, stepCount: 10,
    lastUserInputStepIndex: 3, lastCheckpointIdx: 9, lastTouchAt: coldTouchIso, lastResponseAt: coldTouchIso,
  });
  const coldCpRes = await handleSettledRelay({
    ls: {
      async getTrajectorySteps() {
        return {
          steps: [{
            type: STEP.CHECKPOINT, checkpoint: 'cp-with-usage',
            metadata: { completedAt: new Date(armedAt - 300).toISOString(), modelUsage: { inputTokens: '190000', cacheReadTokens: '0', outputTokens: '800' } },
          }],
        };
      },
    },
    state, config: DEFAULTS,
    settled: { cid: coldCpCid, artifactDir: coldCpArt, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(coldCpDoc) },
    now: armedAt,
  });
  assert.equal(coldCpRes, false, 'F02-r3: CHECKPOINT with modelUsage must NOT warm cold session or sign ticket');
  assert.equal(coldCpRec.lastTouchAt, coldTouchIso, 'F02-r3: lastTouchAt must remain untouched by CHECKPOINT usage');
  assert.equal(readRelay(coldCpCid), null);
});

// Gate 3: Template Dedup Budget & Same-Model PlannerConfig Refresh (E09)
test('Gate 3 [template-dedup-and-planner-refresh]: 68 conversations pack to <= 2 configs (<35 KB) & same-model thinkingLevel switch refreshes template', async (t) => {
  makeTmpEnv(t);
  const state = defaultState();
  const bigCfgA = { plannerConfig: { planModel: 'MODEL_NEON', thinkingLevel: 'HIGH', toolConfig: { pad: 'A'.repeat(9500) } } };
  const bigCfgB = { plannerConfig: { planModel: 'MODEL_CARBON', thinkingLevel: 'HIGH', toolConfig: { pad: 'B'.repeat(9500) } } };

  for (let i = 0; i < 68; i += 1) {
    const cid = `conv-${String(i).padStart(3, '0')}`;
    const rec = getConversation(state, cid);
    rec.state = i < 15 ? 'WARM' : 'HIBERNATING';
    rec.cascadeConfig = i % 2 === 0 ? bigCfgA : bigCfgB;
    rec.requestTemplate = { cascadeConfig: rec.cascadeConfig, clientType: 'DESKTOP', metadata: { v: '1' } };
  }
  state.viewCascadeId = 'conv-000';
  saveState(state);

  const rawBytes = fs.statSync(statePath()).size;
  const packed = packStateForDisk(state);
  assert.ok(Object.keys(packed.configs).length <= 2);
  assert.ok(rawBytes <= 30000, `expected <= 30 KB, got ${rawBytes} B`);

  // E09: Same model switching thinkingLevel HIGH -> LOW must discard old template everywhere!
  const oldTpl = { cascadeConfig: { plannerConfig: { planModel: 'MODEL_NEON', thinkingLevel: 'THINKING_LEVEL_HIGH' } }, clientType: 'DESKTOP' };
  const newCfg = { plannerConfig: { planModel: 'MODEL_NEON', thinkingLevel: 'THINKING_LEVEL_LOW' } };
  assert.equal(pingRequest({ cascadeId: 'c', config: DEFAULTS, cascadeConfig: newCfg, template: oldTpl }).cascadeConfig.plannerConfig.thinkingLevel, 'THINKING_LEVEL_LOW');
  assert.equal(compactRequest({ cascadeId: 'c', cascadeConfig: newCfg, template: oldTpl }).cascadeConfig.plannerConfig.thinkingLevel, 'THINKING_LEVEL_LOW');
  assert.equal(relayContinueRequest({ cascadeId: 'c', cascadeConfig: newCfg, template: oldTpl }).cascadeConfig.plannerConfig.thinkingLevel, 'THINKING_LEVEL_LOW');

  const r = getConversation(state, 'conv-000');
  r.stepCount = 2;
  r.requestTemplate = oldTpl;
  await refreshConversation({
    record: r,
    config: DEFAULTS,
    ls: { async getTrajectorySteps() { return { steps: [{ type: STEP.USER_INPUT, userInput: { userConfig: newCfg } }] }; } },
  });
  assert.equal(r.requestTemplate, null, 'refreshConversation must drop stale template on thinkingLevel change');
});

// Gate 4: CQRS Hot-Read Speed, Async Non-Blocking Audit Ring, & Dual-Window Isolation
test('Gate 4 [cqrs-hot-read-speed]: 1,000 pill snapshots + auditRing.tail run < 150ms (<1.2 KB) & async audit ring flushes off-thread', async (t) => {
  makeTmpEnv(t);
  const state = defaultState();
  arm(state);
  const rec = getConversation(state, 'hot-1');
  rec.state = 'WARM';
  rec.contextTokens = 185000;
  rec.windowEndsAt = new Date(Date.now() + 20 * 60000).toISOString();
  rec.nextPingAt = new Date(Date.now() + 120000).toISOString();

  const ringFile = path.join(dataDir(), 'ring-audit.jsonl');
  const ring = createAuditRing(ringFile, { maxEntries: 20 });
  ring.push({ at: new Date().toISOString(), type: 'ping', ok: true, hitRate: 0.99 });
  assert.equal(ring.tail(5).length, 1, 'ring buffer updates RAM immediately in 0ms');
  await ring.flush();
  assert.equal(readAuditTail(ringFile, 5).length, 1);

  const t0 = performance.now();
  let lastJson = '';
  for (let i = 0; i < 1000; i += 1) {
    lastJson = JSON.stringify(buildUiState({ state, config: DEFAULTS, audit: ring.tail(5), viewCascadeId: 'hot-1', mode: 'pill', rev: 5 }));
  }
  assert.ok(performance.now() - t0 < 150);
  assert.ok(Buffer.byteLength(lastJson, 'utf8') < 1200);
});

// Gate 5: Zero-Static-Import Hook, Ping/Subagent Shield, Dual-Slot Non-Overwrite & 5-Process Race (E01 + E03 + E07)
test('Gate 5 [hook-fastpath-safety-and-exactly-once]: pingText, /compact & subagents never consume dual-slot mailbox; runCompact preserves mechanical handoff; 5 racers inject once', async (t) => {
  makeTmpEnv(t);
  const hookScript = path.join(ROOT, 'hooks', 'pre-invocation.mjs');
  const stopScript = path.join(ROOT, 'hooks', 'stop.mjs');
  assert.equal((fs.readFileSync(hookScript, 'utf8').match(/^import\s+.*['"]\.\.\/src\//gm) ?? []).length, 0);
  assert.equal((fs.readFileSync(stopScript, 'utf8').match(/^import\s+.*['"]\.\.\/src\//gm) ?? []).length, 0);

  // E07: runCompact must NOT overwrite mechanical handoff in recovery mailbox during post-compact refreshConversation
  const state = defaultState();
  arm(state);
  const cid = 'compact-preserve-01';
  const rec = Object.assign(getConversation(state, cid), {
    scope: 'main', state: 'WARM', stepCount: 10, contextTokens: 240000,
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  const ls = {
    async getCascadeTrajectory() {
      return {
        numTotalSteps: 10,
        trajectory: {
          steps: [{ type: STEP.VIEW_FILE, viewFile: { absolutePathUri: 'file:///D:/ws/src/core.mjs', endLine: 80, numLines: 80 }, metadata: { createdAt: '2026-12-30T00:00:00Z' } }],
        },
      };
    },
    async sendUserCascadeMessage(b) { assert.deepEqual(b.items, compactItems()); },
    async getTrajectorySteps() { return { steps: [{ type: STEP.CHECKPOINT, checkpoint: 'summary' }] }; },
  };
  const cRes = await runCompact({ ls, state, record: rec, config: DEFAULTS, audit: false });
  assert.equal(cRes.ok, true);
  // Also write a notice envelope: must coexist in `.notice.json` without touching `.recovery.json`!
  writeMailbox(cid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: core]', userMarkdown: 'mounted' }, { pingText: DEFAULTS.pingText });
  assert.equal(fs.existsSync(mailboxRecoveryPath(cid)), true);
  assert.equal(fs.existsSync(mailboxNoticePath(cid)), true);

  // Feed pingText, /compact, and real subagent <SYSTEM_MESSAGE>...sender= -> neither slot is consumed!
  const subMsg = 'The following is a <SYSTEM_MESSAGE>...\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T01:00:00Z sender=dadb31a3-eae3-4de7-af9b-8e51099d84a9 content=hi\n</SYSTEM_MESSAGE>';
  for (const input of [
    { conversationId: cid, invocationNum: 0, lastUserInput: DEFAULTS.pingText },
    { conversationId: cid, invocationNum: 0, lastUserInput: '/compact' },
    { conversationId: cid, invocationNum: 0, lastUserInput: subMsg },
    { conversationId: cid, invocationNum: 4, lastUserInput: subMsg },
  ]) {
    const out = await runHookAsync(hookScript, input);
    assert.equal(out.stdout, '{}');
  }
  assert.equal(fs.existsSync(mailboxRecoveryPath(cid)), true);
  assert.equal(fs.existsSync(mailboxNoticePath(cid)), true);

  // 5 concurrent main Hook processes race -> strictly 1 winner gets BOTH mechanical handoff + mount notice!
  const stdin = JSON.stringify({ conversationId: cid, invocationNum: 0, lastUserInput: '继续开发' });
  const results = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [hookScript], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => resolve(out.trim()));
    child.stdin.end(stdin);
  })));
  const winners = results.filter((o) => o !== '{}');
  assert.equal(winners.length, 1, `expected strictly 1 winner, got ${winners.length}`);
  assert.match(winners[0], /src\/core\.mjs/);
  assert.match(winners[0], /MOUNTED TRACK: core/);
  assert.equal(fs.existsSync(mailboxRecoveryPath(cid)), false);
  assert.equal(fs.existsSync(mailboxNoticePath(cid)), false);

  // 2nd-round E01 + E03 + E07 + H-6 regressions:
  // (a) E01: config pingText updated AFTER envelope was written -> new pingText still rejected & put back safely!
  writeMailbox('cid-cfg-ping', { kind: 'recovery', scope: 'main', systemMessage: '[ember] handoff old', pingText: 'Old ping' });
  setConfig(state, { pingText: 'Rotated custom ping' });
  saveState(state);
  assert.equal(consumeMailboxAtomic('cid-cfg-ping', { scope: 'main', rawInputText: 'Rotated custom ping' }), null);
  assert.equal(consumeMailboxAtomic('cid-cfg-ping', { scope: 'main', rawInputText: 'real user msg' })?.systemMessage, '[ember] handoff old');

  // (b) E03: unscoped legacy mixed envelope without mechanicalSystemMessage must NEVER leak Anchor text to subagent!
  fs.writeFileSync(mailboxPath('cid-legacy-mix'), JSON.stringify({
    kind: 'recovery',
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nTOP SECRET GOAL\n===\n[ember] handoff src/a.js',
  }), 'utf8');
  assert.equal(consumeMailboxAtomic('cid-legacy-mix', { scope: 'subagent', allowNotice: false, rawInputText: 'go' }), null);
  assert.equal(fs.existsSync(mailboxPath('cid-legacy-mix')), true, 'rejected legacy mixed envelope stays put-back for main');

  // (c) H-6: commitHandoff + refreshConversation deduplicate on lastRecoveryCheckpointIdx (0 double recovery!)
  const dedupRec = getConversation(state, 'cid-dedup-cp');
  dedupRec.stepCount = 5;
  commitHandoff({ state, cascadeId: 'cid-dedup-cp', snapshot: { index: { files: [], commands: [] }, model: 'M', contextTokens: 10000, stepCount: 5 }, config: DEFAULTS, reason: 'manual-compact', armInjection: true, checkpointIdx: 5 });
  assert.equal(dedupRec.lastRecoveryCheckpointIdx, 5);
  assert.ok(consumeMailboxAtomic('cid-dedup-cp', { scope: 'main', rawInputText: 'first' }));
  await refreshConversation({
    record: dedupRec, config: DEFAULTS,
    ls: { async getTrajectorySteps() { return { steps: [...Array(5).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'cp5' }] }; } },
  });
  assert.equal(fs.existsSync(mailboxRecoveryPath('cid-dedup-cp')), false, 'same checkpointIdx=5 must NOT re-emit duplicate recovery');

  // (d) E07: stranded `.claimed` file + `.retry` marker survives EBUSY and is recovered end-to-end by PreInvocation hook!
  const strandedPath = `${mailboxRecoveryPath('cid-ebusy')}.999.1.1.claimed`;
  const retryPath = `${mailboxPath('cid-ebusy')}.retry`;
  fs.mkdirSync(path.dirname(strandedPath), { recursive: true });
  fs.writeFileSync(strandedPath, JSON.stringify({ kind: 'recovery', scope: 'main', systemMessage: '[ANCHOR] recovered after EBUSY' }), 'utf8');
  fs.writeFileSync(retryPath, '1', 'utf8');
  const retryOut = await runHookAsync(hookScript, { conversationId: 'cid-ebusy', invocationNum: 0, lastUserInput: 'continue' });
  assert.match(retryOut.stdout, /recovered after EBUSY/);
  assert.equal(fs.existsSync(retryPath), false, 'retry marker cleaned up once stranded claim is recovered');

  // (e) H-6: runCompact still publishes Anchor fallback recovery even if captureHandoffSnapshot throws!
  const fbCid = 'cid-snap-fail';
  const fbArt = path.join(process.env.ANCHOR_BRAIN_DIR, fbCid);
  writeTextAtomic(anchorFilePath(fbArt), defaultAnchorTemplate({ title: 'Fallback Anchor' }));
  const fbRec = Object.assign(getConversation(state, fbCid), { scope: 'main', state: 'WARM', stepCount: 6, contextTokens: 220000, cascadeConfig: { plannerConfig: { planModel: 'M' } } });
  const fbRes = await runCompact({
    ls: {
      async getCascadeTrajectory() { throw new Error('snapshot fetch failed'); },
      async sendUserCascadeMessage() {},
      async getTrajectorySteps() { return { steps: [{ type: STEP.CHECKPOINT, checkpoint: 'cp6' }] }; },
    },
    state, record: fbRec, config: DEFAULTS, audit: false,
  });
  assert.equal(fbRes.ok, true);
  assert.equal(fs.existsSync(mailboxRecoveryPath(fbCid)), true, 'snapshot failure must still publish Anchor fallback recovery');

  // v5.2 Gate 5A: `.notice.json` shared lock preserves `mount_sync` across watermark writes & `clearWatermarkNotice`
  const mSyncCid = 'cid-mount-preserve';
  writeMailbox(mSyncCid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: keep-me]', userMarkdown: '**[anchor]** #keep-me' });
  writeMailbox(mSyncCid, { kind: 'relay_warn', tier: 'heavy', cycle: 2, checkpoint: 2, systemMessage: '[EMBER REAL-TIME CONTEXT AWARENESS]' });
  clearWatermarkNotice(mSyncCid, { maxCheckpoint: 2 });
  assert.equal(fs.existsSync(mailboxNoticePath(mSyncCid)), true, 'clearWatermarkNotice must NOT delete co-resident mount_sync');
  writeMailbox(mSyncCid, { kind: 'relay_warn', tier: 'hot', cycle: 5, checkpoint: 5, systemMessage: '[POST-COMPACT NEW WATERMARK]' });
  clearWatermarkNotice(mSyncCid, { maxCheckpoint: 4 });
  const survivingNotice = consumeMailboxAtomic(mSyncCid, { scope: 'main', rawInputText: 'next turn' });
  assert.match(survivingNotice.systemMessage, /MOUNTED TRACK: keep-me/);
  assert.match(survivingNotice.systemMessage, /POST-COMPACT NEW WATERMARK/);
  assert.doesNotMatch(survivingNotice.systemMessage, /EMBER REAL-TIME CONTEXT AWARENESS]/);

  // v5.2 Gate 5B: Textless structured `/compact` step is ignored & Stale Anchor demotes old body while Fresh Anchor restores full body
  const tReal = Date.UTC(2026, 11, 30, 10, 0, 0);
  const structCompactStep = { type: STEP.USER_INPUT, userInput: { items: compactItems() }, metadata: { createdAt: new Date(tReal + 60000).toISOString() } };
  const realHumanStep = { type: STEP.USER_INPUT, userInput: { items: [{ text: '改用新架构方案 B' }] }, metadata: { createdAt: new Date(tReal).toISOString() } };
  assert.equal(isIgnoredUserStep(structCompactStep), true, 'structured textless /compact must be ignored');
  assert.equal(lastRealUserInputTimestamp([realHumanStep, structCompactStep]), tReal, '/compact must never pollute lastRealUserInputTimestamp');

  const staleCid = 'cid-stale-demote';
  const staleArt = path.join(process.env.ANCHOR_BRAIN_DIR, staleCid);
  createTrack('stale-survive-track', { description: 'Survives stale demotion' });
  writeTextAtomic(anchorFilePath(staleArt), [
    '---', 'title: Old Task', 'epoch: 4', 'tracks: [stale-survive-track]', '---',
    '## 1. Goal & Frozen Scope', '- OBSOLETE GOAL DO NOT INJECT',
    '## 5. Multi-AI Boundary & Next Step', '- OBSOLETE NEXT STEP HIJACK', '',
  ].join('\n'));
  mountTrackToSession({ cid: staleCid, artifactDir: staleArt, trackName: 'stale-survive-track', mode: 'ro' });
  const staleMtime = tReal - 30000; // 30s older than last real user turn!
  fs.utimesSync(anchorFilePath(staleArt), staleMtime / 1000, staleMtime / 1000);

  const staleEnv = buildRecoveryEnvelope({
    cid: staleCid, scope: 'main', artifactDir: staleArt,
    emberHandoffMsg: '[ember] handoff src/new.mjs (whole)', emberHandoffFiles: 1, lastRealTurnAtMs: tReal,
  });
  assert.equal(staleEnv.staleAnchorDemoted, true);
  assert.match(staleEnv.systemMessage, /ANCHOR STALE NOTICE/);
  assert.match(staleEnv.systemMessage, /MOUNTED TRACK \(READ-ONLY.*stale-survive-track/);
  assert.match(staleEnv.systemMessage, /src\/new\.mjs/);
  assert.doesNotMatch(staleEnv.systemMessage, /OBSOLETE NEXT STEP HIJACK/, 'stale Anchor body must NEVER hijack post-compact context');

  writeMailbox(staleCid, staleEnv);
  // Structured /compact items in PreInvocation must NOT consume recovery; first real user turn MUST consume it!
  assert.equal((await runHookAsync(hookScript, { conversationId: staleCid, invocationNum: 0, lastUserInput: compactItems() })).stdout, '{}');
  const staleHookOut = await runHookAsync(hookScript, { conversationId: staleCid, artifactDirectoryPath: staleArt, invocationNum: 0, lastUserInput: '请按刚才讨论继续' });
  assert.match(staleHookOut.stdout, /ANCHOR STALE NOTICE/);
  assert.doesNotMatch(staleHookOut.stdout, /OBSOLETE NEXT STEP HIJACK/);

  // Fresh Anchor (mtime >= lastRealTurnAtMs - 2000) restores full body as normal
  fs.utimesSync(anchorFilePath(staleArt), (tReal + 1000) / 1000, (tReal + 1000) / 1000);
  const freshEnv = buildRecoveryEnvelope({ cid: staleCid, scope: 'main', artifactDir: staleArt, lastRealTurnAtMs: tReal });
  assert.equal(freshEnv.staleAnchorDemoted, false);
  assert.match(freshEnv.systemMessage, /ANCHOR COMPACTION RECOVERY/);
  assert.match(freshEnv.systemMessage, /OBSOLETE GOAL DO NOT INJECT/);

  // F03-a: EBUSY on `.notice.json` must NEVER clobber existing `mount_sync` or advance `warnedTier`
  const ebusyNoticeCid = 'cid-f03-ebusy-notice';
  writeMailbox(ebusyNoticeCid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: survive-ebusy]', userMarkdown: '#survive-ebusy' });
  const ebusyRec = Object.assign(getConversation(state, ebusyNoticeCid), { scope: 'main', state: 'ACTIVE', contextTokens: 240000, lastUserInputStepIndex: 2, lastCheckpointIdx: 0 });
  const realReadFileSync = fs.readFileSync;
  const targetNoticeFile = path.resolve(mailboxNoticePath(ebusyNoticeCid));
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === targetNoticeFile) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    assert.equal(evaluateActiveWatermark({ state, record: ebusyRec, config: DEFAULTS }), null, 'EBUSY read must fail closed without overwriting');
    assert.equal(ebusyRec.warnedTier, null, 'warnedTier must NOT advance when writeMailbox returns false');
  } finally {
    fs.readFileSync = realReadFileSync;
  }
  assert.equal(evaluateActiveWatermark({ state, record: ebusyRec, config: DEFAULTS })?.tier, 'heavy', 'succeeds once EBUSY clears');
  const mergedAfterEbusy = consumeMailboxAtomic(ebusyNoticeCid, { scope: 'main', rawInputText: 'go' });
  assert.match(mergedAfterEbusy.systemMessage, /MOUNTED TRACK: survive-ebusy/);
  assert.match(mergedAfterEbusy.systemMessage, /EMBER REAL-TIME CONTEXT AWARENESS/);

  // F03-b: Unreadable `.claimed` during `clearWatermarkNotice` still rejects old `relay_warn` via `<cid>.wm-floor` while keeping `mount_sync`!
  const floorCid = 'cid-f03-claimed-floor';
  const claimedNotice = `${mailboxNoticePath(floorCid)}.888.1.1.claimed`;
  fs.writeFileSync(claimedNotice, JSON.stringify({
    kind: 'relay_warn', cid: floorCid, cycle: 3, checkpoint: 3,
    notices: [
      { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: survive-claimed]', userMarkdown: '#survive-claimed' },
      { kind: 'relay_warn', cycle: 3, checkpoint: 3, systemMessage: '[STALE PRE-COMPACT RELAY WARN]' },
    ],
  }), 'utf8');
  fs.writeFileSync(`${mailboxPath(floorCid)}.retry`, '1', 'utf8');
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === path.resolve(claimedNotice)) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    assert.equal(clearWatermarkNotice(floorCid, { maxCheckpoint: 3 }).ok, true);
    assert.equal(fs.existsSync(watermarkFloorPath(floorCid)), true);
    assert.equal(fs.existsSync(claimedNotice), true, 'unreadable .claimed must not be deleted with mount_sync inside');
  } finally {
    fs.readFileSync = realReadFileSync;
  }
  const floorHookOut = await runHookAsync(hookScript, { conversationId: floorCid, invocationNum: 1, lastUserInput: '继续' });
  assert.match(floorHookOut.stdout, /MOUNTED TRACK: survive-claimed/);
  assert.doesNotMatch(floorHookOut.stdout, /STALE PRE-COMPACT RELAY WARN/, 'wm-floor must filter stale watermark from unlocked .claimed');
  assert.equal(readRelay(floorCid), null, 'filtered stale relay_warn must NOT arm a listening relay ticket');

  // F04-a & F04-b: Snapshot newer pre-compact turn beats older RAM cache; native CHECKPOINT never uses post-compact turn to demote fresh Anchor!
  assert.equal(resolvePreCompactRealTurnMs({ preCp: null, cachedMs: tReal - 120000, cachedCp: -1, snapshotMs: tReal }), tReal, 'newer pre-compact snapshot turn must beat older RAM cache');
  const natCid = 'cid-f04-native-cp';
  const natArt = path.join(process.env.ANCHOR_BRAIN_DIR, natCid);
  writeTextAtomic(anchorFilePath(natArt), '---\ntitle: Fresh Before Native CP\nepoch: 3\n---\n## 1. Goal\n- KEEP THIS FRESH GOAL\n');
  fs.utimesSync(anchorFilePath(natArt), (tReal + 5000) / 1000, (tReal + 5000) / 1000); // fresh relative to tReal!
  const natRec = Object.assign(getConversation(state, natCid), {
    scope: 'main', stepCount: 12, lastCheckpointIdx: null,
    lastRealUserInputAtMs: tReal, lastRealUserInputCheckpoint: -1,
  });
  await refreshConversation({
    record: natRec, config: DEFAULTS,
    ls: {
      async getTrajectorySteps(_id, off = 0) {
        const all = [
          ...Array(10).fill({ type: STEP.GENERIC }),
          { type: STEP.CHECKPOINT, checkpoint: 'native-cp-10' },
          { type: STEP.USER_INPUT, userInput: { items: [{ text: '压缩后的新发言' }] }, metadata: { createdAt: new Date(tReal + 60000).toISOString() } },
        ];
        return { steps: all.slice(off) };
      },
    },
  });
  const natDelivered = consumeMailboxAtomic(natCid, { scope: 'main', rawInputText: 'next' });
  assert.equal(natDelivered?.staleAnchorDemoted, false, 'F04: post-checkpoint user turn must NEVER falsely demote fresh pre-compact Anchor');
  assert.match(natDelivered?.systemMessage ?? '', /KEEP THIS FRESH GOAL/);
  assert.equal(natRec.lastRealUserInputAtMs, tReal + 60000, 'post-checkpoint real turn recorded under new checkpoint generation');
  assert.equal(natRec.lastRealUserInputCheckpoint, 10);

  // F04-c: attachConversation must NOT fall back to unclassified summary.lastUserInputTime
  const unclassRec = await attachConversation({
    ls: { async getCascadeTrajectory() { return { numTotalSteps: 5, trajectory: { steps: [{ type: STEP.GENERIC }] } }; } },
    state, cascadeId: 'cid-unclassified-sum', config: DEFAULTS,
    summary: { cascadeId: 'cid-unclassified-sum', stepCount: 5, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 0, lastUserInputTime: new Date(tReal + 90000).toISOString() },
  });
  assert.equal(unclassRec.lastRealUserInputAtMs, null, 'unclassified summary.lastUserInputTime must stay neutral null');

  // F05: finalizeCompactionRecovery (manual compact path) delivers Anchor fallback when snapshot===null, and preserves retry on write failure
  const manCid = 'cid-f05-manual-nosnap';
  const manArt = path.join(process.env.ANCHOR_BRAIN_DIR, manCid);
  writeTextAtomic(anchorFilePath(manArt), '---\ntitle: Manual Compact Anchor\nepoch: 5\n---\n## 1. Goal\n- manual fallback ok\n');
  const manRec = Object.assign(getConversation(state, manCid), { scope: 'main', stepCount: 9 });
  // Simulate transient write failure by occupying recovery path as a directory -> lastRecoveryCheckpointIdx must stay null!
  fs.mkdirSync(mailboxRecoveryPath(manCid), { recursive: true });
  finalizeCompactionRecovery({ state, record: manRec, cascadeId: manCid, snapshot: null, config: DEFAULTS, reason: 'manual-compact', prevCp: null, cpAfter: 8 });
  assert.notEqual(manRec.lastRecoveryCheckpointIdx, 8, 'failed mailbox write must NOT mark checkpoint as delivered');
  fs.rmSync(mailboxRecoveryPath(manCid), { recursive: true, force: true });
  const manOk = finalizeCompactionRecovery({ state, record: manRec, cascadeId: manCid, snapshot: null, config: DEFAULTS, reason: 'manual-compact', prevCp: null, cpAfter: 8 });
  assert.equal(manOk.recoveryPublished, true);
  assert.equal(manRec.lastRecoveryCheckpointIdx, 8);
  assert.match(consumeMailboxAtomic(manCid, { scope: 'main', rawInputText: 'resume' })?.systemMessage ?? '', /manual fallback ok/);

  // F03-r2 (Production Path): (1) `.wm-floor` EBUSY during consumption preserves `relay_refresh` in `.claimed` + `.retry`
  // while delivering `mount_sync`, and delivers `relay_refresh` once EBUSY clears;
  // (2) `.wm-floor` write failure records `pendingWatermarkClearCp` and normal `refreshConversation` retries until persisted!
  const f03r2Cid = 'cid-f03-r2-floor-ebusy';
  const f03r2Art = path.join(process.env.ANCHOR_BRAIN_DIR, f03r2Cid);
  writeTextAtomic(anchorFilePath(f03r2Art), '---\ntitle: Wait Refresh Survive\nepoch: 1\nnext_action: relay\n---\n## 1. Goal\n- keep refresh\n');
  const f03r2Rec = Object.assign(getConversation(state, f03r2Cid), {
    scope: 'main', state: 'WARM', contextTokens: 195000, ttlMs: 165000, stepCount: 10,
    lastUserInputStepIndex: 3, lastCheckpointIdx: 1, lastTouchAt: new Date().toISOString(),
  });
  clearWatermarkNotice(f03r2Cid, { maxCheckpoint: 0 }); // creates `<cid>.wm-floor` with maxCheckpoint=0
  await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: f03r2Cid, artifactDir: f03r2Art, terminationReason: 'NO_TOOL_CALL', fullyIdle: false, voluntaryRelay: true, anchorSig: sha12(fs.readFileSync(anchorFilePath(f03r2Art), 'utf8')) } });
  f03r2Rec.stepCount = 13;
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: f03r2Cid, artifactDir: f03r2Art, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true, anchorSig: sha12(fs.readFileSync(anchorFilePath(f03r2Art), 'utf8')) } }), true);
  assert.equal(readRelay(f03r2Cid)?.refreshSent, true);
  writeMailbox(f03r2Cid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f03-fast]', userMarkdown: '#f03-fast' });
  const targetFloorFile = path.resolve(watermarkFloorPath(f03r2Cid));
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === targetFloorFile) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    const partial = consumeMailboxAtomic(f03r2Cid, { scope: 'main', rawInputText: 'first attempt' });
    assert.match(partial?.systemMessage ?? '', /MOUNTED TRACK: f03-fast/, 'non-watermark mount_sync delivered immediately');
    assert.doesNotMatch(partial?.systemMessage ?? '', /RELAY REFRESH/, 'watermark deferred while .wm-floor is EBUSY');
    assert.equal(fs.existsSync(`${mailboxPath(f03r2Cid)}.retry`), true, '.retry marker written for deferred relay_refresh');
  } finally {
    fs.readFileSync = realReadFileSync;
  }
  const f03r2Hook = await runHookAsync(hookScript, { conversationId: f03r2Cid, invocationNum: 1, lastUserInput: '汇总子代理结论' });
  assert.match(f03r2Hook.stdout, /RELAY REFRESH|刷新交棒|anchor\.md/i, 'deferred valid relay_refresh delivered once .wm-floor unlocks');
  assert.equal(fs.existsSync(`${mailboxPath(f03r2Cid)}.retry`), false);

  const f03RetryCid = 'cid-f03-r2-clear-retry';
  const f03Claimed = `${mailboxNoticePath(f03RetryCid)}.777.1.1.claimed`;
  fs.writeFileSync(f03Claimed, JSON.stringify({
    kind: 'relay_warn', cid: f03RetryCid, cycle: 2, checkpoint: 2,
    notices: [
      { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f03-retry-keep]', userMarkdown: '#f03-retry-keep' },
      { kind: 'relay_warn', cycle: 2, checkpoint: 2, systemMessage: '[OLD WARN MUST BE FILTERED AFTER RETRY]' },
    ],
  }), 'utf8');
  fs.writeFileSync(`${mailboxPath(f03RetryCid)}.retry`, '1', 'utf8');
  const f03RetryRec = Object.assign(getConversation(state, f03RetryCid), {
    scope: 'main', state: 'WARM', stepCount: 6, contextTokens: 210000, cascadeConfig: { plannerConfig: { planModel: 'M' } },
  });
  fs.mkdirSync(watermarkFloorPath(f03RetryCid), { recursive: true }); // force .wm-floor write failure!
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === path.resolve(f03Claimed)) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    await runCompact({
      ls: {
        async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
        async sendUserCascadeMessage() {},
        async getTrajectorySteps() { return { steps: [{ type: STEP.CHECKPOINT, checkpoint: 'cp6' }] }; },
      },
      state, record: f03RetryRec, config: DEFAULTS, audit: false,
    });
    assert.equal(f03RetryRec.pendingWatermarkClearCp, 5, 'failed .wm-floor persistence records pendingWatermarkClearCp');
  } finally {
    fs.readFileSync = realReadFileSync;
    fs.rmSync(watermarkFloorPath(f03RetryCid), { recursive: true, force: true });
  }
  await refreshConversation({
    record: f03RetryRec, config: DEFAULTS,
    ls: { async getTrajectorySteps() { return { steps: [...Array(6).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'cp6' }] }; } },
  });
  assert.equal(f03RetryRec.pendingWatermarkClearCp, null, 'refreshConversation automatically retries and clears pendingWatermarkClearCp');
  const f03RetryOut = await runHookAsync(hookScript, { conversationId: f03RetryCid, invocationNum: 1, lastUserInput: '继续' });
  assert.match(f03RetryOut.stdout, /MOUNTED TRACK: f03-retry-keep/);
  assert.doesNotMatch(f03RetryOut.stdout, /OLD WARN MUST BE FILTERED AFTER RETRY/);

  // F04-r2 (Production Path): (1) Historical earlier CHECKPOINT with `prevCp: null` never truncates newer pre-compact human turn;
  // (2) `<SYSTEM_MESSAGE>`-wrapped USER_INPUT never counts as human turn or falsely demotes a fresh Anchor!
  const f04HistCid = 'cid-f04-r2-multi-cp';
  const f04HistArt = path.join(process.env.ANCHOR_BRAIN_DIR, f04HistCid);
  writeTextAtomic(anchorFilePath(f04HistArt), '---\ntitle: Stale After Old CP\nepoch: 2\n---\n## 1. Goal\n- STALE AFTER STEP 2 CP\n');
  fs.utimesSync(anchorFilePath(f04HistArt), (tReal - 25000) / 1000, (tReal - 25000) / 1000); // older than step 5 human turn (tReal)!
  const f04HistRec = Object.assign(getConversation(state, f04HistCid), {
    scope: 'main', state: 'WARM', stepCount: 6, lastCheckpointIdx: null, contextTokens: 215000,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
  });
  const histSteps = [
    { type: STEP.GENERIC }, { type: STEP.GENERIC },
    { type: STEP.CHECKPOINT, checkpoint: 'historical-cp-2' },
    { type: STEP.GENERIC }, { type: STEP.GENERIC },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: '历史断点后的最新真人方向调整' }] }, metadata: { createdAt: new Date(tReal).toISOString() } },
  ];
  await runCompact({
    ls: {
      async getCascadeTrajectory() { return { numTotalSteps: 6, trajectory: { steps: histSteps } }; },
      async sendUserCascadeMessage() {},
      async getTrajectorySteps(_id, off = 0) { return { steps: [...histSteps, { type: STEP.CHECKPOINT, checkpoint: 'new-cp-6' }].slice(off) }; },
    },
    state, record: f04HistRec, config: DEFAULTS, audit: false,
  });
  const f04HistHook = await runHookAsync(hookScript, { conversationId: f04HistCid, artifactDirectoryPath: f04HistArt, invocationNum: 0, lastUserInput: '继续执行' });
  assert.match(f04HistHook.stdout, /ANCHOR STALE NOTICE/, 'F04-r2: historical CP at step 2 must NOT truncate step 5 human turn');
  assert.doesNotMatch(f04HistHook.stdout, /STALE AFTER STEP 2 CP/);

  const f04SysCid = 'cid-f04-r2-sysmsg';
  const f04SysArt = path.join(process.env.ANCHOR_BRAIN_DIR, f04SysCid);
  writeTextAtomic(anchorFilePath(f04SysArt), '---\ntitle: Fresh Despite System Wrapper\nepoch: 4\n---\n## 1. Goal\n- FRESH GOAL SURVIVES SYSTEM_MESSAGE\n');
  fs.utimesSync(anchorFilePath(f04SysArt), (tReal + 5000) / 1000, (tReal + 5000) / 1000);
  const f04SysRec = Object.assign(getConversation(state, f04SysCid), {
    scope: 'main', state: 'WARM', stepCount: 6, lastCheckpointIdx: 1, contextTokens: 215000,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
  });
  const sysSteps = [
    { type: STEP.GENERIC }, { type: STEP.CHECKPOINT, checkpoint: 'old-cp-1' },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: '真人确认方案' }] }, metadata: { createdAt: new Date(tReal).toISOString() } },
    { type: STEP.PLANNER_RESPONSE },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: '<SYSTEM_MESSAGE>\nbackground job exited 0\n</SYSTEM_MESSAGE>' }] }, metadata: { createdAt: new Date(tReal + 50000).toISOString() } },
    { type: STEP.USER_INPUT, userInput: { items: [{ text: 'The following is a <SYSTEM_MESSAGE> not sent by user.\n<SYSTEM_MESSAGE>\nwakeup\n</SYSTEM_MESSAGE>' }] }, metadata: { createdAt: new Date(tReal + 60000).toISOString() } },
  ];
  await runCompact({
    ls: {
      async getCascadeTrajectory() { return { numTotalSteps: 6, trajectory: { steps: sysSteps } }; },
      async sendUserCascadeMessage() {},
      async getTrajectorySteps(_id, off = 0) { return { steps: [...sysSteps, { type: STEP.CHECKPOINT, checkpoint: 'new-cp-6' }].slice(off) }; },
    },
    state, record: f04SysRec, config: DEFAULTS, audit: false,
  });
  const f04SysHook = await runHookAsync(hookScript, { conversationId: f04SysCid, artifactDirectoryPath: f04SysArt, invocationNum: 0, lastUserInput: '继续' });
  assert.match(f04SysHook.stdout, /FRESH GOAL SURVIVES SYSTEM_MESSAGE/, 'F04-r2: <SYSTEM_MESSAGE> USER_INPUT must never demote fresh Anchor');
  assert.doesNotMatch(f04SysHook.stdout, /ANCHOR STALE NOTICE/);

  // F05-r2 (Production Path): Recovery publish failure during `runCompact` (after `lastCheckpointIdx` advances)
  // is automatically retried & delivered by normal `refreshConversation` on the SAME checkpoint (`foundCp === cpIdx`)!
  const f05AutoCid = 'cid-f05-r2-auto-retry';
  const f05AutoArt = path.join(process.env.ANCHOR_BRAIN_DIR, f05AutoCid);
  writeTextAtomic(anchorFilePath(f05AutoArt), '---\ntitle: Auto Retry Recovery\nepoch: 6\n---\n## 1. Goal\n- RECOVERED ON SAME CHECKPOINT\n');
  const f05AutoRec = Object.assign(getConversation(state, f05AutoCid), {
    scope: 'main', state: 'WARM', stepCount: 4, contextTokens: 225000,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
  });
  const f05BaseSteps = [
    { type: STEP.VIEW_FILE, viewFile: { absolutePathUri: 'file:///D:/ws/src/f05-retry.mjs', endLine: 40, numLines: 40 }, metadata: { createdAt: '2026-12-30T00:00:00Z' } },
    { type: STEP.GENERIC }, { type: STEP.GENERIC }, { type: STEP.GENERIC },
  ];
  fs.mkdirSync(mailboxRecoveryPath(f05AutoCid), { recursive: true }); // block `.recovery.json` write during runCompact!
  await runCompact({
    ls: {
      async getCascadeTrajectory() { return { numTotalSteps: 4, trajectory: { steps: f05BaseSteps } }; },
      async sendUserCascadeMessage() {},
      async getTrajectorySteps(_id, off = 0) { return { steps: [...f05BaseSteps, { type: STEP.CHECKPOINT, checkpoint: 'cp-4' }].slice(off) }; },
    },
    state, record: f05AutoRec, config: DEFAULTS, audit: false,
  });
  assert.equal(f05AutoRec.lastCheckpointIdx, 4, 'lastCheckpointIdx already advanced to 4');
  assert.equal(f05AutoRec.lastRecoveryCheckpointIdx, null, 'recovery not marked delivered while blocked');
  assert.equal('pendingRecovery' in packStateForDisk(state).conversations[f05AutoCid], false, 'pendingRecovery snapshot never leaks to state.json');
  fs.rmSync(mailboxRecoveryPath(f05AutoCid), { recursive: true, force: true }); // unblock recovery path
  await refreshConversation({
    record: f05AutoRec, config: DEFAULTS,
    ls: { async getTrajectorySteps(_id, off = 0) { return { steps: [...f05BaseSteps, { type: STEP.CHECKPOINT, checkpoint: 'cp-4' }].slice(off) }; } },
  });
  assert.equal(f05AutoRec.lastRecoveryCheckpointIdx, 4, 'normal refreshConversation on same CP=4 auto-published recovery');
  const f05AutoHook = await runHookAsync(hookScript, { conversationId: f05AutoCid, artifactDirectoryPath: f05AutoArt, invocationNum: 0, lastUserInput: '继续开发' });
  assert.match(f05AutoHook.stdout, /RECOVERED ON SAME CHECKPOINT/);
  assert.match(f05AutoHook.stdout, /src\/f05-retry\.mjs/, 'preserved mechanical handoff snapshot also recovered on retry');

  // F03-r3: `.wm-floor` write fails (EBUSY) AND old `.claimed` is locked during compaction, then unlock happens and
  // `pre-invocation.mjs` runs BEFORE Sidecar's next tick/refreshConversation -> `.wm-fence.<cp>` / recovery checkpoint
  // immediately filters stale `relay_warn` while delivering `mount_sync`!
  const f03r3Cid = 'cid-f03-r3-hook-before-sidecar';
  const f03r3Art = path.join(process.env.ANCHOR_BRAIN_DIR, f03r3Cid);
  writeTextAtomic(anchorFilePath(f03r3Art), '---\ntitle: Fence Guard\nepoch: 3\n---\n## 1. Goal\n- fence blocks stale warn\n');
  clearWatermarkNotice(f03r3Cid, { maxCheckpoint: 0 }); // old `.wm-floor` on disk says maxCheckpoint=0!
  const f03r3Claimed = `${mailboxNoticePath(f03r3Cid)}.666.1.1.claimed`;
  fs.writeFileSync(f03r3Claimed, JSON.stringify({
    kind: 'relay_warn', cid: f03r3Cid, cycle: 2, checkpoint: 2,
    notices: [
      { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f03-r3-mount]', userMarkdown: '#f03-r3-mount' },
      { kind: 'relay_warn', cycle: 2, checkpoint: 2, systemMessage: '[STALE WARN BEFORE SIDECAR RETRY]' },
    ],
  }), 'utf8');
  fs.writeFileSync(`${mailboxPath(f03r3Cid)}.retry`, '1', 'utf8');
  const f03r3Rec = Object.assign(getConversation(state, f03r3Cid), {
    scope: 'main', state: 'WARM', stepCount: 5, contextTokens: 210000, cascadeConfig: { plannerConfig: { planModel: 'M' } },
  });
  const realRenameSync = fs.renameSync;
  const f03r3FloorResolved = path.resolve(watermarkFloorPath(f03r3Cid));
  fs.renameSync = (src, dst) => {
    if (typeof dst === 'string' && path.resolve(dst) === f03r3FloorResolved) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realRenameSync(src, dst);
  };
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === path.resolve(f03r3Claimed)) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    await runCompact({
      ls: {
        async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
        async sendUserCascadeMessage() {},
        async getTrajectorySteps() { return { steps: [{ type: STEP.CHECKPOINT, checkpoint: 'cp5' }] }; },
      },
      state, record: f03r3Rec, config: DEFAULTS, audit: false,
    });
    assert.equal(f03r3Rec.pendingWatermarkClearCp, 4);
    assert.equal(fs.existsSync(`${mailboxPath(f03r3Cid)}.wm-fence.4`), true, 'independent .wm-fence.4 written despite .wm-floor EBUSY');
  } finally {
    fs.renameSync = realRenameSync;
    fs.readFileSync = realReadFileSync;
  }
  // Unlock happened; run PreInvocation Hook IMMEDIATELY before Sidecar runs any retry tick!
  const f03r3HookOut = await runHookAsync(hookScript, { conversationId: f03r3Cid, artifactDirectoryPath: f03r3Art, invocationNum: 1, lastUserInput: '先于 Sidecar 发言' });
  assert.match(f03r3HookOut.stdout, /MOUNTED TRACK: f03-r3-mount/);
  assert.doesNotMatch(f03r3HookOut.stdout, /STALE WARN BEFORE SIDECAR RETRY/, 'F03-r3: .wm-fence + recovery checkpoint must block stale relay_warn before Sidecar retry');
  assert.equal(readRelay(f03r3Cid), null);
  // Subsequent Sidecar refresh consolidates `.wm-floor` and cleans up `.wm-fence.4`!
  await refreshConversation({
    record: f03r3Rec, config: DEFAULTS,
    ls: { async getTrajectorySteps() { return { steps: [...Array(5).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'cp5' }] }; } },
  });
  assert.equal(f03r3Rec.pendingWatermarkClearCp, null);
  assert.equal(fs.existsSync(`${mailboxPath(f03r3Cid)}.wm-fence.4`), false, 'consolidated .wm-floor prunes old .wm-fence.4');

  // F04-r3: When `snapshot.realTurns` contains a post-checkpoint turn and `snapshotMs` (`snapshot.lastRealTurnAtMs`)
  // carries that post-checkpoint timestamp, `confirmedCpIdx` truncation must NEVER let unindexed `snapshotMs` leak through!
  const f04r3Snap = {
    index: { files: [], commands: [] }, model: 'M', contextTokens: 50000, stepCount: 12,
    hasHistoricalCheckpoint: true,
    lastRealTurnAtMs: tReal + 90000, // untruncated post-compact turn timestamp!
    realTurns: [
      { index: 4, tsMs: tReal },
      { index: 11, tsMs: tReal + 90000 }, // post-checkpoint turn (>= confirmedCpIdx 9)
    ],
  };
  assert.equal(resolvePreCompactRealTurnMs({ preCp: 1, confirmedCpIdx: 9, stepCountBefore: 12, snapshot: f04r3Snap, snapshotMs: f04r3Snap.lastRealTurnAtMs }), tReal, 'F04-r3: untruncated snapshotMs must NOT beat realTurns truncated by confirmedCpIdx');
  const f04r3OnlyPost = { ...f04r3Snap, realTurns: [{ index: 11, tsMs: tReal + 90000 }] };
  assert.equal(resolvePreCompactRealTurnMs({ preCp: 1, confirmedCpIdx: 9, stepCountBefore: 12, snapshot: f04r3OnlyPost, snapshotMs: f04r3OnlyPost.lastRealTurnAtMs }), null, 'F04-r3: when no realTurns precede confirmedCpIdx, return neutral null');
  const f04r3Cid = 'cid-f04-r3-commit';
  const f04r3Art = path.join(process.env.ANCHOR_BRAIN_DIR, f04r3Cid);
  writeTextAtomic(anchorFilePath(f04r3Art), '---\ntitle: Fresh Anchor F04-r3\nepoch: 2\n---\n## 1. Goal\n- DO NOT DEMOTE BY SNAPSHOT_MS\n');
  fs.utimesSync(anchorFilePath(f04r3Art), (tReal + 5000) / 1000, (tReal + 5000) / 1000);
  finalizeCompactionRecovery({
    state, record: Object.assign(getConversation(state, f04r3Cid), { scope: 'main' }), cascadeId: f04r3Cid,
    snapshot: f04r3OnlyPost, config: DEFAULTS, reason: 'manual-compact', prevCp: 1, cpAfter: 9, lastRealTurnAtMs: null,
  });
  const f04r3Delivered = consumeMailboxAtomic(f04r3Cid, { scope: 'main', rawInputText: 'resume' });
  assert.equal(f04r3Delivered?.staleAnchorDemoted, false, 'F04-r3: commitHandoff must NOT fall back to untruncated snapshot.lastRealTurnAtMs');
  assert.match(f04r3Delivered?.systemMessage ?? '', /DO NOT DEMOTE BY SNAPSHOT_MS/);

  // F05-r3: Unconsumed CP1 `.recovery.json` on disk must NOT cause `refreshConversation` to falsely mark CP2 as delivered!
  const f05r3Cid = 'cid-f05-r3-cp1-cp2';
  const f05r3Art = path.join(process.env.ANCHOR_BRAIN_DIR, f05r3Cid);
  writeTextAtomic(anchorFilePath(f05r3Art), '---\ntitle: CP1 Anchor\nepoch: 1\n---\n## 1. Goal\n- CP1 OLD GOAL\n');
  const f05r3Rec = Object.assign(getConversation(state, f05r3Cid), { scope: 'main', stepCount: 5 });
  finalizeCompactionRecovery({ state, record: f05r3Rec, cascadeId: f05r3Cid, snapshot: null, config: DEFAULTS, reason: 'pre-compact', prevCp: null, cpAfter: 4 });
  assert.equal(f05r3Rec.lastRecoveryCheckpointIdx, 4);
  assert.equal(JSON.parse(fs.readFileSync(mailboxRecoveryPath(f05r3Cid), 'utf8')).checkpoint, 4);
  // Before CP1 `.recovery.json` is consumed, Anchor updates to Epoch 2 and native CP2 lands at index 9!
  writeTextAtomic(anchorFilePath(f05r3Art), '---\ntitle: CP2 Anchor\nepoch: 2\n---\n## 1. Goal\n- CP2 LATEST GOAL\n');
  f05r3Rec.stepCount = 10;
  await refreshConversation({
    record: f05r3Rec, config: DEFAULTS,
    ls: {
      async getTrajectorySteps(_id, off = 0) {
        const all = [...Array(4).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'cp1' }, ...Array(4).fill({ type: STEP.GENERIC }), { type: STEP.CHECKPOINT, checkpoint: 'cp2' }];
        return { steps: all.slice(off) };
      },
    },
  });
  assert.equal(f05r3Rec.lastRecoveryCheckpointIdx, 9);
  const cp2Disk = JSON.parse(fs.readFileSync(mailboxRecoveryPath(f05r3Cid), 'utf8'));
  assert.equal(cp2Disk.checkpoint, 9, 'F05-r3: CP2 must overwrite unconsumed CP1 .recovery.json with checkpoint=9');
  const cp2Hook = await runHookAsync(hookScript, { conversationId: f05r3Cid, artifactDirectoryPath: f05r3Art, invocationNum: 0, lastUserInput: '继续' });
  assert.match(cp2Hook.stdout, /CP2 LATEST GOAL/);
  assert.doesNotMatch(cp2Hook.stdout, /CP1 OLD GOAL/);

  // F03-r4: `.wm-fence.<cp>` MUST be published BEFORE acquiring `withConsumerLock`, so even if `.lock` is held and
  // `clearWatermarkNotice` times out on the lock, `pre-invocation.mjs` running right after unlock still rejects stale `relay_warn`!
  const f03r4Cid = 'cid-f03-r4-lock-timeout-fence';
  writeMailbox(f03r4Cid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f03-r4-survive]', userMarkdown: '#f03-r4-survive' });
  writeMailbox(f03r4Cid, { kind: 'relay_warn', tier: 'heavy', cycle: 3, checkpoint: 3, systemMessage: '[STALE WARN UNDER LOCK TIMEOUT]' });
  const consumerLockFile = `${mailboxPath(f03r4Cid)}.lock`;
  fs.writeFileSync(consumerLockFile, 'held', 'utf8');
  try {
    const clearTimedOut = clearWatermarkNotice(f03r4Cid, { maxCheckpoint: 3 });
    assert.equal(clearTimedOut.ok, false, 'lock timeout returns ok:false so Sidecar retains retry');
    assert.equal(fs.existsSync(`${mailboxPath(f03r4Cid)}.wm-fence.3`), true, 'F03-r4: .wm-fence.3 published BEFORE lock acquisition');
  } finally {
    fs.rmSync(consumerLockFile, { force: true });
  }
  const f03r4Hook = await runHookAsync(hookScript, { conversationId: f03r4Cid, invocationNum: 1, lastUserInput: '锁释放后抢先发言' });
  assert.match(f03r4Hook.stdout, /MOUNTED TRACK: f03-r4-survive/);
  assert.doesNotMatch(f03r4Hook.stdout, /STALE WARN UNDER LOCK TIMEOUT/, 'F03-r4: pre-lock .wm-fence.3 blocks stale relay_warn');
  assert.equal(readRelay(f03r4Cid), null);

  // F05-r4: When a stranded CP1 `.recovery.json.*.claimed` (with `.retry`) coexists with a newer CP2 `.recovery.json`,
  // `pre-invocation.mjs` injects ONLY CP2 (cleaning up stranded CP1) and uses CP2's checkpoint to filter stale watermarks!
  const f05r4Cid = 'cid-f05-r4-dedup-recovery';
  const strandedCp1 = `${mailboxRecoveryPath(f05r4Cid)}.555.1.1.claimed`;
  fs.mkdirSync(path.dirname(strandedCp1), { recursive: true });
  fs.writeFileSync(strandedCp1, JSON.stringify({
    kind: 'recovery', scope: 'main', checkpoint: 3, writtenAtMs: 1000,
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nCP1 STALE RECOVERY BODY MUST NOT INJECT',
  }), 'utf8');
  fs.writeFileSync(`${mailboxPath(f05r4Cid)}.retry`, '1', 'utf8');
  writeMailbox(f05r4Cid, {
    kind: 'recovery', scope: 'main', checkpoint: 8,
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nCP2 WINNING RECOVERY BODY',
  });
  writeMailbox(f05r4Cid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f05-r4-mount]', userMarkdown: '#f05-r4-mount' });
  writeMailbox(f05r4Cid, { kind: 'relay_warn', tier: 'hot', cycle: 6, checkpoint: 6, systemMessage: '[WARN BETWEEN CP1 AND CP2 MUST BE FILTERED]' });
  const f05r4Hook = await runHookAsync(hookScript, { conversationId: f05r4Cid, invocationNum: 0, lastUserInput: '继续执行 CP2' });
  assert.match(f05r4Hook.stdout, /CP2 WINNING RECOVERY BODY/);
  assert.doesNotMatch(f05r4Hook.stdout, /CP1 STALE RECOVERY BODY MUST NOT INJECT/, 'F05-r4: stranded CP1 must NEVER co-inject alongside CP2');
  assert.match(f05r4Hook.stdout, /MOUNTED TRACK: f05-r4-mount/);
  assert.doesNotMatch(f05r4Hook.stdout, /WARN BETWEEN CP1 AND CP2 MUST BE FILTERED/, 'F05-r4: winning CP2 checkpoint=8 filters checkpoint=6 watermark');
  assert.equal(fs.existsSync(strandedCp1), false, 'stranded CP1 .claimed file cleaned up');
  assert.equal(fs.existsSync(`${mailboxPath(f05r4Cid)}.retry`), false, '.retry marker cleaned up');

  // F05-r5: (1) EBUSY-locked CP1 `.recovery.json.*.claimed` survives Turn 1 while CP2 delivers & persists `<cid>.rec-floor=8`,
  // then on Turn 2 once EBUSY clears, `.rec-floor` discards CP1 and cleans up `.claimed` + `.retry` (0 resurrection!);
  // (2) `.rec-floor` read/write failure defers delivery without losing the winning recovery envelope!
  const f05r5Cid = 'cid-f05-r5-rec-floor';
  const ebusyCp1 = `${mailboxRecoveryPath(f05r5Cid)}.444.1.1.claimed`;
  fs.mkdirSync(path.dirname(ebusyCp1), { recursive: true });
  fs.writeFileSync(ebusyCp1, JSON.stringify({
    kind: 'recovery', scope: 'main', checkpoint: 3, writtenAtMs: 1000,
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nCP1 RESURRECTION MUST BE BLOCKED BY REC-FLOOR',
  }), 'utf8');
  fs.writeFileSync(`${mailboxPath(f05r5Cid)}.retry`, '1', 'utf8');
  writeMailbox(f05r5Cid, {
    kind: 'recovery', scope: 'main', checkpoint: 8,
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nCP2 DELIVERED IN TURN 1',
  });
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === path.resolve(ebusyCp1)) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    const t1Env = consumeMailboxAtomic(f05r5Cid, { scope: 'main', rawInputText: 'turn 1' });
    assert.match(t1Env?.systemMessage ?? '', /CP2 DELIVERED IN TURN 1/);
    assert.equal(JSON.parse(realReadFileSync(recoveryFloorPath(f05r5Cid), 'utf8')).maxCheckpoint, 8, '.rec-floor=8 persisted on Turn 1');
    assert.equal(fs.existsSync(ebusyCp1), true, 'EBUSY CP1 .claimed still on disk awaiting unlock');
  } finally {
    fs.readFileSync = realReadFileSync;
  }
  // Turn 2: EBUSY on CP1 clears -> real PreInvocation Hook must discard CP1 via `.rec-floor` and clean up!
  const t2Hook = await runHookAsync(hookScript, { conversationId: f05r5Cid, invocationNum: 0, lastUserInput: 'turn 2 after unlock' });
  assert.equal(t2Hook.stdout, '{}', 'F05-r5: unlocked older CP1 must NEVER resurrect after CP2 persisted .rec-floor=8');
  assert.equal(fs.existsSync(ebusyCp1), false, 'discarded CP1 .claimed removed');
  assert.equal(fs.existsSync(`${mailboxPath(f05r5Cid)}.retry`), false, '.retry cleaned up');

  // Sub-case: `.rec-floor` write failure preserves winning CP3 (`checkpoint: 11`) in `.claimed` + `.retry`, and delivers once unlocked!
  writeMailbox(f05r5Cid, {
    kind: 'recovery', scope: 'main', checkpoint: 11,
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nCP3 SURVIVES REC-FLOOR WRITE FAILURE',
  });
  const recFloorResolved = path.resolve(recoveryFloorPath(f05r5Cid));
  fs.renameSync = (src, dst) => {
    if (typeof dst === 'string' && path.resolve(dst) === recFloorResolved) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realRenameSync(src, dst);
  };
  try {
    assert.equal(consumeMailboxAtomic(f05r5Cid, { scope: 'main', rawInputText: 'blocked floor write' }), null, 'deferred when .rec-floor cannot be persisted');
    assert.equal(fs.existsSync(`${mailboxPath(f05r5Cid)}.retry`), true, 'winning CP3 preserved in .claimed + .retry');
  } finally {
    fs.renameSync = realRenameSync;
  }
  const t3Hook = await runHookAsync(hookScript, { conversationId: f05r5Cid, invocationNum: 0, lastUserInput: 'turn 3 floor write unlocked' });
  assert.match(t3Hook.stdout, /CP3 SURVIVES REC-FLOOR WRITE FAILURE/, 'F05-r5: deferred CP3 delivered cleanly once .rec-floor unlocks');
  assert.equal(JSON.parse(fs.readFileSync(recoveryFloorPath(f05r5Cid), 'utf8')).maxCheckpoint, 11);
  assert.equal(fs.existsSync(`${mailboxPath(f05r5Cid)}.retry`), false);

  // F05-r6: `(epoch, checkpoint)` lexicographic generation tuple across verified trajectory rollback/fork!
  // 1) Deliver (epoch:0, checkpoint:11) -> `.rec-floor = (0, 11)`, while an EBUSY-stranded `(0, 11)` `.claimed` remains on disk;
  // 2) Simulate verified user trajectory rollback (`tick` sees stepCount shrink 15 -> 5 -> `record.recoveryEpoch` bumps 0 -> 1);
  // 3) New compaction on forked branch publishes `(epoch:1, checkpoint:6)` (< 11!) -> real `pre-invocation.mjs` delivers CP6 and updates `.rec-floor = (1, 6)`;
  // 4) Unlock old branch `(0, 11)` `.claimed` -> real `pre-invocation.mjs` discards `(0, 11)` (`cmpGen((0,11),(1,6)) < 0`);
  // 5) Without rollback, a smaller same-epoch `(1, 4)` envelope is still rejected (`cmpGen((1,4),(1,6)) < 0`)!
  const f05r6Cid = 'cid-f05-r6-rollback-epoch';
  const f05r6Art = path.join(process.env.ANCHOR_BRAIN_DIR, f05r6Cid);
  writeTextAtomic(anchorFilePath(f05r6Art), '---\ntitle: Pre-Rollback\nepoch: 1\n---\n## 1. Goal\n- OLD BRANCH CP11\n');
  const f05r6Rec = Object.assign(getConversation(state, f05r6Cid), {
    scope: 'main', state: 'WARM', status: 'CASCADE_RUN_STATUS_IDLE',
    stepCount: 15, lastUserInputStepIndex: 10, contextTokens: 210000,
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  finalizeCompactionRecovery({ state, record: f05r6Rec, cascadeId: f05r6Cid, snapshot: null, config: DEFAULTS, reason: 'pre-compact', prevCp: null, cpAfter: 11 });
  assert.match((await runHookAsync(hookScript, { conversationId: f05r6Cid, artifactDirectoryPath: f05r6Art, invocationNum: 0, lastUserInput: '压缩后首轮' })).stdout, /OLD BRANCH CP11/);
  assert.deepEqual(JSON.parse(fs.readFileSync(recoveryFloorPath(f05r6Cid), 'utf8')), { cid: f05r6Cid, epoch: 0, maxCheckpoint: 11 });

  // Plant a stranded old-branch (epoch:0, checkpoint:11) `.claimed` locked by EBUSY
  const oldBranchClaimed = `${mailboxRecoveryPath(f05r6Cid)}.333.1.1.claimed`;
  fs.writeFileSync(oldBranchClaimed, JSON.stringify({
    kind: 'recovery', scope: 'main', epoch: 0, checkpoint: 11, writtenAtMs: 1000,
    systemMessage: '[ANCHOR COMPACTION RECOVERY]\nOLD FORK (0,11) MUST NOT RESURRECT',
  }), 'utf8');
  fs.writeFileSync(`${mailboxPath(f05r6Cid)}.retry`, '1', 'utf8');

  // Verified trajectory rollback: user reverted conversation from stepCount=15 (userIdx=10) back to stepCount=5 (userIdx=3)!
  await tick({
    ls: {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() {
        return { trajectorySummaries: { [f05r6Cid]: { cascadeId: f05r6Cid, stepCount: 5, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 3, lastUserInputTime: new Date().toISOString() } } };
      },
      async getTrajectorySteps() { return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: '回滚后新分支' }] } }] }; },
    },
    state, config: DEFAULTS, save: false, reload: false, audit: false,
  });
  assert.equal(f05r6Rec.recoveryEpoch, 1, 'verified trajectory rollback increments recoveryEpoch to 1');
  assert.equal(f05r6Rec.lastCheckpointIdx, null, 'checkpoint past rolled-back stepCount is cleared');

  // New compaction on rolled-back branch lands at checkpoint=6 (< 11, but epoch=1 > 0!)
  writeTextAtomic(anchorFilePath(f05r6Art), '---\ntitle: Post-Rollback Fork\nepoch: 2\n---\n## 1. Goal\n- NEW FORK (1,6) DELIVERED\n');
  finalizeCompactionRecovery({ state, record: f05r6Rec, cascadeId: f05r6Cid, snapshot: null, config: DEFAULTS, reason: 'pre-compact', prevCp: null, cpAfter: 6 });
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && path.resolve(f) === path.resolve(oldBranchClaimed)) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return realReadFileSync(f, ...rest);
  };
  try {
    const forkHook = await runHookAsync(hookScript, { conversationId: f05r6Cid, artifactDirectoryPath: f05r6Art, invocationNum: 0, lastUserInput: '新分支压缩后继续' });
    assert.match(forkHook.stdout, /NEW FORK \(1,6\) DELIVERED/, 'F05-r6: (1, 6) beats old-epoch .rec-floor (0, 11)');
    assert.deepEqual(JSON.parse(realReadFileSync(recoveryFloorPath(f05r6Cid), 'utf8')), { cid: f05r6Cid, epoch: 1, maxCheckpoint: 6 });
  } finally {
    fs.readFileSync = realReadFileSync;
  }

  // Unlock old-branch `(0, 11)` `.claimed` -> must be discarded (< (1, 6))!
  const unlockOldFork = await runHookAsync(hookScript, { conversationId: f05r6Cid, artifactDirectoryPath: f05r6Art, invocationNum: 0, lastUserInput: '解锁后发言' });
  assert.equal(unlockOldFork.stdout, '{}', 'F05-r6: unlocked old-branch (0, 11) discarded after .rec-floor=(1, 6)');
  assert.equal(fs.existsSync(oldBranchClaimed), false);

  // Without a verified rollback, a smaller checkpoint `(1, 4)` in the same epoch=1 is STILL rejected!
  writeMailbox(f05r6Cid, { kind: 'recovery', scope: 'main', epoch: 1, checkpoint: 4, systemMessage: '[ANCHOR COMPACTION RECOVERY]\nSAME EPOCH SMALLER CP4 MUST BE REJECTED' });
  assert.equal((await runHookAsync(hookScript, { conversationId: f05r6Cid, invocationNum: 0, lastUserInput: '同代次倒退测试' })).stdout, '{}', 'F05-r6: smaller checkpoint without verified epoch bump is rejected');

  // F05-r7: When `bumpRecoveryEpoch` increments `record.recoveryEpoch` -> 1, BEFORE ANY new compaction occurs on the new branch,
  // it immediately publishes a cross-process `(1, -1)` floor / `.epoch-fence.1`, blocking unconsumed `(0, 13)` recovery & `(0, 13)`
  // watermark while preserving `mount_sync` and allowing new-branch `(1, 0)` envelopes (even if `.lock` was held during rollback)!
  const f05r7Cid = 'cid-f05-r7-immediate-epoch-fence';
  const f05r7Art = path.join(process.env.ANCHOR_BRAIN_DIR, f05r7Cid);
  writeTextAtomic(anchorFilePath(f05r7Art), '---\ntitle: Pre-Rollback Pending\nepoch: 1\n---\n## 1. Goal\n- STALE UNCONSUMED (0,13) RECOVERY\n');
  const f05r7Rec = Object.assign(getConversation(state, f05r7Cid), {
    scope: 'main', state: 'WARM', status: 'CASCADE_RUN_STATUS_IDLE',
    stepCount: 16, lastUserInputStepIndex: 12, contextTokens: 240000,
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  finalizeCompactionRecovery({ state, record: f05r7Rec, cascadeId: f05r7Cid, snapshot: null, config: DEFAULTS, reason: 'pre-compact', prevCp: null, cpAfter: 13 });
  writeMailbox(f05r7Cid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f05-r7-keep]', userMarkdown: '#f05-r7-keep' });
  writeMailbox(f05r7Cid, { kind: 'relay_warn', tier: 'heavy', epoch: 0, cycle: 13, checkpoint: 13, systemMessage: '[STALE (0,13) WATERMARK]' });

  // Hold consumer `.lock` during rollback `tick()` so `advanceMailboxEpoch` must rely on lock-free `.epoch-fence.1`!
  const r7Lock = `${mailboxPath(f05r7Cid)}.lock`;
  fs.writeFileSync(r7Lock, 'held', 'utf8');
  try {
    await tick({
      ls: {
        async getUserStatus() { return { userStatus: {} }; },
        async getAllCascadeTrajectories() {
          return { trajectorySummaries: { [f05r7Cid]: { cascadeId: f05r7Cid, stepCount: 4, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 2, lastUserInputTime: new Date().toISOString() } } };
        },
        async getTrajectorySteps() { return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: '回滚尚未新压缩' }] } }] }; },
      },
      state, config: DEFAULTS, save: false, reload: false, audit: false,
    });
    assert.equal(f05r7Rec.recoveryEpoch, 1);
    assert.equal(fs.existsSync(`${mailboxPath(f05r7Cid)}.epoch-fence.1`), true, 'F05-r7: lock-free .epoch-fence.1 published immediately on rollback');
  } finally {
    fs.rmSync(r7Lock, { force: true });
  }

  // Run `pre-invocation.mjs` IMMEDIATELY (zero new compaction on epoch 1!) -> `(0, 13)` recovery & `(0, 13)` warn BOTH blocked, `mount_sync` delivered!
  const r7Hook1 = await runHookAsync(hookScript, { conversationId: f05r7Cid, artifactDirectoryPath: f05r7Art, invocationNum: 1, lastUserInput: '回滚后首句提问' });
  assert.match(r7Hook1.stdout, /MOUNTED TRACK: f05-r7-keep/);
  assert.doesNotMatch(r7Hook1.stdout, /STALE UNCONSUMED \(0,13\) RECOVERY/, 'F05-r7: unconsumed old-branch (0,13) recovery must be blocked before new compaction');
  assert.doesNotMatch(r7Hook1.stdout, /STALE \(0,13\) WATERMARK/, 'F05-r7: unconsumed old-branch (0,13) watermark must be blocked');
  assert.equal(readRelay(f05r7Cid), null);

  // Subsequent new-branch `(1, 0)` watermark (before any new compaction) AND `(1, 4)` recovery BOTH pass `(1, -1)` floor cleanly!
  writeMailbox(f05r7Cid, { kind: 'relay_warn', tier: 'hot', epoch: 1, cycle: 0, checkpoint: 0, systemMessage: '[FRESH (1,0) WATERMARK]' });
  const r7Hook2 = await runHookAsync(hookScript, { conversationId: f05r7Cid, artifactDirectoryPath: f05r7Art, invocationNum: 1, lastUserInput: '新分支水位' });
  assert.match(r7Hook2.stdout, /FRESH \(1,0\) WATERMARK/);
  writeMailbox(f05r7Cid, { kind: 'recovery', scope: 'main', epoch: 1, checkpoint: 4, systemMessage: '[ANCHOR COMPACTION RECOVERY]\nFRESH (1,4) RECOVERY' });
  const r7Hook3 = await runHookAsync(hookScript, { conversationId: f05r7Cid, artifactDirectoryPath: f05r7Art, invocationNum: 0, lastUserInput: '新分支压缩恢复' });
  assert.match(r7Hook3.stdout, /FRESH \(1,4\) RECOVERY/);

  // F05-r8: In-flight Hook ALREADY holds `<cid>.json.lock` and has read the old floors when Sidecar concurrently confirms
  // rollback (`advanceMailboxEpoch(cid, 1)` -> writes lock-free `.epoch-fence.1`) — the in-flight consumer MUST re-read
  // `.epoch-fence` / `.wm-fence` before committing `.rec-floor` and returning, dropping stale `(0, 13)` recovery & watermark,
  // NEVER polluting `.rec-floor` with `epoch: 0`, and still delivering `mount_sync`!
  const f05r8Cid = 'cid-f05-r8-inflight-fence-race';
  writeMailbox(f05r8Cid, { kind: 'recovery', scope: 'main', epoch: 0, checkpoint: 13, systemMessage: '[ANCHOR COMPACTION RECOVERY]\nINFLIGHT STALE (0,13) MUST DROP' });
  writeMailbox(f05r8Cid, { kind: 'mount_sync', systemMessage: '[MOUNTED TRACK: f05-r8-survive]', userMarkdown: '#f05-r8-survive' });
  writeMailbox(f05r8Cid, { kind: 'relay_warn', tier: 'heavy', epoch: 0, cycle: 13, checkpoint: 13, systemMessage: '[INFLIGHT STALE (0,13) WARN MUST DROP]' });
  let raceInjected = false;
  const r8NoticePrefix = path.resolve(mailboxNoticePath(f05r8Cid));
  fs.renameSync = (src, dst) => {
    const res = realRenameSync(src, dst);
    // Right after in-flight consumer holds `.lock`, read initial floors, and renamed `.notice.json` -> `.claimed`,
    // Sidecar concurrently confirms rollback and publishes `.epoch-fence.1`!
    if (!raceInjected && typeof src === 'string' && path.resolve(src) === r8NoticePrefix) {
      raceInjected = true;
      assert.equal(advanceMailboxEpoch(f05r8Cid, 1).ok, false, 'Sidecar publishes .epoch-fence.1 while lock is held');
    }
    return res;
  };
  let inflightDelivered;
  try {
    inflightDelivered = consumeMailboxAtomic(f05r8Cid, { scope: 'main', rawInputText: '在途并发发言' });
  } finally {
    fs.renameSync = realRenameSync;
  }
  assert.equal(raceInjected, true);
  assert.match(inflightDelivered?.systemMessage ?? '', /MOUNTED TRACK: f05-r8-survive/, 'F05-r8: mount_sync still delivered');
  assert.doesNotMatch(inflightDelivered?.systemMessage ?? '', /INFLIGHT STALE \(0,13\) MUST DROP/, 'F05-r8: pre-commit fence re-check drops stale (0,13) recovery');
  assert.doesNotMatch(inflightDelivered?.systemMessage ?? '', /INFLIGHT STALE \(0,13\) WARN MUST DROP/, 'F05-r8: pre-return fence re-check filters stale (0,13) watermark');
  const r8FloorAfter = fs.existsSync(recoveryFloorPath(f05r8Cid)) ? JSON.parse(fs.readFileSync(recoveryFloorPath(f05r8Cid), 'utf8')) : null;
  assert.notEqual(r8FloorAfter?.epoch, 0, 'F05-r8: .rec-floor must NEVER be polluted with regressed epoch=0');
});

// Gate 6: Zero-Value Round-Trip, Dirty-On-Failure, CWD Sync, Path Traversal Guard & Sidecar Proxy Env (E04 + H-3)
test('Gate 6 [zero-value-dirty-guard-and-hygiene]: 0-valued cycles survive disk round-trip, write failure keeps dirty, handoffPath blocks traversal, cwd populates', async (t) => {
  makeTmpEnv(t);
  assert.throws(() => handoffPath('../escape'), /Invalid session ID/);
  assert.throws(() => handoffPath('a/b'), /Invalid session ID/);

  const sidecarJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'sidecars', 'ember', 'sidecar.json'), 'utf8'));
  assert.equal(sidecarJson.env.NODE_USE_ENV_PROXY, '0');
  assert.equal(sidecarJson.env.NO_PROXY, '127.0.0.1,localhost');

  const s = defaultState();
  s.config.heavyCompactIdleMinutes = 6; // simulate legacy v5.1 field in raw state.json
  const r = getConversation(s, 'zero-cid');
  Object.assign(r, { softWarnedCycle: 0, relayWarnedCycle: 0, warnedUserTurnId: 0, lastCheckpointIdx: 0, lastRecoveryCheckpointIdx: 0, lastUserInputStepIndex: 0, injectedAtStepIndex: 0 });
  saveState(s);
  const reloadedState = loadState();
  assert.equal('heavyCompactIdleMinutes' in reloadedState.config, false, 'legacy heavyCompactIdleMinutes stripped on load');
  const vPatch = validatePatch({ heavyCompactIdleMinutes: 9, heavyCompactMinTokens: 230000 });
  assert.equal(vPatch.ok, true);
  assert.deepEqual(vPatch.patch, { heavyCompactMinTokens: 230000 });
  assert.equal(validatePatch({ heavyCompactIdleMinutes: 9, badKey: 1 }).ok, false);

  const loaded = reloadedState.conversations['zero-cid'];
  for (const k of ['softWarnedCycle', 'relayWarnedCycle', 'warnedUserTurnId', 'lastCheckpointIdx', 'lastRecoveryCheckpointIdx', 'lastUserInputStepIndex', 'injectedAtStepIndex']) {
    assert.strictEqual(loaded[k], 0, `${k}: 0 must not be stripped to null`);
  }

  // H-3: attachConversation populates record.cwd from summary.workspace URI
  const attached = await attachConversation({
    ls: { async getCascadeTrajectory() { return { numTotalSteps: 1, trajectory: { steps: [{ type: STEP.USER_INPUT }] } }; } },
    state: s,
    cascadeId: 'ws-cid',
    config: DEFAULTS,
    summary: { cascadeId: 'ws-cid', workspace: 'file:///d:/workspace/project', stepCount: 1, status: 'CASCADE_RUN_STATUS_IDLE' },
  });
  assert.equal(attached.cwd, 'd:\\workspace\\project');
});

// Gate 7: Immutable CDP Dedup, Concurrent Ensure Single-WS, Reload Re-Push & E02 Pre-Revert Abort (E02 + E08)
test('Gate 7 [immutable-cdp-dedup-and-reload]: buildUiState is time-invariant, inflightEnsure opens 1 WS, reload re-pushes once, and E02 aborts attempt-0 revert on new user turn', async (t) => {
  makeTmpEnv(t);
  const state = defaultState(1700000000000);
  arm(state, 1700000000000);
  const rec = getConversation(state, 'cid-imm', 1700000000000);
  Object.assign(rec, {
    state: 'WARM', contextTokens: 210000,
    windowEndsAt: new Date(1700002700000).toISOString(),
    nextPingAt: new Date(1700000180000).toISOString(),
    lastTouchAt: new Date(1700000000000).toISOString(),
  });
  const snapA = JSON.stringify(buildUiState({ state, config: DEFAULTS, viewCascadeId: 'cid-imm', mode: 'full', rev: 9 }));
  const snapB = JSON.stringify(buildUiState({ state, config: DEFAULTS, viewCascadeId: 'cid-imm', mode: 'full', rev: 9 }));
  assert.equal(snapA, snapB);
  assert.equal(snapA.includes('"remainingMs":'), false);

  // v5.2 Gate 7: Collapsed `pill` mode uses pure-RAM `anchorPillCache` (0 disk statSync/readFileSync) & stays 100% time-invariant
  const pillCache = createAnchorPillCache();
  pillCache.setFromAnchor('cid-imm', { exists: true, frontmatter: { epoch: 7 }, body: '## 4. Live Blockers\n- ECONNRESET upstream\n' });
  Object.assign(getConversation(state, 'cid-imm-btw', 1700000000000), { scope: 'side_question', isSideQuestion: true, parentCascadeId: 'cid-imm', state: 'ACTIVE', contextTokens: 40000 });
  let diskHits = 0;
  const origStat = fs.statSync;
  const origRead = fs.readFileSync;
  fs.statSync = (...a) => { diskHits += 1; return origStat(...a); };
  fs.readFileSync = (...a) => { diskHits += 1; return origRead(...a); };
  let pillA; let pillB; let pillBtw;
  try {
    pillA = buildUiState({ state, config: DEFAULTS, anchor: pillCache.get('cid-imm', state), viewCascadeId: 'cid-imm', mode: 'pill', rev: 9 });
    pillB = buildUiState({ state, config: DEFAULTS, anchor: pillCache.get('cid-imm', state), viewCascadeId: 'cid-imm', mode: 'pill', rev: 9 });
    pillBtw = buildUiState({ state, config: DEFAULTS, anchor: pillCache.get('cid-imm-btw', state), viewCascadeId: 'cid-imm-btw', mode: 'pill', rev: 9 });
  } finally {
    fs.statSync = origStat;
    fs.readFileSync = origRead;
  }
  assert.equal(diskHits, 0, 'pill mode must perform 0 disk statSync/readFileSync calls');
  assert.deepEqual(pillA.anchorSummary, { epoch: 7, hasBlockers: true, staleCount: 0, inheritedFromParent: false });
  assert.deepEqual(pillBtw.anchorSummary, { epoch: 7, hasBlockers: true, staleCount: 0, inheritedFromParent: true });
  assert.equal(JSON.stringify(pillA), JSON.stringify(pillB));

  let wsCount = 0;
  let applyCount = 0;
  const listeners = new Map();
  const mockClient = {
    closed: false,
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); },
    fire(ev, p) { for (const fn of listeners.get(ev) ?? []) fn(p); },
    async send() { return { identifier: 's1' }; },
    async evaluate(expr) {
      if (expr.startsWith('(function(){try{')) return { value: { installed: true, build: null }, exception: null };
      if (expr.length < 2000) applyCount += 1;
      return { value: null, exception: null };
    },
    close() { this.closed = true; },
  };
  const target = { id: 't1', type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:5000/c/11111111-2222', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/t1' };
  const injector = new CapsuleInjector({
    readPort: () => ({ port: 1, file: 'f' }),
    listTargetsImpl: async () => [target],
    connect: async () => { wsCount += 1; await new Promise((r) => setTimeout(r, 10)); return mockClient; },
    getUiState: () => JSON.parse(snapA),
  });
  await Promise.all([injector.pump(), injector.pump(), injector.pump()]);
  assert.equal(wsCount, 1, 'concurrent pump/ensure calls must open strictly 1 WS');

  mockClient.fire('Runtime.executionContextsCleared', {});
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(applyCount, 1, 'executionContextsCleared must trigger 1 automatic state re-push');
  injector.stop();

  // F07: Real Sidecar cold-start assembly (`createSidecarAnchorSync` -> `createSidecarCapsuleInjector` -> `await start()`)
  // with an already-open chat target throws 0 TDZ ReferenceError, performs 0 disk reads in `pill` push, and emits `anchorSummary`!
  const coldCid = '11111111-2222';
  const coldArt = path.join(process.env.ANCHOR_BRAIN_DIR, coldCid);
  writeTextAtomic(anchorFilePath(coldArt), '---\ntitle: Cold Boot\nepoch: 6\n---\n## 4. Live Blockers\n- cold boot blocker\n');
  upsertSessionsIndex({ cid: coldCid, artifactDir: coldArt, workspace: 'D:\\ws' });
  const coldStore = createStateStore({ file: statePath(), debounceMs: 100 });
  t.after(() => coldStore.close());
  coldStore.state.viewCascadeId = coldCid;
  Object.assign(getConversation(coldStore.state, coldCid, 1700000000000), { state: 'WARM', contextTokens: 185000, windowEndsAt: new Date(1700002700000).toISOString() });

  const { anchorPillCache: coldPillCache } = createSidecarAnchorSync({
    store: coldStore, paths: pathsMod, anchorViewMod, readAnchor, readSessionsIndex, upsertSessionsIndex,
  });
  const pushedPayloads = [];
  const coldMockClient = {
    closed: false,
    on() {},
    async send() { return { identifier: 's-cold' }; },
    async evaluate(expr) {
      if (expr.startsWith('(function(){try{')) return { value: { installed: false, build: null }, exception: null };
      pushedPayloads.push(expr);
      return { value: null, exception: null };
    },
    close() { this.closed = true; },
  };
  const coldConfigOf = (s = coldStore.state) => mergeConfig(DEFAULTS, s?.config);
  const coldInjector = createSidecarCapsuleInjector({
    CapsuleInjector, store: coldStore, configOf: coldConfigOf, currentQuota: () => null,
    auditRing: { tail: () => [] }, anchorViewMod, uiStateMod,
    actionsMod: { validatePatch, syncDefaultWarmWindows() {} }, stateMod,
    quotaGate: { async get() { return { quota: null }; } },
    act: createActions({ readState: () => coldStore.state, readConfig: coldConfigOf, persist() {} }),
    scheduleViewHydration() {}, wakeScheduler() {}, serialize: (fn) => Promise.resolve().then(fn), logBridge() {},
    anchorPillCache: coldPillCache,
    injectorOpts: {
      expectedVersion: '5.2.0', expectedBuild: 'b1',
      readPort: () => ({ port: 1, file: 'f' }),
      listTargetsImpl: async () => [target],
      connect: async () => coldMockClient,
    },
  });
  let coldDiskHits = 0;
  const stOrig = fs.statSync;
  const rdOrig = fs.readFileSync;
  // Pre-cache capsule asset read so we strictly measure getUiState('pill') disk I/O (must be 0!)
  fs.statSync = (f, ...a) => { if (!String(f).endsWith('capsule.js')) coldDiskHits += 1; return stOrig(f, ...a); };
  fs.readFileSync = (f, ...a) => { if (!String(f).endsWith('capsule.js')) coldDiskHits += 1; return rdOrig(f, ...a); };
  try {
    await coldInjector.start();
  } finally {
    fs.statSync = stOrig;
    fs.readFileSync = rdOrig;
    coldInjector.stop();
  }
  assert.equal(coldDiskHits, 0, 'F07: cold-start injector.start() pill push must perform 0 anchor disk reads');
  assert.ok(pushedPayloads.some((s) => s.includes('"anchorSummary":{"epoch":6,"hasBlockers":true')), 'F07: cold-start pill push must include anchorSummary without TDZ');

  // F07-r2 (Production Path): Cold-start pre-warm (`writeIndex: false`) must NOT advance `indexedMtimeByCid`,
  // so the first real Stop IPC (`writeIndex: true`) with unchanged `mtime` still writes `sessions-index.json`!
  const unidxCid = '22222222-3333';
  const unidxArt = path.join(process.env.ANCHOR_BRAIN_DIR, unidxCid);
  writeTextAtomic(anchorFilePath(unidxArt), '---\ntitle: Unindexed Before Cold Start\nepoch: 4\n---\n## 1. Goal\n- index on first stop\n');
  assert.equal(readSessionsIndex().some((i) => i.cid === unidxCid), false);
  coldStore.state.viewCascadeId = unidxCid;
  const { anchorPillCache: unidxPillCache, syncSessionAnchorIndex: unidxSync } = createSidecarAnchorSync({
    store: coldStore, paths: pathsMod, anchorViewMod, readAnchor, readSessionsIndex, upsertSessionsIndex,
  });
  assert.equal(unidxPillCache.get(unidxCid, coldStore.state)?.epoch, 4, 'cold-start pre-warm populated RAM pill cache');
  assert.equal(readSessionsIndex().some((i) => i.cid === unidxCid), false, 'cold-start pre-warm respected writeIndex:false');
  unidxSync(unidxCid, unidxArt); // first real Stop settled IPC (same anchor.md mtime!)
  assert.equal(readSessionsIndex().some((i) => i.cid === unidxCid), true, 'F07-r2: first real Stop with same mtime must write sessions-index.json');

  // E02: attempt-0 revert aborts when trajectory summary reports new stepCount growth
  let reverted = 0;
  const pingRes = await pingConversation({
    ls: {
      async sendUserCascadeMessage() {},
      async getTrajectorySteps() {
        return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: DEFAULTS.pingText }] } }, { type: STEP.PLANNER_RESPONSE, metadata: { modelUsage: { inputTokens: '100', cacheReadTokens: '140000' } } }] };
      },
      async getAllCascadeTrajectories() { return { trajectorySummaries: { 'cid-imm': { stepCount: 15, status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 13 } } }; },
      async revertToCascadeStep() { reverted += 1; },
    },
    cascadeId: 'cid-imm',
    config: DEFAULTS,
    cascadeConfig: { plannerConfig: { planModel: 'M' } },
    stepCountBefore: 10,
    sleepImpl: async () => {},
  });
  assert.equal(pingRes.reason, 'user_interrupted');
  assert.equal(reverted, 0);

  // E02 (2nd-round): absorbOrphanedEmberPing must ALSO verifySafeToRevert after cancelCascadeInvocation and abort if user spoke!
  const oState = defaultState(1700000000000);
  arm(oState, 1700000000000);
  const oRec = Object.assign(getConversation(oState, 'cid-orphan-race', 1700000000000), {
    state: 'WARM', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, lastUserInputStepIndex: 8,
    contextTokens: 160000, cascadeConfig: { plannerConfig: { planModel: 'MODEL_M532' } },
  });
  let canceledOrphan = false;
  let orphanReverts = 0;
  const orphanTick = await tick({
    ls: {
      async getUserStatus() { return { userStatus: {} }; },
      async getAllCascadeTrajectories() {
        return {
          trajectorySummaries: {
            'cid-orphan-race': canceledOrphan
              ? { stepCount: 14, status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 12 } // user spoke during cancel!
              : { stepCount: 12, status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 10 },
          },
        };
      },
      async getTrajectorySteps(_id, offset) {
        if (offset === 10 && !canceledOrphan) {
          return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: DEFAULTS.pingText }] } }, { type: STEP.ERROR_MESSAGE, errorMessage: { error: { shortError: 'EOF' } } }] };
        }
        return { steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: DEFAULTS.pingText }] } }, { type: STEP.USER_INPUT, userInput: { items: [{ text: 'human spoke!' }] } }] };
      },
      async cancelCascadeInvocation() { canceledOrphan = true; },
      async revertToCascadeStep() { orphanReverts += 1; },
    },
    state: oState, config: DEFAULTS, now: 1700000010000, save: false, reload: false, audit: false,
  });
  assert.equal(orphanReverts, 0, 'absorbOrphanedEmberPing must NEVER revert when user turn landed during cancel');
  assert.equal(orphanTick.reason, 'user_returned');
  assert.equal(oRec.state, 'ACTIVE');
});

// Gate 8: E03 Subagent Trajectory Scope Permanence, IPC Directory Isolation & Quota/Audit Hygiene
test('Gate 8 [scope-permanence-and-ipc-isolation]: real <SYSTEM_MESSAGE>...sender= USER_INPUT locks subagent permanently, IPC isolates by dataDir, QuotaGate coalesces, Audit rotates', async (t) => {
  makeTmpEnv(t);
  const subStep = {
    type: STEP.USER_INPUT,
    userInput: { items: [{ text: 'The following is a <SYSTEM_MESSAGE>...\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T00:00:00Z sender=dadb31a3-eae3-4de7-af9b-8e51099d84a9 priority=HIGH content=audit\n</SYSTEM_MESSAGE>' }] },
  };
  assert.equal(detectScope({ steps: [subStep], fromIndex: 0 }), 'subagent');
  assert.equal(detectScope({ steps: [{ type: STEP.USER_INPUT, userInput: { items: [{ text: 'normal' }] } }], fromIndex: 0, existingScope: 'subagent' }), 'subagent');

  const state = defaultState();
  arm(state);
  const sub = Object.assign(getConversation(state, 'sub-real'), { scope: 'subagent', state: 'WARM', contextTokens: 245000, windowEndsAt: new Date(Date.now() + 600000).toISOString() });
  assert.equal(decide({ record: sub, config: DEFAULTS }).reason, 'subagent_no_idle_ping');
  assert.equal(evaluateActiveWatermark({ state, record: sub, config: DEFAULTS }), null, 'subagent never receives watermark notices');
  assert.equal(selectPool(state, [{ cascadeId: 'sub-real', status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputTime: new Date().toISOString() }], DEFAULTS).length, 0);
  assert.equal(runAnchorAction('anchor-rename-title', { cid: 'sub-real', title: 'X' }, { emberState: state }).ok, false);

  // `/btw` RO parent inheritance intact
  const parentDir = path.join(process.env.ANCHOR_BRAIN_DIR, 'parent-001');
  writeTextAtomic(anchorFilePath(parentDir), defaultAnchorTemplate({ title: 'Parent Goal' }));
  Object.assign(getConversation(state, 'btw-001'), { scope: 'side_question', isSideQuestion: true, parentCascadeId: 'parent-001' });
  const btwVm = buildAnchorUiState({ cid: 'btw-001', emberState: state, config: DEFAULTS });
  assert.equal(btwVm.inheritedFromParent, true);
  assert.equal(btwVm.readOnly, true);

  // v5.2 Gate 8: `/btw` and `subagent` can NEVER sign a voluntary relay ticket (neither via Stop Hook nor Sidecar handleSettledRelay)
  writeTextAtomic(anchorFilePath(parentDir), '---\ntitle: Parent Goal\nepoch: 2\nnext_action: relay\n---\n## 1. Goal\n- parent only\n');
  Object.assign(state.conversations['btw-001'], { contextTokens: 210000, state: 'WARM', lastTouchAt: new Date().toISOString() });
  const stopScript = path.join(ROOT, 'hooks', 'stop.mjs');
  await runHookAsync(stopScript, { conversationId: 'btw-001', artifactDirectoryPath: parentDir, isSideQuestion: true, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  await runHookAsync(stopScript, { conversationId: 'sub-real', artifactDirectoryPath: parentDir, isSubagent: true, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: 'btw-001', artifactDir: parentDir, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true } }), false);
  assert.equal(await handleSettledRelay({ state, config: DEFAULTS, settled: { cid: 'sub-real', artifactDir: parentDir, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, voluntaryRelay: true } }), false);
  assert.equal(readRelay('btw-001'), null);
  assert.equal(readRelay('sub-real'), null);
  assert.equal(readAnchor(parentDir, 'parent-001').frontmatter.next_action, 'relay', 'parent anchor.md must remain 100% untouched by /btw or subagent');

  // H-5: IPC dataDir hash isolation, ipc.token auth, connected-timeout (offline: false) & lock-guarded CLI refusal
  assert.notEqual(ipcEndpoint(path.join(os.tmpdir(), 'dir-a')), ipcEndpoint(path.join(os.tmpdir(), 'dir-b')));
  assert.equal((await sendIpcRequest({ type: 'cli', cmd: 'status' }, { dir: dataDir() })).offline, true, 'missing ipc.token returns offline:true without dialing');

  let slowMode = false;
  const srv = await startIpcServer({
    dir: dataDir(),
    onMessage: async (m) => {
      if (slowMode) await new Promise((r) => setTimeout(r, 120));
      return { ok: true, echo: m.cmd };
    },
  });
  t.after(() => srv.close());
  assert.equal(fs.existsSync(ipcTokenPath(dataDir())), true);

  const badAuth = await sendIpcRequest({ type: 'cli', cmd: 'status' }, { dir: dataDir(), token: 'wrong-token' });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.reason, 'unauthorized');

  const reply = await sendIpcRequest({ type: 'cli', cmd: 'status' }, { dir: dataDir() });
  assert.equal(reply.ok, true);
  assert.equal(reply.response.echo, 'status');

  slowMode = true;
  const busyTimeout = await sendIpcRequest({ type: 'cli', cmd: 'warm' }, { dir: dataDir(), timeoutMs: 30 });
  assert.equal(busyTimeout.ok, false);
  assert.equal(busyTimeout.offline, false, 'connected IPC timeout must report offline:false so CLI never falls back to disk clobber');
  srv.close();
  assert.equal(fs.existsSync(ipcTokenPath(dataDir())), false, 'close() removes ipc.token');

  // Lock-held offline CLI write must refuse direct disk write with non-zero exit code 4!
  saveState(state);
  const held = acquireLock(lockPath(), { pid: process.pid, label: 'sidecar-sim' });
  t.after(() => held.release());
  const cliScript = path.join(ROOT, 'bin', 'ember.mjs');
  const blockedCli = await new Promise((resolve) => {
    const child = spawn(process.execPath, [cliScript, 'off'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('close', (code) => resolve(code));
  });
  assert.equal(blockedCli, 4, 'CLI must refuse offline direct write when ember.lock is held');
  assert.equal(loadState().armed, true, 'locked state.json must remain untouched');

  // QuotaGate coalescing & Audit auto-rotation
  let qCalls = 0;
  const gate = createQuotaGate({
    ls: { async getUserStatus() { qCalls += 1; await new Promise((r) => setTimeout(r, 10)); return { userStatus: {} }; }, async getUserQuotaSummary() { return { groups: [] }; } },
  });
  await Promise.all([gate.get(), gate.get(), gate.get(), gate.get()]);
  assert.equal(qCalls, 1);

  const auditFile = path.join(dataDir(), 'rot.jsonl');
  for (let i = 0; i < 50; i += 1) appendAudit({ at: new Date().toISOString(), type: 'ping', seq: i, pad: 'x'.repeat(120) }, auditFile, 4500);
  assert.equal(fs.existsSync(`${auditFile}.1`), true);
  assert.equal(readAuditTail(auditFile, 2)[1].seq, 49);
});
