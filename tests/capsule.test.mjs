import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  APPLY_FN, BINDING_NAME, buildApplyScript, buildCapsuleScript, buildProbeScript, buildReloadScript,
  capsuleBuild, capsuleSource, capsuleVersion,
} from '../src/capsule.mjs';

const asset = capsuleSource();

test('the capsule is a self-contained IIFE that always replaces a mounted instance', () => {
  assert.match(asset, /attachShadow\(\{\s*mode:\s*'open'\s*\}\)/);
  assert.match(asset, /const VERSION = '3\.0\.0'/);
  assert.match(asset, /__emberCapsule/);
  assert.match(asset, /ember\.capsule\.pos/);
  assert.match(asset, /__emberCapsule\?\.dispose\?\.\(\)/, 'an upgrade must dispose the old instance');
  assert.equal(/version === VERSION\) return/.test(asset), false, 'no version-only early return');
  assert.ok(asset.length > 4000, 'the asset carries the whole UI');
});

test('the panel can never scroll horizontally', () => {
  assert.match(asset, /width: 352px; max-width: 352px/);
  assert.match(asset, /overflow-x: hidden; overflow-y: auto/);
  assert.match(asset, /\* \{ box-sizing: border-box; min-width: 0; \}/);
  assert.match(asset, /grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(asset, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(asset, /::-webkit-scrollbar \{ width: 6px; \}/);
});

test('the main view is the three numbers, not a form', () => {
  for (const text of ['当前上下文', '缓存状态', '保活剩余', '正在保活的会话']) {
    assert.ok(asset.includes(text), `missing main-view label: ${text}`);
  }
  const main = /<div data-view="main">([\s\S]*?)<div data-view="settings"/.exec(asset);
  assert.ok(main, 'main view exists');
  assert.equal(/<input/.test(main[1]), false, 'no inputs on the first screen');
});

test('every input lives in the settings view', () => {
  for (const text of ['设置', '保活时长', '自动起跳门槛', '同时保活上限', '到期趁热压缩', '最低额度底线', '高级阈值', '最近续命 / 压缩记录']) {
    assert.ok(asset.includes(text), `missing settings label: ${text}`);
  }
  for (const key of ['targetWarmMinutes', 'warmMinTokens', 'maxConcurrentSessions', 'hotCompactEnabled', 'hotCompactMinTokens', 'minQuotaPercent', 'costPerPingThreshold', 'hitRateThreshold', 'showCapsule']) {
    assert.ok(asset.includes(`data-cfg="${key}"`), key);
  }
  assert.match(asset, /data-f="gear"/);
  assert.match(asset, /data-f="back"/);
});

test('the pool header drops the cap when the limit is 0', () => {
  assert.match(asset, /limit > 0 \? `正在保活的会话 \(\$\{count}\/\$\{limit}\)` : `正在保活的会话 \(\$\{count}\)`/);
  assert.match(asset, /0 = 不限，默认全部守护/);
  assert.match(asset, /data-cfg="maxConcurrentSessions"><span class="unit">个<\/span>/);
  assert.match(asset, /min="0" max="10" step="1" data-cfg="maxConcurrentSessions"/);
});

test('the view follows the focused pane, not the pathname', () => {
  assert.match(asset, /focusin/);
  assert.match(asset, /pointerdown/);
  assert.match(asset, /capture: true, passive: true/);
  assert.match(asset, /data-tiling-pane/);
  assert.match(asset, /data-pane-unfocused/);
  assert.match(asset, /data-testid="conversation-view"\]\[data-cascade-id\]/);
  assert.match(asset, /focusedPaneOf/);
  assert.match(asset, /setInterval\(fire, 350\)/);
  // The first fire() must announce the window and every visible pane.
  assert.match(asset, /let last = null;/);
  assert.match(asset, /panes: panes\.map\(\(pane\) => \(\{ cascadeId: pane\.cascadeId, title: pane\.title \}\)\)/);
});

test('the local ticker never re-expands the short cache text', () => {
  // Regression: tickLocal used to rebuild `命中 · 后续命` every second, undoing the view model.
  assert.ok(asset.includes('v.nextPingMs > 0 ? `${v.nextPingText} 后续命`'), 'the ticker only refreshes a live countdown');
  assert.equal(asset.includes('${v.hitText}命中'), false, 'no long sentence in the ticker');
});

test('the split bar only renders in split view', () => {
  assert.match(asset, /r\.panes\.hidden = marked\.length < 2/);
  assert.match(asset, /data-f="panes"/);
  assert.match(asset, /data-pane', pane\.cascadeId/);
  assert.match(asset, /sideLabel\(index, localPanes\.length\)/);
  assert.match(asset, /paneIdFromEvent/);
  assert.match(asset, /data-tiling-pane/);
  assert.match(asset, /paneStick/);
  assert.match(asset, /pendingView/);
});

test('the pill renders exactly what the view model computed', () => {
  assert.match(asset, /r\.text\.textContent = s\.capsule\?\.text/);
  assert.match(asset, /dot t-\$\{tone\}/);
  assert.match(asset, /s\.capsule\?\.badge/);
});

test('the capsule never writes global CSS or host classes', () => {
  assert.equal(/document\.body\.style/.test(asset), false);
  assert.equal(/document\.head\.appendChild/.test(asset), false);
  assert.equal(/insertRule/.test(asset), false);
  assert.match(asset, /:host \{/);
});

test('the capsule speaks the binding protocol and never shows an enum', () => {
  assert.match(asset, new RegExp(BINDING_NAME));
  assert.equal(asset.includes('MODEL_PLACEHOLDER_'), false);
  assert.equal(APPLY_FN, '__emberCapsule');
});

test('every ref that wire() reads actually exists', () => {
  const refsBlock = /this\.refs = \{([\s\S]*?)\n {6}\};/.exec(asset);
  assert.ok(refsBlock, 'refs object found');
  const refKeys = new Set([...refsBlock[1].matchAll(/([A-Za-z_$][\w$]*)\s*[,:]/g)].map((m) => m[1]));
  assert.ok(refKeys.has('shadow'), 'the shadow root must be in refs');
  assert.ok(refKeys.has('cap'));
  assert.ok(refKeys.has('pool'));

  for (const match of asset.matchAll(/const \{([^}]+)\} = this\.refs;/g)) {
    for (const key of match[1].split(',').map((part) => part.trim()).filter(Boolean)) {
      assert.ok(refKeys.has(key), `wire() destructures missing ref: ${key}`);
    }
  }
});

test('buildCapsuleScript appends the initial state and stays valid JS', () => {
  const script = buildCapsuleScript({ status: 'WARM', view: { remainingText: '42:13' } });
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
  assert.doesNotThrow(() => new Function(`return ${probe}`)); // eslint-disable-line no-new-func
});

test('the reload script is the same asset, so a refresh re-mounts', () => {
  assert.equal(buildReloadScript({ status: 'ACTIVE' }), buildCapsuleScript({ status: 'ACTIVE' }));
});

test('version and build are readable from the asset', () => {
  assert.equal(capsuleVersion(), '3.0.0');
  assert.match(capsuleBuild(), /^[0-9a-f]{12}$/);
  assert.ok(buildCapsuleScript(null).includes(`__emberCapsule.build="${capsuleBuild()}"`));
});

test('the asset ships in the installed file list', () => {
  const root = path.join(import.meta.dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'assets', 'capsule.js')));
});
