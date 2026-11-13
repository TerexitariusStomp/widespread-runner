// Ported from LocalChimera (AGPL-3.0) — sdk/src/miners/BtfsStorageProvider.js — © LocalChimera contributors
//
// BtfsStorageProvider — walletless BTFS storage provider.
//
// Ported scope: daemon lifecycle (init/start/stop/_ensureDaemon/_ensureRepo)
// + storage ops (storeFile/pinByCid/retrieveFile) + real metrics() via the
// local BTFS HTTP API. The upstream file also contained a Robinhood-chain
// escrow job poller with relay/signer plumbing — that market does not exist
// in Widespread, so the chain-polling half was intentionally not ported
// (see PORTED.md). Security guarantees are preserved: no wallet, no BTT
// storage-host mode, no private keys.

import { spawn, execSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { BtfsClient } from '../btfs.js';
import { GenericProcessProvider } from './base.js';
import { log, warn } from '../log.js';

const TAG = 'btfs';
const BTFS_IMAGE = process.env.WIDESPREAD_BTFS_IMAGE || null;

export class BtfsStorageProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    const repoPath = opts.repoPath || path.join(os.homedir(), '.widespread', 'btfs-repo');
    super('btfs', {
      mode: 'process',
      binary: 'btfs',
      dockerImage: opts.dockerImage ?? BTFS_IMAGE,
      dockerArgs: [
        '-p', `${opts.apiPort || 5001}:5001`,
        '-p', '4001:4001',
        '-p', '4001:4001/udp',
        '-v', `${repoPath}:/data/btfs`,
        '-e', 'BTFS_PATH=/data/btfs',
      ],
      inlineArgs: ['daemon', '--enable-storage-host=false'],
      envVars: { BTFS_PATH: repoPath },
      requiresDir: false,
      resource_kind: 'storage',
      taskType: 412,
      rewardToken: 'BTT',
      rewardChain: 'btcc',
      resources: 'decentralized storage (pin/serve)',
      ...opts,
    });
    this.apiUrl = opts.apiUrl || `http://127.0.0.1:${opts.apiPort || 5001}`;
    this.repoPath = repoPath;
    this.client = opts.client || new BtfsClient({ apiUrl: this.apiUrl });
    this.daemonReady = false;
  }

  async init() {
    this.inContainer = process.env.WIDESPREAD_PRIVACY_MODE === 'true';
    this.hasBinary = false;
    try {
      execSync('which btfs', { stdio: 'ignore' });
      this.hasBinary = true;
    } catch { /* no host binary — docker path may still work */ }
    if (this.inContainer && !this.hasBinary) {
      throw new Error('btfs binary not found in container. Install in Dockerfile.');
    }
    if (!this.hasBinary) {
      if (!this.dockerImage) {
        throw new Error('no btfs binary on PATH and no WIDESPREAD_BTFS_IMAGE set — install go-btfs or pin a digest-tagged image');
      }
      try {
        execSync('docker --version', { stdio: 'ignore' });
      } catch {
        throw new Error('no btfs binary on PATH and Docker unavailable — BTFS provider cannot start a daemon');
      }
    }
    log(TAG, `walletless BTFS provider initialized (${this.hasBinary ? 'host binary' : 'docker'})`);
  }

  async start() {
    if (this.running) return { success: true, alreadyRunning: true };
    const daemon = await this._ensureDaemon();
    if (!daemon.success) return daemon;
    this.running = true;
    return { success: true, provider: 'btfs', mode: daemon.mode };
  }

  async stop() {
    if (!this.running) return { success: true, alreadyStopped: true };
    this.running = false;
    this.daemonReady = false;
    if (this.spawnedVia === 'docker') {
      try {
        execSync(`docker stop ${this.dockerName}`, { stdio: 'ignore' });
        execSync(`docker rm ${this.dockerName}`, { stdio: 'ignore' });
      } catch {}
    }
    if (this.process) {
      this.process.kill('SIGTERM');
      this.process = null;
    }
    return { success: true, provider: 'btfs' };
  }

  status() {
    const s = super.status();
    s.daemonReady = this.daemonReady;
    s.apiUrl = this.apiUrl;
    s.repoPath = this.repoPath;
    return s;
  }

  getClient() { return this.client; }

  async storeFile(file, { wrapWithDirectory = false } = {}) {
    const result = await this.client.add(file, { pin: true, wrapWithDirectory });
    return result.Hash || result.hash || result.Cid || result.cid;
  }

  async pinByCid(cid) { return this.client.pinAdd(cid); }
  async retrieveFile(cid) { return this.client.cat(cid); }

  /** Session ops: store(data_b64)→cid, fetch(cid)→data, pin(cid)→ok.
   *  Every op meters real bytes and returns the CID as an upstream ref. */
  async serve(op, params = {}) {
    if (op === 'store') {
      const bytes = Buffer.from(params.data_b64 || '', 'base64');
      if (!bytes.length) throw new Error('store: data_b64 required');
      const blob = new Blob([bytes]);
      const cid = await this.client.add(blob, { pin: params.pin !== false });
      const hash = cid.Hash || cid.hash || cid;
      return { result: { cid: String(hash) }, units: { bytes_stored: bytes.length }, upstream_refs: [`btfs:${hash}`] };
    }
    if (op === 'fetch') {
      if (!params.cid) throw new Error('fetch: cid required');
      const data = await this.client.cat(params.cid);
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      return {
        result: { cid: params.cid, data_b64: bytes.toString('base64') },
        units: { bytes_served: bytes.length },
        upstream_refs: [`btfs:${params.cid}`],
      };
    }
    if (op === 'pin') {
      if (!params.cid) throw new Error('pin: cid required');
      await this.client.pinAdd(params.cid);
      return { result: { cid: params.cid, pinned: true }, units: {}, upstream_refs: [`btfs:${params.cid}`] };
    }
    throw new Error(`serve('${op}') unsupported`);
  }

  /**
   * Real storage meter from the local BTFS API:
   *   /stats/bw  → cumulative bandwidth counters
   *   /repo/stat → repo size (bytes served/stored)
   *   /pin/ls    → pinned cids (upstream refs)
   */
  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    let bytesStored = 0;
    let bandwidthTotal = 0;
    let refs = [];

    try {
      const repo = await this.client.repoStat();
      bytesStored = Number(repo.RepoSize ?? repo.repoSize ?? 0);
    } catch (e) {
      errors.push(`repo/stat: ${e.message}`);
    }

    try {
      const bw = await this.client.bwStats();
      bandwidthTotal = Number(bw.TotalIn ?? 0) + Number(bw.TotalOut ?? 0);
    } catch (e) {
      errors.push(`stats/bw: ${e.message}`);
    }

    try {
      const pins = await this.client.pinLs();
      refs = Object.keys(pins?.Keys || pins || {}).map((cid) => `btfs:${cid}`);
    } catch (e) {
      errors.push(`pin/ls: ${e.message}`);
    }

    if (errors.length === 3) {
      return { ok: false, error: `btfs api unreachable (${errors.join('; ')})` };
    }

    return {
      ok: true,
      units: {
        bytes_stored: bytesStored,
        bandwidth_total: bandwidthTotal,
        pinned_cids: refs.length,
        uptime_secs: windowSecs,
      },
      upstream_refs: refs,
      window_secs: windowSecs,
    };
  }

  async _ensureDaemon() {
    const online = await this.client.isOnline();
    if (online) {
      this.daemonReady = true;
      return { success: true, mode: 'existing' };
    }
    await this._ensureRepo();
    return new Promise((resolve) => {
      if (this.hasBinary) {
        log(TAG, 'starting BTFS daemon (host binary)...');
        this.spawnedVia = 'binary';
        this.process = spawn('btfs', ['daemon', '--enable-storage-host=false'], {
          env: { ...process.env, BTFS_PATH: this.repoPath },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        log(TAG, 'starting walletless BTFS daemon via Docker...');
        this.spawnedVia = 'docker';
        this.process = spawn('docker', [
          'run', '--rm', '--name', this.dockerName,
          ...this.dockerArgs,
          this.dockerImage,
          'daemon', '--enable-storage-host=false',
        ]);
      }
      this.running = true;
      this.startedAt = Date.now();
      const appendLog = (level, data) => {
        const line = data.toString().trim();
        if (!line) return;
        this.logs.push({ ts: Date.now(), level, msg: line });
        if (this.logs.length > 500) this.logs.shift();
      };
      this.process.stdout.on('data', (d) => appendLog('info', d));
      this.process.stderr.on('data', (d) => appendLog('error', d));
      this.process.on('exit', (code) => {
        this.daemonReady = false;
        this.running = false;
        warn(TAG, `BTFS daemon exited with code ${code}`);
      });
      const wait = async () => {
        for (let i = 0; i < 30; i++) {
          try {
            await this.client.id();
            this.daemonReady = true;
            log(TAG, 'BTFS daemon online');
            resolve({ success: true, mode: 'spawned' });
            return;
          } catch {
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
        resolve({ success: false, error: 'BTFS daemon did not become reachable within 30s' });
      };
      wait();
    });
  }

  async _ensureRepo() {
    await fs.mkdir(this.repoPath, { recursive: true });
    const initialized = await fs.access(path.join(this.repoPath, 'config')).then(() => true).catch(() => false);
    if (!initialized) {
      log(TAG, 'initializing BTFS repo...');
      try {
        if (this.hasBinary) {
          execSync('btfs init', { stdio: 'ignore', env: { ...process.env, BTFS_PATH: this.repoPath } });
        } else {
          execSync(`docker run --rm -v "${this.repoPath}:/data/btfs" -e BTFS_PATH=/data/btfs ${this.dockerImage} init`, { stdio: 'ignore' });
        }
      } catch {
        throw new Error('Failed to initialize BTFS repo. Ensure btfs binary or Docker image is available.');
      }
    }
  }
}
