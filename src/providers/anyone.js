// Ported from LocalChimera (AGPL-3.0) — sdk/src/miners/AnyoneProtocolProvider.js — © LocalChimera contributors
//
// AnyoneProtocolProvider — Anyone Protocol onion-routing relay.
// Earns $ANYONE on Ethereum for bandwidth + uptime.
//
// Metering honesty note: the relay's tor MetricsPort is not enabled by
// default in the upstream container and a documented stable metrics
// endpoint is not guaranteed. When WIDESPREAD_ANYONE_METRICS_URL is set we
// scrape real prometheus counters; otherwise metrics() reports only what
// is verifiably true — {running, uptime_secs} — and marks itself
// challenge_only. No byte counts are ever fabricated.

import { GenericProcessProvider } from './base.js';

export class AnyoneProtocolProvider extends GenericProcessProvider {
  constructor(opts = {}) {
    super('anyone', {
      mode: 'process',
      binary: 'anyone-relay',
      dockerImage: opts.dockerImage ?? process.env.WIDESPREAD_ANYONE_IMAGE ?? null,
      dockerArgs: [
        '-p', `${opts.relayPort || 9001}:9001`,
      ],
      inlineArgs: [],
      requiresDir: opts.requiresDir ?? false,
      resource_kind: 'bandwidth',
      taskType: 411,
      rewardToken: 'ANYONE',
      rewardChain: 'ethereum',
      resources: 'onion-routing relay (bandwidth + CPU)',
      ...opts,
    });
    this.relayPort = opts.relayPort || 9001;
    this.evmAddress = this.payoutAddress;
    this.metricsUrl = opts.metricsUrl || process.env.WIDESPREAD_ANYONE_METRICS_URL || '';
    this.challengeOnly = !this.metricsUrl;
    if (this.evmAddress) {
      this.dockerArgs.push('-e', `ANYONE_REWARD_ADDRESS=${this.evmAddress}`);
      this.inlineArgs.push('--reward-address', this.evmAddress);
    }
    this.inlineArgs.unshift('--port', String(this.relayPort));
  }

  /**
   * Try a configured prometheus-style metrics endpoint (tor MetricsPort or
   * the relay's --metrics listener). Returns null when unconfigured or
   * unreachable — the caller then reports honestly.
   */
  async _scrapeMetrics() {
    if (!this.metricsUrl) return null;
    try {
      const res = await fetch(this.metricsUrl, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return null;
      const text = await res.text();
      // Parse prometheus counters: read_history_total_bytes / write_history...
      // plus generic tor/relay byte counters.
      const counters = {};
      for (const line of text.split('\n')) {
        const m = line.match(/^([a-zA-Z_:][\w:]*)\s+([0-9.eE+-]+)/);
        if (m) counters[m[1]] = Number(m[2]);
      }
      const read = counters.tor_read_history_total_bytes ?? counters.read_history_total_bytes ?? counters.bytes_read_total ?? 0;
      const written = counters.tor_write_history_total_bytes ?? counters.write_history_total_bytes ?? counters.bytes_written_total ?? 0;
      const bytesRelayed = read + written;
      if (!bytesRelayed && !Object.keys(counters).length) return null;
      return { bytes_relayed: bytesRelayed, counters: Object.keys(counters).length };
    } catch {
      return null;
    }
  }

  async metrics() {
    const windowSecs = this.uptimeSecs();
    const scraped = await this._scrapeMetrics();
    if (scraped) {
      return {
        ok: true,
        units: {
          bytes_relayed: scraped.bytes_relayed,
          uptime_secs: windowSecs,
          running: this.running ? 1 : 0,
        },
        upstream_refs: [],
        window_secs: windowSecs,
      };
    }
    if (!this.running) {
      return { ok: false, error: 'relay not running and no metrics endpoint reachable' };
    }
    // Honest degradation: verifiable liveness only, no byte counts.
    return {
      ok: true,
      challenge_only: true,
      units: { running: 1, uptime_secs: windowSecs },
      upstream_refs: [],
      window_secs: windowSecs,
      note: 'no metrics endpoint configured (WIDESPREAD_ANYONE_METRICS_URL) — liveness only',
    };
  }
}
