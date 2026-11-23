import { createModelClient, DEFAULT_MODELS, parseProvider, type ModelClient, type Provider } from '../engine/index.ts';

/** The workflow's model inputs as read, '' when unset (§6.9). */
export interface ModelInputs { provider: string; apiKey: string; model: string; baseUrl: string }
/** A client (null without a key) and the run's default model, or what is wrong with the inputs. */
export type ModelSetup =
  | { client: ModelClient | null; provider: Provider; defaultModel: string; problem: null }
  | { client: null; provider: null; defaultModel: null; problem: string };

function isHttpUrl(s: string): boolean {
  try {
    const { protocol } = new URL(s);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The model client and the run's default model from the workflow inputs (§6.5). A wrong combination of inputs comes
 * back as a problem to report, and no client is built for it, so nothing calls a default server.
 */
export function modelSetup(inputs: ModelInputs, deps: { fetch?: typeof fetch } = {}): ModelSetup {
  const wrong = (problem: string): ModelSetup => ({ client: null, provider: null, defaultModel: null, problem });
  const provider = parseProvider(inputs.provider);
  if (provider === null) return wrong(`Unknown provider "${inputs.provider.trim()}": use anthropic, openai, gemini, deepseek or openai-compatible.`);
  const model = inputs.model.trim();
  const baseUrl = inputs.baseUrl.trim();
  let defaultModel: string;
  if (provider === 'openai-compatible') {
    if (!baseUrl) return wrong('Set base-url for the openai-compatible provider.');
    if (!isHttpUrl(baseUrl)) return wrong('base-url must be an http or https URL.');
    if (!model) return wrong('Set model for the openai-compatible provider.');
    defaultModel = model;
  } else {
    if (baseUrl) return wrong('base-url is only used with the openai-compatible provider.');
    defaultModel = model || DEFAULT_MODELS[provider];
  }
  const apiKey = inputs.apiKey.trim();
  if (!apiKey) return { client: null, provider, defaultModel, problem: null };
  return { client: createModelClient({ provider, apiKey, baseUrl: baseUrl || undefined, fetch: deps.fetch }), provider, defaultModel, problem: null };
}
