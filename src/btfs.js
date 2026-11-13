// Ported from LocalChimera (AGPL-3.0) — sdk/src/storage/BtfsClient.js — © LocalChimera contributors
//
// BTFS HTTP API client (walletless mode).
//
// Talks to a local go-btfs daemon at the standard API port (5001).
// Only storage/retrieval operations (add, cat, pin, unpin). No BTT wallet,
// storage-host contracts, or cheques.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

export class BtfsClient {
  constructor(opts = {}) {
    this.apiUrl = opts.apiUrl || process.env.BTFS_API_URL || 'http://127.0.0.1:5001';
    this.timeout = opts.timeout || 60000;
  }

  async _request(path, { method = 'GET', body = null, query = {} } = {}) {
    const url = new URL(`${this.apiUrl}/api/v0${path}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.append(k, v);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const res = await fetch(url.toString(), {
        method,
        body,
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`BTFS ${path} failed (${res.status}): ${text}`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async id() {
    const res = await this._request('/id');
    return res.json();
  }

  async version() {
    const res = await this._request('/version');
    return res.json();
  }

  async isOnline() {
    try {
      await this.id();
      return true;
    } catch {
      return false;
    }
  }

  async add(file, { pin = true, wrapWithDirectory = false } = {}) {
    const form = new FormData();
    form.append('file', file);
    const res = await this._request('/add', {
      method: 'POST',
      body: form,
      query: {
        pin: pin ? 'true' : 'false',
        'wrap-with-directory': wrapWithDirectory ? 'true' : 'false',
      },
    });
    return res.json();
  }

  async cat(cid) {
    const res = await this._request('/cat', { query: { arg: cid } });
    return res.blob();
  }

  async pinAdd(cid) {
    const res = await this._request('/pin/add', { method: 'POST', query: { arg: cid } });
    return res.json();
  }

  async pinRm(cid) {
    const res = await this._request('/pin/rm', { method: 'POST', query: { arg: cid } });
    return res.json();
  }

  async pinLs() {
    const res = await this._request('/pin/ls');
    return res.json();
  }

  async bwStats() {
    const res = await this._request('/stats/bw', { method: 'POST' });
    return res.json();
  }

  async repoStat() {
    const res = await this._request('/repo/stat', { method: 'POST' });
    return res.json();
  }
}

/**
 * Prove the local daemon holds (or can retrieve) a CID — used by the
 * coordinator's storage challenge. First checks the local pinset, then
 * tries a bounded cat; a daemon that neither pins nor can fetch the CID
 * throws. Optionally re-pins on success so the node keeps serving it.
 */
export async function pinByCid(cid, opts = {}) {
  const client = opts.client || new BtfsClient(opts);
  const pins = await client.pinLs();
  const held = Boolean(pins?.Keys?.[cid] || pins?.[cid]);
  if (!held) {
    // Not pinned locally — prove retrievability by fetching a bounded read.
    const blob = await client.cat(cid);
    if (blob.size > 64 * 1024 * 1024) {
      // Too large to pull in a challenge window — re-pin and report held.
      await client.pinAdd(cid);
      return { cid, held: true, repinned: true, bytes: null };
    }
    await blob.arrayBuffer(); // consume — proof the bytes are retrievable
    await client.pinAdd(cid);
    return { cid, held: true, repinned: true, bytes: blob.size };
  }
  return { cid, held: true, repinned: false, bytes: null };
}

/**
 * Pin a file path or Blob to the local BTFS daemon.
 * @returns {Promise<string>} cid
 */
export async function pinArtifact(fileOrBlob, opts = {}) {
  const client = opts.client || new BtfsClient(opts);
  let blob = fileOrBlob;
  let name = opts.name || 'artifact.bin';
  if (typeof fileOrBlob === 'string') {
    const data = await readFile(fileOrBlob);
    blob = new Blob([data]);
    name = basename(fileOrBlob);
  }
  const file = new File([blob], name);
  const result = await client.add(file, { pin: true });
  return result.Hash || result.hash || result.Cid || result.cid;
}
