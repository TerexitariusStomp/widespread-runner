// session.test.mjs — SessionManager + offer building honesty checks.

import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '../src/session.js';
import { buildOfferBody, offerConfigFor, DEFAULT_UNITS } from '../src/offers.js';
import { GenericProcessProvider } from '../src/providers/base.js';

const ID = { volunteerId: 'v1', seedB64: Buffer.alloc(32, 7).toString('base64'), did: 'did:key:zTest' };

function fakeProvider(name, { serve, resourceKind = 'storage', challengeOnly = false } = {}) {
  const p = new GenericProcessProvider(name, { challengeOnly });
  p.resourceKind = resourceKind;
  if (serve) p.serve = serve;
  return p;
}

test('offerSpec: base serve() (unsupported) → no offer; real serve → offer', () => {
  const noServe = fakeProvider('golem', { resourceKind: 'compute' });
  assert.equal(noServe.offerSpec(), null, 'inherited throwing serve() must not advertise');
  const withServe = fakeProvider('btfs', { resourceKind: 'storage', serve: async () => ({}) });
  assert.deepEqual(withServe.offerSpec(), { kind: 'storage' });
  const chal = fakeProvider('spheron', { resourceKind: 'compute', challengeOnly: true, serve: async () => ({}) });
  assert.equal(chal.offerSpec(), null, 'challengeOnly never offers');
});

test('offerConfigFor parses WIDESPREAD_OFFER_* and rejects malformed', () => {
  assert.equal(offerConfigFor('btfs', {}), null);
  const c = offerConfigFor('theta-edge', { WIDESPREAD_OFFER_THETA_EDGE: '0.002/tasks/100' });
  assert.deepEqual(c, { price: 0.002, unit: 'tasks', quotaMax: 100 });
  assert.equal(offerConfigFor('x', { WIDESPREAD_OFFER_X: 'abc' }), null);
  assert.equal(offerConfigFor('x', { WIDESPREAD_OFFER_X: '-1' }), null);
  assert.equal(DEFAULT_UNITS.inference, 'tokens');
});

test('buildOfferBody: unpriced provider → null; priced → signed-ready body', () => {
  const p = fakeProvider('btfs', { serve: async () => ({}) });
  assert.equal(buildOfferBody(p, ID), null, 'no WIDESPREAD_OFFER_BTFS → no offer');
  process.env.WIDESPREAD_OFFER_BTFS = '0.001';
  try {
    const body = buildOfferBody(p, ID);
    assert.equal(body.network, 'btfs');
    assert.equal(body.kind, 'storage');
    assert.equal(body.unit, 'bytes_month');
    assert.equal(body.price_near_per_unit, 0.001);
    assert.equal(body.node_did, ID.did);
  } finally { delete process.env.WIDESPREAD_OFFER_BTFS; }
});

test('SessionManager: open→call→close lifecycle, quota auto-close, honest rejects', async () => {
  const calls = [];
  const provider = {
    name: 'btfs',
    serve: async (op, params) => {
      calls.push([op, params]);
      if (op === 'boom') throw new Error('daemon down');
      return { result: { cid: 'bafyX' }, units: { bytes_stored: 10 }, upstream_refs: ['btfs:bafyX'] };
    },
  };
  const sent = [];
  const send = (m) => sent.push(m);
  const mgr = new SessionManager({ providers: [provider], identity: ID, bridgeBase: 'http://x' });
  mgr.onReceipt = () => {}; // don't hit network in tests

  // Unknown provider → rejected.
  await mgr.handle({ type: 'SESSION_OPEN', sessionId: 's0', offer: { network: 'nope' } }, send);
  assert.equal(sent.at(-1).type, 'SESSION_REJECTED');

  // Real open.
  sent.length = 0;
  await mgr.handle({ type: 'SESSION_OPEN', sessionId: 's1', offer: { network: 'btfs', unit: 'bytes_stored' }, requester: 'r', quota: 25, quota_unit: 'bytes_stored' }, send);
  assert.equal(sent.at(-1).type, 'SESSION_ACCEPTED');
  assert.equal(mgr.sessions.get('s1').quota, 25);

  // Call accumulates units; second call crosses quota → auto-close.
  sent.length = 0;
  await mgr.handle({ type: 'SESSION_CALL', sessionId: 's1', seq: 1, op: 'store', params: {} }, send);
  const r1 = sent.at(-1);
  assert.equal(r1.type, 'SESSION_RESULT');
  assert.equal(r1.ok, true);
  assert.equal(r1.units.bytes_stored, 10);
  assert.equal(r1.cumulative.bytes_stored, 10);
  assert.ok(r1.sig, 'tick must be signed');

  await mgr.handle({ type: 'SESSION_CALL', sessionId: 's1', seq: 2, op: 'store', params: {} }, send);
  const r2 = sent.at(-1);
  assert.equal(r2.cumulative.bytes_stored, 20);
  // quota 25 not yet hit — still open
  assert.ok(mgr.sessions.has('s1'));

  // Failing op → ok:false, no units.
  sent.length = 0;
  await mgr.handle({ type: 'SESSION_CALL', sessionId: 's1', seq: 3, op: 'boom' }, send);
  assert.equal(sent.at(-1).ok, false);
  assert.match(sent.at(-1).error, /daemon down/);

  // Push over quota — result then auto-close.
  sent.length = 0;
  await mgr.handle({ type: 'SESSION_CALL', sessionId: 's1', seq: 4, op: 'store' }, send);
  const r4 = sent.find((m) => m.type === 'SESSION_RESULT');
  assert.equal(r4.cumulative.bytes_stored, 30);
  assert.ok(!mgr.sessions.has('s1'), 'quota exhaustion auto-closes');
  assert.ok(sent.some((m) => m.type === 'SESSION_CLOSED' && m.reason === 'quota'));
});

test('SessionManager: close emits final receipt fields; unknown session call rejected', async () => {
  let receipt = null;
  const provider = { name: 'bee', serve: async () => ({ result: {}, units: { bytes_stored: 5 } }) };
  const sent = [];
  const mgr = new SessionManager({ providers: [provider], identity: ID });
  mgr.onReceipt = (r) => { receipt = r; };
  const send = (m) => sent.push(m);
  await mgr.handle({ type: 'SESSION_OPEN', sessionId: 's2', offer: { network: 'bee', kind: 'storage', unit: 'bytes_stored' } }, send);
  await mgr.handle({ type: 'SESSION_CALL', sessionId: 's2', seq: 1, op: 'store' }, send);
  sent.length = 0;
  await mgr.handle({ type: 'SESSION_CLOSE', sessionId: 's2' }, send);
  const closed = sent.at(-1);
  assert.equal(closed.type, 'SESSION_CLOSED');
  assert.equal(closed.final_units.bytes_stored, 5);
  assert.equal(closed.calls, 1);
  assert.ok(receipt, 'final receipt posted on close with units');
  assert.equal(receipt.session_id, 's2');

  sent.length = 0;
  await mgr.handle({ type: 'SESSION_CALL', sessionId: 'ghost', seq: 9, op: 'x' }, send);
  assert.equal(sent.at(-1).ok, false);
});
