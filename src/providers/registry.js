// registry.js — declarative table of every external network the runner can
// serve. All rows with `enabled:true` have real meter implementations in
// src/providers/*.js — units come from each network's own API/CLI/chain
// state and fail honestly ({ok:false}) when the daemon is absent.
//
// taskType: 402 inference | 410 compute | 411 bandwidth | 412 storage
// (400–403 are coordinator task-market domains, not resource classes).
// mode: 'process' (spawn/docker) | 'api' (key/config-gated) | 'custom' (in-repo).
// Supply chain: host binaries preferred; container images are never
// shipped in defaults — operators set digest-pinned refs via
// WIDESPREAD_<NAME>_IMAGE.

import { GenericProcessProvider } from './base.js';
import { warn } from '../log.js';

const TAG = 'registry';

export const PROVIDER_DEFS = [
  {
    name: 'golem', taskType: 410, resource_kind: 'compute',
    mode: 'process', binary: 'yagna',
    dockerImage: null, imageEnv: 'WIDESPREAD_GOLEM_IMAGE',
    meter_kind: 'yagna-cli+rest', upstream_ref_kind: 'agreement_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'mysterium', taskType: 411, resource_kind: 'bandwidth',
    mode: 'process', binary: 'myst',
    dockerImage: null, imageEnv: 'WIDESPREAD_MYST_IMAGE',
    dockerArgs: ['--cap-add', 'NET_ADMIN'],
    meter_kind: 'tequilapi', upstream_ref_kind: 'session_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'btfs', taskType: 412, resource_kind: 'storage',
    mode: 'process', binary: 'btfs',
    dockerImage: null, imageEnv: 'WIDESPREAD_BTFS_IMAGE',
    meter_kind: 'btfs-api', upstream_ref_kind: 'pinned_cids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'anyone', taskType: 411, resource_kind: 'bandwidth',
    mode: 'process', binary: 'anyone-relay',
    dockerImage: null, imageEnv: 'WIDESPREAD_ANYONE_IMAGE',
    meter_kind: 'metrics-endpoint-or-challenge', upstream_ref_kind: 'relay_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'qvac-local', taskType: 402, resource_kind: 'inference',
    mode: 'custom',
    meter_kind: 'proof-of-inference', upstream_ref_kind: 'poi_receipts',
    status: 'shipped', enabled: true,
  },
  {
    name: 'storj', taskType: 412, resource_kind: 'storage',
    mode: 'process',
    dockerImage: null, imageEnv: 'WIDESPREAD_STORJ_IMAGE', // storjlabs/storagenode, digest-pinned
    dockerArgs: ['-p', '127.0.0.1:14002:14002', '-p', '28967:28967'],
    requires: ['docker'], // storagenode is container-only upstream
    meter_kind: 'sno-api:14002', upstream_ref_kind: 'node+satellite_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'sia-hostd', taskType: 412, resource_kind: 'storage',
    mode: 'process', binary: 'hostd',
    dockerImage: null, imageEnv: 'WIDESPREAD_HOSTD_IMAGE', // siafoundation/hostd, digest-pinned
    dockerArgs: ['-p', '127.0.0.1:9980:9980', '-p', '9981:9981', '-p', '9984:9984'],
    meter_kind: 'hostd-api:9980', upstream_ref_kind: 'host_key+contract_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'theta-edge', taskType: 410, resource_kind: 'compute',
    mode: 'process',
    dockerImage: null, imageEnv: 'WIDESPREAD_THETA_IMAGE', // thetalabsorg/edgelauncher_mainnet, digest-pinned
    dockerArgs: ['-p', '127.0.0.1:15888:15888', '-p', '127.0.0.1:17888:17888', '-p', '127.0.0.1:17935:17935'],
    requires: ['docker'], // edgelauncher is container-only upstream
    meter_kind: 'edgelauncher-rpc:15888', upstream_ref_kind: 'job_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'aioz', taskType: 410, resource_kind: 'compute',
    mode: 'process', binary: 'aioznode',
    dockerImage: null, imageEnv: 'WIDESPREAD_AIOZ_IMAGE',
    meter_kind: 'aioznode-stats-cli', upstream_ref_kind: 'task_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'hoprd', taskType: 411, resource_kind: 'bandwidth',
    mode: 'process', binary: 'hoprd',
    dockerImage: null, imageEnv: 'WIDESPREAD_HOPRD_IMAGE', // gcr.io/hoprassociation/hoprd, digest-pinned
    dockerArgs: ['-p', '127.0.0.1:3001:3001', '-p', '9091:9091'],
    meter_kind: 'hoprd-api:3001', upstream_ref_kind: 'peer+channel_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'nosana', taskType: 410, resource_kind: 'compute',
    mode: 'process', binary: 'nosana',
    dockerImage: null, imageEnv: 'WIDESPREAD_NOSANA_IMAGE',
    meter_kind: 'nosana-cli+logs', upstream_ref_kind: 'node_address',
    status: 'shipped', enabled: true,
  },
  {
    name: 'ionet-worker', taskType: 410, resource_kind: 'compute',
    mode: 'api',
    meter_kind: 'io-explorer-api', upstream_ref_kind: 'device_id',
    status: 'shipped', enabled: true,
  },
  {
    name: 'sentinel-dvpn', taskType: 411, resource_kind: 'bandwidth',
    mode: 'process', binary: 'sentinel-dvpncli',
    dockerImage: null, imageEnv: 'WIDESPREAD_SENTINEL_IMAGE',
    dockerArgs: ['--cap-add', 'NET_ADMIN'],
    meter_kind: 'chain-sessions+health-api', upstream_ref_kind: 'session+node_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'spheron', taskType: 410, resource_kind: 'compute',
    mode: 'process', binary: 'sphnctl',
    meter_kind: 'sphnctl-status', upstream_ref_kind: 'fizz_ids',
    challengeOnly: true, // FN liveness points are dashboard-only
    status: 'shipped', enabled: true,
  },
  {
    name: 'infernet', taskType: 402, resource_kind: 'inference',
    mode: 'process',
    dockerImage: null, imageEnv: 'WIDESPREAD_INFERNET_IMAGE',
    dockerArgs: ['-p', '127.0.0.1:4000:4000'],
    meter_kind: 'infernet-api:4000', upstream_ref_kind: 'job+contract_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'filecoin-pdp', taskType: 412, resource_kind: 'storage',
    mode: 'api',
    meter_kind: 'pdp-endpoint', upstream_ref_kind: 'provider+proof_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'netmind', taskType: 410, resource_kind: 'compute',
    mode: 'api',
    meter_kind: 'netmind-machines-api', upstream_ref_kind: 'node_name',
    status: 'shipped', enabled: true, // needs WIDESPREAD_NETMIND_API_KEY + _NODE
  },
  {
    name: 'netmind-infer', taskType: 402, resource_kind: 'inference',
    mode: 'api',
    meter_kind: 'netmind-inference-api', upstream_ref_kind: 'request_id',
    defaultOpts: { surface: 'infer' },
    status: 'shipped', enabled: true, // needs WIDESPREAD_NETMIND_API_KEY or _INFER_KEY
  },
  {
    name: 'bee', taskType: 412, resource_kind: 'storage',
    mode: 'process', binary: 'bee',
    dockerImage: null, imageEnv: 'WIDESPREAD_BEE_IMAGE', // ethersphere/bee, digest-pinned
    dockerArgs: ['-p', '127.0.0.1:1633:1633', '-p', '1634:1634'],
    meter_kind: 'bee-api:1633', upstream_ref_kind: 'overlay+cheque_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'autonomi', taskType: 412, resource_kind: 'storage',
    mode: 'process', binary: 'antctl',
    meter_kind: 'antctl-status+metrics', upstream_ref_kind: 'peer_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'akash', taskType: 410, resource_kind: 'compute',
    mode: 'api',
    meter_kind: 'provider-status:8443', upstream_ref_kind: 'provider_addr',
    status: 'shipped', enabled: true, // needs WIDESPREAD_AKASH_PROVIDER_URL
  },
  {
    name: 'arweave', taskType: 412, resource_kind: 'storage',
    mode: 'process', binary: 'arweave',
    dockerImage: null, imageEnv: 'WIDESPREAD_ARWEAVE_IMAGE',
    dockerArgs: ['-p', '127.0.0.1:1984:1984'],
    meter_kind: 'arweave-api:1984', upstream_ref_kind: 'block+wallet_ids',
    status: 'shipped', enabled: true,
  },
  {
    name: 'gaianet', taskType: 402, resource_kind: 'inference',
    mode: 'process', binary: 'gaianet',
    meter_kind: 'gaianet-info+models', upstream_ref_kind: 'node_id',
    challengeOnly: true, // request counters are domain-console telemetry
    status: 'shipped', enabled: true,
  },
  {
    name: 'nkn', taskType: 411, resource_kind: 'bandwidth',
    mode: 'process', binary: 'nknd',
    dockerImage: null, imageEnv: 'WIDESPREAD_NKN_IMAGE',
    dockerArgs: ['-p', '127.0.0.1:30003:30003', '-p', '30001:30001', '-p', '30002:30002'],
    meter_kind: 'nknd-dashboard:30003', upstream_ref_kind: 'pubkey+addr',
    status: 'shipped', enabled: true,
  },
];

const CUSTOM_BUILDERS = {
  golem: async (def, opts) =>
    new (await import('./golem.js')).GolemProvider(opts),
  mysterium: async (def, opts) =>
    new (await import('./mysterium.js')).MysteriumProvider(opts),
  anyone: async (def, opts) =>
    new (await import('./anyone.js')).AnyoneProtocolProvider(opts),
  btfs: async (def, opts) =>
    new (await import('./btfs.js')).BtfsStorageProvider(opts),
  'qvac-local': async (def, opts) =>
    (await import('../qvac/provider.js')).createQvacProvider(opts),
  storj: async (def, opts) =>
    new (await import('./storj.js')).StorjProvider(opts),
  'sia-hostd': async (def, opts) =>
    new (await import('./sia.js')).SiaHostdProvider(opts),
  'theta-edge': async (def, opts) =>
    new (await import('./theta.js')).ThetaEdgeProvider(opts),
  aioz: async (def, opts) =>
    new (await import('./aioz.js')).AiozProvider(opts),
  hoprd: async (def, opts) =>
    new (await import('./hoprd.js')).HoprdProvider(opts),
  nosana: async (def, opts) =>
    new (await import('./nosana.js')).NosanaProvider(opts),
  'ionet-worker': async (def, opts) =>
    new (await import('./ionet.js')).IonetWorkerProvider(opts),
  'sentinel-dvpn': async (def, opts) =>
    new (await import('./sentinel.js')).SentinelProvider(opts),
  spheron: async (def, opts) =>
    new (await import('./spheron.js')).SpheronProvider(opts),
  infernet: async (def, opts) =>
    new (await import('./infernet.js')).InfernetProvider(opts),
  'filecoin-pdp': async (def, opts) =>
    new (await import('./filecoin-pdp.js')).FilecoinPdpProvider(opts),
  netmind: async (def, opts) =>
    new (await import('./netmind.js')).NetmindProvider({ ...opts, surface: def.defaultOpts?.surface || opts.surface }),
  'netmind-infer': async (def, opts) =>
    new (await import('./netmind.js')).NetmindProvider({ ...opts, name: 'netmind-infer', surface: 'infer' }),
  bee: async (def, opts) =>
    new (await import('./bee.js')).BeeProvider(opts),
  autonomi: async (def, opts) =>
    new (await import('./autonomi.js')).AutonomiProvider(opts),
  akash: async (def, opts) =>
    new (await import('./akash.js')).AkashProvider(opts),
  arweave: async (def, opts) =>
    new (await import('./arweave.js')).ArweaveProvider(opts),
  gaianet: async (def, opts) =>
    new (await import('./gaianet.js')).GaianetProvider(opts),
  nkn: async (def, opts) =>
    new (await import('./nkn.js')).NknProvider(opts),
};

/**
 * Instantiate providers for enabled rows.
 * @param {object} opts - { names?: string[], providerOpts?: object, includeDisabled?: bool }
 * @returns {Promise<Array>} provider instances (init() NOT called)
 */
export async function buildProviders(opts = {}) {
  const defs = selectProviders({ enabled: true, names: opts.names, includeDisabled: opts.includeDisabled });
  const out = [];
  for (const def of defs) {
    try {
      const p = CUSTOM_BUILDERS[def.name]
        ? await CUSTOM_BUILDERS[def.name](def, { ...(opts.providerOpts || {}), ...(def.defaultOpts || {}) })
        : new GenericProcessProvider(def.name, { ...def, ...(opts.providerOpts || {}) });
      out.push(p);
    } catch (e) {
      warn(TAG, `provider ${def.name} failed to build: ${e.message}`);
    }
  }
  return out;
}

/**
 * Filter registry rows.
 * @param {object} sel - { enabled?: bool, names?: string[], includeDisabled?: bool }
 */
export function selectProviders(sel = {}) {
  let defs = PROVIDER_DEFS;
  if (sel.names?.length) {
    const want = new Set(sel.names);
    defs = defs.filter((d) => want.has(d.name));
  }
  if (!sel.includeDisabled) {
    defs = defs.filter((d) => d.enabled);
  }
  if (typeof sel.enabled === 'boolean' && !sel.includeDisabled) {
    defs = defs.filter((d) => d.enabled === sel.enabled);
  }
  return defs;
}

/** Registry table for status output. */
export function listProviders() {
  return PROVIDER_DEFS.map((d) => ({
    name: d.name,
    taskType: d.taskType,
    resource_kind: d.resource_kind,
    mode: d.mode,
    meter_kind: d.meter_kind,
    status: d.status,
    enabled: d.enabled,
    ...(d.challengeOnly ? { challenge_only: true } : {}),
    ...(d.wave ? { wave: d.wave } : {}),
  }));
}
