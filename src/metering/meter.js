// meter.js — thin aggregator over provider metrics().
// Pulls each provider's metered-units snapshot and groups it by
// resource_kind for resource-market receipts. Providers that report
// {ok:false} are surfaced honestly, never zero-filled.

import { debug } from '../log.js';

const TAG = 'meter';

/**
 * Collect metrics() from every provider.
 * @param {Array} providers - objects with .metrics(), .name, optional .resourceKind
 * @returns {Promise<{window_secs:number, by_resource:Object, providers:Array}>}
 */
export async function meterAll(providers, { windowSecs = 3600 } = {}) {
  const providersOut = [];
  const byResource = {};

  for (const p of providers) {
    const kind = p.resourceKind || p.resource_kind || 'unknown';
    let m = null;
    try {
      m = await p.metrics();
    } catch (e) {
      m = { ok: false, error: e.message };
    }

    if (!m) {
      providersOut.push({ name: p.name, resource_kind: kind, metered: false });
      continue;
    }

    providersOut.push({ name: p.name, resource_kind: kind, metered: !!m.ok, metrics: m });

    if (m.ok) {
      if (!byResource[kind]) {
        byResource[kind] = { units: {}, upstream_refs: [] };
      }
      for (const [k, v] of Object.entries(m.units || {})) {
        if (typeof v === 'number') {
          byResource[kind].units[k] = (byResource[kind].units[k] || 0) + v;
        }
      }
      for (const r of m.upstream_refs || []) {
        if (!byResource[kind].upstream_refs.includes(r)) {
          byResource[kind].upstream_refs.push(r);
        }
      }
      if (m.challenge_only) byResource[kind].challenge_only = true;
    } else {
      debug(TAG, `${p.name} meter failed: ${m.error}`);
    }
  }

  return { window_secs: windowSecs, by_resource: byResource, providers: providersOut };
}

/**
 * Sleep for a metering window, then return the elapsed seconds actually
 * observed (drift-safe, used as receipt period_secs).
 */
export async function sampleWindow(secs) {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, secs * 1000));
  return Math.round((Date.now() - start) / 1000);
}
