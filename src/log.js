// log.js — tiny leveled logger shared across the runner.
// Replaces LocalChimera's Logger class (sdk/src/core/Logger.js).
// Level via WIDESPREAD_LOG_LEVEL (debug|info|warn|error), default info.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const THRESHOLD = LEVELS[process.env.WIDESPREAD_LOG_LEVEL] ?? LEVELS.info;

const ts = () => new Date().toISOString().slice(11, 23);

export function log(tag, ...args) {
  if (THRESHOLD <= LEVELS.info) console.log(`[${ts()}] [${tag}]`, ...args);
}
export function debug(tag, ...args) {
  if (THRESHOLD <= LEVELS.debug) console.debug(`[${ts()}] [${tag}]`, ...args);
}
export function warn(tag, ...args) {
  if (THRESHOLD <= LEVELS.warn) console.warn(`[${ts()}] [${tag}]`, ...args);
}
export function error(tag, ...args) {
  if (THRESHOLD <= LEVELS.error) console.error(`[${ts()}] [${tag}]`, ...args);
}
