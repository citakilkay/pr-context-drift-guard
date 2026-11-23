import { expect, it } from 'vitest';
import { assemble, isDeterministicCause, levelFor, optionId, proposalId } from './assemble.ts';
import type { Consequence, Draft, DriftKind, Edit } from './types.ts';

const edit = (path: string, line: number, before: string, after: string): Edit => ({ path, startLine: line, endLine: line, before, after });
const SEED = 'Run `npm run seed` first.';
const draft = (p: Partial<Draft> = {}): Draft => ({ cause: 'removed-script:seed', kind: 'stale-reference', consequence: 'wrong-action', confidence: 'high',
  title: 'T', reason: 'R.', evidence: 'e', target: { path: 'README.md', startLine: 3, endLine: 3, text: SEED },
  options: [{ title: 'Use the new name', edit: edit('README.md', 3, SEED, 'Run `npm run db:seed` first.'), todo: null }], recommended: null, ...p });
const OPTS = { rejectedIds: new Set<string>(), maxProposals: 10 };
const agents = (after: string) => edit('AGENTS.md', 3, 'There is no CI.', after);
const twoOptions = (p: Partial<Draft> = {}) => draft({ cause: 'touched:ci-workflows', kind: 'stale-claim',
  target: { path: 'AGENTS.md', startLine: 3, endLine: 3, text: 'There is no CI.' },
  options: [{ title: 'Reword it', edit: agents('The only CI is drift-guard.yml.'), todo: null }, { title: 'Delete it', edit: agents(''), todo: null }],
  recommended: { option: 1, why: 'Agents can read the workflow file.' }, ...p });
/** A single-option draft at one place, for the grouping, overlap and cap tests. */
const at = (path: string, line: number, p: Partial<Draft> = {}, end = line): Draft => {
  const text = `old ${path}:${line}`;
  return draft({ target: { path, startLine: line, endLine: end, text },
    options: [{ title: 't', edit: { path, startLine: line, endLine: end, before: text, after: `new ${path}:${line}` }, todo: null }], ...p });
};
const titled = (d: Draft, title: string): Draft => ({ ...d, options: [{ ...d.options[0]!, title }] });

it.each([
  ['stale-reference', 'wrong-action', 'recommended'], ['missing-context', 'incomplete', 'worth-adding'],
  ['missing-context', 'wrong-action', 'recommended'], ['stale-claim', 'cosmetic', 'optional'], ['polish', 'wrong-action', 'optional'],
])('levelFor(%s, %s) is %s', (kind, consequence, level) => expect(levelFor(kind as DriftKind, consequence as Consequence)).toBe(level));

it('groups drafts with one cause into one proposal with sorted edits and the highest level', () => {
  const r = assemble([at('docs/b.md', 5), at('README.md', 3), at('README.md', 1, { consequence: 'incomplete' })], OPTS);
  expect(r.proposals).toHaveLength(1);
  expect(r.proposals[0]!.level).toBe('recommended');
  expect(r.proposals[0]!.options[0]!.edits.map((e) => `${e.path}:${e.startLine}`)).toEqual(['README.md:1', 'README.md:3', 'docs/b.md:5']);
});
it('takes kind, title, reason and the option title from the highest-level draft, then the most confident', () => {
  const byLevel = assemble([titled(at('a.md', 1, { consequence: 'incomplete', kind: 'stale-claim', title: 'A' }), 'option A'),
    titled(at('b.md', 1, { title: 'B' }), 'option B')], OPTS);
  expect(byLevel.proposals.map((p) => [p.title, p.kind, p.options[0]!.title])).toEqual([['B', 'stale-reference', 'option B']]);
  const byConfidence = assemble([at('a.md', 1, { confidence: 'medium', title: 'A' }), at('b.md', 1, { title: 'B' })], OPTS);
  expect(byConfidence.proposals.map((p) => p.title)).toEqual(['B']);
});
it('keeps one copy of overlapping edits and of a shared target within a proposal', () => {
  const p = assemble([at('a.md', 1), at('a.md', 1)], OPTS).proposals[0]!;
  expect(p.options[0]!.edits).toHaveLength(1);
  expect(p.targets).toHaveLength(1);
});
it('lets a rejected proposal free its lines for the others', () => {
  const x = at('README.md', 3, { cause: 'x' });
  const rejected = new Set([assemble([x], OPTS).proposals[0]!.id]);
  const r = assemble([x, at('README.md', 2, { cause: 'y', kind: 'missing-context', consequence: 'incomplete' }, 4)], { rejectedIds: rejected, maxProposals: 10 });
  expect(r.proposals.map((p) => p.cause)).toEqual(['y']);
  expect(r.dropped).toEqual({ 'rejected-before': 1 });
});
it('gives stable 12-hex ids that ignore draft order and change with the target text', () => {
  const ds = [at('a.md', 1), at('b.md', 2)];
  const id = assemble(ds, OPTS).proposals[0]!.id;
  expect(id).toMatch(/^[0-9a-f]{12}$/);
  expect(assemble([...ds].reverse(), OPTS).proposals[0]!.id).toBe(id);
  const t = ds[0]!.target;
  expect(proposalId('c', [t])).not.toBe(proposalId('c', [{ ...t, text: 'other' }]));
});
it('resolves overlapping edits in favour of the higher level', () => {
  const r = assemble([at('README.md', 3, { cause: 'x' }), at('README.md', 2, { cause: 'y', kind: 'missing-context', consequence: 'incomplete' }, 4)], OPTS);
  expect(r.proposals.map((p) => p.cause)).toEqual(['x']);
  expect(r.dropped).toEqual({ overlap: 1 });
});
it('drops proposals rejected earlier on this PR', () => {
  const id = assemble([draft()], OPTS).proposals[0]!.id;
  const r = assemble([draft()], { rejectedIds: new Set([id]), maxProposals: 10 });
  expect(r.proposals).toEqual([]);
  expect(r.dropped).toEqual({ 'rejected-before': 1 });
});
it('orders by level then kind, and caps with a count of the rest', () => {
  const ds = [
    ...Array.from({ length: 6 }, (_, i) => at('o.md', i * 10 + 1, { cause: `o${i}`, kind: 'polish', consequence: 'cosmetic' })),
    ...Array.from({ length: 4 }, (_, i) => at('w.md', i * 10 + 1, { cause: `w${i}`, kind: 'missing-context', consequence: 'incomplete' })),
    at('c.md', 1, { cause: 'c', kind: 'stale-claim' }), at('r.md', 1, { cause: 'r', kind: 'stale-reference' }),
  ];
  const r = assemble(ds, OPTS);
  expect(r.proposals).toHaveLength(10);
  expect(r.omitted).toBe(2);
  expect(r.proposals.slice(0, 3).map((p) => [p.level, p.kind])).toEqual([
    ['recommended', 'stale-reference'], ['recommended', 'stale-claim'], ['worth-adding', 'missing-context'],
  ]);
});

it('merges single-option drafts that share a cause into one option', () => {
  const other = draft({ target: { path: 'docs/setup.md', startLine: 5, endLine: 5, text: 'npm run seed' },
    options: [{ title: 'x', edit: edit('docs/setup.md', 5, 'npm run seed', 'npm run db:seed'), todo: null }] });
  const [p, ...rest] = assemble([draft(), other], OPTS).proposals;
  expect(rest).toEqual([]);
  expect(p!.options).toHaveLength(1);
  expect(p!.options[0]!.edits.map((e) => e.path)).toEqual(['README.md', 'docs/setup.md']);
  expect(p!.targets.map((t) => t.path)).toEqual(['README.md', 'docs/setup.md']);
  expect(p!.recommended).toBeNull();
});
it('keeps a draft with several options as its own proposal, with its recommendation', () => {
  const ps = assemble([twoOptions(), draft()], OPTS).proposals;
  const p = ps.find((x) => x.cause === 'touched:ci-workflows')!;
  expect(ps).toHaveLength(2);
  expect(p.options.map((o) => o.title)).toEqual(['Reword it', 'Delete it']);
  expect(p.recommended).toEqual({ option: 1, why: 'Agents can read the workflow file.' });
});
it('takes option ids from content and proposal ids from cause and target only', () => {
  const a = assemble([draft()], OPTS).proposals[0]!;
  const b = assemble([draft({ options: [{ title: 'Other', edit: edit('README.md', 3, SEED, 'Run `npm run db:seed` now.'), todo: null }] })], OPTS).proposals[0]!;
  expect(b.id).toBe(a.id);
  expect(b.options[0]!.id).not.toBe(a.options[0]!.id);
  expect(a.options[0]!.id).toMatch(/^[0-9a-f]{12}$/);
  expect(optionId({ edits: [{ ...a.options[0]!.edits[0]!, startLine: 9 } as Edit], todo: null })).toBe(a.options[0]!.id);
});
it('drops a proposal whose recommended option overlaps a higher one', () => {
  const higher = draft({ cause: 'removed-path:ci.md', target: { path: 'AGENTS.md', startLine: 3, endLine: 3, text: 'There is no CI.' },
    options: [{ title: 'x', edit: agents('There is CI.'), todo: null }] });
  const r = assemble([higher, twoOptions()], OPTS);
  expect(r.proposals.map((p) => p.cause)).toEqual(['removed-path:ci.md']);
  expect(r.dropped).toEqual({ overlap: 1 });
});
it('turns a two-option proposal that loses its alternative into a single option without a recommendation', () => {
  const higher = draft({ cause: 'removed-path:x.md', target: { path: 'AGENTS.md', startLine: 7, endLine: 7, text: 'Old.' },
    options: [{ title: 'x', edit: edit('AGENTS.md', 7, 'Old.', 'New.'), todo: null }] });
  const lower = twoOptions({ options: [{ title: 'Reword it', edit: agents('The only CI is drift-guard.yml.'), todo: null },
    { title: 'Move it', edit: edit('AGENTS.md', 7, 'Old.', 'There is no CI.'), todo: null }], recommended: { option: 0, why: 'w' } });
  const p = assemble([higher, lower], OPTS).proposals.find((x) => x.cause === 'touched:ci-workflows')!;
  expect(p.options.map((o) => o.title)).toEqual(['Reword it']);
  expect(p.recommended).toBeNull();
});
it('tells deterministic causes from model-named ones', () => {
  for (const c of ['removed-path:a.md', 'removed-script:seed', 'removed-token:x', 'changed-code:a.ts:3', 'touched:foo', 'co-change:docs/a.md',
    'missing:env:X', 'missing:script:db:seed', 'missing:workflow:.github/workflows/ci.yml']) expect(isDeterministicCause(c)).toBe(true);
  expect(isDeterministicCause('missing:retry-the-clob-client')).toBe(false);
  expect(isDeterministicCause('changed-code-at:a.ts:3')).toBe(false);
});
it('treats cascade causes as deterministic', () => {
  expect(isDeterministicCause('cascade:docs/plan/00-OVERVIEW.md:3f2a91c0b1de')).toBe(true);
});

it('drops a proposal left with only a todo option after an overlap', () => {
  const higher = draft({ cause: 'removed-path:ci.md', target: { path: 'AGENTS.md', startLine: 3, endLine: 3, text: 'There is no CI.' },
    options: [{ title: 'x', edit: agents('There is CI.'), todo: null }] });
  const shift = twoOptions({ cause: 'touched:retries', kind: 'concept-shift', options: [{ title: 'The plan changed', edit: agents('Retries: 5.'), todo: null },
    { title: 'Change the code to fit', edit: null, todo: 'Set retries back to 3.' }], recommended: { option: 1, why: 'The decision stands.' } });
  const r = assemble([higher, shift], OPTS);
  expect(r.proposals.map((p) => p.cause)).toEqual(['removed-path:ci.md']);
  expect(r.dropped).toEqual({ 'todo-only': 1 });
});
it('gives an option that loses edits to an overlap the id of the edits it keeps, and keeps the proposal id', () => {
  const y = [at('README.md', 3, { cause: 'y', kind: 'stale-claim' }), at('docs/b.md', 1, { cause: 'y', kind: 'stale-claim' })];
  const alone = assemble(y, OPTS).proposals[0]!;
  const trimmed = assemble([at('README.md', 3, { cause: 'x' }), ...y], OPTS).proposals.find((p) => p.cause === 'y')!;
  expect(trimmed.options[0]!.edits.map((e) => e.path)).toEqual(['docs/b.md']);
  expect(trimmed.options[0]!.id).toBe(optionId({ edits: trimmed.options[0]!.edits, todo: null }));
  expect(trimmed.id).toBe(alone.id);
});
it('never lets a newline inside the text give two different contents one id', () => {
  expect(optionId({ edits: [{ path: 'a.md', before: 'x', after: 'y\nb.md\nc\nd' }], todo: null }))
    .not.toBe(optionId({ edits: [{ path: 'a.md', before: 'x', after: 'y' }, { path: 'b.md', before: 'c', after: 'd' }], todo: null }));
  expect(proposalId('c', [{ path: 'a.md', text: 'x\nb.md\ny' }])).not.toBe(proposalId('c', [{ path: 'a.md', text: 'x' }, { path: 'b.md', text: 'y' }]));
});
