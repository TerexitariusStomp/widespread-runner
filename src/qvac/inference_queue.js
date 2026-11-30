// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/InferenceQueue.js — © LocalChimera contributors
//
// InferenceQueue — serializes inference requests through a promise chain.
// p-queue/p-timeout deps replaced with the inline implementations below —
// a single loaded model can only run one completion at a time anyway.

import { warn } from '../log.js';
import { pTimeout, TimeoutError } from '../metering/sla.js';

const TAG = 'InferenceQueue';

export class InferenceQueue {
  constructor(config = {}) {
    this.maxConcurrent = config.maxConcurrent || 1;
    this._active = 0;
    this._pending = [];
    this._totalQueued = 0;
    this._totalCompleted = 0;
  }

  _next() {
    if (this._active >= this.maxConcurrent || !this._pending.length) return;
    this._active++;
    const { fn, resolve, reject } = this._pending.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        this._active--;
        this._totalCompleted++;
        this._next();
      });
  }

  /** Enqueue fn for serialized execution. `opts.prefixKey` inserts the
   * task adjacent to pending tasks sharing the prefix — same-spec juror
   * calls then run back-to-back on one KV slot instead of thrashing it. */
  enqueue(fn, opts = {}) {
    this._totalQueued++;
    const p = new Promise((resolve, reject) => {
      const item = { fn, resolve, reject, prefixKey: opts.prefixKey || null };
      if (item.prefixKey) {
        // insert after the last pending item with the same prefixKey
        let at = -1;
        for (let i = this._pending.length - 1; i >= 0; i--) {
          if (this._pending[i].prefixKey === item.prefixKey) { at = i + 1; break; }
        }
        if (at >= 0) { this._pending.splice(at, 0, item); return; }
      }
      this._pending.push(item);
    });
    this._next();
    return p;
  }

  /** Enqueue with a timeout. */
  enqueueWithTimeout(fn, timeoutMs = 300000, opts = {}) {
    return this.enqueue(() => pTimeout(fn(), timeoutMs), opts);
  }

  /** CacheFuse (arXiv 2610.16165): training-free KV handoff between
   * same-family models. The interpolation itself lives receiver-side —
   * what we expose is the slot-state artifact NativeLLM can export.
   * Returns null honestly when no backend can export state. */
  async kvHandoff(engine) {
    return engine?.exportKvState?.() ?? null;
  }

  getStats() {
    return {
      activeCount: this._active,
      currentDepth: this._pending.length,
      totalQueued: this._totalQueued,
      totalCompleted: this._totalCompleted,
      maxConcurrent: this.maxConcurrent,
    };
  }

  reset() {
    const drained = this._pending.splice(0);
    for (const { reject } of drained) reject(new Error('queue reset'));
    warn(TAG, `reset: drained ${drained.length} pending`);
  }
}

export { TimeoutError };
