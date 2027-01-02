/**
 * Event-Driven Browser-Target CDP Injector with Per-Target Isolation, `inflightEnsure` Mutex,
 * Connection Generation Guard, Top-Frame Default Context Verification, and Reload Re-Push.
 */

import { BINDING_NAME, buildApplyScript, buildCapsuleScript, buildProbeScript, buildReloadScript, capsuleBuild, capsuleVersion } from './capsule.mjs';
import { browserWsUrl, cascadeIdFromPath, CdpClient, isChatPage, listTargets, pageWsUrl, pickChatTargets, readActivePort } from './cdp.mjs';

const MAX_BINDING_PAYLOAD_BYTES = 65536;

export class CapsuleInjector {
  constructor({
    log = () => {}, getUiState = () => null, onRequest = async () => ({ ok: false, error: 'no handler' }),
    onViewChange = null, activePortFile = undefined, connect = (url) => new CdpClient(url).connect(),
    readPort = readActivePort, listTargetsImpl = listTargets, expectedVersion = capsuleVersion(),
    expectedBuild = capsuleBuild(), now = () => Date.now(),
  } = {}) {
    Object.assign(this, { log, getUiState, onRequest, onViewChange, activePortFile, connect, readPort, listTargetsImpl, expectedVersion, expectedBuild, now });
    this.clients = new Map();
    this.inflightEnsure = new Map();
    this.nextConnId = 1;
    this.browserClient = null; this.portCache = null; this.reconnectTimer = null;
    this.reconnectDelayMs = 1000; this.running = false; this.lastPass = null;
  }

  async start() { if (!this.running) { this.running = true; await this.#connectBrowserOrFallback(); } return this; }

  stop() {
    this.running = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.browserClient) { try { this.browserClient.close(); } catch { /* ignore */ } this.browserClient = null; }
    this.inflightEnsure.clear();
    for (const [id] of [...this.clients]) this.#drop(id);
  }

  activeViewCascadeIds() {
    const ids = new Set();
    for (const e of this.clients.values()) {
      if (e.viewCascadeId) ids.add(e.viewCascadeId);
      for (const p of e.viewPanes ?? []) if (p?.cascadeId) ids.add(p.cascadeId);
    }
    return ids;
  }

  #port() { const p = this.readPort(this.activePortFile); if (p) this.portCache = p; return p; }

  #scheduleReconnect() {
    if (!this.running || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(10000, Math.round(delay * 1.8));
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (this.running) void this.#connectBrowserOrFallback(); }, delay);
    this.reconnectTimer.unref?.();
  }

  async #connectBrowserOrFallback() {
    const port = this.#port();
    if (!port) { this.lastPass = { at: this.now(), targets: 0, reason: 'no-dev-port' }; this.#dropDead(); this.#scheduleReconnect(); return; }
    const wsUrl = browserWsUrl(port);
    if (!wsUrl) { await this.pump(); this.#scheduleReconnect(); return; }

    let browser = null;
    try {
      browser = await this.connect(wsUrl);
      this.browserClient = browser; this.reconnectDelayMs = 1000;
      const handle = (info) => {
        if (!info?.targetId) return;
        const t = { id: info.targetId, type: info.type, title: info.title ?? '', url: info.url ?? '', webSocketDebuggerUrl: pageWsUrl(port.port, info.targetId) };
        if (isChatPage(t)) void this.#ensure(t).catch((err) => this.#noteError(t.id, err));
        else if (this.clients.has(t.id)) this.#drop(t.id);
      };
      browser.on('Target.targetCreated', (p) => handle(p?.targetInfo));
      browser.on('Target.targetInfoChanged', (p) => {
        const info = p?.targetInfo; if (!info?.targetId) return;
        const ex = this.clients.get(info.targetId);
        if (ex && info.url) { ex.url = info.url; const cid = cascadeIdFromPath(info.url); if (cid && !ex.viewCascadeId) ex.viewCascadeId = cid; }
        handle(info);
      });
      browser.on('Target.targetDestroyed', (p) => { if (p?.targetId) this.#drop(p.targetId); });
      browser.on('__close', () => {
        if (this.browserClient === browser) { this.browserClient = null; this.#dropDead(); this.#scheduleReconnect(); }
      });
      await browser.send('Target.setDiscoverTargets', { discover: true });
      await this.pump();
    } catch (err) {
      if (browser) { try { browser.close(); } catch { /* ignore */ } if (this.browserClient === browser) this.browserClient = null; }
      this.log('debug', 'browser CDP attach failed, falling back', { message: err?.message });
      await this.pump(); this.#scheduleReconnect();
    }
  }

  async pump() {
    const port = this.#port();
    if (!port) { this.lastPass = { at: this.now(), targets: 0, reason: 'no-dev-port' }; this.#dropDead(); return this.lastPass; }
    let targets;
    try { targets = await this.listTargetsImpl(port.port); }
    catch (err) { this.lastPass = { at: this.now(), targets: 0, reason: `list-failed: ${err?.message}` }; this.#dropDead(); return this.lastPass; }
    const chat = pickChatTargets(targets); const seen = new Set();
    for (const t of chat) { seen.add(t.id); try { await this.#ensure(t); } catch (err) { this.#noteError(t.id, err); } }
    for (const id of [...this.clients.keys()]) if (!seen.has(id) && !this.inflightEnsure.has(id)) this.#drop(id);
    this.lastPass = { at: this.now(), targets: chat.length, reason: 'ok' };
    return this.lastPass;
  }

  async pushAll() {
    const tasks = [];
    for (const [id, e] of this.clients) if (e.installed && !e.client.closed) tasks.push(this.pushTarget(id).catch((err) => this.#noteError(id, err)));
    await Promise.allSettled(tasks);
  }

  async pushTarget(targetId, { force = false } = {}) {
    const e = this.clients.get(targetId);
    if (!e || !e.installed || e.client.closed) return false;
    const state = this.getUiState({ targetId, viewCascadeId: e.viewCascadeId, viewPanes: e.viewPanes, mode: e.uiOpen ? 'full' : 'pill', tab: e.uiTab });
    if (!state) return false;
    const serialized = JSON.stringify(state);
    if (!force && serialized === e.pushed) return false;
    e.pushed = serialized;
    const res = await e.client.evaluate(buildApplyScript({ type: 'state', state }));
    if (res.exception) throw new Error(`capsule update failed: ${res.exception}`);
    return true;
  }

  #drop(id) {
    const e = this.clients.get(id);
    if (!e) return;
    if (e.reloadTimer) { clearTimeout(e.reloadTimer); e.reloadTimer = null; }
    this.clients.delete(id);
    try { e.client.close(); } catch { /* ignore */ }
  }

  #dropDead() { for (const [id, e] of [...this.clients]) if (e.client.closed) this.#drop(id); }

  #noteError(id, err) {
    const e = this.clients.get(id); const at = this.now();
    if (!e) return;
    if (!e.lastErrorAt || at - e.lastErrorAt > 60000) { e.lastErrorAt = at; e.lastError = err?.message ?? String(err); this.log('debug', 'capsule inject failed', { targetId: id, message: e.lastError }); }
    if (err?.message?.includes('closed') || err?.name === 'CdpError') this.#drop(id);
  }

  #scheduleReloadPush(targetId, connId) {
    const e = this.clients.get(targetId);
    if (!e || e.connId !== connId) return;
    if (e.reloadTimer) clearTimeout(e.reloadTimer);
    e.reloadTimer = setTimeout(() => {
      e.reloadTimer = null;
      const cur = this.clients.get(targetId);
      if (!cur || cur.connId !== connId || !cur.installed || cur.client.closed || cur.pushed !== null) return;
      cur.awaitingReloadPush = false;
      void this.pushTarget(targetId, { force: true }).catch((err) => this.#noteError(targetId, err));
    }, 20);
    e.reloadTimer.unref?.();
  }

  async #ensure(target) {
    const inflight = this.inflightEnsure.get(target.id);
    if (inflight) return inflight;
    const task = this.#ensureInner(target).finally(() => {
      if (this.inflightEnsure.get(target.id) === task) this.inflightEnsure.delete(target.id);
    });
    this.inflightEnsure.set(target.id, task);
    return task;
  }

  async #ensureInner(target) {
    let e = this.clients.get(target.id);
    if (e && e.client.closed) { this.#drop(target.id); e = null; }
    if (!e) {
      const connId = this.nextConnId++;
      const client = await this.connect(target.webSocketDebuggerUrl);
      try {
        e = {
          id: target.id, connId, client, url: target.url ?? '', viewCascadeId: cascadeIdFromPath(target.url),
          viewPanes: [], uiOpen: false, uiTab: 'overview', pushed: null, installed: false,
          scriptId: null, mainFrameId: null, topContextIds: new Set(), runtimeTracked: false,
          awaitingReloadPush: false, reloadTimer: null, lastErrorAt: null, lastError: null,
        };
        this.clients.set(target.id, e);
        client.on('Runtime.bindingCalled', (p) => {
          if (this.clients.get(target.id)?.connId === connId && p?.name === BINDING_NAME) {
            void this.#onBinding(target.id, p.payload, p.executionContextId);
          }
        });
        client.on('Runtime.executionContextCreated', (p) => {
          if (this.clients.get(target.id)?.connId !== connId) return;
          const ctx = p?.context; const aux = ctx?.auxData ?? {};
          if (ctx?.id != null && aux.isDefault === true && Boolean(e.mainFrameId) && aux.frameId === e.mainFrameId) {
            e.topContextIds.add(ctx.id);
            if (e.awaitingReloadPush) this.#scheduleReloadPush(target.id, connId);
          }
        });
        client.on('Runtime.executionContextsCleared', () => {
          if (this.clients.get(target.id)?.connId !== connId) return;
          e.pushed = null;
          e.topContextIds?.clear();
          e.awaitingReloadPush = true;
          this.#scheduleReloadPush(target.id, connId);
        });
        client.on('Page.frameNavigated', (p) => {
          if (this.clients.get(target.id)?.connId === connId && !p?.frame?.parentId && p?.frame?.id) {
            e.mainFrameId = p.frame.id;
          }
        });
        client.on('__close', () => {
          if (this.clients.get(target.id)?.connId === connId) this.#drop(target.id);
        });
        await client.send('Page.enable');
        const ft = await client.send('Page.getFrameTree').catch(() => null);
        if (ft?.frameTree?.frame?.id) e.mainFrameId = ft.frameTree.frame.id;
        await client.send('Runtime.enable');
        e.runtimeTracked = true;
        await client.send('Runtime.addBinding', { name: BINDING_NAME });
      } catch (err) {
        if (this.clients.get(target.id)?.connId === connId) this.clients.delete(target.id);
        try { client.close(); } catch { /* ignore */ }
        throw err;
      }
    }

    const state = this.getUiState({ targetId: target.id, viewCascadeId: e.viewCascadeId, viewPanes: e.viewPanes, mode: e.uiOpen ? 'full' : 'pill', tab: e.uiTab });
    if (!e.installed) {
      const health = (await e.client.evaluate(buildProbeScript()))?.value ?? null;
      const stale = Boolean(health?.installed) && (!health.build || (Boolean(this.expectedBuild) && health.build !== this.expectedBuild));
      if (!health?.installed || stale) {
        if (e.scriptId) {
          await e.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: e.scriptId }).catch(() => {});
          e.scriptId = null;
        }
        const inst = await e.client.evaluate(buildCapsuleScript(state));
        if (inst.exception) throw new Error(`capsule install failed: ${inst.exception}`);
        const doc = await e.client.send('Page.addScriptToEvaluateOnNewDocument', { source: buildReloadScript(null) }).catch(() => null);
        if (doc?.identifier) e.scriptId = doc.identifier;
        e.installed = true; e.pushed = JSON.stringify(state);
        this.log('info', stale ? 'capsule upgraded' : 'capsule installed', { targetId: target.id, build: this.expectedBuild });
        return;
      }
      e.installed = true;
    }
    await this.pushTarget(target.id);
  }

  async broadcast(message, { timeoutMs = 150 } = {}) {
    if (!message || typeof message !== 'object' || !this.clients.size) return { delivered: 0 };
    const live = [...this.clients.values()].filter((e) => e.installed && !e.client.closed);
    if (!live.length) return { delivered: 0 };
    const script = buildApplyScript(message); let timer = null;
    try {
      const all = Promise.allSettled(live.map((e) => e.client.evaluate(script)));
      const raced = Number.isFinite(timeoutMs) && timeoutMs > 0 ? await Promise.race([all, new Promise((r) => { timer = setTimeout(() => r(null), timeoutMs); timer.unref?.(); })]) : await all;
      if (!Array.isArray(raced)) return { delivered: 0, timedOut: true };
      return { delivered: raced.filter((i) => i.status === 'fulfilled' && !i.value?.exception).length };
    } catch { return { delivered: 0 }; } finally { if (timer) clearTimeout(timer); }
  }

  async #onBinding(targetId, payload, executionContextId = undefined) {
    const e = this.clients.get(targetId); if (!e) return;
    if (typeof payload !== 'string' || Buffer.byteLength(payload, 'utf8') > MAX_BINDING_PAYLOAD_BYTES) return;
    if (executionContextId == null || !e.runtimeTracked || !e.topContextIds?.has(executionContextId)) return;
    let msg; try { msg = JSON.parse(payload); } catch { return; }
    try {
      if (msg.method === 'state' || msg.method === 'ui-mode') {
        if (typeof msg.payload?.open === 'boolean') e.uiOpen = msg.payload.open;
        if (typeof msg.payload?.tab === 'string') e.uiTab = msg.payload.tab;
        await this.pushTarget(targetId, { force: true }); return;
      }
      if (msg.method === 'view') {
        const cid = typeof msg.payload?.cascadeId === 'string' ? msg.payload.cascadeId.trim() : null;
        if (cid) e.viewCascadeId = cid;
        if (Array.isArray(msg.payload?.panes)) {
          e.viewPanes = msg.payload.panes.filter((p) => p && typeof p.cascadeId === 'string' && p.cascadeId).slice(0, 4).map((p) => ({ cascadeId: p.cascadeId, kind: p.kind === 'side_question' ? 'side_question' : 'tiling', title: typeof p.title === 'string' ? p.title.slice(0, 120) : '', focused: p.cascadeId === e.viewCascadeId }));
        }
        await this.pushTarget(targetId, { force: true });
        if (this.onViewChange && e.viewCascadeId) this.onViewChange({ targetId, cascadeId: e.viewCascadeId, panes: e.viewPanes });
        return;
      }
      const res = await this.onRequest(msg.method, msg.payload ?? {}, { targetId, targetCascadeId: e.viewCascadeId });
      await this.pushAll();
      if (res?.ok === false) await e.client.evaluate(buildApplyScript({ type: 'error', error: res.error ?? 'rejected' }));
    } catch (err) { this.#noteError(targetId, err); }
  }

  status() {
    return {
      running: this.running, browserEvents: Boolean(this.browserClient && !this.browserClient.closed),
      port: this.portCache ? { port: this.portCache.port, file: this.portCache.file } : null, lastPass: this.lastPass,
      targets: [...this.clients.entries()].map(([id, e]) => ({ id, installed: e.installed, closed: e.client.closed, viewCascadeId: e.viewCascadeId, uiOpen: e.uiOpen, lastError: e.lastError })),
    };
  }

  async probe() {
    const out = [];
    for (const [id, e] of this.clients) {
      try { out.push({ id, ok: true, health: (await e.client.evaluate(buildProbeScript())).value }); }
      catch (err) { out.push({ id, ok: false, error: err?.message ?? String(err) }); }
    }
    return out;
  }
}
