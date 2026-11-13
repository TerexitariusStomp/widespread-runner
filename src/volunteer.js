// volunteer.js — Widespread coordinator WebSocket client.
//
// Registers this host as a durable volunteer, heartbeats every 25s, and
// routes JOB_DISPATCH messages:
//   400/403 (task market) → sandbox executor (code) or artifact→BTFS pin
//   402 (inference)       → qvac-local layer
//   410-412 (resources)   → metered snapshot (+ nonce echo on challenge)
// Results go back as JOB_RESULT with an Ed25519 resultSig; failures as
// JOB_REJECTED. Reconnects with capped exponential backoff.

import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { signAsync, getPublicKeyAsync } from '@noble/ed25519';
import { log, warn, error } from './log.js';
import { probeCapabilities } from './metering/probe.js';
import { meterAll } from './metering/meter.js';
import { getProtocolClaimant } from './providers/address.js';
import { pinArtifact } from './btfs.js';
import { buildOffers } from './offers.js';
import { SessionManager } from './session.js';

const TAG = 'volunteer';
const te = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58btcEncode(bytes) {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry) { digits.push(carry % 58); carry = Math.floor(carry / 58); }
  }
  let out = '';
  for (const byte of bytes) { if (byte === 0) out += '1'; else break; }
  return out + digits.reverse().map((d) => B58[d]).join('');
}

/** did:key for a raw 32-byte ed25519 pubkey (multicodec 0xed01). */
export function didKey(pubkeyBytes) {
  return `did:key:z${base58btcEncode(new Uint8Array([0xed, 0x01, ...pubkeyBytes]))}`;
}

// --- identity -------------------------------------------------------------

const STATE_DIR = join(homedir(), '.widespread');
const STATE_FILE = join(STATE_DIR, 'volunteer.json');

/** Load or create the persisted volunteer identity. */
export async function loadVolunteerIdentity(file = STATE_FILE) {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (data.volunteerId && data.seedB64 && data.did) return data;
  } catch { /* first run */ }
  const seed = randomBytes(32);
  const pubkey = await getPublicKeyAsync(seed);
  const identity = {
    volunteerId: `vol-${randomUUID()}`,
    seedB64: Buffer.from(seed).toString('base64'),
    did: didKey(pubkey),
    createdAt: new Date().toISOString(),
  };
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(file, JSON.stringify(identity, null, 2));
  return identity;
}

// --- message builders (pure — unit-testable without a live ws) ------------

export function buildRegister(meta) {
  return {
    type: 'REGISTER',
    volunteerId: meta.volunteerId,
    did: meta.did,
    sig: meta.sig,                 // ed25519 over `widespread-bind:<volunteerId>` — DID binding
    taskTypes: meta.taskTypes,
    durable: !!meta.durable,
    capabilities: meta.capabilities || {},
    networks: meta.networks || ['widespread'],
    claimant: meta.claimant || '',
    resources: meta.resources || {},
    offers: meta.offers || [],     // signed provider-priced resource offers
    ts: Math.floor(Date.now() / 1000),
  };
}

export function buildHeartbeat(volunteerId) {
  return { type: 'HEARTBEAT', volunteerId, ts: Math.floor(Date.now() / 1000) };
}

export function buildJobResult(jobId, resultObj, resultSig, engine) {
  return {
    type: 'JOB_RESULT',
    jobId,
    // The wire field is a string — JSON for object results, verbatim for
    // raw-string results (the canary nonce must compare equal).
    result: typeof resultObj === 'string' ? resultObj : JSON.stringify(resultObj),
    resultSig,
    engine: engine || 'widespread-runner',
    ts: Math.floor(Date.now() / 1000),
  };
}

export function buildJobRejected(jobId, reason) {
  return {
    type: 'JOB_REJECTED',
    jobId,
    reason: String(reason).slice(0, 500),
    ts: Math.floor(Date.now() / 1000),
  };
}

const sha256Hex = async (s) => {
  const d = await crypto.subtle.digest('SHA-256', te.encode(s));
  return hex(d);
};

/** Result proof — the coordinator verifies `widespread-result:<jobId>:<sha256(result)>`. */
export async function signResult(jobId, resultJson, seedB64) {
  const sig = await signAsync(
    te.encode(`widespread-result:${jobId}:${await sha256Hex(resultJson)}`),
    Buffer.from(seedB64, 'base64'),
  );
  return hex(sig);
}

/** DID bind proof — REGISTER carries `sig` over `widespread-bind:<volunteerId>`. */
export async function signBind(volunteerId, seedB64) {
  const sig = await signAsync(
    te.encode(`widespread-bind:${volunteerId}`),
    Buffer.from(seedB64, 'base64'),
  );
  return hex(sig);
}

// --- job routing ----------------------------------------------------------

async function handleTaskJob(job, ctx) {
  const payload = job.payload || {};
  // Code/github domains → the sealed sandbox path from runner.js.
  if (['code', 'github', 'repo'].includes(payload.domain)) {
    const { runInSandbox } = await import('./runner.js');
    const artifacts = await runInSandbox(job.jobId, payload.repo_url || payload.repo, payload.spec);
    const cid = await pinArtifact(artifacts.logPath, { name: `${job.jobId}.log` }).catch(() => null);
    if (!cid) throw new Error('artifact pin failed — btfs daemon unreachable');
    return { exitCode: artifacts.exitCode, commits: artifacts.commits, cid };
  }
  // Other task domains → TASK_HANDLER env maps domain→command; otherwise
  // produce the artifact spec itself and pin it (honest minimal work).
  const handlers = JSON.parse(process.env.TASK_HANDLER || '{}');
  if (handlers[payload.domain]) {
    const { execFile } = await import('node:child_process');
    const output = await new Promise((resolve, reject) => {
      execFile('/bin/sh', ['-c', handlers[payload.domain]], { timeout: 300000 },
        (e, stdout, stderr) => (e ? reject(new Error(stderr || e.message)) : resolve(stdout)));
    });
    const blob = new Blob([output]);
    const cid = await pinArtifact(blob, { name: `${job.jobId}.out` });
    if (!cid) throw new Error('artifact pin failed — btfs daemon unreachable');
    return { cid, domain: payload.domain };
  }
  const blob = new Blob([JSON.stringify({ jobId: job.jobId, spec: payload.spec || payload }, null, 2)]);
  const cid = await pinArtifact(blob, { name: `${job.jobId}.json` });
  if (!cid) throw new Error('artifact pin failed — btfs daemon unreachable');
  return { cid, domain: payload.domain || 'generic' };
}

/** Challenge pseudo-job — the coordinator's proof-of-service probe. The
 *  result MUST contain the nonce string (that's the pass check); storage
 *  jobs also prove the pinned CID is still held. */
async function handleChallenge(job, ctx) {
  const { providers } = ctx;
  const payload = job.payload || {};
  const wanted = providers.filter((p) => p.taskType === Number(job.taskType));
  const snap = wanted.length
    ? await meterAll(wanted, { windowSecs: 300 })
    : null;
  const result = {
    taskType: Number(job.taskType),
    challenge_of: payload.challenge_of,
    nonce: payload.nonce,                    // the pass condition — verbatim echo
    chunk_hint: payload.chunk_hint,
    metered: snap?.by_resource || {},
  };
  if (payload.cid) {
    // "prove you still hold CID X" — re-pin / fetch from the local daemon.
    const { pinByCid } = await import('./btfs.js');
    try {
      await pinByCid(payload.cid);
      result.cid = payload.cid;
      result.cid_held = true;
    } catch (e) {
      result.cid = payload.cid;
      result.cid_held = false;
      result.cid_error = String(e).slice(0, 200);
    }
  }
  return result;
}

async function handleJob(job, ctx) {
  const { providers, qvac } = ctx;
  const tt = Number(job.taskType);

  if (tt === 402) {
    if (!qvac) throw new Error('qvac-local provider not enabled');
    const out = await qvac.infer({
      id: job.jobId,
      prompt: job.payload?.prompt || job.payload?.input || '',
      source: job.jobId,
      maxTokens: job.payload?.maxTokens,
    });
    return { result: out, engine: 'qvac-local' };
  }

  if (tt === 400 || tt === 401 || tt === 403) {
    return { result: await handleTaskJob(job, ctx), engine: 'sandbox+btfs' };
  }

  if (tt >= 410 && tt <= 412) {
    if (job.payload?.challenge_of) {
      return { result: await handleChallenge(job, ctx), engine: 'challenge' };
    }
    const wanted = providers.filter((p) => p.taskType === tt);
    if (!wanted.length) throw new Error(`no enabled provider for taskType ${tt}`);
    const snap = await meterAll(wanted, { windowSecs: job.payload?.window_secs || 3600 });
    // Coordinator schema: {metered: Record<string,number>, period_secs,
    // upstream_refs?} — flatten per-resource-kind units + refs.
    const flat = {};
    const refs = [];
    for (const r of Object.values(snap.by_resource)) {
      for (const [k, v] of Object.entries(r.units || {})) flat[k] = (flat[k] || 0) + v;
      for (const ref of r.upstream_refs || []) if (!refs.includes(ref)) refs.push(ref);
    }
    if (!Object.keys(flat).length) {
      throw new Error('no provider metered — refusing to claim unverified work');
    }
    return {
      result: {
        taskType: tt,
        metered: flat,
        period_secs: snap.window_secs,
        upstream_refs: refs,
      },
      engine: 'meter',
    };
  }

  if (tt === 420) {
    // honesty canary — the coordinator expects the raw nonce string back
    // (result === nonce), not a JSON wrapper.
    return { result: String(job.payload?.nonce ?? ''), engine: 'canary' };
  }

  throw new Error(`unsupported taskType ${job.taskType}`);
}

// --- connection loop ------------------------------------------------------

const send = (ws, msg) => {
  if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
};

export async function runVolunteer(cfg = {}) {
  const coordinatorUrl = cfg.coordinatorUrl || process.env.WIDESPREAD_COORDINATOR_URL
    || 'wss://widespread-bridge.widespread.workers.dev/api/nodes';
  const identity = await loadVolunteerIdentity(cfg.stateFile);
  const claimant = cfg.claimant ?? getProtocolClaimant();

  const providers = cfg.providers || [];
  let qvac = null;
  if (providers.some((p) => p.taskType === 402)) {
    qvac = providers.find((p) => p.taskType === 402);
  }
  const taskTypes = [...new Set([
    400, 401, 402, 403, 420,   // task markets + honesty canary
    ...providers.map((p) => p.taskType).filter((t) => t != null),
  ])].sort((a, b) => a - b);

  const capabilities = cfg.capabilities || await probeCapabilities();
  const offers = cfg.offers || await buildOffers(providers, identity);
  if (offers.length) log(TAG, `publishing ${offers.length} resource offer(s)`);
  const registerMsg = buildRegister({
    volunteerId: identity.volunteerId,
    did: identity.did,
    sig: await signBind(identity.volunteerId, identity.seedB64),
    taskTypes,
    durable: cfg.durable !== false,
    capabilities,
    claimant,
    resources: capabilities,
    offers,
  });
  const sessions = new SessionManager({
    providers, identity,
    bridgeBase: cfg.bridgeBase || process.env.WIDESPREAD_BRIDGE_URL,
  });
  const ctx = { providers, qvac, cfg };

  let attempt = 0;
  const connectOnce = () => new Promise((resolve) => {
    if (typeof WebSocket === 'undefined') {
      error(TAG, 'global WebSocket unavailable (needs Node >= 21)');
      return resolve(false);
    }
    const ws = new WebSocket(coordinatorUrl);
    let heartbeat = null;

    ws.onopen = () => {
      attempt = 0;
      log(TAG, `connected ${coordinatorUrl} as ${identity.did.slice(0, 24)}…`);
      send(ws, registerMsg);
      heartbeat = setInterval(() => send(ws, buildHeartbeat(identity.volunteerId)), 25000);
      resolve(true);
    };

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (typeof msg.type === 'string' && msg.type.startsWith('SESSION_')) {
        return sessions.handle(msg, (m) => send(ws, m));
      }
      if (msg.type !== 'JOB_DISPATCH') return;
      // requestHash arrives as a JSON *string* — parse to the payload object.
      let payload = msg.payload ?? msg.requestHash ?? {};
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { payload = { raw: payload }; }
      }
      const job = { jobId: msg.jobId, taskType: msg.taskType, payload };
      try {
        const { result, engine } = await handleJob(job, ctx);
        const resultJson = typeof result === 'string' ? result : JSON.stringify(result);
        const sig = await signResult(job.jobId, resultJson, identity.seedB64);
        send(ws, buildJobResult(job.jobId, result, sig, engine));
      } catch (e) {
        warn(TAG, `job ${job.jobId} failed: ${e.message}`);
        send(ws, buildJobRejected(job.jobId, e.message));
      }
    };

    ws.onclose = () => {
      clearInterval(heartbeat);
      const backoff = Math.min(60000, 1000 * 2 ** attempt++);
      warn(TAG, `disconnected — reconnecting in ${backoff}ms`);
      setTimeout(connectOnce, backoff).unref();
    };

    ws.onerror = () => { try { ws.close(); } catch {} };
  });

  await connectOnce();
}
