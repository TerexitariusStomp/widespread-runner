// autonomi.js — Autonomi (SAFE Network) storage node provider.
//
// Nodes are managed by `antctl`/`ant` (node manager CLI) and optionally
// expose a per-node prometheus metrics server (--enable-metrics-server).
// Real meter:
//   antctl status --details  → node list (status, peer id, uptime, data)
//   metrics port scrape      → prometheus counters (storage, bandwidth)
// Rewards pay in ANT on Arbitrum to the node rewards address — the peer
// id + rewards address are upstream-verifiable refs.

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

function parseProm(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = line.match(/^([a-zA-Z_:][\w:]*)\s+(-?[0-9.eE+-]+)/);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

export class AutonomiProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('autonomi', {
      mode: 'process',
      binary: 'antctl',
      inlineArgs: ['start', '--interval', '2000'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'ANT',
      rewardChain: 'arbitrum',
      resources: 'disk storage to the Autonomi network',
      ...opts,
    });
    this.cli = opts.cli || process.env.WIDESPREAD_AUTONOMI_CLI || 'antctl';
    this.metricsUrl = opts.metricsUrl || process.env.WIDESPREAD_AUTONOMI_METRICS_URL || '';
    // No payoutAddress fallback — a default protocol address isn't
    // evidence of a running autonomi node.
    this.rewardsAddress = opts.rewardsAddress || process.env.WIDESPREAD_AUTONOMI_REWARDS_ADDRESS || '';
  }

  _parseNodes(out) {
    // `antctl status --details` prints a table/JSON-ish listing depending
    // on version — try JSON first, then line-based extraction.
    try {
      const j = JSON.parse(out);
      return Array.isArray(j) ? j : j?.nodes || [];
    } catch {
      const nodes = [];
      for (const line of out.split('\n')) {
        const m = line.match(/peer[_\s-]?id[:=]?\s+([1-9A-HJ-NP-Za-km-z]{40,60})/i);
        if (m) nodes.push({ peerId: m[1] });
      }
      return nodes;
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    if (this.rewardsAddress) refs.push(`autonomi:${this.rewardsAddress}`);

    try {
      const out = await execOut(this.cli, ['status', '--details']);
      const nodes = this._parseNodes(out);
      units.nodes = nodes.length;
      const running = nodes.filter((n) => /running|up|active/i.test(String(n?.status || n?.state || 'running'))).length || nodes.length;
      units.nodes_running = running;
      let stored = 0;
      let upSecs = 0;
      for (const n of nodes) {
        const id = n?.peerId || n?.peer_id || n?.id;
        if (id) refs.push(`autonomi:${id}`);
        stored += Number(n?.storageUsed || n?.data_size || n?.bytes || 0);
        upSecs += Number(n?.uptimeSecs || n?.uptime || 0);
      }
      if (stored) units.bytes_stored = stored;
      if (upSecs) units.node_uptime_secs = upSecs;
    } catch (e) {
      errors.push(`status: ${e.message}`);
    }

    if (this.metricsUrl) {
      try {
        const res = await fetch(this.metricsUrl, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const c = parseProm(await res.text());
        let bw = 0;
        for (const [k, v] of Object.entries(c)) {
          if (/byte|bandwidth|traffic/i.test(k)) bw += v;
          if (/put|record|chunk|store/i.test(k)) units.stored_items = (units.stored_items || 0) + v;
        }
        if (bw) units.bytes_transferred = bw;
      } catch (e) {
        errors.push(`metrics: ${e.message}`);
      }
    }

    // A configured rewards address alone isn't evidence of a running
    // node — require antctl or metrics-server data for ok:true.
    if (!units.nodes && !units.stored_items && !units.bytes_transferred) {
      return { ok: false, error: `antctl unavailable (${errors.join('; ') || 'no nodes'})` };
    }
    return { ok: true, units, upstream_refs: refs.slice(0, 60), window_secs: windowSecs };
  }

  /** Session ops via the antd local client (optional dep — operator runs
   *  `ant node` + installs @withautonomi/antd; WIDESPREAD_ANTD_URL overrides
   *  the default :8082). store → public address; fetch → bytes. */
  async serve(op, params = {}) {
    let client;
    try {
      const mod = await import('@withautonomi/antd').catch(() => null);
      if (!mod?.createClient) throw new Error('not installed');
      client = mod.createClient({ baseUrl: process.env.WIDESPREAD_ANTD_URL || 'http://127.0.0.1:8082' });
    } catch (e) {
      throw new Error(`antd client unavailable (install @withautonomi/antd, run antd): ${e.message}`.slice(0, 200));
    }
    if (op === 'store') {
      const data = Buffer.from(params.data_b64 || '', 'base64');
      if (!data.length) throw new Error('store: data_b64 required');
      const out = await client.dataPutPublic(data);
      const addr = out?.address || out?.public_address;
      if (!addr) throw new Error('antd put returned no address');
      return { result: { address: addr }, units: { bytes_stored: data.length }, upstream_refs: [`ant:${addr}`] };
    }
    if (op === 'fetch') {
      const addr = params.address;
      if (!addr) throw new Error('fetch: address required');
      const data = await client.dataGetPublic(addr);
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      return { result: { address: addr, data_b64: bytes.toString('base64') }, units: { bytes_served: bytes.length }, upstream_refs: [`ant:${addr}`] };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
