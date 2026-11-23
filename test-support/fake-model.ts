import type { ModelClient, ModelRequest, ModelResponse, TokenUsage } from '../src/engine/types.ts';

/** A scripted ModelClient: `answer` gives each response's value (or throws), and every request is recorded. */
export class FakeModel implements ModelClient {
  readonly requests: ModelRequest[] = [];
  readonly #answer: (req: ModelRequest) => unknown;
  readonly #usage: TokenUsage;

  constructor(answer: (req: ModelRequest) => unknown, usage: TokenUsage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 }) {
    this.#answer = answer;
    this.#usage = usage;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.requests.push(req);
    return { value: await this.#answer(req), usage: { ...this.#usage } };
  }
}
