import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepo, type RepoFixture } from '../../test-support/git-fixture.ts';
import { GitRepo, loadConfig } from '../engine/index.ts';
import { findCandidates, materializeCase, selectCases, type CaseCandidate } from './cases.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });
const config = loadConfig('context:\n  read-only: ["**/sprints/**"]').config;

it('finds a stripped replay and builds a head commit without its doc edits', async () => {
  const base = await fx.commit({ 'src/a.ts': 'export const LIMIT = 1;\n', 'docs/guide.md': '# Guide\n\nLimit is 1.\n', 'docs/plan/s/sprints/T-1.md': '- [ ] T-1\n' }, 'base');
  const c = await fx.commit({ 'src/a.ts': 'export const LIMIT = 2;\n', 'docs/guide.md': '# Guide\n\nLimit is 2.\n', 'docs/plan/s/sprints/T-1.md': '- [x] T-1\n' }, 'raise limit');
  const [cand] = await findCandidates(fx.dir, config);
  expect(cand).toMatchObject({ type: 'stripped-replay', commit: c, keyDocs: ['docs/guide.md'], expected: [{ path: 'docs/guide.md', startLine: 3, endLine: 3 }] });
  const ec = await materializeCase(fx.dir, { ...cand!, split: 'dev' }, config);
  const repo = new GitRepo(fx.dir);
  expect(ec).toMatchObject({ id: `r-${c.slice(0, 7)}`, baseSha: base, title: 'raise limit' });
  expect(await repo.readFile(ec.headSha, 'docs/guide.md')).toBe('# Guide\n\nLimit is 1.\n');
  expect(await repo.readFile(ec.headSha, 'src/a.ts')).toBe('export const LIMIT = 2;\n');
  expect(await repo.readFile(ec.headSha, 'docs/plan/s/sprints/T-1.md')).toBe('- [x] T-1\n');
});
it('finds a doc-sync pair keyed on the sync commit\'s living-doc edits', async () => {
  const init = await fx.commit({ 'src/a.ts': 'export const LIMIT = 1;\n', 'docs/guide.md': '# Guide\n\nLimit is 1.\n' }, 'init');
  const a = await fx.commit({ 'src/a.ts': 'export const LIMIT = 2;\n' }, 'DEC-1 implement');
  const b = await fx.commit({ 'docs/guide.md': '# Guide\n\nLimit is 2.\n' }, 'DEC-1 task-doc-sync');
  const cands = await findCandidates(fx.dir, config);
  expect(cands).toEqual([expect.objectContaining({ type: 'doc-sync-pair', commit: a, docCommit: b, subject: 'DEC-1 implement',
    expected: [{ path: 'docs/guide.md', startLine: 3, endLine: 3 }] })]);
  expect(await materializeCase(fx.dir, { ...cands[0]!, split: 'dev' }, config)).toMatchObject({ id: `p-${b.slice(0, 7)}`, baseSha: init, headSha: a });
});
it('ignores status-only edits, new docs and read-only docs', async () => {
  await fx.commit({ 'src/a.ts': 'x\n', 'docs/plan/s/sprints/T-1.md': '- [ ] T-1\n', 'docs/guide.md': '- [ ] Ship\n', 'docs/research/r.md': 'old\n' }, 'init');
  await fx.commit({ 'src/a.ts': 'y\n', 'docs/plan/s/sprints/T-1.md': '- [x] T-1\n', 'docs/guide.md': '- [x] Ship\n', 'docs/new.md': 'new doc\n', 'docs/research/r.md': 'new\n' }, 'work');
  expect(await findCandidates(fx.dir, config)).toEqual([]);
});
it('skips commits over the code size limits', async () => {
  await fx.commit({ 'src/a.ts': '1\n', 'docs/guide.md': '# G\n\nOne.\n' }, 'init');
  await fx.commit({ 'src/a.ts': '2\n3\n', 'docs/guide.md': '# G\n\nTwo.\n' }, 'work');
  expect(await findCandidates(fx.dir, config, { maxCodeLines: 2 })).toEqual([]);
  expect(await findCandidates(fx.dir, config, { maxCodeLines: 3 })).toHaveLength(1);
});
it('replays only a commit that changes a TypeScript or JavaScript file, counting its other files toward the size limits', async () => {
  await fx.commit({ 'src/a.ts': '1\n', '.gitignore': 'node_modules\n', 'docs/guide.md': '# G\n\nOne.\n' }, 'init');
  await fx.commit({ '.gitignore': 'node_modules\n.env\n', 'docs/guide.md': '# G\n\nTwo.\n' }, 'ignore .env');
  expect(await findCandidates(fx.dir, config)).toEqual([]);
  await fx.commit({ 'src/a.ts': '2\n', '.gitignore': 'node_modules\n.env\ndist\n', 'docs/guide.md': '# G\n\nThree.\n' }, 'raise and ignore dist');
  expect(await findCandidates(fx.dir, config)).toEqual([expect.objectContaining({ type: 'stripped-replay', subject: 'raise and ignore dist', codeFiles: 2 })]);
});
it('does not also replay a commit used as the code half of a pair', async () => {
  await fx.commit({ 'src/a.ts': '1\n', 'docs/guide.md': '# G\n\nOne.\n', 'docs/other.md': '# O\n\nA.\n' }, 'init');
  await fx.commit({ 'src/a.ts': '2\n', 'docs/other.md': '# O\n\nB.\n' }, 'DEC-2 implement');
  await fx.commit({ 'docs/guide.md': '# G\n\nTwo.\n' }, 'DEC-2 doc sync');
  expect((await findCandidates(fx.dir, config)).map((c) => c.type)).toEqual(['doc-sync-pair']);
});
it('spreads picks across dates and sends every third case to holdout', () => {
  const cands = Array.from({ length: 10 }, (_, i): CaseCandidate => ({ type: i < 8 ? 'stripped-replay' : 'doc-sync-pair', commit: `c${i}`, docCommit: null,
    date: `2026-01-${String(i + 1).padStart(2, '0')}`, subject: '', body: '', keyDocs: [], expected: [], expectedHigher: [], codeFiles: 1, codeLines: 1 }));
  const picked = selectCases(cands, 6, 1);
  expect(picked.map((p) => p.commit)).toEqual(['c0', 'c2', 'c4', 'c5', 'c7', 'c8']);
  expect(picked.map((p) => p.split)).toEqual(['dev', 'dev', 'holdout', 'dev', 'dev', 'holdout']);
});
