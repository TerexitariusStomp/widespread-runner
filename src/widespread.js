// widespread.js — the Widespread market loop.
//
// Polls the bridge feed for locked-escrow markets and works them:
//   deliverable_class === 'resource' → meter enabled providers each
//     window, sign a receipt, and claim with forgeRef 'rcpt://<receiptId>'.
//   otherwise (task market) → code/github domains run through the sealed
//     sandbox; other domains run a TASK_HANDLER env-mapped command or are
//     skipped honestly. Artifacts pin to BTFS → forgeRef 'btfs://<cid>'.
//
// Claims POST to ${BRIDGE_BASE}/api/claims {marketId, forgeRef, claimant,
// evidence}. Receipts also gossip to /api/coordinator/receipts.

import { log, warn } from './log.js';
import { signReceipt, postReceipt, ReceiptGossip } from './reputation/receipts.js';
import { meterAll } from './metering/meter.js';
import { pinArtifact } from './btfs.js';
import { getProtocolClaimant } from './providers/address.js';
import { loadVolunteerIdentity } from './volunteer.js';

const TAG = 'widespread';

const CFG = {
  bridgeBase: process.env.BRIDGE_BASE || 'https://widespread-bridge.widespread.workers.dev',
  pollMs: Number(process.env.WIDESPREAD_POLL_MS || 30000),
  windowSecs: Number(process.env.WIDESPREAD_WINDOW_SECS || 3600),
};

// --- feed -----------------------------------------------------------------

export async function fetchFeed(bridgeBase = CFG.bridgeBase, cursor = '') {
  const url = new URL(`${bridgeBase}/api/feed`);
  url.searchParams.set('escrow', 'locked');
  if (cursor) url.searchParams.set('cursor', cursor);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`feed: HTTP ${res.status}`);
  const data = await res.json();
  const records = Array.isArray(data) ? data : data.records || data.feed || [];
  const next = Array.isArray(data) ? null : data.next_cursor || null;
  return { records, next };
}

export async function fetchAllFeed(bridgeBase = CFG.bridgeBase, maxPages = 10) {
  const out = [];
  let cursor = '';
  for (let i = 0; i < maxPages; i++) {
    const { records, next } = await fetchFeed(bridgeBase, cursor);
    out.push(...records);
    if (!next) break;
    cursor = next;
  }
  return out;
}

// --- claims ---------------------------------------------------------------

async function postClaim({ bridgeBase = CFG.bridgeBase, marketId, forgeRef, claimant, evidence }) {
  const res = await fetch(`${bridgeBase}/api/claims`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ marketId, forgeRef, claimant, evidence }),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(`claim ${marketId}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return data;
}

// --- resource markets -----------------------------------------------------

function providerForMarket(rec, providers) {
  // Match by taskType first, then resource_kind against the record's hints.
  const tt = Number(rec.taskType ?? rec.task_type);
  if (tt) {
    const hit = providers.find((p) => p.taskType === tt);
    if (hit) return hit;
  }
  const kind = rec.resource_kind || rec.meter_kind;
  if (kind) {
    const hit = providers.find((p) => p.resourceKind === kind || p.resource_kind === kind);
    if (hit) return hit;
  }
  return null;
}

async function workResourceMarket(rec, ctx) {
  const provider = providerForMarket(rec, ctx.providers);
  if (!provider) {
    warn(TAG, `resource market ${rec.id || rec.marketId}: no matching enabled provider — skipped`);
    return false;
  }
  const metered = await provider.metrics();
  if (!metered?.ok) {
    warn(TAG, `provider ${provider.name} meter down: ${metered?.error || 'no meter'} — skipped`);
    return false;
  }
  const body = {
    v: 1,
    market: rec.id || rec.marketId,
    job: rec.jobId || null,
    meter_kind: rec.meter_kind || provider.resourceKind || provider.name,
    units: metered.units,
    period_secs: metered.window_secs || CFG.windowSecs,
    upstream_refs: metered.upstream_refs || [],
    node_did: ctx.identity.did,
    issued_at: Math.floor(Date.now() / 1000),
    ...(metered.challenge_only ? { challenge_only: true } : {}),
  };
  const receipt = await signReceipt(body, ctx.identity.seedB64);
  await ctx.gossip.broadcast(receipt).catch((e) => warn(TAG, `gossip: ${e.message}`));
  const out = await postClaim({
    marketId: rec.id || rec.marketId,
    forgeRef: `rcpt://${receipt.id}`,
    claimant: ctx.claimant,
    evidence: { receipt },
  });
  log(TAG, `resource claim posted for ${rec.id || rec.marketId} → rcpt://${receipt.id.slice(0, 16)}…`);
  return out;
}

// --- task markets ---------------------------------------------------------

async function workTaskMarket(rec, ctx) {
  const domain = rec.domain || rec.deliverable_domain || 'generic';
  const marketId = rec.id || rec.marketId;
  const handlers = JSON.parse(process.env.TASK_HANDLER || '{}');
  let artifact;

  if (['code', 'github', 'repo'].includes(domain)) {
    const { runInSandbox } = await import('./runner.js');
    const a = await runInSandbox(`mkt-${marketId}`, rec.repo_url || rec.repo, rec.spec);
    artifact = { path: a.logPath, name: `${marketId}.log`, meta: { exitCode: a.exitCode, commits: a.commits } };
  } else if (handlers[domain]) {
    const { execFile } = await import('node:child_process');
    const stdout = await new Promise((resolve, reject) => {
      execFile('/bin/sh', ['-c', handlers[domain]], { timeout: 300000 },
        (e, out, stderr) => (e ? reject(new Error(stderr || e.message)) : resolve(out)));
    });
    artifact = { blob: new Blob([stdout]), name: `${marketId}.out` };
  } else {
    warn(TAG, `task market ${marketId} domain '${domain}': no handler — skipped (set TASK_HANDLER)`);
    return false;
  }

  const cid = artifact.blob
    ? await pinArtifact(artifact.blob, { name: artifact.name })
    : await pinArtifact(artifact.path);
  const out = await postClaim({
    marketId,
    forgeRef: `btfs://${cid}`,
    claimant: ctx.claimant,
    evidence: { cid, domain, ...(artifact.meta || {}) },
  });
  log(TAG, `task claim posted for ${marketId} → btfs://${cid}`);
  return out;
}

// --- loop -----------------------------------------------------------------

export async function runWidespread(cfg = {}) {
  const providers = cfg.providers || [];
  const identity = cfg.identity || await loadVolunteerIdentity(cfg.stateFile);
  const gossip = cfg.gossip || new ReceiptGossip({ bridgeBase: CFG.bridgeBase });
  await gossip.start();
  const ctx = { providers, identity, gossip, claimant: cfg.claimant ?? getProtocolClaimant() };
  const seen = new Set();

  const tick = async () => {
    let records;
    try {
      records = await fetchAllFeed();
    } catch (e) {
      warn(TAG, `feed fetch failed: ${e.message}`);
      return;
    }
    for (const rec of records) {
      const id = String(rec.id || rec.marketId || rec.cid);
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        if ((rec.deliverable_class || rec.class) === 'resource') {
          await workResourceMarket(rec, ctx);
        } else {
          await workTaskMarket(rec, ctx);
        }
      } catch (e) {
        warn(TAG, `market ${id} failed: ${e.message}`);
      }
    }
  };

  log(TAG, `widespread loop: bridge=${CFG.bridgeBase} providers=${providers.map((p) => p.name).join(',') || 'none'}`);
  await tick();
  if (cfg.once) return;
  setInterval(tick, cfg.pollMs || CFG.pollMs).unref();
}
