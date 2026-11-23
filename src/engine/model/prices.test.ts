import { expect, it } from 'vitest';
import { estimateCostUsd } from './prices.ts';

it('prices the new default models, DeepSeek at its peak rate', () => {
  const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(estimateCostUsd('gpt-6-luna', u)).toBeCloseTo(0.6);
  expect(estimateCostUsd('deepseek-flash', u)).toBeCloseTo(1.5);
  expect(estimateCostUsd('gemini-3.5-flash-lite', u)).toBeCloseTo(2.8);
  expect(estimateCostUsd('some-local-model', u)).toBeNull();
});
it('prices every column of the new rows', () => {
  // A different count per kind, so a swapped column changes the total.
  const u = { inputTokens: 1_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 3_000_000, outputTokens: 4_000_000 };
  expect(estimateCostUsd('gpt-6-luna', u)).toBeCloseTo(2.495);
  expect(estimateCostUsd('gpt-6.1-sol', u)).toBeCloseTo(49.7);
  expect(estimateCostUsd('gemini-3.5-flash-lite', u)).toBeCloseTo(11.26);
  expect(estimateCostUsd('gemini-3.8-flash', u)).toBeCloseTo(18.15);
  expect(estimateCostUsd('deepseek-flash', u)).toBeCloseTo(6.012);
  expect(estimateCostUsd('deepseek-v4-pro', u)).toBeCloseTo(21.208);
});
