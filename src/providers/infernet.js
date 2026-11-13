// infernet.js — Ritual Infernet node provider.
//
// An infernet-node exposes an HTTP server (default :4000):
//   GET  /health      → { status: "healthy" }
//   GET  /info        → chain/coordinator/config info
//   GET  /api/jobs    → job list where exposed by this version
//   POST /api/jobs    → job submission (not used for metering)
// The node's delegation flow (on-chain subscriptions → container jobs) is
// the metered work; job ids are upstream refs. Units that can't be
// sourced fall back to challenge_only honesty.

import { GenericProcessProvider } from './base.js';

export class InfernetProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('infernet', {
      mode: 'process',
      binary: opts.binary ?? null, // infernet-node runs via its own compose/deploy
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_INFERNET_IMAGE ?? null,
      dockerArgs: ['-p', '127.0.0.1:4000:4000'],
      requires: opts.requires ?? [],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'inference',
      taskType: 402,
      rewardToken: 'RITUAL',
      rewardChain: 'arbitrum',
      resources: 'off-chain inference for on-chain consumers',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_INFERNET_URL || 'http://127.0.0.1:4000';
  }

  async _api(pathname) {
    const res = await fetch(`${this.api}${pathname}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status}`);
    return res.json();
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    try {
      const h = await this._api('/health');
      units.healthy = (h?.status === 'healthy' || h?.ok === true) ? 1 : 0;
    } catch (e) {
      errors.push(`health: ${e.message}`);
    }

    try {
      const info = await this._api('/info');
      const coord = info?.coordinator || info?.chain?.coordinator || info?.router;
      if (coord) refs.push(`infernet:${coord}`);
      const wallet = info?.wallet || info?.address;
      if (wallet) refs.push(`infernet:${wallet}`);
    } catch (e) {
      errors.push(`info: ${e.message}`);
    }

    // Some versions expose a job listing — count completed jobs + ids.
    let listedJobs = false;
    try {
      const jobs = await this._api('/api/jobs');
      const list = Array.isArray(jobs) ? jobs : jobs?.jobs || jobs?.results || [];
      if (list.length) {
        listedJobs = true;
        let done = 0;
        for (const j of list) {
          const id = j?.id || j?.job_id || j;
          if (id) refs.push(`infernet-job:${id}`);
          if (/complete|success|delivered/i.test(String(j?.status || ''))) done++;
        }
        units.jobs = list.length;
        if (done) units.jobs_completed = done;
      }
    } catch (e) {
      errors.push(`jobs: ${e.message}`);
    }

    if (units.healthy !== 1 && !refs.length) {
      return { ok: false, error: `infernet node unreachable (${errors.join('; ')})` };
    }
    const out = { ok: true, units, upstream_refs: refs.slice(0, 60), window_secs: windowSecs };
    if (!listedJobs) out.challenge_only = true; // no verifiable job count
    return out;
  }

  /** Session op: job → POST the Infernet node's job endpoint. The returned
   *  job id is the upstream ref; results are polled on the same API. */
  async serve(op, params = {}) {
    if (op === 'job' || op === 'infer') {
      const body = params.job || { containers: params.containers, input: params.input };
      const res = await fetch(`${this.api}/api/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`job submit: HTTP ${res.status}`);
      const out = await res.json().catch(() => ({}));
      const id = out?.job_id || out?.id;
      return {
        result: out,
        units: { jobs: 1 },
        upstream_refs: id ? [`infernet-job:${id}`] : [],
      };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
