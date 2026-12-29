import assert from 'node:assert/strict';
import test from 'node:test';

import { LsClient, LsError, SERVICE_PATH, classifyError, connect } from '../src/ls.mjs';
import { candidateHubs, discoverEndpoint, pickLiveHub } from '../src/discovery.mjs';

function fakeFetch({ status = 200, body = {}, text = null } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return new Response(text ?? JSON.stringify(body), { status });
  };
  impl.calls = calls;
  return impl;
}

test('requests go to the Connect path with the CSRF header', async () => {
  const fetchImpl = fakeFetch({ body: { ok: true } });
  const client = new LsClient({ address: 'localhost:50814', token: 'tok', fetchImpl });
  const result = await client.getUserStatus();

  assert.deepEqual(result, { ok: true });
  assert.equal(fetchImpl.calls[0].url, `http://localhost:50814${SERVICE_PATH}GetUserStatus`);
  assert.equal(fetchImpl.calls[0].init.method, 'POST');
  assert.equal(fetchImpl.calls[0].init.headers['x-codeium-csrf-token'], 'tok');
  assert.equal(fetchImpl.calls[0].init.headers['connect-protocol-version'], '1');
  assert.equal(fetchImpl.calls[0].init.body, '{}');
});

test('trajectory reads carry the verbosity and offset the server expects', async () => {
  const fetchImpl = fakeFetch({ body: { steps: [] } });
  const client = new LsClient({ address: 'localhost:1', token: 't', fetchImpl });
  await client.getTrajectorySteps('cid', 130);
  await client.getGeneratorMetadata('cid', 43);

  const [stepsCall, gmCall] = fetchImpl.calls;
  assert.match(stepsCall.url, /GetCascadeTrajectorySteps$/);
  assert.deepEqual(JSON.parse(stepsCall.init.body), { cascadeId: 'cid', trajectoryVerbosity: 2, stepOffset: 130 });
  assert.deepEqual(JSON.parse(gmCall.init.body), { cascadeId: 'cid', generatorMetadataOffset: 43 });
});

test('getLoadCodeAssist and cancelCascadeInvocation send exact upstream probe and background-safe cancel payloads', async () => {
  const fetchImpl = fakeFetch({ body: { response: { currentTier: { id: 'g1-ultra-tier' } } } });
  const client = new LsClient({ address: 'localhost:1', token: 't', fetchImpl });
  await client.getLoadCodeAssist({ forceRefresh: true });
  await client.cancelCascadeInvocation({ cascadeId: 'cid-99' });
  await client.cancelCascadeInvocation({ cascadeId: 'cid-sub', killBackgroundTasks: true });

  const [lcaCall, safeCancelCall, killCancelCall] = fetchImpl.calls;
  assert.match(lcaCall.url, /GetLoadCodeAssist$/);
  assert.deepEqual(JSON.parse(lcaCall.init.body), { forceRefresh: true });
  assert.match(safeCancelCall.url, /CancelCascadeInvocation$/);
  assert.deepEqual(JSON.parse(safeCancelCall.init.body), { cascadeId: 'cid-99' }, 'must omit killBackgroundTasks by default');
  assert.deepEqual(JSON.parse(killCancelCall.init.body), { cascadeId: 'cid-sub', killBackgroundTasks: true });
});

test('a 401 becomes an auth error, not a crash', async () => {
  const client = new LsClient({ address: 'localhost:1', token: 'bad', fetchImpl: fakeFetch({ status: 401, text: '{"code":"unauthenticated","message":"bad token"}' }) });
  await assert.rejects(() => client.getUserStatus(), (error) => {
    assert.ok(error instanceof LsError);
    assert.equal(error.status, 401);
    assert.equal(classifyError(error), 'auth');
    return true;
  });
});

test('a missing conversation classifies as not_found', async () => {
  const client = new LsClient({
    address: 'localhost:1',
    token: 't',
    fetchImpl: fakeFetch({ status: 404, text: '{"code":"not_found","message":"trajectory not found"}' }),
  });
  await assert.rejects(() => client.getCascadeTrajectory('cid'), (error) => {
    assert.equal(classifyError(error), 'not_found');
    assert.equal(error.code, 'not_found');
    return true;
  });
});

test('a transport failure classifies as network', async () => {
  const client = new LsClient({ address: 'localhost:1', token: 't', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  await assert.rejects(() => client.getUserStatus(), (error) => {
    assert.equal(classifyError(error), 'network');
    return true;
  });
});

test('a non-JSON body is reported as a protocol problem', async () => {
  const client = new LsClient({ address: 'localhost:1', token: 't', fetchImpl: fakeFetch({ status: 200, text: '<html>nope</html>' }) });
  await assert.rejects(() => client.getUserStatus(), (error) => {
    assert.ok(error instanceof LsError);
    assert.match(error.message, /not JSON/);
    return true;
  });
});

test('the constructor refuses to build a client without credentials', () => {
  assert.throws(() => new LsClient({ token: 't' }), /address/);
  assert.throws(() => new LsClient({ address: 'a' }), /csrf/);
});

test('discovery prefers the sidecar environment', () => {
  const endpoint = discoverEndpoint({ env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:1234', ANTIGRAVITY_CSRF_TOKEN: 'envtok' } });
  assert.equal(endpoint.address, 'localhost:1234');
  assert.equal(endpoint.token, 'envtok');
  assert.equal(endpoint.source, 'env');
});

test('discovery falls back to the newest live hub file', () => {
  const { fsImpl, dir } = memoryDaemonDir({
    'hub_1.json': { pid: 1, httpPort: 1111, csrfToken: 'dead', lsVersion: '2.38.0' },
    'hub_2.json': { pid: 2, httpPort: 2222, csrfToken: 'live', lsVersion: '2.38.0' },
  });
  const candidates = candidateHubs(dir, { fsImpl });
  const live = pickLiveHub(candidates, (pid) => pid === 2);
  assert.equal(live.data.httpPort, 2222);

  const endpoint = discoverEndpoint({ env: {}, dir, isAlive: (pid) => pid === 2, fsImpl });
  assert.equal(endpoint.address, 'localhost:2222');
  assert.equal(endpoint.token, 'live');
  assert.match(endpoint.source, /hub_2\.json$/);
});

test('discovery fails loudly when no hub is alive', () => {
  const { fsImpl, dir } = memoryDaemonDir({ 'hub_9.json': { pid: 9, httpPort: 9999, csrfToken: 'x' } });
  assert.throws(() => discoverEndpoint({ env: {}, dir, isAlive: () => false, fsImpl }), /no live Antigravity language server/);
});

test('connect wires the client to the discovered endpoint', () => {
  const client = connect({ env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:4321', ANTIGRAVITY_CSRF_TOKEN: 'tok' }, fetchImpl: fakeFetch() });
  assert.equal(client.baseUrl, `http://localhost:4321${SERVICE_PATH}`);
  assert.match(client.describe(), /localhost:4321/);
});

/** A tiny in-memory "daemon directory" so discovery can be tested without a real LS. */
function memoryDaemonDir(files) {
  const dir = 'C:/fake/daemon';
  const fsImpl = {
    readdirSync: () => Object.keys(files),
    statSync: (file) => ({ mtimeMs: 1000 + Object.keys(files).indexOf(file.split(/[\\/]/).pop()) }),
    readFileSync: (file) => JSON.stringify(files[file.split(/[\\/]/).pop()]),
  };
  return { fsImpl, dir };
}
