/**
 * Thin Connect (HTTP/JSON) client for the Antigravity language server.
 *
 * Verified wire contract (LS 2.38.0):
 *   POST http://<host>/exa.language_server_pb.LanguageServerService/<Method>
 *   content-type: application/json
 *   connect-protocol-version: 1
 *   x-codeium-csrf-token: <token>          # `x-antigravity-csrf-token` is accepted too
 *   → 200 JSON, or a Connect error body `{code, message}` with 4xx/5xx
 *
 * Only the six methods ember needs are wrapped. Everything else stays out of the
 * codebase on purpose: fewer methods, smaller blast radius.
 */

import { discoverEndpoint, describeEndpoint } from './discovery.mjs';

export const SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/';
export const TRAJECTORY_VERBOSITY = { UNSPECIFIED: 0, DEBUG: 1, PROD_UI: 2, FULL: 3 };

export class LsError extends Error {
  constructor(message, { method, status = null, code = null, body = null } = {}) {
    super(message);
    this.name = 'LsError';
    this.method = method;
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function classifyError(error) {
  if (!(error instanceof LsError)) {
    return error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network';
  }
  if (error.status === null || error.status === undefined) return 'network';
  if (error.status === 401 || error.status === 403) return 'auth';
  if (error.status === 404 || error.code === 'not_found') return 'not_found';
  if (error.status === 429) return 'rate_limited';
  if (error.status >= 500) return 'server';
  return 'request';
}

export class LsClient {
  constructor({
    address,
    token,
    timeoutMs = 15000,
    fetchImpl = globalThis.fetch,
    userAgent = 'agy-ember',
  } = {}) {
    if (!address) throw new Error('LsClient requires an address');
    if (!token) throw new Error('LsClient requires a csrf token');
    this.address = address;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.userAgent = userAgent;
    this.baseUrl = `http://${address}${SERVICE_PATH}`;
  }

  url(method) {
    return this.baseUrl + method;
  }

  async rpc(method, body = {}, { timeoutMs = this.timeoutMs } = {}) {
    let response;
    try {
      response = await this.fetchImpl(this.url(method), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          'x-codeium-csrf-token': this.token,
          'user-agent': this.userAgent,
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new LsError(`${method}: ${error?.message ?? 'request failed'}`, { method });
    }

    const text = await response.text();
    if (!response.ok) {
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const detail = parsed?.message ?? text.slice(0, 200);
      throw new LsError(`${method}: HTTP ${response.status} ${detail}`, {
        method,
        status: response.status,
        code: parsed?.code ?? null,
        body: parsed ?? text.slice(0, 2000),
      });
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new LsError(`${method}: response was not JSON`, { method, body: text.slice(0, 200) });
    }
  }

  // --- reads -------------------------------------------------------------

  getUserStatus() {
    return this.rpc('GetUserStatus', {});
  }

  getUserQuotaSummary() {
    return this.rpc('RetrieveUserQuotaSummary', {});
  }

  /**
   * Read-only CloudCode upstream connectivity & tier handshake probe.
   * With `forceRefresh: true`, the Language Server executes a live `v1internal:loadCodeAssist`
   * request through its own Go HTTP client, proxy/TUN tunnel, TLS pool, and OAuth token —
   * spending zero tokens and zero quota without mutating any conversation trajectory.
   */
  getLoadCodeAssist({ forceRefresh = false } = {}, { timeoutMs = 8000 } = {}) {
    return this.rpc('GetLoadCodeAssist', { forceRefresh: Boolean(forceRefresh) }, { timeoutMs });
  }

  getAllCascadeTrajectories() {
    return this.rpc('GetAllCascadeTrajectories', {});
  }

  getCascadeTrajectory(cascadeId, { verbosity = TRAJECTORY_VERBOSITY.PROD_UI } = {}) {
    return this.rpc('GetCascadeTrajectory', { cascadeId, trajectoryVerbosity: verbosity });
  }

  /** Tail-only read: `{steps: [...]}`. The cheapest way to learn a new step's usage. */
  getTrajectorySteps(cascadeId, stepOffset = 0, { verbosity = TRAJECTORY_VERBOSITY.PROD_UI } = {}) {
    return this.rpc('GetCascadeTrajectorySteps', {
      cascadeId,
      trajectoryVerbosity: verbosity,
      stepOffset: Math.max(0, Math.round(stepOffset)),
    });
  }

  getGeneratorMetadata(cascadeId, generatorMetadataOffset = 0) {
    return this.rpc('GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId,
      generatorMetadataOffset: Math.max(0, Math.round(generatorMetadataOffset)),
    });
  }

  /** Works without any cascade config (verified 200 on a real conversation). */
  getSlashCommands(cascadeId) {
    return this.rpc('GetSlashCommands', { cascadeId });
  }

  // --- writes ------------------------------------------------------------

  sendUserCascadeMessage(body) {
    return this.rpc('SendUserCascadeMessage', body, { timeoutMs: 30000 });
  }

  revertToCascadeStep(body) {
    return this.rpc('RevertToCascadeStep', body, { timeoutMs: 30000 });
  }

  /**
   * Stop an active foreground LLM invocation / retry loop without killing background tasks.
   * Used when an Ember keep-warm ping hits a transient network retry storm (`ERROR_EFFECT_RETRY_TRANSIENT`)
   * so the 7-minute 8-attempt backoff loop is aborted before `RevertToCascadeStep` cleans the tail.
   */
  cancelCascadeInvocation({ cascadeId, killBackgroundTasks = false } = {}, { timeoutMs = 10000 } = {}) {
    const body = killBackgroundTasks ? { cascadeId, killBackgroundTasks: true } : { cascadeId };
    return this.rpc('CancelCascadeInvocation', body, { timeoutMs });
  }
}

export function connect({ env = process.env, dir, isAlive, fetchImpl, timeoutMs } = {}) {
  const endpoint = discoverEndpoint({ env, dir, isAlive });
  const client = new LsClient({ address: endpoint.address, token: endpoint.token, fetchImpl, timeoutMs });
  client.endpoint = endpoint;
  client.describe = () => describeEndpoint(endpoint);
  return client;
}
