// btfs.test.mjs — BtfsClient request construction against a mock fetch
// (no daemon needed) + pinArtifact helper.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BtfsClient, pinArtifact } from '../src/btfs.js';

/** Install a mock global fetch that records calls and replays `handler`. */
function mockFetch(handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const jsonRes = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

test('id() hits /api/v0/id on the configured apiUrl', async () => {
  const { calls, restore } = mockFetch(() => jsonRes({ ID: 'peer123' }));
  try {
    const c = new BtfsClient({ apiUrl: 'http://127.0.0.1:5999' });
    const out = await c.id();
    assert.equal(out.ID, 'peer123');
    assert.equal(calls[0].url, 'http://127.0.0.1:5999/api/v0/id');
  } finally { restore(); }
});

test('add() posts multipart with pin/wrap query params', async () => {
  const { calls, restore } = mockFetch(() => jsonRes({ Hash: 'bafyCID' }));
  try {
    const c = new BtfsClient({ apiUrl: 'http://127.0.0.1:5001' });
    const out = await c.add(new File([new Blob(['hello'])], 'f.txt'), { wrapWithDirectory: true });
    assert.equal(out.Hash, 'bafyCID');
    const u = new URL(calls[0].url);
    assert.equal(u.pathname, '/api/v0/add');
    assert.equal(u.searchParams.get('pin'), 'true');
    assert.equal(u.searchParams.get('wrap-with-directory'), 'true');
    assert.equal(calls[0].init.method, 'POST');
    assert.ok(calls[0].init.body instanceof FormData);
  } finally { restore(); }
});

test('pinAdd/pinRm construct POST with arg=cid; pinLs GETs /pin/ls', async () => {
  const { calls, restore } = mockFetch((url) => {
    if (url.includes('/pin/ls')) return jsonRes({ Keys: { bafy1: {}, bafy2: {} } });
    return jsonRes({ Pins: ['bafy1'] });
  });
  try {
    const c = new BtfsClient();
    await c.pinAdd('bafy1');
    let u = new URL(calls.at(-1).url);
    assert.equal(u.pathname, '/api/v0/pin/add');
    assert.equal(u.searchParams.get('arg'), 'bafy1');
    assert.equal(calls.at(-1).init.method, 'POST');

    await c.pinRm('bafy1');
    u = new URL(calls.at(-1).url);
    assert.equal(u.pathname, '/api/v0/pin/rm');

    const pins = await c.pinLs();
    assert.deepEqual(Object.keys(pins.Keys), ['bafy1', 'bafy2']);
    assert.equal(calls.at(-1).init.method ?? 'GET', 'GET');
  } finally { restore(); }
});

test('cat() requests /cat?arg=cid and returns a blob', async () => {
  const { calls, restore } = mockFetch(() => new Response('payload-bytes', { status: 200 }));
  try {
    const c = new BtfsClient();
    const blob = await c.cat('bafyX');
    assert.equal(await blob.text(), 'payload-bytes');
    const u = new URL(calls[0].url);
    assert.equal(u.pathname, '/api/v0/cat');
    assert.equal(u.searchParams.get('arg'), 'bafyX');
  } finally { restore(); }
});

test('isOnline() is honest true/false; request errors carry status', async () => {
  let m = mockFetch(() => jsonRes({ ID: 'x' }));
  try {
    assert.equal(await new BtfsClient().isOnline(), true);
  } finally { m.restore(); }

  m = mockFetch(() => { throw new Error('conn refused'); });
  try {
    assert.equal(await new BtfsClient().isOnline(), false);
  } finally { m.restore(); }

  m = mockFetch(() => new Response('nope', { status: 500 }));
  try {
    await assert.rejects(new BtfsClient().version(), (e) => /500/.test(e.message));
  } finally { m.restore(); }
});

test('pinArtifact(filePath) reads the file and returns the cid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wsp-btfs-'));
  const fp = join(dir, 'artifact.txt');
  await writeFile(fp, 'artifact-data');
  const { calls, restore } = mockFetch(() => jsonRes({ Hash: 'bafyART' }));
  try {
    const cid = await pinArtifact(fp, { apiUrl: 'http://127.0.0.1:5001' });
    assert.equal(cid, 'bafyART');
    const u = new URL(calls[0].url);
    assert.equal(u.pathname, '/api/v0/add');
    // file contents actually travelled in the multipart body
    const fd = calls[0].init.body;
    const file = fd.get('file');
    assert.equal(file.name, 'artifact.txt');
    assert.equal(await file.text(), 'artifact-data');
  } finally {
    restore();
    await rm(dir, { recursive: true, force: true });
  }
});
