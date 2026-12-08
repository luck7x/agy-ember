/** Minimal levelled logger. Everything goes to stderr so stdout stays clean for hooks and CLIs. */

const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

function threshold() {
  const explicit = process.env.EMBER_LOG_LEVEL;
  if (explicit && explicit in LEVELS) return LEVELS[explicit];
  return process.env.EMBER_DEBUG ? LEVELS.debug : LEVELS.info;
}

function emit(level, scope, message, extra) {
  if (LEVELS[level] > threshold()) return;
  const stamp = new Date().toISOString();
  const tail = extra === undefined ? '' : ` ${safeJson(extra)}`;
  process.stderr.write(`${stamp} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${tail}\n`);
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(scope = 'ember') {
  return {
    error: (message, extra) => emit('error', scope, message, extra),
    warn: (message, extra) => emit('warn', scope, message, extra),
    info: (message, extra) => emit('info', scope, message, extra),
    debug: (message, extra) => emit('debug', scope, message, extra),
  };
}

export const log = createLogger('ember');
