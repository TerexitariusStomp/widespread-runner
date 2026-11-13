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

  /** Requestor ops — the node's nosana CLI doubles as the requestor
   *  client. `submit` posts a job definition (JSON file path or inline
   *  JSON string) to a market; `status` polls a posted job id.
   *  Both return the on-chain job reference — completion is proven by
   *  the nosana indexer, not by this call's return value. */
  async serve(op, params = {}) {
    if (op === 'submit') {
      const def = params.definition ?? params.file;
      if (!def) throw new Error('nosana submit needs params.definition (JSON) or params.file (path)');
      const market = params.market || this.market;
      if (!market) throw new Error('nosana submit needs a market (params.market or WIDESPREAD_NOSANA_MARKET)');
      // Write inline definitions to a temp file; the CLI only accepts --file.
      let file = params.file;
      if (!file) {
        const { writeFile, mkdtemp, rm } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const path = await import('node:path');
        const dir = await mkdtemp(path.join(tmpdir(), 'widespread-nosana-'));
        file = path.join(dir, 'job.json');
        await writeFile(file, typeof def === 'string' ? def : JSON.stringify(def));
        this._tmpJobFile = { file, dir };
      }
      try {
        const args = ['job', 'post', '--file', file, '--market', market];
        // Extra CLI flags pass through verbatim (e.g. ['--wait'], ['--image','x'], ['--timeout','600']).
        for (const a of params.args || []) args.push(String(a));
        const out = await execOut(this.cli, args, 120000);
        const jobId = (out.match(/job[:\s]+([A-Za-z0-9]{32,})/i) || out.match(/([1-9A-HJ-NP-Za-km-z]{64})/) || [])[1];
        if (!jobId) throw new Error(`nosana job post returned no job id: ${out.slice(0, 200)}`);
        return {
          result: { job: jobId, market, posted: true },
          units: { jobs_submitted: 1 },
          upstream_refs: [`nosana:${jobId}`],
        };
      } finally {
        if (this._tmpJobFile) {
          const { rm } = await import('node:fs/promises');
          await rm(this._tmpJobFile.dir, { recursive: true, force: true }).catch(() => {});
          this._tmpJobFile = null;
        }
      }
    }
    if (op === 'status') {
      const job = params.job || params.jobId;
      if (!job) throw new Error('nosana status needs params.job');
      const out = await execOut(this.cli, ['job', 'get', job], 30000);
      return {
        result: { job, raw: out.slice(0, 4000) },
        units: {},
        upstream_refs: [`nosana:${job}`],
      };
    }
    throw new Error(`nosana serve('${op}') unsupported — ops: submit, status`);
  }
}
