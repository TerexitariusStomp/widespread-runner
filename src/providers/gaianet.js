// gaianet.js — GaiaNet inference node provider.
//
// `gaianet start` runs an OpenAI-compatible inference API on :8080 plus a
// node registration under a GaiaNet domain. Local surface:
//   gaianet info            → node_id / device_id / subdomain (text|json)
//   GET :8080/v1/models     → liveness + served model
// Domain-side request counters are GaiaNet-console telemetry, so this
// meter is liveness + served-model — challenge_only for request counts.

import { execFile } from 'node:child_process';
import { GenericProcessProvider } from './base.js';

function execOut(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout || '');
    });
  });
}

export class GaianetProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('gaianet', {
      mode: 'process',
      binary: 'gaianet',
      inlineArgs: ['start'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'inference',
      taskType: 402,
      rewardToken: 'GAIA',
      rewardChain: 'gaianet',
      resources: 'local LLM inference (OpenAI-compatible)',
      ...opts,
    });
    this.cli = opts.cli || process.env.WIDESPREAD_GAIANET_CLI || 'gaianet';
    this.api = opts.api || process.env.WIDESPREAD_GAIANET_API || 'http://127.0.0.1:8080';
    this.nodeId = opts.nodeId || process.env.WIDESPREAD_GAIANET_NODE || '';
    this.challengeOnly = opts.challengeOnly ?? true; // domain-side counters
  }

  _parseInfo(out) {
    try {
      return JSON.parse(out);
    } catch {
      const o = {};
      const m = out.match(/(?:node[_\s-]?id|subdomain|device[_\s-]?id)[:=]?\s*([a-zA-Z0-9._-]+)/i);
      if (m) o.node_id = m[1];
      return Object.keys(o).length ? o : null;
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    let nodeId = this.nodeId;
    if (!nodeId) {
      try {
        const info = this._parseInfo(await execOut(this.cli, ['info']));
        nodeId = info?.node_id || info?.subdomain || info?.device_id || '';
      } catch (e) {
        errors.push(`info: ${e.message}`);
      }
    }
    if (nodeId) refs.push(`gaianet:${nodeId}`);

    try {
      const res = await fetch(`${this.api}/v1/models`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const models = await res.json();
      const list = models?.data || [];
      units.serving = 1;
      units.models = list.length;
      for (const m of list) {
        if (m?.id) refs.push(`gaianet-model:${m.id}`);
      }
    } catch (e) {
      errors.push(`models: ${e.message}`);
    }

    if (!refs.length && !units.serving) {
      return { ok: false, error: `gaianet node unreachable (${errors.join('; ')})` };
    }
    const out = { ok: true, units, upstream_refs: refs, window_secs: windowSecs };
    if (this.challengeOnly) out.challenge_only = true;
    return out;
  }

  /** Session op: infer → OpenAI-compatible /v1/chat/completions against the
   *  local GaiaNet API. Tokens metered from the response's own usage. */
  async serve(op, params = {}) {
    if (op !== 'infer') throw new Error(`serve('${op}') unsupported`);
    const res = await fetch(`${this.api}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: params.model || 'default',
        messages: params.messages || [{ role: 'user', content: params.prompt || '' }],
        max_tokens: params.max_tokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(params.timeout_ms || 120000),
    });
    if (!res.ok) throw new Error(`completions: HTTP ${res.status}`);
    const out = await res.json();
    const usage = out?.usage || {};
    return {
      result: { output: out?.choices?.[0]?.message?.content ?? '', model: out?.model },
      units: {
        tokens: Number(usage.total_tokens ?? usage.completion_tokens ?? 0),
        requests: 1,
      },
      upstream_refs: this.nodeId ? [`gaianet:${this.nodeId}`] : [],
    };
  }
}
