// offers.js — provider-priced resource offers, Ed25519-signed like receipts.
//
// An offer declares what a node sells, at what price, in which native unit.
// REGISTER carries offers[]; the coordinator stores them and serves them
// ranked at /api/offers. Operators price their own offers:
//   WIDESPREAD_OFFER_<NAME>=<price_near_per_unit>[/<unit>[/<quota_max>]]
//   e.g. WIDESPREAD_OFFER_BTFS=0.001/bytes_month/10737418240
// No price config → no offer (providers price themselves — the protocol
// never sets a floor/ceiling).
//
// Signature scheme mirrors receipts: id = sha256(canonical(body)),
// sig = ed25519 over `widespread-offer:<id>` under the volunteer seed —
// so an offer can only be minted by the node whose DID it names.

import { getPublicKeyAsync, signAsync } from '@noble/ed25519';
import { canonicalJson } from './reputation/receipts.js';
import { log } from './log.js';

const TAG = 'offers';
const te = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

const sha256Hex = async (s) =>
  hex(await crypto.subtle.digest('SHA-256', te.encode(s)));

/** Native billing unit per resource kind — used when the operator's
 *  WIDESPREAD_OFFER_* value omits an explicit unit. */
export const DEFAULT_UNITS = {
  inference: 'tokens',
  storage: 'bytes_month',
  bandwidth: 'bytes_relayed',
  compute: 'tasks',
};

/** Parse `WIDESPREAD_OFFER_<NAME>` = `<price>[/<unit>[/<quota_max>]]`.
 *  Returns null when unset or malformed — no config, no offer. */
export function offerConfigFor(name, env = process.env) {
  const raw = env[`WIDESPREAD_OFFER_${name.toUpperCase().replace(/-/g, '_')}`];
  if (!raw) return null;
  const [price, unit, quotaMax] = String(raw).split('/');
  if (!price || !Number.isFinite(Number(price)) || Number(price) < 0) return null;
  return {
    price: Number(price),
    unit: unit || null,
    quotaMax: quotaMax !== undefined && quotaMax !== '' ? Number(quotaMax) : undefined,
  };
}

/** Unsigned offer body for one provider. The provider's own offerSpec()
 *  supplies kind/unit/endpoint_hint/terms/tee; operator config supplies
 *  price (and may override unit/quota). Returns null when unpriced or the
 *  provider declines to offer (offerSpec() → null, e.g. challengeOnly). */
export function buildOfferBody(provider, identity) {
  const spec = typeof provider.offerSpec === 'function' ? provider.offerSpec() : null;
  if (!spec) return null;
  const cfg = offerConfigFor(provider.name);
  if (!cfg) return null;
  const kind = spec.kind || provider.resourceKind || null;
  return {
    node_did: identity.did,
    network: provider.name,
    kind,
    unit: cfg.unit || spec.unit || DEFAULT_UNITS[kind] || 'units',
    price_near_per_unit: cfg.price,
    quota_max: cfg.quotaMax ?? spec.quota_max ?? 0,
    endpoint_hint: spec.endpoint_hint || null,
    terms: spec.terms || null,
    tee: !!spec.tee,
    issued_at: Math.floor(Date.now() / 1000),
  };
}

/** Sign an offer body — `{...body, id, pubkey, sig}` where id is the
 *  canonical-body sha256 and sig covers `widespread-offer:<id>`. */
export async function signOffer(body, seedB64) {
  const seed = Buffer.from(seedB64, 'base64');
  const pubkey = await getPublicKeyAsync(seed);
  const id = await sha256Hex(canonicalJson(body));
  const sig = await signAsync(te.encode(`widespread-offer:${id}`), seed);
  return { ...body, id, pubkey: hex(pubkey), sig: hex(sig) };
}

/** Build + sign offers for every priced, offerable provider. */
export async function buildOffers(providers, identity) {
  const out = [];
  for (const p of providers) {
    try {
      const body = buildOfferBody(p, identity);
      if (!body) continue;
      out.push(await signOffer(body, identity.seedB64));
    } catch (e) {
      log(TAG, `${p?.name || '?'}: offer skipped — ${e.message}`);
    }
  }
  return out;
}
