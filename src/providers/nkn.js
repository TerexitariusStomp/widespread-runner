// nkn.js — NKN commercial relay-mining node provider (nknd).
//
// nknd exposes a local dashboard/API on :30003 returning node state
// (neighbors, relay messages, uptime, reward state). Real meter from the
// node's own reporting; the node's NKN pubkey/address is the upstream
// ref (relay rewards are on-chain).
//   GET :30003/          → dashboard JSON (shape varies by version)
//   WIDESPREAD_NKN_API   → override dashboard base

import { GenericProcessProvider } from './base.js';

export class NknProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('nkn', {
      mode: 'process',
      binary: 'nknd',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_NKN_IMAGE ?? null,
      dockerArgs: ['-p', '127.0.0.1:30003:30003', '-p', '30001:30001', '-p', '30002:30002'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'bandwidth',
      taskType: 411,
      rewardToken: 'NKN',
      rewardChain: 'nkn',
      resources: 'message relay bandwidth',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_NKN_API || 'http://127.0.0.1:30003';
    this.wallet = opts.wallet || process.env.WIDESPREAD_NKN_WALLET || '';
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    if (this.wallet) refs.push(`nkn:${this.wallet}`);

    // Dashboard surface — nknd serves JSON or an embedded status blob
    // depending on version; parse defensively.
    let state = null;
    try {
      const res = await fetch(this.api, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      try {
        state = JSON.parse(text);
      } catch {
        const m = text.match(/"?(?:currNode|node|status|state)"?\s*[:=]\s*"?([a-zA-Z]+)"?/i);
        if (m) state = { state: m[1] };
      }
    } catch (e) {
      errors.push(`dashboard: ${e.message}`);
    }

    if (state) {
      const s = state?.currNodeState || state?.node || state || {};
      const txt = JSON.stringify(s).toLowerCase();
      units.running = /persistfinished|started|running|online|mining/.test(txt) ? 1 : 0;
      const num = (...keys) => {
        for (const k of keys) {
          const n = Number(s[k] ?? state[k]);
          if (Number.isFinite(n)) return n;
        }
        return null;
      };
      const relayers = num('neighborCount', 'neighbors', 'relayCount', 'relayers');
      if (relayers !== null) units.relay_peers = relayers;
      const msgs = num('messageCount', 'messages', 'relayMessages', 'totalRelayCount');
      if (msgs !== null) units.messages_relayed = msgs;
      const height = num('height', 'blockHeight');
      if (height !== null) units.height = height;
      const pub = s.publicKey || s.pubkey || state.publicKey;
      if (pub) refs.push(`nkn:${pub}`);
      const addr = s.address || s.beneficiaryAddr || state.address;
      if (addr && !refs.includes(`nkn:${addr}`)) refs.push(`nkn:${addr}`);
    }

    if (!refs.length && units.running !== 1) {
      return { ok: false, error: `nknd unreachable (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs.slice(0, 20), window_secs: windowSecs };
  }

  /** Session op: connect → return this node's NKN address so the requester's
   *  own nkn-sdk client can reach it. NKN clients dial outbound only, so a
   *  NAT'd node is still reachable through the relay mesh. */
  async serve(op) {
    if (op === 'connect') {
      let addr = this.wallet;
      if (!addr) {
        try {
          const res = await fetch(this.api, { signal: AbortSignal.timeout(5000) });
          const state = await res.json();
          const s = state?.currNodeState || state?.node || state || {};
          addr = s.address || s.beneficiaryAddr || s.publicKey || s.pubkey || '';
        } catch (e) {
          throw new Error(`nknd unreachable: ${e.message}`);
        }
      }
      if (!addr) throw new Error('nknd address unavailable');
      return {
        result: { nkn_addr: addr, note: 'dial this address with nkn-sdk multiclient' },
        units: { sessions: 1 },
        upstream_refs: [`nkn:${addr}`],
      };
    }
    throw new Error(`serve('${op}') unsupported`);
  }
}
