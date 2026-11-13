// theta.js — Theta Edge Node provider (edgelauncher).
//
// The edge node exposes JSON-RPC on three ports:
//   :15888 edgelauncher  → edgelauncher.GetPastJobs (lavita/fedml/encoder jobs)
//   :17888 edgecore      → edgecore.GetEdgeNodeSummary / GetVersion
//   :17935 edgeencoder   → edgeencoder.GetStatus
// Official image is thetalabsorg/edgelauncher_mainnet — supplied via
// WIDESPREAD_THETA_IMAGE (digest-pinned); no host binary exists.
// metrics() counts completed/rewarded jobs straight from the node RPC.

import { GenericProcessProvider } from './base.js';

async function rpc(base, method, params = [], timeoutMs = 5000) {
  const res = await fetch(`${base}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = await res.json();
  if (body?.error) throw new Error(`${method}: ${body.error.message || 'rpc error'}`);
  return body?.result;
}

export class ThetaEdgeProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('theta-edge', {
      mode: 'process',
      binary: null, // edge node is container-only on Linux
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_THETA_IMAGE ?? null,
      dockerArgs: [
        '-e', `EDGELAUNCHER_CONFIG_PATH=/edgelauncher/data/mainnet`,
        '-p', '127.0.0.1:15888:15888',
        '-p', '127.0.0.1:17888:17888',
        '-p', '127.0.0.1:17935:17935',
      ],
      requires: opts.requires ?? ['docker'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'TFUEL',
      rewardChain: 'theta',
      resources: 'edge compute (encoding/AI jobs) + cache bandwidth',
      ...opts,
    });
    this.launcher = opts.launcherRpc || process.env.WIDESPREAD_THETA_RPC || 'http://127.0.0.1:15888';
    this.core = opts.coreRpc || process.env.WIDESPREAD_THETA_CORE_RPC || 'http://127.0.0.1:17888';
    if (opts.password || process.env.WIDESPREAD_THETA_PASSWORD) {
      this.envVars.PASSWORD = opts.password || process.env.WIDESPREAD_THETA_PASSWORD;
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    let jobs = 0;
    let rewarded = 0;
    let rewardWei = 0;

    for (const type of ['lavita', 'fedml', 'encoder']) {
      try {
        const r = await rpc(this.launcher, 'edgelauncher.GetPastJobs', [{ type, page: 0, num: 100 }]);
        for (const j of r?.body || []) {
          if (j?.id) refs.push(`theta:${j.id}`);
          if (['completed', 'rewarded'].includes(j?.status)) jobs++;
          if (j?.status === 'rewarded') rewarded++;
          rewardWei += Number(j?.reward_amount || 0);
        }
      } catch (e) {
        errors.push(`${type}: ${e.message}`);
      }
    }

    // Liveness fallback: edgecore summary proves the node is up even with
    // zero past jobs.
    if (!jobs && !refs.length) {
      try {
        const s = await rpc(this.core, 'edgecore.GetEdgeNodeSummary');
        const addr = s?.address || s?.summary?.address || s?.edgeNode?.address;
        if (addr) refs.push(`theta:${addr}`);
        return {
          ok: true,
          units: { running: 1, uptime_secs: windowSecs, jobs: 0 },
          upstream_refs: refs,
          window_secs: windowSecs,
          note: 'edgelauncher alive via edgecore; no completed jobs yet',
        };
      } catch (e) {
        errors.push(`summary: ${e.message}`);
      }
      return { ok: false, error: `edge node unreachable (${errors.join('; ')})` };
    }

    return {
      ok: true,
      units: { jobs, rewarded_jobs: rewarded, reward_wei: rewardWei, uptime_secs: windowSecs },
      upstream_refs: refs.slice(0, 50),
      window_secs: windowSecs,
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
