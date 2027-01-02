import assert from 'node:assert/strict';
import test from 'node:test';

import { CapsuleInjector } from '../src/inject.mjs';
import { capsuleBuild, capsuleVersion } from '../src/capsule.mjs';

const ASSET_VERSION = capsuleVersion();
const ASSET_BUILD = capsuleBuild();

const CHAT_TARGET = {
  id: 'page-1',
  type: 'page',
  title: 'Antigravity',
  url: 'https://127.0.0.1:50812/c/abc?project=x',
  webSocketDebuggerUrl: 'ws://127.0.0.1:50709/devtools/page/page-1',
};

function fakeClient({ installed = false, version = ASSET_VERSION, build = ASSET_BUILD, emitInitialContext = true } = {}) {
  const state = { installed, build };
  const calls = [];
  const listeners = new Map();
  const api = {
    state,
    calls,
    closed: false,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    async send(method, params) {
      calls.push(['send', method, params]);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
      if (method === 'Runtime.enable' && emitInitialContext) {
        api.fire('Runtime.executionContextCreated', { context: { id: 1, auxData: { frameId: 'main-frame', isDefault: true } } });
      }
      return {};
    },
    async evaluate(expression) {
      const kind = expression.length > 2000
        ? 'install'
        : expression.startsWith('(function(){try{')
          ? 'probe'
          : 'apply';
      calls.push(['eval', kind, expression.slice(0, 40)]);
      if (kind === 'probe') {
        return {
          value: { installed: state.installed, version: state.installed ? version : null, build: state.installed ? state.build : null, bridge: true },
          exception: null,
        };
      }
      if (kind === 'install') state.installed = true;
      return { value: null, exception: null };
    },
    close() {
      this.closed = true;
    },
    fire(event, params) {
      for (const handler of listeners.get(event) ?? []) handler(params);
    },
  };
  return api;
}

function makeInjector(overrides = {}) {
  const client = overrides.client ?? fakeClient();
  const injector = new CapsuleInjector({
    log: () => {},
    getUiState: overrides.getUiState ?? (() => ({ status: 'WARM', n: 1 })),
    onRequest: overrides.onRequest ?? (async () => ({ ok: true })),
    readPort: overrides.readPort ?? (() => ({ port: 50709, file: 'fake' })),
    listTargetsImpl: overrides.listTargetsImpl ?? (async () => [CHAT_TARGET]),
    connect: async () => client,
    now: () => 1000,
  });
  return { injector, client };
}

test('no DevToolsActivePort means no work at all', async () => {
  let connected = 0;
  const injector = new CapsuleInjector({
    readPort: () => null,
    listTargetsImpl: async () => [],
    connect: async () => { connected += 1; return fakeClient(); },
  });
  const pass = await injector.pump();
  assert.equal(pass.reason, 'no-dev-port');
  assert.equal(connected, 0);
  injector.stop();
});

test('a chat page gets the binding, the capsule and a reload hook', async () => {
  const { injector, client } = makeInjector();
  const pass = await injector.pump();

  assert.equal(pass.reason, 'ok');
  assert.equal(pass.targets, 1);
  assert.deepEqual(client.calls.map((call) => call[1]), [
    'Page.enable',
    'Page.getFrameTree',
    'Runtime.enable',
    'Runtime.addBinding',
    'probe',
    'install',
    'Page.addScriptToEvaluateOnNewDocument',
  ]);
  const binding = client.calls.find((call) => call[1] === 'Runtime.addBinding');
  assert.equal(binding[2].name, '__emberHost');

  const status = injector.status();
  assert.equal(status.targets.length, 1);
  assert.equal(status.targets[0].installed, true);
  injector.stop();
});

test('an already-installed capsule is not installed twice', async () => {
  const client = fakeClient({ installed: true });
  const { injector } = makeInjector({ client });
  await injector.pump();
  assert.equal(client.calls.filter((call) => call[1] === 'install').length, 0, 'probe says installed → skip install');
  injector.stop();
});

test('an old capsule in the page is hot-replaced on upgrade', async () => {
  const client = fakeClient({ installed: true, build: 'deadbeef0000' });
  const { injector } = makeInjector({ client });
  await injector.pump();
  assert.equal(client.calls.filter((call) => call[1] === 'install').length, 1, 'a stale build must be reinstalled');
  injector.stop();
});

test('the same build is never reinstalled', async () => {
  const client = fakeClient({ installed: true, build: ASSET_BUILD });
  const { injector } = makeInjector({ client });
  await injector.pump();
  assert.equal(client.calls.filter((call) => call[1] === 'install').length, 0);
  injector.stop();
});

test('a capsule that reports no build at all is treated as older', async () => {
  const client = fakeClient({ installed: true, build: null });
  const { injector } = makeInjector({ client });
  await injector.pump();
  assert.equal(client.calls.filter((call) => call[1] === 'install').length, 1);
  injector.stop();
});

test('state is pushed only when it actually changes', async () => {
  const client = fakeClient({ installed: true });
  let counter = 0;
  const { injector } = makeInjector({ client, getUiState: () => ({ status: 'WARM', n: (counter += 1) }) });

  await injector.pump();
  assert.equal(client.calls.filter((call) => call[1] === 'apply').length, 1);

  await injector.pump();
  assert.equal(client.calls.filter((call) => call[1] === 'apply').length, 2, 'the payload changed, so it is pushed again');
  injector.stop();
});

test('a binding call from the page is routed to onRequest and answered with fresh state', async () => {
  const client = fakeClient({ installed: true });
  const seen = [];
  const { injector } = makeInjector({
    client,
    onRequest: async (method, payload) => { seen.push([method, payload]); return { ok: true }; },
  });
  await injector.pump();

  client.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 1, payload: JSON.stringify({ id: 'c1', method: 'config', payload: { patch: { targetWarmMinutes: 30 } } }) });
  await new Promise((resolve) => { setTimeout(resolve, 10); });

  assert.deepEqual(seen[0], ['config', { patch: { targetWarmMinutes: 30 } }]);
  injector.stop();
});

test('a page request for state does not need onRequest', async () => {
  const client = fakeClient({ installed: true });
  const { injector } = makeInjector({ client, onRequest: async () => { throw new Error('should not be called'); } });
  await injector.pump();
  const before = client.calls.filter((call) => call[1] === 'apply').length;

  client.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 1, payload: JSON.stringify({ id: 'c2', method: 'state' }) });
  await new Promise((resolve) => { setTimeout(resolve, 10); });

  const after = client.calls.filter((call) => call[1] === 'apply').length;
  assert.equal(after, before + 1);
  injector.stop();
});

test('garbage from the page is ignored, not thrown', async () => {
  const client = fakeClient({ installed: true });
  const { injector } = makeInjector({ client });
  await injector.pump();
  client.fire('Runtime.bindingCalled', { name: '__emberHost', payload: 'not json' });
  client.fire('Runtime.bindingCalled', { name: 'other', payload: '{}' });
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(injector.status().targets.length, 1);
  injector.stop();
});

test('a failing target list is reported, not retried in a tight loop', async () => {
  const injector = new CapsuleInjector({
    readPort: () => ({ port: 1, file: 'fake' }),
    listTargetsImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  const pass = await injector.pump();
  assert.match(pass.reason, /list-failed: ECONNREFUSED/);
  injector.stop();
});

test('non-chat targets are ignored', async () => {
  let connected = 0;
  const injector = new CapsuleInjector({
    readPort: () => ({ port: 1, file: 'fake' }),
    listTargetsImpl: async () => [
      { id: 'x', type: 'iframe', url: 'plugin://agy-powertools--inspector-1/' },
      { id: 'y', type: 'worker', url: '' },
    ],
    connect: async () => { connected += 1; return fakeClient(); },
  });
  const pass = await injector.pump();
  assert.equal(pass.targets, 0);
  assert.equal(connected, 0);
  injector.stop();
});

test('a closed client is dropped and re-connected on the next pass', async () => {
  const first = fakeClient({ installed: true });
  let calls = 0;
  const injector = new CapsuleInjector({
    readPort: () => ({ port: 1, file: 'fake' }),
    listTargetsImpl: async () => [CHAT_TARGET],
    connect: async () => { calls += 1; return calls === 1 ? first : fakeClient({ installed: true }); },
  });
  await injector.pump();
  assert.equal(injector.status().targets.length, 1);

  first.closed = true;
  await injector.pump();
  assert.equal(calls, 2, 'a dead socket is replaced');
  injector.stop();
});

test('broadcast delivers transient mutation events to installed pages and bounds hung pages by timeoutMs', async () => {
  const fast = fakeClient({ installed: true });
  const hung = {
    ...fakeClient({ installed: true }),
    evaluate: () => new Promise(() => {}),
  };
  let idx = 0;
  const injector = new CapsuleInjector({
    readPort: () => ({ port: 1, file: 'fake' }),
    listTargetsImpl: async () => [
      CHAT_TARGET,
      { ...CHAT_TARGET, id: 'page-2', webSocketDebuggerUrl: 'ws://127.0.0.1:50709/devtools/page/page-2' },
    ],
    connect: async () => (++idx === 1 ? fast : hung),
  });
  injector.clients.set('page-1', { client: fast, pushed: null, installed: true, lastErrorAt: null, lastError: null });
  const okRes = await injector.broadcast({ type: 'mutation', kind: 'ping', phase: 'start', cascadeId: 'cid-1' }, { timeoutMs: 50 });
  assert.equal(okRes.delivered, 1);
  assert.equal(fast.calls.filter((c) => c[1] === 'apply').length, 1);

  injector.clients.set('page-2', { client: hung, pushed: null, installed: true, lastErrorAt: null, lastError: null });
  const started = Date.now();
  const timedRes = await injector.broadcast({ type: 'mutation', kind: 'ping', phase: 'end', cascadeId: 'cid-1' }, { timeoutMs: 40 });
  assert.ok(Date.now() - started < 500, 'broadcast must never stall the scheduler when a page hangs');
  assert.equal(timedRes.timedOut, true);
  injector.stop();
});

test('dual-window Per-Target isolation: Window A and Window B keep independent viewCascadeId and pill/full uiOpen mode', async () => {
  const clientA = fakeClient({ installed: true });
  const clientB = fakeClient({ installed: true });
  const requests = [];
  let idx = 0;
  const injector = new CapsuleInjector({
    log: () => {},
    readPort: () => ({ port: 50709, file: 'fake' }),
    listTargetsImpl: async () => [
      { ...CHAT_TARGET, id: 'win-A', url: 'https://127.0.0.1:50812/c/aaaaaaaa-1111' },
      { ...CHAT_TARGET, id: 'win-B', url: 'https://127.0.0.1:50812/c/bbbbbbbb-2222' },
    ],
    connect: async () => (++idx === 1 ? clientA : clientB),
    getUiState: ({ targetId, viewCascadeId, mode, tab }) => {
      requests.push({ targetId, viewCascadeId, mode, tab });
      return { viewCascadeId, mode, tab };
    },
  });

  await injector.pump();
  assert.deepEqual([...injector.activeViewCascadeIds()].sort(), ['aaaaaaaa-1111', 'bbbbbbbb-2222']);

  // Window B opens its full panel on memory tab and switches to cid-C: Window A must stay pill + cid-A!
  clientB.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 1, payload: JSON.stringify({ id: '1', method: 'ui-mode', payload: { open: true, tab: 'memory' } }) });
  clientB.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 1, payload: JSON.stringify({ id: '2', method: 'view', payload: { cascadeId: 'cccccccc-3333', panes: [] } }) });
  await new Promise((r) => setTimeout(r, 15));

  const status = injector.status();
  const winA = status.targets.find((t) => t.id === 'win-A');
  const winB = status.targets.find((t) => t.id === 'win-B');
  assert.equal(winA.viewCascadeId, 'aaaaaaaa-1111');
  assert.equal(winA.uiOpen, false);
  assert.equal(winB.viewCascadeId, 'cccccccc-3333');
  assert.equal(winB.uiOpen, true);
  assert.equal(requests.some((r) => r.targetId === 'win-B' && r.mode === 'full' && r.viewCascadeId === 'cccccccc-3333'), true);
  assert.equal(requests.some((r) => r.targetId === 'win-A' && r.mode === 'full'), false, 'Window A never leaks Window B open state');
  injector.stop();
});

test('E08: concurrent ensure coalesces into 1 WS, rejects child-iframe executionContextId, cleans old NewDocument script, and re-pushes after reload', async () => {
  let connectCount = 0;
  const rawClient = fakeClient({ installed: false, emitInitialContext: false });
  const origSend = rawClient.send.bind(rawClient);
  rawClient.send = async (method, params) => {
    await origSend(method, params);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'doc-script-1' };
    return {};
  };

  const seenRequests = [];
  const injector = new CapsuleInjector({
    log: () => {},
    readPort: () => ({ port: 50709, browserPath: '/devtools/browser/b1', file: 'fake' }),
    listTargetsImpl: async () => [CHAT_TARGET],
    connect: async (url) => {
      if (url.includes('/devtools/browser/')) {
        const b = fakeClient();
        b.send = async (m, p) => {
          if (m === 'Target.setDiscoverTargets') {
            queueMicrotask(() => b.fire('Target.targetCreated', { targetInfo: { targetId: CHAT_TARGET.id, type: 'page', title: 'Antigravity', url: CHAT_TARGET.url } }));
          }
          return {};
        };
        return b;
      }
      connectCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return rawClient;
    },
    getUiState: () => ({ status: 'WARM', rev: 1 }),
    onRequest: async (m, p) => { seenRequests.push([m, p]); return { ok: true }; },
  });

  await Promise.all([injector.start(), injector.pump()]);
  assert.equal(connectCount, 1, 'inflightEnsure must coalesce concurrent targetCreated + pump into 1 page WS');

  // Fail-closed BEFORE any executionContextCreated arrives (empty topContextIds AND missing executionContextId must reject!)
  rawClient.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 10, payload: JSON.stringify({ id: 'pre', method: 'config', payload: { patch: { targetWarmMinutes: 15 } } }) });
  rawClient.fire('Runtime.bindingCalled', { name: '__emberHost', payload: JSON.stringify({ id: 'no-ctx', method: 'config', payload: { patch: { targetWarmMinutes: 15 } } }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seenRequests.length, 0, 'empty topContextIds and missing executionContextId must fail-closed');

  // Register main-frame default execution context #10, and fire binding from iframe context #99 -> must be ignored!
  rawClient.fire('Runtime.executionContextCreated', { context: { id: 10, auxData: { frameId: 'main-frame', isDefault: true } } });
  rawClient.fire('Runtime.executionContextCreated', { context: { id: 99, auxData: { frameId: 'child-iframe', isDefault: true } } });
  rawClient.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 99, payload: JSON.stringify({ id: 'x', method: 'config', payload: { patch: { targetWarmMinutes: 10 } } }) });
  rawClient.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 10, payload: 'x'.repeat(70000) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seenRequests.length, 0, 'child iframe executionContextId and >64KB payloads must be dropped');

  // Valid main-frame context #10 with normal payload succeeds!
  rawClient.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 10, payload: JSON.stringify({ id: 'ok', method: 'config', payload: { patch: { targetWarmMinutes: 25 } } }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seenRequests.length, 1);

  // Reload clears execution contexts -> automatically re-pushes initial snapshot once!
  const appliesBefore = rawClient.calls.filter((c) => c[1] === 'apply').length;
  rawClient.fire('Runtime.executionContextsCleared', {});
  rawClient.fire('Runtime.executionContextCreated', { context: { id: 11, auxData: { frameId: 'main-frame', isDefault: true } } });
  await new Promise((r) => setTimeout(r, 45));
  const appliesAfter = rawClient.calls.filter((c) => c[1] === 'apply').length;
  assert.equal(appliesAfter, appliesBefore + 1, 'executionContextsCleared must automatically re-push initial state once');

  // Simulate hot-upgrade removing previous NewDocument script
  const entry = injector.clients.get(CHAT_TARGET.id);
  entry.installed = false;
  rawClient.state.build = 'stale-build-000';
  await injector.pump();
  assert.equal(rawClient.calls.some((c) => c[1] === 'Page.removeScriptToEvaluateOnNewDocument' && c[2]?.identifier === 'doc-script-1'), true);
  injector.stop();

  // Unknown mainFrameId (Page.getFrameTree empty) must NEVER admit any execution context
  const blindClient = fakeClient({ installed: true, emitInitialContext: false });
  const blindSend = blindClient.send.bind(blindClient);
  blindClient.send = async (m, p) => (m === 'Page.getFrameTree' ? {} : blindSend(m, p));
  const blindSeen = [];
  const blindInj = new CapsuleInjector({
    log: () => {}, readPort: () => ({ port: 50709, file: 'fake' }),
    listTargetsImpl: async () => [CHAT_TARGET], connect: async () => blindClient,
    getUiState: () => ({ status: 'WARM' }), onRequest: async (m, p) => { blindSeen.push([m, p]); return { ok: true }; },
  });
  await blindInj.pump();
  blindClient.fire('Runtime.executionContextCreated', { context: { id: 77, auxData: { frameId: 'child-iframe', isDefault: true } } });
  blindClient.fire('Runtime.bindingCalled', { name: '__emberHost', executionContextId: 77, payload: JSON.stringify({ id: 'b', method: 'config', payload: { patch: { targetWarmMinutes: 10 } } }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(blindSeen.length, 0, 'unknown mainFrameId must never register child execution contexts');
  blindInj.stop();
});
