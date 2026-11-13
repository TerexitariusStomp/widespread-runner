# ROADMAP — production gate per network

The production gate for a resource market is: **(1)** a live smoke of the
provider on a real host and **(2)** a verified metering endpoint that
returns honest units. Nothing ships on fabricated numbers.

## Shipped

Shipped providers spawn the **host binary** by default (`yagna`, `myst`,
`btfs`, `anyone-relay` on PATH — install-managed supply chain). Container
mode is opt-in per network via `WIDESPREAD_<NAME>_IMAGE` and must point at
a **digest-pinned** ref (`image@sha256:…`) — mutable `:latest` tags are
never shipped in defaults. Candidates below likewise pin a digest at
enable-time smoke, not before.

| network | taskType | resource | meter | status |
|---|---|---|---|---|
| golem | 410 | compute | `yagna activity/payment status --json`, fallback `GET :7465/me` | shipped |
| mysterium | 411 | bandwidth | tequilapi `:4050/sessions` + `/node/metrics` | shipped |
| btfs | 412 | storage | `:5001` `/stats/bw` + `/repo/stat` + `/pin/ls` | shipped |
| anyone | 411 | bandwidth | prometheus scrape at `WIDESPREAD_ANYONE_METRICS_URL`; otherwise liveness-only `challenge_only` | shipped |
| qvac-local | 402 | inference | per-request proof-of-inference receipts | shipped |

## Candidates (registry rows exist, `enabled:false`)

| network | blocker to pass the gate |
|---|---|
| storj | live smoke of `storjlabs/storagenode`; confirm `:14002/api/sno` + `/api/dashboard` meter shape on a real node |
| sia-hostd | live smoke of `siafoundation/hostd`; confirm `:9980/api/metrics` fields map to storage units |
| theta-edge | documented local metrics endpoint (`:15888`) unconfirmed — needs a running edge node to verify; falls back to `challenge_only` until then |
| aioz | live smoke of `aioznetwork/aioznode`; verify `aioznode stats` CLI output is parseable |
| hoprd | requires a funded HOPR channel + `HOPRD_API_KEY`; verify `:3001/api/v3/node/metrics` on live node |
| nosana | live smoke of `nosana/nosana-node`; verify CLI status exposes completed-job counts |
| ionet-worker | closed telemetry — no local meter; stays `challenge_only` unless io.net ships a verifiable endpoint |
| netmind | closed telemetry — same as ionet; `challenge_only` only |
| sentinel-dvpn (Wave C) | needs live verification of dVPN node metrics + market fit |
| spheron (Wave C) | needs live verification of Fizz node metering |
| infernet (Wave C) | needs live verification of node metering (Nostr/libp2p auth flow) |
| filecoin-pdp (Wave C) | PDP is new; needs live proof-of-data-possession endpoint verification |

## Excluded (won't pass the gate, documented why)

| network | reason |
|---|---|
| grass / packetstream / dawn | closed consumer agents — no operator-verifiable metering, bandwidth claims unprovable |
| bittensor / gala | stake/license-gated — payout requires locked capital, not verifiable work |
| helium / hivemapper | hardware-gated — require vendor devices, not a general runner |

## Waves

- **Wave A (done):** golem, mysterium, btfs, anyone — ported from
  LocalChimera with real meters.
- **Wave B (candidates above):** real config in `registry.js`, awaiting
  operator live-smoke. Flip `enabled:true` only after metering is
  verified on a live node.
- **Wave C:** sentinel-dvpn, spheron, infernet, filecoin-pdp — need live
  verification before config is even committed to.
