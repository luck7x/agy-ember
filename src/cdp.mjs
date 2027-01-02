/**
 * Zero-dependency Chrome DevTools Protocol client (Node 22+ native WebSocket).
 * Supports both Browser-level event discovery (`Target.setDiscoverTargets`) and Page WebSockets.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultActivePortFile(env = process.env) {
  const base = env.APPDATA || env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'Antigravity', 'DevToolsActivePort');
}

const CASCADE_TOKEN_RE = /^[0-9a-fA-F-]{8,128}$/;

export function cascadeIdFromPath(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const qIdx = raw.indexOf('?');
  if (qIdx >= 0) {
    const qs = raw.slice(qIdx + 1).split('#')[0];
    const focused = new URLSearchParams(qs).get('focused')?.trim() ?? '';
    if (CASCADE_TOKEN_RE.test(focused)) return focused;
  }
  const pathPart = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).split('#')[0];
  const match = /\/c\/([^/?#]+)/.exec(pathPart);
  if (!match) return null;
  let decoded = match[1];
  try { decoded = decodeURIComponent(decoded); } catch { /* keep raw */ }
  return decoded.split('+').map((s) => s.trim()).find((s) => CASCADE_TOKEN_RE.test(s)) ?? null;
}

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

export function browserWsUrl(portInfo) {
  if (!portInfo?.port || !portInfo?.browserPath) return null;
  return `ws://127.0.0.1:${portInfo.port}${portInfo.browserPath}`;
}

export function pageWsUrl(port, targetId) {
  if (!port || !targetId) return null;
  return `ws://127.0.0.1:${port}/devtools/page/${targetId}`;
}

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
    super(message); this.name = 'CdpError'; this.method = method; this.code = code;
  }
}

export class CdpClient {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 15000 } = {}) {
    if (!url) throw new Error('CdpClient requires a webSocketDebuggerUrl');
    if (typeof WebSocketImpl !== 'function') throw new Error('no WebSocket implementation available');
    this.url = url; this.timeoutMs = timeoutMs; this.WebSocketImpl = WebSocketImpl;
    this.socket = null; this.nextId = 1; this.pending = new Map(); this.listeners = new Map(); this.closed = false;
  }

  async connect() {
    if (this.socket) return this;
    const socket = new this.WebSocketImpl(this.url);
    this.socket = socket;

    await new Promise((resolve, reject) => {
      let settled = false;
      const detach = () => {
        clearTimeout(timer);
        if (typeof socket.removeEventListener === 'function') {
          socket.removeEventListener('open', onOpen); socket.removeEventListener('error', onError);
        } else {
          if (socket.onopen === onOpen) socket.onopen = null;
          if (socket.onerror === onError) socket.onerror = null;
        }
      };
      const fail = (msg) => {
        if (settled) return;
        settled = true; detach();
        try { socket.close?.(); } catch { /* ignore */ }
        if (this.socket === socket) this.socket = null;
        this.closed = true; reject(new Error(msg));
      };
      const onOpen = () => { if (!settled) { settled = true; detach(); this.closed = false; resolve(); } };
      const onError = () => fail(`CDP connect failed: ${this.url}`);
      const timer = setTimeout(() => fail(`CDP connect timeout: ${this.url}`), this.timeoutMs);
      timer.unref?.();
      if (typeof socket.addEventListener === 'function') {
        socket.addEventListener('open', onOpen, { once: true }); socket.addEventListener('error', onError, { once: true });
      } else { socket.onopen = onOpen; socket.onerror = onError; }
    });

    const onMessage = (event) => this.#handleMessage(event?.data ?? event);
    const onClose = () => this.#handleClose();
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('message', onMessage); socket.addEventListener('close', onClose);
    } else { socket.onmessage = onMessage; socket.onclose = onClose; }
    return this;
  }

  #handleMessage(raw) {
    let message;
    try { message = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { return; }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id); clearTimeout(entry.timer);
      if (message.error) entry.reject(new CdpError(message.error.message ?? 'CDP error', { method: entry.method, code: message.error.code }));
      else entry.resolve(message.result ?? {});
      return;
    }
    if (message.method) {
      const handlers = this.listeners.get(message.method);
      if (handlers) for (const handler of handlers) handler(message.params ?? {});
    }
  }

  #handleClose() {
    this.closed = true;
    for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(new CdpError('CDP socket closed', { method: entry.method })); }
    this.pending.clear();
    const handlers = this.listeners.get('__close');
    if (handlers) for (const handler of handlers) handler();
  }

  send(method, params = {}) {
    if (!this.socket || this.closed) return Promise.reject(new CdpError('CDP socket is not open', { method }));
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CdpError(`CDP timeout: ${method}`, { method })); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.socket.send(payload); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(new CdpError(`CDP send failed: ${error?.message ?? method}`, { method })); }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  async evaluate(expression, { awaitPromise = false, returnByValue = true, contextId = null } = {}) {
    const params = { expression, awaitPromise, returnByValue, ...(contextId != null ? { contextId } : {}) };
    const result = await this.send('Runtime.evaluate', params);
    return { value: result?.result?.value ?? null, exception: result?.exceptionDetails?.exception?.description ?? result?.exceptionDetails?.text ?? null };
  }

  close() { try { this.socket?.close(); } catch { /* ignore */ } this.socket = null; this.closed = true; }
}

export function connectPage(url, options) { return new CdpClient(url, options).connect(); }

export function describeTargets(targets) {
  return (Array.isArray(targets) ? targets : []).map((t) => ({
    id: t.id, type: t.type, title: String(t.title ?? '').slice(0, 60), url: String(t.url ?? '').slice(0, 120), chat: isChatPage(t),
  }));
}
