import type { ModelClient } from '../types.ts';
import { createAnthropicClient } from './anthropic.ts';
import { BASE_URLS, createOpenAiCompatClient } from './openai-compat.ts';

export type Provider = 'anthropic' | 'openai' | 'gemini' | 'deepseek' | 'openai-compatible';
export type BuiltInProvider = Exclude<Provider, 'openai-compatible'>;
export const PROVIDERS: readonly Provider[] = ['anthropic', 'openai', 'gemini', 'deepseek', 'openai-compatible'];

/** Each built-in provider's default model, provisional until the paid eval picks one per provider and step (§6.5). */
export const DEFAULT_MODELS: Readonly<Record<BuiltInProvider, string>> = {
  anthropic: 'claude-sonnet-5-5', openai: 'gpt-6-luna', gemini: 'gemini-3.5-flash-lite', deepseek: 'deepseek-flash',
};

/** The environment variable the eval reads each built-in provider's key from. */
export const KEY_ENV: Readonly<Record<BuiltInProvider, string>> = {
  anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', deepseek: 'DEEPSEEK_API_KEY',
};

/** A provider name from a workflow input or a flag, trimmed and in any case; null when it names none. */
export function parseProvider(input: string): Provider | null {
  const name = input.trim().toLowerCase();
  return PROVIDERS.find((p) => p === name) ?? null;
}

/**
 * The model client for a provider. A built-in provider always goes to its own server; only openai-compatible takes a
 * base URL, and it needs one (§6.6). Throws on a base URL that doesn't fit the provider.
 */
export function createModelClient(opts: { provider: Provider; apiKey: string; baseUrl?: string; fetch?: typeof fetch;
  timeoutMs?: number; maxRetries?: number }): ModelClient {
  const { provider, baseUrl, ...rest } = opts;
  if (provider === 'openai-compatible') {
    if (!baseUrl) throw new Error('base-url is needed for the openai-compatible provider');
    return createOpenAiCompatClient({ ...rest, flavor: 'generic', baseUrl });
  }
  if (baseUrl) throw new Error('base-url is only used with the openai-compatible provider');
  if (provider === 'anthropic') return createAnthropicClient(rest);
  return createOpenAiCompatClient({ ...rest, flavor: provider, baseUrl: BASE_URLS[provider] });
}
