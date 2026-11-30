// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/ProofOfInference.js — © LocalChimera contributors
//
// ProofOfInference — cryptographic proof-of-inference receipts.
//
// Dependency swap vs source: viem/secp256k1 → @noble/ed25519 (already a
// runner dep); keccak256 → sha256 for the Merkle leaves. Everything else —
// hash-chained receipts, portable verify — is preserved.

import crypto from 'node:crypto';
import { signAsync, verifyAsync, getPublicKeyAsync } from '@noble/ed25519';
import { log } from '../log.js';

const TAG = 'ProofOfInference';
const te = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export class ProofOfInference {
  constructor(config = {}) {
    this.privateKey = config.privateKey || null; // 32-byte Uint8Array seed
    this.pubkeyHex = null;
    this.previousHash = null;
    this.receiptCount = 0;
    this._chainFile = config.chainFile || null;
  }

  async init() {
    if (!this.privateKey) {
      this.privateKey = crypto.randomBytes(32);
    }
    this.pubkeyHex = hex(await getPublicKeyAsync(this.privateKey));
    log(TAG, 'PoI ed25519 keypair initialized');
    return this;
  }

  /** Merkle root over receipt fields (sha256 leaves, sorted — as upstream).
   * `backend` + `toks` ride as extra leaves: the receipt now commits to
   * WHICH engine produced the output at what throughput — the evidence
   * tier EVOLVE/AFTUNE formalized (a receipt can attest "llama-server
   * CUDA, 41.2 tok/s", not just "a model ran"). */
  _merkleRoot({ promptHash, outputHash, modelId, timestamp, routeId, backend, toks }) {
    const leaves = [
      Buffer.from(promptHash, 'hex'),
      Buffer.from(outputHash, 'hex'),
      Buffer.from(modelId || 'unknown', 'utf-8'),
      Buffer.from(BigInt(timestamp).toString(16).padStart(64, '0'), 'hex'),
      Buffer.from(routeId || '', 'utf-8'),
      Buffer.from(backend || 'unknown', 'utf-8'),
      Buffer.from(String(toks ?? 0), 'utf-8'),
    ].sort(Buffer.compare);

    let level = leaves;
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        const left = level[i];
        const right = level[i + 1] || level[i];
        next.push(Buffer.from(sha256Hex(Buffer.concat([left, right])), 'hex'));
      }
      level = next;
    }
    return level[0].toString('hex');
  }

  async _sign(msgHash) {
    return hex(await signAsync(te.encode(`poi:${msgHash}`), this.privateKey));
  }

  /** Verify a signature over the merkle root against a pubkey. */
  static async verify(msgHash, signature, pubkeyHex) {
    try {
      return await verifyAsync(
        Buffer.from(signature, 'hex'),
        te.encode(`poi:${msgHash}`),
        Buffer.from(pubkeyHex, 'hex'),
      );
    } catch {
      return false;
    }
  }

  getPublicKeyHex() {
    return this.pubkeyHex || '';
  }

  /** Generate a hash-chained proof-of-inference receipt. */
  async generateReceipt({ prompt, output, modelId, routeId, durationMs, tokensGenerated,
                          backend, toks, evidenceTier, tdx }) {
    if (!this.pubkeyHex) await this.init();
    const timestamp = Date.now();
    const promptHash = sha256Hex(prompt || '');
    const outputHash = sha256Hex(output || '');
    const tokRate = toks ?? (tokensGenerated && durationMs
      ? +(tokensGenerated / (durationMs / 1000)).toFixed(1) : 0);
    const merkleRoot = this._merkleRoot({ promptHash, outputHash, modelId, timestamp,
      routeId, backend, toks: tokRate });
    const signature = await this._sign(merkleRoot);

    const receipt = {
      version: 2,
      sigScheme: 'ed25519',
      timestamp,
      routeId: routeId || '',
      modelId: modelId || 'unknown',
      promptHash,
      outputHash,
      merkleRoot,
      signature,
      signerPubkey: this.pubkeyHex,
      previousHash: this.previousHash,
      chainIndex: this.receiptCount,
      durationMs,
      tokensGenerated,
      backend: backend || 'unknown',
      toks: tokRate,
      // Evidence tier (EVOLVE/AFTUNE semantics): "signed" = operator-key
      // attestation over the receipt; "tdx-attested" = a TDX quote
      // binds the receipt to measured execution — set only when a real
      // quote is supplied, never asserted.
      evidenceTier: tdx ? 'tdx-attested' : (evidenceTier || 'signed'),
      ...(tdx ? { tdx } : {}),
    };

    this.previousHash = sha256Hex(JSON.stringify(receipt));
    this.receiptCount++;
    return receipt;
  }

  /** Verify a receipt independently. */
  static async verifyReceipt(receipt) {
    if (!receipt?.merkleRoot || !receipt?.signature || !receipt?.signerPubkey) {
      return { valid: false, reason: 'Missing fields' };
    }
    const sigValid = await ProofOfInference.verify(
      receipt.merkleRoot, receipt.signature, receipt.signerPubkey,
    );
    if (!sigValid) return { valid: false, reason: 'Signature invalid' };
    return { valid: true, chainIndex: receipt.chainIndex, timestamp: receipt.timestamp };
  }

  getStatus() {
    return {
      enabled: true,
      receiptCount: this.receiptCount,
      publicKey: this.pubkeyHex ? `${this.pubkeyHex.slice(0, 24)}...` : null,
      previousHash: this.previousHash ? `${this.previousHash.slice(0, 16)}...` : null,
    };
  }
}
