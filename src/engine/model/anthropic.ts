import Anthropic from '@anthropic-ai/sdk';
import type { ModelClient, ModelRequest, ModelResponse } from '../types.ts';
import { withoutEnv } from './env.ts';
import { ModelError } from './errors.ts';

/** "401 invalid x-api-key": the status and the API's own sentence. The SDK's message holds the whole JSON body, which people see on the PR. */
function errorText(err: unknown): string {
  const { status, error } = (err ?? {}) as { status?: number; error?: { error?: { message?: unknown } } };
  const message = error?.error?.message;
  if (status !== undefined && typeof message === 'string') return `${status} ${message}`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * A ModelClient over the Anthropic Messages API: a cached system prompt and JSON output through output_config.
 * temperature and thinking are never sent (current models reject temperature; thinking is adaptive by default).
 * The server and the credentials are explicit, and the SDK is built with the runner's ANTHROPIC_* variables hidden: it
 * would otherwise take ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and ANTHROPIC_CUSTOM_HEADERS (which can replace the key)
 * from the environment.
 */
export function createAnthropicClient(opts: { apiKey: string; fetch?: typeof fetch; timeoutMs?: number; maxRetries?: number }): ModelClient {
  const client = withoutEnv('ANTHROPIC_', () => new Anthropic({ apiKey: opts.apiKey, authToken: null, baseURL: 'https://api.anthropic.com',
    fetch: opts.fetch, timeout: opts.timeoutMs ?? 60_000, maxRetries: opts.maxRetries ?? 2 }));
  return {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      let message: Anthropic.Message;
      try {
        message = await client.messages.create({
          model: req.model,
          max_tokens: req.maxOutputTokens,
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: req.user }],
          output_config: { format: { type: 'json_schema', schema: req.schema }, effort: req.effort },
        });
      } catch (err) {
        throw new ModelError('api', errorText(err));
      }
      const u = message.usage;
      const usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: u.cache_read_input_tokens ?? 0, cacheWriteTokens: u.cache_creation_input_tokens ?? 0 };
      // An answer that can't be used was still billed, so each error below carries its usage.
      if (message.stop_reason === 'refusal') throw new ModelError('refusal', 'the model declined the request', usage);
      if (message.stop_reason === 'max_tokens') throw new ModelError('truncated', 'cut off at max_tokens', usage);
      const text = message.content.find((block) => block.type === 'text');
      if (!text) throw new ModelError('parse', 'the response has no text block', usage);
      let value: unknown;
      try {
        value = JSON.parse(text.text);
      } catch {
        throw new ModelError('parse', 'the response is not valid JSON', usage);
      }
      return { value, usage };
    },
  };
}
