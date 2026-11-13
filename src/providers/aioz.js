// aioz.js — AIOZ dCDN node provider (aioznode / aioz-depin-cli).
//
// Host binary is the supported install (official GitHub release); docker
// via WIDESPREAD_AIOZ_IMAGE (digest-pinned) is a fallback.
// metrics() shells out to the node's own CLI:
//   aioznode stats                          → { storage:{total_count,total_size},
//                                             delivery:{upstream_speed},
//                                             transcoding:{status},
//                                             ai_task:[ids], ai_status }
//   aioznode reward balance --priv-key-file → { delivery_counter,
//                                             ai_earned_counter, ... }
// Units are the node's own counters; honest failure when CLI errors.

import { execFile } from 'node:child_process';
import { GenericProcessProvider } from './base.js';

function execJson(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`${cmd} ${args.join(' ')}: invalid JSON`));
      }
    });
  });
}

export class AiozProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('aioz', {
      mode: 'process',
      binary: 'aioznode',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_AIOZ_IMAGE ?? null,
      dockerArgs: ['-p', '1317:1317'],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'AIOZ',
      rewardChain: 'aioz',
      resources: 'dCDN storage + delivery bandwidth + AI/transcode compute',
      ...opts,
    });
    this.cli = opts.cli || process.env.WIDESPREAD_AIOZ_CLI || 'aioznode';
    this.privKeyFile = opts.privKeyFile || process.env.WIDESPREAD_AIOZ_PRIVKEY || '';
    if (opts.nodeHome || this.dataDir) {
      const home = opts.nodeHome || this.dataDir;
      this.inlineArgs = ['start', '--home', home, ...(this.privKeyFile ? ['--priv-key-file', this.privKeyFile] : [])];
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const errors = [];
    const refs = [];
    const units = { uptime_secs: windowSecs };

    try {
      const stats = await execJson(this.cli, ['stats']);
      const s = stats || {};
      if (s.storage) {
        units.storage_objects = Number(s.storage.total_count || 0);
        units.bytes_stored = Number(s.storage.total_size || 0);
      }
      if (s.delivery) units.upstream_speed = Number(s.delivery.upstream_speed || 0);
      if (Array.isArray(s.ai_task)) {
        units.ai_tasks_active = s.ai_task.length;
        for (const id of s.ai_task) refs.push(`aioz:${id}`);
      }
      if (s.ai_status) units.ai_online = s.ai_status === 'online' ? 1 : 0;
    } catch (e) {
      errors.push(`stats: ${e.message}`);
    }

    // Cumulative work counters from the reward view — the network's own
    // accounting of deliveries and AI tasks this node has completed.
    try {
      const args = ['reward', 'balance'];
      if (this.privKeyFile) args.push('--priv-key-file', this.privKeyFile);
      const bal = await execJson(this.cli, args);
      units.deliveries = Number(bal?.delivery_counter || 0);
      units.ai_tasks = Number(bal?.ai_earned_counter || 0);
    } catch (e) {
      errors.push(`reward: ${e.message}`);
    }

    const hasUnits = Object.keys(units).length > 1 || refs.length;
    if (!hasUnits) {
      return { ok: false, error: `aioznode unreachable (${errors.join('; ')})` };
    }
    return { ok: true, units, upstream_refs: refs, window_secs: windowSecs };
  }

  /** Requestor path via operator-run helper (WIDESPREAD_<NAME>_REQUESTOR).
   *  No helper configured → no offer advertised, sessions never open. */
  offerSpec() {
    return this.hasRequestorHelper() ? { kind: this.resourceKind } : null;
  }

  async serve(op, params, ctx) {
    return this.serveViaHelper(op, params, ctx);
  }
}
