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

  /** Enqueue fn for serialized execution. */
  enqueue(fn) {
    this._totalQueued++;
    const p = new Promise((resolve, reject) => this._pending.push({ fn, resolve, reject }));
    this._next();
    return p;
  }

  /** Enqueue with a timeout. */
  enqueueWithTimeout(fn, timeoutMs = 300000) {
    return this.enqueue(() => pTimeout(fn(), timeoutMs));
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
