import { afterEach, expect, it, vi } from 'vitest';
import type { ModelRequest } from '../types.ts';
import { createModelClient, parseProvider, PROVIDERS, type Provider } from './providers.ts';

const REQ: ModelRequest = { purpose: 'verify', model: 'm', effort: 'medium', system: 'S', user: 'U', schema: { type: 'object' }, maxOutputTokens: 100 };
interface Sent { url: string; headers: Record<string, string> }
// Answers as the server the request reached would: the Messages API or Chat Completions.
function fakeFetch(sent: Sent[]) {
  return (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const reply = String(url).endsWith('/v1/messages')
      ? { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 } }
      : { id: 'c', object: 'chat.completion', created: 1, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: '{}', refusal: null } }] };
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
async function call(provider: Provider, baseUrl?: string): Promise<Sent> {
  const sent: Sent[] = [];
  await createModelClient({ provider, apiKey: 'k', baseUrl, fetch: fakeFetch(sent), maxRetries: 0 }).complete(REQ);
  return sent[0]!;
}

afterEach(() => { vi.unstubAllEnvs(); });

it('parses provider names', () => {
  expect(PROVIDERS.map(parseProvider)).toEqual([...PROVIDERS]);
  expect(parseProvider(' OpenAI ')).toBe('openai');
  expect(parseProvider('claude')).toBeNull();
});
it('sends each built-in provider to its own server', async () => {
  expect((await call('anthropic')).url).toBe('https://api.anthropic.com/v1/messages');
  expect((await call('openai')).url).toBe('https://api.openai.com/v1/chat/completions');
  expect((await call('deepseek')).url).toBe('https://api.deepseek.com/chat/completions');
  expect((await call('gemini')).url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  expect((await call('openai-compatible', 'https://llm.example/v1')).url).toBe('https://llm.example/v1/chat/completions');
});
it("keeps each provider on its own server and key whatever the runner's environment says", async () => {
  vi.stubEnv('ANTHROPIC_BASE_URL', 'https://elsewhere.example');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'other-token');
  vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'X-Api-Key: other-key\nX-Gateway-Token: gateway-secret');
  vi.stubEnv('OPENAI_BASE_URL', 'https://elsewhere.example/v1');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Authorization: Bearer other-key\nX-Gateway-Token: gateway-secret');
  const anthropic = await call('anthropic');
  expect(anthropic.url).toBe('https://api.anthropic.com/v1/messages');
  expect(anthropic.headers['x-api-key']).toBe('k');
  expect(anthropic.headers).not.toHaveProperty('authorization');
  expect(anthropic.headers).not.toHaveProperty('x-gateway-token');
  const deepseek = await call('deepseek');
  expect(deepseek.url).toBe('https://api.deepseek.com/chat/completions');
  expect(deepseek.headers.authorization).toBe('Bearer k');
  expect(deepseek.headers).not.toHaveProperty('x-gateway-token');
  expect(process.env.OPENAI_CUSTOM_HEADERS).toContain('X-Gateway-Token'); // the runner's environment is left as it was
});
it('needs a base URL for openai-compatible, and refuses one for a built-in provider', () => {
  expect(() => createModelClient({ provider: 'openai-compatible', apiKey: 'k' })).toThrow('base-url is needed for the openai-compatible provider');
  expect(() => createModelClient({ provider: 'openai', apiKey: 'k', baseUrl: 'https://x.example' })).toThrow('base-url is only used with the openai-compatible provider');
});
