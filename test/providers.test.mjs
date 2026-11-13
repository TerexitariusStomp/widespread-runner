// providers.test.mjs — registry shape, GenericProcessProvider lifecycle,
// honest-failure metrics() paths.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_DEFS, selectProviders, listProviders } from '../src/providers/registry.js';
import { GenericProcessProvider } from '../src/providers/base.js';
import { MysteriumProvider } from '../src/providers/mysterium.js';
import { AnyoneProtocolProvider } from '../src/providers/anyone.js';
import { BtfsStorageProvider } from '../src/providers/btfs.js';
import { GolemProvider } from '../src/providers/golem.js';
import { getProtocolPayoutAddress, getProtocolClaimant, DEFAULT_PROTOCOL_PAYOUT_ADDRESS } from '../src/providers/address.js';

const REQUIRED = ['name', 'taskType', 'resource_kind', 'mode', 'meter_kind', 'upstream_ref_kind', 'status', 'enabled'];
const SHIPPED = new Set(['golem', 'mysterium', 'btfs', 'anyone', 'qvac-local']);

test('registry rows have all required fields', () => {
  assert.ok(PROVIDER_DEFS.length >= 10);
  for (const d of PROVIDER_DEFS) {
    for (const k of REQUIRED) assert.ok(k in d, `${d.name} missing ${k}`);
    assert.match(d.mode, /^(process|api|custom)$/);
    assert.match(d.status, /^(shipped|candidate)$/);
    assert.ok([402, 410, 411, 412].includes(d.taskType), `${d.name} bad taskType`);
  }
});

test('shipped set is exactly the five proven providers and all are enabled', () => {
  const shipped = PROVIDER_DEFS.filter((d) => d.status === 'shipped').map((d) => d.name);
  assert.deepEqual(new Set(shipped), SHIPPED);
  for (const d of PROVIDER_DEFS.filter((x) => x.status === 'shipped')) {
    assert.equal(d.enabled, true, `${d.name} shipped but disabled`);
  }
  for (const d of PROVIDER_DEFS.filter((x) => x.status === 'candidate')) {
    assert.equal(d.enabled, false, `candidate ${d.name} must stay disabled`);
  }
});

test('selectProviders filters by names and enabled', () => {
  assert.equal(selectProviders({ names: ['golem'] }).length, 1);
  assert.equal(selectProviders({ names: ['golem'] })[0].name, 'golem');
  // candidates excluded unless includeDisabled
  assert.equal(selectProviders({ names: ['storj'] }).length, 0);
  assert.equal(selectProviders({ names: ['storj'], includeDisabled: true }).length, 1);
});

test('listProviders returns the status table', () => {
  const rows = listProviders();
  assert.equal(rows.length, PROVIDER_DEFS.length);
  assert.ok(rows.every((r) => r.name && r.meter_kind));
});

test('address helpers: payout + claimant env handling', () => {
  const saved = process.env.WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS;
  delete process.env.WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS;
  assert.equal(getProtocolPayoutAddress(), DEFAULT_PROTOCOL_PAYOUT_ADDRESS);
  process.env.WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS = '0xabc';
  assert.equal(getProtocolPayoutAddress(), '0xabc');
  if (saved) process.env.WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS = saved; else delete process.env.WIDESPREAD_PROTOCOL_PAYOUT_ADDRESS;

  const savedC = process.env.WIDESPREAD_CLAIMANT;
  delete process.env.WIDESPREAD_CLAIMANT;
  assert.equal(getProtocolClaimant(), '');
  assert.equal(getProtocolClaimant({ claimant: 'node.near' }), 'node.near');
  process.env.WIDESPREAD_CLAIMANT = 'env.near';
  assert.equal(getProtocolClaimant(), 'env.near');
  assert.equal(getProtocolClaimant({ claimant: 'opt.near' }), 'opt.near');
  if (savedC) process.env.WIDESPREAD_CLAIMANT = savedC; else delete process.env.WIDESPREAD_CLAIMANT;
});

test('GenericProcessProvider lifecycle with a fake sleep binary', async () => {
  const p = new GenericProcessProvider('sleeper', {
    binary: 'sleep',
    inlineArgs: ['30'],
    requiresDir: false,
    startupTimeout: 300,
  });
  await p.init();
  const started = await p.start();
  assert.equal(started.success, true);
  assert.ok(started.pid > 0);
  assert.equal(p.status().running, true);

  // restart is idempotent
  const again = await p.start();
  assert.equal(again.alreadyRunning, true);

  const stopped = await p.stop();
  assert.equal(stopped.success, true);
  assert.equal(p.status().running, false);
});

test('GenericProcessProvider.metrics() is null by default (no meter)', async () => {
  const p = new GenericProcessProvider('x', { mode: 'api' });
  assert.equal(await p.metrics(), null);
});

test('mysterium metrics() fails honestly when tequilapi is down', async () => {
  const p = new MysteriumProvider({ tequilapi: 'http://127.0.0.1:1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
  assert.match(m.error, /tequilapi unreachable/);
});

test('btfs metrics() fails honestly when the daemon is down', async () => {
  const p = new BtfsStorageProvider({ apiUrl: 'http://127.0.0.1:1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
  assert.match(m.error, /btfs api unreachable/);
});

test('golem metrics() fails honestly when yagna is unreachable', async () => {
  const p = new GolemProvider({ yagnaBase: 'http://127.0.0.1:1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('anyone metrics() reports liveness-only + challenge_only when running', async () => {
  const p = new AnyoneProtocolProvider({});
  assert.equal(p.challengeOnly, true);
  // not running → honest failure
  const down = await p.metrics();
  assert.equal(down.ok, false);
  // simulate running relay
  p.running = true;
  p.startedAt = Date.now() - 5000;
  const m = await p.metrics();
  assert.equal(m.ok, true);
  assert.equal(m.challenge_only, true);
  assert.equal(m.units.running, 1);
  assert.ok(m.units.uptime_secs >= 0);
  assert.equal('bytes_relayed' in m.units, false, 'must not fabricate byte counts');
});
