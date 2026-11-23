import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepo, type RepoFixture } from '../../../test-support/git-fixture.ts';
import { GitRepo } from '../git/repo.ts';
import { coChangedDocs } from './cochange.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });

it('returns docs that changed with touched files at least 3 times in the 180 days before base', async () => {
  await fx.commit({ 'src/x.ts': '0', 'docs/x.md': '0', 'docs/z.md': '0' }, 'too old', '2025-06-01T00:00:00Z');
  await fx.commit({ 'src/x.ts': '1', 'docs/x.md': '1', 'docs/y.md': '1', 'docs/z.md': '1' }, 'c1', '2026-03-01T00:00:00Z');
  await fx.commit({ 'src/x.ts': '2', 'docs/x.md': '2', 'docs/y.md': '2', 'docs/z.md': '2' }, 'c2', '2026-04-01T00:00:00Z');
  const base = await fx.commit({ 'src/x.ts': '3', 'docs/x.md': '3', 'docs/z.md': '3' }, 'c3', '2026-05-01T00:00:00Z');
  const docs = new Set(['docs/x.md', 'docs/y.md', 'docs/z.md']);
  expect(await coChangedDocs(new GitRepo(fx.dir), base, ['src/x.ts'], docs, new Set(['docs/z.md']))).toEqual([
    { doc: 'docs/x.md', count: 3, with: ['src/x.ts'] },
  ]);
});
