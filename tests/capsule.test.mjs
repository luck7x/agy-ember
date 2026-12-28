import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  APPLY_FN, BINDING_NAME, buildApplyScript, buildCapsuleScript, buildProbeScript, buildReloadScript,
  capsuleBuild, capsuleSource, capsuleVersion,
} from '../src/capsule.mjs';

const asset = capsuleSource();

test('the capsule is a self-contained IIFE that always replaces a mounted instance', () => {
  assert.match(asset, /attachShadow\(\{\s*mode:\s*'open'\s*\}\)/);
  assert.match(asset, /const VERSION = '3\.6\.5'/);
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
  for (const key of ['targetWarmMinutes', 'warmMinTokens', 'maxConcurrentSessions', 'hotCompactEnabled', 'hotCompactMinTokens', 'minQuotaPercent', 'costPerPingThreshold', 'hitRateThreshold', 'showCapsule', 'autoUpdateCheck']) {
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
  assert.match(asset, /panes: panes\.map\(\(pane\) => \(\{ cascadeId: pane\.cascadeId, title: pane\.title, kind: pane\.kind \}\)\)/);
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
  assert.match(asset, /sideLabel\(index, localPanes\.length, pane, localPanes\)/);
  assert.match(asset, /paneIdFromEvent/);
  assert.match(asset, /data-tiling-pane/);
  assert.match(asset, /side-question-tab-conversation/);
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
  assert.equal(capsuleVersion(), '3.6.5');
  assert.match(capsuleBuild(), /^[0-9a-f]{12}$/);
  assert.ok(buildCapsuleScript(null).includes(`__emberCapsule.build="${capsuleBuild()}"`));
});

test('the capsule carries update notification banner and check-update controls', () => {
  assert.match(asset, /data-f="upd"/);
  assert.match(asset, /data-f="upd-go"/);
  assert.match(asset, /data-f="upd-no"/);
  assert.match(asset, /data-f="upd-check"/);
  assert.match(asset, /apply-update/);
  assert.match(asset, /dismiss-update/);
  assert.match(asset, /check-update/);
});

test('the asset ships in the installed file list', () => {
  const root = path.join(import.meta.dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'assets', 'capsule.js')));
});

function loadCapsuleGeometry() {
  const sandbox = {
    globalThis: null,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    document: {
      getElementById: () => null,
      createElement: () => { throw new Error('headless mount skipped'); },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  return sandbox.__emberCapsule.geometry;
}

test('popover panel is decoupled from host layout and does not create a fixed containing block on host', () => {
  assert.match(asset, /contain:\s*style;/);
  assert.equal(/contain:\s*layout\s+style/.test(asset), false, 'contain: layout would trap position: fixed panel inside host');
  assert.match(asset, /\.panel\s*\{[\s\S]*?position:\s*fixed;/);
  assert.match(asset, /if \(!current\.moved\)/, 'click micro-jitter must not switch anchor mode');
  assert.match(asset, /try \{ cap\.releasePointerCapture\?\.\(current\.pointerId\); \} catch/, 'pointer capture failure must never block toggle');
  assert.match(asset, /globalThis\.addEventListener\('pointerup', onUp, true\)/, 'window-level pointerup tracks clicks even if cursor drifts off pill edge');
  assert.match(asset, /cap\.addEventListener\('click'/, 'native click fallback ensures expand works even if pointerup is dropped');
  assert.match(asset, /removeEventListener\('resize', this\.onResize\)/, 'dispose must remove resize listener');
  assert.match(asset, /this\.detachDragWindow\?\.\(\)/, 'dispose must remove window drag listeners');
  assert.match(asset, /syncRemoteUi/, 'capsule UI state syncs across ephemeral localhost ports via sidecar state');
});

test('normalizeAnchor migrates legacy bottom-right off-screen coordinates strictly inside the viewport', () => {
  const { normalizeAnchor } = loadCapsuleGeometry();
  // Exact real-world regression: pill dragged near bottom-right on 2560×1392 then reopened
  const norm = normalizeAnchor({ left: 2364, top: 1341 }, { width: 180, height: 32 }, { width: 2560, height: 1392 });
  assert.ok(norm);
  assert.ok(norm.left >= 8 && norm.left + 180 <= 2560 - 8);
  assert.ok(norm.top >= 8 && norm.top + 32 <= 1392 - 8);
  assert.equal(norm.anchor.h, 'right');
  assert.equal(norm.anchor.v, 'bottom');

  // Extreme off-screen legacy coordinate after shrinking window to 1024×600
  const shrunk = normalizeAnchor({ left: 2364, top: 1341 }, { width: 180, height: 32 }, { width: 1024, height: 600 });
  assert.equal(shrunk.left, 1024 - 180 - 8);
  assert.equal(shrunk.top, 600 - 32 - 8);
  assert.deepEqual({ ...shrunk.anchor }, { h: 'right', x: 8, v: 'bottom', y: 8 });
});

test('solvePopoverLayout keeps the panel 100% inside the viewport from all four corners', () => {
  const { solvePopoverLayout } = loadCapsuleGeometry();
  const vp = { width: 1920, height: 1080 };
  const panel = { width: 352, height: 420, intrinsicHeight: 420 };
  const cases = [
    { name: 'bottom-right', pill: { left: 1732, right: 1912, top: 1040, bottom: 1072, width: 180, height: 32 }, expectPlacement: 'top' },
    { name: 'bottom-left', pill: { left: 8, right: 188, top: 1040, bottom: 1072, width: 180, height: 32 }, expectPlacement: 'top' },
    { name: 'top-right', pill: { left: 1732, right: 1912, top: 8, bottom: 40, width: 180, height: 32 }, expectPlacement: 'bottom' },
    { name: 'top-left', pill: { left: 8, right: 188, top: 8, bottom: 40, width: 180, height: 32 }, expectPlacement: 'bottom' },
  ];

  for (const c of cases) {
    const out = solvePopoverLayout(c.pill, panel, vp);
    assert.equal(out.placement, c.expectPlacement, c.name);
    assert.ok(out.left >= 8, `${c.name}: left >= 8 (got ${out.left})`);
    assert.ok(out.left + panel.width <= vp.width - 8, `${c.name}: right <= vw-8`);
    assert.ok(out.top >= 8, `${c.name}: top >= 8 (got ${out.top})`);
    assert.ok(out.top + panel.height <= vp.height - 8, `${c.name}: bottom <= vh-8`);
    // Must not overlap the pill itself
    if (c.expectPlacement === 'top') {
      assert.ok(out.top + panel.height <= c.pill.top - 8, `${c.name}: sits cleanly above pill`);
    } else {
      assert.ok(out.top >= c.pill.bottom + 8, `${c.name}: sits cleanly below pill`);
    }
  }
});

test('solvePopoverLayout caps maxHeight on short viewports so the panel never overlaps the pill or clips', () => {
  const { solvePopoverLayout } = loadCapsuleGeometry();
  const vp = { width: 1280, height: 640 };
  const pill = { left: 1092, right: 1272, top: 310, bottom: 342, width: 180, height: 32 };
  const out = solvePopoverLayout(pill, { width: 352, height: 420, intrinsicHeight: 420 }, vp);
  assert.equal(out.placement, 'top');
  assert.ok(out.maxHeight <= 294, `maxHeight capped to spaceAbove (got ${out.maxHeight})`);
  assert.ok(out.top >= 8);
  assert.ok(out.top + out.maxHeight <= pill.top - 8);
});

test('capsule hydrates open/pos/view from sidecar state.ui when localStorage is empty (port restart)', () => {
  const sent = [];
  const storage = new Map();
  const sandbox = {
    globalThis: null,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    [BINDING_NAME]: (payload) => sent.push(JSON.parse(payload)),
    document: {
      getElementById: () => null,
      createElement: () => { throw new Error('headless mount skipped'); },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  const cap = sandbox.__emberCapsule;
  cap.localUiTouched = { open: false, pos: false, view: false };
  cap.pendingUi = {};
  cap.lastRemoteUi = null;
  cap.refs = { panel: { hidden: true, style: {} } };
  cap.clampHost = () => {};
  cap.layoutPanel = () => {};
  cap.scheduleLayout = () => {};
  cap.renderView = () => {};
  cap.paint = () => {};

  cap.syncRemoteUi({ open: true, pos: { h: 'right', x: 24, v: 'bottom', y: 80 }, view: 'settings' });
  assert.equal(cap.open, true);
  assert.equal(cap.refs.panel.hidden, false);
  assert.equal(cap.view, 'settings');
  assert.deepEqual({ ...cap.pos }, { h: 'right', x: 24, v: 'bottom', y: 80 });
  assert.equal(sent.length, 0, 'remote hydration must not echo back a bridge write');

  // Local toggle writes back through the ui bridge.
  cap.setOpen(false);
  assert.equal(cap.open, false);
  assert.equal(cap.refs.panel.hidden, true);
  assert.equal(sent.at(-1).method, 'ui');
  assert.deepEqual(sent.at(-1).payload, { open: false });
});

test('capsule DOM helpers detect /btw side-question panes, track focus, and label 主窗 / 支线 cleanly', () => {
  const docState = {
    body: { tag: 'BODY' },
    documentElement: { tag: 'HTML' },
    activeElement: null,
    tilingPanes: [],
    sideViews: [],
    tabs: new Map(),
  };

  const sandbox = {
    globalThis: null,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    document: {
      get body() { return docState.body; },
      get documentElement() { return docState.documentElement; },
      get activeElement() { return docState.activeElement; },
      getElementById: () => null,
      createElement: () => { throw new Error('headless mount skipped'); },
      querySelector: (sel) => {
        const tabMatch = /^\[data-tab-id="([^"]+)"\]$/.exec(sel);
        if (tabMatch) return docState.tabs.get(tabMatch[1]) ?? null;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '[data-tiling-pane]') return docState.tilingPanes;
        if (sel.includes('side-question-tab-conversation')) return docState.sideViews;
        return [];
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  const { detectPanes, focusedPaneOf, paneIdAt, sideLabel, cleanSideTitle } = sandbox.__emberCapsule.dom;

  assert.equal(cleanSideTitle('支线提问：单窗口推理讲解策略'), '支线 · 单窗口推理讲解策略');
  assert.equal(cleanSideTitle('支线提问：'), '支线提问');

  const leftInput = { id: 'left-input' };
  const leftView = {
    getAttribute: (k) => (k === 'data-cascade-id' ? 'cid-main' : null),
    getBoundingClientRect: () => ({ x: 256, y: 46, width: 1050, height: 1300 }),
  };
  const leftPaneEl = {
    getBoundingClientRect: () => ({ x: 256, y: 46, width: 1050, height: 1300 }),
    contains: (node) => node === leftInput || node === leftView,
    querySelector: (sel) => {
      if (sel.includes('data-cascade-id')) return leftView;
      if (sel === '[data-testid="pane-title-bar"]') return { textContent: '主课题讨论' };
      return null;
    },
  };
  leftInput.closest = (sel) => (sel.includes('[data-tiling-pane]') ? leftPaneEl : null);

  const btwInput = { id: 'btw-input' };
  let sideRect = { x: 1314, y: 46, width: 1238, height: 1300 };
  let sideView = null;
  const sideScope = {
    getBoundingClientRect: () => sideRect,
    contains: (node) => node === btwInput || node === sideView,
    querySelector: (sel) => {
      if (sel === '[data-testid="side-question-tab-header-title"]') {
        return { textContent: '支线提问：单窗口推理讲解策略' };
      }
      if (sel.includes('side-question-tab-conversation')) return sideView;
      return null;
    },
  };
  sideView = {
    getAttribute: (k) => (k === 'data-cascade-id' ? 'cid-btw' : null),
    getBoundingClientRect: () => sideRect,
    closest: (sel) => {
      if (sel.includes('data-tiling-pane')) return null;
      if (sel.includes('data-side-panel-focus-scope')) return sideScope;
      return null;
    },
  };
  btwInput.closest = (sel) => (sel.includes('data-side-panel-focus-scope') ? sideScope : null);

  const btwTabBtn = {
    getAttribute: (k) => (k === 'data-tab-id' ? 'side_question__cid-btw' : null),
    closest: (sel) => {
      if (sel === '[data-tab-id]') return btwTabBtn;
      if (sel.includes('data-side-panel-focus-scope')) return sideScope;
      return null;
    },
  };
  const otherTabBtn = {
    getAttribute: (k) => (k === 'data-tab-id' ? 'sidecar__other-plugin/panel__/' : null),
    closest: (sel) => {
      if (sel === '[data-tab-id]') return otherTabBtn;
      if (sel.includes('data-side-panel-focus-scope')) return sideScope;
      return null;
    },
  };

  docState.tilingPanes = [leftPaneEl];
  docState.sideViews = [sideView];

  const panes = detectPanes();
  assert.equal(panes.length, 2);
  assert.deepEqual(
    Array.from(panes, (p) => ({ id: p.cascadeId, kind: p.kind, title: p.title, label: sideLabel(p.index, panes.length, p, panes) })),
    [
      { id: 'cid-main', kind: 'tiling', title: '主课题讨论', label: '主窗' },
      { id: 'cid-btw', kind: 'side_question', title: '支线 · 单窗口推理讲解策略', label: '支线' },
    ],
  );

  // Clicking/focusing inside `/btw` composer or its tab button resolves immediately; non-btw tab returns null.
  assert.equal(paneIdAt(btwInput), 'cid-btw');
  assert.equal(paneIdAt(btwTabBtn), 'cid-btw');
  assert.equal(paneIdAt(otherTabBtn), null);
  assert.equal(paneIdAt(leftInput), 'cid-main');

  // Focus follows activeElement into `/btw`, and stays sticky when activeElement blurs to document.body.
  docState.activeElement = btwInput;
  assert.equal(focusedPaneOf(panes, 'cid-main')?.cascadeId, 'cid-btw');
  docState.activeElement = docState.body;
  assert.equal(focusedPaneOf(panes, 'cid-btw')?.cascadeId, 'cid-btw');

  // When the user switches the Aux Pane to a non-`/btw` tab (0x0 rect), only the main pane remains.
  sideRect = { x: 0, y: 0, width: 0, height: 0 };
  const collapsed = detectPanes();
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].cascadeId, 'cid-main');
});

function createScrollSandbox({ nowRef = { now: 10000 } } = {}) {
  const timers = [];
  const sandbox = {
    globalThis: null,
    console,
    Date: { now: () => nowRef.now },
    queueMicrotask,
    setTimeout: (fn, ms) => {
      const item = { id: timers.length + 1, fn, at: nowRef.now + (Number(ms) || 0), cancelled: false };
      timers.push(item);
      return item.id;
    },
    clearTimeout: (id) => {
      const item = timers.find((t) => t.id === id);
      if (item) item.cancelled = true;
    },
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: async () => ({ ok: true }),
    document: {
      getElementById: () => null,
      createElement: () => { throw new Error('headless mount skipped'); },
      views: [],
      querySelectorAll(sel) {
        if (sel.includes('conversation-view') || sel.includes('side-question-tab-conversation')) {
          return this.views;
        }
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  const flushTimers = (advanceMs) => {
    nowRef.now += advanceMs;
    for (const item of timers) {
      if (!item.cancelled && item.at <= nowRef.now) {
        item.cancelled = true;
        item.fn();
      }
    }
  };
  return { sandbox, cap: sandbox.__emberCapsule, flushTimers };
}

function makeMockViewport({
  cascadeId = 'cid-1',
  testId = 'conversation-view',
  scrollTop = 920,
  scrollHeight = 4200,
  clientHeight = 1200,
  following = scrollHeight - clientHeight - scrollTop <= 70,
} = {}) {
  const listeners = new Map();
  let isFollowing = following;
  let stopCalls = 0;
  let latestTurn = null;
  let root = null;

  const vp = {
    isConnected: true,
    scrollTop,
    scrollHeight,
    clientHeight,
    offsetWidth: 812,
    clientWidth: 800,
    __reactFiber$mock: {
      child: {
        memoizedProps: {
          stopAutoScroll: () => { isFollowing = false; stopCalls += 1; },
          isFollowingBottom: () => isFollowing,
        },
      },
    },
    scrollTo(arg0, arg1) {
      const next = typeof arg0 === 'object' ? Number(arg0?.top) : Number(arg1);
      if (Number.isFinite(next)) {
        const max = Math.max(0, this.scrollHeight - this.clientHeight);
        this.scrollTop = Math.max(0, Math.min(next, max));
      }
    },
    scrollBy(arg0, arg1) {
      const dy = typeof arg0 === 'object' ? Number(arg0?.top) : Number(arg1);
      if (Number.isFinite(dy)) {
        const max = Math.max(0, this.scrollHeight - this.clientHeight);
        this.scrollTop = Math.max(0, Math.min(this.scrollTop + dy, max));
      }
    },
    closest: (sel) => (sel.includes(testId) ? root : null),
    contains: (node) => node === latestTurn,
    querySelector: (sel) => (sel === '[data-turn-content="latest"]' ? latestTurn : null),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
    hostForceScrollToBottom() {
      isFollowing = true;
      this.scrollTo({ top: this.scrollHeight, behavior: 'instant' });
    },
    setLatestUserTurn(text) {
      latestTurn = text === null ? null : {
        querySelector: (sel) => (sel === '[data-testid="user-message-content"]' ? { textContent: text } : null),
      };
    },
    get isFollowing() { return isFollowing; },
    set isFollowing(val) { isFollowing = Boolean(val); },
    get stopCalls() { return stopCalls; },
  };

  root = {
    getAttribute: (k) => (k === 'data-cascade-id' ? cascadeId : (k === 'data-testid' ? testId : null)),
    querySelector: (sel) => (sel === '[data-testid="autoscroll-viewport"]' ? vp : null),
    addEventListener() {},
    removeEventListener() {},
  };

  return { root, vp };
}

test('scrollGuard keeps a scrolled-up conversation motionless during keep-warm pings while allowing user wheel scroll', async () => {
  const nowRef = { now: 10000 };
  const { cap, flushTimers } = createScrollSandbox({ nowRef });
  const guard = cap.createScrollGuard({ nowFn: () => nowRef.now });
  const { root, vp } = makeMockViewport({ cascadeId: 'cid-1', scrollTop: 920, scrollHeight: 4200, clientHeight: 1200, following: false });
  guard.instrumentViewport(vp, root);

  // 1. Pre-flight ping notification locks at 920 before SendUserCascadeMessage lands.
  guard.beginMutation({ cascadeId: 'cid-1', kind: 'ping', untilMs: nowRef.now + 30000 });
  vp.scrollHeight = 5000;
  vp.setLatestUserTurn('Reply OK only. Do not call any tools.');

  // Host AutoScroll tries to force-scroll to bottom (and flips its internal isFollowing = true).
  vp.hostForceScrollToBottom();
  vp.scrollBy({ top: 800 });
  vp.scrollTop = 5000;

  assert.equal(vp.scrollTop, 920, 'viewport must not jump to the ping turn');
  await Promise.resolve();
  assert.equal(vp.isFollowing, false, 'AutoScroll.stopAutoScroll() must reset internal isFollowing');
  assert.ok(vp.stopCalls >= 1);

  // 2. While the ping is still running, real user mouse-wheel scrolling moves freely.
  vp.emit('wheel');
  const rawDesc = Object.getOwnPropertyDescriptor(vp, 'scrollTop');
  // Simulate native browser wheel scroll updating backing position + firing scroll event:
  guard.dispose();
  const { root: root2, vp: vp2 } = makeMockViewport({ cascadeId: 'cid-2', scrollTop: 920, scrollHeight: 4200, clientHeight: 1200, following: false });
  assert.ok(rawDesc, 'scrollTop accessor was installed and disposed cleanly');

  const guard2 = cap.createScrollGuard({ nowFn: () => nowRef.now });
  const protoMock = Object.create({
    get scrollTop() { return this._top; },
    set scrollTop(v) { this._top = v; },
  });
  Object.assign(protoMock, vp2, { _top: 920 });
  const rootProto = {
    getAttribute: (k) => (k === 'data-cascade-id' ? 'cid-2' : null),
    querySelector: () => protoMock,
  };
  protoMock.closest = () => rootProto;
  guard2.instrumentViewport(protoMock, rootProto);
  guard2.beginMutation({ cascadeId: 'cid-2', kind: 'ping', untilMs: nowRef.now + 30000 });
  protoMock.scrollHeight = 5000;
  protoMock.scrollTo({ top: 5000 });
  assert.equal(protoMock.scrollTop, 920);

  // Native wheel scroll updates C++ backing _top directly without invoking JS setter, then fires scroll:
  protoMock.emit('wheel');
  protoMock._top = 640;
  protoMock.emit('scroll');
  assert.equal(protoMock.scrollTop, 640, 'user wheel scroll mid-ping is honored');

  // Another streaming chunk arrives after user scrolled to 640 -> stays at 640!
  protoMock.scrollTo({ top: 5050 });
  assert.equal(protoMock.scrollTop, 640);

  // 3. Ping revert completes -> post-revert settle grace expires -> stays at 640 with isFollowing=false.
  protoMock.scrollHeight = 4200;
  guard2.endMutation({ cascadeId: 'cid-2' });
  protoMock.scrollTo({ top: 4200 });
  assert.equal(protoMock.scrollTop, 640, 'still protected during post-revert settle window');
  flushTimers(1000);
  assert.equal(protoMock.scrollTop, 640);
  guard2.dispose();
});

test('scrollGuard prevents bottom bounce on at-bottom pings and preserves isFollowing=true, plus handles autonomous & user-send bypass', async () => {
  const nowRef = { now: 20000 };
  const { sandbox, cap } = createScrollSandbox({ nowRef });

  // A. At-bottom conversation (scrollTop = 3000, max = 3000, following = true):
  // Ephemeral ping grows scrollHeight to 5000; viewport must NOT bounce to 3800, yet isFollowing stays true!
  const { root: bottomRoot, vp: bottomVp } = makeMockViewport({
    cascadeId: 'cid-bottom',
    scrollTop: 3000,
    scrollHeight: 4200,
    clientHeight: 1200,
    following: true,
  });
  sandbox.document.views = [bottomRoot];
  cap.scrollGuard.scanViewports();
  cap.apply({ type: 'mutation', kind: 'ping', phase: 'start', cascadeId: 'cid-bottom', untilMs: nowRef.now + 30000 });

  bottomVp.scrollHeight = 5000;
  bottomVp.hostForceScrollToBottom();
  await Promise.resolve();
  assert.equal(bottomVp.scrollTop, 3000, 'clamped to pre-ping bottom so temporary ping turn never shoves content off-screen');
  assert.equal(bottomVp.stopCalls, 0, 'must NOT disable AutoScroll following when user was at the bottom');
  assert.equal(bottomVp.isFollowing, true);
  cap.scrollGuard.endMutation({ cascadeId: 'cid-bottom', immediate: true });

  // B. Autonomous DOM-commit fallback (e.g. CLI `ember ping` with zero prior sidecar notification) on a `/btw` pane:
  const { root: btwRoot, vp: btwVp } = makeMockViewport({
    cascadeId: 'cid-btw',
    testId: 'side-question-tab-conversation',
    scrollTop: 480,
    scrollHeight: 3600,
    clientHeight: 1000,
    following: false,
  });
  sandbox.document.views = [btwRoot];
  cap.scrollGuard.scanViewports();

  // React commits ping USER_INPUT into DOM, then useLayoutEffect calls hostForceScrollToBottom():
  btwVp.scrollHeight = 4400;
  btwVp.setLatestUserTurn('Reply OK only. Do not call any tools.');
  btwVp.hostForceScrollToBottom();
  await Promise.resolve();
  assert.equal(btwVp.scrollTop, 480, 'autonomous fallback locks /btw viewport before first paint');
  assert.equal(btwVp.isFollowing, false);

  // C. Real user message sent from renderer immediately unlocks and scrolls to bottom:
  cap.scrollGuard.noteLocalSend('cid-btw');
  btwVp.setLatestUserTurn('帮我再解释一下公式第三项');
  btwVp.scrollHeight = 4600;
  btwVp.hostForceScrollToBottom();
  assert.equal(btwVp.scrollTop, 3600, 'real user turn scrolls to bottom normally');

  // D. Permanent background `/compact` locks when scrolled up, but follows when at bottom:
  const { root: cmpUpRoot, vp: cmpUpVp } = makeMockViewport({
    cascadeId: 'cid-cmp-up',
    scrollTop: 500,
    scrollHeight: 4000,
    clientHeight: 1000,
    following: false,
  });
  const { root: cmpBotRoot, vp: cmpBotVp } = makeMockViewport({
    cascadeId: 'cid-cmp-bot',
    scrollTop: 3000,
    scrollHeight: 4000,
    clientHeight: 1000,
    following: true,
  });
  sandbox.document.views = [cmpUpRoot, cmpBotRoot];
  cap.scrollGuard.scanViewports();
  cap.apply({ type: 'mutation', kind: 'compact', phase: 'start', cascadeId: 'cid-cmp-up', untilMs: nowRef.now + 60000 });
  cap.apply({ type: 'mutation', kind: 'compact', phase: 'start', cascadeId: 'cid-cmp-bot', untilMs: nowRef.now + 60000 });

  cmpUpVp.scrollHeight = 4500;
  cmpUpVp.hostForceScrollToBottom();
  cmpBotVp.scrollHeight = 4500;
  cmpBotVp.hostForceScrollToBottom();
  await Promise.resolve();

  assert.equal(cmpUpVp.scrollTop, 500, 'scrolled-up user is not yanked down by background /compact');
  assert.equal(cmpBotVp.scrollTop, 3500, 'at-bottom user follows permanent /compact checkpoint');

  cap.dispose();
});
