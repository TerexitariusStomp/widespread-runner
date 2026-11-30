// Shadow-replay harness — the pre-deploy gate for a distilled judge
// (plan target: ≥95% agreement vs the frontier panel before any live
// vote). Replays each dataset example's prompt through the candidate
// gguf via LocalLLM and compares the returned verdict to the recorded
// one. The pinned gguf's sha256 is the artifact registerOracleModel
// binds on-chain — replay runs against the EXACT weight file.

import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { LocalLLM } from './local_llm.js';

export const AGREEMENT_GATE = 0.95;

/** Extract {score,acceptable} from model output — same fail-closed
 * posture as the bridge's extractJson: no JSON → no verdict. */
export function parseVerdict(text) {
  if (!text) return null;
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  let p;
  try { p = JSON.parse(m[0]); } catch { return null; }
  // Legacy shapes the live path tolerates map here too.
  if (typeof p.score !== 'number' &&
      (p.verdict === 'accept' || /^C1$/i.test(String(p.winner ?? '')))) {
    return { score: typeof p.confidence === 'number' ? p.confidence : 0.7,
      acceptable: true, reasoning: String(p.reasoning || '') };
  }
  if (typeof p.score !== 'number' || !Number.isFinite(p.score)) return null;
  return {
    score: Math.max(0, Math.min(1, p.score)),
    acceptable: p.acceptable === true,
    reasoning: typeof p.reasoning === 'string' ? p.reasoning : '',
  };
}

const acceptableOf = (assistant) => {
  const v = parseVerdict(assistant);
  return v ? v.acceptable : null;
};

/**
 * Replay a chat-JSONL dataset through an LLM backend.
 * `llm` needs only async generate(prompt, opts) → text — LocalLLM in
 * production, a stub in tests. `combine` builds the flat prompt from
 * system+user (native/wllama completions take one prompt string).
 */
export async function shadowReplay(examples, llm, {
  gate = AGREEMENT_GATE,
  maxTokens = 512,
  combine = (sys, user) => `${sys}\n\n${user}\n\nJSON verdict:`,
} = {}) {
  const diffs = [];
  let agreed = 0, compared = 0, unparseable = 0;
  for (let i = 0; i < examples.length; i++) {
    const ex = examples[i];
    const msgs = ex.messages || [];
    const sys = msgs.find((m) => m.role === 'system')?.content || '';
    const user = msgs.find((m) => m.role === 'user')?.content || '';
    const expected = acceptableOf(msgs.find((m) => m.role === 'assistant')?.content);
    if (expected == null) { unparseable++; continue; }
    let got = null;
    try {
      got = parseVerdict(await llm.generate(combine(sys, user), { maxTokens }));
    } catch { /* offline engine → counts as a miss, never a pass */ }
    compared++;
    if (got && got.acceptable === expected) {
      agreed++;
    } else {
      diffs.push({
        i, id: ex.meta?.id || null,
        expected, got: got ? got.acceptable : null,
        gotScore: got?.score ?? null,
      });
    }
  }
  const agreement = compared ? agreed / compared : 0;
  return {
    total: examples.length, compared, agreed, unparseable,
    agreement: +agreement.toFixed(4),
    gate, pass: compared > 0 && agreement >= gate,
    diffs: diffs.slice(0, 100),
  };
}

/** Load a distill.js JSONL file into examples. */
export async function loadDataset(path) {
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  const out = [];
  for await (const line of rl) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* skip malformed */ }
  }
  return out;
}

/** sha256 of the pinned weight file — the value registerOracleModel
 * binds on-chain; printed so the replay report names the artifact. */
export async function ggufSha256(path) {
  const { createReadStream: crs } = await import('node:fs');
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    crs(path).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// CLI: node src/qvac/shadow_replay.js sft.jsonl [model.gguf] [--gate 0.95]
if (import.meta.url === `file://${process.argv[1]}`) {
  const [datasetPath, modelPath] = process.argv.slice(2);
  if (!datasetPath) {
    console.error('usage: shadow_replay.js <sft.jsonl> [model.gguf] [--gate N]');
    process.exit(2);
  }
  const gateArg = process.argv.indexOf('--gate');
  const gate = gateArg > -1 ? Number(process.argv[gateArg + 1]) : AGREEMENT_GATE;
  const examples = await loadDataset(datasetPath);
  const llm = new LocalLLM(modelPath ? { model: modelPath } : {});
  await llm.start();
  const report = await shadowReplay(examples, llm, { gate });
  if (modelPath) report.ggufSha256 = await ggufSha256(modelPath);
  await llm.stop();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.pass ? 0 : 1);
}
