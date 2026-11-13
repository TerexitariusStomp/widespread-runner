// session.js — requester-facing resource sessions on the volunteer WS.
//
// The coordinator forwards requester traffic to this node as SESSION_*
// messages riding the same outbound WebSocket as job dispatch — no public
// endpoint needed (the "widespread-native" ingress; networks with native
// ingress answer over their own protocol instead).
//
//   SESSION_OPEN  {sessionId, offer, requester, quota, deadline, market_id}
//     → SESSION_ACCEPTED {endpoint_hint?} | SESSION_REJECTED {reason}
//   SESSION_CALL  {sessionId, seq, op, params}
//     → SESSION_RESULT {seq, ok, result?, units?, cumulative?, upstream_refs?, sig}
//   SESSION_CLOSE {sessionId}
//     → SESSION_CLOSED {final_units, calls, upstream_refs}
//     → final metered receipt POSTed to /api/coordinator/receipts (rcpt://)
//
// serve() on each provider does the actual work and reports metered units
// per call; every call result doubles as a signed meter tick. Sessions die
// honest: unknown session → rejected; serve failure → ok:false; quota
// exhaustion → auto-close + final receipt.

import { signAsync } from '@noble/ed25519';
import { signReceipt, postReceipt } from './reputation/receipts.js';
import { log, warn } from './log.js';

const TAG = 'session';
const te = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

const sha256Hex = async (s) =>
  hex(await crypto.subtle.digest('SHA-256', te.encode(s)));

export class SessionManager {
  /**
   * @param {object} opts
   * @param {Array}  opts.providers  - live provider instances
   * @param {object} opts.identity   - {volunteerId, seedB64, did}
   * @param {string} [opts.bridgeBase] - bridge origin for receipt posts
   */
  constructor({ providers, identity, bridgeBase } = {}) {
    this.providers = providers || [];
    this.identity = identity;
    this.bridgeBase = bridgeBase || process.env.WIDESPREAD_BRIDGE_URL
      || 'https://widespread-bridge.widespread.workers.dev';
    /** sessionId → {offer, requester, market_id, quota, deadline, opened,
     *   units: {kind→n}, upstream_refs: string[], calls} */
    this.sessions = new Map();
    this.onReceipt = null; // optional observer hook (tests)
  }

  providerFor(network) {
    return this.providers.find((p) => p.name === network);
  }

  /** Route a SESSION_* message. `send` takes a plain object. */
  async handle(msg, send) {
    switch (msg.type) {
      case 'SESSION_OPEN': return this.handleOpen(msg, send);
      case 'SESSION_CALL': return this.handleCall(msg, send);
      case 'SESSION_CLOSE': return this.handleClose(msg, send);
      default: warn(TAG, `unknown message type ${msg.type}`);
    }
  }

  async handleOpen(msg, send) {
    const offer = msg.offer || {};
    const provider = this.providerFor(offer.network || msg.network);
    if (!provider) {
      return send({ type: 'SESSION_REJECTED', sessionId: msg.sessionId, reason: `no provider for ${offer.network || '?'}` });
    }
    if (typeof provider.serve !== 'function') {
      return send({ type: 'SESSION_REJECTED', sessionId: msg.sessionId, reason: `${provider.name} cannot serve requests` });
    }
    const session = {
      id: msg.sessionId,
      offer,
      requester: msg.requester || '',
      market_id: msg.market_id || null,
      quota: msg.quota ?? null,
      quota_unit: msg.quota_unit || offer.unit || null,
      deadline: msg.deadline || null,
      opened: Date.now(),
      units: {},
      upstream_refs: [],
      calls: 0,
      provider,
    };
    this.sessions.set(msg.sessionId, session);
    if (session.deadline) {
      session.timer = setTimeout(() => {
        if (this.sessions.has(msg.sessionId)) this.closeSession(msg.sessionId, send, 'deadline');
      }, Math.max(1000, session.deadline * 1000 - Date.now())).unref?.();
    }
    send({
      type: 'SESSION_ACCEPTED',
      sessionId: msg.sessionId,
      endpoint_hint: offer.endpoint_hint
        || (typeof provider.serveEndpointHint === 'function' ? provider.serveEndpointHint() : null),
      ts: Math.floor(Date.now() / 1000),
    });
    log(TAG, `opened ${msg.sessionId} (${offer.network} for ${session.requester || 'anon'})`);
  }

  async handleCall(msg, send) {
    const s = this.sessions.get(msg.sessionId);
    if (!s) {
      return send({ type: 'SESSION_RESULT', sessionId: msg.sessionId, seq: msg.seq, ok: false, error: 'unknown session' });
    }
    if (s.deadline && Date.now() / 1000 > s.deadline) {
      await this.closeSession(s.id, send, 'deadline');
      return send({ type: 'SESSION_RESULT', sessionId: msg.sessionId, seq: msg.seq, ok: false, error: 'session expired' });
    }
    try {
      const out = await s.provider.serve(msg.op, msg.params || {}, { session: s, requester: s.requester });
      const units = out?.units || {};
      for (const [k, v] of Object.entries(units)) {
        if (Number.isFinite(v)) s.units[k] = (s.units[k] || 0) + v;
      }
      for (const r of out?.upstream_refs || []) {
        if (!s.upstream_refs.includes(r)) s.upstream_refs.push(r);
      }
      s.calls++;
      const sig = await this.signTick(s, msg.seq, units);
      send({
        type: 'SESSION_RESULT', sessionId: s.id, seq: msg.seq, ok: true,
        result: out?.result ?? null, units, cumulative: s.units,
        upstream_refs: out?.upstream_refs || [], sig,
      });
      if (s.quota != null && s.quota_unit && (s.units[s.quota_unit] || 0) >= s.quota) {
        log(TAG, `${s.id} quota ${s.quota} ${s.quota_unit} reached — closing`);
        await this.closeSession(s.id, send, 'quota');
      }
    } catch (e) {
      warn(TAG, `call ${s.id}#${msg.seq} failed: ${e.message}`);
      send({ type: 'SESSION_RESULT', sessionId: msg.sessionId, seq: msg.seq, ok: false, error: String(e.message).slice(0, 300) });
    }
  }

  async handleClose(msg, send) {
    await this.closeSession(msg.sessionId, send, 'requester');
  }

  /** Tear down + emit the final metered receipt (rcpt:// — settles the
   *  escrowed quota through the normal claim path). */
  async closeSession(sessionId, send, reason) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    if (s.timer) clearTimeout(s.timer);
    send({
      type: 'SESSION_CLOSED', sessionId, reason,
      final_units: s.units, calls: s.calls, upstream_refs: s.upstream_refs,
    });
    if (!Object.keys(s.units).length) return; // nothing served — no receipt to claim
    const receipt = await signReceipt({
      session_id: s.id,
      node_did: this.identity.did,
      network: s.offer.network,
      kind: s.offer.kind,
      unit: s.offer.unit,
      metered: s.units,
      calls: s.calls,
      period_secs: Math.round((Date.now() - s.opened) / 1000),
      requester: s.requester,
      market_id: s.market_id,
      upstream_refs: s.upstream_refs,
      issued_at: Math.floor(Date.now() / 1000),
    }, this.identity.seedB64);
    if (this.onReceipt) this.onReceipt(receipt);
    await postReceipt(this.bridgeBase, receipt)
      .catch((e) => warn(TAG, `${sessionId} receipt post failed: ${e.message}`));
  }

  /** Tick signature — `widespread-tick:<sessionId>:<seq>:<sha256(canonical(units))>`
   *  under the volunteer key; the coordinator binds it to the node DID. */
  async signTick(session, seq, units) {
    const body = { sessionId: session.id, seq, units, cumulative: session.units };
    const hash = await sha256Hex(JSON.stringify(body));
    const sig = await signAsync(
      te.encode(`widespread-tick:${session.id}:${seq}:${hash}`),
      Buffer.from(this.identity.seedB64, 'base64'));
    return hex(sig);
  }
}
