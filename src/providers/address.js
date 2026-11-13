// Ported from LocalChimera (AGPL-3.0) — sdk/src/miners/protocol-address.js — © LocalChimera contributors
//
// Shared protocol payout address for external DePIN miners.
//
// All miner providers use this public address (or the operator-supplied
// WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS) for receiving network rewards.
// No provider should ever ask for, store, or expose a private key.

export const DEFAULT_PROTOCOL_PAYOUT_ADDRESS = '0x7eB4A545F875FC1Da252661d31a3e28e67bf723f';

/**
 * EVM payout address for DePIN network rewards (GLM, MYST, ANYONE, …).
 * This is a public address only — never key material.
 */
export function getProtocolPayoutAddress(opts = {}) {
  return (
    opts.payoutAddress ||
    opts.rewardAddress ||
    opts.evmAddress ||
    process.env.WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS ||
    DEFAULT_PROTOCOL_PAYOUT_ADDRESS
  );
}

/**
 * NEAR account the Widespread protocol pays claims to.
 * Empty string when unset — callers must handle the unclaimed case honestly.
 */
export function getProtocolClaimant(opts = {}) {
  return opts.claimant || process.env.WIDESPREAD_CLAIMANT || '';
}
