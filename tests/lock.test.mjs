import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acquireLock, describeLock, isStale, readLock, refreshLock, releaseLock } from '../src/lock.mjs';

function lockFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ember-lock-')), 'ember.lock');
}

test('the first writer wins and the second is told who holds it', () => {
  const file = lockFile();
  const first = acquireLock(file, { pid: 111111, label: 'sidecar' });
  assert.equal(first.ok, true);

  const second = acquireLock(file, { pid: 222222, label: 'cli', isAliveImpl: () => true });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'held');
  assert.equal(second.holder.label, 'sidecar');

  first.release();
  assert.equal(readLock(file), null);
});

test('a lock left by a dead process is reclaimed', () => {
  const file = lockFile();
  fs.writeFileSync(file, JSON.stringify({ pid: 424242, label: 'ghost', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));

  const taken = acquireLock(file, { pid: 333333, isAliveImpl: () => false });
  assert.equal(taken.ok, true);
  assert.equal(readLock(file).pid, 333333);
});

test('live PID holder is NEVER preempted by idle heartbeat age; only dead or PID-less stale lock is reclaimed', () => {
  const now = Date.UTC(2026, 11, 8);
  const file = lockFile();
  fs.writeFileSync(file, JSON.stringify({
    pid: 999,
    label: 'idle-sidecar',
    startedAt: new Date(now - 3600000).toISOString(),
    heartbeatAt: new Date(now - 900000).toISOString(),
  }));

  assert.equal(isStale(readLock(file), { now, staleMs: 90000, isAliveImpl: () => true }), false);
  const blocked = acquireLock(file, { pid: 444444, now, staleMs: 90000, isAliveImpl: () => true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'held');

  // Legacy/PID-less lock with stale heartbeat IS still reclaimed
  fs.writeFileSync(file, JSON.stringify({
    label: 'orphan',
    startedAt: new Date(now - 3600000).toISOString(),
    heartbeatAt: new Date(now - 600000).toISOString(),
  }));
  assert.equal(isStale(readLock(file), { now, staleMs: 90000, isAliveImpl: () => true }), true);
  const taken = acquireLock(file, { pid: 444444, now, staleMs: 90000, isAliveImpl: () => true });
  assert.equal(taken.ok, true);
});

test('release is a no-op for a lock owned by somebody else', () => {
  const file = lockFile();
  fs.writeFileSync(file, JSON.stringify({ pid: 777, label: 'other', startedAt: new Date().toISOString() }));
  assert.equal(releaseLock(file, 888), false);
  assert.equal(readLock(file).pid, 777);
});

test('refresh only touches our own lock', () => {
  const file = lockFile();
  const lock = acquireLock(file, { pid: process.pid, label: 'self' });
  assert.equal(lock.ok, true);
  assert.equal(refreshLock(file, process.pid), true);
  assert.equal(refreshLock(file, 123456), false);
  lock.release();
});

test('describeLock always returns something readable', () => {
  assert.equal(describeLock(null), 'no lock');
  assert.match(describeLock({ label: 'sidecar', pid: 1, startedAt: 'x' }), /sidecar pid 1/);
});
