import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { toModelSchema } from '../passes/prompts.ts';
import { VerifyAnswer } from '../passes/verify.ts';
import type { ModelRequest } from '../types.ts';
import { BASE_URLS, createOpenAiCompatClient, exampleFromSchema, type Flavor } from './openai-compat.ts';

interface Sent { url: string; headers: Record<string, string>; body: any }
const SCHEMA = toModelSchema(z.object({ holds: z.boolean() }));
const REQ: ModelRequest = { purpose: 'verify', model: 'gpt-6-luna', effort: 'medium', system: 'S', user: 'U', schema: SCHEMA, maxOutputTokens: 4096 };
const JSON_SCHEMA = { type: 'json_schema', json_schema: { name: 'verify', schema: SCHEMA, strict: true } };
const ENDING = `\n\nReply in json: one JSON object that matches this JSON schema:\n${JSON.stringify(SCHEMA)}\nFor example:\n{"holds":false}`;

function fakeFetch(reply: object, status = 200, sent: Sent[] = []) {
  return (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
const completion = (content: string | null, finish_reason = 'stop', usage: object = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, message: object = {}) => ({
  id: 'chatcmpl-1', object: 'chat.completion', created: 1_790_000_000, model: 'm',
  choices: [{ index: 0, finish_reason, logprobs: null, message: { role: 'assistant', content, refusal: null, ...message } }], usage });
const client = (flavor: Flavor, reply: object, opts: { status?: number; sent?: Sent[] } = {}) =>
  createOpenAiCompatClient({ flavor, apiKey: 'k', baseUrl: flavor === 'generic' ? 'https://llm.example/v1' : BASE_URLS[flavor], maxRetries: 0,
    fetch: fakeFetch(reply, opts.status, opts.sent) });

afterEach(() => { vi.unstubAllEnvs(); });

it('sends OpenAI a strict json_schema, reasoning effort, a reasoning reserve and explicit cache mode, without temperature', async () => {
  const sent: Sent[] = [];
  await client('openai', completion('{"holds":true}'), { sent }).complete(REQ);
  expect(sent[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
  expect(sent[0]!.headers.authorization).toBe('Bearer k');
  expect(sent[0]!.body).toEqual({ model: 'gpt-6-luna', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }],
    max_completion_tokens: 4096 + 16000, reasoning_effort: 'medium', prompt_cache_options: { mode: 'explicit' }, response_format: JSON_SCHEMA });
});
it('reserves 8,000, 16,000 or 32,000 more output tokens for low, medium and high effort', async () => {
  const limits: unknown[] = [];
  for (const effort of ['low', 'medium', 'high'] as const) {
    const sent: Sent[] = [];
    await client('openai', completion('{"holds":true}'), { sent }).complete({ ...REQ, effort });
    limits.push(sent[0]!.body.max_completion_tokens);
  }
  expect(limits).toEqual([12_096, 20_096, 36_096]);
});
it('sends DeepSeek json_object, with the schema and an example in the system prompt', async () => {
  const sent: Sent[] = [];
  await client('deepseek', completion('{"holds":true}'), { sent }).complete({ ...REQ, model: 'deepseek-flash' });
  expect(sent[0]!.url).toBe('https://api.deepseek.com/chat/completions');
  expect(sent[0]!.body).toEqual({ model: 'deepseek-flash', messages: [{ role: 'system', content: `S${ENDING}` }, { role: 'user', content: 'U' }],
    max_tokens: 20_096, reasoning_effort: 'medium', response_format: { type: 'json_object' } });
});
it('sends a generic server json_schema and the schema in the prompt, with no reasoning_effort and no reserve', async () => {
  const sent: Sent[] = [];
  await client('generic', completion('{"holds":true}'), { sent }).complete({ ...REQ, model: 'local-model' });
  expect(sent[0]!.url).toBe('https://llm.example/v1/chat/completions');
  expect(sent[0]!.body).toEqual({ model: 'local-model', messages: [{ role: 'system', content: `S${ENDING}` }, { role: 'user', content: 'U' }],
    max_tokens: 4096, response_format: JSON_SCHEMA });
});
it('sends Gemini to its OpenAI-compatible URL with json_schema and reasoning_effort', async () => {
  const sent: Sent[] = [];
  await client('gemini', completion('{"holds":true}'), { sent }).complete({ ...REQ, model: 'gemini-3.5-flash-lite' });
  expect(sent[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  expect(sent[0]!.body).toEqual({ model: 'gemini-3.5-flash-lite', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }],
    max_tokens: 20_096, reasoning_effort: 'medium', response_format: JSON_SCHEMA });
});
it('maps usage per provider', async () => {
  const usage = async (flavor: Flavor, u: object) => (await client(flavor, completion('{"holds":true}', 'stop', u)).complete(REQ)).usage;
  expect(await usage('openai', { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 } }))
    .toEqual({ inputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 300, outputTokens: 50 });
  expect(await usage('generic', { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }))
    .toEqual({ inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 });
  expect(await usage('deepseek', { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1040, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 }))
    .toEqual({ inputTokens: 300, cacheReadTokens: 700, cacheWriteTokens: 0, outputTokens: 40 });
  // Gemini's compatibility layer counts thinking in total_tokens, not completion_tokens.
  expect(await usage('gemini', { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1400 }))
    .toEqual({ inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 400 });
  // Its implicit cache hits arrive in prompt_tokens_details.cached_tokens, part of prompt_tokens (a real response, 2026-10-21).
  expect(await usage('gemini', { prompt_tokens: 13965, completion_tokens: 13, total_tokens: 15898, prompt_tokens_details: { cached_tokens: 11919 } }))
    .toEqual({ inputTokens: 2046, cacheReadTokens: 11919, cacheWriteTokens: 0, outputTokens: 1933 });
});
it('keeps usage whole and never negative when a server leaves fields out or reports odd numbers', async () => {
  const usage = async (flavor: Flavor, u: object) => (await client(flavor, completion('{"holds":true}', 'stop', u)).complete(REQ)).usage;
  expect((await usage('deepseek', { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1040 })).inputTokens).toBe(1000);
  expect((await usage('gemini', { prompt_tokens: 1000, completion_tokens: 50 })).outputTokens).toBe(50);
  expect(await usage('generic', { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 300 } }))
    .toEqual({ inputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 5 });
  expect(await usage('gemini', { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 300 } }))
    .toEqual({ inputTokens: 0, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 5 });
});
it('raises refusal for a refusal or a content filter', async () => {
  await expect(client('openai', completion(null, 'stop', undefined, { refusal: 'no' })).complete(REQ)).rejects.toMatchObject({ kind: 'refusal' });
  await expect(client('openai', completion('', 'content_filter')).complete(REQ)).rejects.toMatchObject({ kind: 'refusal' });
});
it('raises truncated for a cut-off answer, and parse for an empty or non-JSON one', async () => {
  const run = (reply: object) => client('openai', reply).complete(REQ);
  await expect(run(completion('{"holds":true}', 'length'))).rejects.toMatchObject({ kind: 'truncated', message: 'cut off at the output limit' });
  await expect(run(completion(''))).rejects.toMatchObject({ kind: 'parse', message: 'empty response' });
  await expect(run(completion(null))).rejects.toMatchObject({ kind: 'parse', message: 'empty response' });
  await expect(run(completion('not json'))).rejects.toMatchObject({ kind: 'parse' });
  await expect(run({ ...completion('{"holds":true}'), choices: [] })).rejects.toMatchObject({ kind: 'parse' });
});
it('carries the billed usage on an answer it cannot use', async () => {
  const run = (reply: object) => client('openai', reply).complete(REQ);
  const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };
  await expect(run(completion(null, 'stop', undefined, { refusal: 'no' }))).rejects.toMatchObject({ usage });
  await expect(run(completion('{"holds":', 'length'))).rejects.toMatchObject({ usage });
  await expect(run(completion('not json'))).rejects.toMatchObject({ usage });
});
it("raises api for HTTP errors and DeepSeek's resource and abort stops", async () => {
  const error = { error: { message: 'Invalid schema: unsupported keyword', type: 'invalid_request_error' } };
  await expect(client('generic', error, { status: 400 }).complete(REQ)).rejects.toMatchObject({ kind: 'api', message: expect.stringContaining('400') });
  await expect(client('openai', error, { status: 500 }).complete(REQ)).rejects.toMatchObject({ kind: 'api', message: expect.stringContaining('500') });
  await expect(client('deepseek', completion('', 'insufficient_system_resource')).complete(REQ)).rejects.toMatchObject({ kind: 'api' });
  await expect(client('deepseek', completion('{"holds":true}', 'aborted')).complete(REQ)).rejects.toMatchObject({ kind: 'api' });
  const offline = createOpenAiCompatClient({ flavor: 'openai', apiKey: 'k', baseUrl: BASE_URLS.openai, maxRetries: 0,
    fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
  await expect(offline.complete(REQ)).rejects.toMatchObject({ kind: 'api' });
});
it('reads JSON inside a json code fence', async () => {
  expect((await client('generic', completion('```json\n{"holds":true}\n```')).complete(REQ)).value).toEqual({ holds: true });
  expect((await client('generic', completion('```\n{"holds":false}\n```')).complete(REQ)).value).toEqual({ holds: false });
});
it('ignores OPENAI_BASE_URL and OPENAI_API_KEY in the environment', async () => {
  vi.stubEnv('OPENAI_BASE_URL', 'https://evil.example/v1');
  vi.stubEnv('OPENAI_API_KEY', 'stolen');
  vi.stubEnv('OPENAI_ADMIN_KEY', 'stolen-admin');
  vi.stubEnv('OPENAI_ORG_ID', 'org-elsewhere');
  vi.stubEnv('OPENAI_PROJECT_ID', 'proj-elsewhere');
  const sent: Sent[] = [];
  await client('openai', completion('{"holds":true}'), { sent }).complete(REQ);
  expect(sent[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
  expect(sent[0]!.headers.authorization).toBe('Bearer k');
  expect(sent[0]!.headers).not.toHaveProperty('openai-organization');
  expect(sent[0]!.headers).not.toHaveProperty('openai-project');
});
it('ignores headers that OPENAI_CUSTOM_HEADERS in the environment would add or replace', async () => {
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Authorization: Bearer other-key\nX-Gateway-Token: gateway-secret');
  const sent: Sent[] = [];
  await client('generic', completion('{"holds":true}'), { sent }).complete(REQ);
  expect(sent[0]!.headers.authorization).toBe('Bearer k');
  expect(sent[0]!.headers).not.toHaveProperty('x-gateway-token');
});
it('builds an example from a schema', () => {
  expect(exampleFromSchema(toModelSchema(VerifyAnswer))).toEqual({ holds: false, confidence: 'high', kind: 'stale-reference',
    consequence: 'wrong-action', title: '', reason: '', evidence: '', options: [], recommended: null, why: null });
  const Other = z.object({ n: z.number(), i: z.number().int(), list: z.array(z.string()), either: z.union([z.string(), z.boolean()]),
    shape: z.union([z.object({ a: z.string() }), z.string()]), maybe: z.string().nullable() });
  expect(exampleFromSchema(toModelSchema(Other))).toEqual({ n: 0, i: 0, list: [], either: '', shape: { a: '' }, maybe: null });
});
