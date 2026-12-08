import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  APPLY_FN, BINDING_NAME, buildApplyScript, buildCapsuleScript, buildProbeScript, buildReloadScript, capsuleBuild, capsuleSource,
  capsuleVersion,
} from '../src/capsule.mjs';

const asset = capsuleSource();

test('the capsule asset is a self-contained IIFE that always replaces a mounted instance', () => {
  assert.match(asset, /attachShadow\(\{\s*mode:\s*'open'\s*\}\)/);
  assert.match(asset, /const VERSION = '1\.1\.1'/);
  assert.match(asset, /__emberCapsule/);
  assert.match(asset, /ember\.capsule\.pos/);
  assert.match(asset, /ember\.capsule\.min/);
  assert.match(asset, /__emberCapsule\?\.dispose\?\.\(\)/, 'an upgrade must dispose the old instance');
  assert.equal(/version === VERSION\) return/.test(asset), false, 'no version-only early return');
  assert.ok(asset.length > 4000, 'the asset carries the whole UI');
});

test('the panel can never scroll horizontally', () => {
  assert.match(asset, /width: 360px; max-width: 360px/);
  assert.match(asset, /overflow-x: hidden; overflow-y: auto/);
  assert.match(asset, /\* \{ box-sizing: border-box; min-width: 0; \}/);
  assert.match(asset, /grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(asset, /grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(asset, /::-webkit-scrollbar \{ width: 6px; \}/);
});

test('the capsule UI is Chinese and never shows an internal enum', () => {
  for (const text of ['Ember 缓存保温', '守护会话', '剩余保温', '上下文', '缓存命中', '剩余额度',
    '已开启保温', '点击开启保温', '重置计时', '立即冬眠', '保温时长预算', '起跳上下文门槛',
    '到期前趁热压缩', '最低额度保护线', '高级阈值设置', '断点与最近动态', '切到本窗', '分钟']) {
    assert.ok(asset.includes(text), `missing Chinese label: ${text}`);
  }
  assert.equal(asset.includes('MODEL_PLACEHOLDER_'), false, 'the enum must never be rendered');
  assert.match(asset, /windowCascadeId/);
  assert.match(asset, /focus-conversation/);
});

test('the amber toggle replaces the native checkbox', () => {
  assert.match(asset, /appearance: none; -webkit-appearance: none/);
  assert.match(asset, /class="sw"/);
});

test('the arm button is a real master switch', () => {
  assert.match(asset, /this\.request\(this\.state\?\.armed \? 'off' : 'arm', \{\}\)/);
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

test('buildCapsuleScript without a state is the asset plus the build stamp', () => {
  const script = buildCapsuleScript(null);
  assert.ok(script.startsWith(asset.slice(0, 40)));
  assert.equal(script.includes('"type":"state"'), false, 'no state payload');
  assert.ok(script.includes(capsuleBuild()), 'the build stamp is always present');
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

test('every ref that wire() reads actually exists', () => {
  const refsBlock = /this\.refs = \{([\s\S]*?)\n {6}\};/.exec(asset);
  assert.ok(refsBlock, 'refs object found');
  const refKeys = new Set([...refsBlock[1].matchAll(/([A-Za-z_$][\w$]*)\s*[,:]/g)].map((m) => m[1]));
  assert.ok(refKeys.has('shadow'), 'the shadow root must be in refs');
  assert.ok(refKeys.has('cap'));
  assert.ok(refKeys.has('focus'));

  // Anything destructured out of this.refs must exist, or wire() throws and every panel
  // button goes dead (the v1.1.0 regression).
  for (const match of asset.matchAll(/const \{([^}]+)\} = this\.refs;/g)) {
    for (const key of match[1].split(',').map((part) => part.trim()).filter(Boolean)) {
      assert.ok(refKeys.has(key), `wire() destructures missing ref: ${key}`);
    }
  }
});

test('the asset ships in the installed file list', () => {
  const root = path.join(import.meta.dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'assets', 'capsule.js')));
});

test('the capsule version is readable from the asset, so upgrades can hot-replace it', () => {
  assert.equal(capsuleVersion(), '1.1.1');
  assert.match(capsuleBuild(), /^[0-9a-f]{12}$/);
});

test('every injection is stamped with the asset build hash', () => {
  const build = capsuleBuild();
  assert.ok(buildCapsuleScript(null).includes(`__emberCapsule.build="${build}"`));
  assert.ok(buildCapsuleScript({ status: 'WARM' }).includes(build));
  assert.match(buildProbeScript(), /build: cap\?cap\.build:null/);
});
