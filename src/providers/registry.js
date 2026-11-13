// registry.js — declarative table of every external network the runner can
// serve. Shipped rows are proven against the LocalChimera port; candidates
// carry real config but stay disabled until an operator completes the
// live-smoke + metering verification in ROADMAP.md.
//
// taskType: 402 inference | 410 compute | 411 bandwidth | 412 storage
// (400–403 are coordinator task-market domains, not resource classes).
// mode: 'process' (spawn/docker) | 'api' (key-gated) | 'custom' (in-repo).

import { GenericProcessProvider } from './base.js';
import { warn } from '../log.js';

const TAG = 'registry';

export const PROVIDER_DEFS = [
  // --- shipped (proven in LocalChimera, real meters) -----------------------
  {
    name: 'golem', taskType: 410, resource_kind: 'compute',
    mode: 'process', binary: 'yagna',
    // host binary preferred; container mode needs a digest-pinned image via env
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

  // --- candidates: real config, disabled pending live smoke --------------
  {
    name: 'storj', taskType: 412, resource_kind: 'storage',
    mode: 'process', dockerImage: 'storjlabs/storagenode:latest',
    dockerArgs: ['-p', '14002:14002', '-p', '28967:28967'],
    requires: ['docker'],
    meter_kind: 'sno-api:14002', upstream_ref_kind: 'satellite_ids',
    status: 'candidate', enabled: false,
  },
  {
    name: 'sia-hostd', taskType: 412, resource_kind: 'storage',
    mode: 'process', dockerImage: 'siafoundation/hostd:latest',
    dockerArgs: ['-p', '9980:9980'],
    requires: ['docker'],
    meter_kind: 'hostd-api:9980', upstream_ref_kind: 'contract_ids',
    status: 'candidate', enabled: false,
  },
  {
    name: 'theta-edge', taskType: 410, resource_kind: 'compute',
    mode: 'process', dockerImage: 'thetalabs/edge-node:latest',
    dockerArgs: ['-p', '15888:15888'],
    requires: ['docker'],
    meter_kind: 'edge-node:15888-or-challenge', upstream_ref_kind: 'job_ids',
    status: 'candidate', enabled: false,
  },
  {
    name: 'aioz', taskType: 410, resource_kind: 'compute',
    mode: 'process', dockerImage: 'aioznetwork/aioznode:latest',
    binary: 'aioznode',
    requires: ['docker'],
    meter_kind: 'aioznode-stats-cli', upstream_ref_kind: 'task_ids',
    status: 'candidate', enabled: false,
  },
  {
    name: 'hoprd', taskType: 411, resource_kind: 'bandwidth',
    mode: 'process', dockerImage: 'gcr.io/hoprassociation/hoprd:stable',
    dockerArgs: ['-p', '3001:3001'],
    requires: ['docker', 'apiKey'], // HOPRD_API_KEY env
    meter_kind: 'hoprd-api:3001', upstream_ref_kind: 'channel_ids',
    status: 'candidate', enabled: false,
  },
  {
    name: 'nosana', taskType: 410, resource_kind: 'compute',
    mode: 'process', dockerImage: 'nosana/nosana-node:latest',
    binary: 'nosana',
    requires: ['docker'],
    meter_kind: 'nosana-status-cli', upstream_ref_kind: 'job_ids',
    status: 'candidate', enabled: false,
  },
  {
    name: 'ionet-worker', taskType: 410, resource_kind: 'compute',
    mode: 'process', dockerImage: null,
    meter_kind: 'closed-telemetry', upstream_ref_kind: 'none',
    challengeOnly: true,
    status: 'candidate', enabled: false,
  },
  {
    name: 'netmind', taskType: 410, resource_kind: 'compute',
    mode: 'process', dockerImage: null,
    meter_kind: 'closed-telemetry', upstream_ref_kind: 'none',
    challengeOnly: true,
    status: 'candidate', enabled: false,
  },
  // Wave C — need live verification before any config is committed to.
  {
    name: 'sentinel-dvpn', taskType: 411, resource_kind: 'bandwidth',
    mode: 'api',
    meter_kind: 'sentinel-api', upstream_ref_kind: 'session_ids',
    status: 'candidate', enabled: false, wave: 'C',
  },
  {
    name: 'spheron', taskType: 410, resource_kind: 'compute',
    mode: 'api',
    meter_kind: 'spheron-api', upstream_ref_kind: 'fizz_ids',
    status: 'candidate', enabled: false, wave: 'C',
  },
  {
    name: 'infernet', taskType: 402, resource_kind: 'inference',
    mode: 'api',
    meter_kind: 'infernet-api', upstream_ref_kind: 'delegation_ids',
    status: 'candidate', enabled: false, wave: 'C',
  },
  {
    name: 'filecoin-pdp', taskType: 412, resource_kind: 'storage',
    mode: 'api',
    meter_kind: 'pdp-proof', upstream_ref_kind: 'deal_ids',
    status: 'candidate', enabled: false, wave: 'C',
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
