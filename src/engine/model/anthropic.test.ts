import { expect, it } from 'vitest';
import type { ModelRequest } from '../types.ts';
import { createAnthropicClient } from './anthropic.ts';

const REQ: ModelRequest = { purpose: 'verify', model: 'claude-sonnet-5-5', effort: 'medium', system: 'S', user: 'U', schema: { type: 'object' }, maxOutputTokens: 4096 };
function fakeFetch(reply: object, status = 200, sent: unknown[] = []) {
  return (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
const message = (content: object[], stop_reason = 'end_turn') => ({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
  content, stop_reason, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 } });

it('sends a cached system prompt and a JSON schema, without temperature or thinking', async () => {
  const sent: any[] = [];
  const client = createAnthropicClient({ apiKey: 'k', maxRetries: 0, fetch: fakeFetch(message([{ type: 'text', text: '{"holds":true}' }]), 200, sent) });
  const res = await client.complete(REQ);
  expect(res).toEqual({ value: { holds: true }, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0 } });
  expect(sent[0]).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: 4096,
    system: [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'U' }],
    output_config: { format: { type: 'json_schema', schema: { type: 'object' } }, effort: 'medium' } });
  expect(sent[0]).not.toHaveProperty('temperature');
  expect(sent[0]).not.toHaveProperty('thinking');
});
it('skips thinking blocks', async () => {
  const client = createAnthropicClient({ apiKey: 'k', maxRetries: 0,
    fetch: fakeFetch(message([{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: '{"a":1}' }])) });
  expect((await client.complete(REQ)).value).toEqual({ a: 1 });
});
it('raises ModelError kinds for refusal, max_tokens, invalid JSON and API errors', async () => {
  const run = (reply: object, status = 200) => createAnthropicClient({ apiKey: 'k', maxRetries: 0, fetch: fakeFetch(reply, status) }).complete(REQ);
  await expect(run(message([], 'refusal'))).rejects.toMatchObject({ kind: 'refusal' });
  await expect(run(message([{ type: 'text', text: '{"holds":' }], 'max_tokens'))).rejects.toMatchObject({ kind: 'truncated' });
  await expect(run(message([{ type: 'text', text: 'not json' }]))).rejects.toMatchObject({ kind: 'parse' });
  await expect(run({ type: 'error', error: { type: 'api_error', message: 'boom' } }, 500)).rejects.toMatchObject({ kind: 'api', message: '500 boom' });
});
it('carries the billed usage on an answer it cannot use', async () => {
  const run = (reply: object) => createAnthropicClient({ apiKey: 'k', maxRetries: 0, fetch: fakeFetch(reply) }).complete(REQ);
  const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0 };
  await expect(run(message([], 'refusal'))).rejects.toMatchObject({ usage });
  await expect(run(message([{ type: 'text', text: '{"holds":' }], 'max_tokens'))).rejects.toMatchObject({ usage });
  await expect(run(message([{ type: 'text', text: 'not json' }]))).rejects.toMatchObject({ usage });
});
