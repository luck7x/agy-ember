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

function fakeClient({ installed = false, version = ASSET_VERSION, build = ASSET_BUILD } = {}) {
  const state = { installed };
  const calls = [];
  const listeners = new Map();
  return {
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
          value: { installed: state.installed, version: state.installed ? version : null, build: state.installed ? build : null, bridge: true },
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
    'Runtime.enable',
    'Page.enable',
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

  client.fire('Runtime.bindingCalled', { name: '__emberHost', payload: JSON.stringify({ id: 'c1', method: 'config', payload: { patch: { targetWarmMinutes: 30 } } }) });
  await new Promise((resolve) => { setTimeout(resolve, 10); });

  assert.deepEqual(seen[0], ['config', { patch: { targetWarmMinutes: 30 } }]);
  injector.stop();
});

test('a page request for state does not need onRequest', async () => {
  const client = fakeClient({ installed: true });
  const { injector } = makeInjector({ client, onRequest: async () => { throw new Error('should not be called'); } });
  await injector.pump();
  const before = client.calls.filter((call) => call[1] === 'apply').length;

  client.fire('Runtime.bindingCalled', { name: '__emberHost', payload: JSON.stringify({ id: 'c2', method: 'state' }) });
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
