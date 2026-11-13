# ROADMAP — production gate per network

Every shipped network has a real meter implementation in
`src/providers/*.js`: units come from the network's own daemon API,
CLI, on-chain state, or public explorer — never fabricated. Providers
fail honestly (`{ok:false}`) when the daemon is absent, so enabling a
network on a host that doesn't run it is safe.

The remaining per-network gate is **operator-side**: install the daemon,
provide any required config (keys, device ids, node addresses), and
confirm the meter against the live network. Code-side metering is
complete for every row below.

## Shipped

Shipped providers spawn the **host binary** by default where one exists
(`yagna`, `myst`, `btfs`, `anyone-relay`, `hostd`, `aioznode`, `hoprd`,
`nosana`, `sphnctl`, `sentinel-dvpncli` on PATH — install-managed supply
chain). Container-only networks (storj, theta) and container-mode
overrides take a **digest-pinned** ref via `WIDESPREAD_<NAME>_IMAGE` —
mutable tags are never shipped in defaults.

| network | taskType | resource | meter |
|---|---|---|---|
| golem | 410 | compute | `yagna activity/payment status --json`, fallback `GET :7465/me` |
| mysterium | 411 | bandwidth | tequilapi `:4050/sessions` + `/node/metrics` |
| btfs | 412 | storage | `:5001` `/stats/bw` + `/repo/stat` + `/pin/ls` |
| anyone | 411 | bandwidth | prometheus scrape at `WIDESPREAD_ANYONE_METRICS_URL`; otherwise liveness-only `challenge_only` |
| qvac-local | 402 | inference | per-request proof-of-inference receipts |
| storj | 412 | storage | node dashboard `:14002/api/sno` + `/api/sno/satellites` (bytes stored/served, satellite ids) |
| sia-hostd | 412 | storage | `:9980/api/metrics` prometheus + `/api/state/host` + `/api/contracts` (basic auth: `HOSTD_API_PASSWORD`) |
| theta-edge | 410 | compute | `edgelauncher.GetPastJobs` RPC `:15888` (completed/rewarded jobs + TFUEL) + `edgecore` liveness `:17888` |
| aioz | 410 | compute | `aioznode stats` + `reward balance` JSON (bytes, delivery_counter, ai_earned_counter) |
| hoprd | 411 | bandwidth | `:3001/api/v3/node/metrics` prometheus + `/channels` + `/account/addresses` (`HOPRD_API_KEY`) |
| nosana | 410 | compute | `nosana node view` on-chain record + node-log job counts; `nosana:<node_addr>` is chain-verifiable |
| ionet-worker | 410 | compute | public IO Explorer `api.io.solutions/v1/io-explorer/devices/<id>/details` (`WIDESPREAD_IONET_DEVICE_ID`) |
| sentinel-dvpn | 411 | bandwidth | `sentinel-dvpncli query sessions --node-addr` (on-chain bytes) + `api.health.sentinel.co` (`WIDESPREAD_SENTINEL_NODE_ADDR`) |
| spheron | 410 | compute | `sphnctl fizz status`; `challenge_only` — FN points are dashboard-only (`WIDESPREAD_SPHERON_FIZZ_ID`) |
| infernet | 402 | inference | `:4000/health` + `/info` + `/api/jobs` listing where exposed; `challenge_only` otherwise (`WIDESPREAD_INFERNET_URL`) |
| filecoin-pdp | 412 | storage | configured PDP proof endpoint (`WIDESPREAD_FILECOIN_PDP_API_URL` + `_PROVIDER`); `challenge_only` without it |

## Operator checklist per network

| network | operator must provide |
|---|---|
| storj | `WIDESPREAD_STORJ_IMAGE` (digest), `WIDESPREAD_STORJ_WALLET`, identity + storage dirs |
| sia-hostd | `hostd` binary or `WIDESPREAD_HOSTD_IMAGE`, `HOSTD_API_PASSWORD`, funded wallet + collateral |
| theta-edge | `WIDESPREAD_THETA_IMAGE` (digest), `WIDESPREAD_THETA_PASSWORD`, `~/.edgelauncher` data volume |
| aioz | `aioznode` binary + `WIDESPREAD_AIOZ_PRIVKEY` (privkey.json), data home |
| hoprd | `hoprd` binary or `WIDESPREAD_HOPRD_IMAGE`, `HOPRD_API_KEY`, funded safe + open channel |
| nosana | `@nosana/cli` (`npm i -g`), `WIDESPREAD_NOSANA_MARKET` + `WIDESPREAD_NOSANA_NODE` |
| ionet-worker | io.net worker installed by operator + `WIDESPREAD_IONET_DEVICE_ID` |
| sentinel-dvpn | `sentinel-dvpncli` + `WIDESPREAD_SENTINEL_NODE_ADDR` |
| spheron | `sphnctl` + fizz node registration + `WIDESPREAD_SPHERON_FIZZ_ID` |
| infernet | infernet-node deployment + `WIDESPREAD_INFERNET_URL` |
| filecoin-pdp | Curio/PDP stack + `WIDESPREAD_FILECOIN_PDP_API_URL` + `_PROVIDER` |

## Candidates (metered-code N/A — closed telemetry)

| network | blocker to pass the gate |
|---|---|
| netmind | telemetry is account-console only; no local or public meter. `challengeOnly` — flip `enabled:true` only if NetMind ships a verifiable endpoint. |

## Excluded (won't pass the gate, documented why)

| network | reason |
|---|---|
| grass / packetstream / dawn | closed consumer agents — no operator-verifiable metering, bandwidth claims unprovable |
| bittensor / gala | stake/license-gated — payout requires locked capital, not verifiable work |
| helium / hivemapper | hardware-gated — require vendor devices, not a general runner |

## Status

- All meter implementations are fixture-tested against documented API
  shapes (`test/providers.test.mjs`).
- Live-smoke verification on a real daemon remains an operator
  confirmation step per network — the code path reports honest failure
  until the daemon is present.
