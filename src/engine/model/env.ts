/**
 * Builds an SDK client with every environment variable whose name starts with `prefix` hidden, then puts them back.
 * The Anthropic and OpenAI SDKs read their server, key and extra headers from the environment while a client is built,
 * and ANTHROPIC_CUSTOM_HEADERS or OPENAI_CUSTOM_HEADERS can even replace the key. A runner's variables for some other
 * tool must not change which server or key a call uses (§6.6).
 */
export function withoutEnv<T>(prefix: string, build: () => T): T {
  const hidden = Object.entries(process.env).filter(([name]) => name.toUpperCase().startsWith(prefix));
  for (const [name] of hidden) delete process.env[name];
  try {
    return build();
  } finally {
    for (const [name, value] of hidden) if (value !== undefined) process.env[name] = value;
  }
}
