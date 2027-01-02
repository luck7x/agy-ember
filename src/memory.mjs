/** High-signal semantic memory store (`anchor.md` <= 2.5 KB, Named Tracks <= 6 KB, `sessions-index.json` <= 50). */
import fs from 'node:fs';
import path from 'node:path';
import { verifyTrackFingerprints } from './fingerprints.mjs';
import {
  anchorFilePath, archivedTracksDir, assertValidSessionId, assertValidTrackName, conversationArtifactDir,
  ensureDir, isValidSessionId, isValidTrackName, readJson, sessionsIndexPath, trackDir, trackInboxPath,
  trackMemoryPath, tracksDir, tracksIndexPath, writeJsonAtomic, writeTextAtomic,
} from './paths.mjs';

export const ANCHOR_MAX_BYTES = 2560;
export const TRACK_MEMORY_MAX_BYTES = 6144;
export const MAX_SESSIONS_INDEX = 50;

const SUPERSEDED_RE = /\[superseded:[^\]]*\]/i;
const TRACK_DIR_RE = /(?:^|\s)#track:([^\s#,;]+)/gi;
const BORROW_DIR_RE = /(?:^|\s)#borrow:([^\s#,;]+)/gi;
const ANCHOR_ORDER = ['title', 'epoch', 'playbook', 'tracks', 'borrow_sessions', 'delegated_to', 'delegated_paths', 'next_action'];
const TRACK_ORDER = ['track', 'description', 'current_epoch'];
const YAML_RES_RE = /^(?:true|false|null|~|-?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?)$/i;
const YAML_UNSAFE_RE = /[:#[\]{},"'\\`\r\n\t]|^\s|\s$|^[-?&*!|>%@]/;

const toScalar = (v) => ((v === null || v === undefined || typeof v === 'object') ? '' : String(v));
const toArr = (v) => (Array.isArray(v) ? v.map((x) => toScalar(x).trim()).filter(Boolean) : (toScalar(v).trim() ? [toScalar(v).trim()] : []));

function stripComment(raw) {
  let sq = false; let dq = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (dq && ch === '\\') { i += 1; continue; }
    if (ch === "'" && !dq) sq = !sq;
    else if (ch === '"' && !sq) dq = !dq;
    else if (ch === '#' && !sq && !dq && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function unquote(val) {
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { const p = JSON.parse(s); if (typeof p === 'string') return p; } catch { /* ignore */ }
    return s.slice(1, -1);
  }
  return (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1).replace(/''/g, "'") : s;
}

function splitInlineArr(inner) {
  const items = []; let cur = ''; let sq = false; let dq = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (dq && ch === '\\') { cur += ch + (inner[i + 1] ?? ''); i += 1; continue; }
    if (ch === "'" && !dq) { sq = !sq; cur += ch; }
    else if (ch === '"' && !sq) { dq = !dq; cur += ch; }
    else if (ch === ',' && !sq && !dq) { items.push(cur); cur = ''; }
    else cur += ch;
  }
  items.push(cur);
  return items.map((x) => unquote(x).trim()).filter(Boolean);
}

function parseYamlVal(raw) {
  const c = stripComment(raw);
  if (!c || c === 'null' || c === '~') return '';
  if (c.startsWith('[') && c.endsWith(']')) { const inner = c.slice(1, -1).trim(); return inner ? splitInlineArr(inner) : []; }
  if (/^-?\d+$/.test(c)) return Number.parseInt(c, 10);
  if (c === 'true') return true;
  if (c === 'false') return false;
  return unquote(c);
}

export function parseMarkdownDocument(rawText) {
  const norm = String(rawText ?? '').replace(/\r\n/g, '\n');
  if (!norm.startsWith('---\n')) return { frontmatter: {}, body: norm, hasFrontmatter: false };
  const close = /\n---(?:\n|$)/.exec(norm.slice(3));
  if (!close) return { frontmatter: {}, body: norm, hasFrontmatter: false };
  const fm = {}; let listKey = null;
  for (const rawLine of norm.slice(4, 3 + close.index).split('\n')) {
    const t = rawLine.trim();
    if (!t || t.startsWith('#')) continue;
    if (listKey && /^-\s+/.test(t)) { const it = unquote(stripComment(t.replace(/^-\s+/, ''))).trim(); if (it) fm[listKey].push(it); continue; }
    const col = rawLine.indexOf(':');
    if (col <= 0) { listKey = null; continue; }
    const k = rawLine.slice(0, col).trim(); const v = rawLine.slice(col + 1);
    if (!stripComment(v)) { fm[k] = []; listKey = k; } else { fm[k] = parseYamlVal(v); listKey = null; }
  }
  for (const k of ['title', 'playbook', 'delegated_to', 'next_action', 'track', 'description']) {
    if (Array.isArray(fm[k]) && !fm[k].length) fm[k] = '';
  }
  return { frontmatter: fm, body: norm.slice(3 + close.index + close[0].length), hasFrontmatter: true };
}

const fmtScalar = (raw) => { const s = String(raw ?? ''); return (!s || YAML_RES_RE.test(s) || YAML_UNSAFE_RE.test(s)) ? JSON.stringify(s) : s; };
const fmtVal = (v) => (Array.isArray(v) ? `[${v.map(fmtScalar).join(', ')}]` : ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' ? String(v) : (v == null ? '""' : fmtScalar(v))));

export function serializeMarkdownDocument(fm, body, order = ANCHOR_ORDER) {
  const keys = [...order.filter((k) => Object.prototype.hasOwnProperty.call(fm, k) && fm[k] !== undefined), ...Object.keys(fm).filter((k) => !order.includes(k) && fm[k] !== undefined)];
  const clean = String(body ?? '').replace(/^\n+/, '');
  return `---\n${keys.map((k) => `${k}: ${fmtVal(fm[k])}`).join('\n')}\n---\n${clean}${clean.endsWith('\n') ? '' : '\n'}`;
}

export const filterSupersededLines = (md) => String(md ?? '').split(/\r?\n/).filter((l) => !SUPERSEDED_RE.test(l)).join('\n');

export function trimToUtf8Bytes(text, maxBytes) {
  const str = String(text ?? '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const suffix = '\n… [trimmed to byte budget]';
  const target = Math.max(64, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const kept = []; let used = 0;
  for (const line of str.split('\n')) {
    const b = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (used + b > target) {
      if (!kept.length) {
        let acc = ''; let accB = 0;
        for (const ch of Array.from(line)) { const cb = Buffer.byteLength(ch, 'utf8'); if (accB + cb > target) break; acc += ch; accB += cb; }
        kept.push(acc);
      }
      break;
    }
    kept.push(line); used += b;
  }
  return `${kept.join('\n')}${suffix}`;
}

export function parseTrackMountSpec(spec) {
  if (typeof spec !== 'string') return null;
  const t = spec.trim(); if (!t) return null;
  let mode = 'rw'; let name = t;
  if (t.toLowerCase().endsWith(':ro')) { mode = 'ro'; name = t.slice(0, -3); }
  else if (t.toLowerCase().endsWith(':rw')) { mode = 'rw'; name = t.slice(0, -3); }
  return isValidTrackName(name) ? { name, mode, spec: mode === 'ro' ? `${name}:ro` : name, mountKey: `track:${name}:${mode}` } : null;
}

export function parseInputMountDirectives(userText) {
  const text = String(userText ?? ''); const tracks = []; const borrows = []; const rejected = [];
  TRACK_DIR_RE.lastIndex = 0; let m;
  while ((m = TRACK_DIR_RE.exec(text)) !== null) { const p = parseTrackMountSpec(m[1]); if (p) tracks.push(p); else rejected.push(`#track:${m[1]}`); }
  BORROW_DIR_RE.lastIndex = 0;
  while ((m = BORROW_DIR_RE.exec(text)) !== null) { const c = m[1].trim(); if (isValidSessionId(c)) borrows.push(c); else rejected.push(`#borrow:${c}`); }
  return { tracks, borrows, rejected };
}

export function mergeMountSpecs(fmTracks = [], fmBorrows = [], input = null) {
  const tMap = new Map();
  for (const raw of toArr(fmTracks)) { const p = parseTrackMountSpec(raw); if (p) tMap.set(p.name, p); }
  for (const p of input?.tracks ?? []) tMap.set(p.name, p);
  const bSet = new Set();
  for (const c of [...toArr(fmBorrows), ...(input?.borrows ?? [])]) if (isValidSessionId(c)) bSet.add(c);
  return { tracks: [...tMap.values()], borrows: [...bSet] };
}

export function extractGoalHeadline(body, fm = {}, fallbackCid = '') {
  if (typeof fm?.title === 'string' && fm.title.trim()) return fm.title.trim();
  let inGoal = false; let fence = false;
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const l = raw.trim();
    if (/^(?:`{3,}|~{3,})/.test(l)) { fence = !fence; continue; }
    if (!fence && /^#{1,2}\s+(?:1\.|Goal)/i.test(l)) { inGoal = true; continue; }
    if (!fence && inGoal && /^#{1,2}\s+/.test(l)) break;
    if (inGoal && l) { const c = l.replace(/^[-*+]\s+/, '').trim(); if (c && !c.startsWith('<!--')) return c.slice(0, 120); }
  }
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const l = raw.trim();
    if (l && !l.startsWith('#') && !l.startsWith('---')) return l.replace(/^[-*+]\s+/, '').slice(0, 120);
  }
  return fallbackCid ? `会话 ${String(fallbackCid).slice(0, 8)}` : '未命名会话记忆';
}

export function parseAnchorSections(body) {
  const sections = []; let cur = null; let fence = false;
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(t)) { fence = !fence; if (cur) cur.lines.push(line); continue; }
    const h = !fence ? /^#{1,2}\s+(.+)$/.exec(t) : null;
    if (h) {
      if (cur) sections.push({ title: cur.title, isTombstone: cur.isTombstone, content: cur.lines.join('\n').trim() });
      const title = h[1].trim();
      cur = { title, isTombstone: /tombstone|🚫|废弃|否决/i.test(title), lines: [] };
    } else if (cur) cur.lines.push(line);
  }
  if (cur) sections.push({ title: cur.title, isTombstone: cur.isTombstone, content: cur.lines.join('\n').trim() });
  return sections;
}

export function defaultAnchorTemplate({ title = '', tracks = [], borrowSessions = [] } = {}) {
  const body = ['## 1. Goal & Frozen Scope', '- 待记录核心目标与边界', '', '## 2. 🚫 Tombstones & Rejected Paths (DO NOT REVERT)', '', '## 3. Active Decisions (Latest-Wins)', '', '## 4. Live Blockers & Verbatim Errors', '', '## 5. Multi-AI Boundary & Next Step', ''].join('\n');
  return serializeMarkdownDocument({ title, epoch: 1, playbook: '', tracks, borrow_sessions: borrowSessions, delegated_to: '', delegated_paths: [] }, body, ANCHOR_ORDER);
}

const normAnchorFm = (fm) => ({
  ...fm, title: toScalar(fm.title), epoch: Number(fm.epoch) > 0 ? Math.trunc(Number(fm.epoch)) : 1,
  playbook: toScalar(fm.playbook), tracks: toArr(fm.tracks), borrow_sessions: toArr(fm.borrow_sessions),
  delegated_to: toScalar(fm.delegated_to), delegated_paths: toArr(fm.delegated_paths),
  next_action: toScalar(fm.next_action).trim().toLowerCase(),
});

export function readAnchor(artifactDir, fallbackCid = '') {
  const file = anchorFilePath(artifactDir);
  let stat = null;
  try { stat = fs.statSync(file); } catch {
    return {
      exists: false, path: file, bytes: 0, mtimeMs: 0, updatedAt: null, raw: '',
      frontmatter: normAnchorFm({}), body: '', headline: fallbackCid ? `会话 ${String(fallbackCid).slice(0, 8)}` : '未初始化锚点',
      sections: [], mounts: { tracks: [], borrows: [] },
    };
  }
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = parseMarkdownDocument(raw);
  const fm = normAnchorFm(parsed.frontmatter);
  return {
    exists: true, path: file, bytes: Buffer.byteLength(raw, 'utf8'), mtimeMs: Math.trunc(stat.mtimeMs),
    updatedAt: new Date(stat.mtimeMs).toISOString(), raw, frontmatter: fm, body: parsed.body,
    headline: extractGoalHeadline(parsed.body, fm, fallbackCid), sections: parseAnchorSections(parsed.body),
    mounts: mergeMountSpecs(fm.tracks, fm.borrow_sessions),
  };
}

export function clearAnchorNextAction(artifactDir, cid = '') {
  const cur = readAnchor(artifactDir, cid);
  if (!cur.exists || !cur.frontmatter.next_action) return false;
  const parsed = parseMarkdownDocument(cur.raw);
  const fm = { ...parsed.frontmatter }; delete fm.next_action;
  writeTextAtomic(cur.path, serializeMarkdownDocument(fm, parsed.body, ANCHOR_ORDER));
  return true;
}

export function readParentAnchorReadOnly(parentCid) {
  if (!isValidSessionId(parentCid)) return null;
  const dir = readSessionsIndex().find((i) => i?.cid === parentCid)?.artifactDir || conversationArtifactDir(parentCid);
  const anchor = readAnchor(dir, parentCid);
  return anchor.exists ? { ...anchor, parentCid } : null;
}

const countBullets = (md) => parseMarkdownDocument(md).body.split(/\r?\n/).filter((l) => /^\s*[-*+]\s+\S/.test(l) && !SUPERSEDED_RE.test(l)).length;

export function readTrack(trackName, { workspaceDir = process.cwd(), verifyFingerprints = true, persistFingerprints = true } = {}) {
  if (!isValidTrackName(trackName)) return null;
  const memFile = trackMemoryPath(trackName); const inboxFile = trackInboxPath(trackName);
  let stat = null; try { stat = fs.statSync(memFile); } catch { /* absent */ }
  let inboxRaw = ''; try { inboxRaw = fs.readFileSync(inboxFile, 'utf8'); } catch { /* absent */ }
  const inboxPendingCount = countBullets(inboxRaw);
  if (!stat) {
    return { exists: false, name: trackName, memoryPath: memFile, inboxPath: inboxFile, bytes: 0, updatedAt: null, frontmatter: { track: trackName, description: '', current_epoch: 1 }, raw: '', activeMarkdown: '', gotchaCount: 0, inboxPendingCount, inboxRaw, staleCount: 0, staleItems: [] };
  }
  const raw = fs.readFileSync(memFile, 'utf8');
  const parsed = parseMarkdownDocument(raw);
  const fm = { ...parsed.frontmatter, track: trackName, description: toScalar(parsed.frontmatter.description), current_epoch: Number(parsed.frontmatter.current_epoch) > 0 ? Math.trunc(Number(parsed.frontmatter.current_epoch)) : 1 };
  const verified = verifyFingerprints
    ? verifyTrackFingerprints({ trackName, markdownContent: raw, workspaceDir, persist: persistFingerprints })
    : { renderedMarkdown: filterSupersededLines(raw), staleCount: 0, staleItems: [] };
  return {
    exists: true, name: trackName, memoryPath: memFile, inboxPath: inboxFile, bytes: Buffer.byteLength(raw, 'utf8'),
    updatedAt: new Date(stat.mtimeMs).toISOString(), frontmatter: fm, raw,
    activeMarkdown: trimToUtf8Bytes(parseMarkdownDocument(verified.renderedMarkdown).body.trim(), TRACK_MEMORY_MAX_BYTES),
    gotchaCount: countBullets(verified.renderedMarkdown), inboxPendingCount, inboxRaw, staleCount: verified.staleCount, staleItems: verified.staleItems,
  };
}

export function readBorrowedSession(cid) {
  if (!isValidSessionId(cid)) return null;
  const artDir = readSessionsIndex().find((i) => i?.cid === cid)?.artifactDir || conversationArtifactDir(cid);
  const a = readAnchor(artDir, cid);
  return a.exists
    ? { exists: true, cid, path: a.path, headline: a.headline, epoch: a.frontmatter.epoch, updatedAt: a.updatedAt, activeBody: trimToUtf8Bytes(filterSupersededLines(a.body).trim(), ANCHOR_MAX_BYTES) }
    : { exists: false, cid, path: a.path, headline: `会话 ${cid.slice(0, 8)}（未找到 anchor.md）`, updatedAt: null, activeBody: '' };
}

export function renderMountedMemories({ tracks = [], borrows = [], workspaceDir = process.cwd(), includeEmptyWritable = false } = {}) {
  const blocks = []; const deliveredTracks = {}; const deliveredBorrows = [];
  for (const spec of tracks) {
    const info = readTrack(spec.name, { workspaceDir, verifyFingerprints: true, persistFingerprints: true });
    if (!info) continue;
    if (!info.exists) {
      if (spec.mode === 'rw' && includeEmptyWritable) {
        blocks.push(`[MOUNTED TRACK (READ-WRITE): ${spec.name}]\nmemory_path: ${info.memoryPath} | inbox_path: ${info.inboxPath}\n(尚未建档：新避坑请先写入 inbox.md，经 anchor-review 质检后升格至 memory.md)`);
        deliveredTracks[spec.name] = 'rw';
      }
      continue;
    }
    const header = spec.mode === 'ro'
      ? `[MOUNTED TRACK (READ-ONLY · 仅供借鉴，严禁回写修改原槽): ${spec.name} | epoch: E${info.frontmatter.current_epoch}]`
      : `[MOUNTED TRACK (READ-WRITE · 双向接力): ${spec.name} | epoch: E${info.frontmatter.current_epoch} | memory: ${info.memoryPath} | inbox: ${info.inboxPath}]`;
    const stale = info.staleCount > 0 ? `⚠️ 含 ${info.staleCount} 条 [STALE-CHECK] 指纹变动项：采信前请先 read_file 核对最新源码。` : '';
    blocks.push([header, stale, info.activeMarkdown].filter(Boolean).join('\n'));
    deliveredTracks[spec.name] = spec.mode;
  }
  for (const cid of borrows) {
    const b = readBorrowedSession(cid);
    if (!b?.exists || !b.activeBody) continue;
    blocks.push(`[BORROWED SESSION (READ-ONLY · 仅作参考，严禁写回原会话): ${cid} · ${b.headline}]\n${b.activeBody}`);
    deliveredBorrows.push(cid);
  }
  return { text: blocks.join('\n\n---\n\n'), deliveredTracks, deliveredBorrows };
}

export const buildMountedMemoriesBlock = (opts = {}) => renderMountedMemories(opts).text;

export function listTracks({ workspaceDir = process.cwd(), verifyFingerprints = false } = {}) {
  const root = tracksDir();
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === '_archived' || e.name.startsWith('.') || !isValidTrackName(e.name)) continue;
    const info = readTrack(e.name, { workspaceDir, verifyFingerprints, persistFingerprints: false });
    if (info) out.push(info);
  }
  return out.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')) || a.name.localeCompare(b.name));
}

export function refreshTracksIndex() {
  const tracks = listTracks({ verifyFingerprints: false });
  const lines = ['# agy-ember Global Named Tracks Index', '', '> 零上下文税目录索引：永不自动注入模型上下文，仅按需读取。', '', '| Track | Epoch | Gotchas | Inbox 待审 | Updated | Description |', '|---|---:|---:|---:|---|---|'];
  for (const t of tracks) lines.push(`| \`${t.name}\` | E${t.frontmatter.current_epoch ?? 1} | ${t.gotchaCount} | ${t.inboxPendingCount} | ${t.updatedAt ? t.updatedAt.slice(0, 10) : '-'} | ${(t.frontmatter.description || '-').replace(/\|/g, '\\|')} |`);
  if (!tracks.length) lines.push('| *(暂无已创建记忆槽)* | - | 0 | 0 | - | - |');
  writeTextAtomic(tracksIndexPath(), `${lines.join('\n')}\n`);
  return tracks;
}

export function createTrack(name, { description = '' } = {}) {
  assertValidTrackName(name);
  ensureDir(trackDir(name));
  if (!fs.existsSync(trackMemoryPath(name))) writeTextAtomic(trackMemoryPath(name), serializeMarkdownDocument({ track: name, description, current_epoch: 1 }, '## 🚫 Workflow Tombstones\n\n## ⚡ Verified Gotchas\n', TRACK_ORDER));
  if (!fs.existsSync(trackInboxPath(name))) writeTextAtomic(trackInboxPath(name), `# ${name} · 草稿池 (Staging Inbox)\n\n<!-- 待 anchor-review 质检后升格至 memory.md -->\n`);
  refreshTracksIndex();
  return readTrack(name, { verifyFingerprints: false });
}

export function archiveTrack(name) {
  assertValidTrackName(name);
  const src = trackDir(name);
  if (!fs.existsSync(src)) throw new Error(`Track "${name}" does not exist`);
  const dest = path.join(archivedTracksDir(), `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  ensureDir(archivedTracksDir()); fs.renameSync(src, dest); refreshTracksIndex();
  return { name, archivedTo: dest };
}

export const readSessionsIndex = () => { const list = readJson(sessionsIndexPath(), []); return Array.isArray(list) ? list : []; };

export function upsertSessionsIndex({ cid, artifactDir, workspace = '', anchor = null }) {
  if (!isValidSessionId(cid)) return { ok: false, list: [] };
  const all = readSessionsIndex();
  const prev = all.find((i) => i?.cid === cid) || null;
  const resolved = artifactDir || prev?.artifactDir || conversationArtifactDir(cid);
  const snap = anchor || readAnchor(resolved, cid);
  if (!snap.exists) return { ok: false, list: all };
  const entry = {
    cid, title: snap.frontmatter.title || '', goalHeadline: snap.headline, playbook: snap.frontmatter.playbook || '',
    epoch: snap.frontmatter.epoch || 1, workspace: (typeof workspace === 'string' && workspace.trim()) ? workspace.trim() : (prev?.workspace || ''),
    artifactDir: resolved, updatedAt: snap.updatedAt || new Date().toISOString(),
    tracks: snap.mounts.tracks.map((t) => t.spec), borrowSessions: snap.mounts.borrows, anchorBytes: snap.bytes,
  };
  const next = [entry, ...all.filter((i) => i?.cid !== cid)].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))).slice(0, MAX_SESSIONS_INDEX);
  try { writeJsonAtomic(sessionsIndexPath(), next, { compact: true }); return { ok: true, list: next }; } catch { return { ok: false, list: all }; }
}

export function updateAnchorFrontmatter({ cid, artifactDir, workspace = '', mutate }) {
  const resolved = artifactDir || conversationArtifactDir(cid);
  const cur = readAnchor(resolved, cid);
  const parsed = parseMarkdownDocument(cur.exists ? cur.raw : defaultAnchorTemplate());
  const fm = normAnchorFm(parsed.frontmatter);
  if (!fm.next_action) delete fm.next_action;
  mutate(fm);
  writeTextAtomic(anchorFilePath(resolved), serializeMarkdownDocument(fm, parsed.body, ANCHOR_ORDER));
  const updated = readAnchor(resolved, cid);
  if (cid && isValidSessionId(cid)) upsertSessionsIndex({ cid, artifactDir: resolved, workspace, anchor: updated });
  return updated;
}

export const renameSessionTitle = ({ cid, artifactDir, title, workspace = '' }) =>
  updateAnchorFrontmatter({ cid, artifactDir, workspace, mutate: (fm) => { fm.title = String(title ?? '').trim().slice(0, 120); } });

export function mountTrackToSession({ cid, artifactDir, trackName, mode = 'rw', description = '', workspace = '' }) {
  assertValidTrackName(trackName);
  const m = mode === 'ro' ? 'ro' : 'rw';
  if (m === 'rw' && !fs.existsSync(trackMemoryPath(trackName))) createTrack(trackName, { description });
  const spec = m === 'ro' ? `${trackName}:ro` : trackName;
  return updateAnchorFrontmatter({ cid, artifactDir, workspace, mutate: (fm) => { fm.tracks = [...fm.tracks.filter((i) => parseTrackMountSpec(i)?.name !== trackName), spec]; } });
}

export function unmountTrackFromSession({ cid, artifactDir, trackName, workspace = '' }) {
  assertValidTrackName(trackName);
  const resolved = artifactDir || conversationArtifactDir(cid);
  const cur = readAnchor(resolved, cid);
  return cur.exists ? updateAnchorFrontmatter({ cid, artifactDir: resolved, workspace, mutate: (fm) => { fm.tracks = fm.tracks.filter((i) => parseTrackMountSpec(i)?.name !== trackName); } }) : cur;
}

export function toggleSessionTrackMode({ cid, artifactDir, trackName, workspace = '' }) {
  assertValidTrackName(trackName);
  const resolved = artifactDir || conversationArtifactDir(cid);
  const found = readAnchor(resolved, cid).mounts.tracks.find((i) => i.name === trackName);
  if (!found) return null;
  const next = found.mode === 'ro' ? 'rw' : 'ro';
  if (next === 'rw' && !fs.existsSync(trackMemoryPath(trackName))) createTrack(trackName);
  const spec = next === 'ro' ? `${trackName}:ro` : trackName;
  updateAnchorFrontmatter({ cid, artifactDir: resolved, workspace, mutate: (fm) => { fm.tracks = fm.tracks.map((i) => (parseTrackMountSpec(i)?.name === trackName ? spec : i)); } });
  return next;
}

export function mountBorrowToSession({ cid, artifactDir, borrowCid, workspace = '' }) {
  assertValidSessionId(borrowCid);
  if (borrowCid === cid) throw new Error('Cannot borrow the current session itself');
  return updateAnchorFrontmatter({ cid, artifactDir, workspace, mutate: (fm) => { if (!fm.borrow_sessions.includes(borrowCid)) fm.borrow_sessions = [...fm.borrow_sessions, borrowCid]; } });
}

export function unmountBorrowFromSession({ cid, artifactDir, borrowCid, workspace = '' }) {
  assertValidSessionId(borrowCid);
  const resolved = artifactDir || conversationArtifactDir(cid);
  const cur = readAnchor(resolved, cid);
  return cur.exists ? updateAnchorFrontmatter({ cid, artifactDir: resolved, workspace, mutate: (fm) => { fm.borrow_sessions = fm.borrow_sessions.filter((id) => id !== borrowCid); } }) : cur;
}

export function promoteSessionToTrack({ cid, artifactDir, trackName, description = '', linkSession = true, workspace = '' }) {
  assertValidTrackName(trackName);
  const memFile = trackMemoryPath(trackName);
  if (fs.existsSync(memFile)) throw new Error(`Track "${trackName}" 已存在：请换用新名称，或挂载 #track:${trackName} 后经 inbox.md 审阅合入`);
  const resolved = artifactDir || conversationArtifactDir(cid);
  const anchor = readAnchor(resolved, cid);
  const today = new Date().toISOString().slice(0, 10);
  const tombstones = []; const gotchas = [];
  for (const sec of anchor.sections) {
    const bullets = sec.content.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[-*+]\s+\S/.test(l) && !SUPERSEDED_RE.test(l));
    if (sec.isTombstone) tombstones.push(...bullets);
    else if (/active decisions|决策/i.test(sec.title)) gotchas.push(...bullets);
  }
  const fmt = (items) => [...new Set(items.map((x) => { const s = x.replace(/^[-*+]\s+/, ''); return s.startsWith(`\`[${today}]\``) ? `- ${s}` : `- \`[${today}]\` ${s}`; }))].join('\n');
  const body = ['## 🚫 Workflow Tombstones', fmt(tombstones), '', '## ⚡ Verified Gotchas', fmt(gotchas), ''].filter((x, i, a) => x || a[i - 1]).join('\n');
  const doc = serializeMarkdownDocument({ track: trackName, description: description || anchor.headline, current_epoch: Math.max(1, anchor.frontmatter.epoch || 1) }, body, TRACK_ORDER);
  if (Buffer.byteLength(doc, 'utf8') > TRACK_MEMORY_MAX_BYTES) throw new Error(`升格失败：全文 ${Buffer.byteLength(doc, 'utf8')} B 超出 Track 6 KB 上限 (${TRACK_MEMORY_MAX_BYTES} B)`);
  ensureDir(trackDir(trackName));
  writeTextAtomic(memFile, doc);
  if (!fs.existsSync(trackInboxPath(trackName))) writeTextAtomic(trackInboxPath(trackName), `# ${trackName} · 草稿池 (Staging Inbox)\n\n<!-- 待 anchor-review 质检后升格至 memory.md -->\n`);
  refreshTracksIndex();
  return { track: readTrack(trackName, { verifyFingerprints: false }), anchor: linkSession ? mountTrackToSession({ cid, artifactDir: resolved, trackName, mode: 'rw', workspace }) : anchor };
}
