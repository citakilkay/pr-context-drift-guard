import { expect, it } from 'vitest';
import { FakeModel } from '../../../test-support/fake-model.ts';
import type { ModelRequest } from '../types.ts';
import { BudgetedModel } from './budget.ts';
import { ModelError } from './errors.ts';
import { estimateCostUsd } from './prices.ts';

const REQ: ModelRequest = { purpose: 'verify', model: 'claude-sonnet-5-5', effort: 'medium', system: 's', user: 'u', schema: {}, maxOutputTokens: 100 };

it('sums usage, prices it and stops at the call cap', async () => {
  const m = new BudgetedModel(new FakeModel(() => ({ ok: true })), { maxCalls: 2, maxTokens: 1_000_000 });
  await m.complete(REQ);
  await m.complete(REQ);
  await expect(m.complete(REQ)).rejects.toMatchObject({ kind: 'budget' });
  expect(m.usage).toMatchObject({ calls: 2, inputTokens: 2000, outputTokens: 200 });
  expect(m.usage.costUsd).toBeCloseTo(0.006, 10);
});
it('counts the tokens of an answer that was billed but could not be used', async () => {
  const billed = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const m = new BudgetedModel(new FakeModel(() => { throw new ModelError('truncated', 'cut off', billed); }), { maxCalls: 10, maxTokens: 1_000_000 });
  await expect(m.complete(REQ)).rejects.toMatchObject({ kind: 'truncated' });
  expect(m.usage).toMatchObject({ calls: 1, inputTokens: 1000, outputTokens: 100 });
  expect(m.usage.costUsd).toBeCloseTo(0.003, 10);
});
it('stops at the token cap', async () => {
  const m = new BudgetedModel(new FakeModel(() => ({})), { maxCalls: 10, maxTokens: 1000 });
  await m.complete(REQ);
  await expect(m.complete(REQ)).rejects.toMatchObject({ kind: 'budget' });
});
it('never exceeds the call cap when calls run concurrently', async () => {
  const inner = new FakeModel(() => ({}));
  const m = new BudgetedModel(inner, { maxCalls: 2, maxTokens: 1_000_000 });
  const results = await Promise.allSettled([m.complete(REQ), m.complete(REQ), m.complete(REQ)]);
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  expect(inner.requests).toHaveLength(2);
});
it('reports no cost once any call used a model without a price', async () => {
  const m = new BudgetedModel(new FakeModel(() => ({})), { maxCalls: 10, maxTokens: 1_000_000 });
  await m.complete({ ...REQ, model: 'some-other-model' });
  await m.complete(REQ);
  expect(m.usage.costUsd).toBeNull();
});
it('prices known models and returns null for unknown ones', () => {
  const u = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(estimateCostUsd('claude-sonnet-5-5', u)).toBeCloseTo(3.0, 10);
  expect(estimateCostUsd('claude-haiku-5-5', u)).toBeCloseTo(0.15, 10);
  expect(estimateCostUsd('some-other-model', u)).toBeNull();
});
