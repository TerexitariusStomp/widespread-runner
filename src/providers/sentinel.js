// sentinel.js — Sentinel dVPN node provider (sentinel-dvpncli).
//
// Sessions (with bytes) are on-chain records — the real meter is a chain
// query against the node's address:
//   sentinel-dvpncli query sessions --node-addr <addr> --output-format json
// plus the public health endpoint as liveness:
//   https://api.health.sentinel.co/v1/records/<node_addr>
// Upstream refs: sentinel:<session_id>, sentinel:<node_addr> — both
// publicly verifiable. WIDESPREAD_SENTINEL_NODE_ADDR sets the address.

import { execFile } from 'node:child_process';
import { GenericProcessProvider } from './base.js';

function execJson(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`${cmd}: invalid JSON`));
      }
    });
  });
}

export class SentinelProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('sentinel-dvpn', {
      mode: 'process',
      binary: 'sentinel-dvpncli',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_SENTINEL_IMAGE ?? null,
      dockerArgs: ['--cap-add', 'NET_ADMIN'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'bandwidth',
      taskType: 411,
      rewardToken: 'DVPN',
      rewardChain: 'sentinel',
      resources: 'dVPN exit bandwidth',
      ...opts,
    });
    this.cli = opts.cli || process.env.WIDESPREAD_SENTINEL_CLI || 'sentinel-dvpncli';
    this.nodeAddr = opts.nodeAddr || process.env.WIDESPREAD_SENTINEL_NODE_ADDR || '';
    this.rpcAddrs = opts.rpcAddrs || process.env.WIDESPREAD_SENTINEL_RPC || 'https://rpc.sentinel.co:443';
    this.healthApi = opts.healthApi || process.env.WIDESPREAD_SENTINEL_HEALTH_API || 'https://api.health.sentinel.co';
  }

  _sumBandwidth(obj) {
    // session records carry bandwidth in varying shapes across versions
    const n = (v) => {
      if (v == null) return 0;
      if (typeof v === 'number') return v;
      if (typeof v === 'string') return Number(v) || 0;
      if (typeof v === 'object') return this._sumBandwidth(v);
      return 0;
    };
    let total = 0;
    for (const [k, v] of Object.entries(obj || {})) {
      if (/bandwidth|bytes|download|upload/i.test(k)) total += n(v);
    }
    return total;
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    if (this.nodeAddr) refs.push(`sentinel:${this.nodeAddr}`);

    // On-chain sessions for this node — bytes + session ids are public
    // chain state, the strongest metering available.
    if (this.nodeAddr) {
      try {
        const out = await execJson(this.cli, [
          'query', 'sessions',
          '--node-addr', this.nodeAddr,
          '--output-format', 'json',
          '--rpc.addrs', this.rpcAddrs,
        ]);
        const sessions = out?.sessions || out?.result || (Array.isArray(out) ? out : []);
        units.sessions = sessions.length;
        let bytes = 0;
        for (const s of sessions) {
          const id = s?.id || s?.session_id || s?.address;
          if (id) refs.push(`sentinel:${id}`);
          bytes += this._sumBandwidth(s);
        }
        if (bytes) units.bytes_served = bytes;
      } catch (e) {
        errors.push(`sessions: ${e.message}`);
      }

      // Public health record — liveness + reachability, upstream-verifiable.
      try {
        const res = await fetch(`${this.healthApi}/v1/records/${this.nodeAddr}`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const rec = (await res.json())?.result;
          if (rec) units.healthy = rec.ok === true && rec.status === 1 ? 1 : 0;
        }
      } catch (e) {
        errors.push(`health: ${e.message}`);
      }
    } else {
      errors.push('node_addr: WIDESPREAD_SENTINEL_NODE_ADDR not set');
    }

    if (!refs.length) {
      return { ok: false, error: `sentinel node unconfigured (${errors.join('; ')})` };
    }
    if (!units.sessions && !units.bytes_served && units.healthy !== 1 && errors.length) {
      return { ok: false, error: `sentinel metering failed (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs.slice(0, 60), window_secs: windowSecs };
  }

  /** Session op: connect → return this node's Sentinel address so the
   *  requester's own dVPN client can subscribe a session to it. */
  async serve(op) {
    if (op === 'connect') {
      if (!this.nodeAddr) throw new Error('WIDESPREAD_SENTINEL_NODE_ADDR not set');
      return {
        result: { node_addr: this.nodeAddr, note: 'open a session with a sentinel client against this node address' },
        units: { sessions: 1 },
        upstream_refs: [`sentinel:${this.nodeAddr}`],
      };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
