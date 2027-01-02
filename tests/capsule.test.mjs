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

test('the capsule is a self-contained IIFE that always replaces a mounted instance and guards sub-iframes', () => {
  assert.match(asset, /window !== globalThis\.window\.top/);
  assert.match(asset, /DOMContentLoaded/);
  assert.match(asset, /attachShadow\(\{\s*mode:\s*'open'\s*\}\)/);
  assert.match(asset, /const VERSION = '5\.2\.\d+'/);
  assert.match(asset, /__emberCapsule/);
  assert.match(asset, /ember\.ui\.v5/);
  assert.match(asset, /__emberCapsule\?\.dispose\?\.\(\)/, 'an upgrade must dispose the old instance');
  assert.equal(/version === VERSION\) return/.test(asset), false, 'no version-only early return');
  assert.ok(asset.length > 4000, 'the asset carries the whole UI');
});

test('the panel can never scroll horizontally and uses zero blur filters', () => {
  assert.match(asset, /width:\s*388px; max-width:\s*calc\(100vw - 16px\)/);
  assert.match(asset, /width:\s*696px; max-width:\s*calc\(100vw - 24px\)/);
  assert.match(asset, /overflow-x:\s*hidden; overflow-y:\s*auto/);
  assert.match(asset, /\* \{ box-sizing: border-box; min-width: 0; \}/);
  assert.match(asset, /::-webkit-scrollbar \{ width: 4px; height: 4px; \}/);
  assert.equal(/backdrop-filter/i.test(asset), false, 'zero GPU backdrop-filter');
});

test('the main view exposes core metrics and zero innerHTML', () => {
  for (const text of ['缓存状态', '保活剩余', '正在保活的会话']) {
    assert.ok(asset.includes(text), `missing main-view label: ${text}`);
  }
  assert.equal(/innerHTML|insertAdjacentHTML/i.test(asset), false, 'pure DOM only');
  assert.match(asset, /setAttribute\('data-tab-panel', 'overview'\)/);
});

test('every config input lives in the settings view', () => {
  for (const key of ['enabled', 'autoRelayEnabled', 'hotCompactEnabled', 'targetWarmMinutes', 'warmMinTokens', 'hotCompactMinTokens', 'heavyCompactMinTokens', 'maxConcurrentSessions', 'minQuotaPercent', 'costPerPingThreshold', 'hitRateThreshold', 'showCapsule']) {
    assert.ok(asset.includes(`'${key}'`), key);
  }
  assert.equal(asset.includes('heavyCompactIdleMinutes'), false, 'no short-idle steal-compact setting');
});

test('the view follows ?focused= / %2B URL routing and 120ms debounced focusin (ZERO subtree MutationObserver or 350ms setInterval)', () => {
  assert.match(asset, /focusin/);
  assert.match(asset, /pointerdown/);
  assert.match(asset, /capture: true, passive: true/);
  assert.match(asset, /data-tiling-pane/);
  assert.match(asset, /data-pane-unfocused/);
  assert.match(asset, /data-testid="conversation-view"\]\[data-cascade-id\]/);
  assert.match(asset, /focusedPaneOf/);
  assert.match(asset, /get\('focused'\)/);
  assert.match(asset, /endsWith\('SendUserCascadeMessage'\)/);
  assert.equal(/MutationObserver/.test(asset), false, 'zero #root subtree MutationObserver reflow bomb');
  assert.equal(/RetrieveUserQuotaSummary/.test(asset), false, 'zero response.clone().json() quota polling');
  assert.equal(/setInterval\(fire,\s*350\)/.test(asset), false, 'no 350ms polling interval');
});

test('the local clock ticks countdowns cleanly without rebuilding long sentences', () => {
  assert.ok(asset.includes('`${countdown(l)} 后续命`'));
  assert.equal(asset.includes('${v.hitText}命中'), false);
});

test('the split bar only renders in split view', () => {
  assert.match(asset, /r\.paneBar\.hidden = panes\.length <= 1/);
  assert.match(asset, /setAttribute\('data-pane', p\.cascadeId\)/);
  assert.match(asset, /paneIdFromEvent/);
  assert.match(asset, /side-question-tab-conversation/);
  assert.match(asset, /paneStick/);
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

test('refs object contains shadow, cap, and pool', () => {
  const refsBlock = /this\.refs = \{([\s\S]*?)\n {6}\};/.exec(asset);
  assert.ok(refsBlock, 'refs object found');
  const refKeys = new Set([...refsBlock[1].matchAll(/([A-Za-z_$][\w$]*)\s*[,:]/g)].map((m) => m[1]));
  assert.ok(refKeys.has('shadow'));
  assert.ok(refKeys.has('cap'));
  assert.ok(refKeys.has('pool'));
});

test('buildCapsuleScript appends the initial state and stays valid JS', () => {
  const script = buildCapsuleScript({ status: 'WARM', view: { contextText: '200K' } });
  assert.ok(script.startsWith(asset.slice(0, 40)));
  assert.match(script, /__emberCapsule\.apply\(\{"type":"state"/);
  assert.doesNotThrow(() => new Function(script)); // eslint-disable-line no-new-func
});

test('buildCapsuleScript without a state is the asset plus the build stamp', () => {
  const script = buildCapsuleScript(null);
  assert.ok(script.startsWith(asset.slice(0, 40)));
  assert.equal(script.includes('"type":"state"'), false);
  assert.ok(script.includes(capsuleBuild()));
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
  assert.match(capsuleVersion(), /^5\.2\.\d+$/);
  assert.match(capsuleBuild(), /^[0-9a-f]{12}$/);
  assert.ok(buildCapsuleScript(null).includes(`__emberCapsule.build="${capsuleBuild()}"`));
});

test('the asset ships in the installed file list', () => {
  const root = path.join(import.meta.dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'assets', 'capsule.js')));
});

function loadCapsuleGeometry() {
  const sandbox = {
    globalThis: null, console,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    document: { getElementById: () => null, createElement: () => { throw new Error('headless mount skipped'); } },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  return sandbox.__emberCapsule.geometry;
}

test('popover panel is decoupled from host layout and does not create a fixed containing block on host', () => {
  assert.match(asset, /contain:\s*style;/);
  assert.equal(/:host\s*\{[^}]*contain:\s*layout/.test(asset), false, 'contain: layout on :host would trap fixed panel');
  assert.match(asset, /\.panel\s*\{[\s\S]*?position:\s*fixed;/);
  assert.match(asset, /if \(!cur\.moved\)/);
  assert.match(asset, /try \{ r\.cap\.releasePointerCapture\?\.\(cur\.pointerId\); \} catch/);
  assert.match(asset, /globalThis\.addEventListener\('pointerup', onUp, true\)/);
  assert.match(asset, /r\.cap\.addEventListener\('click'/);
  assert.match(asset, /removeEventListener\?\.\('resize', onResize\)/);
  assert.match(asset, /saveUiLocal/);
});

test('normalizeAnchor migrates legacy bottom-right off-screen coordinates strictly inside the viewport', () => {
  const { normalizeAnchor } = loadCapsuleGeometry();
  const norm = normalizeAnchor({ left: 2364, top: 1341 }, { width: 180, height: 32 }, { width: 2560, height: 1392 });
  assert.ok(norm);
  assert.ok(norm.left >= 8 && norm.left + 180 <= 2560 - 8);
  assert.ok(norm.top >= 8 && norm.top + 32 <= 1392 - 8);
  assert.equal(norm.anchor.h, 'right');
  assert.equal(norm.anchor.v, 'bottom');

  const shrunk = normalizeAnchor({ left: 2364, top: 1341 }, { width: 180, height: 32 }, { width: 1024, height: 600 });
  assert.equal(shrunk.left, 1024 - 180 - 8);
  assert.equal(shrunk.top, 600 - 32 - 8);
  assert.deepEqual({ ...shrunk.anchor }, { h: 'right', x: 8, v: 'bottom', y: 8 });
});

test('solvePopoverLayout keeps the panel 100% inside the viewport from all four corners', () => {
  const { solvePopoverLayout } = loadCapsuleGeometry();
  const vp = { width: 1920, height: 1080 };
  const panel = { width: 352, height: 420, intrinsicHeight: 420 };
  for (const c of [
    { name: 'bottom-right', pill: { left: 1732, right: 1912, top: 1040, bottom: 1072, width: 180, height: 32 }, expectPlacement: 'top' },
    { name: 'bottom-left', pill: { left: 8, right: 188, top: 1040, bottom: 1072, width: 180, height: 32 }, expectPlacement: 'top' },
    { name: 'top-right', pill: { left: 1732, right: 1912, top: 8, bottom: 40, width: 180, height: 32 }, expectPlacement: 'bottom' },
    { name: 'top-left', pill: { left: 8, right: 188, top: 8, bottom: 40, width: 180, height: 32 }, expectPlacement: 'bottom' },
  ]) {
    const out = solvePopoverLayout(c.pill, panel, vp);
    assert.equal(out.placement, c.expectPlacement, c.name);
    assert.ok(out.left >= 8 && out.left + panel.width <= vp.width - 8);
    assert.ok(out.top >= 8 && out.top + panel.height <= vp.height - 8);
    if (c.expectPlacement === 'top') assert.ok(out.top + panel.height <= c.pill.top - 8);
    else assert.ok(out.top >= c.pill.bottom + 8);
  }
});

test('solvePopoverLayout caps maxHeight on short viewports so the panel never overlaps the pill or clips', () => {
  const { solvePopoverLayout } = loadCapsuleGeometry();
  const vp = { width: 1280, height: 640 };
  const pill = { left: 1092, right: 1272, top: 310, bottom: 342, width: 180, height: 32 };
  const out = solvePopoverLayout(pill, { width: 352, height: 420, intrinsicHeight: 420 }, vp);
  assert.equal(out.placement, 'top');
  assert.ok(out.maxHeight <= 294);
  assert.ok(out.top >= 8 && out.top + out.maxHeight <= pill.top - 8);
});

test('capsule persists per-window UI state in localStorage and sends ui-mode to sidecar on open/tab toggle', () => {
  const sent = [];
  const storage = new Map();
  const sandbox = {
    globalThis: null, console,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    [BINDING_NAME]: (payload) => sent.push(JSON.parse(payload)),
    document: { getElementById: () => null, createElement: () => { throw new Error('headless mount skipped'); } },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  const cap = sandbox.__emberCapsule;
  cap.refs = { panel: { hidden: true, style: {}, classList: { toggle() {} } }, backdrop: { hidden: true } };
  cap.positionPopover = () => {};
  cap.paint = () => {};

  cap.setOpen(true);
  assert.equal(cap.open, true);
  assert.equal(cap.refs.panel.hidden, false);
  assert.equal(sent.at(-1).method, 'ui-mode');
  assert.deepEqual(sent.at(-1).payload, { open: true, tab: 'overview' });
  assert.equal(JSON.parse(storage.get('ember.ui.v5')).open, true);

  cap.setTab('tombstones');
  assert.equal(sent.at(-1).method, 'ui-mode');
  assert.deepEqual(sent.at(-1).payload, { open: true, tab: 'tombstones' });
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

  // When the user switches the Aux Pane to a non-`/btw` tab (hidden/unmounted), only the main pane remains (zero getBoundingClientRect!).
  sideScope.hidden = true;
  const collapsed = detectPanes();
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].cascadeId, 'cid-main');
});

test('parseUrlCascadeIds extracts ?focused= and %2B split-pane order cleanly', () => {
  const sandbox = {
    globalThis: null, console,
    location: { pathname: '/c/aaaaaaaa-1111%2Bbbbbbbbb-2222%2Bcccccccc-3333', search: '?project=demo&focused=cccccccc-3333' },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    document: { getElementById: () => null, createElement: () => { throw new Error('headless mount skipped'); } },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(asset, sandbox);
  const parsed = sandbox.__emberCapsule.parseUrlCascadeIds();
  assert.equal(parsed.focused, 'cccccccc-3333');
  assert.deepEqual(Array.from(parsed.ids), ['aaaaaaaa-1111', 'bbbbbbbb-2222', 'cccccccc-3333']);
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

test('popover anchors tightly above pill via bottom offset, self-heals pill->full on open, and renders human memory digest in overview', () => {
  const { sandbox, cap } = createScrollSandbox({ nowRef: { now: 30000 } });
  const sent = [];
  sandbox.__emberHost = (raw) => sent.push(JSON.parse(raw));
  if (sandbox.window) sandbox.window.__emberHost = sandbox.__emberHost;

  const layout = cap.solvePopoverLayout({ left: 1080, top: 670, right: 1264, bottom: 702, width: 184, height: 32 }, { width: 388, intrinsicHeight: 280 }, { width: 1280, height: 720 });
  assert.equal(layout.placement, 'top');
  assert.equal(layout.bottom, 58, 'bottom = vh (720) - pillTop (670) + gap (8) = 58px, zero gap above pill');

  // Open panel receiving a pill-mode state push (e.g. after Sidecar restart) must self-heal by requesting full mode.
  cap.open = true;
  cap.tab = 'overview';
  cap.apply({ type: 'state', state: { mode: 'pill', armed: true, enabled: true, capsule: { text: '保温中' }, anchorSummary: { epoch: 11 } } });
  assert.equal(sent.some((m) => m.method === 'ui-mode' && m.payload?.open === true), true, 'must re-request full ui-mode when open panel receives pill state');

  // Full overview state renders clean human-readable digest (goal + decision + next-step + tombstones without raw Markdown noise).
  const fakeEl = (tag) => {
    const n = { tag, className: '', textContent: '', children: [], style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {}, append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = [...kids]; } };
    return n;
  };
  sandbox.document.createElement = fakeEl;
  cap.refs = { contentPane: fakeEl('div') };
  const collectText = (node) => (!node ? '' : [node.textContent || '', ...(node.children || []).map(collectText)].join(' '));
  cap.paintActiveTab({
    epoch: 11, bytes: 1800, modes: [{ badge: '独立隔离', tone: 'green' }],
    sections: {
      goalItems: ['- **升级总览视图**：让用户一眼看懂 `AI` 记了什么'],
      decisionItems: ['- [E11] 面板底部直接锚定胶囊顶边'],
      boundaryItems: ['- 重启后验收真机效果'],
      tombstoneItems: [{ isDiff: true, epoch: 'E11', oldText: '硬编码 520px 悬空', newText: 'bottom 贴合胶囊 8px', reason: '消除割裂缝隙' }],
      blockerItems: [],
      hasBlockers: false,
    },
  }, { audit: [] });
  const txt = collectText(cap.refs.contentPane);
  assert.match(txt, /记忆摘要/);
  assert.match(txt, /升级总览视图：让用户一眼看懂 AI 记了什么/);
  assert.equal(txt.includes('**'), false, 'raw Markdown bold markers stripped for readability');
  assert.match(txt, /已牢记红线 \/ 墓碑/);
  assert.match(txt, /硬编码 520px 悬空 → bottom 贴合胶囊 8px/);
  assert.match(txt, /重启后验收真机效果/);
  cap.dispose();
});
