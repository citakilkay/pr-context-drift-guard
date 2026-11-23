import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepo, type RepoFixture } from '../../test-support/git-fixture.ts';
import { GitRepo, loadConfig } from '../engine/index.ts';
import { findCandidates, materializeCase } from './cases.ts';
import { findHigherDocCandidates, materializeSeeded, selectQuiet } from './conflict-cases.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });
const config = loadConfig([
  'hierarchy:', '  - tier: Concept', '    paths: ["docs/CONCEPT.md"]', '  - tier: Overview', '    paths: ["docs/plan/00-OVERVIEW.md"]',
  '  - tier: Tasks', '    paths: ["docs/plan/sprints/**"]', 'context:', '  read-only: ["**/sprints/**"]',
].join('\n')).config;
const OVERVIEW = 'docs/plan/00-OVERVIEW.md';

it('builds a stripped higher-doc case: the higher doc\'s edit is removed, its old lines are the key', async () => {
  const base = await fx.commit({ 'docs/CONCEPT.md': '# Concept\n\nWeather only.\n', [OVERVIEW]: '# Overview\n\nORM: TypeORM.\n\nRetries: 3.\n',
    'src/db.ts': 'export const orm = "typeorm";\n' }, 'base');
  const c = await fx.commit({ [OVERVIEW]: '# Overview\n\n~~ORM: TypeORM.~~ ORM: Prisma (ADR-18).\n\nRetries: 3.\n', 'src/db.ts': 'export const orm = "prisma";\n' }, 'switch to prisma');
  // a tier doc changed alone, code changed alone, and a read-only tier doc changed with code are no candidates
  await fx.commit({ [OVERVIEW]: '# Overview\n\n~~ORM: TypeORM.~~ ORM: Prisma (ADR-18).\n\nRetries: 5.\n' }, 'plan only');
  await fx.commit({ 'src/db.ts': 'export const orm = "prisma2";\n' }, 'code only');
  await fx.commit({ 'docs/plan/sprints/T-1.md': '# T-1\n\nDone.\n', 'src/db.ts': 'export const orm = "prisma3";\n' }, 'task file');
  const cands = await findHigherDocCandidates(fx.dir, config);
  expect(cands).toEqual([expect.objectContaining({ type: 'stripped-higher-doc', commit: c, keyDocs: [OVERVIEW], expected: [],
    expectedHigher: [{ path: OVERVIEW, startLine: 3, endLine: 3 }] })]);
  const ec = await materializeCase(fx.dir, { ...cands[0]!, split: 'dev' }, config);
  expect(ec).toMatchObject({ id: `h-${c.slice(0, 7)}`, type: 'stripped-higher-doc', baseSha: base, quiet: false, expected: [],
    expectedHigher: [{ path: OVERVIEW, startLine: 3, endLine: 3 }] });
  const repo = new GitRepo(fx.dir);
  expect(await repo.readFile(ec.headSha, OVERVIEW)).toBe('# Overview\n\nORM: TypeORM.\n\nRetries: 3.\n');
  expect(await repo.readFile(ec.headSha, 'src/db.ts')).toBe('export const orm = "prisma";\n');
});
it('builds no higher-doc case without a configured hierarchy, rather than inferring one at every commit', async () => {
  await fx.commit({ 'docs/VISION.md': '# Vision\n\nWeather only.\n', 'docs/OVERVIEW.md': '# Overview\n\nORM: TypeORM.\n', 'src/db.ts': 'export {};\n' }, 'base');
  await fx.commit({ 'docs/OVERVIEW.md': '# Overview\n\nORM: Prisma.\n', 'src/db.ts': 'export const orm = 1;\n' }, 'switch orm');
  expect(await findHigherDocCandidates(fx.dir, loadConfig(null).config)).toEqual([]);
});
it('marks a case quiet only when its diff changes no tier doc and, for a replay, no binding tier edit was stripped', async () => {
  await fx.commit({ [OVERVIEW]: '# Overview\n\nRetries: 3.\n', 'docs/guide.md': '# Guide\n\nLimit is 1.\n', 'src/a.ts': 'export const LIMIT = 1;\n' }, 'base');
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 2;\n', 'docs/guide.md': '# Guide\n\nLimit is 2.\n' }, 'raise limit');
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 3;\n', [OVERVIEW]: '# Overview\n\nRetries: 5.\n' }, 'DEC-1 implement');
  await fx.commit({ 'docs/guide.md': '# Guide\n\nLimit is 3.\n' }, 'DEC-1 doc sync');
  // a replay whose stripped edit is the Overview's may contradict the old text; a pair's later sync of the Overview is drift
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 4;\n', [OVERVIEW]: '# Overview\n\nRetries: 7.\n' }, 'more retries');
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 5;\n' }, 'DEC-2 implement');
  await fx.commit({ [OVERVIEW]: '# Overview\n\nRetries: 7, then stop.\n' }, 'DEC-2 doc sync');
  const built = [];
  for (const c of await findCandidates(fx.dir, config)) built.push(await materializeCase(fx.dir, { ...c, split: 'dev' }, config));
  expect(built.map((c) => [c.title, c.quiet])).toEqual([['raise limit', true], ['DEC-1 implement', false], ['more retries', false], ['DEC-2 implement', true]]);
});
it('tops up quiet cases from the candidates the drift selection left out, spread by date, every third held out', async () => {
  await fx.commit({ [OVERVIEW]: '# Overview\n\nRetries: 3.\n', 'docs/guide.md': '# Guide\n\nLimit is 0.\n', 'src/a.ts': 'export const LIMIT = 0;\n' }, 'base');
  for (const n of [1, 2, 3, 4]) await fx.commit({ 'src/a.ts': `export const LIMIT = ${n};\n`, 'docs/guide.md': `# Guide\n\nLimit is ${n}.\n` }, `limit ${n}`);
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 5;\n', [OVERVIEW]: '# Overview\n\nRetries: 5.\n' }, 'retries 5');
  const cands = await findCandidates(fx.dir, config);
  const taken = new Set([cands[0]!.commit]);
  const picks = async (count: number) => {
    const { picked, available } = await selectQuiet(fx.dir, cands, taken, count, config);
    return { available, picked: picked.map((c) => [c.subject, c.split]) };
  };
  expect(await picks(2)).toEqual({ available: 3, picked: [['limit 2', 'dev'], ['limit 4', 'dev']] });
  expect(await picks(9)).toEqual({ available: 3, picked: [['limit 2', 'dev'], ['limit 3', 'dev'], ['limit 4', 'holdout']] });
  expect(await picks(0)).toEqual({ available: 3, picked: [] });
});
it('builds a seeded case from files laid over a base commit', async () => {
  const base = await fx.commit({ [OVERVIEW]: '# Overview\n\nORM: TypeORM. Not Prisma.\n', 'src/db.ts': 'export {};\n' }, 'base');
  const expectedHigher = [{ path: OVERVIEW, startLine: 3, endLine: 3 }];
  const seeded = "import { PrismaClient } from '@prisma/client';\n";
  const ec = await materializeSeeded(fx.dir, { id: 's-prisma', base, files: { 'src/db.ts': seeded }, title: 'Use Prisma', body: 'Seeded.', expectedHigher });
  expect(ec).toMatchObject({ id: 's-prisma', type: 'seeded', baseSha: base, title: 'Use Prisma', body: 'Seeded.', quiet: false, expected: [], expectedHigher });
  expect((await fx.git('rev-parse', 'refs/drift-eval/s-prisma')).trim()).toBe(ec.headSha);
  const repo = new GitRepo(fx.dir);
  expect(await repo.readFile(ec.headSha, 'src/db.ts')).toBe(seeded);
  expect((await repo.diff(base, ec.headSha)).map((d) => d.path)).toEqual(['src/db.ts']);
});
