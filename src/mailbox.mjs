/** Dual-slot Sidecar -> Hook mailbox (`<cid>.recovery.json` + `<cid>.notice.json`) & Mode B relay tickets. */
import fs from 'node:fs';
import path from 'node:path';

import { ANCHOR_MAX_BYTES, filterSupersededLines, mountBorrowToSession, mountTrackToSession, parseInputMountDirectives, readAnchor, readParentAnchorReadOnly, renderMountedMemories, trimToUtf8Bytes } from './memory.mjs';
import { anchorFilePath, conversationArtifactDir, ensureDir, isValidSessionId, mailboxNoticePath, mailboxPath, mailboxRecoveryPath, readJson, readJsonFile, relayPath, statePath, writeJsonAtomic } from './paths.mjs';

const STALE_LOCK_MS = 10000;
const DEFAULT_PING_TEXT = 'Reply OK only. Do not call any tools.';
const TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN']);
export const WATERMARK_KINDS = new Set(['relay_warn', 'silent_flush', 'relay_refresh']);
let claimSeq = 0;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => { try { Atomics.wait(SLEEP_BUF, 0, 0, ms); } catch { /* ignore */ } };

function withFileLock(lock, fn, { waitMs = 0 } = {}) {
  ensureDir(path.dirname(lock));
  const deadline = waitMs > 0 ? Date.now() + waitMs : 0;
  let fd = null;
  while (true) {
    try { fd = fs.openSync(lock, 'wx'); break; }
    catch (err) {
      if (err?.code !== 'EEXIST') return null;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) { fs.rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (!deadline || Date.now() >= deadline) return null;
      sleepSync(5);
    }
  }
  try { return fn(); }
  finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
  }
}

const withConsumerLock = (cid, fn) => withFileLock(`${mailboxPath(cid)}.lock`, fn, { waitMs: 250 });
export const withRelayLock = (cid, fn) => withFileLock(`${relayPath(cid)}.lock`, fn, { waitMs: 250 });
export const watermarkFloorPath = (cid) => `${mailboxPath(cid)}.wm-floor`;
export const recoveryFloorPath = (cid) => `${mailboxPath(cid)}.rec-floor`;

function readSlotSafe(file) {
  for (let i = 0; i < 3; i += 1) {
    const res = readJsonFile(file);
    if (res.status === 'missing' || res.status === 'corrupt') return { ok: true, data: null };
    if (res.status === 'ok') return { ok: true, data: res.data && typeof res.data === 'object' ? res.data : null };
    if (!TRANSIENT_CODES.has(res.error?.code) || i === 2) return { ok: false, error: res.error };
    sleepSync(5);
  }
  return { ok: false, error: null };
}

function splitNoticeSlot(raw) {
  if (!raw || typeof raw !== 'object') return { mounts: [], watermark: null };
  if (Array.isArray(raw.notices)) {
    const mounts = raw.notices.filter((e) => e && typeof e === 'object' && !WATERMARK_KINDS.has(e.kind));
    const watermark = [...raw.notices].reverse().find((e) => e && typeof e === 'object' && WATERMARK_KINDS.has(e.kind)) ?? null;
    return { mounts, watermark };
  }
  return WATERMARK_KINDS.has(raw.kind) ? { mounts: [], watermark: raw } : { mounts: [raw], watermark: null };
}

function packNoticeSlot(cid, mounts, watermark) {
  const list = [...mounts, ...(watermark ? [watermark] : [])];
  if (!list.length) return null;
  if (list.length === 1) { const single = { ...list[0], cid }; delete single.notices; return single; }
  const primary = watermark ?? list[list.length - 1];
  return {
    ...primary, cid, notices: list,
    systemMessage: list.map((e) => String(e.systemMessage ?? '').trim()).filter(Boolean).join('\n\n===\n\n'),
    userMarkdown: list.map((e) => String(e.userMarkdown ?? '').trim()).filter(Boolean).join(' · '),
    writtenAtMs: Date.now(),
  };
}

export function writeMailbox(cid, envelope, { pingText = null } = {}) {
  if (!isValidSessionId(cid) || !envelope || typeof envelope !== 'object') return false;
  const stamped = { ...envelope, cid, ...(typeof pingText === 'string' && pingText.trim() ? { pingText: pingText.trim() } : {}), writtenAtMs: Date.now() };
  if (envelope.kind === 'recovery') { writeJsonAtomic(mailboxRecoveryPath(cid), stamped, { compact: true }); return true; }
  return Boolean(withConsumerLock(cid, () => {
    const file = mailboxNoticePath(cid); const cur = readSlotSafe(file);
    if (!cur.ok) return false;
    const { mounts, watermark } = splitNoticeSlot(cur.data);
    if (WATERMARK_KINDS.has(stamped.kind) && watermark?.kind === 'relay_refresh' && stamped.kind !== 'relay_refresh') return false;
    const next = WATERMARK_KINDS.has(stamped.kind) ? packNoticeSlot(cid, mounts, stamped) : packNoticeSlot(cid, [...mounts, stamped], watermark);
    writeJsonAtomic(file, next, { compact: true }); return true;
  }));
}

export function clearMailbox(cid, { slot = 'all' } = {}) {
  if (!isValidSessionId(cid)) return;
  withConsumerLock(cid, () => {
    const files = slot === 'recovery' ? [mailboxRecoveryPath(cid)]
      : slot === 'notice' ? [mailboxNoticePath(cid)]
        : [mailboxRecoveryPath(cid), mailboxNoticePath(cid), mailboxPath(cid)];
    for (const f of files) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  });
}

const wmCpOf = (wm) => { const c = wm?.checkpoint ?? wm?.cycle; return Number.isFinite(Number(c)) ? Number(c) : 0; };
const normEpoch = (v) => (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
const MIN_GEN = { epoch: -1, cp: -Infinity };
export const cmpGen = (a, b) => ((a?.epoch ?? 0) - (b?.epoch ?? 0)) || ((a?.cp ?? -1) - (b?.cp ?? -1));
const maxGen = (...gs) => gs.reduce((m, g) => (g && cmpGen(g, m) > 0 ? g : m), MIN_GEN);
const wmGenOf = (wm) => ({ epoch: normEpoch(wm?.epoch), cp: wmCpOf(wm) });
const recGenOf = (r) => (Number.isInteger(r?.checkpoint) && r.checkpoint >= 0 ? { epoch: normEpoch(r.epoch), cp: r.checkpoint } : null);
const recToWmGen = (g) => (!g || g.epoch < 0 || !Number.isFinite(g.cp) ? MIN_GEN : { epoch: g.epoch, cp: g.cp < 0 ? -1 : (g.cp > 0 ? g.cp - 1 : 0) });

function readFloorSafe(file) {
  for (let i = 0; i < 3; i += 1) {
    const res = readJsonFile(file);
    if (res.status === 'missing') return { ok: true, floor: MIN_GEN };
    if (res.status === 'ok') {
      return { ok: true, floor: Number.isFinite(res.data?.maxCheckpoint) ? { epoch: normEpoch(res.data?.epoch), cp: res.data.maxCheckpoint } : MIN_GEN };
    }
    if (res.status === 'corrupt' || !TRANSIENT_CODES.has(res.error?.code) || i === 2) return { ok: false, floor: null };
    sleepSync(5);
  }
  return { ok: false, floor: null };
}

function parseFenceGen(suffix) {
  const parts = String(suffix).split('.');
  if (parts.length === 1) { const cp = Number(parts[0]); return Number.isFinite(cp) ? { epoch: 0, cp } : null; }
  if (parts.length === 2) { const ep = Number(parts[0]); const cp = Number(parts[1]); return Number.isInteger(ep) && ep >= 0 && Number.isFinite(cp) ? { epoch: ep, cp } : null; }
  return null;
}

function readWatermarkFenceFloor(cid) {
  const dir = path.dirname(mailboxPath(cid)); const pfx = `${cid}.json.wm-fence.`;
  let best = MIN_GEN;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(pfx)) continue;
      const g = parseFenceGen(name.slice(pfx.length));
      if (g && cmpGen(g, best) > 0) best = g;
    }
  } catch { /* ignore */ }
  return best;
}

function readEpochFenceFloor(cid) {
  const dir = path.dirname(mailboxPath(cid)); const pfx = `${cid}.json.epoch-fence.`;
  let maxE = -1;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(pfx)) continue;
      const e = Number(name.slice(pfx.length));
      if (Number.isInteger(e) && e >= 1 && e > maxE) maxE = e;
    }
  } catch { /* ignore */ }
  return maxE >= 1 ? { epoch: maxE, cp: -1 } : MIN_GEN;
}

export function advanceMailboxEpoch(cid, epoch) {
  const ep = normEpoch(epoch);
  if (!isValidSessionId(cid) || ep < 1) return { ok: false };
  const base = mailboxPath(cid); const dir = path.dirname(base); const target = { epoch: ep, cp: -1 };
  try { ensureDir(dir); fs.writeFileSync(`${base}.epoch-fence.${ep}`, '1', { encoding: 'utf8', flag: 'wx' }); }
  catch { /* EEXIST or dir error */ }
  const res = withConsumerLock(cid, () => {
    let recOk = true; let wmOk = true;
    const rf = readFloorSafe(recoveryFloorPath(cid));
    if (!rf.ok) recOk = false;
    else if (cmpGen(target, rf.floor) > 0) {
      try { writeJsonAtomic(recoveryFloorPath(cid), { cid, epoch: ep, maxCheckpoint: -1 }, { compact: true }); } catch { recOk = false; }
    }
    const fl = readFloorSafe(watermarkFloorPath(cid));
    if (!fl.ok) wmOk = false;
    else if (cmpGen(target, fl.floor) > 0) {
      try { writeJsonAtomic(watermarkFloorPath(cid), { cid, epoch: ep, maxCheckpoint: -1 }, { compact: true }); } catch { wmOk = false; }
    }
    const exRec = readSlotSafe(mailboxRecoveryPath(cid));
    if (exRec.ok && exRec.data) {
      const rg = recGenOf(exRec.data);
      if ((rg && cmpGen(rg, target) <= 0) || (!rg && exRec.data.epoch != null && normEpoch(exRec.data.epoch) < ep)) {
        try { fs.rmSync(mailboxRecoveryPath(cid), { force: true }); } catch { /* ignore */ }
      }
    }
    if (recOk && wmOk) {
      const pfx = `${cid}.json.epoch-fence.`;
      try {
        for (const n of fs.readdirSync(dir)) {
          if (n.startsWith(pfx) && Number(n.slice(pfx.length)) <= ep) try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    return { ok: recOk && wmOk };
  });
  return res ?? { ok: false };
}

export function clearWatermarkNotice(cid, { maxCheckpoint = Infinity, epoch = 0 } = {}) {
  if (!isValidSessionId(cid)) return { ok: false, cleared: false };
  const noticeFile = mailboxNoticePath(cid); const dir = path.dirname(noticeFile); const fencePfx = `${cid}.json.wm-fence.`;
  const ep = normEpoch(epoch); const hasCp = Number.isFinite(maxCheckpoint);
  const targetGen = hasCp ? { epoch: ep, cp: maxCheckpoint } : { epoch: Infinity, cp: Infinity };
  let fenced = false;
  if (hasCp) {
    const fenceTag = ep > 0 ? `${ep}.${maxCheckpoint}` : `${maxCheckpoint}`;
    try { ensureDir(dir); fs.writeFileSync(`${mailboxPath(cid)}.wm-fence.${fenceTag}`, '1', { encoding: 'utf8', flag: 'wx' }); fenced = true; }
    catch (err) { if (err?.code === 'EEXIST') fenced = true; }
  }
  const res = withConsumerLock(cid, () => {
    let cleared = fenced; let floorOk = hasCp; let scrubOk = true;
    if (hasCp) {
      const fl = readFloorSafe(watermarkFloorPath(cid));
      if (!fl.ok) floorOk = false;
      else if (cmpGen(targetGen, fl.floor) > 0) {
        try { writeJsonAtomic(watermarkFloorPath(cid), { cid, epoch: ep, maxCheckpoint }, { compact: true }); cleared = true; }
        catch { floorOk = false; }
      }
      if (floorOk) {
        const ceiling = maxGen(targetGen, fl.floor);
        try {
          for (const n of fs.readdirSync(dir)) {
            if (!n.startsWith(fencePfx)) continue;
            const fg = parseFenceGen(n.slice(fencePfx.length));
            if (fg && cmpGen(fg, ceiling) <= 0) try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    }
    const scrub = (file) => {
      const r = readSlotSafe(file);
      if (!r.ok) { scrubOk = false; return; }
      if (!r.data || r.data.kind === 'recovery') return;
      const { mounts, watermark } = splitNoticeSlot(r.data);
      if (!watermark || !WATERMARK_KINDS.has(watermark.kind) || cmpGen(wmGenOf(watermark), targetGen) > 0) return;
      const kept = packNoticeSlot(cid, mounts, null);
      try { if (kept) writeJsonAtomic(file, kept, { compact: true }); else fs.rmSync(file, { force: true }); cleared = true; }
      catch { scrubOk = false; }
    };
    scrub(noticeFile); scrub(mailboxPath(cid));
    try {
      for (const name of fs.readdirSync(dir)) {
        if ((name.startsWith(`${cid}.notice.json.`) || name.startsWith(`${cid}.json.`)) && name.endsWith('.claimed')) scrub(path.join(dir, name));
      }
      const retryMarker = `${mailboxPath(cid)}.retry`;
      if (fs.existsSync(retryMarker) && !fs.readdirSync(dir).some((n) => n.startsWith(`${cid}.`) && n.endsWith('.claimed'))) fs.rmSync(retryMarker, { force: true });
    } catch { /* ignore */ }
    return { ok: hasCp ? floorOk : scrubOk, cleared };
  });
  return res ?? { ok: false, cleared: false };
}

function claimSlotItems(src, predicate, retryMarker, cid, floorState, keepNotice, rf = { ok: true, floor: MIN_GEN }, recOut = null) {
  const dir = path.dirname(src); const pfx = `${path.basename(src)}.`;
  const items = [];
  const markRetry = () => { if (retryMarker) try { fs.writeFileSync(retryMarker, '1', 'utf8'); } catch { /* ignore */ } };
  const processClaimed = (claimed) => {
    const rm = () => { try { fs.rmSync(claimed, { force: true }); } catch { /* ignore */ } };
    let raw = null; let readErr = null;
    for (let i = 0; i < 3; i += 1) {
      try { raw = fs.readFileSync(claimed, 'utf8'); readErr = null; break; }
      catch (err) { readErr = err; if (!TRANSIENT_CODES.has(err?.code)) break; }
    }
    if (readErr) { if (readErr.code !== 'ENOENT' && TRANSIENT_CODES.has(readErr.code)) markRetry(); else if (readErr.code !== 'ENOENT') rm(); return; }
    let parsed = null;
    try { parsed = raw.trim() ? JSON.parse(raw) : null; } catch { rm(); return; }
    if (!parsed || typeof parsed !== 'object') { rm(); return; }
    if (typeof predicate === 'function' && !predicate(parsed)) {
      let rfd = null;
      try { rfd = fs.openSync(src, 'wx'); fs.writeFileSync(rfd, raw, 'utf8'); } catch { /* newer src wins */ }
      finally { if (rfd !== null) try { fs.closeSync(rfd); } catch { /* ignore */ } rm(); }
      return;
    }
    if (parsed.kind === 'recovery') {
      const rg = recGenOf(parsed);
      if (!rg && parsed.epoch != null && normEpoch(parsed.epoch) < rf.floor.epoch) { rm(); return; }
      if (rg && cmpGen(rg, rf.floor) <= 0) { rm(); return; }
      if (rg && !rf.ok) { markRetry(); return; }
      if (recOut) { recOut.push({ env: parsed, rg, rm, markRetry }); return; }
      rm(); items.push(parsed); return;
    }
    if (floorState.ok) {
      rm(); items.push(...(Array.isArray(parsed.notices) ? parsed.notices : [parsed]).filter(keepNotice)); return;
    }
    const { mounts, watermark } = splitNoticeSlot(parsed);
    if (!watermark || cmpGen(wmGenOf(watermark), floorState.knownFloor) <= 0) { rm(); items.push(...mounts); return; }
    if (mounts.length > 0) {
      try { writeJsonAtomic(claimed, packNoticeSlot(cid, [], watermark), { compact: true }); items.push(...mounts); } catch { /* keep whole claimed */ }
    }
    markRetry();
  };
  if (retryMarker && fs.existsSync(retryMarker)) {
    try { for (const f of fs.readdirSync(dir).filter((n) => n.startsWith(pfx) && n.endsWith('.claimed')).sort()) processClaimed(path.join(dir, f)); } catch { /* ignore */ }
  }
  const claimed = `${src}.${process.pid}.${Date.now()}.${++claimSeq}.claimed`;
  for (let i = 0; i < 3; i += 1) {
    try { fs.renameSync(src, claimed); processClaimed(claimed); break; }
    catch (err) { if (err?.code === 'ENOENT' || !TRANSIENT_CODES.has(err?.code) || i === 2) break; }
  }
  return items;
}

function pickBestRecovery(entries) {
  let best = null;
  for (const e of entries) {
    if (!best) { best = e; continue; }
    const bg = best.rg; const cg = e.rg;
    if (Boolean(cg) !== Boolean(bg)) { if (cg) best = e; continue; }
    if (cg) { const d = cmpGen(cg, bg); if (d !== 0) { if (d > 0) best = e; continue; } }
    if ((Number(e.env.writtenAtMs) || 0) >= (Number(best.env.writtenAtMs) || 0)) best = e;
  }
  return best;
}

function canSubagentConsumeRecovery(env) {
  if (!env || env.kind !== 'recovery' || (env.scope && env.scope !== 'subagent')) return false;
  return env.scope === 'subagent'
    ? Boolean(String(env.systemMessage ?? '').trim()) && Boolean(env.hasMechanicalHandoff ?? /\[ember\]\s+handoff/i.test(String(env.systemMessage ?? '')))
    : typeof env.mechanicalSystemMessage === 'string' && Boolean(env.mechanicalSystemMessage.trim());
}

function adaptForSubagent(env) {
  if (!canSubagentConsumeRecovery(env)) return null;
  return env.scope === 'subagent' ? env : { ...env, scope: 'subagent', systemMessage: env.mechanicalSystemMessage.trim(), userMarkdown: typeof env.mechanicalUserMarkdown === 'string' ? env.mechanicalUserMarkdown : '' };
}

export function consumeMailboxListAtomic(cid, { allowNotice = true, scope = 'main', rawInputText = '' } = {}) {
  if (!isValidSessionId(cid)) return [];
  const cleanInput = typeof rawInputText === 'string' ? rawInputText.trim() : '';
  const livePingTexts = new Set([DEFAULT_PING_TEXT]);
  if (cleanInput) {
    const envPing = typeof process.env.EMBER_PING_TEXT === 'string' ? process.env.EMBER_PING_TEXT.trim() : '';
    if (envPing) livePingTexts.add(envPing);
    const cfgPing = readJson(statePath(), null)?.config?.pingText;
    if (typeof cfgPing === 'string' && cfgPing.trim()) livePingTexts.add(cfgPing.trim());
    if (livePingTexts.has(cleanInput)) return [];
  }

  const canTake = (env, isNoticeSlot) => {
    if (cleanInput) {
      if (livePingTexts.has(cleanInput)) return false;
      if (typeof env.pingText === 'string' && env.pingText.trim() && cleanInput === env.pingText.trim()) return false;
    }
    if (isNoticeSlot || env.kind !== 'recovery') return allowNotice && scope === 'main';
    if (scope === 'subagent') return canSubagentConsumeRecovery(env);
    if (env.scope && env.scope !== scope) return false;
    return true;
  };

  const retryMarker = `${mailboxPath(cid)}.retry`;
  return withConsumerLock(cid, () => {
    const isStaleRec = (env, rg, fg) => (rg ? cmpGen(rg, fg) <= 0 : (env?.epoch != null && normEpoch(env.epoch) < fg.epoch));
    let epFence = readEpochFenceFloor(cid);
    const rawRf = readFloorSafe(recoveryFloorPath(cid));
    const rf = { ok: rawRf.ok, floor: maxGen(rawRf.ok ? rawRf.floor : MIN_GEN, epFence) };
    const peekRec = readSlotSafe(mailboxRecoveryPath(cid));
    const recOut = [];
    claimSlotItems(mailboxRecoveryPath(cid), (e) => canTake(e, false), retryMarker, cid, { ok: true, knownFloor: MIN_GEN }, () => true, rf, recOut);
    let winEntry = pickBestRecovery(recOut);
    const fl = readFloorSafe(watermarkFloorPath(cid));
    let knownFloor = maxGen(fl.ok ? fl.floor : MIN_GEN, readWatermarkFenceFloor(cid), epFence, recToWmGen(rf.floor), recToWmGen(recGenOf(winEntry?.env ?? (peekRec.ok ? peekRec.data : null))));
    const keepNotice = (e) => Boolean(e && typeof e === 'object') && (!WATERMARK_KINDS.has(e.kind) || cmpGen(wmGenOf(e), knownFloor) > 0);
    const notices = allowNotice && scope === 'main' ? claimSlotItems(mailboxNoticePath(cid), (e) => canTake(e, true), retryMarker, cid, { ok: fl.ok, knownFloor }, keepNotice) : [];
    notices.push(...claimSlotItems(mailboxPath(cid), (e) => canTake(e, e.kind !== 'recovery'), retryMarker, cid, { ok: fl.ok, knownFloor }, keepNotice, rf, recOut));
    winEntry = pickBestRecovery(recOut);
    epFence = maxGen(epFence, readEpochFenceFloor(cid));
    const preCommitFloor = maxGen(rf.floor, epFence);
    let deliverRec = null;
    if (winEntry) {
      if (isStaleRec(winEntry.env, winEntry.rg, preCommitFloor)) {
        for (const e of recOut) e.rm();
      } else {
        let persistOk = true;
        if (winEntry.rg && cmpGen(winEntry.rg, preCommitFloor) > 0) {
          try { writeJsonAtomic(recoveryFloorPath(cid), { cid, epoch: winEntry.rg.epoch, maxCheckpoint: winEntry.rg.cp }, { compact: true }); } catch { persistOk = false; }
        }
        if (persistOk) { for (const e of recOut) e.rm(); deliverRec = winEntry.env; }
        else { for (const e of recOut) if (e !== winEntry) e.rm(); winEntry.markRetry(); }
      }
    }
    epFence = maxGen(epFence, readEpochFenceFloor(cid));
    if (deliverRec && isStaleRec(deliverRec, winEntry?.rg, maxGen(preCommitFloor, epFence))) {
      deliverRec = null;
      if (epFence.epoch >= 1) try { writeJsonAtomic(recoveryFloorPath(cid), { cid, epoch: epFence.epoch, maxCheckpoint: -1 }, { compact: true }); } catch { /* fence remains */ }
    }
    knownFloor = maxGen(knownFloor, epFence, readWatermarkFenceFloor(cid), recToWmGen(deliverRec ? winEntry?.rg : null));
    const out = [];
    if (deliverRec) { const a = scope === 'subagent' ? adaptForSubagent(deliverRec) : deliverRec; if (a) out.push(a); }
    out.push(...notices.filter(keepNotice));
    if (fs.existsSync(retryMarker)) {
      try {
        const hasStranded = fs.readdirSync(path.dirname(retryMarker)).some((n) => n.startsWith(`${cid}.`) && n.endsWith('.claimed'));
        if (!hasStranded) fs.rmSync(retryMarker, { force: true });
      } catch { /* ignore */ }
    }
    return out;
  }) ?? [];
}

export function consumeMailboxAtomic(cid, opts = {}) {
  const list = consumeMailboxListAtomic(cid, opts);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const relayEnv = list.find((e) => e.kind === 'relay_refresh') ?? list.find((e) => e.kind === 'relay_warn') ?? null;
  return {
    ...(relayEnv ?? list[0]), kind: relayEnv ? relayEnv.kind : list[0].kind, envelopes: list,
    systemMessage: list.map((e) => String(e.systemMessage ?? '').trim()).filter(Boolean).join('\n\n===\n\n'),
    userMarkdown: list.map((e) => String(e.userMarkdown ?? '').trim()).filter(Boolean).join(' · '),
  };
}

export function armRelayListening(cid, { armedAtMs = Date.now(), artifactDir = null, cycle = 0, checkpoint = null, userTurnId = null, thresholdTokens = 230000, ttlMs = 180000, expiresAtMs = null } = {}) {
  if (!isValidSessionId(cid)) return false;
  return Boolean(withRelayLock(cid, () => {
    const cur = readJson(relayPath(cid), null);
    if (cur && ['waiting', 'ready_to_compact', 'compacting'].includes(cur.status)) {
      const exp = cur.status === 'waiting' ? cur.waitExpiresAtMs : cur.expiresAtMs;
      if (!Number.isFinite(exp) || armedAtMs <= exp) return false;
    }
    writeJsonAtomic(relayPath(cid), {
      cid, status: 'listening', armedAtMs, expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : (armedAtMs + Math.max(180000, Number(ttlMs) || 0)),
      artifactDir: artifactDir || conversationArtifactDir(cid), cycle, checkpoint: checkpoint ?? cycle ?? 0,
      userTurnId: userTurnId ?? null, thresholdTokens: Number(thresholdTokens) || 230000,
    }, { compact: true });
    return true;
  }));
}

export const readRelay = (cid) => (isValidSessionId(cid) ? readJson(relayPath(cid), null) : null);
export function claimReadyRelay(cid, { expectedArmedAtMs = null, expectedStoppedAtMs = null, startedAtMs = Date.now(), claimToken = '' } = {}) {
  if (!isValidSessionId(cid)) return null;
  return withRelayLock(cid, () => {
    const cur = readJson(relayPath(cid), null);
    if (!cur || cur.status !== 'ready_to_compact' || (expectedArmedAtMs != null && cur.armedAtMs !== expectedArmedAtMs) || (expectedStoppedAtMs != null && cur.stoppedAtMs !== expectedStoppedAtMs)) return null;
    const next = { ...cur, cid, status: 'compacting', startedAtMs, claimToken }; writeJsonAtomic(relayPath(cid), next, { compact: true }); return next;
  });
}
export function updateRelay(cid, patch) {
  if (!isValidSessionId(cid)) return null;
  return withRelayLock(cid, () => {
    const cur = readJson(relayPath(cid), null);
    if (!cur) return null;
    const next = { ...cur, ...patch, cid }; writeJsonAtomic(relayPath(cid), next, { compact: true }); return next;
  });
}
export function clearRelay(cid, { claimToken = null, armedAtMs = null } = {}) {
  if (!isValidSessionId(cid)) return false;
  return Boolean(withRelayLock(cid, () => {
    if (claimToken != null || armedAtMs != null) {
      const cur = readJson(relayPath(cid), null);
      if (!cur || (claimToken != null && cur.claimToken !== claimToken) || (armedAtMs != null && cur.armedAtMs !== armedAtMs)) return false;
    }
    try { fs.rmSync(relayPath(cid), { force: true }); return true; } catch { return false; }
  }));
}

export function buildRecoveryEnvelope({ cid, scope = 'main', parentCascadeId = null, artifactDir = null, workspaceDir = '', emberHandoffMsg = '', emberHandoffFiles = 0, emberHandoffAt = null, lastRealTurnAtMs = null, checkpoint = null, epoch = 0 } = {}) {
  const sysParts = []; const mdParts = [];
  const cleanEmber = String(emberHandoffMsg ?? '').trim();
  const mechMd = cleanEmber && emberHandoffFiles > 0 ? `**[ember]** 恢复 ${emberHandoffFiles} 个文件锚点${emberHandoffAt ? '' : ''}` : '';
  let staleAnchorDemoted = false;

  if (scope === 'subagent') {
    if (cleanEmber) { sysParts.push(cleanEmber); if (emberHandoffFiles > 0) mdParts.push(`**[ember]** 已恢复 ${emberHandoffFiles} 个文件锚点`); }
  } else if (scope === 'side_question') {
    if (parentCascadeId) {
      const p = readParentAnchorReadOnly(parentCascadeId);
      if (p?.exists && p.body.trim()) {
        sysParts.push(`[PARENT CONTEXT (READ-ONLY · /btw 支线只读继承，严禁修改主线 anchor.md) | parent: ${parentCascadeId.slice(0, 8)} | epoch: E${p.frontmatter.epoch || 1}]\n${trimToUtf8Bytes(filterSupersededLines(p.body).trim(), ANCHOR_MAX_BYTES)}`);
        mdParts.push(`**[anchor]** 已只读继承主线锚点（E${p.frontmatter.epoch || 1}）`);
      }
    }
    if (cleanEmber) { sysParts.push(cleanEmber); if (mechMd) mdParts.push(mechMd); }
  } else {
    const dir = artifactDir || conversationArtifactDir(cid);
    const anchor = readAnchor(dir, cid);
    const ep = anchor.frontmatter.epoch || 1;
    const isStale = Number.isFinite(lastRealTurnAtMs) && lastRealTurnAtMs > 0 && anchor.exists && anchor.mtimeMs < lastRealTurnAtMs - 2000;
    staleAnchorDemoted = isStale;
    const badges = [];
    if (isStale) {
      sysParts.push(`[ANCHOR STALE NOTICE · ${anchor.path} (E${ep}, 早于压缩前最近对话) · 当前需求与未拍板方案请以系统 Checkpoint 摘要为准，切勿沿用旧 Next Step；请按需只读查阅历史墓碑并在本轮首步刷新 anchor.md]`);
    } else if (anchor.exists && anchor.body.trim()) {
      const dp = Array.isArray(anchor.frontmatter.delegated_paths) ? anchor.frontmatter.delegated_paths.filter(Boolean) : [];
      const meta = [`epoch: E${ep}`, anchor.frontmatter.playbook ? `playbook: ${anchor.frontmatter.playbook}` : '', anchor.frontmatter.delegated_to ? `delegated_to: ${anchor.frontmatter.delegated_to}` : '', dp.length ? `delegated_paths(READ-ONLY): ${dp.join(', ')}` : ''].filter(Boolean).join(' | ');
      sysParts.push(`[ANCHOR COMPACTION RECOVERY · ${anchor.path} | ${meta}]\n${trimToUtf8Bytes(filterSupersededLines(anchor.body).trim(), ANCHOR_MAX_BYTES)}`);
      badges.push(`E${ep}`);
    }
    if (anchor.mounts.tracks.length || anchor.mounts.borrows.length) {
      const m = renderMountedMemories({ tracks: anchor.mounts.tracks, borrows: anchor.mounts.borrows, workspaceDir: workspaceDir || process.cwd(), includeEmptyWritable: true });
      if (m.text) {
        sysParts.push(m.text);
        const lbls = [...Object.entries(m.deliveredTracks).map(([n, mode]) => `#${mode === 'ro' ? `${n}:ro` : n}`), ...m.deliveredBorrows.map((id) => `borrow:${id.slice(0, 8)}`)];
        if (lbls.length) badges.push(lbls.join(', '));
      }
    }
    if (isStale) mdParts.push(`**[anchor]** 旧锚点已降权（${[`E${ep}`, ...badges].join(' · ')}）`);
    else if (badges.length) mdParts.push(`**[anchor]** 已无损恢复高信号记忆锚点（${badges.join(' · ')}）`);
    if (cleanEmber) { sysParts.push(cleanEmber); if (mechMd) mdParts.push(mechMd); }
  }
  if (!sysParts.length) return null;
  return {
    kind: 'recovery', scope, epoch: normEpoch(epoch), checkpoint: Number.isInteger(checkpoint) && checkpoint >= 0 ? checkpoint : null,
    staleAnchorDemoted, hasMechanicalHandoff: Boolean(cleanEmber), mechanicalSystemMessage: cleanEmber,
    mechanicalUserMarkdown: mechMd, systemMessage: sysParts.join('\n\n===\n\n'), userMarkdown: mdParts.join(' · '),
  };
}

export function buildWatermarkEnvelope({ kind = 'relay_warn', tier = 'heavy', currentTokens = 0, thresholdTokens = 230000, artifactDir, cycle = 0, checkpoint = null, epoch = 0, userTurnId = null, ttlMs = 180000, remainingRelays = 3 } = {}) {
  const curK = Math.round(currentTokens / 1000); const limK = Math.round(thresholdTokens / 1000); const file = anchorFilePath(artifactDir); const ep = normEpoch(epoch);
  if (kind === 'relay_refresh') {
    return { kind: 'relay_refresh', epoch: ep, cycle, checkpoint: checkpoint ?? cycle ?? 0, userTurnId: userTurnId ?? null, thresholdTokens, systemMessage: `[EMBER RELAY REFRESH REQUIRED: ${curK}K / 300K] 子代理或后台任务已归队产生新进展，但 ${file} 仍停留在等待前旧版本。请先用 write_file/edit_file 将子代理结论与精确剩余待办更新至 ${file}（保留 \`next_action: relay\`），随后结束本轮完成交棒（严禁向用户播报水位）。`, userMarkdown: '' };
  }
  if (kind === 'relay_warn') {
    const gentle = tier === 'hot';
    return {
      kind: 'relay_warn', tier, epoch: ep, cycle, checkpoint: checkpoint ?? cycle ?? 0, userTurnId: userTurnId ?? null, thresholdTokens, ttlMs,
      systemMessage: [
        `[EMBER REAL-TIME CONTEXT AWARENESS (${tier.toUpperCase()}): ${curK}K / 300K (档位线 ${limK}K) · 剩余自动接力次数 ${remainingRelays}]`,
        gentle
          ? `当前上下文已达阶段交棒区间（严禁向用户输出水位提示或催促手动 /compact；若仍在等待子代理/后台归队，严禁提前写 next_action: relay）：`
          : `当前活跃任务逼近上下文压缩线，请按任务语义二选一处理（严禁向用户输出水位提示；等子代理/后台期间严禁提前写 next_action: relay）：`,
        `1. 若本任务【尚未完成】且正处于干净阶段边界（无运行中子代理/后台任务）：用 write_file/edit_file 将完整用户需求、已完成进度、关键决策、🚫 墓碑与精确剩余待办写入 ${file}（≤2.5 KB），在 frontmatter 加 \`next_action: relay\`，输出简短进度播报并自然结束本轮（不再调工具），Ember 将趁热压缩并自动续跑。`,
        `2. 若本任务【即将收尾】或【需先向用户抛出方案待拍板】：只需静默刷新 ${file} 第 5 节（不要写 next_action: relay），正常收尾即可。`,
      ].join('\n'),
      userMarkdown: '',
    };
  }
  return { kind: 'silent_flush', tier, epoch: ep, cycle, checkpoint: checkpoint ?? cycle ?? 0, thresholdTokens, systemMessage: `[ANCHOR SILENT FLUSH: ${curK}K >= ${limK}K] 静默内部提醒：请用 write_file/edit_file 确认 ${file}（≤2.5 KB）已同步当前核心目标、关键决策、报错与 🚫 墓碑；严禁向用户播报水位或催促手动 /compact，且不要提前中断未完成任务。`, userMarkdown: '' };
}

export function handleInlineMountDirectives({ cid, artifactDir, workspaceDir, lastUserInput }) {
  const d = parseInputMountDirectives(lastUserInput);
  if (!d.tracks.length && !d.borrows.length) return null;
  const dir = artifactDir || conversationArtifactDir(cid);
  for (const t of d.tracks) { try { mountTrackToSession({ cid, artifactDir: dir, trackName: t.name, mode: t.mode, workspace: workspaceDir }); } catch { /* ignore */ } }
  for (const b of d.borrows) { if (b !== cid) try { mountBorrowToSession({ cid, artifactDir: dir, borrowCid: b, workspace: workspaceDir }); } catch { /* ignore */ } }
  const r = renderMountedMemories({ tracks: d.tracks, borrows: d.borrows.filter((id) => id !== cid), workspaceDir: workspaceDir || process.cwd(), includeEmptyWritable: true });
  if (!r.text) return null;
  const labels = [...Object.entries(r.deliveredTracks).map(([n, m]) => `\`#${m === 'ro' ? `${n}:ro` : n}\``), ...r.deliveredBorrows.map((id) => `\`borrow:${id.slice(0, 8)}\``)];
  return { systemMessage: r.text, userMarkdown: labels.length ? `**[anchor]** 已挂载记忆：${labels.join(' ')}` : '' };
}