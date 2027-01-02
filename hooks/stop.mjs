#!/usr/bin/env node
/** Zero-Static-Import Stop Hook for agy-ember v5.2 (Pipe `settled` + Channel A/B relay + `waiting`). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const SID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const RELAY_RE = /^[ \t]*next_action[ \t]*:[ \t]*['"]?relay['"]?[ \t]*(?:#.*)?$/im;
const env = process.env;
const emit = (o) => process.stdout.write(JSON.stringify(o));
const home = () => env.EMBER_HOME || env.ANCHOR_HOME || os.homedir();
const dataDirOf = () => env.EMBER_DATA_DIR || env.PLUGIN_DATA || path.join(home(), '.gemini', 'antigravity', 'plugin_data', 'agy-ember');
const brainDirOf = () => env.ANCHOR_BRAIN_DIR || path.join(home(), '.gemini', 'antigravity', 'brain');
const sha12 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const ret = (o = {}) => ({ relayReady: false, voluntaryRelay: false, anchorSig: null, cancelled: false, ...o });

function probeSig(artDir) {
  const f = path.join(artDir, 'scratch', 'anchor.md');
  let fd = null;
  try {
    fd = fs.openSync(f, 'r');
    const b = Buffer.allocUnsafe(512);
    const h = b.subarray(0, fs.readSync(fd, b, 0, 512, 0)).toString('utf8').replace(/\r\n/g, '\n');
    if (!h.startsWith('---\n')) return null;
    const e = h.indexOf('\n---', 4);
    return RELAY_RE.test(e >= 0 ? h.slice(4, e) : h.slice(4)) ? sha12(fs.readFileSync(f, 'utf8')) : null;
  } catch { return null; }
  finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}

function notifyIpc(dir, msg) {
  let token = '';
  try { token = fs.readFileSync(path.join(dir, 'ipc.token'), 'utf8').trim(); } catch { return Promise.resolve(); }
  if (!token) return Promise.resolve();
  const h = sha12(path.resolve(dir));
  const ep = process.platform === 'win32' ? `\\\\.\\pipe\\agy-ember-v5-${h}` : path.join(os.tmpdir(), `agy-ember-v5-${h}.sock`);
  return new Promise((res) => {
    let done = false;
    const s = net.createConnection(ep);
    const end = () => { if (!done) { done = true; clearTimeout(t); try { s.destroy(); } catch {} res(); } };
    const t = setTimeout(end, 60); t.unref?.();
    s.once('connect', () => { try { s.write(`${JSON.stringify({ ...msg, token })}\n`); } catch { end(); } });
    s.once('data', end); s.once('error', end); s.once('close', end);
  });
}

async function evalGate(dir, cid, p, hint) {
  const art = hint || path.join(brainDirOf(), cid);
  const clean = p.terminationReason === 'NO_TOOL_CALL';
  const nonMain = Boolean(p.isSubagent || p.subagentType || p.parentConversationId || p.isSideQuestion || p.isBtw);
  const rf = path.join(dir, 'relay', `${cid}.json`);
  let has = false;
  try { fs.statSync(rf); has = true; } catch {}
  if (!has) { const s = !nonMain ? probeSig(art) : null; return ret({ voluntaryRelay: Boolean(clean && s), anchorSig: s, cancelled: !clean }); }
  const [mb, mem, { writeJsonAtomic }] = await Promise.all([import('../src/mailbox.mjs'), import('../src/memory.mjs'), import('../src/paths.mjs')]);
  const rm = () => { try { fs.rmSync(rf, { force: true }); } catch {} };
  if (!clean) { let busy = false; mb.withRelayLock(cid, () => { if (mb.readRelay(cid)?.status === 'compacting') busy = true; else rm(); }); return busy ? ret() : ret({ anchorSig: !nonMain ? probeSig(art) : null, cancelled: true }); }
  if (p.fullyIdle !== true) {
    const s = !nonMain ? probeSig(art) : null;
    mb.withRelayLock(cid, () => {
      const r = mb.readRelay(cid);
      if (!r) { rm(); return; }
      if (r.status === 'listening' || r.status === 'waiting') {
        const w = r.waitExpiresAtMs ?? (Date.now() + 600000);
        writeJsonAtomic(rf, { ...r, status: 'waiting', artifactDir: hint || r.artifactDir || art, ...(s && !r.anchorSig ? { anchorSig: s } : {}), waitExpiresAtMs: w, expiresAtMs: Math.max(Number(r.expiresAtMs) || 0, w) }, { compact: true });
      }
    });
    return ret({ voluntaryRelay: Boolean(s), anchorSig: s });
  }
  let clr = null;
  const out = mb.withRelayLock(cid, () => {
    const r = mb.readRelay(cid);
    if (!r) { rm(); return {}; }
    const eff = hint || r.artifactDir || art;
    if (r.status === 'ready_to_compact') return { relayReady: true, anchorSig: r.anchorSig ?? null, armedAtMs: r.armedAtMs ?? null };
    if (r.status === 'waiting') { const s = !nonMain ? probeSig(eff) : null; return { voluntaryRelay: Boolean(s), anchorSig: s }; }
    if (r.status !== 'listening') return {};
    let st; try { st = fs.statSync(path.join(eff, 'scratch', 'anchor.md')); } catch { rm(); return {}; }
    if (st.mtimeMs < Math.floor(Number(r.armedAtMs) || 0) - 50) { rm(); return {}; }
    const a = mem.readAnchor(eff, cid);
    if (!a.exists || a.frontmatter.next_action !== 'relay') { rm(); return {}; }
    const anchorSig = sha12(a.raw);
    if (Number.isFinite(r.expiresAtMs) && Date.now() > r.expiresAtMs) { rm(); return { voluntaryRelay: !nonMain, anchorSig }; }
    writeJsonAtomic(rf, { ...r, status: 'ready_to_compact', anchorSig, artifactDir: eff, stoppedAtMs: Date.now() }, { compact: true });
    clr = eff;
    return { relayReady: true, anchorSig, armedAtMs: r.armedAtMs ?? null };
  }) ?? {};
  if (out.relayReady && clr) mem.clearAnchorNextAction(clr, cid);
  return ret(out);
}

async function main() {
  let p; try { const r = fs.readFileSync(0, 'utf8'); if (!r.trim()) return emit({}); p = JSON.parse(r); } catch { return emit({}); }
  const cid = typeof p?.conversationId === 'string' ? p.conversationId.trim() : '';
  if (!cid || !SID_RE.test(cid)) return emit({});
  const dir = dataDirOf();
  const artifactDir = (typeof p.artifactDirectoryPath === 'string' && p.artifactDirectoryPath.trim()) || null;
  await notifyIpc(dir, { type: 'settled', cid, terminationReason: p.terminationReason ?? null, fullyIdle: p.fullyIdle === true, artifactDir, ...(await evalGate(dir, cid, p, artifactDir)) });
  return emit({});
}

main().catch(() => emit({})).finally(() => { process.exitCode = 0; });