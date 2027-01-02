/** Small shared helpers. No dependencies, no state. */

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });
export const iso = (now) => new Date(now).toISOString();
export const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  const abs = Math.abs(ms);
  if (abs < 1000) return `${Math.round(ms)}ms`;
  if (abs < 60000) return `${(ms / 1000).toFixed(0)}s`;
  return abs < 3600000 ? `${(ms / 60000).toFixed(1)}m` : `${(ms / 3600000).toFixed(1)}h`;
}

export function truncate(text, max = 80) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export async function pollUntil(probe, { timeoutMs = 60000, intervalMs = 2000, now = () => Date.now(), sleepImpl = sleep } = {}) {
  const deadline = now() + timeoutMs;
  let attempts = 0; let last = null;
  while (now() < deadline) {
    attempts += 1;
    last = await probe(attempts);
    if (last) return { ok: true, value: last, attempts };
    await sleepImpl(intervalMs);
  }
  return { ok: false, value: last, attempts };
}

export function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(num) ? num : null;
}
