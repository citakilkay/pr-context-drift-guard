import { expect, it } from 'vitest';
import type { ModelRequest } from '../engine/index.ts';
import { modelSetup, type ModelInputs } from './model-setup.ts';

const REQ: ModelRequest = { purpose: 'verify', model: 'm', effort: 'medium', system: 'S', user: 'U', schema: { type: 'object' }, maxOutputTokens: 100 };
const inputs = (i: Partial<ModelInputs>): ModelInputs => ({ provider: 'anthropic', apiKey: 'k', model: '', baseUrl: '', ...i });

it('builds a client and the default model for each built-in provider', () => {
  const deepseek = modelSetup({ provider: 'deepseek', apiKey: 'k', model: '', baseUrl: '' });
  expect(deepseek).toMatchObject({ provider: 'deepseek', defaultModel: 'deepseek-flash', problem: null });
  expect(deepseek.client).not.toBeNull();
  expect(modelSetup({ provider: 'openai', apiKey: 'k', model: 'gpt-6.1-sol', baseUrl: '' }).defaultModel).toBe('gpt-6.1-sol');
});
it("sends the client to the chosen provider's server with the given key", async () => {
  const sent: Array<{ url: string; auth: string | null }> = [];
  const fakeFetch = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
    return new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: '{}', refusal: null } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await modelSetup(inputs({ provider: 'openai-compatible', apiKey: 'router-key', model: 'm', baseUrl: 'https://router.example/api/v1' }), { fetch: fakeFetch }).client!.complete(REQ);
  await modelSetup(inputs({ provider: ' DeepSeek ', apiKey: 'ds-key' }), { fetch: fakeFetch }).client!.complete(REQ);
  expect(sent).toEqual([{ url: 'https://router.example/api/v1/chat/completions', auth: 'Bearer router-key' },
    { url: 'https://api.deepseek.com/chat/completions', auth: 'Bearer ds-key' }]);
});
it('has no client without a key, so analyze mode skips with the no-key note', () => {
  expect(modelSetup({ provider: 'anthropic', apiKey: '', model: '', baseUrl: '' })).toMatchObject({ client: null, problem: null });
});
it('explains every wrong combination of inputs', () => {
  const p = (i: Partial<ModelInputs>) => modelSetup({ provider: 'anthropic', apiKey: 'k', model: '', baseUrl: '', ...i }).problem;
  expect(p({ provider: 'claude' })).toBe('Unknown provider "claude": use anthropic, openai, gemini, deepseek or openai-compatible.');
  expect(p({ provider: 'openai-compatible', model: 'm' })).toBe('Set base-url for the openai-compatible provider.');
  expect(p({ provider: 'openai-compatible', baseUrl: 'https://x.example/v1' })).toBe('Set model for the openai-compatible provider.');
  expect(p({ provider: 'gemini', baseUrl: 'https://x.example' })).toBe('base-url is only used with the openai-compatible provider.');
  expect(p({ provider: 'openai-compatible', model: 'm', baseUrl: 'localhost:11434/v1' })).toBe('base-url must be an http or https URL.');
});
it('reports a wrong input without building a client, key or no key', () => {
  for (const apiKey of ['k', '']) {
    expect(modelSetup(inputs({ provider: 'claude', apiKey }))).toMatchObject({ client: null, provider: null, defaultModel: null,
      problem: expect.stringContaining('Unknown provider') });
  }
});
