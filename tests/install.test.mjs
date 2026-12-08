import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MANIFEST_NAME, installPlugin, isInstalled, listInstallFiles, readManifest } from '../src/install.mjs';

function makePluginRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-src-'));
  fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ name: 'agy-ember', version: '1.0.0' }));
  fs.writeFileSync(path.join(root, 'hooks.json'), '{}');
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  for (const dir of ['src', 'hooks', 'bin', 'docs', 'scripts', 'assets', 'sidecars/ember']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'file.mjs'), '// fixture\n');
  }
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'x.test.mjs'), '// not shipped\n');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return root;
}

test('the file list is the shipped surface, not the checkout', () => {
  const root = makePluginRoot();
  const files = listInstallFiles(root);
  assert.ok(files.includes('plugin.json'));
  assert.ok(files.includes('src/file.mjs'));
  assert.ok(files.includes('sidecars/ember/file.mjs'));
  assert.equal(files.some((file) => file.startsWith('tests/')), false);
  assert.equal(files.some((file) => file.startsWith('.git/')), false);
});

test('install copies files and writes a hash manifest', () => {
  const root = makePluginRoot();
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ember-dst-')), 'agy-ember');

  const result = installPlugin({ root, target, now: Date.UTC(2026, 11, 8) });
  assert.equal(result.ok, true);
  assert.equal(isInstalled(target), true);
  assert.ok(fs.existsSync(path.join(target, 'src', 'file.mjs')));

  const manifest = readManifest(target);
  assert.equal(manifest.id, 'agy-ember');
  assert.equal(manifest.version, '1.0.0');
  assert.equal(manifest.files.length, result.files.length);
  assert.match(manifest.files[0].sha256, /^[0-9a-f]{64}$/);
  assert.ok(fs.existsSync(path.join(target, MANIFEST_NAME)));
});

test('the installer never writes outside its target', () => {
  const root = makePluginRoot();
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ember-dst-')), 'agy-ember');
  installPlugin({ root, target });
  assert.equal(fs.existsSync(path.join(target, 'tests')), false);
  assert.equal(fs.existsSync(path.join(target, '.git')), false);
});

test('a dry run reports the plan without touching the disk', () => {
  const root = makePluginRoot();
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ember-dst-')), 'agy-ember');
  const result = installPlugin({ root, target, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.ok(result.files.length > 0);
  assert.equal(fs.existsSync(target), false);
});

test('installing twice is idempotent', () => {
  const root = makePluginRoot();
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ember-dst-')), 'agy-ember');
  const first = installPlugin({ root, target });
  const second = installPlugin({ root, target });
  assert.deepEqual(second.files, first.files);
});
