import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

/**
 * Loads the model keys from the project's `.env`, which git ignores. `dir` is the folder `npm run eval` runs in: the
 * project root. A variable the environment already sets wins, and with no file nothing changes. Returns the file's path.
 */
export async function loadDotEnv(dir: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const path = join(dir, '.env');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return path;
    throw err;
  }
  // parseEnv reads a byte-order mark, which Windows editors may save, as part of the first name.
  for (const [name, value] of Object.entries(parseEnv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text))) env[name] ??= value;
  return path;
}
