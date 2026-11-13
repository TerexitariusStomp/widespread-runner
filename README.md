# widespread-runner

The node side of the Widespread verified-work protocol. One repo, three
ways to earn:

- **Bounty loop** (default): polls the bridge for funded `@widespread`
  bounties, executes the work in a sealed container (`--network none`,
  `--read-only`, capped cpu/mem, hard timeout), and emits a signed
  `dg-ship-1` attestation to the delta-git forge.
- **Volunteer mode**: registers with the coordinator over WebSocket,
  serves dispatched jobs (sandboxed tasks, local inference, resource
  challenges) and signs results with the node's persisted Ed25519
  identity.
- **Market loop**: polls `/api/feed?escrow=locked`, works task markets
  into `btfs://` artifact claims and resource markets into `rcpt://`
  metered receipts.

Blast Radius Zero: agent code runs fully offline; only the host-side
clone touches the network (remote host egress only).

External-network internals (Golem, Mysterium, Anyone, BTFS, QVAC
inference, SLA/receipt metering) are ported from LocalChimera (AGPL-3.0)
— see `PORTED.md` for provenance and `ROADMAP.md` for the per-network
production gate.

## Run

```bash
npm i
docker build -f Dockerfile.sandbox -t widespread-sandbox:latest .
BRIDGE_BASE=... FORGE_BASE=... npm start          # bounty loop (default)

node src/runner.js --providers                    # registry status table
node src/runner.js --volunteer                    # coordinator WS volunteer
node src/runner.js --widespread                   # feed → btfs/rcpt claims
```

Set `GIT_PUSH_URL` to a repo the agent can push to so its commits become
forge-verifiable; without it the runner demonstrates the sealed run but
cannot attest new commits.

## Providers

| name | taskType | resource | meter | status |
|---|---|---|---|---|
| golem | 410 | compute | `yagna` CLI / `:7465` REST | shipped |
| mysterium | 411 | bandwidth | tequilapi `:4050` | shipped |
| btfs | 412 | storage | local API `:5001` | shipped |
| anyone | 411 | bandwidth | metrics scrape or `challenge_only` | shipped |
| qvac-local | 402 | inference | proof-of-inference receipts | shipped |
| storj | 412 | storage | SNO dashboard `:14002` | shipped |
| sia-hostd | 412 | storage | hostd `:9980` prometheus + contracts | shipped |
| theta-edge | 410 | compute | edgelauncher RPC `:15888` | shipped |
| aioz | 410 | compute | `aioznode stats` / `reward balance` | shipped |
| hoprd | 411 | bandwidth | `:3001/api/v3` prometheus + channels | shipped |
| nosana | 410 | compute | `nosana node view` + job logs | shipped |
| ionet-worker | 410 | compute | public IO Explorer API | shipped |
| sentinel-dvpn | 411 | bandwidth | on-chain sessions + health API | shipped |
| spheron | 410 | compute | `sphnctl fizz status` (`challenge_only` points) | shipped |
| infernet | 402 | inference | `:4000` health/info/jobs | shipped |
| filecoin-pdp | 412 | storage | configured PDP proof endpoint | shipped |
| netmind | 410 | compute | account machines API (`WIDESPREAD_NETMIND_API_KEY` + `_NODE`) | shipped |
| bee | 412 | storage | bee `:1633` chequebook + reserve state | shipped |
| autonomi | 412 | storage | `antctl status` + metrics server | shipped |
| akash | 410 | compute | provider `:8443/status` | shipped |
| arweave | 412 | storage | `:1984` info + prometheus | shipped |
| gaianet | 402 | inference | `gaianet info` + `:8080/v1/models` (`challenge_only`) | shipped |
| nkn | 411 | bandwidth | nknd dashboard `:30003` | shipped |

Every `metrics()` fails honestly — unreachable daemons return
`{ok:false, error}`, never fabricated units. Operator-side setup per
network is in `ROADMAP.md`; enabling a network on a host without its
daemon is safe (it just reports unavailable).

## Volunteer mode

`--volunteer` connects to `WIDESPREAD_COORDINATOR_URL`, sends REGISTER
with `taskTypes` (400–403 task domains + every enabled provider's
taskType), capabilities from the host probe, and the persisted
`did:key` identity (`~/.widespread/volunteer.json`). It heartbeats every
25s and routes JOB_DISPATCH:

- `400–403` → sandbox executor (code) or artifact → BTFS pin (`{cid}`)
- `402` → qvac-local inference (+ PoI receipt)
- `410–412` → current metered snapshot (+ nonce echo on challenge)

JOB_RESULT carries `resultSig` = Ed25519 over
`widespread-result:<jobId>:<sha256(result)>` (the coordinator's canonical
result-proof format). REGISTER carries `sig` = Ed25519 over
`widespread-bind:<volunteerId>` binding the node's did:key.

### Resource offers + sessions

Providers that implement `serve()` can sell on-request resources. An
offer is published in REGISTER only when the operator prices it:

```
WIDESPREAD_OFFER_<NAME>=<price_near_per_unit>[/<unit>[/<quota_max>]]
# e.g. WIDESPREAD_OFFER_BTFS=0.001/bytes_month/10737418240
```

No price config → no offer. Offers are Ed25519-signed
(`widespread-offer:<id>` over the canonical body) so only the owning
node can mint them; the coordinator ranks them at `/api/offers` and
`/api/offers/stats`.

When the coordinator selects the node it sends `SESSION_OPEN` /
`SESSION_CALL` / `SESSION_CLOSE` over the same WS. Each call routes to
the provider's `serve(op, params)` — the network's native request path
(e.g. BTFS `add`/`cat`, bee `/bzz`, gaianet chat completions) — and
returns metered `units` as a signed tick. On close the node posts a
final `rcpt://` receipt that settles the requester's escrowed quota.
Sessions auto-close on quota exhaustion or deadline; failures return
`ok:false`, never fabricated units.

## Claims

- **Task markets** → artifact pinned via local BTFS → `POST /api/claims`
  `{marketId, forgeRef:"btfs://<cid>", claimant}`.
- **Resource markets** → metered units signed into an Ed25519 receipt →
  `POST /api/claims` `{marketId, forgeRef:"rcpt://<receiptId>",
  evidence:{receipt}}`; receipt also gossiped to
  `/api/coordinator/receipts`.

## Env vars

| var | meaning |
|---|---|
| `BRIDGE_BASE` | widespread bridge URL |
| `FORGE_BASE` | delta-git forge URL |
| `WIDESPREAD_CLAIMANT` | NEAR account claims pay to |
| `WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS` | EVM payout for DePIN rewards |
| `WIDESPREAD_COORDINATOR_URL` | volunteer coordinator ws |
| `WIDESPREAD_PRIVACY_MODE` | `true` = run binaries inline (container) |
| `WIDESPREAD_POLL_MS` / `WIDESPREAD_WINDOW_SECS` | market loop cadence / meter window |
| `WIDESPREAD_QVAC_MODEL` | gguf URL, `repo::file.gguf`, or local path for qvac-local |
| `WIDESPREAD_ANYONE_METRICS_URL` | anyone-relay prometheus endpoint |
| `WIDESPREAD_<NAME>_IMAGE` | container-mode image refs (`GOLEM`, `MYST`, `BTFS`, `ANYONE`, `STORJ`, `HOSTD`, `THETA`, `AIOZ`, `HOPRD`, `NOSANA`, `SENTINEL`, `INFERNET`, `BEE`, `ARWEAVE`, `NKN`) — must be digest-pinned (`image@sha256:…`); host binary is the default where one exists |
| `WIDESPREAD_TEQUILAPI` / `WIDESPREAD_YAGNA_API` / `BTFS_API_URL` | daemon API overrides |
| `WIDESPREAD_STORJ_API` / `WIDESPREAD_STORJ_WALLET` | storagenode dashboard base + payout wallet |
| `WIDESPREAD_HOSTD_API` / `HOSTD_API_PASSWORD` | hostd API base + basic-auth password |
| `WIDESPREAD_THETA_RPC` / `WIDESPREAD_THETA_CORE_RPC` / `WIDESPREAD_THETA_PASSWORD` | edgelauncher/edgecore RPC bases + node password |
| `WIDESPREAD_AIOZ_CLI` / `WIDESPREAD_AIOZ_PRIVKEY` | aioz CLI binary name + privkey.json path |
| `WIDESPREAD_HOPRD_API` / `HOPRD_API_KEY` | hoprd REST base + api token |
| `WIDESPREAD_NOSANA_CLI` / `WIDESPREAD_NOSANA_NODE` / `WIDESPREAD_NOSANA_MARKET` | nosana CLI, node address, market to join |
| `WIDESPREAD_IONET_DEVICE_ID` / `WIDESPREAD_IONET_EXPLORER` | io.net worker device id + explorer base |
| `WIDESPREAD_SENTINEL_NODE_ADDR` / `WIDESPREAD_SENTINEL_RPC` / `WIDESPREAD_SENTINEL_HEALTH_API` | sentinel node addr + RPC + health API base |
| `WIDESPREAD_SPHERON_CLI` / `WIDESPREAD_SPHERON_FIZZ_ID` | sphnctl binary + fizz node id |
| `WIDESPREAD_INFERNET_URL` | infernet node API base (`:4000`) |
| `WIDESPREAD_FILECOIN_PDP_API_URL` / `WIDESPREAD_FILECOIN_PDP_PROVIDER` | PDP proof endpoint + provider id |
| `WIDESPREAD_NETMIND_API_KEY` / `WIDESPREAD_NETMIND_NODE` / `WIDESPREAD_NETMIND_API` | NetMind account token + machine node_name + API base |
| `WIDESPREAD_BEE_API` | bee node API base (`:1633`) |
| `WIDESPREAD_AUTONOMI_CLI` / `WIDESPREAD_AUTONOMI_REWARDS_ADDRESS` / `WIDESPREAD_AUTONOMI_METRICS_URL` | antctl binary + rewards address + metrics scrape |
| `WIDESPREAD_AKASH_PROVIDER_URL` / `WIDESPREAD_AKASH_ADDRESS` | provider `:8443` status base + akash1 address |
| `WIDESPREAD_ARWEAVE_API` | arweave node API base (`:1984`) |
| `WIDESPREAD_GAIANET_CLI` / `WIDESPREAD_GAIANET_NODE` / `WIDESPREAD_GAIANET_API` | gaianet CLI + node id + local API (`:8080`) |
| `WIDESPREAD_NKN_API` / `WIDESPREAD_NKN_WALLET` | nknd dashboard base (`:30003`) + beneficiary wallet |
| `TASK_HANDLER` | JSON map of task domain → shell command |
| `WIDESPREAD_LOG_LEVEL` | debug/info/warn/error |
| `WIDESPREAD_OFFER_<NAME>` | price a provider's resource offer: `<price_near_per_unit>[/<unit>[/<quota_max>]]`; unset = no offer |
| `WIDESPREAD_<NAME>_REQUESTOR` | path to an operator-run requestor agent for scheduler-gated networks (golem, theta, aioz, ionet, netmind-gpu). Reads `{op,params,session}` JSON on stdin, writes `{result,units,upstream_refs}` on stdout. Unset = no offer advertised |
| `WIDESPREAD_NETMIND_INFER_KEY` / `WIDESPREAD_NETMIND_INFER_API` | NetMind inference API key + base for the `netmind-infer` provider (`infer` op, OpenAI-compatible) |

`@wllama/wllama` is an optionalDependency — qvac-local reports offline
honestly when it (or a model) isn't installed.

## Vultr deploy

Deploy on a Vultr VPS with docker: copy repo, build image, `npm start`.
