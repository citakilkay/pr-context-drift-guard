import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FakeModel } from '../../test-support/fake-model.ts';
import type { ModelRequest } from '../engine/index.ts';
import { CachedModel } from './cache.ts';

it('serves repeated requests from disk with zero usage, and misses when the request changes', async () => {
  const inner = new FakeModel(() => ({ ok: true }));
  const m = new CachedModel(inner, await mkdtemp(join(tmpdir(), 'dg-cache-')));
  const req: ModelRequest = { purpose: 'verify', model: 'claude-sonnet-5-5', effort: 'medium', system: 's', user: 'u', schema: {}, maxOutputTokens: 10 };
  expect((await m.complete(req)).usage.inputTokens).toBe(1000);
  expect(await m.complete(req)).toEqual({ value: { ok: true }, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  await m.complete({ ...req, effort: 'low' });
  expect(inner.requests).toHaveLength(2);
  expect([m.hits, m.misses]).toEqual([1, 2]);
});
