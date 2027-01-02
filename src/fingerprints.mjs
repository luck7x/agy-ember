/** Read-side JIT file fingerprint verifier (.fingerprints.json): statSync fast-path, SHA-1 on size/mtime delta. */
import crypto from 'node:crypto';
import fs from 'node:fs';

import { normalizePathKey, readJsonFile, resolveFileReference, trackFingerprintsPath, writeJsonAtomic } from './paths.mjs';

const FILES_TAG_RE = /\[files:\s*([^\]]+)\]/i;
const SUPERSEDED_RE = /\[superseded:[^\]]*\]/i;
const STALE_BADGE_RE = /\s*\[STALE-CHECK\]\s*/gi;

export const sha1Hex = (input) => crypto.createHash('sha1').update(input).digest('hex');

export function canonicalLineHash(line, { platform = process.platform } = {}) {
  const normalized = String(line ?? '').replace(FILES_TAG_RE, (_full, inner) => {
    const keys = String(inner).split(/[,;]/).map((s) => normalizePathKey(s, { platform })).filter(Boolean);
    return `[files: ${keys.join(', ')}]`;
  });
  return sha1Hex(normalized.replace(STALE_BADGE_RE, ' ').replace(/\s+/g, ' ').trim());
}

export function extractLineFileRefs(line) {
  const m = FILES_TAG_RE.exec(line);
  return m ? m[1].split(/[,;]/).map((s) => s.trim()).filter(Boolean) : [];
}

function injectStaleBadge(line) {
  if (/\[STALE-CHECK\]/i.test(line)) return line;
  const m = /^(\s*[-*+]\s+)(.*)$/.exec(line);
  return m ? `${m[1]}[STALE-CHECK] ${m[2]}` : `[STALE-CHECK] ${line}`;
}

export function verifyTrackFingerprints({
  trackName, fingerprintsFile, markdownContent, workspaceDir = process.cwd(),
  platform = process.platform, persist = true, resetAll = false,
}) {
  const fpPath = fingerprintsFile || (trackName ? trackFingerprintsPath(trackName) : null);
  let existing = { version: 1, entries: {} };
  let canPersist = Boolean(persist);
  if (!resetAll && fpPath) {
    const res = readJsonFile(fpPath);
    if (res.status === 'ok' && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) existing = res.data;
    else if (res.status !== 'missing') canPersist = false;
  }

  const prevEntries = existing.entries && typeof existing.entries === 'object' ? existing.entries : {};
  const nextEntries = {};
  let dirty = Boolean(resetAll);
  const staleItems = []; const renderedLines = [];
  const rawLines = String(markdownContent ?? '').split(/\r?\n/);
  let inFrontmatter = false; let fenceCount = 0;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx];
    if (idx === 0 && line.trim() === '---') { inFrontmatter = true; fenceCount = 1; renderedLines.push(line); continue; }
    if (inFrontmatter) { renderedLines.push(line); if (line.trim() === '---' && ++fenceCount >= 2) inFrontmatter = false; continue; }
    if (SUPERSEDED_RE.test(line)) continue;
    const rawRefs = extractLineFileRefs(line);
    if (!rawRefs.length) { renderedLines.push(line); continue; }

    const lineId = canonicalLineHash(line, { platform });
    const prevRecord = prevEntries[lineId];
    const prevFiles = prevRecord?.files && typeof prevRecord.files === 'object' ? prevRecord.files : {};
    const nextFiles = { ...prevFiles };
    if (!prevRecord) dirty = true;
    let lineIsStale = false; const staleFiles = [];

    for (const rawRef of rawRefs) {
      const resolved = resolveFileReference(rawRef, workspaceDir, { platform });
      if (!resolved || resolved.escaped) continue;
      const { key, diskPath, isAbsolute } = resolved;
      const baseline = prevFiles[key] ?? null;
      let stat = null;
      if (diskPath) { try { const s = fs.statSync(diskPath); if (s.isFile()) stat = s; } catch { stat = null; } }
      if (!stat) { if (isAbsolute && baseline) { lineIsStale = true; staleFiles.push(rawRef); } continue; }

      const size = stat.size; const mtimeMs = Math.trunc(stat.mtimeMs);
      if (!baseline) {
        try { nextFiles[key] = { size, mtimeMs, sha1: sha1Hex(fs.readFileSync(diskPath)) }; dirty = true; } catch { /* fail-open */ }
        continue;
      }
      if (baseline.size === size && Math.trunc(baseline.mtimeMs) === mtimeMs) continue;
      try {
        const curSha1 = sha1Hex(fs.readFileSync(diskPath));
        if (curSha1 === baseline.sha1) { nextFiles[key] = { size, mtimeMs, sha1: curSha1 }; dirty = true; }
        else { lineIsStale = true; staleFiles.push(rawRef); }
      } catch { /* fail-open */ }
    }

    nextEntries[lineId] = { files: nextFiles };
    if (lineIsStale) { staleItems.push({ lineNumber: idx + 1, files: staleFiles, line: line.trim() }); renderedLines.push(injectStaleBadge(line)); }
    else renderedLines.push(line);
  }

  if (!dirty && Object.keys(prevEntries).length !== Object.keys(nextEntries).length) dirty = true;
  if (canPersist && dirty && fpPath) {
    try { writeJsonAtomic(fpPath, { version: 1, updatedAt: new Date().toISOString(), entries: nextEntries }, { compact: true }); } catch { /* fail-open */ }
  }
  return { renderedMarkdown: renderedLines.join('\n'), staleCount: staleItems.length, staleItems, dirty };
}
