// arweave.js — Arweave storage-mining node provider.
//
// The arweave node exposes :1984 — `/metrics` prometheus plus
// `/info` (node state, height, current block). Mining needs the full
// weave synced (heavy storage) — operator concern; we meter what the
// node reports: height, peers, prometheus storage/bandwidth counters.
// Upstream refs: node address (mining addr) + current block hash —
// both public chain state.

import { GenericProcessProvider } from './base.js';

export class ArweaveProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('arweave', {
      mode: 'process',
      binary: 'arweave',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_ARWEAVE_IMAGE ?? null,
      dockerArgs: ['-p', '127.0.0.1:1984:1984'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'AR',
      rewardChain: 'arweave',
      resources: 'permanent storage + bandwidth to the Arweave network',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_ARWEAVE_API || 'http://127.0.0.1:1984';
  }

  async _api(pathname, { json = true } = {}) {
    const res = await fetch(`${this.api}${pathname}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status}`);
    return json ? res.json() : res.text();
  }

  _parseProm(text) {
    const out = {};
    for (const line of String(text).split('\n')) {
      const m = line.match(/^([a-zA-Z_:][\w:]*)\s+(-?[0-9.eE+-]+)/);
      if (m) out[m[1]] = Number(m[2]);
    }
    return out;
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    try {
      const info = await this._api('/info');
      if (info?.height !== undefined) units.height = Number(info.height);
      if (info?.peers !== undefined) units.peers = Number(info.peers);
      const current = info?.current;
      if (current) refs.push(`arweave:${current}`); // block hash — chain-verifiable
    } catch (e) {
      errors.push(`info: ${e.message}`);
    }

    try {
      const wallet = await this._api('/wallet_list').catch(() => null);
      const addr = wallet?.address || (await this._api('/wallet').catch(() => null))?.address;
      if (addr) refs.push(`arweave:${addr}`);
    } catch { /* wallet endpoints vary */ }

    try {
      const c = this._parseProm(await this._api('/metrics', { json: false }));
      let stored = 0;
      let served = 0;
      let hashes = 0;
      for (const [k, v] of Object.entries(c)) {
        if (/storage|disk|data.*bytes/i.test(k) && !/rate|seconds/i.test(k)) stored += v;
        if (/network.*bytes|tx.*bytes|serve/i.test(k)) served += v;
        if (/hash|h2|mining/i.test(k) && /count|total|rate/i.test(k)) hashes += v;
      }
      if (stored) units.bytes_stored = stored;
      if (served) units.bytes_served = served;
      if (hashes) units.mining_ops = hashes;
    } catch (e) {
      errors.push(`metrics: ${e.message}`);
    }

    if (units.height === undefined && !refs.length) {
      return { ok: false, error: `arweave node unreachable (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs.slice(0, 20), window_secs: windowSecs };
  }

  /** Session ops: fetch(txid) → data from the local gateway. store is
   *  honestly unsupported — permanent storage spends wallet AR, and the
   *  runner never holds keys (requesters upload through their own wallet
   *  or use a funding address they control). */
  async serve(op, params = {}) {
    if (op === 'fetch') {
      const txid = params.txid;
      if (!txid || !/^[A-Za-z0-9_-]{20,}$/.test(txid)) throw new Error('fetch: valid txid required');
      const res = await fetch(`${this.api}/${txid}`, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`fetch ${txid}: HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      return {
        result: { txid, data_b64: data.toString('base64') },
        units: { bytes_served: data.length },
        upstream_refs: [`arweave:${txid}`],
      };
    }
    if (op === 'store') {
      throw new Error('store unsupported on arweave: uploads spend wallet AR and the runner holds no keys — use fetch or a funded funding address');
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
