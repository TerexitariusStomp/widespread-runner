// Ported from LocalChimera (AGPL-3.0) — sdk/src/miners/GenericProcessProvider.js — © LocalChimera contributors
//
// GenericProcessProvider — base class for external DePIN process providers.
//
// Two modes:
//   - 'process': spawns a binary or Docker container, collects logs, manages lifecycle
//   - 'api': lightweight flag-based provider for API-key-gated networks
//
// Renames vs source: CHIMERA_* → WIDESPREAD_*, CHIMERA_PRIVACY_MODE →
// WIDESPREAD_PRIVACY_MODE, docker names widespread-*, data under ~/.widespread/.
//
// Security guarantee: no private keys. Uses protocol payout address only.
//
// Metrics contract: metrics() returns
//   { ok: true, units: {...}, upstream_refs: [...], window_secs: <n> }
// or, on honest failure,
//   { ok: false, error: '<reason>' }
// or null when the provider has no meter. Subclasses override.

import { spawn, execSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { getProtocolPayoutAddress } from './address.js';

export class GenericProcessProvider {
  constructor(name, config = {}) {
    this.name = name;
    this.mode = config.mode || 'process'; // 'process' | 'api'
    this.process = null;
    this.running = false;
    this.startedAt = null;
    this.logs = [];
    this.payoutAddress = getProtocolPayoutAddress(config);
    this.challengeOnly = !!config.challengeOnly;

    // API mode config
    this.apiKey = config.apiKey || process.env[`${name.toUpperCase().replace(/-/g, '_')}_API_KEY`] || '';
    this.apiUrl = config.apiUrl || '';

    // Process mode config
    this.binary = config.binary || null;          // inline binary name (e.g. 'yagna')
    this.dockerImage = config.dockerImage || null; // docker image
    this.dockerName = config.dockerName || `widespread-${name}`;
    this.dockerArgs = config.dockerArgs || [];     // extra docker args (ports, caps, volumes)
    this.inlineArgs = config.inlineArgs || [];     // args for inline binary
    this.envVars = config.envVars || {};           // extra env vars
    this.dataDir = config.dataDir || path.join(os.homedir(), '.widespread', name);
    this.upstreamDir = config.upstreamDir || path.join(os.homedir(), '.widespread', 'upstream', name);
    this.startupTimeout = config.startupTimeout || 5000;
    this.resources = config.resources || '';
    this.resourceKind = config.resource_kind || null;
    this.taskType = config.taskType ?? null;
    this.rewardToken = config.rewardToken || null;
    this.rewardChain = config.rewardChain || null;

    // Prerequisites to check in init()
    this.requires = config.requires || []; // e.g. ['docker', 'nvidia-smi', 'python3']
    this.requiresDir = config.requiresDir !== false && !config.binary; // check upstreamDir exists (host mode)
  }

  async init() {
    if (this.mode === 'api') {
      if (this.apiKey === '' && this.requires.includes('apiKey')) {
        throw new Error(`${this.name}: API key not set`);
      }
      return;
    }

    this.inContainer = process.env.WIDESPREAD_PRIVACY_MODE === 'true';

    if (this.inContainer && this.binary) {
      try {
        execSync(`which ${this.binary}`, { stdio: 'ignore' });
      } catch {
        throw new Error(`${this.binary} binary not found in container. Install in Dockerfile.`);
      }
      if (this.dataDir) {
        await fs.mkdir(this.dataDir, { recursive: true });
      }
      return;
    }

    if (this.requiresDir) {
      const exists = await fs.access(this.upstreamDir).then(() => true).catch(() => false);
      if (!exists) {
        throw new Error(`${this.name} not found at ${this.upstreamDir}`);
      }
    }

    for (const req of this.requires) {
      try {
        execSync(`which ${req}`, { stdio: 'ignore' });
      } catch {
        throw new Error(`${this.name}: prerequisite '${req}' not available`);
      }
    }
  }

  async start() {
    if (this.running) return { success: true, alreadyRunning: true };

    if (this.mode === 'api') {
      this.running = true;
      this.startedAt = Date.now();
      return { success: true, provider: this.name, mode: 'api', apiUrl: this.apiUrl, payoutAddress: this.payoutAddress };
    }

    // Inline spawns need the data dir to exist (it doubles as cwd).
    if (this.binary && this.dataDir) {
      await fs.mkdir(this.dataDir, { recursive: true }).catch(() => {});
    }

    return new Promise((resolve) => {
      const env = { ...process.env, ...this.envVars };

      if (this.inContainer && this.binary) {
        this.process = spawn(this.binary, this.inlineArgs, {
          cwd: this.dataDir,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else if (this.binary && !this.dockerImage) {
        this.process = spawn(this.binary, this.inlineArgs, {
          cwd: this.dataDir,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else if (this.dockerImage) {
        const args = [
          'run', '-d',
          '--name', this.dockerName,
          '--restart', 'unless-stopped',
          ...this.dockerArgs,
        ];
        for (const [k, v] of Object.entries(this.envVars)) {
          args.push('-e', `${k}=${v}`);
        }
        args.push(this.dockerImage);
        if (this.inlineArgs.length) args.push(...this.inlineArgs);
        this.process = spawn('docker', args, { cwd: this.upstreamDir, env });
      } else {
        resolve({ success: false, error: `${this.name}: no binary or dockerImage configured` });
        return;
      }

      this.running = true;
      this.startedAt = Date.now();

      this.process.stdout?.on('data', (data) => {
        const line = data.toString().trim();
        if (line) {
          this.logs.push({ ts: Date.now(), level: 'info', msg: line });
          if (this.logs.length > 500) this.logs.shift();
        }
      });

      this.process.stderr?.on('data', (data) => {
        const line = data.toString().trim();
        if (line) {
          this.logs.push({ ts: Date.now(), level: 'error', msg: line });
          if (this.logs.length > 500) this.logs.shift();
        }
      });

      this.process.on('exit', () => {
        this.running = false;
      });

      this.process.on('error', (err) => {
        this.running = false;
        resolve({ success: false, error: `${this.name}: ${err.message}` });
      });

      setTimeout(() => {
        if (this.process && !this.process.killed && this.running) {
          resolve({
            success: true,
            pid: this.process.pid,
            provider: this.name,
            mode: this.inContainer ? 'inline' : (this.dockerImage ? 'docker' : 'inline'),
          });
        } else {
          resolve({ success: false, error: `${this.name} exited immediately. Check logs.` });
        }
      }, this.startupTimeout);
    });
  }

  async stop() {
    if (!this.running) return { success: true, alreadyStopped: true };

    if (this.mode === 'api') {
      this.running = false;
      return { success: true, provider: this.name };
    }

    if (!this.inContainer && this.dockerImage) {
      try {
        execSync(`docker stop ${this.dockerName}`, { stdio: 'ignore' });
        execSync(`docker rm ${this.dockerName}`, { stdio: 'ignore' });
      } catch {}
    }

    if (this.process) {
      this.process.kill('SIGTERM');
    }

    this.running = false;
    return { success: true, provider: this.name };
  }

  /**
   * Metered-units snapshot for resource-market receipts.
   * Default: no meter — returns null. Subclasses override and must
   * fail honestly ({ ok:false, error }) when the daemon is unreachable.
   */
  async metrics() {
    return null;
  }

  /**
   * What this node can sell on-request. Default offers the resource kind
   * with the kind's default unit — operators price via WIDESPREAD_OFFER_*.
   * challengeOnly providers return null (no on-request serving).
   * Subclasses override for endpoint hints, terms, or a `tee` flag.
   */
  offerSpec() {
    // Only providers that actually override serve() may advertise — the
    // base serve() always throws, so offering without a real adapter would
    // accept sessions then fail every call (fabricated serving).
    if (this.challengeOnly || !this.resourceKind) return null;
    if (this.serve === GenericProcessProvider.prototype.serve) return null;
    return { kind: this.resourceKind };
  }

  /**
   * Serve one requester op inside a session. Subclasses override.
   * @returns {Promise<{result: any, units?: Record<string,number>, upstream_refs?: string[]}>}
   */
  async serve(op /*, params, ctx */) {
    throw new Error(`${this.name}: serve('${op}') unsupported`);
  }

  /** Optional ingress hint returned in SESSION_ACCEPTED. */
  serveEndpointHint() {
    return null;
  }

  /**
   * Requestor-helper escape hatch for scheduler-gated networks with no
   * simple CLI (golem-js apps, theta edgecloud clients, etc.). The
   * operator provides WIDESPREAD_<NAME>_REQUESTOR — an executable that
   * reads one JSON request {op, params, session} on stdin and writes one
   * JSON response {result?, units?, upstream_refs?} on stdout. Anything
   * else (nonzero exit, bad JSON, timeout) fails the call honestly —
   * no fabricated units. Without the env var, serve() must not be
   * reachable: offerSpec() returns null below when no helper exists.
   */
  requestorHelper() {
    const envName = `WIDESPREAD_${this.name.toUpperCase().replace(/-/g, '_')}_REQUESTOR`;
    return process.env[envName] || null;
  }

  hasRequestorHelper() {
    return !!this.requestorHelper();
  }

  async serveViaHelper(op, params = {}, ctx = {}) {
    const helper = this.requestorHelper();
    if (!helper) {
      throw new Error(`${this.name}: no requestor path — set WIDESPREAD_${this.name.toUpperCase().replace(/-/g, '_')}_REQUESTOR to an operator-run requestor agent`);
    }
    const { spawn } = await import('node:child_process');
    const input = JSON.stringify({ op, params, session: ctx.session ? { id: ctx.session.id, requester: ctx.session.requester } : null });
    return await new Promise((resolve, reject) => {
      const child = spawn(helper, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${this.name}: requestor helper timed out`)); }, 10 * 60 * 1000);
      child.stdout.on('data', (d) => { out += d; if (out.length > 8 * 1024 * 1024) child.kill('SIGKILL'); });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(new Error(`${this.name}: requestor helper spawn failed: ${e.message}`)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(`${this.name}: requestor helper exited ${code}: ${err.slice(0, 300)}`));
        try {
          const parsed = JSON.parse(out.trim().split('\n').pop());
          resolve({
            result: parsed.result ?? null,
            units: parsed.units || {},
            upstream_refs: parsed.upstream_refs || [],
          });
        } catch {
          reject(new Error(`${this.name}: requestor helper returned invalid JSON: ${out.slice(0, 200)}`));
        }
      });
      child.stdin.on('error', () => {}); // helper may exit before reading stdin
      child.stdin.write(input);
      child.stdin.end();
    });
  }

  uptimeSecs() {
    return this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0;
  }

  status() {
    const s = {
      provider: this.name,
      running: this.running,
      payoutAddress: this.payoutAddress,
      recentLogs: this.logs.slice(-10),
    };

    if (this.challengeOnly) s.challenge_only = true;
    if (this.resourceKind) s.resource_kind = this.resourceKind;
    if (this.taskType !== null) s.taskType = this.taskType;

    if (this.mode === 'api') {
      s.mode = 'api';
      if (this.apiUrl) s.apiUrl = this.apiUrl;
    } else {
      s.pid = this.process?.pid || null;
      s.mode = this.inContainer ? 'inline' : (this.dockerImage ? 'docker' : 'inline');
    }

    if (this.resources) s.resources = this.resources;
    if (this.rewardToken) s.rewardToken = this.rewardToken;
    if (this.rewardChain) s.rewardChain = this.rewardChain;

    return s;
  }
}
