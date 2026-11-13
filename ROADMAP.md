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
| netmind | 410 | compute | account API `api.netmind.ai/v1/rentgpu/machines` (up_time, online_rate, net speeds) |
| bee | 412 | storage | bee API `:1633` — `/chequebook/cheque` payment proofs + `/reservestate` + `/addresses` |
| autonomi | 412 | storage | `antctl status --details` + optional prometheus metrics server |
| akash | 410 | compute | public provider `:8443/status` (leases, inventory, bid orders) |
| arweave | 412 | storage | `:1984/info` + `/metrics` prometheus |
| gaianet | 402 | inference | `gaianet info` + `:8080/v1/models`; `challenge_only` for request counts |
| nkn | 411 | bandwidth | nknd dashboard `:30003` (relay state, neighbors, height) |

## Requestor flows (serve-side submission)

Scheduler-gated networks can't serve bytes on demand — the node instead
submits the requestor job through the network's own client and returns
the on-chain job/lease ref as proof. Settlement still flows through our
escrow: requester pays the node, the node's own wallet/credits pay the
network.

| network | serve() ops | client | proof ref |
|---|---|---|---|
| nosana | `submit` (job def → `nosana job post`), `status` (`job get`) | `@nosana/cli` | `nosana:<job_id>` on-chain |
| akash | `deploy` (SDL → `akt deploy`), `status` | `akt` / `provider-services` | `akash:dseq:<n>`, `akash:provider:<addr>` |
| netmind-infer | `infer` (OpenAI-compat chat → `api.netmind.ai/inference-api/v1`) | HTTPS + `WIDESPREAD_NETMIND_INFER_KEY` | `netmind:<request_id>` |
| golem / theta / aioz / ionet / netmind-gpu | any op → `serveViaHelper` | `WIDESPREAD_<NAME>_REQUESTOR` operator agent (JSON stdin/stdout) | helper-reported `net:<id>` |
| spheron | — | `challenge_only` by design (dashboard-only telemetry) | — |

**Requestor-helper contract** (`serveViaHelper` in `base.js`): the env
var points to an executable that reads one JSON line
`{op, params, session}` on stdin and writes one JSON response
`{result?, units?, upstream_refs?}` on stdout. Nonzero exit, timeout
(10 min), or invalid JSON fails the call honestly. No helper configured
→ `offerSpec()` returns null → the network never advertises an offer.
This is how golem-js requestor apps, theta edgecloud clients, or any
future requestor daemon plug in without custom per-network code.

## Operator checklist per network

| network | operator must provide |
|---|---|
| storj | `WIDESPREAD_STORJ_IMAGE` (digest), `WIDESPREAD_STORJ_WALLET`, identity + storage dirs |
| sia-hostd | `hostd` binary or `WIDESPREAD_HOSTD_IMAGE`, `HOSTD_API_PASSWORD`, funded wallet + collateral |
| theta-edge | `WIDESPREAD_THETA_IMAGE` (digest), `WIDESPREAD_THETA_PASSWORD`, `~/.edgelauncher` data volume |
| aioz | `aioznode` binary + `WIDESPREAD_AIOZ_PRIVKEY` (privkey.json), data home |
| hoprd | `hoprd` binary or `WIDESPREAD_HOPRD_IMAGE`, `HOPRD_API_KEY`, funded safe + open channel |
| nosana | `@nosana/cli` (`npm i -g`), `WIDESPREAD_NOSANA_MARKET` + `WIDESPREAD_NOSANA_NODE`; requestor submits need nosana credits on the node's account |
| ionet-worker | io.net worker installed by operator + `WIDESPREAD_IONET_DEVICE_ID` |
| sentinel-dvpn | `sentinel-dvpncli` + `WIDESPREAD_SENTINEL_NODE_ADDR` |
| spheron | `sphnctl` + fizz node registration + `WIDESPREAD_SPHERON_FIZZ_ID` |
| infernet | infernet-node deployment + `WIDESPREAD_INFERNET_URL` |
| filecoin-pdp | Curio/PDP stack + `WIDESPREAD_FILECOIN_PDP_API_URL` + `_PROVIDER` |
| netmind | NetMind account API key (`WIDESPREAD_NETMIND_API_KEY`) + machine `node_name` (`WIDESPREAD_NETMIND_NODE`) |
| bee | `bee` binary or `WIDESPREAD_BEE_IMAGE`, funded postage/chequebook setup, `WIDESPREAD_BEE_API` override |
| autonomi | `ant`/`antctl` + registered nodes (`--rewards-address`), `WIDESPREAD_AUTONOMI_REWARDS_ADDRESS`, optional `WIDESPREAD_AUTONOMI_METRICS_URL` |
| akash | running provider (K8s + AKT escrow — heavy) + `WIDESPREAD_AKASH_PROVIDER_URL` + `WIDESPREAD_AKASH_ADDRESS`; requestor deploys need `akt` + funded `WIDESPREAD_AKASH_FROM` wallet |
| arweave | `arweave` binary + synced weave (heavy storage), `WIDESPREAD_ARWEAVE_API` |
| gaianet | `gaianet` + registered node/domain, `WIDESPREAD_GAIANET_NODE` + `WIDESPREAD_GAIANET_API` |
| nkn | `nknd` or `WIDESPREAD_NKN_IMAGE`, funded beneficiary wallet (`WIDESPREAD_NKN_WALLET`), `WIDESPREAD_NKN_API` |

## Excluded (won't pass the gate, documented why)

| network | reason |
|---|---|
| grass / packetstream / dawn / meson / traffmonetizer / salad / kuzco / blockcast / titan | closed consumer agents — no operator-verifiable metering, bandwidth claims unprovable |
| bittensor / gala / pocket / livepeer / fluence / aleph | stake/license-gated — payout requires locked capital, not verifiable work |
| helium / hivemapper / dimo / geodnet / weatherxm | hardware-gated — require vendor devices, not a general runner |
| phala | TEE hardware requirement (TDX/SGX) + on-chain registration stake |
| bacalhau | no reward surface — orchestration framework, not a DePIN payout network |
| 0g | metering surface unverified — revisit when local API shape is confirmed |

## Status

- All meter implementations are fixture-tested against documented API
  shapes (`test/providers.test.mjs`).
- Live-smoke verification on a real daemon remains an operator
  confirmation step per network — the code path reports honest failure
  until the daemon is present.
