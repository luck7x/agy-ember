/**
 * A minimal Chrome DevTools Protocol client with **zero dependencies**.
 *
 * Node 22+ ships a global `WebSocket`, so talking to the renderer needs no `ws` package and no
 * `chrome-remote-interface`. The whole client is: read the port file, list targets over HTTP,
 * open one WebSocket per page target, then `Runtime.addBinding` + `Runtime.evaluate`.
 *
 * Measured on this machine (Antigravity 2.38.0):
 *   %APPDATA%/Antigravity/DevToolsActivePort → "50709\n/devtools/browser/<uuid>"
 *   GET http://127.0.0.1:50709/json/list     → [{type:'page', url:'https://127.0.0.1:50812/c/…'}]
 *   page target also exposes webSocketDebuggerUrl, so no Target.attachToTarget dance is needed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultActivePortFile(env = process.env) {
  const base = env.APPDATA || env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'Antigravity', 'DevToolsActivePort');
}

/**
 * `/c/<uuid>?project=…` → `<uuid>`.
 * The capsule uses the same expression so the UI and the injector always agree about "which
 * conversation is this window showing".
 */
export function cascadeIdFromPath(pathname) {
  const match = /\/c\/([0-9a-fA-F-]{8,})/.exec(String(pathname ?? ''));
  return match ? match[1] : null;
}

/** `"50709\n/devtools/browser/<uuid>"` → `{port, browserPath}`. */
export function parseActivePort(text) {
  if (typeof text !== 'string') return null;
  const [first, second] = text.split(/\r?\n/);
  const port = Number.parseInt(String(first ?? '').trim(), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { port, browserPath: (second ?? '').trim() || null };
}

export function readActivePort(file = defaultActivePortFile()) {
  try {
    const stat = fs.statSync(file);
    const parsed = parseActivePort(fs.readFileSync(file, 'utf8'));
    return parsed ? { ...parsed, file, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** A chat page is a loopback http(s) page served by the local Antigravity UI server. */
export function isChatPage(target) {
  if (!target || target.type !== 'page') return false;
  const url = String(target.url ?? '');
  if (!/^https?:\/\/(127\.0\.0\.1|localhost):\d+\//.test(url)) return false;
  return url.includes('/c/') || /Antigravity/i.test(String(target.title ?? ''));
}

export function pickChatTargets(targets) {
  return (Array.isArray(targets) ? targets : []).filter(isChatPage);
}

export async function listTargets(port, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`devtools list failed: HTTP ${response.status}`);
  const targets = await response.json();
  if (!Array.isArray(targets)) throw new Error('devtools list returned a non-array');
  return targets;
}

export class CdpError extends Error {
  constructor(message, { method, code } = {}) {
    super(message);
    this.name = 'CdpError';
    this.method = method;
    this.code = code;
  }
}

export class CdpClient {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 15000 } = {}) {
    if (!url) throw new Error('CdpClient requires a webSocketDebuggerUrl');
    if (typeof WebSocketImpl !== 'function') throw new Error('no WebSocket implementation available');
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.WebSocketImpl = WebSocketImpl;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect() {
    if (this.socket) return this;
    const socket = new this.WebSocketImpl(this.url);
    this.socket = socket;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP connect timeout: ${this.url}`)), this.timeoutMs);
      const onOpen = () => { clearTimeout(timer); resolve(); };
      const onError = () => { clearTimeout(timer); reject(new Error(`CDP connect failed: ${this.url}`)); };
      if (typeof socket.addEventListener === 'function') {
        socket.addEventListener('open', onOpen, { once: true });
        socket.addEventListener('error', onError, { once: true });
      } else {
        socket.onopen = onOpen;
        socket.onerror = onError;
      }
    });

    const onMessage = (event) => this.#handleMessage(event?.data ?? event);
    const onClose = () => this.#handleClose();
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
    } else {
      socket.onmessage = onMessage;
      socket.onclose = onClose;
    }
    return this;
  }

  #handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new CdpError(message.error.message ?? 'CDP error', { method: entry.method, code: message.error.code }));
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) {
      const handlers = this.listeners.get(message.method);
      if (handlers) for (const handler of handlers) handler(message.params ?? {});
    }
  }

  #handleClose() {
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError('CDP socket closed', { method: entry.method }));
    }
    this.pending.clear();
  }

  send(method, params = {}) {
    if (!this.socket || this.closed) return Promise.reject(new CdpError('CDP socket is not open', { method }));
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`CDP timeout: ${method}`, { method }));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.socket.send(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError(`CDP send failed: ${error?.message ?? method}`, { method }));
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  /** Evaluate in the page; returns the value and any exception text. */
  async evaluate(expression, { awaitPromise = false, returnByValue = true, contextId = null } = {}) {
    const params = { expression, awaitPromise, returnByValue };
    if (contextId !== null && contextId !== undefined) params.contextId = contextId;
    const result = await this.send('Runtime.evaluate', params);
    return {
      value: result?.result?.value ?? null,
      exception: result?.exceptionDetails?.exception?.description ?? result?.exceptionDetails?.text ?? null,
    };
  }

  close() {
    try {
      this.socket?.close();
    } catch {
      // already gone
    }
    this.socket = null;
    this.closed = true;
  }
}

export function connectPage(url, options) {
  return new CdpClient(url, options).connect();
}

export function describeTargets(targets) {
  return (Array.isArray(targets) ? targets : []).map((target) => ({
    id: target.id,
    type: target.type,
    title: String(target.title ?? '').slice(0, 60),
    url: String(target.url ?? '').slice(0, 120),
    chat: isChatPage(target),
  }));
}
