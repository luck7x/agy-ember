/** Authenticated, data-dir isolated Named Pipe / Unix Socket JSON-RPC channel (`ipc.token` 0o600). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { dataDir } from './paths.mjs';

export function ipcEndpoint(dir = dataDir()) {
  const hash = crypto.createHash('sha1').update(path.resolve(dir)).digest('hex').slice(0, 12);
  return process.platform === 'win32' ? `\\\\.\\pipe\\agy-ember-v5-${hash}` : path.join(os.tmpdir(), `agy-ember-v5-${hash}.sock`);
}

export const ipcTokenPath = (dir = dataDir()) => path.join(dir, 'ipc.token');

export async function startIpcServer({ dir = dataDir(), onMessage } = {}) {
  const endpoint = ipcEndpoint(dir);
  const tokenFile = ipcTokenPath(dir);
  const token = crypto.randomBytes(32).toString('hex');
  if (process.platform !== 'win32') { try { fs.rmSync(endpoint, { force: true }); } catch { /* ignore */ } }
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket); socket.unref?.();
    socket.setTimeout(2500, () => { try { socket.destroy(); } catch { /* ignore */ } });
    socket.once('close', () => sockets.delete(socket));
    let buf = ''; let handled = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > 65536) { socket.destroy(); return; }
      const nl = buf.indexOf('\n'); if (nl < 0) return;
      handled = true;
      let msg; try { msg = JSON.parse(buf.slice(0, nl)); } catch { socket.end('{"ok":false,"error":"bad_json"}\n'); return; }
      if (!msg || typeof msg !== 'object' || msg.token !== token) {
        socket.end('{"ok":false,"error":"unauthorized"}\n');
        return;
      }
      Promise.resolve().then(() => onMessage?.(msg)).then(
        (res) => { try { socket.end(`${JSON.stringify(res ?? { ok: true })}\n`); } catch { /* ignore */ } },
        (err) => { try { socket.end(`${JSON.stringify({ ok: false, error: err?.message ?? 'ipc_error' })}\n`); } catch { /* ignore */ } },
      );
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.once('error', () => resolve({ ok: false, endpoint, close: () => {} }));
    server.listen(endpoint, () => {
      server.unref?.();
      try {
        fs.mkdirSync(dir, { recursive: true });
        const tmp = `${tokenFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, tokenFile);
      } catch { /* best-effort */ }
      resolve({
        ok: true, endpoint, token,
        close: () => {
          for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
          sockets.clear();
          try { server.close(); } catch { /* ignore */ }
          try { if (fs.readFileSync(tokenFile, 'utf8').trim() === token) fs.rmSync(tokenFile, { force: true }); } catch { /* ignore */ }
          if (process.platform !== 'win32') { try { fs.rmSync(endpoint, { force: true }); } catch { /* ignore */ } }
        },
      });
    });
  });
}

export function sendIpcRequest(payload, { dir = dataDir(), timeoutMs = 2500, token = undefined } = {}) {
  let authToken = token;
  if (authToken === undefined) {
    try { authToken = fs.readFileSync(ipcTokenPath(dir), 'utf8').trim(); } catch { authToken = ''; }
  }
  if (!authToken) return Promise.resolve({ ok: false, offline: true, reason: 'no_token' });
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 2500;

  return new Promise((resolve) => {
    let done = false; let connected = false; let buf = '';
    const sock = net.createConnection(ipcEndpoint(dir));
    const finish = (res) => { if (!done) { done = true; clearTimeout(t); try { sock.destroy(); } catch { /* ignore */ } resolve(res); } };
    const t = setTimeout(() => finish({ ok: false, offline: !connected, reason: 'timeout' }), ms);
    sock.setEncoding('utf8');
    sock.once('connect', () => {
      connected = true;
      try { sock.write(`${JSON.stringify({ ...payload, token: authToken })}\n`); }
      catch { finish({ ok: false, offline: false, reason: 'write_failed' }); }
    });
    sock.on('data', (c) => {
      buf += c;
      if (buf.length > 16 * 1024 * 1024) { finish({ ok: false, offline: false, reason: 'reply_too_large' }); return; }
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        try {
          const response = JSON.parse(buf.slice(0, nl));
          if (response?.error === 'unauthorized') finish({ ok: false, offline: false, reason: 'unauthorized', response });
          else finish({ ok: true, offline: false, response });
        } catch { finish({ ok: false, offline: false, reason: 'bad_reply' }); }
      }
    });
    sock.once('error', () => finish({ ok: false, offline: !connected, reason: connected ? 'socket_error' : 'connect_error' }));
    sock.once('close', () => finish({ ok: false, offline: !connected, reason: connected ? 'closed' : 'connect_closed' }));
  });
}