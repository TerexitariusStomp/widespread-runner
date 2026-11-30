// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/QVACInferenceLayer.js — © LocalChimera contributors
//
// QVACInferenceLayer — headless inference backend.
// Source ran @mlc-ai/web-llm in a webview; this port is Node-headless and
// delegates generation to LocalLLM (wllama, optional dep). Queue, token
// metering, and proof-of-inference wiring are preserved. When the engine
// is absent the layer reports offline honestly — no fabricated output.

import { log, warn, error } from '../log.js';
import { LocalLLM } from './local_llm.js';

const TAG = 'QVACInference';

export class QVACInferenceLayer {
  constructor(config = {}) {
    this.config = config;
    this.activeRequests = new Map();
    this.lastActivity = Date.now();
    this.isRunning = false;
    this.llm = new LocalLLM(config.qvac || {});
    this._queue = null;
    this._proofOfInference = null;
    this._tokenMeter = null;
    this._activityTimer = null;
  }

  setQueue(queue) { this._queue = queue; }
  setProofOfInference(poi) { this._proofOfInference = poi; }
  setTokenMeter(meter) { this._tokenMeter = meter; }

  async initialize() {
    log(TAG, 'initializing qvac inference layer (headless/wllama)');
  }

  async start() {
    this.isRunning = true;
    await this.llm.start(); // honest: fails → llm.offlineReason set
    this.lastActivity = Date.now();
  }

  async stop() {
    this.isRunning = false;
    this.activeRequests.clear();
    await this.llm.stop();
    if (this._activityTimer) { clearInterval(this._activityTimer); this._activityTimer = null; }
  }

  async handleInferenceRequest(request) {
    if (!this.isRunning) throw new Error('Inference layer not running');
    const maxConcurrent = this.config?.qvac?.maxConcurrent || 4;
    if (this.activeRequests.size >= maxConcurrent) {
      throw new Error('Max concurrent requests reached');
    }

    this.lastActivity = Date.now();
    const requestId = request.id || Math.random().toString(36).substring(7);
    this.activeRequests.set(requestId, { start: Date.now() });
    log(TAG, `inference request ${requestId} from ${request.source || 'unknown'}`);

    // Token meter: check spend cap before running inference
    if (this._tokenMeter) {
      const meterResult = this._tokenMeter.meter(request.source || requestId, { promptTokens: 0 });
      if (!meterResult.allowed) {
        warn(TAG, `inference blocked by token meter: ${meterResult.reason}`);
        this.activeRequests.delete(requestId);
        return {
          requestId, model: this.llm.model || 'none', output: '', latency: 0,
          source: request.source, success: false, error: meterResult.reason, blocked: true,
        };
      }
    }

    const runInference = () => this._executeInference(request, requestId);
    let result;
    try {
      // prefix-affinity: juror calls sharing a system/spec prefix queue
      // adjacent so the same KV slot serves them (the ~4x judge-cost cut)
      result = this._queue
        ? await this._queue.enqueueWithTimeout(runInference, this.config?.timeout || 300000,
            { prefixKey: request.prefixKey || request.systemPrompt?.slice(0, 64) })
        : await runInference();
    } finally {
      this.activeRequests.delete(requestId);
    }

    // Proof-of-inference receipt on real output only.
    if (this._proofOfInference && result?.success && !result.fallback) {
      result.receipt = await this._proofOfInference.generateReceipt({
        prompt: request.prompt || request.input || '',
        output: result.output || '',
        modelId: result.model || 'unknown',
        routeId: requestId,
        durationMs: result.latency || 0,
        tokensGenerated: result.tokensGenerated || 0,
        backend: this.llm.getStatus?.().backend || 'unknown',
        toks: result.tokensPerSec || 0,
      });
    }

    if (this._tokenMeter && result?.success) {
      this._tokenMeter.meter(request.source || requestId, {
        completionTokens: result.tokensGenerated || 0,
        model: result.model || null,
      });
    }

    return result;
  }

  async _executeInference(request, requestId) {
    const started = this.activeRequests.get(requestId)?.start || Date.now();
    try {
      const prompt = request.systemPrompt
        ? `${request.systemPrompt}\n\n${request.prompt || request.input || ''}`
        : (request.prompt || request.input || JSON.stringify(request));
      const genStart = Date.now();
      const output = await this.llm.generate(prompt, {
        maxTokens: request.maxTokens || 512,
        temperature: request.temperature ?? 0.7,
      });
      const latency = Date.now() - started;
      const tokensGenerated = output ? Math.ceil(output.length / 4) : 0;
      return {
        requestId,
        model: this.llm.model || 'local',
        output: String(output).trim(),
        latency,
        ttftMs: Date.now() - genStart,
        tokensGenerated,
        tokensPerSec: tokensGenerated && latency ? +(tokensGenerated / (latency / 1000)).toFixed(1) : 0,
        source: request.source,
        success: true,
      };
    } catch (e) {
      // Honest failure — offline engine yields an error result, not fake text.
      error(TAG, `inference ${requestId} failed: ${e.message}`);
      return {
        requestId,
        model: this.llm.model || 'none',
        output: '',
        latency: Date.now() - started,
        source: request.source,
        success: false,
        error: e.message,
        offline: this.llm.available === false,
      };
    }
  }

  isIdle() {
    const idleTime = Date.now() - this.lastActivity;
    const idleTimeout = this.config?.idleTimeout || 300000;
    return idleTime > idleTimeout && this.activeRequests.size === 0;
  }

  getStatus() {
    return {
      running: this.isRunning,
      activeRequests: this.activeRequests.size,
      maxConcurrent: this.config?.qvac?.maxConcurrent || 4,
      idle: this.isIdle(),
      llm: this.llm.getStatus(),
      queue: this._queue?.getStats() || null,
      proofOfInference: this._proofOfInference?.getStatus() || null,
      tokenMeter: this._tokenMeter?.getStatus() || null,
    };
  }
}
