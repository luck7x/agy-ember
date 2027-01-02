import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CdpClient, CdpError, cascadeIdFromPath, describeTargets, isChatPage, parseActivePort, pickChatTargets, readActivePort } from '../src/cdp.mjs';

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = new Map();
    this.closedByUs = false;
    queueMicrotask(() => this.emit('open', {}));
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.closedByUs = true;
    this.emit('close', {});
  }

  emit(type, event) {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  reply(id, result) {
    this.emit('message', { data: JSON.stringify({ id, result }) });
  }

  fail(id, message) {
    this.emit('message', { data: JSON.stringify({ id, error: { message, code: -32000 } }) });
  }

  event(method, params) {
    this.emit('message', { data: JSON.stringify({ method, params }) });
  }
}

function makeClient({ timeoutMs = 200 } = {}) {
  const client = new CdpClient('ws://127.0.0.1:1/devtools/page/x', { WebSocketImpl: FakeSocket, timeoutMs });
  return client;
}

test('the DevToolsActivePort file is parsed defensively', () => {
  assert.deepEqual(parseActivePort('50709\n/devtools/browser/abc\n'), { port: 50709, browserPath: '/devtools/browser/abc' });
  assert.deepEqual(parseActivePort('1234'), { port: 1234, browserPath: null });
  assert.equal(parseActivePort('not-a-port\n'), null);
  assert.equal(parseActivePort('0\n'), null);
  assert.equal(parseActivePort(null), null);
});

test('readActivePort returns null instead of throwing when the file is missing', () => {
  assert.equal(readActivePort(path.join(os.tmpdir(), 'definitely-not-here-port')), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-port-'));
  const file = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(file, '50709\n/devtools/browser/abc');
  const parsed = readActivePort(file);
  assert.equal(parsed.port, 50709);
  assert.equal(parsed.browserPath, '/devtools/browser/abc');
  assert.ok(parsed.mtimeMs > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the window path yields the conversation id the capsule follows (including split-pane ?focused= and %2B)', () => {
  assert.equal(cascadeIdFromPath('/c/11111111-2222-3333-4444-555555555555'), '11111111-2222-3333-4444-555555555555');
  assert.equal(cascadeIdFromPath('/c/11111111-2222-3333-4444-555555555555/'), '11111111-2222-3333-4444-555555555555');
  assert.equal(
    cascadeIdFromPath('https://127.0.0.1:50812/c/11111111-aaaa%2B22222222-bbbb?project=x&focused=22222222-bbbb'),
    '22222222-bbbb',
  );
  assert.equal(
    cascadeIdFromPath('/c/11111111-aaaa%2B22222222-bbbb?project=x'),
    '11111111-aaaa',
  );
  assert.equal(cascadeIdFromPath('/'), null);
  assert.equal(cascadeIdFromPath('/c/short'), null);
  assert.equal(cascadeIdFromPath(null), null);
});

test('only loopback http(s) chat pages are injected into', () => {
  assert.equal(isChatPage({ type: 'page', url: 'https://127.0.0.1:50812/c/abc?project=x' }), true);
  assert.equal(isChatPage({ type: 'page', url: 'http://127.0.0.1:52724/c/abc?project=x' }), true);
  assert.equal(isChatPage({ type: 'page', url: 'https://localhost:50812/c/abc' }), true);
  assert.equal(isChatPage({ type: 'page', url: 'http://localhost:52724/', title: 'Antigravity' }), true);
  assert.equal(isChatPage({ type: 'page', url: 'https://127.0.0.1:50812/', title: 'Antigravity' }), true);
  assert.equal(isChatPage({ type: 'page', url: 'http://127.0.0.1:3000/', title: 'Local Dev App' }), false);
  assert.equal(isChatPage({ type: 'page', url: 'https://example.com/c/abc' }), false);
  assert.equal(isChatPage({ type: 'page', url: 'http://example.com/c/abc' }), false);
  assert.equal(isChatPage({ type: 'iframe', url: 'https://127.0.0.1:50812/c/abc' }), false);
  assert.equal(isChatPage({ type: 'page', url: 'data:text/html,<h1>loading</h1>' }), false);
  assert.equal(isChatPage(null), false);
});

test('pickChatTargets filters and describeTargets annotates', () => {
  const targets = [
    { id: 'a', type: 'page', url: 'https://127.0.0.1:50812/c/1', title: 'Antigravity' },
    { id: 'b', type: 'iframe', url: 'plugin://agy-powertools--inspector-50829/' },
    { id: 'c', type: 'worker', url: '' },
  ];
  assert.deepEqual(pickChatTargets(targets).map((target) => target.id), ['a']);
  const described = describeTargets(targets);
  assert.equal(described[0].chat, true);
  assert.equal(described[1].chat, false);
});

test('a CDP request resolves with the reply result', async () => {
  const client = makeClient();
  await client.connect();
  const socket = client.socket;
  const promise = client.send('Runtime.evaluate', { expression: '1+1' });
  socket.reply(client.nextId - 1, { result: { value: 2 } });
  assert.deepEqual(await promise, { result: { value: 2 } });
  assert.equal(socket.sent[0].method, 'Runtime.evaluate');
});

test('a CDP error rejects with CdpError and the method name', async () => {
  const client = makeClient();
  await client.connect();
  const promise = client.send('Runtime.addBinding', { name: 'x' });
  client.socket.fail(client.nextId - 1, 'nope');
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof CdpError);
    assert.equal(error.method, 'Runtime.addBinding');
    assert.match(error.message, /nope/);
    return true;
  });
});

test('a silent CDP peer times out instead of hanging', async () => {
  const client = makeClient({ timeoutMs: 30 });
  await client.connect();
  await assert.rejects(client.send('Runtime.evaluate', {}), /timeout/i);
});

test('events reach the registered listener', async () => {
  const client = makeClient();
  await client.connect();
  const seen = [];
  client.on('Runtime.bindingCalled', (params) => seen.push(params));
  client.socket.event('Runtime.bindingCalled', { name: '__emberHost', payload: '{"id":"c1"}' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, '__emberHost');
});

test('closing rejects whatever was in flight', async () => {
  const client = makeClient();
  await client.connect();
  const promise = client.send('Runtime.evaluate', {});
  client.socket.emit('close', {});
  await assert.rejects(promise, /closed/i);
  assert.equal(client.closed, true);
});

test('evaluate surfaces exceptions instead of throwing them', async () => {
  const client = makeClient();
  await client.connect();
  const promise = client.evaluate('boom()');
  client.socket.reply(client.nextId - 1, { result: {}, exceptionDetails: { text: 'Uncaught ReferenceError' } });
  const result = await promise;
  assert.equal(result.value, null);
  assert.match(result.exception, /ReferenceError/);
});

test('the client refuses to build without a URL or a WebSocket, and closes hung sockets on connect timeout', async () => {
  assert.throws(() => new CdpClient(''), /webSocketDebuggerUrl/);
  assert.throws(() => new CdpClient('ws://x', { WebSocketImpl: null }), /WebSocket/);

  let hungSock = null;
  class HungSocket {
    constructor() { this.closed = false; hungSock = this; }
    addEventListener() {}
    removeEventListener() {}
    close() { this.closed = true; }
  }
  const client = new CdpClient('ws://127.0.0.1:1/hung', { WebSocketImpl: HungSocket, timeoutMs: 25 });
  await assert.rejects(() => client.connect(), /CDP connect timeout/);
  assert.equal(hungSock.closed, true, 'hung WebSocket must be closed on connect timeout');
  assert.equal(client.socket, null, 'client.socket must reset to null after failed connect');
  assert.equal(client.closed, true);
});
