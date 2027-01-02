/** Minimal levelled logger. Everything goes to stderr so stdout stays clean for hooks and CLIs. */
const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
const safeJson = (v) => { try { return JSON.stringify(v); } catch { return String(v); } };
function threshold() {
  const explicit = process.env.EMBER_LOG_LEVEL;
  return explicit && explicit in LEVELS ? LEVELS[explicit] : (process.env.EMBER_DEBUG ? LEVELS.debug : LEVELS.info);
}
function emit(level, scope, message, extra) {
  if (LEVELS[level] > threshold()) return;
  process.stderr.write(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${extra === undefined ? '' : ` ${safeJson(extra)}`}\n`);
}
export const createLogger = (scope = 'ember') => ({
  error: (m, e) => emit('error', scope, m, e), warn: (m, e) => emit('warn', scope, m, e),
  info: (m, e) => emit('info', scope, m, e), debug: (m, e) => emit('debug', scope, m, e),
});
export const log = createLogger('ember');
