// ionet.js — io.net worker provider.
//
// io.net's worker telemetry is cloud-side — but the network exposes a
// PUBLIC IO Explorer API, so the meter is verifiable upstream data:
//   GET https://api.io.solutions/v1/io-explorer/devices/{device_id}/details
// No auth required. WIDESPREAD_IONET_DEVICE_ID selects this host's device
// (visible on the worker dashboard). The worker binary itself is a
// closed installer the operator runs; we meter what the explorer proves.
// apiUrl is overridable for tests.

import { GenericProcessProvider } from './base.js';

export class IonetWorkerProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('ionet-worker', {
      mode: 'api',
      requiresDir: false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'IO',
      rewardChain: 'solana',
      resources: 'GPU/CPU compute cluster worker',
      ...opts,
    });
    this.deviceId = opts.deviceId || process.env.WIDESPREAD_IONET_DEVICE_ID || '';
    this.explorerBase = opts.apiUrl || process.env.WIDESPREAD_IONET_EXPLORER || 'https://api.io.solutions';
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    if (!this.deviceId) {
      return { ok: false, error: 'WIDESPREAD_IONET_DEVICE_ID not set' };
    }
    const errors = [];
    let dev = null;
    try {
      const res = await fetch(`${this.explorerBase}/v1/io-explorer/devices/${this.deviceId}/details`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      dev = await res.json();
    } catch (e) {
      errors.push(`details: ${e.message}`);
    }
    if (!dev) {
      return { ok: false, error: `io.net explorer unreachable (${errors.join('; ')})` };
    }

    const d = dev?.data || dev || {};
    const num = (...keys) => {
      for (const k of keys) {
        const v = d[k];
        const n = typeof v === 'string' ? parseFloat(v) : Number(v);
        if (Number.isFinite(n)) return n;
      }
      return null;
    };

    const units = { uptime_secs: windowSecs };
    const uptime = num('uptime', 'uptime_pct', 'uptime_percentage', 'up_time');
    if (uptime !== null) units.uptime_pct = uptime;
    const traffic = num('traffic_transmitted', 'traffic', 'bandwidth_bytes', 'total_traffic');
    if (traffic !== null) units.bytes_served = traffic;
    const jobs = num('jobs', 'total_jobs', 'hire_count');
    if (jobs !== null) units.jobs = jobs;
    const computeHrs = num('compute_hours', 'computeHours', 'gpu_hours');
    if (computeHrs !== null) units.compute_hours = computeHrs;
    if (d.status || d.device_status) units.online = /online|active|hired|idle/i.test(String(d.status || d.device_status)) ? 1 : 0;

    return {
      ok: true,
      units,
      upstream_refs: [`ionet:${this.deviceId}`],
      window_secs: windowSecs,
      explorer: 'io.solutions', // provenance hint for the verifier side
    };
  }

  /** Requestor path via operator-run helper (WIDESPREAD_<NAME>_REQUESTOR).
   *  No helper configured → no offer advertised, sessions never open. */
  offerSpec() {
    return this.hasRequestorHelper() ? { kind: this.resourceKind } : null;
  }

  async serve(op, params, ctx) {
    return this.serveViaHelper(op, params, ctx);
  }
}
