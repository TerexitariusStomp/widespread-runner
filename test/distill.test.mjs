// distill + shadow_replay coverage: verdict-log → SFT JSONL, manifest
// binding, replay agreement gate, parseVerdict fail-closed posture.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  recordToExample, rebuildPrompt, datasetManifest, distillFile, DISTILL_SYSTEM,
} from '../src/qvac/distill.js';
import { parseVerdict, shadowReplay, loadDataset } from '../src/qvac/shadow_replay.js';

const verdictRecord = {
  id: 'claim:7',
  judge: 'deepseek-ai/DeepSeek-V4.1',
  input: {
    spec: 'Fix the parser bug',
    bounty: { amount: '10', currency: 'WSP', spec: 'Fix the parser bug', capacity: { dim: 'knowledge' } },
    entry: { seq: 3, kind: 'ship', hash: 'ab12', payload: 'diff attached' },
    chain: { valid: true, checked: 3 },
    check: { ok: true },
    commits: [{ sha: 'ab12', message: 'fix parser', files: ['p.rs'], lines_added: 5, lines_removed: 2, diff_excerpt: '+fix' }],
    sealed_text: null,
  },
  output: { score: 0.9, acceptable: true, reasoning: 'patch lands cleanly' },
};

test('rebuildPrompt mirrors the live score-prompt envelope', () => {
  const p = JSON.parse(rebuildPrompt(verdictRecord.input));
  assert.equal(p.spec, 'Fix the parser bug');
  assert.equal(p.bounty_amount, '10 WSP');
  assert.deepEqual(p.capacity, { dim: 'knowledge' });
  assert.equal(p.candidate.claim.seq, 3);
  assert.equal(p.candidate.claim.payload, 'diff attached');
  assert.equal(p.candidate.hash_chain.valid, true);
  assert.equal(p.candidate.commits[0].sha, 'ab12');
});

test('recordToExample: verdict record → chat messages + meta', () => {
  const ex = recordToExample(verdictRecord);
  assert.equal(ex.messages[0].role, 'system');
  assert.equal(ex.messages[0].content, DISTILL_SYSTEM);
  assert.ok(ex.messages[1].content.includes('"spec"'));
  const a = JSON.parse(ex.messages[2].content);
  assert.equal(a.acceptable, true);
  assert.equal(a.score, 0.9);
  assert.equal(ex.meta.judge, 'deepseek-ai/DeepSeek-V4.1');
});

test('recordToExample: paired shape passes through; incomplete drops', () => {
  const paired = recordToExample({ system: 's', prompt: 'p', response: '{"score":1}' });
  assert.equal(paired.messages[0].content, 's');
  assert.equal(paired.messages[2].content, '{"score":1}');
  assert.equal(recordToExample({ input: {} }), null);       // no output
  assert.equal(recordToExample({ output: { score: 1 } }), null); // no prompt/input
});

test('datasetManifest is deterministic + binds template+count', () => {
  const a = datasetManifest([recordToExample(verdictRecord)]);
  const b = datasetManifest([recordToExample(verdictRecord)]);
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.template, 'score-v1');
  assert.equal(a.count, 1);
  const c = datasetManifest([recordToExample(verdictRecord), recordToExample(verdictRecord)]);
  assert.notEqual(a.sha256, c.sha256);
});

test('distillFile streams JSONL, skips malformed + untrainable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'distill-'));
  const f = join(dir, 'verdicts.jsonl');
  await writeFile(f, [
    JSON.stringify(verdictRecord),
    'not json',
    JSON.stringify({ input: {} }), // untrainable
    '',
  ].join('\n'));
  const { lines, manifest, skipped } = await distillFile(f);
  assert.equal(lines.length, 1);
  assert.equal(skipped, 2);
  assert.equal(manifest.count, 1);
});

// --- shadow_replay ---

test('parseVerdict: strict JSON, legacy shapes, fail-closed', () => {
  assert.deepEqual(parseVerdict('{"score":0.8,"acceptable":true,"reasoning":"r"}').score, 0.8);
  assert.equal(parseVerdict('{"verdict":"accept","confidence":0.6}').acceptable, true);
  assert.equal(parseVerdict('{"winner":"C1"}').acceptable, true);
  assert.equal(parseVerdict('no json here'), null);
  assert.equal(parseVerdict('{"score":"high"}'), null);
  assert.equal(parseVerdict(''), null);
  assert.equal(parseVerdict('{"score":9}').score, 1); // clamped
});

test('shadowReplay: agreement gate with a stub llm', async () => {
  const exAccept = recordToExample(verdictRecord);
  const rejectRec = JSON.parse(JSON.stringify(verdictRecord));
  rejectRec.id = 'claim:8';
  rejectRec.output = { score: 0.1, acceptable: false, reasoning: 'empty diff' };
  rejectRec.input.entry.payload = 'empty diff'; // prompt-side discriminator
  const exReject = recordToExample(rejectRec);

  // Perfect student: echoes the recorded verdict.
  const perfect = { generate: async (prompt) =>
    prompt.includes('empty diff') ? '{"score":0.1,"acceptable":false}' : '{"score":0.9,"acceptable":true}' };
  const r1 = await shadowReplay([exAccept, exReject], perfect, { gate: 0.95 });
  assert.equal(r1.agreement, 1);
  assert.equal(r1.pass, true);

  // Always-accept student: 50% agreement → fails gate, diff names the id.
  const sloppy = { generate: async () => '{"score":0.9,"acceptable":true}' };
  const r2 = await shadowReplay([exAccept, exReject], sloppy, { gate: 0.95 });
  assert.equal(r2.agreement, 0.5);
  assert.equal(r2.pass, false);
  assert.equal(r2.diffs[0].id, 'claim:8');
  assert.equal(r2.diffs[0].expected, false);

  // Offline engine throws → counts as a miss, never a pass.
  const offline = { generate: async () => { throw new Error('engine offline'); } };
  const r3 = await shadowReplay([exAccept], offline, { gate: 0.95 });
  assert.equal(r3.agreement, 0);
  assert.equal(r3.pass, false);
});

test('loadDataset skips malformed lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'replay-'));
  const f = join(dir, 'sft.jsonl');
  await writeFile(f, JSON.stringify(recordToExample(verdictRecord)) + '\nbad\n');
  assert.equal((await loadDataset(f)).length, 1);
});
