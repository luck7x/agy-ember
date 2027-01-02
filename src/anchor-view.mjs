/** Cached Anchor UI View-Model Builder & Action Router (`mtime` RAM cache, `/btw` RO inheritance, `mount_sync`). */
import fs from 'node:fs';
import path from 'node:path';
import { clearMailbox, writeMailbox } from './mailbox.mjs';
import {
  ANCHOR_MAX_BYTES, TRACK_MEMORY_MAX_BYTES, archiveTrack, createTrack, listTracks, mountBorrowToSession,
  mountTrackToSession, parseAnchorSections, promoteSessionToTrack, readAnchor, readBorrowedSession, readParentAnchorReadOnly,
  readSessionsIndex, readTrack, renameSessionTitle, renderMountedMemories, toggleSessionTrackMode,
  unmountBorrowFromSession, unmountTrackFromSession,
} from './memory.mjs';
import { anchorFilePath, conversationArtifactDir, isValidSessionId, trackInboxPath, trackMemoryPath, tracksIndexPath } from './paths.mjs';

const EMPTY_RE = /^(?:无|暂无|没有|无阻塞|无报错|无未解阻塞|none|n\/a|nil|null|empty|nothing|—|-|–|\.|。|；|;|，|,|\s)+$/i;

export const ANCHOR_ACTIONS = new Set([
  'anchor-rename-title', 'anchor-mount-track', 'anchor-unmount-track', 'anchor-toggle-track-mode',
  'anchor-mount-borrow', 'anchor-unmount-borrow', 'anchor-promote-track', 'anchor-create-track', 'anchor-archive-track',
]);

let tracksRev = 1;
const viewCache = new Map();
export function bumpAnchorCache() { tracksRev += 1; viewCache.clear(); }

export function createAnchorPillCache() {
  const map = new Map();
  return {
    setFromAnchor(cid, anchor, opts = {}) {
      if (!isValidSessionId(cid)) return null;
      if (!anchor?.exists) { map.delete(cid); return null; }
      const prev = map.get(cid);
      const hasBlockers = anchor.sections && !Array.isArray(anchor.sections) ? Boolean(anchor.sections.hasBlockers) : parseStructuredSections(anchor.body ?? '').hasBlockers;
      const entry = { epoch: anchor.epoch ?? anchor.frontmatter?.epoch ?? 1, hasBlockers, sections: { hasBlockers }, staleCount: opts.staleCount ?? anchor.staleCount ?? prev?.staleCount ?? 0, inheritedFromParent: Boolean(opts.inheritedFromParent ?? anchor.inheritedFromParent) };
      map.set(cid, entry); return entry;
    },
    delete(cid) { map.delete(cid); },
    get(cid, state = null) {
      const effId = cid ?? state?.viewCascadeId ?? state?.activeCascadeId ?? null;
      if (!effId) return null;
      if (map.has(effId)) return map.get(effId);
      const rec = state?.conversations?.[effId];
      if ((rec?.scope === 'side_question' || rec?.isSideQuestion) && rec?.parentCascadeId) {
        const p = map.get(rec.parentCascadeId);
        if (p) return { ...p, staleCount: 0, inheritedFromParent: true, sections: { hasBlockers: p.hasBlockers } };
      }
      return null;
    },
  };
}

export function hasMeaningfulContent(text) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || (t.startsWith('<!--') && t.endsWith('-->'))) continue;
    const s = t.replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/^`+|`+$/g, '').trim();
    if (s && !EMPTY_RE.test(s)) return true;
  }
  return false;
}

export function parseTombstoneItem(rawLine) {
  let text = String(rawLine ?? '').trim().replace(/^(?:[-*+]|\d+\.)\s+/, '');
  let epoch = ''; let date = '';
  const dm = /^`?\[(\d{4}-\d{2}-\d{2})\]`?\s*/.exec(text); if (dm) { date = dm[1]; text = text.slice(dm[0].length); }
  const em = /^`?\[(E\d+)\]`?\s*/i.exec(text); if (em) { epoch = em[1].toUpperCase(); text = text.slice(em[0].length); }
  const diff = /^~~(.+?)~~\s*(?:→|->|=>)\s*(.+)$/.exec(text);
  if (!diff) return { isDiff: false, epoch, date, raw: text, oldText: '', newText: '', reason: '' };
  const rest = diff[2].trim();
  const rm = /\s+(?:`∵`|∵)\s*(.+)$/.exec(rest);
  return { isDiff: true, epoch, date, raw: text, oldText: diff[1].trim(), newText: rm ? rest.slice(0, rm.index).trim() : rest, reason: rm ? rm[1].trim() : '' };
}

function splitBullets(sectionText) {
  return String(sectionText ?? '').split(/\r?\n/).map((l) => l.trim()).filter((t) => {
    if (!t || (t.startsWith('<!--') && t.endsWith('-->'))) return false;
    const c = t.replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/^`+|`+$/g, '').trim();
    return Boolean(c) && !EMPTY_RE.test(c);
  });
}

function parseStructuredSections(body) {
  const sec = { goal: '', tombstones: '', decisions: '', blockers: '', boundary: '' };
  for (const s of parseAnchorSections(body)) {
    const h = s.title.toLowerCase();
    if (/^1\.|goal|scope/.test(h)) sec.goal = s.content;
    else if (/^2\.|tombstone|rejected|🚫/.test(h)) sec.tombstones = s.content;
    else if (/^3\.|decision|active/.test(h)) sec.decisions = s.content;
    else if (/^4\.|blocker|error/.test(h)) sec.blockers = s.content;
    else if (/^5\.|boundary|next|multi-ai/.test(h)) sec.boundary = s.content;
  }
  const blockerItems = hasMeaningfulContent(sec.blockers) ? splitBullets(sec.blockers) : [];
  const boundaryItems = hasMeaningfulContent(sec.boundary) ? splitBullets(sec.boundary) : [];
  return {
    goal: sec.goal, tombstones: sec.tombstones, decisions: sec.decisions,
    blockers: blockerItems.length ? sec.blockers : '', boundary: boundaryItems.length ? sec.boundary : '',
    goalItems: splitBullets(sec.goal), tombstoneItems: splitBullets(sec.tombstones).map(parseTombstoneItem),
    decisionItems: splitBullets(sec.decisions), blockerItems, boundaryItems, hasBlockers: blockerItems.length > 0,
  };
}

const safeMtime = (f) => { try { return Math.trunc(fs.statSync(f).mtimeMs); } catch { return 0; } };
const computeThresholds = (cfg) => {
  const hot = Number(cfg?.hotCompactMinTokens) || 180000;
  const heavy = Number(cfg?.heavyCompactMinTokens) || 230000;
  return { softWarnTokens: Math.max(100000, hot - 20000), hotCompactMinTokens: hot, relayTokens: heavy, heavyCompactMinTokens: heavy, autoCompactTokens: heavy, cacheCliffTokens: 300000 };
};

function resolveSession({ cid = null, emberState = null } = {}) {
  const sessions = readSessionsIndex();
  const activeCid = (cid && cid !== 'auto' && isValidSessionId(cid) ? cid : null)
    || (emberState?.viewCascadeId && isValidSessionId(emberState.viewCascadeId) ? emberState.viewCascadeId : null)
    || (emberState?.activeCascadeId && isValidSessionId(emberState.activeCascadeId) ? emberState.activeCascadeId : null)
    || (sessions[0]?.cid && isValidSessionId(sessions[0].cid) ? sessions[0].cid : null);
  const emberRec = activeCid ? emberState?.conversations?.[activeCid] ?? null : null;
  const indexed = activeCid ? sessions.find((i) => i.cid === activeCid) : null;
  const artifactDir = indexed?.artifactDir || (activeCid ? conversationArtifactDir(activeCid) : null);
  return {
    activeCid, emberRec, artifactDir, workspace: indexed?.workspace || process.cwd(),
    scope: emberRec?.scope || (emberRec?.isSideQuestion ? 'side_question' : 'main'),
    parentCid: emberRec?.parentCascadeId ?? null, sessions,
  };
}

export function buildAnchorUiState({ cid = null, emberState = null, config = null, verifyFingerprints = false } = {}) {
  try {
    const ctx = resolveSession({ cid, emberState });
    const thresholds = computeThresholds(config ?? emberState?.config);
    const sourceCid = ctx.scope === 'side_question' && ctx.parentCid ? ctx.parentCid : ctx.activeCid;
    const sourceDir = sourceCid === ctx.activeCid ? ctx.artifactDir : (ctx.sessions.find((i) => i.cid === sourceCid)?.artifactDir || (sourceCid ? conversationArtifactDir(sourceCid) : null));
    const key = `${ctx.activeCid || 'none'}|${ctx.scope}|${sourceCid || 'none'}|${sourceDir ? safeMtime(anchorFilePath(sourceDir)) : 0}|${tracksRev}|${verifyFingerprints ? 1 : 0}`;
    const currentTokens = Number(ctx.emberRec?.contextTokens) || 0;
    const cached = viewCache.get(key);
    if (cached) return { ...cached, watermark: { ...cached.watermark, currentTokens, ...thresholds } };

    const allTracks = listTracks({ workspaceDir: ctx.workspace, verifyFingerprints });
    const sessions = ctx.sessions.map((i) => ({ ...i, workspaceName: i?.workspace ? path.basename(i.workspace) : '' }));
    const catalogTracks = allTracks.map((t) => ({
      name: t.name, epoch: t.frontmatter.current_epoch || 1, description: t.frontmatter.description || '',
      gotchaCount: t.gotchaCount, inboxPendingCount: t.inboxPendingCount, staleCount: t.staleCount,
      bytes: t.bytes, maxBytes: TRACK_MEMORY_MAX_BYTES, updatedAt: t.updatedAt, preview: t.activeMarkdown || '', inboxPreview: t.inboxRaw || '',
    }));

    if (!ctx.activeCid || !ctx.artifactDir) {
      const empty = { available: true, activeCid: null, scope: 'main', readOnly: false, inheritedFromParent: false, parentCid: null, workspace: ctx.workspace, workspaceName: ctx.workspace ? path.basename(ctx.workspace) : '', exists: false, title: '', epoch: 1, playbook: '', delegatedTo: '', delegatedPaths: [], bytes: 0, maxBytes: ANCHOR_MAX_BYTES, raw: '', sections: parseStructuredSections(''), modes: [{ id: 'isolated', badge: '独立', tone: 'green', desc: '独立隔离 · 仅本会话可见' }], borrowList: [], relayList: [], staleCount: 0, catalogTracks, sessions, watermark: { currentTokens: 0, ...thresholds } };
      viewCache.set(key, empty); return empty;
    }

    const inherited = ctx.scope === 'side_question' && Boolean(ctx.parentCid);
    const readOnly = inherited || ctx.scope === 'side_question' || ctx.scope === 'subagent';
    const anchor = inherited ? (readParentAnchorReadOnly(ctx.parentCid) ?? readAnchor(sourceDir, sourceCid)) : readAnchor(ctx.artifactDir, ctx.activeCid);
    const roTracks = anchor.mounts.tracks.filter((t) => t.mode === 'ro');
    const rwTracks = anchor.mounts.tracks.filter((t) => t.mode === 'rw');
    const borrows = anchor.mounts.borrows;

    const modes = [];
    if (inherited) modes.push({ id: 'btw-ro', badge: `支线 · 只读继承 E${anchor.frontmatter.epoch || 1}`, tone: 'blue', desc: '只读继承主线记忆锚点，绝不回写污染主线' });
    else {
      if (!roTracks.length && !rwTracks.length && !borrows.length) modes.push({ id: 'isolated', badge: '独立', tone: 'green', desc: '独立隔离 · 仅本会话可见' });
      if (roTracks.length || borrows.length) modes.push({ id: 'borrow', badge: '借鉴', tone: 'blue', desc: '只读参考，绝不回写污染原记忆' });
      if (rwTracks.length) modes.push({ id: 'relay', badge: '接力', tone: 'purple', desc: '双向接力，新经验经草稿池审阅转正' });
    }

    const byName = new Map(allTracks.map((t) => [t.name, t]));
    const detailOf = (n) => byName.get(n) || readTrack(n, { workspaceDir: ctx.workspace, verifyFingerprints, persistFingerprints: false });
    const borrowList = inherited ? [] : [
      ...roTracks.map((s) => { const d = detailOf(s.name); return { kind: 'track', id: s.name, label: `#track:${s.name}:ro`, title: d?.frontmatter?.description || s.name, epoch: d?.frontmatter?.current_epoch || 1, updatedAt: d?.updatedAt || null, staleCount: d?.staleCount || 0, exists: Boolean(d?.exists), preview: d?.activeMarkdown || '(该只读记忆槽尚未写入正式内容)' }; }),
      ...borrows.map((bCid) => { const b = readBorrowedSession(bCid); return { kind: 'session', id: bCid, label: `#borrow:${bCid.slice(0, 8)}`, title: b?.headline || bCid, epoch: b?.epoch || 1, updatedAt: b?.updatedAt || null, staleCount: 0, exists: Boolean(b?.exists), preview: b?.activeBody || '(该历史会话暂无 anchor.md)' }; }),
    ];
    const relayList = inherited ? [] : rwTracks.map((s) => { const d = detailOf(s.name); return { kind: 'track', id: s.name, label: `#track:${s.name}`, title: d?.frontmatter?.description || s.name, epoch: d?.frontmatter?.current_epoch || 1, updatedAt: d?.updatedAt || null, staleCount: d?.staleCount || 0, inboxPendingCount: d?.inboxPendingCount || 0, bytes: d?.bytes || 0, maxBytes: TRACK_MEMORY_MAX_BYTES, exists: Boolean(d?.exists), preview: d?.activeMarkdown || '(空槽 · 待经草稿池审阅写入)' }; });

    const res = {
      available: true, activeCid: ctx.activeCid, scope: ctx.scope, readOnly, inheritedFromParent: inherited, parentCid: ctx.parentCid,
      artifactDir: sourceDir, workspace: ctx.workspace, workspaceName: ctx.workspace ? path.basename(ctx.workspace) : '', exists: anchor.exists,
      title: inherited ? (ctx.emberRec?.title || anchor.frontmatter.title || '支线提问') : (anchor.frontmatter.title || ctx.emberRec?.title || ''),
      epoch: anchor.frontmatter.epoch || 1, playbook: anchor.frontmatter.playbook || '',
      delegatedTo: anchor.frontmatter.delegated_to || '', delegatedPaths: Array.isArray(anchor.frontmatter.delegated_paths) ? anchor.frontmatter.delegated_paths : [],
      bytes: anchor.bytes || 0, maxBytes: ANCHOR_MAX_BYTES, raw: anchor.raw || '', sections: parseStructuredSections(anchor.body),
      modes, borrowList, relayList, staleCount: [...borrowList, ...relayList].reduce((s, i) => s + (i.staleCount || 0), 0),
      catalogTracks, sessions, tracksIndexMarkdown: (() => { try { return fs.readFileSync(tracksIndexPath(), 'utf8'); } catch { return ''; } })(),
      watermark: { currentTokens, ...thresholds },
    };
    if (viewCache.size > 24) viewCache.clear();
    viewCache.set(key, res);
    return res;
  } catch (err) {
    return { available: false, error: err?.message ?? String(err), activeCid: null, scope: 'main', readOnly: false, inheritedFromParent: false, parentCid: null, exists: false, epoch: 1, bytes: 0, maxBytes: ANCHOR_MAX_BYTES, sections: parseStructuredSections(''), modes: [{ id: 'isolated', badge: '独立', tone: 'green', desc: '独立隔离 · 仅本会话可见' }], borrowList: [], relayList: [], staleCount: 0, catalogTracks: [], sessions: [], watermark: { currentTokens: 0, ...computeThresholds(config) } };
  }
}

export function runAnchorAction(action, payload = {}, { emberState = null } = {}) {
  try {
    const ctx = resolveSession({ cid: payload.cid || payload.cascadeId || null, emberState });
    const { activeCid: cid, artifactDir, workspace } = ctx;
    if (!['anchor-create-track', 'anchor-archive-track'].includes(action)) {
      if (ctx.scope === 'side_question') return { ok: false, error: '/btw 支线为只读继承模式，请切回主会话修改记忆' };
      if (ctx.scope === 'subagent') return { ok: false, error: '子代理豁免会话记忆锚点，严禁执行会话级写操作' };
    }
    const needSession = () => (!cid || !artifactDir ? { ok: false, error: '当前无活动会话' } : null);
    switch (action) {
      case 'anchor-rename-title': {
        const miss = needSession(); if (miss) return miss;
        const title = String(payload.title ?? '').trim(); if (!title) return { ok: false, error: '标题不能为空' };
        renameSessionTitle({ artifactDir, cid, title, workspace }); bumpAnchorCache(); return { ok: true, cid, title };
      }
      case 'anchor-mount-track': {
        const miss = needSession(); if (miss) return miss;
        const name = String(payload.name ?? '').trim(); const mode = payload.mode === 'ro' ? 'ro' : 'rw';
        mountTrackToSession({ artifactDir, cid, trackName: name, mode, workspace });
        const rendered = renderMountedMemories({ tracks: [{ name, mode }], workspaceDir: workspace, includeEmptyWritable: true });
        if (rendered.text) writeMailbox(cid, { kind: 'mount_sync', systemMessage: rendered.text, userMarkdown: `**[anchor]** 已挂载记忆：\`#${mode === 'ro' ? `${name}:ro` : name}\`` }, { pingText: emberState?.config?.pingText });
        bumpAnchorCache(); return { ok: true, cid, name, mode };
      }
      case 'anchor-unmount-track': {
        const miss = needSession(); if (miss) return miss;
        const name = String(payload.name ?? '').trim();
        unmountTrackFromSession({ artifactDir, cid, trackName: name, workspace });
        writeMailbox(cid, { kind: 'mount_sync', systemMessage: `[ANCHOR MOUNT REVOKED: #track:${name} 已解绑，严禁继续写入或依赖]`, userMarkdown: `**[anchor]** 已解绑：\`#track:${name}\`` }, { pingText: emberState?.config?.pingText });
        bumpAnchorCache(); return { ok: true, cid, name };
      }
      case 'anchor-toggle-track-mode': {
        const miss = needSession(); if (miss) return miss;
        const name = String(payload.name ?? '').trim();
        const mode = toggleSessionTrackMode({ artifactDir, cid, trackName: name, workspace });
        if (!mode) return { ok: false, error: '未找到该记忆槽挂载' };
        const notice = mode === 'ro'
          ? `[ANCHOR MOUNT MODE CHANGED: #track:${name} 现为 READ-ONLY (:ro)，严禁回写修改原槽]`
          : `[ANCHOR MOUNT MODE CHANGED: #track:${name} 现为 READ-WRITE (rw) | memory: ${trackMemoryPath(name)} | inbox: ${trackInboxPath(name)}]`;
        writeMailbox(cid, { kind: 'mount_sync', systemMessage: notice, userMarkdown: `**[anchor]** 权限变更：\`#${mode === 'ro' ? `${name}:ro` : name}\`` }, { pingText: emberState?.config?.pingText });
        bumpAnchorCache(); return { ok: true, cid, name, mode };
      }
      case 'anchor-mount-borrow': {
        const miss = needSession(); if (miss) return miss;
        const borrowCid = String(payload.borrowCid ?? '').trim();
        if (!isValidSessionId(borrowCid)) return { ok: false, error: '无效的历史会话 ID' };
        if (borrowCid === cid) return { ok: false, error: '不能借用当前会话自身' };
        mountBorrowToSession({ artifactDir, cid, borrowCid, workspace });
        const rendered = renderMountedMemories({ borrows: [borrowCid], workspaceDir: workspace });
        if (rendered.text) writeMailbox(cid, { kind: 'mount_sync', systemMessage: rendered.text, userMarkdown: `**[anchor]** 已借用会话：\`borrow:${borrowCid.slice(0, 8)}\`` }, { pingText: emberState?.config?.pingText });
        bumpAnchorCache(); return { ok: true, cid, borrowCid };
      }
      case 'anchor-unmount-borrow': {
        const miss = needSession(); if (miss) return miss;
        const borrowCid = String(payload.borrowCid ?? '').trim();
        unmountBorrowFromSession({ artifactDir, cid, borrowCid, workspace });
        writeMailbox(cid, { kind: 'mount_sync', systemMessage: `[ANCHOR MOUNT REVOKED: #borrow:${borrowCid} 已解绑，严禁继续依赖]`, userMarkdown: `**[anchor]** 已解绑：\`borrow:${borrowCid.slice(0, 8)}\`` }, { pingText: emberState?.config?.pingText });
        bumpAnchorCache(); return { ok: true, cid, borrowCid };
      }
      case 'anchor-promote-track': {
        const miss = needSession(); if (miss) return miss;
        const name = String(payload.name ?? '').trim();
        promoteSessionToTrack({ artifactDir, cid, trackName: name, description: String(payload.description ?? '').trim(), workspace });
        clearMailbox(cid); bumpAnchorCache(); return { ok: true, cid, name };
      }
      case 'anchor-create-track': {
        const name = String(payload.name ?? '').trim();
        createTrack(name, { description: String(payload.description ?? '').trim() });
        bumpAnchorCache(); return { ok: true, name };
      }
      case 'anchor-archive-track': {
        const name = String(payload.name ?? '').trim();
        archiveTrack(name); bumpAnchorCache(); return { ok: true, name };
      }
      default: return { ok: false, error: `unknown anchor action: ${action}` };
    }
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}
