import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepo, type RepoFixture } from '../../../test-support/git-fixture.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { GitRepo } from '../git/repo.ts';
import { DEFAULT_LIMITS } from '../types.ts';
import { computeDiffFacts } from './facts.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });
async function factsFor(base: Record<string, string | null>, head: Record<string, string | null>, limits = DEFAULT_LIMITS) {
  const b = await fx.commit(base, 'base');
  const h = await fx.commit(head, 'head');
  const repo = new GitRepo(fx.dir);
  return computeDiffFacts(await repo.diff(b, h), repo, b, h, DEFAULT_CONFIG, limits);
}

it('collects identifier-shaped tokens from changed code lines, not from docs', async () => {
  const f = await factsFor(
    { 'src/clob.ts': 'export const CLOB_MAX = 3;\nexport function placeOrder() {}\n', 'README.md': 'Uses `CLOB_MAX`.\n' },
    { 'src/clob.ts': 'export const CLOB_MAX_RETRIES = 3;\nexport function placeOrder() {}\n', 'README.md': 'Uses `CLOB_MAX` and `docsOnlyToken`.\n' });
  expect(f.tokens.get('CLOB_MAX')).toEqual({ token: 'CLOB_MAX', removed: true, added: false, files: ['src/clob.ts'] });
  expect(f.tokens.get('CLOB_MAX_RETRIES')).toMatchObject({ removed: false, added: true });
  expect(f.tokens.has('docsOnlyToken')).toBe(false);
  expect(f.tokens.has('placeOrder')).toBe(false);
  expect(f.touchedPaths).toEqual(['src/clob.ts']);
  expect(f.changedLines.get('src/clob.ts')).toEqual(new Set([1]));
  expect(f.codeChanged).toBe(true);
});

it('lists removed and renamed paths', async () => {
  const body = 'one\ntwo\nthree\n' + 'x\n'.repeat(20);
  const f = await factsFor({ 'docs/a.md': body, 'src/old.ts': 'x\n' }, { 'docs/a.md': null, 'docs/b.md': body, 'src/old.ts': null });
  expect(f.removedPaths).toEqual(['docs/a.md', 'src/old.ts']);
  expect(f.renamed).toEqual([{ from: 'docs/a.md', to: 'docs/b.md' }]);
});

it('detects new env vars, npm scripts, workflows, packages and directories', async () => {
  const f = await factsFor(
    { 'package.json': '{"scripts":{"build":"tsc","seed":"node seed.ts"}}\n', 'src/a.ts': 'export const a = 1;\n', 'apps/old/package.json': '{"name":"old"}\n' },
    { 'package.json': '{"scripts":{"build":"tsc","db:seed":"node seed.ts"}}\n', 'src/a.ts': 'export const a = process.env.CLOB_MAX_RETRIES;\n',
      '.github/workflows/ci.yml': 'on: push\n', 'apps/new-bot/package.json': '{"name":"new-bot"}\n' });
  expect(f.scripts).toEqual({ added: ['db:seed'], removed: ['seed'] });
  expect(f.envVars).toEqual({ added: ['CLOB_MAX_RETRIES'], removed: [] });
  expect(f.additions.map((a) => a.key)).toEqual([
    'directory:apps/new-bot', 'env:CLOB_MAX_RETRIES', 'package:new-bot', 'script:db:seed', 'workflow:.github/workflows/ci.yml',
  ]);
  expect(f.additions.find((a) => a.kind === 'env')).toMatchObject({ file: 'src/a.ts', evidence: 'export const a = process.env.CLOB_MAX_RETRIES;' });
  expect(f.tokens.get('seed')).toMatchObject({ removed: true, added: false });
});

it('keeps only env vars that are new to the code, and ignores env names in docs', async () => {
  const f = await factsFor(
    { 'src/a.ts': 'const l = process.env.LOG_LEVEL;\nconst o = process.env.OLD_FLAG;\n', 'README.md': '# A\n' },
    { 'src/a.ts': "const l = process.env.LOG_LEVEL ?? 'info';\n", 'README.md': '# A\n\nSet `process.env.DOC_ONLY`.\n' });
  expect(f.envVars).toEqual({ added: [], removed: ['OLD_FLAG'] });
});

it('marks the line after a pure deletion as changed', async () => {
  const f = await factsFor({ 'src/a.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' }, { 'src/a.ts': 'const a = 1;\nconst c = 3;\n' });
  expect(f.changedLines.get('src/a.ts')).toEqual(new Set([2]));
});

it('skips the largest files first when over the line budget', async () => {
  const f = await factsFor({ 'README.md': 'x\n' },
    { 'gen/big.ts': 'const x = 1;\n'.repeat(50), 'src/a.ts': 'const aB = 1;\n', 'src/b.ts': 'const bC = 2;\n' },
    { ...DEFAULT_LIMITS, maxDiffLines: 10 });
  expect(f.skippedFiles).toEqual(['gen/big.ts']);
  expect(f.files.map((x) => x.diff.path)).toEqual(['src/a.ts', 'src/b.ts']);
});
