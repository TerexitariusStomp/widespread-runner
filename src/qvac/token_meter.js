// Ported from LocalChimera (AGPL-3.0) — qvac/src/inference/TokenMeter.js — © LocalChimera contributors
//
// TokenMeter — per-source token budgets + running totals.
// gpt-tokenizer dep removed: counts use the standard ~4 chars/token
// estimate, documented in the source's own metering path.

const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

export class TokenMeter {
  constructor(config = {}) {
    this.config = config;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.costPerInputToken = config.costPerInputToken || 0;
    this.costPerOutputToken = config.costPerOutputToken || 0;
    this.started = false;
  }

  async initialize() {}
  async start() { this.started = true; }
  async stop() { this.started = false; }

  countInput(text) {
    const count = estimateTokens(text);
    this.inputTokens += count;
    return count;
  }

  countOutput(text) {
    const count = estimateTokens(text);
    this.outputTokens += count;
    return count;
  }

  recordUsage(input, output) {
    this.countInput(input);
    this.countOutput(output);
  }

  meter(source, { promptTokens = 0, completionTokens = 0, model = null } = {}) {
    const maxTokens = this.config.maxTokensPerSource || 100000;
    const currentUsage = (this.sourceUsage || {})[source] || 0;
    const newUsage = currentUsage + promptTokens + completionTokens;

    if (newUsage > maxTokens) {
      return { allowed: false, reason: `Token budget exceeded for ${source}: ${newUsage} > ${maxTokens}` };
    }

    if (!this.sourceUsage) this.sourceUsage = {};
    this.sourceUsage[source] = newUsage;

    if (promptTokens > 0) this.inputTokens += promptTokens;
    if (completionTokens > 0) this.outputTokens += completionTokens;

    // Attribution ledger — per (source, model) breakdown for the
    // dashboard; token spend attributable to who asked and what ran.
    if (!this.attribution) this.attribution = {};
    const key = `${source}|${model || 'default'}`;
    const a = this.attribution[key] || { source, model: model || 'default',
      promptTokens: 0, completionTokens: 0, calls: 0 };
    a.promptTokens += promptTokens;
    a.completionTokens += completionTokens;
    a.calls++;
    a.lastAt = Date.now();
    this.attribution[key] = a;

    return { allowed: true, usage: newUsage };
  }

  /** Token-attribution dashboard — per source × model spend breakdown.
   *  The FDE item: turns token_meter from a running total into an
   *  attributable ledger (who burned what on which model). */
  dashboard() {
    const rows = Object.values(this.attribution || {})
      .map((a) => ({
        ...a,
        cost: a.promptTokens * this.costPerInputToken
            + a.completionTokens * this.costPerOutputToken,
      }))
      .sort((x, y) => (y.promptTokens + y.completionTokens)
                    - (x.promptTokens + x.completionTokens));
    const byModel = {};
    const bySource = {};
    for (const r of rows) {
      (byModel[r.model] ||= { promptTokens: 0, completionTokens: 0, calls: 0 });
      byModel[r.model].promptTokens += r.promptTokens;
      byModel[r.model].completionTokens += r.completionTokens;
      byModel[r.model].calls += r.calls;
      (bySource[r.source] ||= { promptTokens: 0, completionTokens: 0, calls: 0 });
      bySource[r.source].promptTokens += r.promptTokens;
      bySource[r.source].completionTokens += r.completionTokens;
      bySource[r.source].calls += r.calls;
    }
    return {
      total: { inputTokens: this.inputTokens, outputTokens: this.outputTokens,
        totalCost: this.getTotalCost() },
      rows, byModel, bySource,
      estimated: true,
    };
  }

  getTotalCost() {
    return this.inputTokens * this.costPerInputToken + this.outputTokens * this.costPerOutputToken;
  }

  reset() {
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.sourceUsage = {};
    this.attribution = {};
  }

  getStatus() {
    return {
      started: this.started,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalCost: this.getTotalCost(),
      estimated: true, // chars/4 estimate, not a tokenizer count
    };
  }
}
