// filecoin-pdp.js — Filecoin PDP (Proof of Data Possession) provider.
//
// PDP proofs are submitted on-chain (PDPVerifier contract on FOC). The
// operator runs the Curio/PDP stack; metering reads proof activity via a
// configured endpoint:
//   WIDESPREAD_FILECOIN_PDP_API_URL  → JSON endpoint returning proof/deal
//                                    counts for the provider
//   WIDESPREAD_FILECOIN_PDP_PROVIDER → provider id/address → upstream ref
// Without a configured endpoint the provider reports liveness-honest
// failure — never fabricated proof counts (challenge_only by design).

import { GenericProcessProvider } from './base.js';

export class FilecoinPdpProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('filecoin-pdp', {
      mode: 'api',
      requiresDir: false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'FIL',
      rewardChain: 'filecoin',
      resources: 'hot storage with possession proofs',
      ...opts,
    });
    this.apiUrl = opts.apiUrl || process.env.WIDESPREAD_FILECOIN_PDP_API_URL || '';
    this.providerId = opts.providerId || process.env.WIDESPREAD_FILECOIN_PDP_PROVIDER || '';
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const refs = this.providerId ? [`filecoin-pdp:${this.providerId}`] : [];
    if (!this.apiUrl) {
      return { ok: false, error: 'WIDESPREAD_FILECOIN_PDP_API_URL not set' };
    }

    let data = null;
    try {
      const res = await fetch(this.apiUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (e) {
      return { ok: false, error: `pdp endpoint unreachable (${e.message})` };
    }

    const d = data?.data || data || {};
    const units = { uptime_secs: windowSecs };
    const num = (...keys) => {
      for (const k of keys) {
        const n = typeof d[k] === 'string' ? parseFloat(d[k]) : Number(d[k]);
        if (Number.isFinite(n)) return n;
      }
      return null;
    };
    const proofs = num('proofs', 'proof_count', 'pdp_proofs', 'proved_epochs');
    if (proofs !== null) units.proofs = proofs;
    const deals = num('deals', 'deal_count', 'data_sets', 'datasets');
    if (deals !== null) units.deals = deals;
    const bytes = num('bytes_stored', 'raw_byte_power', 'piece_bytes', 'data_bytes');
    if (bytes !== null) units.bytes_stored = bytes;

    for (const id of d.proof_ids || d.deal_ids || d.data_set_ids || []) {
      refs.push(`filecoin-pdp:${id}`);
    }

    const out = { ok: true, units, upstream_refs: refs.slice(0, 60), window_secs: windowSecs };
    if (proofs === null) out.challenge_only = true;
    return out;
  }
}
