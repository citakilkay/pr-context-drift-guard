import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadDotEnv } from './dotenv.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drift-dotenv-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("reads the keys from the folder's .env", async () => {
  await writeFile(join(dir, '.env'), '# Model keys\r\nOPENAI_API_KEY=o-from-file\r\nGEMINI_API_KEY=g-from-file\r\n');
  const env: NodeJS.ProcessEnv = {};
  expect(await loadDotEnv(dir, env)).toBe(join(dir, '.env'));
  expect(env).toEqual({ OPENAI_API_KEY: 'o-from-file', GEMINI_API_KEY: 'g-from-file' });
});
it('keeps a key the environment already sets', async () => {
  await writeFile(join(dir, '.env'), 'DEEPSEEK_API_KEY=d-from-file\n');
  const env: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: 'd-from-shell' };
  await loadDotEnv(dir, env);
  expect(env.DEEPSEEK_API_KEY).toBe('d-from-shell');
});
it('reads the first key after a byte-order mark', async () => {
  // The UTF-8 byte-order mark that some Windows editors write at the start of a file.
  await writeFile(join(dir, '.env'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('ANTHROPIC_API_KEY=a-from-file\n')]));
  const env: NodeJS.ProcessEnv = {};
  await loadDotEnv(dir, env);
  expect(env.ANTHROPIC_API_KEY).toBe('a-from-file');
});
it('changes nothing when the folder has no .env', async () => {
  const env: NodeJS.ProcessEnv = {};
  expect(await loadDotEnv(dir, env)).toBe(join(dir, '.env'));
  expect(env).toEqual({});
});
