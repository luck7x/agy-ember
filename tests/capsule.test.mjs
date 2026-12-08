import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  APPLY_FN, BINDING_NAME, buildApplyScript, buildCapsuleScript, buildProbeScript, buildReloadScript, capsuleSource,
} from '../src/capsule.mjs';

const asset = capsuleSource();

test('the capsule asset is a self-contained IIFE with a version guard', () => {
  assert.match(asset, /attachShadow\(\{\s*mode:\s*'open'\s*\}\)/);
  assert.match(asset, /const VERSION = '1\.1\.0'/);
  assert.match(asset, /__emberCapsule/);
  assert.match(asset, /ember\.capsule\.pos/);
  assert.match(asset, /ember\.capsule\.min/);
  assert.ok(asset.length > 4000, 'the asset carries the whole UI');
});

test('the capsule never writes global CSS or host classes', () => {
  assert.equal(/document\.body\.style/.test(asset), false);
  assert.equal(/document\.head\.appendChild/.test(asset), false);
  assert.equal(/insertRule/.test(asset), false);
  assert.equal(/className\s*=\s*'ember/.test(asset), false, 'no host-level class names');
  assert.match(asset, /:host \{/);
});

test('the capsule speaks the binding protocol', () => {
  assert.match(asset, new RegExp(BINDING_NAME));
  assert.match(asset, /__emberCapsule\.apply/);
  assert.equal(APPLY_FN, '__emberCapsule');
});

test('buildCapsuleScript appends the initial state and stays valid JS', () => {
  const script = buildCapsuleScript({ status: 'WARM', conversation: { remainingText: '42:13' } });
  assert.ok(script.startsWith(asset.slice(0, 40)));
  assert.match(script, /__emberCapsule\.apply\(\{"type":"state"/);
  assert.doesNotThrow(() => new Function(script)); // eslint-disable-line no-new-func
});

test('buildCapsuleScript without a state is just the asset', () => {
  assert.equal(buildCapsuleScript(null), asset);
});

test('state payloads with line separators cannot break the injected source', () => {
  const script = buildApplyScript({ type: 'state', state: { title: 'a\u2028b\u2029c' } });
  assert.equal(script.includes('\u2028'), false);
  assert.match(script, /\\u2028/);
  assert.doesNotThrow(() => new Function(script)); // eslint-disable-line no-new-func
});

test('the probe reports only cheap facts', () => {
  const probe = buildProbeScript();
  assert.match(probe, /ember-capsule-host/);
  assert.match(probe, /shadowRoot/);
  assert.match(probe, /bridge/);
  assert.match(probe, new RegExp(BINDING_NAME));
  assert.doesNotThrow(() => new Function(`return ${probe}`)); // eslint-disable-line no-new-func
});

test('the reload script is the same asset, so a refresh re-mounts', () => {
  assert.equal(buildReloadScript({ status: 'ACTIVE' }), buildCapsuleScript({ status: 'ACTIVE' }));
});

test('the asset ships in the installed file list', () => {
  const root = path.join(import.meta.dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'assets', 'capsule.js')));
});
