/** Deploy `agy-ember` into `~/.gemini/config/plugins/agy-ember` (never touches `config.json`). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ID, installedPluginRoot, pluginRoot } from './paths.mjs';

export const MANIFEST_NAME = '.ember-install.json';
export const INSTALL_DIRS = ['assets', 'bin', 'docs', 'hooks', 'rules', 'sidecars', 'skills', 'src'];
export const INSTALL_FILES = ['plugin.json', 'hooks.json', 'package.json', 'LICENSE', 'NOTICE', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md'];
const SKIP = new Set(['node_modules', '.git', '.ember', 'tests', '.github', 'plugin_data']);

export function listInstallFiles(root = pluginRoot()) {
  const files = INSTALL_FILES.filter((f) => fs.existsSync(path.join(root, f)));
  for (const dir of INSTALL_DIRS) { const base = path.join(root, dir); if (fs.existsSync(base)) walk(base, dir, files); }
  return files.sort();
}

function walk(base, prefix, out) {
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const rel = `${prefix}/${entry.name}`; const full = path.join(base, entry.name);
    if (entry.isDirectory()) walk(full, rel, out); else if (entry.isFile()) out.push(rel);
  }
}

export const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export function readManifest(target = installedPluginRoot()) {
  try { return JSON.parse(fs.readFileSync(path.join(target, MANIFEST_NAME), 'utf8')); } catch { return null; }
}
export function pluginVersion(root = pluginRoot()) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version ?? '0.0.0'; } catch { return '0.0.0'; }
}

export function installPlugin({ root = pluginRoot(), target = installedPluginRoot(), dryRun = false, now = Date.now() } = {}) {
  const files = listInstallFiles(root);
  if (!files.length) throw new Error(`nothing to install from ${root}`);
  const entries = files.map((file) => ({ path: file, sha256: sha256(path.join(root, file)) }));
  const nextSet = new Set(files); const prevManifest = readManifest(target); const removed = [];
  if (!dryRun) {
    fs.mkdirSync(target, { recursive: true });
    for (const file of files) {
      const to = path.join(target, file);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(root, file), to);
    }
    for (const old of prevManifest?.files ?? []) {
      const rel = old?.path;
      if (!rel || nextSet.has(rel) || rel.includes('..')) continue;
      const full = path.join(target, rel);
      try { if (fs.existsSync(full)) { fs.rmSync(full, { force: true }); removed.push(rel); } } catch { /* ignore */ }
    }
    try {
      const oldAnchorDir = path.join(target, 'src', 'anchor');
      if (fs.existsSync(oldAnchorDir) && fs.readdirSync(oldAnchorDir).length === 0) fs.rmdirSync(oldAnchorDir);
    } catch { /* ignore */ }
    const manifest = {
      id: PLUGIN_ID, version: pluginVersion(root), installedAt: new Date(now).toISOString(), sourceRoot: root,
      files: entries, enableHint: 'Antigravity -> Plugins -> agy-ember (config.json is never edited by ember)',
    };
    fs.writeFileSync(path.join(target, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  return { ok: true, target, files: entries, removed, dryRun };
}

export const isInstalled = (target = installedPluginRoot()) => fs.existsSync(path.join(target, 'plugin.json'));
