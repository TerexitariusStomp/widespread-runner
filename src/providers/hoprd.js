// hoprd.js — HOPR relay node provider (hoprd).
//
// hoprd exposes a REST API on :3001 (api-token auth via HOPRD_API_KEY /
// X-Auth-Token). Real meter:
//   GET /api/v3/node/metrics        → Prometheus text (relay counters)
//   GET /api/v3/account/addresses   → { hopr: peerId, native: 0x } → ref
//   GET /api/v3/channels            → channel ids → upstream refs
// Requires a funded node + open channels to actually relay — operational
// requirement, we meter whatever the API reports, zero is reported as zero.

import { GenericProcessProvider } from './base.js';

export class HoprdProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    const apiPort = opts.apiPort || 3001;
    super('hoprd', {
      mode: 'process',
      binary: opts.binary ?? 'hoprd',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_HOPRD_IMAGE ?? null,
      dockerArgs: ['-p', `127.0.0.1:${apiPort}:3001`, '-p', '9091:9091'],
      requires: opts.requires ?? [],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'bandwidth',
      taskType: 411,
      rewardToken: 'HOPR',
      rewardChain: 'gnosis',
      resources: 'mixnet bandwidth relay',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_HOPRD_API || `http://127.0.0.1:${apiPort}`;
    this.apiKey = opts.apiKey || process.env.HOPRD_API_KEY || process.env.WIDESPREAD_HOPRD_API_KEY || '';
    if (this.apiKey) this.envVars.HOPRD_API_TOKEN = this.apiKey;
  }

  async _api(pathname, { json = true } = {}) {
    const headers = { accept: 'application/json' };
    if (this.apiKey) headers['x-auth-token'] = this.apiKey;
    const res = await fetch(`${this.api}${pathname}`, {
      headers,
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
      const addr = await this._api('/api/v3/account/addresses');
      const peer = addr?.hopr || addr?.peerId || addr?.native;
      if (peer) refs.push(`hopr:${peer}`);
    } catch (e) {
      errors.push(`addresses: ${e.message}`);
    }

    try {
      const ch = await this._api('/api/v3/channels');
      const all = [...(ch?.incoming || []), ...(ch?.outgoing || []), ...(ch?.all || [])];
      units.channels = all.length;
      for (const c of all) {
        const id = c?.id || c?.channelId;
        if (id) refs.push(`hopr:${id}`);
      }
    } catch (e) {
      errors.push(`channels: ${e.message}`);
    }

    try {
      const prom = await this._api('/api/v3/node/metrics', { json: false });
      const c = this._parseProm(prom);
      // Sum the mixer/transport counters that represent relayed bytes and
      // packets; metric names vary across hoprd versions.
      let packets = 0;
      let bytes = 0;
      for (const [k, v] of Object.entries(c)) {
        if (/packet|msg|message/i.test(k)) packets += v;
        if (/byte|traffic/i.test(k)) bytes += v;
      }
      if (packets) units.packets = packets;
      if (bytes) units.bytes_relayed = bytes;
    } catch (e) {
      errors.push(`metrics: ${e.message}`);
    }

    if (!refs.length && Object.keys(units).length === 1) {
      return { ok: false, error: `hoprd unreachable (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs.slice(0, 60), window_secs: windowSecs };
  }

  /** Session op: connect → return this node's HOPR peer id so the requester
   *  can reach it through its own hoprd/mixnet client. */
  async serve(op) {
    if (op === 'connect') {
      const addr = await this._api('/api/v3/account/addresses');
      const peer = addr?.hopr || addr?.peerId || addr?.native;
      if (!peer) throw new Error('hoprd address unavailable');
      return {
        result: { peer_id: peer, note: 'route through your own hoprd client to this peer' },
        units: { sessions: 1 },
        upstream_refs: [`hopr:${peer}`],
      };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
