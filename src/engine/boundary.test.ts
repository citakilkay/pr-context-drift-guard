import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('engine sources never import GitHub code (D-01)', async () => {
  const files = (await readdir('src/engine', { recursive: true })).filter((f) => f.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(3);
  for (const f of files) {
    const text = await readFile(join('src/engine', f), 'utf8');
    expect(text, f).not.toMatch(/from ['"](@actions\/|@octokit\/|(\.\.\/)+action\/)/);
  }
});
