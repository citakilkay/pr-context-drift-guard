import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepo, type RepoFixture } from '../../../test-support/git-fixture.ts';
import { GitRepo } from './repo.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });

it('reads text files and returns null for missing, binary and non-UTF-8 files', async () => {
  const sha = await fx.commit({ 'a.md': '# A\n', 'b.bin': new Uint8Array([0, 1, 2]), 'c.txt': new Uint8Array([0xff, 0xfe, 0x41]) }, 'init');
  const repo = new GitRepo(fx.dir);
  expect(await repo.readFile(sha, 'a.md')).toBe('# A\n');
  expect(await repo.readFile(sha, 'missing.md')).toBeNull();
  expect(await repo.readFile(sha, 'b.bin')).toBeNull();
  expect(await repo.readFile(sha, 'c.txt')).toBeNull();
});

it('keeps a byte-order mark and CRLF endings, so an edit can write them back', async () => {
  const sha = await fx.commit({ 'bom.md': '﻿# A\r\n' }, 'init');
  expect(await new GitRepo(fx.dir).readFile(sha, 'bom.md')).toBe('﻿# A\r\n');
});

it('lists files and diffs base...head with renames', async () => {
  const body = 'one\ntwo\nthree\n' + 'x\n'.repeat(20);
  const base = await fx.commit({ 'docs/a.md': body, 'src/x.ts': 'export const x = 1;\n' }, 'base');
  const head = await fx.commit({ 'docs/a.md': null, 'docs/b.md': body, 'src/x.ts': 'export const x = 2;\n' }, 'head');
  const repo = new GitRepo(fx.dir);
  expect(await repo.listFiles(head)).toEqual(['docs/b.md', 'src/x.ts']);
  expect((await repo.diff(base, head)).map((d) => [d.status, d.oldPath, d.path])).toEqual([
    ['renamed', 'docs/a.md', 'docs/b.md'], ['modified', 'src/x.ts', 'src/x.ts'],
  ]);
});

it('greps whole words at a commit, limited by pathspecs', async () => {
  const sha = await fx.commit({ 'src/a.ts': 'const CLOB_MAX = 1;\nconst CLOB_MAX_RETRIES = 2;\n', 'docs/a.md': 'CLOB_MAX\n' }, 'init');
  const repo = new GitRepo(fx.dir);
  expect(await repo.grepFiles(sha, 'CLOB_MAX')).toEqual(['docs/a.md', 'src/a.ts']);
  expect(await repo.grepFiles(sha, 'CLOB_MAX', [':!*.md'])).toEqual(['src/a.ts']);
  expect(await repo.grepFiles(sha, 'NOPE_TOKEN')).toEqual([]);
});

it('returns commit dates and change sets since a date, newest first', async () => {
  await fx.commit({ 'a.ts': '1' }, 'c1', '2026-01-01T00:00:00Z');
  await fx.commit({ 'a.ts': '2', 'a.md': 'x' }, 'c2', '2026-03-01T00:00:00Z');
  const head = await fx.commit({ 'b.ts': '3' }, 'c3', '2026-04-01T00:00:00Z');
  const repo = new GitRepo(fx.dir);
  expect((await repo.commitDate(head)).toISOString()).toBe('2026-04-01T00:00:00.000Z');
  expect(await repo.changeSets(head, new Date('2026-02-01T00:00:00Z'))).toEqual([['b.ts'], ['a.md', 'a.ts']]);
});

it('finds the newest commit in a range that touched a path', async () => {
  const a = await fx.commit({ 'README.md': 'a\n' }, 'a');
  const b = await fx.commit({ 'README.md': 'b\n' }, 'b');
  const c = await fx.commit({ 'x.ts': '1\n' }, 'c');
  const repo = new GitRepo(fx.dir);
  expect(await repo.lastCommitTouching(a, c, 'README.md')).toBe(b);
  expect(await repo.lastCommitTouching(b, c, 'README.md')).toBeNull();
});
