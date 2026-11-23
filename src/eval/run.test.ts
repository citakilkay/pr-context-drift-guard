import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FakeModel } from '../../test-support/fake-model.ts';
import { createRepo, type RepoFixture } from '../../test-support/git-fixture.ts';
import type { Proposal } from '../engine/index.ts';
import { freshRow, runEval } from './run.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });

it('stops before the next case once the budget is spent', async () => {
  const base = await fx.commit({ 'src/a.ts': 'export const a = 1;\n' }, 'base');
  const h1 = await fx.commit({ 'src/a.ts': 'export const a = 2;\n' }, 'one');
  const h2 = await fx.commit({ 'src/a.ts': 'export const a = 3;\n' }, 'two');
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  const kase = (id: string, b: string, h: string) => ({ id, type: 'doc-sync-pair', split: 'dev', sourceCommit: h, baseSha: b, headSha: h,
    title: id, body: '', date: '2026-10-01T00:00:00Z', expected: [] });
  await writeFile(join(home, 'cases.json'), JSON.stringify([kase('p-1', base, h1), kase('p-2', h1, h2)]));
  await writeFile(join(home, 'config.yml'), '');
  const out = await runEval({ name: 'test', split: 'dev', provider: 'anthropic', maxCostUsd: 0.001, home, gitDir: fx.dir }, { model: new FakeModel(() => ({ items: [] })) });
  expect(out.results.map((r) => r.caseId)).toEqual(['p-1']);
  expect(out.stoppedAtBudget).toBe(true);
  expect(await readFile(join(out.runDir, 'report.md'), 'utf8')).toContain('Stopped at the budget of $0.001.');
});
it("refuses to start once the eval's total spend has reached the $40 line", async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  await writeFile(join(home, 'spend.json'), JSON.stringify({ totalUsd: 40 }));
  const model = new FakeModel(() => ({ items: [] }));
  await expect(runEval({ name: 'n', split: 'all', provider: 'anthropic', maxCostUsd: 5, home, gitDir: fx.dir }, { model })).rejects.toThrow(/\$40/);
  expect(model.requests).toHaveLength(0);
});
it('stops before a case that the total line no longer covers, and adds what it spent to the total', async () => {
  const base = await fx.commit({ 'src/a.ts': 'export const a = 1;\n' }, 'base');
  const h1 = await fx.commit({ 'src/a.ts': 'export const a = 2;\n' }, 'one');
  const h2 = await fx.commit({ 'src/a.ts': 'export const a = 3;\n' }, 'two');
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  const kase = (id: string, b: string, h: string) => ({ id, type: 'doc-sync-pair', split: 'dev', sourceCommit: h, baseSha: b, headSha: h,
    title: id, body: '', date: '2026-10-01T00:00:00Z', expected: [] });
  await writeFile(join(home, 'cases.json'), JSON.stringify([kase('p-1', base, h1), kase('p-2', h1, h2)]));
  await writeFile(join(home, 'config.yml'), '');
  await writeFile(join(home, 'spend.json'), JSON.stringify({ totalUsd: 39.9995 }));
  const out = await runEval({ name: 'n', split: 'dev', provider: 'anthropic', maxCostUsd: 5, home, gitDir: fx.dir }, { model: new FakeModel(() => ({ items: [] })) });
  expect(out.results.map((r) => r.caseId)).toEqual(['p-1']);
  expect(out.stoppedAtBudget).toBe(true);
  expect(JSON.parse(await readFile(join(home, 'spend.json'), 'utf8')).totalUsd).toBeGreaterThan(39.9995);
});
it('can go past the line only when the owner raises it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  await writeFile(join(home, 'spend.json'), JSON.stringify({ totalUsd: 40 }));
  await expect(runEval({ name: 'n', split: 'all', provider: 'anthropic', maxCostUsd: 5, totalCapUsd: 60, home, gitDir: fx.dir },
    { model: new FakeModel(() => ({ items: [] })) })).resolves.toMatchObject({ stoppedAtBudget: false });
});
it('refuses to start with a model that has no price', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  await expect(runEval({ name: 'test', split: 'dev', provider: 'anthropic', model: 'unknown-model', maxCostUsd: 1, home, gitDir: fx.dir }, { model: new FakeModel(() => ({})) }))
    .rejects.toThrow(/unknown-model/);
});
it("keeps the config's step models next to --model, and checks each one's price", async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), 'model:\n  verify: unknown-step-model\n');
  await expect(runEval({ name: 'test', split: 'dev', provider: 'anthropic', model: 'claude-haiku-5-5', maxCostUsd: 1, home, gitDir: fx.dir }, { model: new FakeModel(() => ({})) }))
    .rejects.toThrow(/unknown-step-model/);
});
it('stops without touching labels.csv when it cannot read the labels in it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  const unreadable = 'id,verdict\r\nr-1,correct\r\n';
  await writeFile(join(home, 'labels.csv'), unreadable);
  await expect(runEval({ name: 'n', split: 'all', provider: 'anthropic', maxCostUsd: 1, home, gitDir: fx.dir }, { model: new FakeModel(() => ({ items: [] })) }))
    .rejects.toThrow(/labels\.csv/);
  expect(await readFile(join(home, 'labels.csv'), 'utf8')).toBe(unreadable);
});
it('reads a labels.csv written before options, and keeps labels.csv.bak when it rewrites it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  const labelled = 'case,proposal,level,path,lines,title,reason,prelabel,label,text_ok,notes\r\nr-1,aaaaaaaaaaaa,recommended,README.md,3-3,t,r,key-match,correct,yes,\r\n';
  await writeFile(join(home, 'labels.csv'), labelled);
  await runEval({ name: 'n', split: 'all', provider: 'anthropic', maxCostUsd: 1, home, gitDir: fx.dir }, { model: new FakeModel(() => ({ items: [] })) });
  expect(await readFile(join(home, 'labels.csv.bak'), 'utf8')).toBe(labelled);
  expect(await readFile(join(home, 'labels.csv'), 'utf8')).toBe('case,proposal,level,path,lines,title,reason,options,recommended,pick_ok,prelabel,label,text_ok,notes\r\n'
    + 'r-1,aaaaaaaaaaaa,recommended,README.md,3-3,t,r,0,,,key-match,correct,yes,\r\n');
});
it('points a fresh label row at the recommended option, and records the options', () => {
  const edit = (path: string, line: number) => ({ path, startLine: line, endLine: line, before: 'a', after: 'b' });
  const p: Proposal = { id: 'mmmmmmmmmmmm', level: 'worth-adding', kind: 'missing-context', title: 't', reason: 'r', cause: 'missing:env:X',
    targets: [{ path: 'docs/x.md', startLine: 1, endLine: 1, text: 'a' }], recommended: { option: 1, why: 'w' },
    options: [{ id: 'aaaaaaaaaaaa', title: 'A', edits: [edit('docs/x.md', 1)], todo: null }, { id: 'bbbbbbbbbbbb', title: 'B', edits: [edit('README.md', 10)], todo: null }] };
  expect(freshRow('r-1', p, [{ path: 'README.md', startLine: 9, endLine: 9 }])).toMatchObject({ path: 'README.md', lines: '10-10', options: 2, recommended: 'B', prelabel: 'key-match' });
  expect(freshRow('r-1', { ...p, recommended: null, options: [p.options[0]!] }, [])).toMatchObject({ path: 'docs/x.md', lines: '1-1', options: 1, recommended: '', prelabel: 'no-key' });
});
it('names the provider in the run id and the report', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  const out = await runEval({ name: 'n', split: 'all', provider: 'openai', maxCostUsd: 1, home, gitDir: fx.dir },
    { model: new FakeModel(() => ({ items: [] })), now: () => new Date('2026-10-20T12:00:00Z') });
  expect(out.runDir).toMatch(/20261020-120000-openai-gpt-6-luna$/);
  expect(await readFile(join(out.runDir, 'report.md'), 'utf8')).toContain('Provider openai, model gpt-6-luna, effort medium.');
});

// Conflicts (§8, D-26).
const HIERARCHY = 'hierarchy:\n  - tier: Concept\n    paths: ["docs/CONCEPT.md"]\n  - tier: Overview\n    paths: ["docs/plan/00-OVERVIEW.md"]\n';
const PKG = (deps: string) => `{\n  "name": "app",\n  "dependencies": {\n${deps}    "typeorm": "^0.4.0"\n  }\n}\n`;
const CONTRA = { verdict: 'contradicts', confidence: 'high', higherQuote: 'ORM: TypeORM. Not Prisma.', lowerQuote: '"@prisma/client": "^7.0.0",',
  title: 'Prisma', reason: 'This PR adds Prisma, but the Overview locks TypeORM.', makeItFit: { replacement: null, todo: 'Remove @prisma/client.' },
  planChanged: { before: 'ORM: TypeORM. Not Prisma.', after: '~~ORM: TypeORM. Not Prisma.~~ ORM: Prisma.' }, recommended: 'make-it-fit', why: 'No stated change.',
  detailFix: null, detailKind: null };
async function seededHome() {
  const base = await fx.commit({ 'docs/CONCEPT.md': '# Concept\n\nWeather only.\n', 'docs/plan/00-OVERVIEW.md': '# Overview\n\nORM: TypeORM. Not Prisma.\n',
    'package.json': PKG('') }, 'base');
  const head = await fx.commit({ 'package.json': PKG('    "@prisma/client": "^7.0.0",\n') }, 'add prisma');
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), JSON.stringify([{ id: 's-1', type: 'seeded', split: 'dev', sourceCommit: head, baseSha: base, headSha: head,
    title: 'Use Prisma', body: '', date: '2026-10-01T00:00:00Z', expected: [], expectedHigher: [{ path: 'docs/plan/00-OVERVIEW.md', startLine: 3, endLine: 3 }], quiet: false }]));
  await writeFile(join(home, 'config.yml'), HIERARCHY);
  return home;
}

it('stores conflicts, adds conflict-labels.csv rows and reports the conflict measures', async () => {
  const home = await seededHome();
  const model = new FakeModel((req) => (req.purpose === 'tier-check' ? CONTRA : { items: [] }));
  const out = await runEval({ name: 'n', split: 'all', provider: 'anthropic', maxCostUsd: 1, home, gitDir: fx.dir }, { model });
  const [c] = out.results[0]!.conflicts;
  expect(c).toMatchObject({ tier: 'Overview', higher: { startLine: 3 }, lower: { path: 'package.json', startLine: 4 } });
  expect(await readFile(join(home, 'conflict-labels.csv'), 'utf8')).toBe('case,conflict,tier,higher_path,higher_lines,lower_path,lower_lines,reason,recommended,prelabel,label,pick_ok,notes\r\n'
    + `s-1,${c!.id},Overview,docs/plan/00-OVERVIEW.md,3-3,package.json,4-4,"This PR adds Prisma, but the Overview locks TypeORM.",make-it-fit,key-match,,,\r\n`);
  const report = await readFile(join(out.runDir, 'report.md'), 'utf8');
  expect(report).toContain('| Conflicts judged real | – (n = 0, not gate-ready: needs 20 labels) |');
  expect(report).toContain('| Quiet cases with a conflict | 0 of 0 |');
  expect(report).toContain('| Seeded conflicts caught | 1 of 1 |');
});
it('stops on a conflict-labels.csv header without case, conflict and label, and keeps conflict-labels.csv.bak', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dg-eval-'));
  await writeFile(join(home, 'cases.json'), '[]');
  await writeFile(join(home, 'config.yml'), '');
  const unreadable = 'id,verdict\r\nh-1,real\r\n';
  await writeFile(join(home, 'conflict-labels.csv'), unreadable);
  const run = () => runEval({ name: 'n', split: 'all', provider: 'anthropic', maxCostUsd: 1, home, gitDir: fx.dir }, { model: new FakeModel(() => ({ items: [] })) });
  await expect(run()).rejects.toThrow(/conflict-labels\.csv/);
  expect(await readFile(join(home, 'conflict-labels.csv'), 'utf8')).toBe(unreadable);
  await expect(readFile(join(home, 'labels.csv'), 'utf8')).rejects.toThrow();   // nothing was written
  const labelled = 'case;conflict;label\r\nh-1;abcdefabcdef;real\r\n';
  await writeFile(join(home, 'conflict-labels.csv'), labelled);
  await run();
  expect(await readFile(join(home, 'conflict-labels.csv.bak'), 'utf8')).toBe(labelled);
  expect(await readFile(join(home, 'conflict-labels.csv'), 'utf8')).toContain('h-1,abcdefabcdef,,,,,,,,no-key,real,,\r\n');
});
