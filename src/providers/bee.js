// bee.js — Swarm Bee storage/bandwidth node provider.
//
// Bee's HTTP API (:1633) gives payment-backed metering — storage
// incentives are paid by *cheques*, which are signed payment promises
// settleable on Gnosis chain. Real meter:
//   GET /addresses          → overlay address + chequebook (upstream ref)
//   GET /chequebook/cheque  → last cheque per peer (payout/uncashedAmount)
//   GET /reservestate       → storage reserve depth/size
//   GET /metrics            → prometheus counters (chunk counts, bytes)
// Cheque tx hashes are EVM-verifiable on Gnosis — the strongest tier.

import { GenericProcessProvider } from './base.js';

export class BeeProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('bee', {
      mode: 'process',
      binary: 'bee',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_BEE_IMAGE ?? null,
      dockerArgs: ['-p', '127.0.0.1:1633:1633', '-p', '1634:1634'],
      inlineArgs: ['start'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'BZZ',
      rewardChain: 'gnosis',
      resources: 'disk storage + bandwidth to the Swarm network',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_BEE_API || 'http://127.0.0.1:1633';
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
    const refs = [];
    const units = { uptime_secs: windowSecs };

    try {
      const a = await this._api('/addresses');
      const overlay = a?.overlay;
      if (overlay) refs.push(`bee:${overlay}`);
      const cb = a?.chequebook;
      if (cb) refs.push(`bee:${cb}`);
    } catch (e) {
      errors.push(`addresses: ${e.message}`);
    }

    // Payment proofs — each peer's last cheque carries payout + cashed tx.
    try {
      const cheques = await this._api('/chequebook/cheque');
      const list = cheques?.lastcheques || cheques?.cheques || [];
      let paid = 0n;
      let uncashed = 0n;
      let peers = 0;
      for (const entry of list) {
        const lc = entry?.lastreceived || entry;
        peers++;
        if (entry?.peer) refs.push(`bee-peer:${entry.peer}`);
        paid += BigInt(lc?.payout ?? '0');
        uncashed += BigInt(entry?.uncashed ?? lc?.uncashedAmount ?? '0');
      }
      units.cheque_peers = peers;
      units.cheque_payout = Number(paid);
      units.cheque_uncashed = Number(uncashed);
    } catch (e) {
      errors.push(`cheque: ${e.message}`);
    }

    try {
      const rs = await this._api('/reservestate');
      const r = rs?.storageRadius ?? rs?.radius;
      if (r !== undefined) units.storage_radius = Number(r);
      const cap = rs?.capacity ?? rs?.reserveSize ?? rs?.reserveCapacity;
      if (cap !== undefined) units.reserve_capacity = Number(cap);
    } catch (e) {
      errors.push(`reservestate: ${e.message}`);
    }

    if (!refs.length) {
      return { ok: false, error: `bee api unreachable (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs.slice(0, 60), window_secs: windowSecs };
  }

  /** Session ops: store(data_b64)→swarm ref, fetch(ref)→data.
   *  Upload needs a usable postage batch — honest error when the node has
   *  none (light nodes can't upload). */
  async serve(op, params = {}) {
    if (op === 'store') {
      const bytes = Buffer.from(params.data_b64 || '', 'base64');
      if (!bytes.length) throw new Error('store: data_b64 required');
      const headers = { 'content-type': 'application/octet-stream' };
      if (params.batch_id) headers['swarm-postage-batch-id'] = params.batch_id;
      const res = await fetch(`${this.api}/bzz`, {
        method: 'POST', headers, body: bytes, signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`bzz upload: HTTP ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
      const out = await res.json();
      const ref = out.reference || out.Reference;
      return { result: { reference: ref }, units: { bytes_stored: bytes.length }, upstream_refs: [`bee:${ref}`] };
    }
    if (op === 'fetch') {
      const ref = params.ref || params.reference;
      if (!ref) throw new Error('fetch: ref required');
      const res = await fetch(`${this.api}/bzz/${encodeURIComponent(ref)}`, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`bzz fetch: HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      return {
        result: { reference: ref, data_b64: data.toString('base64') },
        units: { bytes_served: data.length },
        upstream_refs: [`bee:${ref}`],
      };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
