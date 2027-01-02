import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ipcTokenPath, startIpcServer } from '../src/ipc.mjs';

const cli = path.join(import.meta.dirname, '..', 'bin', 'ember.mjs');

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-cli-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    version: 1,
    armed: true,
    armedAt: '2026-12-08T08:00:00.000Z',
    config: {},
    learners: {
      MODEL_PLACEHOLDER_M532: { warmGapMs: 204000, coldGapMs: null, samples: 2, label: 'Gemini 4 Neon (High)' },
    },
    activeCascadeId: 'cid-real',
    conversations: {
      'cid-real': {
        cascadeId: 'cid-real',
        title: 'AIRS Skill Folder Restructuring And Indexing',
        state: 'WARM',
        model: 'MODEL_PLACEHOLDER_M532',
        modelLabel: 'Gemini 4 Neon (High)',
        budgetPercent: 63.41683,
        contextTokens: 229944,
        pings: 3,
        lastHitRate: 0.98,
        windowEndsAt: '2026-12-08T09:42:20.759Z',
        nextPingAt: '2026-12-08T09:05:46.130Z',
      },
    },
  }, null, 2));
  return dir;
}

function run(dir, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, EMBER_DATA_DIR: dir, EMBER_LOG_LEVEL: 'silent' },
    encoding: 'utf8',
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

test('status shows the real model name and budget, not the enum', () => {
  const dir = sandbox();
  const { stdout, status } = run(dir, ['status']);
  assert.equal(status, 0);
  assert.match(stdout, /Gemini 4 Neon \(High\)/);
  assert.equal(stdout.includes('MODEL_PLACEHOLDER_'), false, 'the CLI never prints the enum either');
  assert.match(stdout, /budget 63\.4%/);
  assert.match(stdout, /ttl\s+Gemini 4 Neon \(High\): \d+\.\dm/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('status --json carries modelLabel and budgetPercent through', () => {
  const dir = sandbox();
  const { stdout } = run(dir, ['status', '--json']);
  const payload = JSON.parse(stdout);
  assert.equal(payload.armed, true);
  assert.equal(payload.conversations[0].modelLabel, 'Gemini 4 Neon (High)');
  assert.ok(Math.abs(payload.conversations[0].budgetPercent - 63.41683) < 1e-9);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('warm arms the daemon and stores the minutes; off disarms it', () => {
  const dir = sandbox();
  assert.equal(run(dir, ['warm', '30']).status, 0);
  let state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.armed, true);
  assert.equal(state.config.targetWarmMinutes, 30);

  assert.equal(run(dir, ['off']).status, 0);
  state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.armed, false);
  assert.equal(state.config.enabled, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('clear-trip releases a tripped conversation', () => {
  const dir = sandbox();
  const file = path.join(dir, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.conversations['cid-real'].state = 'TRIPPED';
  state.conversations['cid-real'].tripReason = 'budget_floor';
  fs.writeFileSync(file, JSON.stringify(state, null, 2));

  assert.equal(run(dir, ['clear-trip']).status, 0);
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(after.conversations['cid-real'].state, 'ACTIVE');
  assert.equal(after.conversations['cid-real'].tripReason ?? null, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function runAsync(dir, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, EMBER_DATA_DIR: dir, EMBER_LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ stdout, stderr, status }));
  });
}

test('isolated CLI subprocess completes live IPC requests without premature event-loop exit', async () => {
  const dir = sandbox();
  const received = [];
  const srv = await startIpcServer({
    dir,
    onMessage: (msg) => {
      received.push(msg.cmd);
      if (msg.cmd === 'status') {
        const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
        s.conversations['cid-real'].title = 'Live Sidecar RAM State';
        return { ok: true, state: s };
      }
      if (msg.cmd === 'config') return { ok: true, config: { heavyCompactMinTokens: Number(msg.patch?.heavyCompactMinTokens) } };
      return { ok: false, error: 'unsupported_test_cmd' };
    },
  });
  try {
    assert.equal(srv.ok, true);
    const st = await runAsync(dir, ['status', '--json']);
    assert.equal(st.status, 0);
    const payload = JSON.parse(st.stdout);
    assert.equal(payload.conversations[0].title, 'Live Sidecar RAM State');

    const cfg = await runAsync(dir, ['config', 'heavyCompactMinTokens=230000']);
    assert.equal(cfg.status, 0);
    assert.equal(JSON.parse(cfg.stdout).heavyCompactMinTokens, 230000);
    assert.deepEqual(received, ['status', 'config']);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isolated CLI subprocess falls back cleanly when stale ipc.token exists without live server', async () => {
  const dir = sandbox();
  fs.writeFileSync(ipcTokenPath(dir), 'stale-dead-sidecar-token\n', 'utf8');
  try {
    const st = await runAsync(dir, ['status', '--json']);
    assert.equal(st.status, 0);
    assert.equal(JSON.parse(st.stdout).conversations[0].cascadeId, 'cid-real');

    const warm = await runAsync(dir, ['warm', '25']);
    assert.equal(warm.status, 0);
    assert.match(warm.stdout, /warm budget 25 min armed/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(saved.config.targetWarmMinutes, 25);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isolated CLI subprocess surfaces Sidecar business rejection without falling through to disk lock', async () => {
  const dir = sandbox();
  const srv = await startIpcServer({
    dir,
    onMessage: () => ({ ok: false, error: 'invalid_patch_rejected' }),
  });
  try {
    assert.equal(srv.ok, true);
    const res = await runAsync(dir, ['config', 'heavyCompactMinTokens=180000']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /invalid_patch_rejected/);
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(disk.config.heavyCompactMinTokens, undefined);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});