import type { TokenUsage } from '../types.ts';

/**
 * A failed model call: an API error, a refusal, output that isn't the requested JSON, an answer cut off at the output
 * limit, the per-run budget, or an answer that still didn't match its schema after one retry.
 */
export class ModelError extends Error {
  readonly kind: 'api' | 'refusal' | 'parse' | 'truncated' | 'budget' | 'invalid';
  /** The tokens billed for an answer that came back but couldn't be used; the budget counts them. */
  readonly usage: TokenUsage | null;

  constructor(kind: ModelError['kind'], message: string, usage: TokenUsage | null = null) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    this.usage = usage;
  }
}
