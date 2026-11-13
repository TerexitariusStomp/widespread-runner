// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/ModelRegistry.js — © LocalChimera contributors
//
// ModelRegistry — tracks available local models with load metadata.
// @huggingface/hub is lazily imported inside discoverFromHub() and the
// method fails honestly (returns []) when the dep is absent.

import { log, warn } from '../log.js';

const TAG = 'ModelRegistry';

export class ModelRegistry {
  constructor(config = {}) {
    this._models = new Map();
    this._defaultModel = null;
    this.enabled = config.enabled !== false;
  }

  register({ name, type = 'llm', contextLength = 4096, quantization = 'q4_0', modelConst = null, metadata = {} }) {
    if (!name) throw new Error('Model name required');
    const entry = {
      name, type, contextLength, quantization, modelConst,
      loaded: false, lastUsed: null, loadCount: 0,
      avgInferenceMs: 0, totalInferences: 0,
      status: 'available', metadata, registeredAt: Date.now(),
    };
    this._models.set(name, entry);
    if (!this._defaultModel) this._defaultModel = name;
    log(TAG, `registered model: ${name} (${type}, ${contextLength} ctx, ${quantization})`);
    return entry;
  }

  unregister(name) {
    const deleted = this._models.delete(name);
    if (this._defaultModel === name) {
      this._defaultModel = this._models.keys().next().value || null;
    }
    return deleted;
  }

  get(name) { return this._models.get(name) || null; }
  list() { return Array.from(this._models.values()); }
  listByType(type) { return this.list().filter((m) => m.type === type); }
  getDefault() { return this._defaultModel; }

  setDefault(name) {
    if (!this._models.has(name)) throw new Error(`Model ${name} not registered`);
    this._defaultModel = name;
  }

  markLoaded(name) {
    const entry = this._models.get(name);
    if (entry) {
      entry.loaded = true;
      entry.loadCount++;
      entry.lastUsed = Date.now();
      entry.status = 'loaded';
    }
  }

  markUnloaded(name) {
    const entry = this._models.get(name);
    if (entry) {
      entry.loaded = false;
      entry.status = 'available';
    }
  }

  recordInference(name, durationMs) {
    const entry = this._models.get(name);
    if (entry) {
      entry.totalInferences++;
      entry.lastUsed = Date.now();
      entry.avgInferenceMs = entry.avgInferenceMs === 0
        ? durationMs
        : entry.avgInferenceMs * 0.8 + durationMs * 0.2;
    }
  }

  getManifestModels() {
    return this.list().map((m) => ({
      name: m.name,
      type: m.type,
      contextLength: m.contextLength,
      quantization: m.quantization,
      avgLatencyMs: Math.round(m.avgInferenceMs),
      loaded: m.loaded,
    }));
  }

  findBestModel(type = 'llm') {
    const candidates = this.listByType(type);
    if (candidates.length === 0) return null;
    const loaded = candidates.filter((m) => m.loaded);
    if (loaded.length > 0) {
      return loaded.sort((a, b) => a.avgInferenceMs - b.avgInferenceMs)[0];
    }
    return candidates.sort((a, b) => a.avgInferenceMs - b.avgInferenceMs)[0];
  }

  getStats() {
    const models = this.list();
    return {
      totalModels: models.length,
      loadedModels: models.filter((m) => m.loaded).length,
      byType: models.reduce((acc, m) => {
        acc[m.type] = (acc[m.type] || 0) + 1;
        return acc;
      }, {}),
      defaultModel: this._defaultModel,
    };
  }

  /**
   * Discover models from HuggingFace Hub. Honest failure when
   * @huggingface/hub isn't installed.
   */
  async discoverFromHub(task = 'text-generation', limit = 20) {
    let listModels;
    try {
      ({ listModels } = await import('@huggingface/hub'));
    } catch {
      warn(TAG, '@huggingface/hub not installed — hub discovery unavailable');
      return [];
    }
    try {
      const models = [];
      for await (const model of listModels({ search: { task }, limit })) {
        this.register({
          name: model.name,
          type: task === 'text-generation' ? 'llm' : task === 'embedding' ? 'embedding' : 'stt',
          contextLength: 4096,
          quantization: 'q4_0',
          metadata: { hubId: model.id, downloads: model.downloads, likes: model.likes },
        });
        models.push(model.name);
      }
      return models;
    } catch (e) {
      warn(TAG, `hub discovery failed: ${e.message}`);
      return [];
    }
  }
}
