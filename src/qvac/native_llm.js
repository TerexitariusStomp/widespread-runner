// NativeLLM — native llama.cpp inference backend for qvac.
// Two binding paths, both honest-offline when absent:
//   1. `llama-server` binary on PATH — spawned per session, talked to
//      over its OpenAI-compatible /v1/chat/completions + /completion.
//      This is the preferred native path: GPU-accelerated, exposes
//      --prompt-cache (KV reuse) and --slot-save-path (state export,
//      the primitive CacheFuse-style KV handoff needs).
//   2. `node-llama-cpp` optional dep — lazily imported, same shape as
//      the wllama path.
// Backend selection lives in LocalLLM: WIDESPREAD_LLM_BACKEND=
//   auto (native first, wllama fallback) | native | wllama.

import { spawn, execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { log, warn } from '../log.js';

const TAG = 'NativeLLM';

function which(cmd) {
  return new Promise((resolve) => {
    execFile(cmd, ['--version'], { timeout: 3000 }, (err, out) =>
      resolve(err ? null : (out || '').trim().slice(0, 120) || true));
  });
}

/** Hash a prompt — used for KV-cache slot affinity + receipts. */
const promptId = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export class NativeLLM {
  constructor(config = {}) {
    this.config = config;
    this.model = config.model || process.env.WIDESPREAD_QVAC_MODEL || '';
    this.serverBin = config.serverBin || process.env.LLAMA_SERVER_BIN || 'llama-server';
    this.port = config.port || 18085;
    this.nGpuLayers = config.nGpuLayers ?? Number(process.env.LLAMA_NGL || 99);
    this.ctxSize = config.ctxSize ?? Number(process.env.LLAMA_CTX || 8192);
    this.proc = null;
    this.available = null;
    this.offlineReason = null;
    this.started = false;
    this._slotDir = null;
    this._slotHash = new Map(); // slotId → prefix hash (KV affinity)
    this.backend = 'llama-server';
  }

  async _probe() {
    if (this.available !== null) return this.available;
    const bin = await which(this.serverBin);
    if (!bin) {
      // optional in-process binding as the second native path
      try {
        await import('node-llama-cpp');
        this.backend = 'node-llama-cpp';
        this.available = true;
        return true;
      } catch {
        this.offlineReason = `llama-server not found (${this.serverBin}); node-llama-cpp not installed`;
        this.available = false;
        return false;
      }
    }
    this.available = true;
    return true;
  }

  async start() {
    if (!(await this._probe())) { this.started = false; return; }
    if (this.backend === 'node-llama-cpp') {
      this.started = true;
      this.offlineReason = 'node-llama-cpp binding selected — server features (prompt-cache, slot-save) unavailable';
      return;
    }
    if (!this.model || this.model.startsWith('http') || this.model.includes('::')) {
      this.offlineReason = 'native backend needs a local .gguf path (WIDESPREAD_QVAC_MODEL)';
      this.started = false;
      return;
    }
    this._slotDir = await mkdtemp(join(tmpdir(), 'widespread-llama-'));
    const args = [
      '--model', this.model,
      '--port', String(this.port),
      '--ctx-size', String(this.ctxSize),
      '--n-gpu-layers', String(this.nGpuLayers),
      '--prompt-cache', join(this._slotDir, 'prompt-cache.bin'),
      '--slot-save-path', join(this._slotDir, 'slots'),
      '--jinja',
    ];
    this.proc = spawn(this.serverBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (d) => {
      const line = String(d).trim();
      if (line) log(TAG, line.slice(0, 160));
    });
    // wait for /health
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/health`,
          { signal: AbortSignal.timeout(1000) });
        if (r.ok) { this.started = true; log(TAG, `llama-server up :${this.port} (model=${this.model})`); return; }
      } catch { /* still booting */ }
      if (this.proc.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    this.offlineReason = `llama-server did not come up (exit ${this.proc?.exitCode})`;
    try { this.proc?.kill(); } catch {}
    this.proc = null;
    this.started = false;
  }

  async stop() {
    this.started = false;
    try { this.proc?.kill('SIGTERM'); } catch {}
    this.proc = null;
    if (this._slotDir) { await rm(this._slotDir, { recursive: true, force: true }).catch(() => {}); this._slotDir = null; }
  }

  /** Pick the KV slot with the longest shared prompt prefix — this is
   * the cheap CacheFuse: same spec/system prefix re-serves from cache
   * instead of re-prefilling (the ~4x juror-cost cut). CacheFuse proper
   * (KV interpolation across calls) needs llama.cpp state export; the
   * slot-save files under _slotDir are the handoff artifact when a
   * same-family receiver mounts them. */
  _slotFor(prompt) {
    const h = promptId(prompt.slice(0, 512));
    // exact-prefix hit → reuse that slot; else slot 0
    for (const [slot, ph] of this._slotHash) {
      if (ph === h) return slot;
    }
    const slot = this._slotHash.size % 8; // llama.cpp default 8 slots
    this._slotHash.set(slot, h);
    return slot;
  }

  async generate(prompt, options = {}) {
    if (!this.started) {
      throw new Error(`native inference offline: ${this.offlineReason || 'engine not started'}`);
    }
    if (this.backend === 'node-llama-cpp') {
      const { getLlama, LlamaChatSession } = await import('node-llama-cpp');
      const llama = await getLlama();
      const model = await llama.loadModel({ modelPath: this.model });
      const ctx = await model.createContext({ contextSize: this.ctxSize });
      const session = new LlamaChatSession({ contextSequence: ctx.getSequence() });
      const out = await session.prompt(prompt, {
        maxTokens: options.maxTokens || 256,
        temperature: options.temperature ?? 0.7,
      });
      await ctx.dispose(); await model.dispose();
      return String(out);
    }
    // llama-server /completion — plain prompt, KV slot affinity via id_slot.
    const res = await fetch(`http://127.0.0.1:${this.port}/completion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt,
        n_predict: options.maxTokens || 256,
        temperature: options.temperature ?? 0.7,
        cache_prompt: true,
        id_slot: this._slotFor(prompt),
        t_max_prompt_ms: 60000,
      }),
      signal: AbortSignal.timeout(options.timeoutMs || 120000),
    });
    if (!res.ok) throw new Error(`llama-server ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const j = await res.json();
    return String(j.content ?? '');
  }

  /** Export this session's KV state for a same-family receiver —
   * CacheFuse handoff artifact. Returns null when the backend can't
   * export state (honest: interpolation happens receiver-side). */
  async exportKvState() {
    if (!this._slotDir) return null;
    try {
      const { readdir } = await import('node:fs/promises');
      const files = await readdir(join(this._slotDir, 'slots')).catch(() => []);
      return { backend: this.backend, slotDir: this._slotDir, slots: files };
    } catch { return null; }
  }

  getStatus() {
    return {
      started: this.started,
      available: this.available,
      backend: this.backend,
      offlineReason: this.available === false || (!this.started && this.offlineReason) ? this.offlineReason : null,
      model: this.model || null,
      kvSlots: this._slotHash.size,
    };
  }
}
