// Ported from LocalChimera (AGPL-3.0) — sdk/src/miners/MysteriumProvider.js — © LocalChimera contributors
//
// MysteriumProvider — Mysterium Network VPN/exit node (myst daemon).
// metrics() reads the local tequilapi (default http://localhost:4050)
// and fails honestly when unreachable.

import path from 'node:path';
import { GenericProcessProvider } from './base.js';

export class MysteriumProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('mysterium', {
      mode: 'process',
      binary: 'myst',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_MYST_IMAGE ?? null,
      dockerArgs: [
        '--cap-add', 'NET_ADMIN',
        '-p', '5252:5252',
        '-p', '4449:4449',
        '-p', `${opts.tequilapiPort || 4050}:4050`,
      ],
      inlineArgs: ['service', '--agreed-terms-and-conditions'],
      envVars: {},
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'bandwidth',
      taskType: 411,
      rewardToken: 'MYST',
      rewardChain: 'polygon',
      resources: 'bandwidth (VPN relay/exit)',
      ...opts,
    });
    this.tequilapi = opts.tequilapi || process.env.WIDESPREAD_TEQUILAPI || 'http://localhost:4050';
    // Ensure the payout address reaches the node identity.
    this.envVars.MYSTERIUM_PAYOUT_ADDRESS = this.payoutAddress;
    if (!this.dockerArgs.some((a) => a === '-v')) {
      this.dockerArgs.push('-v', `${this.dataDir}:/var/lib/mysterium-node`);
    }
  }

  async _teq(pathname) {
    const res = await fetch(`${this.tequilapi}${pathname}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`tequilapi ${pathname}: HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Metered bandwidth from tequilapi:
   *   GET /sessions      → active/provider sessions (ids = upstream refs)
   *   GET /node/metrics  → cumulative byte counters
   */
  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    let sessions = [];
    let bytesServed = 0;

    try {
      const data = await this._teq('/sessions');
      sessions = Array.isArray(data) ? data : data?.sessions || [];
    } catch (e) {
      errors.push(`sessions: ${e.message}`);
    }

    try {
      const m = await this._teq('/node/metrics');
      // tequilapi metrics shape: { data: { bytesReceived, bytesSent, ... } }
      const d = m?.data || m || {};
      bytesServed = Number(d.bytesSent ?? d.bytes_sent ?? 0) + Number(d.bytesReceived ?? d.bytes_received ?? 0);
      if (!bytesServed && Array.isArray(d.sessionStats)) {
        for (const s of d.sessionStats) {
          bytesServed += Number(s.bytesSent || 0) + Number(s.bytesReceived || 0);
        }
      }
    } catch (e) {
      errors.push(`metrics: ${e.message}`);
    }

    if (errors.length === 2) {
      return { ok: false, error: `tequilapi unreachable (${errors.join('; ')})` };
    }

    const refs = sessions
      .map((s) => s.id || s.session_id || s.sessionId)
      .filter(Boolean)
      .map((id) => `mysterium:${String(id)}`);
    // If /node/metrics gave nothing, sum per-session counters instead.
    if (!bytesServed) {
      for (const s of sessions) {
        bytesServed += Number(s.bytesSent || s.bytes_sent || 0) + Number(s.bytesReceived || s.bytes_received || 0);
      }
    }

    return {
      ok: true,
      units: {
        bytes_served: bytesServed,
        sessions: sessions.length,
        uptime_secs: windowSecs,
      },
      upstream_refs: refs,
      window_secs: windowSecs,
    };
  }

  /**
   * Session ops — bandwidth is consumed through the native Mysterium
   * protocol: `connect` returns the node's provider identity + service
   * descriptor so the requester's own myst client can open a session;
   * `sessions` reports live session counters (the billable meter is the
   * daemon's own accounting, corroborated by session refs).
   */
  async serve(op /*, params */) {
    if (op === 'connect') {
      const ident = await this._teq('/identities/current').catch(() => null);
      const services = await this._teq('/services').catch(() => []);
      const list = Array.isArray(services) ? services : services?.services || [];
      const svc = list[0] || {};
      if (!svc.id && !svc.provider_id && !ident?.id) {
        throw new Error('myst node has no advertised service');
      }
      const providerId = svc.provider_id || svc.providerId || ident?.id;
      return {
        result: {
          provider_id: providerId,
          service_type: svc.type || 'wireguard',
          proposal: svc.proposal || svc,
          note: 'open the session with a native mysterium client against this provider id',
        },
        units: { sessions: 1 },
        upstream_refs: providerId ? [`mysterium:${providerId}`] : [],
      };
    }
    if (op === 'sessions') {
      const data = await this._teq('/sessions');
      const list = Array.isArray(data) ? data : data?.sessions || [];
      const ids = list.map((s) => s.id || s.session_id).filter(Boolean);
      return {
        result: { sessions: ids },
        units: {},
        upstream_refs: ids.slice(0, 20).map((id) => `mysterium:${id}`),
      };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
