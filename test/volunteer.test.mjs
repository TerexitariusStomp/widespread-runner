// volunteer.test.mjs — REGISTER/JOB_RESULT envelope builders, did:key,
// result signatures, and identity persistence — all without a live ws.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyAsync, getPublicKeyAsync } from '@noble/ed25519';
import {
  buildRegister, buildHeartbeat, buildJobResult, buildJobRejected,
  signResult, didKey, loadVolunteerIdentity,
} from '../src/volunteer.js';

const te = new TextEncoder();

test('buildRegister produces the REGISTER envelope', () => {
  const msg = buildRegister({
    volunteerId: 'vol-1',
    did: 'did:key:zabc',
    taskTypes: [400, 402, 411],
    durable: true,
    capabilities: { cpuCores: 8, ramGb: 16 },
    claimant: 'node.near',
    resources: { cpuCores: 8, ramGb: 16 },
  });
  assert.equal(msg.type, 'REGISTER');
  assert.equal(msg.volunteerId, 'vol-1');
  assert.equal(msg.did, 'did:key:zabc');
  assert.deepEqual(msg.taskTypes, [400, 402, 411]);
  assert.equal(msg.durable, true);
  assert.equal(msg.claimant, 'node.near');
  assert.equal(msg.capabilities.cpuCores, 8);
  assert.equal(msg.resources.ramGb, 16);
  assert.ok(msg.ts > 0);
});

test('buildHeartbeat / buildJobResult / buildJobRejected shapes', () => {
  const hb = buildHeartbeat('vol-1');
  assert.equal(hb.type, 'HEARTBEAT');
  assert.equal(hb.volunteerId, 'vol-1');

  const jr = buildJobResult('job-9', { cid: 'bafy…' }, 'ab'.repeat(64), 'sandbox+btfs');
  assert.equal(jr.type, 'JOB_RESULT');
  assert.equal(jr.jobId, 'job-9');
  assert.equal(typeof jr.result, 'string', 'result is a JSON string');
  assert.deepEqual(JSON.parse(jr.result), { cid: 'bafy…' });
  assert.equal(jr.resultSig.length, 128);
  assert.equal(jr.engine, 'sandbox+btfs');

  const rej = buildJobRejected('job-9', new Error('boom').message);
  assert.equal(rej.type, 'JOB_REJECTED');
  assert.equal(rej.reason, 'boom');
});

test('did:key is multicodec-prefixed base58btc', async () => {
  const seed = randomBytes(32);
  const pub = await getPublicKeyAsync(seed);
  const did = didKey(pub);
  assert.match(did, /^did:key:z[1-9A-HJ-NP-Za-km-z]{40,50}$/);
  // deterministic
  assert.equal(did, didKey(pub));
});

test('signResult signs widespread-result:<jobId>:<sha256(result)> — the coordinator scheme', async () => {
  const seed = randomBytes(32);
  const seedB64 = Buffer.from(seed).toString('base64');
  const jobId = 'job-1';
  const resultJson = JSON.stringify({ ok: true });
  const sig = await signResult(jobId, resultJson, seedB64);
  assert.equal(sig.length, 128);

  const digest = await crypto.subtle.digest('SHA-256', te.encode(resultJson));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const pub = await getPublicKeyAsync(seed);
  const ok = await verifyAsync(
    Buffer.from(sig, 'hex'),
    te.encode(`widespread-result:${jobId}:${hash}`),
    pub,
  );
  assert.equal(ok, true);

  // wrong payload fails
  const bad = await verifyAsync(
    Buffer.from(sig, 'hex'),
    te.encode(`widespread-result:${jobId}:{"ok":false}`),
    pub,
  );
  assert.equal(bad, false);
});

test('loadVolunteerIdentity persists and reloads the same identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wsp-vol-'));
  const file = join(dir, 'volunteer.json');
  try {
    const a = await loadVolunteerIdentity(file);
    assert.match(a.volunteerId, /^vol-/);
    assert.match(a.did, /^did:key:z/);
    assert.ok(a.seedB64);
    const b = await loadVolunteerIdentity(file);
    assert.deepEqual(b, a, 'second load returns the persisted identity');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
