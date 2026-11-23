import type { TokenUsage } from '../types.ts';

/**
 * USD per million tokens.
 * - Anthropic: platform.claude.com/docs/en/about-claude/pricing, checked 2026-10-19. cacheWrite is the 5-minute write
 *   price. Haiku 5.5's row is for prompts up to 100k tokens.
 * - OpenAI (developers.openai.com/api/docs/pricing), Gemini (ai.google.dev/gemini-api/docs/pricing) and DeepSeek
 *   (api-docs.deepseek.com/quick_start/pricing): read 2026-10-20.
 * - DeepSeek's rows are its peak rate, twice off-peak, charged 01:00–04:00 and 06:00–10:00 UTC on weekdays.
 * - Gemini 3.8 Flash's price doubles on 2027-01-01; update its row then.
 */
export const PRICES: Readonly<Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }>> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cacheWrite: 0.3, cacheRead: 0.03 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheWrite: 0.75, cacheRead: 0.075 },
  'deepseek-flash': { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.006 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96, cacheWrite: 1.32, cacheRead: 0.044 },
};

/** The cost of one call's usage, or null when the model has no known price. */
export function estimateCostUsd(model: string, usage: TokenUsage): number | null {
  const p = Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
  if (!p) return null;
  return (usage.inputTokens * p.input + usage.outputTokens * p.output + usage.cacheWriteTokens * p.cacheWrite + usage.cacheReadTokens * p.cacheRead) / 1_000_000;
}
