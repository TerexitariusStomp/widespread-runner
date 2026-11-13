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
    super('netmind', {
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
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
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
