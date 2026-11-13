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

import { execFile } from 'node:child_process';
import { GenericProcessProvider } from './base.js';

function execOut(cmd, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${cmd} failed: ${(stderr || err.message).slice(0, 300)}`));
      resolve(stdout || '');
    });
  });
}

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
    // Requestor CLI — `akt` (preferred, one-command lifecycle) or the
    // lower-level `provider-services`. WIDESPREAD_AKASH_CLI overrides.
    this.cli = opts.cli || process.env.WIDESPREAD_AKASH_CLI || 'akt';
    this.from = opts.from || process.env.WIDESPREAD_AKASH_FROM || '';
  }

  /** Requestor ops — submit an SDL deployment, query lease/deployment
   *  state. Akash is scheduler+escrow gated: `deploy` returns the
   *  deployment seq + provider lease ref; bids/manifest/settlement are
   *  the chain's own flow. Units report deployments submitted — actual
   *  compute consumption is proven by the lease's on-chain escrow. */
  async serve(op, params = {}) {
    if (op === 'deploy') {
      const sdl = params.sdl;
      if (!sdl && !params.file) throw new Error('akash deploy needs params.sdl (YAML string) or params.file (path)');
      let file = params.file;
      let tmpDir = null;
      if (!file) {
        const { writeFile, mkdtemp } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const path = await import('node:path');
        tmpDir = await mkdtemp(path.join(tmpdir(), 'widespread-akash-'));
        file = path.join(tmpDir, 'deploy.yml');
        await writeFile(file, typeof sdl === 'string' ? sdl : '');
      }
      try {
        const args = ['deploy', file];
        if (params.bidSelect) args.push('--bid-select', params.bidSelect);
        if (params.bidTimeout) args.push('--bid-timeout', String(params.bidTimeout));
        if (this.from) args.push('--from', this.from);
        const out = await execOut(this.cli, args, 10 * 60 * 1000);
        const dseq = (out.match(/dseq[:\s=]+(\d+)/i) || [])[1];
        const lease = (out.match(/(akash1[a-z0-9]+)/i) || [])[1];
        return {
          result: { file, dseq: dseq || null, provider: lease || null, output: out.slice(-2000) },
          units: { deployments_submitted: 1 },
          upstream_refs: [
            ...(dseq ? [`akash:dseq:${dseq}`] : []),
            ...(lease ? [`akash:provider:${lease}`] : []),
          ],
        };
      } finally {
        if (tmpDir) {
          const { rm } = await import('node:fs/promises');
          await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    if (op === 'status') {
      const dseq = params.dseq ?? params.deployment;
      if (!dseq) throw new Error('akash status needs params.dseq');
      const owner = params.owner || this.address;
      if (!owner) throw new Error('akash status needs params.owner or WIDESPREAD_AKASH_ADDRESS');
      // akt has no plain status subcommand; query via provider-services
      // or the lease API depending on install. Try `akt deployment list`
      // variants honestly — fail with guidance rather than fabricate.
      const attempts = [
        ['deployment', 'list', '--owner', owner],
        ['lease', 'list', '--owner', owner],
      ];
      let lastErr = null;
      for (const sub of attempts) {
        try {
          const out = await execOut(this.cli, sub, 30000);
          return {
            result: { dseq, owner, raw: out.slice(0, 4000) },
            units: {},
            upstream_refs: [`akash:dseq:${dseq}`],
          };
        } catch (e) { lastErr = e; }
      }
      throw new Error(`akash status query failed (${lastErr?.message}); install provider-services or use the chain LCD`);
    }
    throw new Error(`akash serve('${op}') unsupported — ops: deploy, status`);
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
