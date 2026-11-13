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
| storj, sia-hostd, theta-edge, aioz, hoprd, nosana, ionet-worker, netmind, sentinel-dvpn, spheron, infernet, filecoin-pdp | 402–412 | various | see `ROADMAP.md` | candidate (`enabled:false`) |

Every `metrics()` fails honestly — unreachable daemons return
`{ok:false, error}`, never fabricated units. Candidates need a live
smoke + meter verification before being enabled (`ROADMAP.md`).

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
| `WIDESPREAD_GOLEM_IMAGE` / `WIDESPREAD_MYST_IMAGE` / `WIDESPREAD_BTFS_IMAGE` / `WIDESPREAD_ANYONE_IMAGE` | container-mode image refs — must be digest-pinned (`image@sha256:…`); host binary is the default |
| `WIDESPREAD_TEQUILAPI` / `WIDESPREAD_YAGNA_API` / `BTFS_API_URL` | daemon API overrides |
| `TASK_HANDLER` | JSON map of task domain → shell command |
| `WIDESPREAD_LOG_LEVEL` | debug/info/warn/error |

`@wllama/wllama` is an optionalDependency — qvac-local reports offline
honestly when it (or a model) isn't installed.

## Vultr deploy

Deploy on a Vultr VPS with docker: copy repo, build image, `npm start`.
