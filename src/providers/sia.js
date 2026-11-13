// sia.js — Sia hostd storage provider.
//
// hostd exposes :9980 with basic auth (HOSTD_API_PASSWORD). Real meter:
//   GET /api/metrics    → Prometheus text (storage/contract counters)
//   GET /api/state/host → host public key (upstream ref)
//   POST /api/contracts → contract query for active contract ids
// Binary `hostd` preferred; WIDESPREAD_HOSTD_IMAGE (digest-pinned) optional.
// hostd needs a wallet seed + collateral to earn — operator concern, we
// never hold keys; metrics() reports only what the API returns.

import { GenericProcessProvider } from './base.js';

function basicAuth(password) {
  // hostd basic auth: any username, API password
  return `Basic ${Buffer.from(`:${password}`).toString('base64')}`;
}

export class SiaHostdProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    const apiPort = opts.apiPort || 9980;
    super('sia-hostd', {
      mode: 'process',
      binary: 'hostd',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_HOSTD_IMAGE ?? null,
      dockerArgs: ['-p', `127.0.0.1:${apiPort}:9980`, '-p', '9981:9981', '-p', '9984:9984'],
      requires: opts.requires ?? [],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'SC',
      rewardChain: 'sia',
      resources: 'disk storage to the Sia network',
      ...opts,
    });
    this.api = opts.api || process.env.WIDESPREAD_HOSTD_API || `http://127.0.0.1:${apiPort}`;
    this.password = opts.password || process.env.HOSTD_API_PASSWORD || process.env.WIDESPREAD_HOSTD_API_PASSWORD || '';
  }

  _headers() {
    const h = { accept: 'application/json' };
    if (this.password) h.authorization = basicAuth(this.password);
    return h;
  }

  async _api(pathname, init = {}) {
    const res = await fetch(`${this.api}${pathname}`, {
      ...init,
      headers: { ...this._headers(), ...(init.headers || {}) },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status}`);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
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

    // host identity → upstream ref (public key, verifiable on-chain)
    try {
      const state = await this._api('/api/state/host');
      const pk = state?.publicKey || state?.host?.publicKey || state?.netAddress;
      if (pk) refs.push(`sia:${pk}`);
    } catch (e) {
      errors.push(`state: ${e.message}`);
    }

    // Prometheus counters — sum storage + contract families whatever the
    // exact names are on this hostd version.
    try {
      const prom = await this._api('/api/metrics');
      const c = this._parseProm(typeof prom === 'string' ? prom : JSON.stringify(prom));
      let storage = 0;
      let contracts = 0;
      for (const [k, v] of Object.entries(c)) {
        if (/storage.*(bytes|used|contract)/i.test(k) && !/avail|total|free|capacity/i.test(k)) storage += v;
        if (/contract/i.test(k) && /(active|count|total)/i.test(k)) contracts += v;
      }
      if (storage) units.bytes_stored = storage;
      if (contracts) units.contracts = contracts;
    } catch (e) {
      errors.push(`metrics: ${e.message}`);
    }

    // Active contract ids → upstream refs (verifiable on Sia chain)
    try {
      const res = await this._api('/api/contracts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ statuses: ['active'], limit: 50 }),
      });
      for (const ct of res?.contracts || res || []) {
        const id = ct?.id || ct?.contractID || ct?.revision?.contractID;
        if (id) refs.push(`sia:${id}`);
      }
    } catch (e) {
      errors.push(`contracts: ${e.message}`);
    }

    if (!refs.length && !units.bytes_stored && !units.contracts) {
      return { ok: false, error: `hostd unreachable (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs, window_secs: windowSecs };
  }
}
