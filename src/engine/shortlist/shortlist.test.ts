import { expect, it } from 'vitest';
import { extractComments } from '../index/comments.ts';
import { indexDocument, type IndexedDoc } from '../index/markdown.ts';
import type { DiffFacts, TokenTouch } from '../diff/facts.ts';
import { DEFAULT_LIMITS, type RepoReader } from '../types.ts';
import { buildShortlist, type ShortlistInput } from './shortlist.ts';

const unused = () => { throw new Error('not used'); };
const repo = (grep: Record<string, string[]> = {}): RepoReader =>
  ({ readFile: unused, listFiles: unused, diff: unused, commitDate: unused, changeSets: unused, lastCommitTouching: unused, grepFiles: async (_s, w) => grep[w] ?? [] });
const touch = (token: string, removed = false, added = true): [string, TokenTouch] => [token, { token, removed, added, files: ['src/x.ts'] }];
const facts = (p: Partial<DiffFacts>): DiffFacts => ({ files: [], skippedFiles: [], removedPaths: [], renamed: [], touchedPaths: [], tokens: new Map(),
  scripts: { added: [], removed: [] }, envVars: { added: [], removed: [] }, changedLines: new Map(), addedLines: new Map(), additions: [], codeChanged: true, ...p });
const doc = (path: string, text: string, access: 'plan' | 'living' = 'living', key = false): [string, IndexedDoc] =>
  [path, { path, access, key, format: 'markdown', index: indexDocument(path, text, 'markdown') }];
const input = (p: Partial<ShortlistInput>): ShortlistInput => ({ facts: facts({}), docs: new Map(), comments: new Map(), coChange: [],
  headFiles: new Set(), texts: new Map(), repo: repo(), headSha: 'h', limits: DEFAULT_LIMITS, ...p });
const brief = (r: Awaited<ReturnType<typeof buildShortlist>>) => r.candidates.map((c) => [c.path, c.startLine, c.source, c.cause]);

it('flags links and paths to deleted files as one ref-removed candidate per claim', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/guide.md', 'See [old](old.md) and `src/old.ts`.\n')]),
    facts: facts({ removedPaths: ['docs/old.md', 'src/old.ts'] }) }));
  expect(brief(r)).toEqual([['docs/guide.md', 1, 'ref-removed', 'removed-path:docs/old.md']]);
  expect(r.candidates[0]!.matched).toEqual(['docs/old.md', 'src/old.ts']);
});
it('flags removed tokens and scripts, but not a token still used in code', async () => {
  const r = await buildShortlist(input({
    docs: new Map([doc('README.md', 'Set `CLOB_MAX`.\n\nCall `placeOrder`.\n\nRun `npm run seed`.\n')]),
    facts: facts({ tokens: new Map([touch('CLOB_MAX', true, false), touch('placeOrder', true, false)]), scripts: { added: ['db:seed'], removed: ['seed'] } }),
    repo: repo({ CLOB_MAX: [], placeOrder: ['src/b.ts'] }) }));
  expect(brief(r)).toEqual([
    ['README.md', 1, 'ref-removed', 'removed-token:CLOB_MAX'], ['README.md', 5, 'ref-removed', 'removed-script:seed'],
    ['README.md', 3, 'mention', 'touched:placeOrder'],
  ]);
});
it('flags a removed script anywhere in a chained command, under one cause', async () => {
  const r = await buildShortlist(input({
    docs: new Map([doc('AGENTS.md', ['Run `npm run typecheck && npm test && npm run seed`.', '', 'Run `npm run seed; echo done`.', '',
      '```bash', 'cd app && npm run seed', '```', '', 'Run `npm run seed:all && npm test`.', ''].join('\n'))]),
    facts: facts({ scripts: { added: ['db:seed'], removed: ['seed'] } }) }));
  expect(brief(r)).toEqual([1, 3, 5].map((line) => ['AGENTS.md', line, 'ref-removed', 'removed-script:seed']));
});
it('does not match plain words in prose', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/a.md', 'Every order is logged.\n\nSee `order.ts` for details.\n\nThe decision service decides.\n')]),
    facts: facts({ touchedPaths: ['src/order.ts'], tokens: new Map([touch('DecisionService')]) }) }));
  expect(brief(r)).toEqual([['docs/a.md', 3, 'mention', 'touched:order.ts']]);
});
it('matches identifier-shaped prose and ranks plan and key docs first', async () => {
  const r = await buildShortlist(input({
    docs: new Map([doc('docs/a.md', 'The DecisionService picks a bucket.\n'), doc('docs/adr/1.md', 'DecisionService owns buckets.\n', 'plan')]),
    facts: facts({ tokens: new Map([touch('DecisionService')]) }) }));
  expect(brief(r)).toEqual([['docs/adr/1.md', 1, 'plan-mention', 'touched:DecisionService'], ['docs/a.md', 1, 'mention', 'touched:DecisionService']]);
});
it('ranks a key doc before other docs of the same priority, and marks it keyDoc', async () => {
  const text = 'See `src/old.ts`.\n';
  const r = await buildShortlist(input({ docs: new Map([doc('docs/a.md', text), doc('docs/z.md', text, 'living', true)]),
    facts: facts({ removedPaths: ['src/old.ts'] }) }));
  expect(r.candidates.map((c) => [c.path, c.keyDoc])).toEqual([['docs/z.md', true], ['docs/a.md', false]]);
});
it('flags CI claims in agent files when the PR adds a workflow', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('AGENTS.md', '# Agents\n\nThere is **no lint and no CI**.\n', 'living', true)]),
    facts: facts({ additions: [{ key: 'workflow:.github/workflows/drift-guard.yml', kind: 'workflow', name: '.github/workflows/drift-guard.yml',
      file: '.github/workflows/drift-guard.yml', evidence: 'on: pull_request' }] }) }));
  expect(brief(r)).toEqual([['AGENTS.md', 3, 'plan-mention', 'touched:ci-workflows']]);
});
it('turns comments on changed code into comment candidates with the code excerpt', async () => {
  const src = '/** Adds two numbers. */\nexport function add(a: number, b: number) {\n  return a + b;\n}\n';
  const r = await buildShortlist(input({ comments: new Map([['src/m.ts', extractComments('src/m.ts', src)!]]), texts: new Map([['src/m.ts', src]]),
    facts: facts({ changedLines: new Map([['src/m.ts', new Set([3])]]) }) }));
  expect(brief(r)).toEqual([['src/m.ts', 1, 'comment', 'changed-code:src/m.ts:add']]);
  expect(r.candidates[0]).toMatchObject({ target: 'comment', leading: false, codeExcerpt: 'export function add(a: number, b: number) {\n  return a + b;\n}' });
});
it('adds the best-overlapping section of a co-change doc', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/ops.md', '# Orders\nThe order flow retries twice.\n\n# Fees\nFees are flat.\n')]),
    coChange: [{ doc: 'docs/ops.md', count: 3, with: ['src/order.ts'] }], facts: facts({ touchedPaths: ['src/order.ts'] }) }));
  expect(brief(r)).toEqual([['docs/ops.md', 1, 'co-change', 'co-change:docs/ops.md']]);
});
it('counts only a section\'s own lines for co-change, not its subsections', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/ops.md', '# Guide\nIntro.\n\n## Setup\nRun the order flow.\n\n## Fees\nFlat.\n')]),
    coChange: [{ doc: 'docs/ops.md', count: 3, with: ['src/order.ts'] }], facts: facts({ touchedPaths: ['src/order.ts'] }) }));
  expect(brief(r)).toEqual([['docs/ops.md', 4, 'co-change', 'co-change:docs/ops.md']]);
});
it('marks plan docs and glossaries as leading', async () => {
  const text = 'See `src/old.ts`.\n';
  const r = await buildShortlist(input({ docs: new Map([doc('docs/plan/a.md', text, 'plan'), doc('docs/GLOSSARY.md', text), doc('README.md', text)]),
    facts: facts({ removedPaths: ['src/old.ts'] }) }));
  expect(Object.fromEntries(r.candidates.map((c) => [c.path, c.leading]))).toEqual({ 'docs/plan/a.md': true, 'docs/GLOSSARY.md': true, 'README.md': false });
  const cc = await buildShortlist(input({ docs: new Map([doc('docs/plan/ops.md', '# Orders\nThe order flow retries twice.\n', 'plan')]),
    coChange: [{ doc: 'docs/plan/ops.md', count: 3, with: ['src/order.ts'] }], facts: facts({ touchedPaths: ['src/order.ts'] }) }));
  expect(cc.candidates.map((c) => [c.source, c.leading])).toEqual([['co-change', true]]);
});
it('does not match a generic file name to a path', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/a.md', 'Edit `index.ts` first.\n')]),
    facts: facts({ touchedPaths: ['src/index.ts'], removedPaths: ['lib/index.ts'] }) }));
  expect(r.candidates).toEqual([]);
});
it('ranks docs by how rare what they matched is, after references to removed things', async () => {
  // fooBar is in four claims, one of them in a plan doc; quxLimit is in one
  const r = await buildShortlist(input({
    docs: new Map([doc('docs/guide.md', 'The fooBar runs.\n\nA fooBar waits.\n\nEach fooBar logs.\n\nThe quxLimit is 3.\n'),
      doc('docs/plan/a.md', 'The fooBar is central.\n', 'plan'), doc('README.md', 'See `src/old.ts`.\n')]),
    facts: facts({ tokens: new Map([touch('fooBar'), touch('quxLimit')]), removedPaths: ['src/old.ts'] }), limits: { ...DEFAULT_LIMITS, maxClaimChecks: 2 } }));
  expect(brief(r)).toEqual([['README.md', 1, 'ref-removed', 'removed-path:src/old.ts'], ['docs/guide.md', 7, 'mention', 'touched:quxLimit']]);
});
it('keeps at most two fifths of the checks for comments while docs wait, and gives comments the rest when docs run out', async () => {
  const src = ['a', 'b', 'c', 'd', 'e'].map((n, i) => `/** ${n.toUpperCase()}. */\nexport function ${n}() {\n  return ${i};\n}\n`).join('');
  const code = { comments: new Map([['src/m.ts', extractComments('src/m.ts', src)!]]), texts: new Map([['src/m.ts', src]]) };
  const changed = { changedLines: new Map([['src/m.ts', new Set([3, 7, 11, 15, 19])]]), tokens: new Map([touch('fooBar')]) };
  const limits = { ...DEFAULT_LIMITS, maxClaimChecks: 5 };
  const kinds = (r: Awaited<ReturnType<typeof buildShortlist>>) => r.candidates.map((c) => c.target).sort();
  const many = await buildShortlist(input({ ...code, facts: facts(changed), limits,
    docs: new Map([doc('docs/a.md', 'One fooBar.\n\nTwo fooBar.\n\nThree fooBar.\n\nFour fooBar.\n\nFive fooBar.\n')]) }));
  expect(kinds(many)).toEqual(['comment', 'comment', 'doc', 'doc', 'doc']);
  expect(many.unchecked).toBe(5);
  const few = await buildShortlist(input({ ...code, facts: facts(changed), limits, docs: new Map([doc('docs/a.md', 'One fooBar.\n')]) }));
  expect(kinds(few)).toEqual(['comment', 'comment', 'comment', 'comment', 'doc']);
});
it('caps at maxClaimChecks and counts the rest', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/a.md', 'One fooBar.\n\nTwo fooBar.\n\nThree fooBar.\n')]),
    facts: facts({ tokens: new Map([touch('fooBar')]) }), limits: { ...DEFAULT_LIMITS, maxClaimChecks: 2 } }));
  expect(r.candidates.map((c) => c.startLine)).toEqual([1, 3]);
  expect(r.unchecked).toBe(1);
});
it('reports every cause it saw, including a claim\'s weaker cause and claims over the limit', async () => {
  const r = await buildShortlist(input({ docs: new Map([doc('docs/guide.md', 'See `src/old.ts` and `fooBar`.\n')]),
    facts: facts({ removedPaths: ['src/old.ts'], tokens: new Map([touch('fooBar')]) }), limits: { ...DEFAULT_LIMITS, maxClaimChecks: 0 } }));
  expect(r.candidates).toEqual([]);
  expect(r.causes).toEqual(['removed-path:src/old.ts', 'touched:fooBar']);
});
