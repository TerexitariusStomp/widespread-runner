// Ported from LocalChimera (AGPL-3.0) — sdk/src/miners/GolemProvider.js — © LocalChimera contributors
//
// GolemProvider — Golem Network compute provider (yagna daemon).
// Now built on GenericProcessProvider lifecycle; metrics() reads real
// yagna state and fails honestly when the daemon is unreachable.

import { execFile } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { GenericProcessProvider } from './base.js';

function execJson(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(new Error(`${cmd} ${args.join(' ')}: invalid JSON`));
      }
    });
  });
}

export class GolemProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    const subnet = opts.subnet || 'public';
    super('golem', {
      mode: 'process',
      binary: 'yagna',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_GOLEM_IMAGE ?? null,
      dockerArgs: [
        '-e', `GOLEM_SUBNET=${subnet}`,
        '-v', '/var/run/docker.sock:/var/run/docker.sock',
        '-v', `${opts.dataDir || path.join(os.homedir(), '.widespread', 'golem', 'data')}:/root/.local/share/yagna`,
      ],
      inlineArgs: ['service', 'run'],
      envVars: { GOLEM_SUBNET: subnet },
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'compute',
      taskType: 410,
      rewardToken: 'GLM',
      rewardChain: 'polygon',
      resources: 'CPU + optional GPU compute marketplace',
      ...opts,
    });
    this.subnet = subnet;
    this.yagnaBase = opts.yagnaBase || process.env.WIDESPREAD_YAGNA_API || 'http://localhost:7465';
  }

  /**
   * Real metered units from the yagna daemon.
   * Tries `yagna payment status --json` + `yagna activity status`;
   * falls back to the REST identity endpoint GET {yagnaBase}/me.
   * Fails honestly when the daemon is down.
   */
  async metrics() {
    const windowSecs = this.uptimeSecs();
    let agreements = 0;
    let computedTasks = 0;
    const refs = [];
    const errors = [];

    // Path 1: yagna CLI activity status (works inline or on host with yagna on PATH)
    try {
      const activity = await execJson('yagna', ['activity', 'status', '--json']);
      const list = Array.isArray(activity) ? activity : activity?.activities || activity?.agreements || [];
      for (const a of list) {
        agreements++;
        if (a.agreementId || a.agreement_id || a.id) {
          refs.push(`golem:${String(a.agreementId || a.agreement_id || a.id)}`);
        }
        computedTasks += Number(a.exeUnitCount || a.exe_units || a.tasks || 0);
      }
    } catch (e) {
      errors.push(`activity: ${e.message}`);
    }

    // Path 2: yagna payment status --json (settlements → task counts)
    try {
      const pay = await execJson('yagna', ['payment', 'status', '--json']);
      const invoiceCount = Number(pay?.outgoing?.agreements?.length ?? pay?.incoming?.agreements?.length ?? 0);
      if (!agreements && invoiceCount) agreements = invoiceCount;
      for (const a of pay?.outgoing?.agreements || pay?.incoming?.agreements || []) {
        if (a.agreementId && !refs.includes(`golem:${a.agreementId}`)) refs.push(`golem:${a.agreementId}`);
      }
    } catch (e) {
      errors.push(`payment: ${e.message}`);
    }

    // Fallback: REST identity — proves the daemon is alive even if CLI
    // isn't wired to the same app-key. No units claimed from this alone.
    if (!agreements && !refs.length) {
      try {
        const res = await fetch(`${this.yagnaBase}/me`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const me = await res.json();
        return {
          ok: true,
          units: { running: 1, uptime_secs: windowSecs },
          upstream_refs: me?.identity ? [`golem:${String(me.identity)}`] : [],
          window_secs: windowSecs,
          note: 'yagna alive via REST; no agreements reported',
        };
      } catch (e) {
        errors.push(`rest: ${e.message}`);
      }
    }

    if (!agreements && !refs.length) {
      return { ok: false, error: `yagna unreachable (${errors.join('; ') || 'no data'})` };
    }

    return {
      ok: true,
      units: { agreements, computed_tasks: computedTasks, uptime_secs: windowSecs },
      upstream_refs: refs,
      window_secs: windowSecs,
    };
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
