import OpenAI from 'openai';
import type { Effort, ModelClient, ModelRequest, ModelResponse, TokenUsage } from '../types.ts';
import { withoutEnv } from './env.ts';
import { ModelError } from './errors.ts';

/** The request shape: OpenAI, Gemini and DeepSeek through their OpenAI-compatible APIs, or any other compatible server. */
export type Flavor = 'openai' | 'gemini' | 'deepseek' | 'generic';

export const BASE_URLS: Readonly<Record<Exclude<Flavor, 'generic'>, string>> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  deepseek: 'https://api.deepseek.com',
};

/** Output tokens added for reasoning, which counts toward the output limit. Only the tokens used are billed. */
export const REASONING_RESERVE: Readonly<Record<Effort, number>> = { low: 8000, medium: 16_000, high: 32_000 };

const FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);

/** A skeleton answer for a JSON schema: the first enum value, '', false, 0, [] and null, the first branch of a union. */
export function exampleFromSchema(schema: Record<string, unknown>): unknown {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as Array<Record<string, unknown>>;
    return branches.length === 0 || branches.some((b) => b.type === 'null') ? null : exampleFromSchema(branches[0]!);
  }
  const type = Array.isArray(schema.type) ? (schema.type.includes('null') ? 'null' : schema.type[0]) : schema.type;
  switch (type) {
    case 'object':
      return Object.fromEntries(Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>).map(([k, v]) => [k, exampleFromSchema(v)]));
    case 'array': return [];
    case 'string': return '';
    case 'boolean': return false;
    case 'number':
    case 'integer': return 0;
    default: return null;
  }
}

/** The system prompt's ending for servers without a schema mode (DeepSeek), or that may ignore response_format (generic). */
const schemaInPrompt = (schema: Record<string, unknown>) =>
  `\n\nReply in json: one JSON object that matches this JSON schema:\n${JSON.stringify(schema)}\nFor example:\n${JSON.stringify(exampleFromSchema(schema))}`;

function requestBody(flavor: Flavor, req: ModelRequest): OpenAI.ChatCompletionCreateParamsNonStreaming {
  const system = flavor === 'deepseek' || flavor === 'generic' ? req.system + schemaInPrompt(req.schema) : req.system;
  const body: OpenAI.ChatCompletionCreateParamsNonStreaming = {
    model: req.model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: req.user }],
    response_format: flavor === 'deepseek'
      ? { type: 'json_object' }
      : { type: 'json_schema', json_schema: { name: req.purpose, schema: req.schema, strict: true } },
  };
  const limit = flavor === 'generic' ? req.maxOutputTokens : req.maxOutputTokens + REASONING_RESERVE[req.effort];
  if (flavor === 'openai') {
    body.max_completion_tokens = limit;
    // Without explicit mode, every unique prompt of 1,024 tokens or more is billed as a cache write; ours are too short to gain.
    body.prompt_cache_options = { mode: 'explicit' };
  } else {
    body.max_tokens = limit;
  }
  if (flavor !== 'generic') body.reasoning_effort = req.effort;
  return body;
}

function usageOf(flavor: Flavor, usage: OpenAI.CompletionUsage | undefined): TokenUsage {
  const u = (usage ?? {}) as Record<string, unknown> & { prompt_tokens_details?: Record<string, unknown> };
  const prompt = num(u.prompt_tokens);
  const completion = num(u.completion_tokens);
  // Counts are never negative, so an odd server can't wind back the per-run token cap.
  if (flavor === 'deepseek') {
    const hit = num(u.prompt_cache_hit_tokens);
    const miss = typeof u.prompt_cache_miss_tokens === 'number' ? num(u.prompt_cache_miss_tokens) : Math.max(0, prompt - hit);
    return { inputTokens: miss, cacheReadTokens: hit, cacheWriteTokens: 0, outputTokens: completion };
  }
  const cached = num(u.prompt_tokens_details?.cached_tokens);
  // Gemini's compatibility layer reports its implicit cache hits in cached_tokens, part of prompt_tokens, and counts
  // thinking in total_tokens but not in completion_tokens.
  if (flavor === 'gemini') return { inputTokens: Math.max(0, prompt - cached), cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: Math.max(completion, num(u.total_tokens) - prompt) };
  const written = num(u.prompt_tokens_details?.cache_write_tokens);
  return { inputTokens: Math.max(0, prompt - cached - written), cacheReadTokens: cached, cacheWriteTokens: written, outputTokens: completion };
}

/**
 * A ModelClient over the Chat Completions API, with each flavor's request shape (Global Constraints of the model-providers
 * plan). temperature is never sent. The key, the base URL, the organization and the project are always explicit, and the
 * SDK is built with the runner's OPENAI_* variables hidden: it would otherwise read the key, the server, organization and
 * project headers, and OPENAI_CUSTOM_HEADERS (which can replace the key) from the environment.
 */
export function createOpenAiCompatClient(opts: { flavor: Flavor; apiKey: string; baseUrl: string; fetch?: typeof fetch;
  timeoutMs?: number; maxRetries?: number }): ModelClient {
  const client = withoutEnv('OPENAI_', () => new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseUrl, organization: null, project: null,
    fetch: opts.fetch, timeout: opts.timeoutMs ?? 60_000, maxRetries: opts.maxRetries ?? 2 }));
  return {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      let res: OpenAI.ChatCompletion;
      try {
        res = await client.chat.completions.create(requestBody(opts.flavor, req));
      } catch (err) {
        throw new ModelError('api', err instanceof Error ? err.message : String(err)); // the SDK's message starts with the HTTP status
      }
      // An answer that can't be used was still billed, so each error below carries its usage.
      const usage = usageOf(opts.flavor, res.usage);
      const choice = res.choices?.[0];
      if (!choice) throw new ModelError('parse', 'the response has no choices', usage);
      const finish: string = choice.finish_reason;
      if (choice.message?.refusal) throw new ModelError('refusal', 'the model declined the request', usage);
      if (finish === 'content_filter') throw new ModelError('refusal', 'the answer was stopped by a content filter', usage);
      if (finish === 'length') throw new ModelError('truncated', 'cut off at the output limit', usage);
      if (finish === 'insufficient_system_resource' || finish === 'aborted') throw new ModelError('api', `the server stopped the answer (${finish})`, usage);
      const content = choice.message?.content;
      if (typeof content !== 'string' || content.trim() === '') throw new ModelError('parse', 'empty response', usage);
      let value: unknown;
      try {
        value = JSON.parse(FENCE.exec(content.trim())?.[1] ?? content);
      } catch {
        throw new ModelError('parse', 'the response is not valid JSON', usage);
      }
      return { value, usage };
    },
  };
}
