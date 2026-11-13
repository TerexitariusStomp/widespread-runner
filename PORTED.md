# PORTED — provenance

Files ported from LocalChimera (`/home/shredder/Documents/localchimera/`).
LocalChimera is AGPL-3.0; ported code remains AGPL-3.0 and carries the
header `// Ported from LocalChimera (AGPL-3.0) — <source path> —
© LocalChimera contributors`.

| widespread-runner file | LocalChimera source | Notes |
|---|---|---|
| `src/providers/base.js` | `sdk/src/miners/GenericProcessProvider.js` | `CHIMERA_*` → `WIDESPREAD_*`, `~/.chimera/` → `~/.widespread/`, docker names `widespread-*`; added `metrics()` contract + host-mode binary spawn + `challenge_only` status |
| `src/providers/address.js` | `sdk/src/miners/protocol-address.js` | kept `getProtocolPayoutAddress` (EVM), added `getProtocolClaimant` (NEAR `WIDESPREAD_CLAIMANT`) |
| `src/providers/golem.js` | `sdk/src/miners/GolemProvider.js` | now extends the generic base; added real `metrics()` via yagna CLI / `:7465/me` fallback |
| `src/providers/mysterium.js` | `sdk/src/miners/MysteriumProvider.js` | extends base; `metrics()` via tequilapi `:4050` |
| `src/providers/anyone.js` | `sdk/src/miners/AnyoneProtocolProvider.js` | extends base; honest `metrics()` — scraped counters when `WIDESPREAD_ANYONE_METRICS_URL` set, else liveness-only + `challenge_only` |
| `src/providers/btfs.js` | `sdk/src/miners/BtfsStorageProvider.js` | **partial port**: daemon lifecycle + storage ops + `metrics()` kept; Robinhood-chain escrow job poller, relay/signer `_sendToChain`, and settlement monitor intentionally dropped (that market is not part of Widespread) |
| `src/btfs.js` | `sdk/src/storage/BtfsClient.js` | kept structurally; added `bwStats`/`repoStat`/`pinArtifact` |
| `src/metering/sla.js` | `qvac/src/inference/SLAEnforcer.js` | `p-timeout` → inline `pTimeout`; `Logger` → `src/log.js` |
| `src/metering/meter.js` | — | new thin aggregator (spec-driven, no source) |
| `src/metering/probe.js` | `qvac/src/inference/CapabilityProber.js` | source probed remote `/.well-known/capabilities`; this is the host-side capability probe the spec needs — same role, different surface |
| `src/reputation/receipts.js` | `qvac/src/inference/ReceiptGossip.js` | p2p channel → bridge `POST /api/coordinator/receipts` + local store; added `receiptId`/`signReceipt`/`verifyReceipt`/`postReceipt` via `@noble/ed25519` |
| `src/qvac/inference_layer.js` | `qvac/src/inference/QVACInferenceLayer.js` | headless: `@mlc-ai/web-llm`/webview engine → `LocalLLM` (wllama, optional dep); failures report offline, no fallback text |
| `src/qvac/local_llm.js` | `qvac/src/inference/LocalLLM.js` | `@huggingface/transformers` → lazy `@wllama/wllama` (optionalDependency) |
| `src/qvac/model_registry.js` | `qvac/src/inference/ModelRegistry.js` | `@huggingface/hub` now lazy in `discoverFromHub()` |
| `src/qvac/token_meter.js` | `qvac/src/inference/TokenMeter.js` | `gpt-tokenizer` → chars/4 estimate (flagged `estimated:true`) |
| `src/qvac/inference_queue.js` | `qvac/src/inference/InferenceQueue.js` | `p-queue`/`p-timeout` → inline implementations |
| `src/qvac/proof_of_inference.js` | `qvac/src/inference/ProofOfInference.js` | `viem`/secp256k1 → `@noble/ed25519`; `keccak256` → sha256 Merkle leaves |
| `src/volunteer.js` | — | new: coordinator WS client (spec) |
| `src/widespread.js` | — | new: feed → resource receipts + task claims (spec) |
| `src/log.js` | `sdk/src/core/Logger.js` (role) | tiny `log/warn/error` helpers; `WIDESPREAD_LOG_LEVEL` |

## Env renames

| LocalChimera | widespread-runner |
|---|---|
| `CHIMERA_PRIVACY_MODE` | `WIDESPREAD_PRIVACY_MODE` |
| `CHIMERA_PROTOCOL_PAYOUT_ADDRESS` | `WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS` |
| `CHIMERA_LOG_LEVEL` | `WIDESPREAD_LOG_LEVEL` |
| `CHIMERA_*_DIR` | `WIDESPREAD_*_DIR` / `~/.widespread/` |
| — | `WIDESPREAD_CLAIMANT` (NEAR account for claims) |
| — | `WIDESPREAD_COORDINATOR_URL` (volunteer ws) |
| — | `WIDESPREAD_QVAC_MODEL` / `WIDESPREAD_QVAC_MODEL_FILE` |
| — | `WIDESPREAD_ANYONE_METRICS_URL` |
| — | `WIDESPREAD_TEQUILAPI`, `WIDESPREAD_YAGNA_API`, `BTFS_API_URL` |
| — | `TASK_HANDLER` (JSON map domain→shell command) |
