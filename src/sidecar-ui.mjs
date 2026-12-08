/**
 * Hosts the panel.
 *
 * Two backends, same routes:
 *   1. the official `sidecar_sdk` server (native Aux Pane, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`),
 *      which already handles the UI token and the `plugin://` origin;
 *   2. a plain `node:http` server for `ember ui --serve` and for tests, used when the SDK is not
 *      available (a terminal run, a future platform change).
 *
 * Nothing here throws outward: a UI that cannot start must never take the scheduler down.
 */

import { createServer } from 'node:http';

import { renderPanelHtml } from './panel.mjs';

export const UI_ROUTES = [
  { path: '/api/state', method: 'GET' },
  { path: '/api/health', method: 'GET' },
  { path: '/api/audit', method: 'GET' },
  { path: '/api/conversations', method: 'GET' },
  { path: '/api/config', method: 'POST' },
  { path: '/api/action', method: 'POST' },
];

async function startSdkServer({ handler, log }) {
  const sdk = await import('sidecar_sdk');
  const { SidecarApp, Response } = sdk;
  if (typeof SidecarApp !== 'function') throw new Error('sidecar_sdk has no SidecarApp');

  const app = new SidecarApp();
  app.page('/', () => renderPanelHtml());

  for (const route of UI_ROUTES) {
    app.api(route.path, async (data = {}) => {
      const result = await handler({
        method: route.method,
        path: route.path,
        query: route.method === 'GET' ? data : {},
        body: route.method === 'GET' ? {} : data,
      });
      return new Response(result.body, { status: result.status, contentType: result.contentType });
    }, route.method);
  }

  const server = await app.run();
  log('info', 'aux pane panel listening (sidecar_sdk)', { port: server.address()?.port ?? null });
  return {
    mode: 'sdk',
    close: () => app.close(),
    url: `plugin://agy-ember--ember-${server.address()?.port ?? ''}/`,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

export function startHttpServer({ handler, port, token = null, log = () => {}, host = '127.0.0.1' }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}:${port}`);
    const body = req.method === 'GET' ? {} : await readBody(req);
    const query = Object.fromEntries(url.searchParams.entries());
    const provided = req.headers['x-sidecar-token'] ?? url.searchParams.get('token') ?? null;

    try {
      const result = await handler({
        method: req.method,
        path: url.pathname,
        query,
        body,
        token: provided,
        expectedToken: token,
      });
      res.writeHead(result.status, { 'Content-Type': result.contentType, 'Cache-Control': 'no-store' });
      res.end(result.body);
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error?.message ?? 'internal error' }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      log('info', 'panel listening (http)', { host, port });
      resolve({
        mode: 'http',
        close: () => new Promise((done) => server.close(() => done())),
        url: `http://${host}:${port}/`,
      });
    });
  });
}

/**
 * Prefers the native Aux Pane; falls back to plain HTTP when `EMBER_UI_PORT` is set; otherwise
 * reports `none` so the caller can carry on headless.
 */
export async function startUiServer({ handler, env = process.env, log = () => {} } = {}) {
  if (env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    try {
      return await startSdkServer({ handler, log });
    } catch (error) {
      log('warn', 'sidecar_sdk panel unavailable, falling back', { message: error?.message });
    }
  }
  if (env.EMBER_UI_PORT) {
    const port = Number.parseInt(env.EMBER_UI_PORT, 10);
    if (Number.isInteger(port) && port > 0) {
      try {
        return await startHttpServer({ handler, port, token: env.EMBER_UI_TOKEN ?? null, log });
      } catch (error) {
        log('warn', 'panel server failed', { message: error?.message });
      }
    }
  }
  log('debug', 'no UI backend available; running headless');
  return { mode: 'none', close: async () => {}, url: null };
}
