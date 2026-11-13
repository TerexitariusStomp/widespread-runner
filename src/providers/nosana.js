// nosana.js — Nosana GPU/compute node provider (@nosana/cli, nosana-node).
//
// The node CLI is `nosana` (npm i -g @nosana/cli); `nosana node start
// <market>` runs the host. Completed jobs are recorded on-chain against
// the node address — that makes `nosana:<node_addr>` a verifiable
// upstream ref. metrics():
//   1. `nosana node view` → on-chain node record (address, stats where
//      the CLI prints JSON or key: value text)
//   2. log scan → count completed job lines the node printed this window
// Both sources are the node's own state; honest failure otherwise.

import { execFile } from 'node:child_process';
import { GenericProcessProvider } from './base.js';

function execOut(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout || '');
    });
  });
}

export class NosanaProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('nosana', {
      mode: 'process',
      binary: 'nosana',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_NOSANA_IMAGE ?? null,
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'NOS',
      rewardChain: 'solana',
      resources: 'GPU/CPU job market',
      ...opts,
    });
    this.cli = opts.cli || process.env.WIDESPREAD_NOSANA_CLI || 'nosana';
    this.nodeAddress = opts.nodeAddress || process.env.WIDESPREAD_NOSANA_NODE || '';
    this.market = opts.market || process.env.WIDESPREAD_NOSANA_MARKET || '';
    if (this.market) this.inlineArgs = ['node', 'start', this.market];
  }

  _parseView(out) {
    try {
      return JSON.parse(out);
    } catch {
      const obj = {};
      for (const line of out.split('\n')) {
        const m = line.match(/^\s*([\w.]+)\s*[:=]\s*(.+?)\s*$/);
        if (m) obj[m[1]] = m[2];
      }
      return Object.keys(obj).length ? obj : null;
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    // Node identity: explicit config wins; else ask the CLI.
    let addr = this.nodeAddress;
    if (!addr) {
      try {
        const out = await execOut(this.cli, ['address']);
        addr = out.trim().split('\n').pop();
      } catch (e) {
        errors.push(`address: ${e.message}`);
      }
    }
    if (addr) refs.push(`nosana:${addr}`);

    // On-chain node record — jobs/queue state where the CLI exposes it.
    try {
      const args = ['node', 'view'];
      if (addr) args.push(addr);
      const view = this._parseView(await execOut(this.cli, args));
      if (view) {
        const n = (k) => Number(view[k] ?? 0) || 0;
        const jobs = n('jobs') || n('jobsCompleted') || n('completed') || n('runs');
        if (jobs) units.jobs_completed = jobs;
        const nodeAddr = view.address || view.node || view.authority;
        if (nodeAddr && !refs.includes(`nosana:${nodeAddr}`)) refs.push(`nosana:${nodeAddr}`);
      }
    } catch (e) {
      errors.push(`view: ${e.message}`);
    }

    // Completed jobs the node printed this window — its own output, not
    // fabricated counts.
    const finished = this.logs.filter((l) => /job.*(finish|complete|post result)|result.*post/i.test(l.msg)).length;
    if (finished) units.jobs_completed = Math.max(units.jobs_completed || 0, finished);
    if (this.running) units.running = 1;

    if (!refs.length && !units.jobs_completed && !units.running) {
      return { ok: false, error: `nosana node unavailable (${errors.join('; ') || 'not running'})` };
    }
    return { ok: true, units, upstream_refs: refs, window_secs: windowSecs };
  }
}
