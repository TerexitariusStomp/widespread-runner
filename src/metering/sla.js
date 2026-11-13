// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/SLAEnforcer.js — © LocalChimera contributors
//
// SLAEnforcer — per-request timeout enforcement with breach stats.
// p-timeout dependency replaced by the inline pTimeout helper below;
// Logger replaced by the shared src/log.js helpers.
//
// SLA levels:
//   - standard: 30s timeout (default)
//   - priority: 10s timeout
//   - batch: 120s timeout
//   - custom: caller-specified

import { log, warn, error } from '../log.js';

const TAG = 'SLAEnforcer';

export class TimeoutError extends Error {
  constructor(message = 'operation timed out') {
    super(message);
    this.name = 'TimeoutError';
  }
}

/** Inline p-timeout replacement (~10 lines). */
export function pTimeout(promise, ms, err = null) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(err || new TimeoutError()), ms);
    t.unref?.(); // a pending timeout never keeps the process alive
    Promise.resolve(promise).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

const SLA_LEVELS = {
  standard: 30000,
  priority: 10000,
  batch: 120000,
};

export class SLAEnforcer {
  constructor(config = {}) {
    this.enabled = config.enabled !== false;
    this.defaultTimeout = config.defaultTimeout || SLA_LEVELS.standard;
    this.levels = { ...SLA_LEVELS, ...(config.levels || {}) };
    this._activeTimers = new Map();
    this._stats = {
      totalRequests: 0,
      timeouts: 0,
      avgDurationMs: 0,
      slaBreaches: 0,
    };
  }

  /** Get timeout for a given SLA level. */
  getTimeout(level = 'standard') {
    return this.levels[level] || this.defaultTimeout;
  }

  /**
   * Execute fn with an SLA timeout. Rejects with TimeoutError on breach.
   * @param {string} requestId
   * @param {function} fn - async function to execute
   * @param {object} options - { level, timeoutMs, onTimeout }
   */
  async execute(requestId, fn, options = {}) {
    if (!this.enabled) return fn();

    const timeout = options.timeoutMs || this.getTimeout(options.level);
    this._stats.totalRequests++;
    const startedAt = Date.now();
    this._activeTimers.set(requestId, { startedAt, timeout });

    try {
      const result = await pTimeout(fn(), timeout);
      this._activeTimers.delete(requestId);
      const duration = Date.now() - startedAt;
      this._updateAvgDuration(duration);

      if (duration > timeout * 0.8) {
        warn(TAG, `SLA near-miss for ${requestId}: ${duration}ms / ${timeout}ms`);
      }

      return result;
    } catch (err) {
      this._activeTimers.delete(requestId);
      if (err.name === 'TimeoutError') {
        this._stats.timeouts++;
        this._stats.slaBreaches++;
        const e = new Error(`SLA timeout: request ${requestId} exceeded ${timeout}ms`);
        e.code = 'SLA_TIMEOUT';
        e.requestId = requestId;
        e.timeoutMs = timeout;
        warn(TAG, `SLA timeout for ${requestId} (${timeout}ms)`);
        if (options.onTimeout) {
          try { options.onTimeout(e); } catch (cbErr) { error(TAG, `onTimeout callback error: ${cbErr.message}`); }
        }
        throw e;
      }
      throw err;
    }
  }

  /** Cancel a pending request (without timeout penalty). */
  cancel(requestId) {
    const entry = this._activeTimers.get(requestId);
    if (entry) {
      this._activeTimers.delete(requestId);
      log(TAG, `Cancelled SLA timer for ${requestId}`);
      return true;
    }
    return false;
  }

  getActiveCount() {
    return this._activeTimers.size;
  }

  getActive(requestId) {
    const entry = this._activeTimers.get(requestId);
    if (!entry) return null;
    return {
      requestId,
      elapsed: Date.now() - entry.startedAt,
      timeout: entry.timeout,
      remaining: Math.max(0, entry.timeout - (Date.now() - entry.startedAt)),
    };
  }

  _updateAvgDuration(duration) {
    if (this._stats.avgDurationMs === 0) {
      this._stats.avgDurationMs = duration;
    } else {
      this._stats.avgDurationMs = this._stats.avgDurationMs * 0.9 + duration * 0.1;
    }
  }

  /** Breach-rate stats for metering output. */
  getStats() {
    return {
      enabled: this.enabled,
      activeRequests: this._activeTimers.size,
      totalRequests: this._stats.totalRequests,
      timeouts: this._stats.timeouts,
      avgDurationMs: Math.round(this._stats.avgDurationMs),
      slaBreaches: this._stats.slaBreaches,
      timeoutRate: this._stats.totalRequests > 0
        ? Math.round((this._stats.timeouts / this._stats.totalRequests) * 100) / 100
        : 0,
      levels: this.levels,
    };
  }
}
