// netmind.js — NetMind Power worker provider.
//
// NetMind's machine telemetry is account-API gated (not closed — it needs
// the operator's own token):
//   GET https://api.netmind.ai/v1/rentgpu/machines   Authorization: Bearer
// returns machines with node_name, up_time (secs), online_rate, gpu/cpu
// counts and measured network speeds. WIDESPREAD_NETMIND_API_KEY +
// WIDESPREAD_NETMIND_NODE (the machine's node_name) select the record.
// Units come straight from NetMind's own accounting; honest failure when
// unconfigured or the machine isn't in the active pool.

import { GenericProcessProvider } from './base.js';

export class NetmindProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super(opts.name || 'netmind', {
      mode: 'api',
      requires: ['apiKey'],
      requiresDir: false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'NMT',
      rewardChain: 'netmind',
      resources: 'GPU/CPU compute worker',
      ...opts,
    });
    this.apiKey = opts.apiKey || process.env.WIDESPREAD_NETMIND_API_KEY || process.env.NETMIND_API_KEY || '';
    this.nodeName = opts.nodeName || process.env.WIDESPREAD_NETMIND_NODE || '';
    this.apiUrl = opts.apiUrl || process.env.WIDESPREAD_NETMIND_API || 'https://api.netmind.ai';
    // surface 'gpu' (default) meters rented machines; 'infer' serves
    // OpenAI-compatible chat completions through NetMind's inference
    // API — a real requestor path, not scheduler-gated.
    this.surface = opts.surface || 'gpu';
    this.inferKey = opts.inferKey || process.env.WIDESPREAD_NETMIND_INFER_KEY
      || this.apiKey;
    this.inferUrl = (opts.inferUrl || process.env.WIDESPREAD_NETMIND_INFER_API
      || 'https://api.netmind.ai/inference-api/v1').replace(/\/$/, '');
  }

  /** 'infer' surface sells tokens; 'gpu' surface can sell compute
   *  submissions only through an operator requestor helper. */
  offerSpec() {
    if (this.surface === 'infer') return { kind: 'inference', unit: 'tokens' };
    return this.hasRequestorHelper() ? { kind: 'compute' } : null;
  }

  /** `infer` op — proxy an OpenAI-style chat completion through
   *  NetMind's inference API. The node's inferKey fronts the upstream
   *  cost; the requester pays the node through our escrow. Metered
   *  units are the API's own reported token counts. */
  async serve(op, params = {}, ctx = {}) {
    if (this.surface !== 'infer') {
      // GPU-rental requestor path — only via operator helper.
      return this.serveViaHelper(op, params, ctx);
    }
    if (op !== 'infer') {
      throw new Error(`netmind serve('${op}') unsupported — ops: infer`);
    }
    if (!this.inferKey) throw new Error('netmind infer needs WIDESPREAD_NETMIND_INFER_KEY (or NETMIND_API_KEY)');
    const body = { ...(params.body || params) };
    delete body.op;
    if (!body.model) body.model = params.model || 'meta-llama/Llama-3.3-70B-Instruct';
    if (!body.messages && body.prompt) {
      body.messages = [{ role: 'user', content: body.prompt }];
      delete body.prompt;
    }
    const res = await fetch(`${this.inferUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.inferKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`netmind inference HTTP ${res.status}: ${t.slice(0, 200)}`);
    }
    const out = await res.json();
    const usage = out?.usage || {};
    const units = { requests: 1 };
    const tokens = Number(usage.total_tokens ?? usage.completion_tokens);
    if (Number.isFinite(tokens) && tokens > 0) units.tokens = tokens;
    const ref = typeof out?.id === 'string' && /^[0-9a-zA-Z_-]{4,64}$/.test(out.id)
      ? out.id : null;
    return {
      result: { id: out?.id ?? null, model: out?.model ?? body.model, usage, choices: out?.choices },
      units,
      upstream_refs: ref ? [`netmind:${ref}`] : [`netmind:${this.nodeName || 'infer'}`],
    };
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    if (this.surface === 'infer') {
      // Infer surface: liveness = the inference API answering /models.
      // Per-request usage is metered by sessions, not this window.
      if (!this.inferKey) return { ok: false, error: 'WIDESPREAD_NETMIND_INFER_KEY not set' };
      try {
        const res = await fetch(`${this.inferUrl}/models`, {
          headers: { authorization: `Bearer ${this.inferKey}`, accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const out = await res.json().catch(() => null);
        const models = Array.isArray(out?.data) ? out.data.length : null;
        return {
          ok: true,
          units: { uptime_secs: windowSecs, ...(models ? { models } : {}) },
          upstream_refs: [`netmind:${this.nodeName || 'infer'}`],
          window_secs: windowSecs,
        };
      } catch (e) {
        return { ok: false, error: `netmind inference api unreachable (${e.message})` };
      }
    }
    if (!this.apiKey) return { ok: false, error: 'WIDESPREAD_NETMIND_API_KEY not set' };
    if (!this.nodeName) return { ok: false, error: 'WIDESPREAD_NETMIND_NODE not set' };

    let machines = null;
    try {
      const res = await fetch(`${this.apiUrl}/v1/rentgpu/machines`, {
        headers: { accept: 'application/json', authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      machines = await res.json();
    } catch (e) {
      return { ok: false, error: `netmind api unreachable (${e.message})` };
    }

    const list = Array.isArray(machines) ? machines : machines?.machines || machines?.data || [];
    const mine = list.find((m) => m?.node_name === this.nodeName || m?.id === this.nodeName);
    if (!mine) {
      return { ok: false, error: `machine ${this.nodeName} not in netmind pool (${list.length} listed) — hired or offline` };
    }

    const units = { uptime_secs: windowSecs };
    const num = (...keys) => {
      for (const k of keys) {
        const n = Number(mine[k]);
        if (Number.isFinite(n)) return n;
      }
      return null;
    };
    const up = num('up_time', 'uptime');
    if (up !== null) units.node_uptime_secs = up;
    const rate = num('online_rate');
    if (rate !== null) units.online_rate = rate;
    const upSpeed = num('network_upload_speed');
    if (upSpeed !== null) units.net_up_mbps = upSpeed;
    const downSpeed = num('network_download_speed');
    if (downSpeed !== null) units.net_down_mbps = downSpeed;
    const gpus = num('gpu_count');
    if (gpus !== null) units.gpus = gpus;

    return {
      ok: true,
      units,
      upstream_refs: [`netmind:${this.nodeName}`],
      window_secs: windowSecs,
    };
  }
}
