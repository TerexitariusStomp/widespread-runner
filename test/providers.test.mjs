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
import { StorjProvider } from '../src/providers/storj.js';
import { SiaHostdProvider } from '../src/providers/sia.js';
import { ThetaEdgeProvider } from '../src/providers/theta.js';
import { AiozProvider } from '../src/providers/aioz.js';
import { HoprdProvider } from '../src/providers/hoprd.js';
import { NosanaProvider } from '../src/providers/nosana.js';
import { IonetWorkerProvider } from '../src/providers/ionet.js';
import { SentinelProvider } from '../src/providers/sentinel.js';
import { SpheronProvider } from '../src/providers/spheron.js';
import { InfernetProvider } from '../src/providers/infernet.js';
import { FilecoinPdpProvider } from '../src/providers/filecoin-pdp.js';
import { NetmindProvider } from '../src/providers/netmind.js';
import { BeeProvider } from '../src/providers/bee.js';
import { AutonomiProvider } from '../src/providers/autonomi.js';
import { AkashProvider } from '../src/providers/akash.js';
import { ArweaveProvider } from '../src/providers/arweave.js';
import { GaianetProvider } from '../src/providers/gaianet.js';
import { NknProvider } from '../src/providers/nkn.js';
import { getProtocolPayoutAddress, getProtocolClaimant, DEFAULT_PROTOCOL_PAYOUT_ADDRESS } from '../src/providers/address.js';

const REQUIRED = ['name', 'taskType', 'resource_kind', 'mode', 'meter_kind', 'upstream_ref_kind', 'status', 'enabled'];
const CANDIDATES = new Set(); // every row ships with a real meter
const DISABLED = new Set();

test('registry rows have all required fields and no mutable image tags', () => {
  assert.ok(PROVIDER_DEFS.length >= 10);
  for (const d of PROVIDER_DEFS) {
    for (const k of REQUIRED) assert.ok(k in d, `${d.name} missing ${k}`);
    assert.match(d.mode, /^(process|api|custom)$/);
    assert.match(d.status, /^(shipped|candidate)$/);
    assert.ok([402, 410, 411, 412].includes(d.taskType), `${d.name} bad taskType`);
    if (d.dockerImage) assert.match(d.dockerImage, /@sha256:/, `${d.name} ships a mutable image tag`);
  }
});

test('shipped rows are enabled; only closed-telemetry candidates stay disabled', () => {
  const candidates = PROVIDER_DEFS.filter((d) => d.status === 'candidate').map((d) => d.name);
  assert.deepEqual(new Set(candidates), CANDIDATES);
  for (const d of PROVIDER_DEFS) {
    assert.equal(d.enabled, !DISABLED.has(d.name), `${d.name} enabled=${d.enabled}`);
  }
});

test('selectProviders filters by names and enabled', () => {
  assert.equal(selectProviders({ names: ['golem'] }).length, 1);
  assert.equal(selectProviders({ names: ['golem'] })[0].name, 'golem');
  // enabled rows select directly; includeDisabled returns the same set
  assert.equal(selectProviders({ names: ['netmind'] }).length, 1);
  assert.equal(selectProviders({ names: ['netmind'], includeDisabled: true }).length, 1);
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

// --- new-network meters: fixture-verified against documented API shapes --

function stubFetch(routes) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${String(url)}`;
    for (const [pattern, resp] of Object.entries(routes)) {
      if (key.startsWith(pattern)) {
        return {
          ok: resp.status === 200,
          status: resp.status,
          json: async () => (typeof resp.body === 'string' ? JSON.parse(resp.body) : resp.body),
          text: async () => (typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body)),
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
  return () => { globalThis.fetch = real; };
}

test('storj metrics() reads the SNO dashboard', async () => {
  const restore = stubFetch({
    'GET http://sno.test/api/sno/satellites': { status: 200, body: { bandwidthSummary: 1234, satellites: [{ id: 'satA' }] } },
    'GET http://sno.test/api/sno': { status: 200, body: { nodeID: 'node1', diskSpace: { used: 999 }, satellites: [{ id: 'satA', disqualified: null }] } },
  });
  try {
    const p = new StorjProvider({ api: 'http://sno.test', dockerImage: 'x@sha256:0' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.bytes_stored, 999);
    assert.equal(m.units.bytes_served, 1234);
    assert.ok(m.upstream_refs.includes('storj:node1'));
    assert.ok(m.upstream_refs.includes('storj-sat:satA'));
  } finally { restore(); }
});

test('storj metrics() fails honestly when dashboard is down', async () => {
  const p = new StorjProvider({ api: 'http://127.0.0.1:1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
  assert.match(m.error, /storj dashboard unreachable/);
});

test('sia metrics() reads hostd prometheus + state + contracts', async () => {
  const restore = stubFetch({
    'GET http://hostd.test/api/state/host': { status: 200, body: { publicKey: 'ed25519:abc' } },
    'GET http://hostd.test/api/metrics': { status: 200, body: 'hostd_storage_contract_bytes 4096\nhostd_contracts_active 3\n' },
    'POST http://hostd.test/api/contracts': { status: 200, body: { contracts: [{ id: 'c1' }, { id: 'c2' }] } },
  });
  try {
    const p = new SiaHostdProvider({ api: 'http://hostd.test', password: 'x' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.bytes_stored, 4096);
    assert.equal(m.units.contracts, 3);
    assert.ok(m.upstream_refs.includes('sia:ed25519:abc'));
    assert.ok(m.upstream_refs.includes('sia:c1'));
  } finally { restore(); }
});

test('sia metrics() fails honestly when hostd is down', async () => {
  const p = new SiaHostdProvider({ api: 'http://127.0.0.1:1', password: 'x' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('theta metrics() counts completed/rewarded edge jobs', async () => {
  const jobs = { status: 'success', body: [
    { id: 'j1', status: 'completed', reward_amount: '0' },
    { id: 'j2', status: 'rewarded', reward_amount: '200' },
    { id: 'j3', status: 'errored' },
  ] };
  const restore = stubFetch({
    'POST http://theta.test/rpc': { status: 200, body: { jsonrpc: '2.0', id: 1, result: jobs } },
    'POST http://core.test/rpc': { status: 200, body: { jsonrpc: '2.0', id: 1, result: { address: '0xnode' } } },
  });
  try {
    const p = new ThetaEdgeProvider({ launcherRpc: 'http://theta.test', coreRpc: 'http://core.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.jobs, 6); // 2 good jobs × 3 job types
    assert.equal(m.units.rewarded_jobs, 3);
    assert.equal(m.units.reward_wei, 600);
    assert.ok(m.upstream_refs.includes('theta:j1'));
  } finally { restore(); }
});

test('theta metrics() fails honestly when node is down', async () => {
  const p = new ThetaEdgeProvider({ launcherRpc: 'http://127.0.0.1:1', coreRpc: 'http://127.0.0.1:1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('hoprd metrics() reads prometheus + channels + addresses', async () => {
  const restore = stubFetch({
    'GET http://hopr.test/api/v3/account/addresses': { status: 200, body: { hopr: '12D3KooWpeer' } },
    'GET http://hopr.test/api/v3/channels': { status: 200, body: { outgoing: [{ id: 'ch1' }], incoming: [{ id: 'ch2' }] } },
    'GET http://hopr.test/api/v3/node/metrics': { status: 200, body: 'hopr_packets_forwarded 42\nhopr_bytes_relayed 2048\n' },
  });
  try {
    const p = new HoprdProvider({ api: 'http://hopr.test', apiKey: 'k' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.channels, 2);
    assert.equal(m.units.packets, 42);
    assert.equal(m.units.bytes_relayed, 2048);
    assert.ok(m.upstream_refs.includes('hopr:12D3KooWpeer'));
  } finally { restore(); }
});

test('hoprd metrics() fails honestly when API is down', async () => {
  const p = new HoprdProvider({ api: 'http://127.0.0.1:1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('ionet metrics() reads the public IO explorer', async () => {
  const restore = stubFetch({
    'GET http://io.test/v1/io-explorer/devices/dev1/details': { status: 200, body: { uptime: 98.5, traffic_transmitted: 777, total_jobs: 9, status: 'online' } },
  });
  try {
    const p = new IonetWorkerProvider({ deviceId: 'dev1', apiUrl: 'http://io.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.uptime_pct, 98.5);
    assert.equal(m.units.bytes_served, 777);
    assert.equal(m.units.jobs, 9);
    assert.deepEqual(m.upstream_refs, ['ionet:dev1']);
  } finally { restore(); }
});

test('ionet metrics() fails honestly without a device id', async () => {
  const p = new IonetWorkerProvider({ deviceId: '' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
  assert.match(m.error, /DEVICE_ID/);
});

test('infernet metrics() reports health + jobs where exposed', async () => {
  const restore = stubFetch({
    'GET http://inf.test/health': { status: 200, body: { status: 'healthy' } },
    'GET http://inf.test/info': { status: 200, body: { coordinator: '0xcoord', wallet: '0xw' } },
    'GET http://inf.test/api/jobs': { status: 200, body: [{ id: 'job1', status: 'complete' }, { id: 'job2', status: 'running' }] },
  });
  try {
    const p = new InfernetProvider({ api: 'http://inf.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.healthy, 1);
    assert.equal(m.units.jobs, 2);
    assert.equal(m.units.jobs_completed, 1);
    assert.ok(m.upstream_refs.includes('infernet:0xcoord'));
    assert.equal('challenge_only' in m, false);
  } finally { restore(); }
});

test('infernet metrics() marks challenge_only when no job list exists', async () => {
  const restore = stubFetch({
    'GET http://inf.test/health': { status: 200, body: { status: 'healthy' } },
  });
  try {
    const p = new InfernetProvider({ api: 'http://inf.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.healthy, 1);
    assert.equal(m.challenge_only, true);
    assert.ok(!('jobs' in m.units), 'must not fabricate job counts');
  } finally { restore(); }
});

test('filecoin-pdp metrics() reads a configured proof endpoint', async () => {
  const restore = stubFetch({
    'GET http://pdp.test/status': { status: 200, body: { proofs: 5, data_sets: 2, bytes_stored: 8192, deal_ids: ['d1'] } },
  });
  try {
    const p = new FilecoinPdpProvider({ apiUrl: 'http://pdp.test/status', providerId: 'f0p1' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.proofs, 5);
    assert.equal(m.units.bytes_stored, 8192);
    assert.ok(m.upstream_refs.includes('filecoin-pdp:f0p1'));
    assert.ok(m.upstream_refs.includes('filecoin-pdp:d1'));
  } finally { restore(); }
});

test('filecoin-pdp metrics() fails honestly without an endpoint', async () => {
  const p = new FilecoinPdpProvider({ apiUrl: '', providerId: 'f0p1' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('aioz metrics() fails honestly when the CLI is absent', async () => {
  const p = new AiozProvider({ cli: 'aioznode-nonexistent-xyz' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('sentinel metrics() fails honestly without a node address', async () => {
  const p = new SentinelProvider({ nodeAddr: '', cli: 'sentinel-dvpncli-nonexistent' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('nosana metrics() fails honestly when CLI + node are absent', async () => {
  const p = new NosanaProvider({ cli: 'nosana-nonexistent-xyz', nodeAddress: '' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('spheron metrics() fails honestly when sphnctl is absent', async () => {
  const p = new SpheronProvider({ cli: 'sphnctl-nonexistent-xyz', fizzId: '' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('netmind metrics() finds the operator machine in the pool', async () => {
  const restore = stubFetch({
    'GET http://nm.test/v1/rentgpu/machines': { status: 200, body: [
      { node_name: 'other-node', up_time: 10, online_rate: 1.0 },
      { node_name: 'my-node', up_time: 764, online_rate: 0.9539, network_upload_speed: 917, gpu_count: 2 },
    ] },
  });
  try {
    const p = new NetmindProvider({ apiKey: 'k', nodeName: 'my-node', apiUrl: 'http://nm.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.node_uptime_secs, 764);
    assert.equal(m.units.online_rate, 0.9539);
    assert.equal(m.units.net_up_mbps, 917);
    assert.equal(m.units.gpus, 2);
    assert.deepEqual(m.upstream_refs, ['netmind:my-node']);
  } finally { restore(); }
});

test('netmind metrics() fails honestly when the machine leaves the pool', async () => {
  const restore = stubFetch({
    'GET http://nm.test/v1/rentgpu/machines': { status: 200, body: [{ node_name: 'other-node' }] },
  });
  try {
    const p = new NetmindProvider({ apiKey: 'k', nodeName: 'gone', apiUrl: 'http://nm.test' });
    const m = await p.metrics();
    assert.equal(m.ok, false);
    assert.match(m.error, /not in netmind pool/);
  } finally { restore(); }
});

test('netmind metrics() fails honestly unconfigured', async () => {
  const m1 = await new NetmindProvider({ apiKey: '', nodeName: 'x' }).metrics();
  assert.equal(m1.ok, false);
  const m2 = await new NetmindProvider({ apiKey: 'k', nodeName: '' }).metrics();
  assert.equal(m2.ok, false);
});

test('bee metrics() reads cheques + reserve state', async () => {
  const restore = stubFetch({
    'GET http://bee.test/addresses': { status: 200, body: { overlay: 'aabbcc', chequebook: '0xcb' } },
    'GET http://bee.test/chequebook/cheque': { status: 200, body: { lastcheques: [
      { peer: 'p1', lastreceived: { payout: '100' }, uncashed: '50' },
      { peer: 'p2', lastreceived: { payout: '25' }, uncashed: '0' },
    ] } },
    'GET http://bee.test/reservestate': { status: 200, body: { storageRadius: 8, capacity: 1000 } },
  });
  try {
    const p = new BeeProvider({ api: 'http://bee.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.cheque_peers, 2);
    assert.equal(m.units.cheque_payout, 125);
    assert.equal(m.units.cheque_uncashed, 50);
    assert.equal(m.units.storage_radius, 8);
    assert.ok(m.upstream_refs.includes('bee:aabbcc'));
    assert.ok(m.upstream_refs.includes('bee-peer:p1'));
  } finally { restore(); }
});

test('bee metrics() fails honestly when the node is down', async () => {
  const m = await new BeeProvider({ api: 'http://127.0.0.1:1' }).metrics();
  assert.equal(m.ok, false);
});

test('akash metrics() reads the public provider status', async () => {
  const restore = stubFetch({
    'GET http://akash.test/status': { status: 200, body: {
      address: 'akash1xyz',
      cluster: { leases: { active: 3, pending: 1 }, inventory: { cpu: { active: 12 }, gpu: { active: 2 } } },
      bidengine: { orders: 5 },
    } },
  });
  try {
    const p = new AkashProvider({ providerUrl: 'http://akash.test', address: 'akash1mine' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.active_leases, 3);
    assert.equal(m.units.pending_leases, 1);
    assert.equal(m.units.cpu_active, 12);
    assert.equal(m.units.bid_orders, 5);
    assert.ok(m.upstream_refs.includes('akash:akash1mine'));
    assert.ok(m.upstream_refs.includes('akash:akash1xyz'));
  } finally { restore(); }
});

test('akash metrics() fails honestly unconfigured', async () => {
  const m = await new AkashProvider({ providerUrl: '' }).metrics();
  assert.equal(m.ok, false);
});

test('arweave metrics() reads node info + prometheus', async () => {
  const restore = stubFetch({
    'GET http://ar.test/info': { status: 200, body: { height: 1500000, peers: 42, current: 'blockhash123' } },
    'GET http://ar.test/metrics': { status: 200, body: 'arweave_storage_bytes 777\narweave_network_tx_bytes 99\n' },
  });
  try {
    const p = new ArweaveProvider({ api: 'http://ar.test' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.height, 1500000);
    assert.equal(m.units.peers, 42);
    assert.equal(m.units.bytes_stored, 777);
    assert.ok(m.upstream_refs.includes('arweave:blockhash123'));
  } finally { restore(); }
});

test('arweave metrics() fails honestly when the node is down', async () => {
  const m = await new ArweaveProvider({ api: 'http://127.0.0.1:1' }).metrics();
  assert.equal(m.ok, false);
});

test('gaianet metrics() reports serving + challenge_only', async () => {
  const restore = stubFetch({
    'GET http://gaia.test/v1/models': { status: 200, body: { data: [{ id: 'llama-8b' }] } },
  });
  try {
    const p = new GaianetProvider({ api: 'http://gaia.test', nodeId: 'node-abc', cli: 'gaianet-nonexistent' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.serving, 1);
    assert.equal(m.units.models, 1);
    assert.equal(m.challenge_only, true);
    assert.ok(m.upstream_refs.includes('gaianet:node-abc'));
    assert.ok(m.upstream_refs.includes('gaianet-model:llama-8b'));
  } finally { restore(); }
});

test('gaianet metrics() fails honestly when node is absent', async () => {
  const p = new GaianetProvider({ api: 'http://127.0.0.1:1', nodeId: '', cli: 'gaianet-nonexistent' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('nkn metrics() reads the nknd dashboard', async () => {
  const restore = stubFetch({
    'GET http://nkn.test': { status: 200, body: { currNodeState: { syncState: 'PersistFinished', neighborCount: 12, height: 999, publicKey: 'pk1' } } },
  });
  try {
    const p = new NknProvider({ api: 'http://nkn.test', wallet: 'NKNwallet1' });
    const m = await p.metrics();
    assert.equal(m.ok, true);
    assert.equal(m.units.running, 1);
    assert.equal(m.units.relay_peers, 12);
    assert.equal(m.units.height, 999);
    assert.ok(m.upstream_refs.includes('nkn:NKNwallet1'));
    assert.ok(m.upstream_refs.includes('nkn:pk1'));
  } finally { restore(); }
});

test('nkn metrics() fails honestly when dashboard is down', async () => {
  const m = await new NknProvider({ api: 'http://127.0.0.1:1', wallet: '' }).metrics();
  assert.equal(m.ok, false);
});

test('autonomi metrics() fails honestly when antctl is absent', async () => {
  const p = new AutonomiProvider({ cli: 'antctl-nonexistent-xyz', rewardsAddress: '' });
  const m = await p.metrics();
  assert.equal(m.ok, false);
});

test('requestor-helper gate: no helper → no offer, honest serve failure', async () => {
  const { GolemProvider } = await import('../src/providers/golem.js');
  const g = new GolemProvider({});
  delete process.env.WIDESPREAD_GOLEM_REQUESTOR;
  assert.equal(g.offerSpec(), null, 'no helper → no offer advertised');
  await assert.rejects(() => g.serve('task', {}), /WIDESPREAD_GOLEM_REQUESTOR/);
  process.env.WIDESPREAD_GOLEM_REQUESTOR = '/bin/false';
  try {
    assert.deepEqual(g.offerSpec(), { kind: 'compute' }, 'helper set → offer advertised');
    await assert.rejects(() => g.serve('task', {}), /exited 1|timed out/);
  } finally { delete process.env.WIDESPREAD_GOLEM_REQUESTOR; }
});

test('netmind-infer surface: offerSpec + offer env name', async () => {
  const { NetmindProvider } = await import('../src/providers/netmind.js');
  const gpu = new NetmindProvider({ name: 'netmind' });
  delete process.env.WIDESPREAD_NETMIND_REQUESTOR;
  assert.equal(gpu.offerSpec(), null, 'gpu surface unserved without helper');
  const inf = new NetmindProvider({ name: 'netmind-infer', surface: 'infer' });
  assert.deepEqual(inf.offerSpec(), { kind: 'inference', unit: 'tokens' });
  await assert.rejects(() => inf.serve('infer', { messages: [] }), /INFER_KEY|inferKey|HTTP/);
});
