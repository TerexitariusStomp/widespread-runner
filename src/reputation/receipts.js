// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/ReceiptGossip.js — © LocalChimera contributors
//
// Receipt store + gossip for metered-work receipts.
// The upstream p2p broadcast channel is replaced by the Widespread bridge:
// broadcast() = local store + POST /api/coordinator/receipts.
//
// Added on top of the port: canonical-JSON receipt ids, Ed25519
// sign/verify via @noble/ed25519 (already a dep).

import { EventEmitter } from 'node:events';
import { signAsync, verifyAsync, getPublicKeyAsync } from '@noble/ed25519';

const te = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

async function sha256Hex(data) {
  return hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? te.encode(data) : data));
}

/** Stable content id for a receipt (canonical form, minus signature fields). */
export async function receiptId(receipt) {
  const { sig, signature, pubkey, id, ...body } = receipt || {};
  return sha256Hex(canonicalJson(body));
}

/**
 * Sign a receipt with an Ed25519 key.
 * @param {object} receipt - unsigned receipt body
 * @param {string} privateKeyB64 - base64 of the 32-byte Ed25519 seed
 * @returns {Promise<object>} receipt + {id, pubkey, sig}
 */
export async function signReceipt(receipt, privateKeyB64) {
  const seed = Buffer.from(privateKeyB64, 'base64');
  if (seed.length !== 32) throw new Error('privateKeyB64 must decode to a 32-byte ed25519 seed');
  const pubkey = await getPublicKeyAsync(seed);
  const id = await receiptId(receipt);
  const payload = `widespread-receipt:${id}`;
  const sig = await signAsync(te.encode(payload), seed);
  return { ...receipt, id, pubkey: hex(pubkey), sig: hex(sig) };
}

/** Verify a signed receipt's Ed25519 signature. */
export async function verifyReceipt(signed) {
  try {
    if (!signed?.sig || !signed?.pubkey) return { valid: false, reason: 'missing signature fields' };
    const id = await receiptId(signed);
    if (signed.id && signed.id !== id) return { valid: false, reason: 'id mismatch' };
    const payload = `widespread-receipt:${id}`;
    const ok = await verifyAsync(
      Buffer.from(signed.sig, 'hex'),
      te.encode(payload),
      Buffer.from(signed.pubkey, 'hex'),
    );
    return ok ? { valid: true, id } : { valid: false, reason: 'bad signature' };
  } catch (e) {
    return { valid: false, reason: e.message };
  }
}

/** POST a signed receipt to the bridge coordinator channel. */
export async function postReceipt(bridgeBase, receipt) {
  const res = await fetch(`${bridgeBase}/api/coordinator/receipts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(receipt),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON body */ }
  if (!res.ok) throw new Error(`receipt post: HTTP ${res.status} ${text.slice(0, 200)}`);
  return data;
}

export class ReceiptGossip extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = config;
    this.receipts = new Map();
    this.bridgeBase = config.bridgeBase || process.env.BRIDGE_BASE || '';
    this.started = false;
  }

  // Source API had initialize({p2p}); kept for shape parity, p2p optional.
  initialize({ p2p } = {}) {
    this.p2p = p2p;
  }

  async start() {
    if (this.p2p?.onMessage) {
      this.p2p.onMessage('receipt-gossip', (msg) => this._handleReceipt(msg));
    }
    this.started = true;
  }

  async stop() {
    this.started = false;
  }

  /**
   * Store locally, then gossip: p2p channel when present, bridge endpoint
   * otherwise. Bridge failures surface as 'post-error' events — receipts
   * stay in the local store for retry.
   */
  async broadcast(receipt) {
    this.receipts.set(receipt.id, receipt);
    this.emit('receipt', receipt);
    if (this.p2p?.broadcast) {
      this.p2p.broadcast('receipt-gossip', receipt);
    }
    if (this.bridgeBase) {
      try {
        await postReceipt(this.bridgeBase, receipt);
        this.emit('posted', receipt);
      } catch (e) {
        this.emit('post-error', { receipt, error: e.message });
      }
    }
    return receipt;
  }

  _handleReceipt(receipt) {
    if (this.receipts.has(receipt.id)) return;
    this.receipts.set(receipt.id, receipt);
    this.emit('receipt', receipt);
  }

  getReceipts() {
    return Array.from(this.receipts.values());
  }

  getStats() {
    return { started: this.started, receipts: this.receipts.size };
  }
}
