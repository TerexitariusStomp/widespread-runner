// spheron.js — Spheron Fizz node provider (sphnctl).
//
// Fizz nodes run as a docker-compose stack managed by `sphnctl fizz`.
// Metering surface:
//   sphnctl fizz status → node operational status (text or JSON)
//   WIDESPREAD_SPHERON_FIZZ_ID → fizz node id → upstream ref
// FN liveness points are the network's reward unit but are only on the
// closed dashboard, so points are never claimed — we meter running state
// + lease-relevant resources and flag challenge_only for point counts.

import { execFile } from 'node:child_process';
import { GenericProcessProvider } from './base.js';

function execOut(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout || '');
    });
  });
}

export class SpheronProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('spheron', {
      mode: 'process',
      binary: 'sphnctl',
      dockerImage: null, // the fizz node manages its own compose stack
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'SPHN',
      rewardChain: 'spheron',
      resources: 'CPU/GPU compute leases',
      ...opts,
    });
    this.cli = opts.cli || process.env.WIDESPREAD_SPHERON_CLI || 'sphnctl';
    this.fizzId = opts.fizzId || process.env.WIDESPREAD_SPHERON_FIZZ_ID || '';
    this.challengeOnly = opts.challengeOnly ?? true; // FN points are dashboard-only
  }

  _parseStatus(out) {
    try {
      return JSON.parse(out);
    } catch {
      const obj = {};
      for (const line of out.split('\n')) {
        const m = line.match(/^\s*([\w.]+)\s*[:=]\s*(.+?)\s*$/);
        if (m) obj[m[1].toLowerCase()] = m[2];
      }
      return Object.keys(obj).length ? obj : null;
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    if (this.fizzId) refs.push(`spheron:${this.fizzId}`);

    try {
      const status = this._parseStatus(await execOut(this.cli, ['fizz', 'status']));
      if (status) {
        const txt = JSON.stringify(status).toLowerCase();
        units.running = /running|active|online|healthy|up/.test(txt) ? 1 : 0;
        const id = status.node_id || status.nodeId || status.id || status.fizz_id;
        if (id && !refs.includes(`spheron:${id}`)) refs.push(`spheron:${id}`);
        const leases = Number(status.leases || status.active_leases || status.deployments || 0);
        if (leases) units.leases = leases;
      }
    } catch (e) {
      errors.push(`status: ${e.message}`);
    }

    if (!refs.length && !units.running) {
      return { ok: false, error: `sphnctl unavailable (${errors.join('; ') || 'fizz not running'})` };
    }
    const out = { ok: true, units, upstream_refs: refs, window_secs: windowSecs };
    if (this.challengeOnly) out.challenge_only = true;
    return out;
  }
}
