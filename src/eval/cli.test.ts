import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepo, type RepoFixture } from '../../test-support/git-fixture.ts';

const exec = promisify(execFile);
const CLI = resolve('src/eval/cli.ts');
let fx: RepoFixture;
let home: string;
let project: string;
beforeEach(async () => {
  fx = await createRepo();
  home = await mkdtemp(join(tmpdir(), 'drift-eval-'));
  project = await mkdtemp(join(tmpdir(), 'drift-project-'));
});
afterEach(async () => {
  await fx.cleanup();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
// Every provider's key is always blanked: no test may reach a real API or spend money.
// The CLI runs in a scratch project folder, so no test reads this project's .env.
const NO_KEYS = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', DEEPSEEK_API_KEY: '' };
const cli = (...args: string[]) => exec('node', [CLI, ...args], { cwd: project, env: { ...process.env, DRIFT_EVAL_HOME: home, ...NO_KEYS } });
const failure = (...args: string[]) => cli(...args).then(() => null, (err: { code: number; stderr: string }) => err);

it('init clones the source repo, and cases writes cases.json and reports the counts', async () => {
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 1;\n', 'docs/guide.md': '# Guide\n\nLimit is 1.\n' }, 'base');
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 2;\n', 'docs/guide.md': '# Guide\n\nLimit is 2.\n' }, 'raise limit');
  const config = join(home, 'pilot.yml');
  await writeFile(config, 'context:\n  read-only: ["**/sprints/**"]\n');
  await cli('init', '--name', 'p', '--source', fx.dir, '--config', config);
  const out = await cli('cases', '--name', 'p', '--count', '5');
  expect(out.stdout).toContain('1 cases (1 stripped replays, 0 doc-sync pairs; 1 dev, 0 holdout) from 1 replay and 0 pair candidates.');
  const cases = JSON.parse(await readFile(join(home, 'p', 'cases.json'), 'utf8'));
  expect(cases).toEqual([expect.objectContaining({ type: 'stripped-replay', split: 'dev', title: 'raise limit' })]);
});
it('cases --seeded reads <home>/seeded/*.json, and builds higher-doc cases', async () => {
  const base = await fx.commit({ 'docs/plan/00-OVERVIEW.md': '# Overview\n\nORM: TypeORM. Not Prisma.\n', 'src/db.ts': 'export {};\n' }, 'base');
  await fx.commit({ 'docs/plan/00-OVERVIEW.md': '# Overview\n\n~~ORM: TypeORM. Not Prisma.~~ ORM: Prisma.\n', 'src/db.ts': 'export const orm = 1;\n' }, 'switch orm');
  const config = join(home, 'pilot.yml');
  await writeFile(config, 'hierarchy:\n  - tier: Concept\n    paths: ["docs/CONCEPT.md"]\n  - tier: Overview\n    paths: ["docs/plan/00-OVERVIEW.md"]\n');
  await cli('init', '--name', 'p', '--source', fx.dir, '--config', config);
  await mkdir(join(home, 'p', 'seeded'), { recursive: true });
  await writeFile(join(home, 'p', 'seeded', 'prisma.json'), JSON.stringify({ id: 's-prisma', base, files: { 'src/db.ts': "import { PrismaClient } from '@prisma/client';\n" },
    title: 'Use Prisma', body: '', expectedHigher: [{ path: 'docs/plan/00-OVERVIEW.md', startLine: 3, endLine: 3 }] }));
  const out = await cli('cases', '--name', 'p', '--seeded');
  // the replay strips the Overview's edit, so it may contradict the old text: it isn't quiet
  expect(out.stdout).toContain('Conflict cases: 1 stripped higher-doc (from 1 candidates), 1 seeded; 0 quiet.');
  const cases = JSON.parse(await readFile(join(home, 'p', 'cases.json'), 'utf8')) as Array<{ id: string; type: string; quiet: boolean }>;
  expect(cases.map((c) => c.type).sort()).toEqual(['seeded', 'stripped-higher-doc', 'stripped-replay']);
  expect(cases.find((c) => c.type === 'seeded')).toMatchObject({ id: 's-prisma', quiet: false });
  const without = await cli('cases', '--name', 'p', '--higher', '0');
  expect(without.stdout).toContain('Conflict cases: 0 stripped higher-doc (from 1 candidates), 0 seeded; 0 quiet.');
});
it('cases --quiet adds quiet cases the drift selection left out, after the drift cases', async () => {
  await fx.commit({ 'docs/plan/00-OVERVIEW.md': '# Overview\n\nRetries: 3.\n', 'docs/guide.md': '# Guide\n\nLimit is 0.\n', 'src/a.ts': 'export const LIMIT = 0;\n' }, 'base');
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 1;\n', 'docs/guide.md': '# Guide\n\nLimit is 1.\n' }, 'limit 1');
  await fx.commit({ 'src/a.ts': 'export const LIMIT = 2;\n', 'docs/guide.md': '# Guide\n\nLimit is 2.\n' }, 'limit 2');
  const config = join(home, 'pilot.yml');
  await writeFile(config, 'hierarchy:\n  - tier: Concept\n    paths: ["docs/CONCEPT.md"]\n  - tier: Overview\n    paths: ["docs/plan/00-OVERVIEW.md"]\n');
  await cli('init', '--name', 'p', '--source', fx.dir, '--config', config);
  const out = await cli('cases', '--name', 'p', '--count', '1', '--quiet', '5');
  expect(out.stdout).toContain('1 cases (1 stripped replays, 0 doc-sync pairs; 1 dev, 0 holdout) from 2 replay and 0 pair candidates. '
    + 'Quiet top-up: 1 added from 1 quiet candidates left.');
  expect(out.stdout).toContain('Conflict cases: 0 stripped higher-doc (from 0 candidates), 0 seeded; 2 quiet.');
  const cases = JSON.parse(await readFile(join(home, 'p', 'cases.json'), 'utf8')) as Array<{ title: string; split: string; quiet: boolean }>;
  expect(cases.map((c) => [c.title, c.split, c.quiet])).toEqual([['limit 1', 'dev', true], ['limit 2', 'dev', true]]);
  expect((await cli('cases', '--name', 'p', '--count', '1')).stdout).not.toContain('Quiet top-up');
});
it('run refuses to start without ANTHROPIC_API_KEY, and names the file for keys', async () => {
  const failed = await cli('run', '--name', 'p', '--split', 'dev').then(() => null, (err: { code: number; stderr: string }) => err);
  expect(failed).toMatchObject({ code: 1 });
  expect(failed!.stderr).toContain('Set ANTHROPIC_API_KEY');
  expect(failed!.stderr).toContain(join(project, '.env'));
});
it("run refuses to start without the chosen provider's key", async () => {
  const failed = await failure('run', '--name', 'n', '--split', 'dev', '--provider', 'deepseek');
  expect(failed).toMatchObject({ code: 1 });
  expect(failed!.stderr).toContain('Set DEEPSEEK_API_KEY');
});
it("run takes the key from the project's .env", async () => {
  await writeFile(join(project, '.env'), 'DEEPSEEK_API_KEY=not-a-real-key\n');
  // DeepSeek's key is removed rather than blanked, so only the file can supply one; with no cases.json, run stops before any model call.
  const env = { ...process.env, DRIFT_EVAL_HOME: home, ...NO_KEYS, DEEPSEEK_API_KEY: undefined };
  const failed = await exec('node', [CLI, 'run', '--name', 'p', '--split', 'dev', '--provider', 'deepseek'], { cwd: project, env })
    .then(() => null, (err: { code: number; stderr: string }) => err);
  expect(failed).toMatchObject({ code: 1 });
  expect(failed!.stderr).not.toContain('DEEPSEEK_API_KEY');
  expect(failed!.stderr).toContain('cases.json');
});
it('run rejects a --total-cap that is not a number of dollars', async () => {
  const failed = await failure('run', '--name', 'n', '--split', 'dev', '--total-cap', 'lots');
  expect(failed).toMatchObject({ code: 1 });
  expect(failed!.stderr).toContain('--total-cap must be a number of US dollars');
});
it('run rejects an unknown or generic provider', async () => {
  for (const provider of ['openai-compatible', 'claude']) {
    const failed = await failure('run', '--name', 'n', '--split', 'dev', '--provider', provider);
    expect(failed).toMatchObject({ code: 1 });
    expect(failed!.stderr).toContain('--provider must be anthropic, openai, gemini or deepseek');
  }
});
it('compare writes one table of the given runs and prints its path', async () => {
  const usage = { calls: 1, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };
  const ids: string[] = [];
  for (const [provider, model] of [['anthropic', 'claude-sonnet-5-5'], ['deepseek', 'deepseek-flash']] as const) {
    const runId = `20261020-000000-${provider}-${model}`;
    ids.push(runId);
    await mkdir(join(home, 'p', 'runs', runId), { recursive: true });
    await writeFile(join(home, 'p', 'runs', runId, 'results.json'), JSON.stringify({
      meta: { runId, provider, model, effort: 'medium', stoppedAtBudget: false, spentUsd: 0.01, maxCostUsd: 5 },
      results: [{ caseId: 'r-1', split: 'dev', proposals: [], keyHunks: 1, keyHit: 1, usage, ms: 1000, notes: [] }],
    }));
  }
  const out = await cli('compare', '--name', 'p', '--runs', ids.join(','));
  const path = out.stdout.trim().replace(/^Comparison: /, '');
  expect(path.startsWith(join(home, 'p', 'compare-'))).toBe(true);
  const md = await readFile(path, 'utf8');
  expect(md).toContain('| 20261020-000000-deepseek-deepseek-flash | deepseek | deepseek-flash | dev | 1 | 100 % | – (n = 0) | – (n = 0) | – | – | 0 | $0.0100 | 1.0 s |');
  expect(md).toContain('| Run | Provider | Model | Split | Cases | Key recall | Recommended precision | Conflict precision | Quiet with a conflict | Seeded caught |');
  expect(md.split('\n').filter((l) => l.startsWith('| 2026'))).toHaveLength(4);
});
/** A run's results.json with one proposal, in the shape the run wrote. */
async function writeRun(runId: string, proposal: object) {
  const usage = { calls: 1, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };
  await mkdir(join(home, 'p', 'runs', runId), { recursive: true });
  await writeFile(join(home, 'p', 'runs', runId, 'results.json'), JSON.stringify({
    meta: { runId, provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', stoppedAtBudget: false, spentUsd: 0.01, maxCostUsd: 5 },
    results: [{ caseId: 'r-1', split: 'dev', proposals: [proposal], keyHunks: 1, keyHit: 1, usage, ms: 1000, notes: [] }],
  }));
}
const EDIT = { path: 'README.md', startLine: 3, endLine: 3, before: 'a', after: 'b' };

it('report rebuilds report.md from results.json and the current labels', async () => {
  await writeRun('20261019-000000-claude-sonnet-5-5', { id: 'aaaaaaaaaaaa', level: 'recommended', kind: 'stale-claim', title: 't', reason: 'r', cause: 'c',
    targets: [{ path: 'README.md', startLine: 3, endLine: 3, text: 'a' }], options: [{ id: 'bbbbbbbbbbbb', title: 'Fix it', edits: [EDIT], todo: null }], recommended: null });
  await writeFile(join(home, 'p', 'labels.csv'), 'case,proposal,level,path,lines,title,reason,prelabel,label,text_ok,notes\r\nr-1,aaaaaaaaaaaa,recommended,README.md,3-3,t,r,key-match,correct,yes,\r\n');
  await cli('report', '--name', 'p', '--run', '20261019-000000-claude-sonnet-5-5');
  const md = await readFile(join(home, 'p', 'runs', '20261019-000000-claude-sonnet-5-5', 'report.md'), 'utf8');
  expect(md).toContain('100 % (n = 1');
  expect(md).toContain('| Items with options (recommended judged right) | 0 (0 of 0 labelled) |');
});
it('refuses to re-score a run written before options', async () => {
  const id = '20261021-161511-deepseek-deepseek-flash';
  await writeRun(id, { id: 'aaaaaaaaaaaa', level: 'recommended', kind: 'stale-claim', title: 't', reason: 'r', cause: 'c', edits: [EDIT] });
  for (const args of [['report', '--name', 'p', '--run', id], ['compare', '--name', 'p', '--runs', id]]) {
    const failed = await failure(...args);
    expect(failed).toMatchObject({ code: 1 });
    expect(failed!.stderr).toContain(`Run ${id} was written before options (milestone 7), so it can't be scored now.`);
  }
});
it('review writes an offline page of the rows to label, and review --apply writes the answers into the label files', async () => {
  await writeRun('20261028-000000-anthropic-claude-haiku-5-5', { id: 'aaaaaaaaaaaa', level: 'recommended', kind: 'stale-claim', title: 't', reason: 'r', cause: 'c',
    targets: [{ path: 'README.md', startLine: 3, endLine: 3, text: 'a' }], options: [{ id: 'bbbbbbbbbbbb', title: 'Fix it', edits: [EDIT], todo: null }], recommended: null });
  await writeFile(join(home, 'p', 'cases.json'), JSON.stringify([{ id: 'r-1', type: 'stripped-replay', split: 'dev', sourceCommit: 'c', baseSha: 'b', headSha: 'h',
    title: 'Fix the readme', body: '', date: '2026-10-01T00:00:00.000Z', expected: [], expectedHigher: [], quiet: false }]));
  await writeFile(join(home, 'p', 'labels.csv'), 'case,proposal,level,path,lines,title,reason,prelabel,label,text_ok,notes\r\n'
    + 'r-1,aaaaaaaaaaaa,recommended,README.md,3-3,t,r,key-match,,,"agent: correct, text_ok yes: the readme says a."\r\n');
  await writeFile(join(home, 'p', 'review-questions.json'), JSON.stringify([{ id: 'rule:noise', question: 'Use this noise rule?', options: ['yes', 'no'],
    agent: 'yes', why: 'w', owner: '', ownerComment: '' }]));
  const out = await cli('review', '--name', 'p');
  expect(out.stdout).toContain('(1 proposals, 0 conflicts, 1 questions)');
  expect(await readFile(join(home, 'p', 'review.html'), 'utf8')).toContain('"proposal":"aaaaaaaaaaaa"');
  const answers = join(project, 'answers.json');
  await writeFile(answers, JSON.stringify({ name: 'p', labels: [{ case: 'r-1', proposal: 'aaaaaaaaaaaa', label: 'wrong', textOk: 'no', pickOk: '', comment: 'It holds.' }],
    conflicts: [], questions: [{ id: 'rule:noise', answer: 'no', comment: '' }] }));
  const applied = await cli('review', '--name', 'p', '--apply', answers);
  expect(applied.stdout).toContain('Applied 1 proposal label(s), 0 conflict label(s) and 1 answer(s).');
  const labels = await readFile(join(home, 'p', 'labels.csv'), 'utf8');
  expect(labels).toContain('wrong,no,"agent: correct, text_ok yes: the readme says a. | owner: It holds."');
  expect(JSON.parse(await readFile(join(home, 'p', 'review-questions.json'), 'utf8'))[0]).toMatchObject({ owner: 'no' });
  await writeFile(answers, JSON.stringify({ name: 'q', labels: [], conflicts: [], questions: [] }));
  expect((await failure('review', '--name', 'p', '--apply', answers))!.stderr).toContain('holds answers for q, not p');
});
it('report scores a run against the answer keys in cases.json now, not the ones the run stored', async () => {
  const runId = '20261028-000000-anthropic-claude-sonnet-5-5';
  const quote = (path: string, line: number, text: string) => ({ path, startLine: line, endLine: line, text });
  const conflict = { id: 'cccccccccccc', tier: 'Overview', higher: quote('docs/plan/00-OVERVIEW.md', 5, 'Never cross the spread.'),
    lower: quote('src/price.ts', 3, 'return ask;'), reason: 'r', makeItFit: { id: 'm', title: 'Make it fit', edits: [], todo: 'Cap the price.' }, planChanged: null,
    recommended: null };
  await mkdir(join(home, 'p', 'runs', runId), { recursive: true });
  await writeFile(join(home, 'p', 'runs', runId, 'results.json'), JSON.stringify({
    meta: { runId, provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', stoppedAtBudget: false, spentUsd: 0.01, maxCostUsd: 5 },
    results: [{ caseId: 's-1', split: 'dev', type: 'seeded', proposals: [], conflicts: [conflict], quiet: false,
      expectedHigher: [{ path: 'docs/plan/00-OVERVIEW.md', startLine: 40, endLine: 40 }], keyHunks: 0, keyHit: 0,
      usage: { calls: 1, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 }, ms: 1000, notes: [] }],
  }));
  await writeFile(join(home, 'p', 'cases.json'), JSON.stringify([{ id: 's-1', type: 'seeded', split: 'dev', sourceCommit: 'c', baseSha: 'b', headSha: 'h',
    title: 't', body: '', date: '2026-10-01T00:00:00.000Z', expected: [], quiet: false,
    expectedHigher: [{ path: 'docs/plan/00-OVERVIEW.md', startLine: 40, endLine: 40 }, { path: 'docs/plan/00-OVERVIEW.md', startLine: 5, endLine: 5 }] }]));
  await cli('report', '--name', 'p', '--run', runId);
  expect(await readFile(join(home, 'p', 'runs', runId, 'report.md'), 'utf8')).toContain('| Seeded conflicts caught | 1 of 1 |');
});
