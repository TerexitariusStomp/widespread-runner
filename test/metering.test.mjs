// metering.test.mjs — SLAEnforcer timeout + breach stats, meterAll
// aggregation, capability probe, and receipt sign/verify roundtrip.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { getPublicKeyAsync } from '@noble/ed25519';
import { SLAEnforcer, pTimeout, TimeoutError } from '../src/metering/sla.js';
import { meterAll } from '../src/metering/meter.js';
import { probeCapabilities } from '../src/metering/probe.js';
import { signReceipt, verifyReceipt, receiptId, canonicalJson } from '../src/reputation/receipts.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('pTimeout rejects with TimeoutError on breach', async () => {
  await assert.rejects(pTimeout(sleep(100), 20), (e) => e instanceof TimeoutError);
  assert.equal(await pTimeout(sleep(1).then(() => 42), 100), 42);
});

test('SLAEnforcer: timeout → SLA_TIMEOUT error + breach stats', async () => {
  const sla = new SLAEnforcer();
  await assert.rejects(
    sla.execute('r1', () => sleep(200), { timeoutMs: 30 }),
    (e) => e.code === 'SLA_TIMEOUT' && e.requestId === 'r1',
  );
  const ok = await sla.execute('r2', () => sleep(5).then(() => 'done'), { timeoutMs: 500 });
  assert.equal(ok, 'done');
  const stats = sla.getStats();
  assert.equal(stats.totalRequests, 2);
  assert.equal(stats.timeouts, 1);
  assert.equal(stats.slaBreaches, 1);
  assert.equal(stats.timeoutRate, 0.5);
  assert.ok(stats.levels.standard === 30000);
});

test('SLAEnforcer: level timeouts + getActive', async () => {
  const sla = new SLAEnforcer();
  assert.equal(sla.getTimeout('priority'), 10000);
  assert.equal(sla.getTimeout('bogus'), 30000);
  const pending = sla.execute('r3', () => sleep(50).then(() => 'late'), { level: 'batch' });
  assert.equal(sla.getActiveCount(), 1);
  const active = sla.getActive('r3');
  assert.ok(active.timeout === 120000 && active.remaining > 0);
  assert.equal(sla.cancel('r3'), true);
  assert.equal(sla.getActiveCount(), 0);
  // cancel detaches the SLA timer; the underlying fn still resolves
  assert.equal(await pending, 'late');
});

test('meterAll aggregates units by resource_kind, surfaces failures', async () => {
  const providers = [
    { name: 'a', resourceKind: 'bandwidth', metrics: async () => ({ ok: true, units: { bytes: 10 }, upstream_refs: ['s1'], window_secs: 60 }) },
    { name: 'b', resourceKind: 'bandwidth', metrics: async () => ({ ok: true, units: { bytes: 5 }, upstream_refs: ['s1', 's2'], window_secs: 60 }) },
    { name: 'c', resourceKind: 'storage', metrics: async () => ({ ok: false, error: 'daemon down' }) },
    { name: 'd', resourceKind: 'compute', metrics: async () => null },
  ];
  const out = await meterAll(providers);
  assert.equal(out.by_resource.bandwidth.units.bytes, 15);
  assert.deepEqual(out.by_resource.bandwidth.upstream_refs.sort(), ['s1', 's2']);
  assert.equal(out.by_resource.storage, undefined);
  const c = out.providers.find((p) => p.name === 'c');
  assert.equal(c.metered, false);
  assert.equal(c.metrics.ok, false);
  const d = out.providers.find((p) => p.name === 'd');
  assert.equal(d.metered, false);
  assert.equal(d.metrics, undefined);
});

test('probeCapabilities reports real host values, netMbps honest null', async () => {
  const caps = await probeCapabilities();
  assert.ok(caps.cpuCores > 0);
  assert.ok(caps.ramGb > 0);
  assert.equal(caps.netMbps, null);
  assert.equal(typeof caps.docker, 'boolean');
  assert.equal(typeof caps.btfsApi, 'boolean');
});

test('canonicalJson is deterministic regardless of key order', () => {
  const a = canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: 3 } });
  const b = canonicalJson({ a: { c: 3, d: [2, { x: 2, y: 1 }] }, b: 1 });
  assert.equal(a, b);
});

test('receipt sign/verify roundtrip + tamper detection', async () => {
  const seed = randomBytes(32);
  const seedB64 = Buffer.from(seed).toString('base64');
  const body = {
    market: 'mkt-1', meter_kind: 'bandwidth',
    units: { bytes_served: 1234 }, period_secs: 3600,
    upstream_refs: ['sess-9'], node_did: 'did:key:ztest',
    issued_at: 1700000000,
  };
  const signed = await signReceipt(body, seedB64);
  assert.ok(signed.id && signed.sig && signed.pubkey);
  const pub = await getPublicKeyAsync(seed);
  assert.equal(signed.pubkey, Buffer.from(pub).toString('hex'));

  const v = await verifyReceipt(signed);
  assert.equal(v.valid, true);
  assert.equal(v.id, signed.id);

  // tampered units → invalid
  const bad = await verifyReceipt({ ...signed, units: { bytes_served: 9999 } });
  assert.equal(bad.valid, false);

  // same body → same id
  assert.equal(await receiptId(body), signed.id);
});
