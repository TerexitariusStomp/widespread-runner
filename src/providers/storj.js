// storj.js — Storj storage node provider (storagenode daemon).
//
// The storagenode only ships as a container in practice, so docker mode is
// the primary path; WIDESPREAD_STORJ_IMAGE must be digest-pinned.
// metrics() reads the node's own dashboard API (default :14002):
//   GET /api/sno            → { nodeID, satellites[], diskSpace{used,available} }
//   GET /api/sno/satellites → { bandwidthSummary, egressSummary, ingressSummary,
//                             storageSummary, bandwidthDaily[] }
// All units come straight from the node's own counters; honest failure
// when the dashboard is unreachable.

import { GenericProcessProvider } from './base.js';

export class StorjProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    const dashboardPort = opts.dashboardPort || 14002;
    super('storj', {
      mode: 'process',
      binary: opts.binary ?? null, // storagenode has no supported host binary
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_STORJ_IMAGE ?? null,
      dockerArgs: [
        '-p', `127.0.0.1:${dashboardPort}:14002`,
        '-p', '28967:28967',
        '--user', 'root',
        '--stop-timeout', '300',
      ],
      requires: opts.requires ?? ['docker'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'STORJ',
      rewardChain: 'ethereum',
      resources: 'disk storage to the Storj network',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_STORJ_API || `http://127.0.0.1:${dashboardPort}`;
    // Wallet + identity are operator-supplied; the runner never holds keys.
    if (opts.wallet || process.env.WIDESPREAD_STORJ_WALLET) {
      this.envVars.WALLET = opts.wallet || process.env.WIDESPREAD_STORJ_WALLET;
    }
  }

  async _api(pathname) {
    const res = await fetch(`${this.api}${pathname}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status}`);
    return res.json();
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    let sno = null;
    let sats = null;

    try {
      sno = await this._api('/api/sno');
    } catch (e) {
      errors.push(`sno: ${e.message}`);
    }
    try {
      sats = await this._api('/api/sno/satellites');
    } catch (e) {
      errors.push(`satellites: ${e.message}`);
    }

    if (!sno && !sats) {
      return { ok: false, error: `storj dashboard unreachable (${errors.join('; ')})` };
    }

    const refs = [];
    if (sno?.nodeID) refs.push(`storj:${sno.nodeID}`);
    for (const s of sno?.satellites || sats?.satellites || []) {
      if (s?.id) refs.push(`storj-sat:${s.id}`);
    }

    // byte counts straight from the node: diskSpace.used is current bytes
    // stored; bandwidthSummary is this month's total egress+ingress bytes.
    const bytesStored = Number(sno?.diskSpace?.used ?? 0);
    const bytesServed = Number(sats?.bandwidthSummary ?? 0);
    const satList = sats?.satellites || sno?.satellites || [];
    const disqualified = satList.filter((s) => s?.disqualified).length;

    return {
      ok: true,
      units: {
        bytes_stored: bytesStored,
        bytes_served: bytesServed,
        satellites: satList.length,
        uptime_secs: windowSecs,
      },
      upstream_refs: refs,
      window_secs: windowSecs,
      ...(disqualified ? { disqualified_satellites: disqualified } : {}),
    };
  }

  /** Storj can't be asked to store arbitrary requester data — uploads are
   *  satellite-mediated through an S3-compatible gateway. Until the serve()
   *  adapter speaks S3, this provider honestly offers nothing (the metered
   *  storage units still flow into receipts). */
  offerSpec() {
    return null;
  }

  async serve(op) {
    throw new Error('storj request-serving not wired — uploads are satellite-mediated via S3 gateway (see ROADMAP)');
  }
}
