// provider.js — qvac-local as a registry-shaped provider (taskType 402).
// Wraps the headless inference layer + proof-of-inference so the
// volunteer loop and meter can treat local inference like any other
// metered resource.

import { QVACInferenceLayer } from './inference_layer.js';
import { InferenceQueue } from './inference_queue.js';
import { ProofOfInference } from './proof_of_inference.js';
import { TokenMeter } from './token_meter.js';
import { ModelRegistry } from './model_registry.js';

export async function createQvacProvider(config = {}) {
  const queue = new InferenceQueue({ maxConcurrent: 1 });
  const poi = await new ProofOfInference(config).init();
  const meter = new TokenMeter(config);
  const registry = new ModelRegistry(config);
  const layer = new QVACInferenceLayer(config);
  layer.setQueue(queue);
  layer.setProofOfInference(poi);
  layer.setTokenMeter(meter);

  const provider = {
    name: 'qvac-local',
    taskType: 402,
    resourceKind: 'inference',
    layer,
    registry,
    running: false,

    async init() { await layer.initialize(); },

    async start() {
      await layer.start();
      this.running = layer.isRunning;
      return {
        success: true,
        provider: 'qvac-local',
        engineOnline: layer.llm.available !== false,
        offlineReason: layer.llm.offlineReason || null,
      };
    },

    async stop() {
      await layer.stop();
      this.running = false;
      return { success: true, provider: 'qvac-local' };
    },

    async infer(request) {
      return layer.handleInferenceRequest(request);
    },

    offerSpec() {
      return { kind: 'inference', unit: 'tokens' };
    },

    async serve(op, params = {}) {
      if (op === 'infer') {
        const out = await this.infer({
          id: params.id || `sess-${Date.now()}`,
          prompt: params.prompt || params.messages?.at(-1)?.content || '',
          maxTokens: params.max_tokens || params.maxTokens,
        });
        const tokens = out?.usage?.total_tokens ?? out?.total_tokens ?? 0;
        return {
          result: out,
          units: { ...(tokens ? { tokens } : {}), requests: 1 },
          upstream_refs: out?.receipt_id ? [`qvac:${out.receipt_id}`] : [],
        };
      }
      throw new Error(`serve('${op}') unsupported`);
    },

    /** PoI receipt count + engine liveness — no fabricated tokens. */
    async metrics() {
      // Probe engine availability once (cached) — absent dep → offline.
      await layer.llm._loadEngine();
      const st = layer.getStatus();
      if (st.llm.available === false || !this.running) {
        const reason = st.llm.available === false
          ? `engine offline: ${st.llm.offlineReason}`
          : 'provider not running';
        return { ok: false, error: reason };
      }
      return {
        ok: true,
        units: {
          inferences: st.proofOfInference?.receiptCount || 0,
          output_tokens: st.tokenMeter?.outputTokens || 0,
        },
        upstream_refs: [],
        window_secs: 0,
        note: 'inference metered per-request via PoI receipts',
      };
    },

    status() {
      const st = layer.getStatus();
      return {
        provider: 'qvac-local',
        running: this.running,
        engine: st.llm,
        queue: st.queue,
        proofOfInference: st.proofOfInference,
        resources: 'local LLM inference (wllama/gguf)',
      };
    },
  };

  return provider;
}
