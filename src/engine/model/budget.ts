import type { ModelClient, ModelRequest, ModelResponse, ModelUsage, TokenUsage } from '../types.ts';
import { ModelError } from './errors.ts';
import { estimateCostUsd } from './prices.ts';

/** Wraps a ModelClient with the per-run caps on calls and tokens, and adds up usage and cost. */
export class BudgetedModel implements ModelClient {
  readonly #inner: ModelClient;
  readonly #limits: { maxCalls: number; maxTokens: number };
  #usage: ModelUsage = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };

  constructor(inner: ModelClient, limits: { maxCalls: number; maxTokens: number }) {
    this.#inner = inner;
    this.#limits = limits;
  }

  get usage(): ModelUsage {
    return { ...this.#usage };
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const u = this.#usage;
    if (u.calls >= this.#limits.maxCalls) throw new ModelError('budget', `the limit of ${this.#limits.maxCalls} model calls per run was reached`);
    if (u.inputTokens + u.outputTokens >= this.#limits.maxTokens) throw new ModelError('budget', `the limit of ${this.#limits.maxTokens} tokens per run was reached`);
    u.calls++; // counted before the await, so concurrent calls can't overshoot the cap
    let res: ModelResponse;
    try {
      res = await this.#inner.complete(req);
    } catch (err) {
      // A refused, cut-off or unreadable answer was still billed.
      if (err instanceof ModelError && err.usage) this.#add(req.model, err.usage);
      throw err;
    }
    this.#add(req.model, res.usage);
    return res;
  }

  #add(model: string, usage: TokenUsage): void {
    const u = this.#usage;
    u.inputTokens += usage.inputTokens;
    u.outputTokens += usage.outputTokens;
    u.cacheReadTokens += usage.cacheReadTokens;
    u.cacheWriteTokens += usage.cacheWriteTokens;
    const cost = estimateCostUsd(model, usage);
    u.costUsd = u.costUsd === null || cost === null ? null : u.costUsd + cost;
  }
}
