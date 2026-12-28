/**
 * The CDP injector.
 *
 * Design rules, all of them deliberate:
 *   - **Passive**: nothing happens unless `DevToolsActivePort` exists and a chat page target is
 *     present. No port scanning, no DOM discovery, no host code changes.
 *   - **Zero HTTP from the page**: the capsule talks to us over `Runtime.addBinding`, so there is
 *     no CSP surface, no mixed-content question and no polling from inside the renderer.
 *   - **Survives reloads**: the same script is registered with
 *     `Page.addScriptToEvaluateOnNewDocument`, so a refresh re-mounts the capsule by itself.
 *   - **Never throws into the app**: every failure is caught, logged once, and retried on the next
 *     pass. A broken bridge must never break a chat.
 */

import { CdpClient, listTargets, pickChatTargets, readActivePort } from './cdp.mjs';
import { BINDING_NAME, buildApplyScript, buildCapsuleScript, buildProbeScript, buildReloadScript, capsuleBuild, capsuleVersion } from './capsule.mjs';

export class CapsuleInjector {
  constructor({
    log = () => {},
    getUiState = () => null,
    onRequest = async () => ({ ok: false, error: 'no handler' }),
    pollMs = 3000,
    activePortFile = undefined,
    connect = (url) => new CdpClient(url).connect(),
    readPort = readActivePort,
    listTargetsImpl = listTargets,
    expectedVersion = capsuleVersion(),
    expectedBuild = capsuleBuild(),
    now = () => Date.now(),
  } = {}) {
    this.log = log;
    this.getUiState = getUiState;
    this.onRequest = onRequest;
    this.pollMs = pollMs;
    this.activePortFile = activePortFile;
    this.connect = connect;
    this.readPort = readPort;
    this.listTargetsImpl = listTargetsImpl;
    this.expectedVersion = expectedVersion;
    this.expectedBuild = expectedBuild;
    this.now = now;

    this.clients = new Map(); // targetId → {client, pushed, installed, lastErrorAt, lastError}
    this.portCache = null;
    this.timer = null;
    this.running = false;
    this.lastPass = null;
  }

  async start() {
    if (this.running) return this;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.pump();
      } catch (error) {
        this.log('debug', 'injector pass failed', { message: error?.message });
      }
      if (!this.running) return;
      this.timer = setTimeout(loop, this.pollMs);
      this.timer.unref?.();
    };
    await loop();
    return this;
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const [, entry] of this.clients) {
      try {
        entry.client.close();
      } catch {
        // already gone
      }
    }
    this.clients.clear();
  }

  #port() {
    const port = this.readPort(this.activePortFile);
    if (!port) return null;
    this.portCache = port;
    return port;
  }

  /** One pass: discover → attach → install → push. Safe to call from tests. */
  async pump() {
    const port = this.#port();
    if (!port) {
      this.lastPass = { at: this.now(), targets: 0, reason: 'no-dev-port' };
      this.#dropDead();
      return this.lastPass;
    }

    let targets;
    try {
      targets = await this.listTargetsImpl(port.port);
    } catch (error) {
      this.lastPass = { at: this.now(), targets: 0, reason: `list-failed: ${error?.message}` };
      this.#dropDead();
      return this.lastPass;
    }

    const chatTargets = pickChatTargets(targets);
    const seen = new Set();
    for (const target of chatTargets) {
      seen.add(target.id);
      try {
        await this.#ensure(target);
      } catch (error) {
        this.#noteError(target.id, error);
      }
    }
    for (const id of [...this.clients.keys()]) {
      if (!seen.has(id)) this.#drop(id);
    }

    this.lastPass = { at: this.now(), targets: chatTargets.length, reason: 'ok' };
    return this.lastPass;
  }

  #drop(id) {
    const entry = this.clients.get(id);
    if (!entry) return;
    try {
      entry.client.close();
    } catch {
      // ignore
    }
    this.clients.delete(id);
  }

  #dropDead() {
    for (const [id, entry] of [...this.clients]) {
      if (entry.client.closed) this.#drop(id);
    }
  }

  #noteError(id, error) {
    const entry = this.clients.get(id);
    const at = this.now();
    if (entry) {
      if (!entry.lastErrorAt || at - entry.lastErrorAt > 60000) {
        entry.lastErrorAt = at;
        entry.lastError = error?.message ?? String(error);
        this.log('debug', 'capsule inject failed', { targetId: id, message: entry.lastError });
      }
      if (error?.message?.includes('closed') || error?.name === 'CdpError') this.#drop(id);
    }
  }

  async #ensure(target) {
    let entry = this.clients.get(target.id);

    if (entry && entry.client.closed) {
      this.#drop(target.id);
      entry = null;
    }

    if (!entry) {
      const client = await this.connect(target.webSocketDebuggerUrl);
      entry = { client, pushed: null, installed: false, lastErrorAt: null, lastError: null };
      this.clients.set(target.id, entry);

      client.on('Runtime.bindingCalled', (params) => {
        if (params?.name === BINDING_NAME) void this.#onBinding(target.id, params.payload);
      });

      await client.send('Runtime.enable').catch(() => {});
      await client.send('Page.enable').catch(() => {});
      await client.send('Runtime.addBinding', { name: BINDING_NAME });
    }

    const state = this.getUiState();
    const probe = await entry.client.evaluate(buildProbeScript());
    const health = probe?.value ?? null;

    // A plugin upgrade must hot-replace the page capsule. The build hash catches every edit,
    // including a fix that does not change the version string — and a capsule that reports no
    // build at all is by definition older than this asset.
    const stale = Boolean(health?.installed) && Boolean(this.expectedBuild) && health.build !== this.expectedBuild;

    if (!health?.installed || stale) {
      const installed = await entry.client.evaluate(buildCapsuleScript(state));
      if (installed.exception) throw new Error(`capsule install failed: ${installed.exception}`);
      await entry.client
        .send('Page.addScriptToEvaluateOnNewDocument', { source: buildReloadScript(state) })
        .catch(() => {});
      entry.installed = true;
      entry.pushed = JSON.stringify(state);
      this.log('info', stale ? 'capsule upgraded' : 'capsule installed', {
        targetId: target.id,
        from: health?.version ?? null,
        build: this.expectedBuild,
        url: String(target.url).slice(0, 80),
      });
      return;
    }

    entry.installed = true;
    await this.#push(target.id, entry, state);
  }

  async #push(targetId, entry, state) {
    if (!state) return;
    const serialized = JSON.stringify(state);
    if (serialized === entry.pushed) return;
    entry.pushed = serialized;
    const result = await entry.client.evaluate(buildApplyScript({ type: 'state', state }));
    if (result.exception) throw new Error(`capsule update failed: ${result.exception}`);
  }

  /**
   * Push a transient event (e.g. pre-ping / post-ping scroll guard lifecycle) to every attached
   * chat page immediately. Bounded by `timeoutMs` and never throws so a stalled webview can never
   * delay the keep-warm scheduler.
   */
  async broadcast(message, { timeoutMs = 150 } = {}) {
    if (!message || typeof message !== 'object' || !this.clients.size) return { delivered: 0 };
    const script = buildApplyScript(message);
    const live = [...this.clients.values()].filter((entry) => entry.installed && !entry.client.closed);
    if (!live.length) return { delivered: 0 };
    let timer = null;
    try {
      const deliveries = Promise.allSettled(live.map((entry) => entry.client.evaluate(script)));
      const raced = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? await Promise.race([
          deliveries,
          new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); }),
        ])
        : await deliveries;
      if (!Array.isArray(raced)) return { delivered: 0, timedOut: true };
      const delivered = raced.filter((item) => item.status === 'fulfilled' && !item.value?.exception).length;
      return { delivered };
    } catch {
      return { delivered: 0 };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #onBinding(targetId, payload) {
    const entry = this.clients.get(targetId);
    if (!entry) return;

    let message;
    try {
      message = JSON.parse(payload);
    } catch {
      return;
    }

    try {
      if (message.method === 'state') {
        entry.pushed = null;
        await this.#push(targetId, entry, this.getUiState());
        return;
      }
      const result = await this.onRequest(message.method, message.payload ?? {});
      entry.pushed = null;
      await this.#push(targetId, entry, this.getUiState());
      if (result?.ok === false) {
        await entry.client.evaluate(buildApplyScript({ type: 'error', error: result.error ?? 'rejected' }));
      }
    } catch (error) {
      this.#noteError(targetId, error);
    }
  }

  /** Diagnostics for `ember ui` and for the sidecar log. */
  status() {
    return {
      running: this.running,
      port: this.portCache ? { port: this.portCache.port, file: this.portCache.file } : null,
      lastPass: this.lastPass,
      targets: [...this.clients.entries()].map(([id, entry]) => ({
        id,
        installed: entry.installed,
        closed: entry.client.closed,
        lastError: entry.lastError,
      })),
    };
  }

  /** Live probe of every attached page (used by `ember ui --probe`). */
  async probe() {
    const out = [];
    for (const [id, entry] of this.clients) {
      try {
        const result = await entry.client.evaluate(buildProbeScript());
        out.push({ id, ok: true, health: result.value });
      } catch (error) {
        out.push({ id, ok: false, error: error?.message ?? String(error) });
      }
    }
    return out;
  }
}
