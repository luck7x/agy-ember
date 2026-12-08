/**
 * Deploy the plugin into the Antigravity plugin directory.
 *
 * `~/.gemini/config/config.json` is deliberately NOT touched: enabling a plugin is a
 * user action in the UI (`plugins.<id>.enabled`), and hand-editing that file is exactly
 * the kind of change this project promises never to make. The installer copies files,
 * writes a hash manifest so a later `ember install` can prove what it deployed, and says
 * out loud that the UI toggle is still required.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ID, installedPluginRoot, pluginRoot } from './paths.mjs';

export const MANIFEST_NAME = '.ember-install.json';

export const INSTALL_DIRS = ['assets', 'bin', 'docs', 'hooks', 'scripts', 'sidecars', 'src'];
export const INSTALL_FILES = [
  'plugin.json',
  'hooks.json',
  'package.json',
  'LICENSE',
  'NOTICE',
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
];

const SKIP = new Set(['node_modules', '.git', '.ember', 'tests', '.github', 'plugin_data']);

export function listInstallFiles(root = pluginRoot()) {
  const files = [];
  for (const file of INSTALL_FILES) {
    const full = path.join(root, file);
    if (fs.existsSync(full)) files.push(file);
  }
  for (const dir of INSTALL_DIRS) {
    const base = path.join(root, dir);
    if (!fs.existsSync(base)) continue;
    walk(base, dir, files);
  }
  return files.sort();
}

function walk(base, prefix, out) {
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const relative = `${prefix}/${entry.name}`;
    const full = path.join(base, entry.name);
    if (entry.isDirectory()) walk(full, relative, out);
    else if (entry.isFile()) out.push(relative);
  }
}

export function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function readManifest(target = installedPluginRoot()) {
  try {
    return JSON.parse(fs.readFileSync(path.join(target, MANIFEST_NAME), 'utf8'));
  } catch {
    return null;
  }
}

export function pluginVersion(root = pluginRoot()) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * @returns {{ok: boolean, target: string, files: Array<{path: string, sha256: string}>, dryRun: boolean}}
 */
export function installPlugin({
  root = pluginRoot(),
  target = installedPluginRoot(),
  dryRun = false,
  now = Date.now(),
} = {}) {
  const files = listInstallFiles(root);
  if (!files.length) throw new Error(`nothing to install from ${root}`);

  const entries = files.map((file) => ({ path: file, sha256: sha256(path.join(root, file)) }));

  if (!dryRun) {
    fs.mkdirSync(target, { recursive: true });
    for (const file of files) {
      const from = path.join(root, file);
      const to = path.join(target, file);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    const manifest = {
      id: PLUGIN_ID,
      version: pluginVersion(root),
      installedAt: new Date(now).toISOString(),
      sourceRoot: root,
      files: entries,
      enableHint: 'Antigravity → Plugins → agy-ember (config.json is never edited by ember)',
    };
    fs.writeFileSync(path.join(target, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  return { ok: true, target, files: entries, dryRun };
}

export function isInstalled(target = installedPluginRoot()) {
  return fs.existsSync(path.join(target, 'plugin.json'));
}
