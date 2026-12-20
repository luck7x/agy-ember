import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  checkForUpdates,
  compareSemver,
  extractTarGz,
  normalizeUpdateState,
  parseRepoSlug,
  parseSemver,
  performUpdate,
  shouldAutoCheck,
  summarizeNotes,
} from '../src/update.mjs';

function makeTarHeader(name, size, typeFlag = '0') {
  const buf = Buffer.alloc(512, 0);
  buf.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  buf.write('0000644\0', 100, 8, 'utf8');
  buf.write('0000000\0', 108, 8, 'utf8');
  buf.write('0000000\0', 116, 8, 'utf8');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  buf.write('00000000000\0', 136, 12, 'utf8');
  buf.fill(' ', 148, 156);
  buf.write(typeFlag, 156, 1, 'utf8');
  buf.write('ustar\0', 257, 6, 'utf8');
  buf.write('00', 263, 2, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i];
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return buf;
}

function buildTarGz(files) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    chunks.push(makeTarHeader(name, data.length, '0'));
    const pad = (512 - (data.length % 512)) % 512;
    chunks.push(data);
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('semver parsing and comparison handle releases and prereleases accurately', () => {
  assert.deepEqual(parseSemver('v3.6.0'), { major: 3, minor: 6, patch: 0, pre: [], raw: '3.6.0' });
  assert.equal(compareSemver('3.6.0', '3.5.3'), 1);
  assert.equal(compareSemver('3.5.3', '3.6.0'), -1);
  assert.equal(compareSemver('v3.5.3', '3.5.3'), 0);
  assert.equal(compareSemver('3.6.0', '3.6.0-beta.1'), 1);
  assert.equal(compareSemver('3.6.0-beta.2', '3.6.0-beta.1'), 1);
});

test('parseRepoSlug and summarizeNotes extract clean GitHub metadata', () => {
  assert.equal(parseRepoSlug('https://github.com/luck7x/agy-ember.git'), 'luck7x/agy-ember');
  assert.equal(parseRepoSlug('git@github.com:foo/bar.git'), 'foo/bar');
  assert.equal(parseRepoSlug('invalid'), 'luck7x/agy-ember');
  assert.equal(
    summarizeNotes('## Highlights\n- Add update checker\n- Fix Team quota\n\n---\nExtra details'),
    'Highlights · Add update checker · Fix Team quota',
  );
});

test('shouldAutoCheck enforces opt-out, 6h interval, and 30m error backoff', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  assert.equal(shouldAutoCheck(null, { autoUpdateCheck: false }, now), false);
  assert.equal(shouldAutoCheck(null, { autoUpdateCheck: true }, now), true);
  assert.equal(shouldAutoCheck({ checkedAt: new Date(now - 3600000).toISOString() }, { autoUpdateCheck: true }, now), false);
  assert.equal(shouldAutoCheck({ checkedAt: new Date(now - 7 * 3600000).toISOString() }, { autoUpdateCheck: true }, now), true);
  assert.equal(shouldAutoCheck({ checkedAt: new Date(now - 40 * 60000).toISOString(), error: 'timeout' }, { autoUpdateCheck: true }, now), true);
});

test('normalizeUpdateState hides hasUpdate once currentVersion catches up', () => {
  const caughtUp = normalizeUpdateState({
    currentVersion: '3.5.3',
    latestVersion: '3.6.0',
    hasUpdate: true,
    updatedTo: '3.6.0',
  }, '3.6.0');
  assert.equal(caughtUp.hasUpdate, false);
  assert.equal(caughtUp.currentVersion, '3.6.0');
});

test('checkForUpdates prefers GitHub Release, then falls back to tags and raw plugin.json', async () => {
  const relResult = await checkForUpdates({
    repo: 'luck7x/agy-ember',
    currentVersion: '3.5.3',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        tag_name: 'v3.6.0',
        html_url: 'https://github.com/luck7x/agy-ember/releases/tag/v3.6.0',
        tarball_url: 'https://api.github.com/repos/luck7x/agy-ember/tarball/v3.6.0',
        body: '- Auto update prompt',
      }),
    }),
  });
  assert.equal(relResult.ok, true);
  assert.equal(relResult.hasUpdate, true);
  assert.equal(relResult.latestVersion, '3.6.0');
  assert.equal(relResult.source, 'release');

  const tagResult = await checkForUpdates({
    repo: 'luck7x/agy-ember',
    currentVersion: '3.5.3',
    fetchImpl: async (url) => {
      if (url.includes('/releases/latest')) return { ok: false, status: 404, text: async () => '{}' };
      if (url.includes('/tags')) return { ok: true, status: 200, text: async () => JSON.stringify([{ name: 'v3.5.4' }, { name: 'v3.5.3' }]) };
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  assert.equal(tagResult.ok, true);
  assert.equal(tagResult.latestVersion, '3.5.4');
  assert.equal(tagResult.source, 'tag');

  const rawResult = await checkForUpdates({
    repo: 'luck7x/agy-ember',
    currentVersion: '3.5.3',
    fetchImpl: async (url) => {
      if (url.includes('raw.githubusercontent.com')) return { ok: true, status: 200, text: async () => JSON.stringify({ version: '3.7.0' }) };
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  assert.equal(rawResult.ok, true);
  assert.equal(rawResult.latestVersion, '3.7.0');
  assert.equal(rawResult.source, 'branch');
});

test('extractTarGz and performUpdate deploy an archive cleanly without git', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-upd-test-'));
  const target = path.join(tmp, 'installed');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'plugin.json'), JSON.stringify({ name: 'agy-ember', version: '3.5.3' }));

  const tarball = buildTarGz({
    'luck7x-agy-ember-abc123/plugin.json': JSON.stringify({ name: 'agy-ember', version: '3.6.0' }),
    'luck7x-agy-ember-abc123/package.json': JSON.stringify({ name: 'agy-ember', version: '3.6.0' }),
    'luck7x-agy-ember-abc123/hooks.json': '{}',
    'luck7x-agy-ember-abc123/sidecars/ember/main.mjs': '// updated\n',
    'luck7x-agy-ember-abc123/assets/capsule.js': "const VERSION = '3.6.0';\n",
    'luck7x-agy-ember-abc123/src/install.mjs': '// install\n',
  });

  const unpackDir = path.join(tmp, 'unpack');
  fs.mkdirSync(unpackDir, { recursive: true });
  const files = extractTarGz(tarball, unpackDir);
  assert.ok(files.includes('plugin.json'));
  assert.ok(files.includes('assets/capsule.js'));

  const result = await performUpdate({
    root: target,
    target,
    repo: 'luck7x/agy-ember',
    fetchImpl: async (url) => {
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            tag_name: 'v3.6.0',
            tarball_url: 'https://github.com/luck7x/agy-ember/archive/refs/tags/v3.6.0.tar.gz',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => tarball,
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.updated, true);
  assert.equal(result.method, 'archive');
  assert.equal(result.version, '3.6.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8')).version, '3.6.0');
  assert.match(fs.readFileSync(path.join(target, 'assets/capsule.js'), 'utf8'), /3\.6\.0/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('performUpdate refuses to stomp a dirty git checkout unless forced', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-git-upd-'));
  const repoDir = path.join(tmp, 'repo');
  const target = path.join(tmp, 'installed');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'plugin.json'), JSON.stringify({ name: 'agy-ember', version: '3.5.3' }));
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'plugin.json'), JSON.stringify({ name: 'agy-ember', version: '3.5.3' }));

  const dirtyResult = await performUpdate({
    root: repoDir,
    target,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ tag_name: 'v3.6.0' }),
    }),
    gitExec: () => ({ status: 0, stdout: ' M src/update.mjs\n', stderr: '' }),
  });

  assert.equal(dirtyResult.ok, false);
  assert.equal(dirtyResult.dirtyCheckout, true);
  assert.match(dirtyResult.error, /未提交改动/);

  fs.rmSync(tmp, { recursive: true, force: true });
});
