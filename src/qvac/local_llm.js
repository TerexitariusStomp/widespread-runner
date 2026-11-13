// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/LocalLLM.js — © LocalChimera contributors
//
// LocalLLM — headless local model runner via wllama (llama.cpp WASM).
// The source used @huggingface/transformers; Widespread uses
// @wllama/wllama, an optionalDependency lazily imported here — when it
// (or a model) is absent the runner reports offline honestly instead of
// faking output.

import { log, warn } from '../log.js';

const TAG = 'LocalLLM';

export class LocalLLM {
  constructor(config = {}) {
    this.config = config;
    // A model spec: HF "repo/file" pair or a direct URL to a .gguf.
    this.model = config.model || process.env.WIDESPREAD_QVAC_MODEL || '';
    this.modelFile = config.modelFile || process.env.WIDESPREAD_QVAC_MODEL_FILE || '';
    this.wllama = null;
    this.available = null; // null = not yet checked
    this.started = false;
    this.offlineReason = null;
  }

  /** Lazy-load the optional wllama dep. Honest false when absent. */
  async _loadEngine() {
    if (this.wllama) return true;
    let mod;
    try {
      mod = await import('@wllama/wllama');
    } catch (e) {
      this.offlineReason = '@wllama/wllama not installed (optional dep)';
      this.available = false;
      return false;
    }
    try {
      const { Wllama } = mod;
      const cfg = mod.WASM_CONFIG?.paths || mod.WASM_CONFIG || {};
      this.wllama = new Wllama(cfg);
      this.available = true;
      return true;
    } catch (e) {
      this.offlineReason = `wllama init failed: ${e.message}`;
      this.available = false;
      return false;
    }
  }

  async initialize() {
    if (!(await this._loadEngine())) {
      throw new Error(`local inference unavailable: ${this.offlineReason}`);
    }
    if (!this.model) {
      this.offlineReason = 'no model configured (WIDESPREAD_QVAC_MODEL)';
      throw new Error(`local inference unavailable: ${this.offlineReason}`);
    }
    // Model spec "owner/repo::file.gguf" → HF; otherwise treat as URL.
    if (this.model.includes('::')) {
      const [repo, file] = this.model.split('::');
      await this.wllama.loadModelFromHF(repo, file);
    } else if (this.model.startsWith('http')) {
      await this.wllama.loadModelFromUrl(this.model);
    } else {
      const { readFile } = await import('node:fs/promises');
      const buf = await readFile(this.model);
      await this.wllama.loadModel([new Uint8Array(buf)]);
    }
    log(TAG, `model loaded: ${this.model}`);
  }

  async start() {
    if (!this.wllama) {
      try {
        await this.initialize();
      } catch (e) {
        warn(TAG, e.message);
        this.started = false;
        return;
      }
    }
    this.started = true;
  }

  async stop() {
    this.started = false;
    if (this.wllama) {
      try { await this.wllama.exit(); } catch {}
      this.wllama = null;
    }
  }

  /** Run a completion. Throws honestly when the engine is offline. */
  async generate(prompt, options = {}) {
    if (!this.wllama || !this.started) {
      throw new Error(`local inference offline: ${this.offlineReason || 'engine not started'}`);
    }
    const text = await this.wllama.createCompletion(prompt, {
      nPredict: options.maxTokens || 256,
      sampling: {
        temp: options.temperature ?? 0.7,
        top_k: 40,
        top_p: 0.9,
      },
    });
    return typeof text === 'string' ? text : text?.text || '';
  }

  getStatus() {
    return {
      started: this.started,
      available: this.available,
      offlineReason: this.available === false ? this.offlineReason : null,
      model: this.model || null,
    };
  }
}
