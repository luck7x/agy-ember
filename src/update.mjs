/**
 * Lightweight GitHub release/tag update checker and self-updater.
 *
 * Privacy guarantee: only plain GET requests to public GitHub endpoints (`api.github.com`,
 * `github.com`, `raw.githubusercontent.com`) are made. Zero conversation IDs, prompts,
 * file paths, quotas, or account identifiers ever leave the machine.
 *
 * Update strategy:
 *   1. If `.ember-install.json` points to a clean Git checkout of the repository, fast-forward
 *      it via `git pull --ff-only` and re-run `installPlugin()`.
 *   2. Otherwise (standalone zip/tarball install, missing `.git`, or forced overwrite), download
 *      the official GitHub `.tar.gz` archive, unpack it in pure Node (`node:zlib` + POSIX ustar),
 *      validate the plugin layout, and deploy via `installPlugin()`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { installPlugin, pluginVersion, readManifest } from './install.mjs';
import { installedPluginRoot, pluginRoot } from './paths.mjs';

export const DEFAULT_REPO = 'luck7x/agy-ember';
export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_ERROR_BACKOFF_MS = 30 * 60 * 1000;

export function parseRepoSlug(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return DEFAULT_REPO;
  const match = /github\.com[:/]([^/\s]+\/[^/\s#?]+?)(?:\.git)?(?:[#?].*)?$/i.exec(rawUrl.trim());
  return match ? match[1] : DEFAULT_REPO;
}

export function resolveRepo(root = pluginRoot()) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
    const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    return parseRepoSlug(url ?? pkg.homepage);
  } catch {
    return DEFAULT_REPO;
  }
}

export function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim());
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    pre: match[4] ? match[4].split('.') : [],
    raw: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const la = pa.pre[i];
    const lb = pb.pre[i];
    if (la === undefined) return -1;
    if (lb === undefined) return 1;
    const na = /^\d+$/.test(la) ? Number(la) : null;
    const nb = /^\d+$/.test(lb) ? Number(lb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (la !== lb) {
      return la > lb ? 1 : -1;
    }
  }
  return 0;
}

export function summarizeNotes(body, maxLen = 220) {
  if (typeof body !== 'string' || !body.trim()) return null;
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').replace(/`/g, '').trim())
    .filter((line) => line && !/^[-_=]{3,}$/.test(line));
  if (!lines.length) return null;
  const text = lines.slice(0, 3).join(' · ');
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function normalizeUpdateState(raw, currentVersion = null) {
  const current = parseSemver(currentVersion ?? raw?.currentVersion)?.raw ?? currentVersion ?? raw?.currentVersion ?? null;
  const latest = parseSemver(raw?.latestVersion)?.raw ?? raw?.latestVersion ?? null;
  const hasUpdate = Boolean(current && latest && compareSemver(latest, current) > 0);
  const dismissedVersion = parseSemver(raw?.dismissedVersion)?.raw ?? raw?.dismissedVersion ?? null;
  const updatedTo = parseSemver(raw?.updatedTo)?.raw ?? raw?.updatedTo ?? null;
  return {
    currentVersion: current,
    latestVersion: latest,
    hasUpdate,
    releaseUrl: typeof raw?.releaseUrl === 'string' ? raw.releaseUrl : null,
    downloadUrl: typeof raw?.downloadUrl === 'string' ? raw.downloadUrl : null,
    notes: typeof raw?.notes === 'string' ? raw.notes : null,
    source: typeof raw?.source === 'string' ? raw.source : null,
    checkedAt: typeof raw?.checkedAt === 'string' ? raw.checkedAt : null,
    error: typeof raw?.error === 'string' ? raw.error : null,
    dismissedVersion,
    status: ['idle', 'checking', 'updating', 'updated', 'error'].includes(raw?.status) ? raw.status : 'idle',
    updatedTo,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function shouldAutoCheck(updateState, config = {}, now = Date.now()) {
  if (config?.autoUpdateCheck === false) return false;
  const intervalMs = Number.isFinite(config?.updateCheckIntervalMs)
    ? Math.max(60000, config.updateCheckIntervalMs)
    : DEFAULT_CHECK_INTERVAL_MS;
  const errorBackoffMs = Number.isFinite(config?.updateErrorBackoffMs)
    ? Math.max(60000, config.updateErrorBackoffMs)
    : DEFAULT_ERROR_BACKOFF_MS;
  if (!updateState?.checkedAt) return true;
  const last = Date.parse(updateState.checkedAt);
  if (!Number.isFinite(last)) return true;
  const wait = updateState.error ? errorBackoffMs : intervalMs;
  return (now - last) >= wait;
}

function defaultGhExec(args, opts = {}) {
  return spawnSync('gh', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeoutMs ?? 8000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function defaultGitExec(cwd, args, opts = {}) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeoutMs ?? 20000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000, headers = {} } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  timer?.unref?.();
  try {
    const res = await fetchImpl(url, {
      signal: controller?.signal,
      headers: {
        'user-agent': 'agy-ember-updater',
        accept: 'application/vnd.github+json',
        ...headers,
      },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchBuffer(url, { fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  timer?.unref?.();
  try {
    const res = await fetchImpl(url, {
      signal: controller?.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'agy-ember-updater' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function viaGhJson(endpoint, ghExec = defaultGhExec) {
  const res = ghExec(['api', endpoint]);
  if (res.error || res.status !== 0) {
    throw new Error(res.error?.message ?? (res.stderr || `gh exited ${res.status}`).trim());
  }
  return JSON.parse(res.stdout);
}

/**
 * Query GitHub for the latest release / tag / manifest version.
 * Never throws: returns a normalized status object even when offline.
 */
export async function checkForUpdates({
  root = pluginRoot(),
  repo = resolveRepo(root),
  currentVersion = pluginVersion(root),
  fetchImpl = globalThis.fetch,
  ghExec = defaultGhExec,
  timeoutMs = 8000,
  now = Date.now(),
} = {}) {
  const current = parseSemver(currentVersion)?.raw ?? currentVersion;
  const checkedAt = new Date(now).toISOString();

  const fromRelease = (rel) => {
    const tag = typeof rel?.tag_name === 'string' ? rel.tag_name.trim() : '';
    const ver = parseSemver(tag)?.raw;
    if (!ver) return null;
    return {
      latestVersion: ver,
      releaseUrl: typeof rel.html_url === 'string' ? rel.html_url : `https://github.com/${repo}/releases/tag/${tag}`,
      downloadUrl: typeof rel.tarball_url === 'string'
        ? rel.tarball_url
        : `https://github.com/${repo}/archive/refs/tags/${tag}.tar.gz`,
      notes: summarizeNotes(rel.body),
      source: 'release',
    };
  };

  const fromTags = (tags) => {
    if (!Array.isArray(tags)) return null;
    const valid = tags
      .map((entry) => ({ name: entry?.name, semver: parseSemver(entry?.name) }))
      .filter((entry) => entry.semver)
      .sort((a, b) => compareSemver(b.semver.raw, a.semver.raw));
    if (!valid.length) return null;
    const top = valid[0];
    return {
      latestVersion: top.semver.raw,
      releaseUrl: `https://github.com/${repo}/releases/tag/${top.name}`,
      downloadUrl: `https://github.com/${repo}/archive/refs/tags/${top.name}.tar.gz`,
      notes: null,
      source: 'tag',
    };
  };

  let candidate = null;
  let lastError = null;

  try {
    const relRes = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`, { fetchImpl, timeoutMs });
    if (relRes.ok && relRes.json) {
      candidate = fromRelease(relRes.json);
    } else if (relRes.status !== 404) {
      lastError = `GitHub API HTTP ${relRes.status}`;
    }

    if (!candidate) {
      const tagsRes = await fetchJson(`https://api.github.com/repos/${repo}/tags?per_page=10`, { fetchImpl, timeoutMs });
      if (tagsRes.ok && tagsRes.json) {
        candidate = fromTags(tagsRes.json);
      } else if (!lastError) {
        lastError = `GitHub tags HTTP ${tagsRes.status}`;
      }
    }

    if (!candidate) {
      const rawRes = await fetchJson(`https://raw.githubusercontent.com/${repo}/main/plugin.json`, { fetchImpl, timeoutMs });
      const ver = parseSemver(rawRes.json?.version)?.raw;
      if (rawRes.ok && ver) {
        candidate = {
          latestVersion: ver,
          releaseUrl: `https://github.com/${repo}`,
          downloadUrl: `https://github.com/${repo}/archive/refs/heads/main.tar.gz`,
          notes: null,
          source: 'branch',
        };
      }
    }
  } catch (error) {
    lastError = error?.name === 'AbortError' ? '检查更新超时' : (error?.message ?? '网络不可达');
    if (typeof ghExec === 'function') {
      try {
        candidate = fromRelease(viaGhJson(`repos/${repo}/releases/latest`, ghExec));
      } catch {
        try {
          candidate = fromTags(viaGhJson(`repos/${repo}/tags?per_page=10`, ghExec));
        } catch {
          // keep original fetch error
        }
      }
    }
  }

  if (!candidate) {
    return {
      ok: false,
      currentVersion: current,
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: `https://github.com/${repo}/releases`,
      downloadUrl: null,
      notes: null,
      source: null,
      checkedAt,
      status: 'error',
      error: lastError ?? '无法获取最新版本信息',
    };
  }

  const hasUpdate = compareSemver(candidate.latestVersion, current) > 0;
  return {
    ok: true,
    currentVersion: current,
    latestVersion: candidate.latestVersion,
    hasUpdate,
    releaseUrl: candidate.releaseUrl,
    downloadUrl: candidate.downloadUrl,
    notes: candidate.notes,
    source: candidate.source,
    checkedAt,
    status: 'idle',
    error: null,
  };
}

function readOctal(buf, start, len) {
  const raw = buf.toString('utf8', start, start + len).replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  return Number.parseInt(raw, 8) || 0;
}

function readTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return (zero >= 0 ? slice.subarray(0, zero) : slice).toString('utf8');
}

function parsePaxPath(data) {
  const text = data.toString('utf8');
  let idx = 0;
  while (idx < text.length) {
    const space = text.indexOf(' ', idx);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(idx, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = text.slice(space + 1, idx + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0 && rec.slice(0, eq) === 'path') return rec.slice(eq + 1);
    idx += len;
  }
  return null;
}

/**
 * Pure-Node POSIX ustar `.tar.gz` extractor supporting GNU longname ('L') and PAX ('x') paths.
 * Strips the leading top-level directory (`agy-ember-3.6.0/` or `owner-repo-sha/`) when present.
 */
export function extractTarGz(gzBuffer, destDir) {
  const tar = zlib.gunzipSync(gzBuffer);
  let offset = 0;
  let gnuLongName = null;
  let paxPath = null;
  const written = [];

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const name = readTarString(header, 0, 100);
    const size = readOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] || 48);
    const prefix = readTarString(header, 345, 155);
    const blocks = Math.ceil(size / 512) * 512;
    const payload = tar.subarray(offset, offset + size);
    offset += blocks;

    if (typeFlag === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      paxPath = parsePaxPath(payload);
      continue;
    }
    if (typeFlag === 'g') continue; // GitHub pax_global_header

    const rawPath = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${name}` : name);
    gnuLongName = null;
    paxPath = null;

    if (!rawPath || typeFlag === '5') continue;
    if (typeFlag !== '0' && typeFlag !== '\0') continue;

    const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const slash = normalized.indexOf('/');
    const rel = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue;

    const fullPath = path.resolve(destDir, rel);
    const resolvedDest = path.resolve(destDir);
    if (!fullPath.startsWith(`${resolvedDest}${path.sep}`)) continue;

    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, payload);
    written.push(rel);
  }
  return written;
}

function hasGitCheckout(dir) {
  return Boolean(dir && fs.existsSync(path.join(dir, '.git')));
}

function resolveGitCheckout({ root, target, readManifestImpl }) {
  const manifest = readManifestImpl(target);
  const candidates = [manifest?.sourceRoot, root].filter((item) => typeof item === 'string' && item);
  for (const dir of candidates) {
    if (hasGitCheckout(dir)) return dir;
  }
  return null;
}

function validateExtractedPlugin(dir) {
  const required = ['plugin.json', 'sidecars/ember/main.mjs', 'assets/capsule.js', 'src/install.mjs'];
  for (const rel of required) {
    if (!fs.existsSync(path.join(dir, rel))) {
      throw new Error(`下载包缺少核心文件: ${rel}`);
    }
  }
  const version = pluginVersion(dir);
  if (!parseSemver(version)) throw new Error('下载包 plugin.json 版本号无效');
  return version;
}

/**
 * Check GitHub and install the newer version if available.
 */
export async function performUpdate({
  root = pluginRoot(),
  target = installedPluginRoot(),
  repo = resolveRepo(root),
  force = false,
  fetchImpl = globalThis.fetch,
  ghExec = defaultGhExec,
  gitExec = defaultGitExec,
  installImpl = installPlugin,
  readManifestImpl = readManifest,
  now = Date.now(),
} = {}) {
  const currentVersion = pluginVersion(target) !== '0.0.0' ? pluginVersion(target) : pluginVersion(root);
  const check = await checkForUpdates({
    root,
    repo,
    currentVersion,
    fetchImpl,
    ghExec,
    now,
  });

  if (!check.ok) {
    return { ok: false, updated: false, currentVersion, error: check.error, check };
  }

  if (!check.hasUpdate && !force) {
    return {
      ok: true,
      updated: false,
      upToDate: true,
      currentVersion,
      latestVersion: check.latestVersion,
      check,
    };
  }

  const gitDir = resolveGitCheckout({ root, target, readManifestImpl });
  if (gitDir) {
    const status = gitExec(gitDir, ['status', '--porcelain']);
    const dirty = Boolean(status.status === 0 && (status.stdout ?? '').trim());
    if (status.error || status.status !== 0) {
      if (!force) {
        return {
          ok: false,
          updated: false,
          currentVersion,
          latestVersion: check.latestVersion,
          error: `无法检查 git 状态: ${status.error?.message ?? status.stderr ?? 'git error'}`,
          check,
        };
      }
    } else if (dirty && !force) {
      return {
        ok: false,
        updated: false,
        dirtyCheckout: true,
        sourceRoot: gitDir,
        currentVersion,
        latestVersion: check.latestVersion,
        error: `本地源码目录 (${gitDir}) 有未提交改动，已暂停自动覆盖；请提交后 git pull，或加 --force 更新插件目录`,
        check,
      };
    } else if (!dirty) {
      const fetched = gitExec(gitDir, ['fetch', '--tags', 'origin']);
      const pulled = fetched.status === 0 ? gitExec(gitDir, ['pull', '--ff-only', 'origin', 'main']) : fetched;
      if (fetched.status === 0 && pulled.status === 0) {
        const installed = installImpl({ root: gitDir, target, now });
        const nextVersion = pluginVersion(target);
        return {
          ok: true,
          updated: true,
          method: 'git',
          sourceRoot: gitDir,
          target,
          previousVersion: currentVersion,
          version: nextVersion,
          files: installed.files.length,
          check,
        };
      }
      if (!force) {
        return {
          ok: false,
          updated: false,
          currentVersion,
          latestVersion: check.latestVersion,
          error: `git 拉取失败: ${(pulled.stderr || pulled.error?.message || '').trim() || '请检查仓库分支状态'}`,
          check,
        };
      }
    }
  }

  const archiveUrl = check.downloadUrl ?? `https://github.com/${repo}/archive/refs/heads/main.tar.gz`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-update-'));
  try {
    const gzBuffer = await fetchBuffer(archiveUrl, { fetchImpl });
    extractTarGz(gzBuffer, tmpDir);
    const nextVersion = validateExtractedPlugin(tmpDir);
    const installed = installImpl({ root: tmpDir, target, now });
    return {
      ok: true,
      updated: true,
      method: 'archive',
      archiveUrl,
      target,
      previousVersion: currentVersion,
      version: nextVersion,
      files: installed.files.length,
      check,
    };
  } catch (error) {
    return {
      ok: false,
      updated: false,
      currentVersion,
      latestVersion: check.latestVersion,
      error: `下载或部署新版本失败: ${error?.message ?? error}`,
      check,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
