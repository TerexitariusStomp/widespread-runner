// akash.js — Akash provider provider-side meter.
//
// Running an Akash provider is a full K8s + escrow operation (operator
// concern) — but every provider exposes a PUBLIC status endpoint at
// https://<host>:8443/status reporting active leases, cluster inventory
// and pending counts. That endpoint is the meter — no fabricated units.
//   WIDESPREAD_AKASH_PROVIDER_URL → e.g. https://provider.example.com:8443
//   WIDESPREAD_AKASH_ADDRESS      → operator akash1... address → ref
// Lease/bid state is on-chain (akash provider bid engine) → upstream
// refs verifiable via the Akash chain.

import { GenericProcessProvider } from './base.js';

export class AkashProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('akash', {
      mode: 'api',
      requiresDir: false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'AKT',
      rewardChain: 'akash',
      resources: 'K8s compute leases on Akash',
      ...opts,
    });
    this.providerUrl = opts.providerUrl || process.env.WIDESPREAD_AKASH_PROVIDER_URL || '';
    this.address = opts.address || process.env.WIDESPREAD_AKASH_ADDRESS || '';
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    if (!this.providerUrl) {
      return { ok: false, error: 'WIDESPREAD_AKASH_PROVIDER_URL not set' };
    }
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    if (this.address) refs.push(`akash:${this.address}`);

    let status = null;
    try {
      const res = await fetch(`${this.providerUrl.replace(/\/$/, '')}/status`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      status = await res.json();
    } catch (e) {
      errors.push(`status: ${e.message}`);
    }
    if (!status) {
      return { ok: false, error: `akash provider unreachable (${errors.join('; ')})` };
    }

    const d = status?.cluster || status || {};
    const num = (...vals) => vals.find((v) => Number.isFinite(Number(v)));
    const active = num(d?.leases?.active, d?.active_leases, status?.leases?.active, status?.active_leases);
    if (active !== undefined) units.active_leases = Number(active);
    const pending = num(d?.leases?.pending, d?.pending_leases);
    if (pending !== undefined) units.pending_leases = Number(pending);
    const deployments = num(d?.deployments?.active, d?.active_deployments);
    if (deployments !== undefined) units.deployments = Number(deployments);
    // cluster inventory: cpu/gpu/memory committed
    const inv = d?.inventory || d?.resources || {};
    for (const kind of ['cpu', 'gpu', 'memory', 'storage']) {
      const v = inv?.[kind]?.active ?? inv?.[kind]?.used;
      if (v !== undefined) units[`${kind}_active`] = Number(v);
    }
    const bidEngine = status?.bidengine || status?.bid_engine;
    const orders = num(bidEngine?.orders, bidEngine?.active_orders);
    if (orders !== undefined) units.bid_orders = Number(orders);

    const providerAddr = status?.address || status?.provider?.address;
    if (providerAddr && !refs.includes(`akash:${providerAddr}`)) refs.push(`akash:${providerAddr}`);

    return { ok: true, units, upstream_refs: refs, window_secs: windowSecs };
  }
}
