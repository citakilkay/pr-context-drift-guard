import { deflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { conflictOptions, decodeState, encodeState, type State, type StoredConflict, type StoredProposal } from './state.ts';

const edit = (after: string) => ({ path: 'AGENTS.md', startLine: 3, endLine: 3, before: 'There is no CI.', after });
const P: StoredProposal = { id: 'aaaaaaaaaaaa', level: 'recommended', kind: 'stale-claim', title: 'No CI claim', reason: 'r', cause: 'touched:ci-workflows',
  targets: [{ path: 'AGENTS.md', startLine: 3, endLine: 3, text: 'There is no CI.' }],
  options: [{ id: 'bbbbbbbbbbbb', title: 'Reword it', edits: [edit('The only CI is drift-guard.yml.')], todo: null },
    { id: 'cccccccccccc', title: 'Delete it', edits: [edit('')], todo: null }],
  recommended: { option: 1, why: 'Agents can read the workflow.' },
  status: 'pending', inlineCommentId: null, raisedSha: 'abc1234def', appliedSha: null, appliedOption: null, resolvedSha: null };
const C: StoredConflict = { id: 'dddddddddddd', tier: 'Overview', reason: 'This PR adds @prisma/client, but the Overview locks TypeORM.',
  higher: { path: 'docs/plan/00-OVERVIEW.md', startLine: 9, endLine: 9, text: 'ORM: TypeORM. Not Prisma.' },
  lower: { path: 'package.json', startLine: 4, endLine: 4, text: '"@prisma/client": "^7.0.0",' },
  makeItFit: { id: 'eeeeeeeeeeee', title: 'Make it fit', edits: [], todo: 'Remove @prisma/client and keep TypeORM.' },
  planChanged: { id: 'ffffffffffff', title: 'The plan changed', edits: [{ path: 'docs/plan/00-OVERVIEW.md', startLine: 9, endLine: 9,
    before: 'ORM: TypeORM. Not Prisma.', after: '~~ORM: TypeORM. Not Prisma.~~ ORM: Prisma.' }], todo: null },
  recommended: { option: 'make-it-fit', why: 'The PR does not say the plan changed.' },
  status: 'open', raisedSha: 'abc1234def', inlineCommentId: null, appliedSha: null, appliedOption: null, resolvedSha: null };
const HIERARCHY = { source: 'config' as const, tiers: ['Concept', 'Overview'], changedByPr: [{ tier: 'Overview', path: 'docs/plan/00-OVERVIEW.md', section: 'Limits' }],
  configChanged: false, blockingTiers: ['Overview'] };
const S: State = { v: 3, headSha: 'abc1234def', omitted: 0, notes: ['n1'], proposals: [P], conflicts: [C], conflictsOmitted: 1, hierarchy: HIERARCHY,
  configPath: '.github/drift-guard.yml' };
/** A state block written by hand, for content `encodeState` would never write. */
const block = (version: number, s: unknown) => `<!-- drift-guard:state:v${version} ${deflateRawSync(Buffer.from(JSON.stringify(s), 'utf8')).toString('base64')} -->`;
const V2 = { v: 2, headSha: 'old', omitted: 0, notes: [], proposals: [] };

it('round-trips the state and rejects missing or broken blocks', () => {
  expect(decodeState(`text\n${encodeState(S)}`)).toEqual(S);
  expect(decodeState('no state here')).toBeNull();
  expect(decodeState('<!-- drift-guard:state:v3 AAAA -->')).toBeNull();
});
it('round-trips a v3 state and ignores a v2 block', () => {
  expect(encodeState(S)).toMatch(/^<!-- drift-guard:state:v3 [A-Za-z0-9+/=]+ -->$/);
  expect(decodeState(`x\n${encodeState(S)}`)).toEqual(S);
  expect(decodeState(`x\n${encodeState({ ...S, hierarchy: null, conflicts: [] })}`)).toEqual({ ...S, hierarchy: null, conflicts: [] });
  expect(decodeState(block(2, V2))).toBeNull();
  expect(decodeState(`${encodeState(S)}\n${block(2, V2)}`)).toEqual(S);
});
it('keeps what the last run could not check, and reads a state from before that was stored', () => {
  const failed = { checks: 2, all: true, reason: '401 bad key' };
  expect(decodeState(encodeState({ ...S, failed }))).toEqual({ ...S, failed });
  expect(decodeState(encodeState(S))!.failed).toBeUndefined();
});
it('rejects a stored conflict recommendation with no plan-change option, or naming a missing one', () => {
  expect(decodeState(block(3, { ...S, conflicts: [{ ...C, planChanged: null }] }))).toBeNull();
  expect(decodeState(block(3, { ...S, conflicts: [{ ...C, planChanged: null, recommended: null }] }))).not.toBeNull();
  expect(decodeState(block(3, { ...S, conflicts: [{ ...C, status: 'pending' }] }))).toBeNull();
});
it('lists a conflict\'s options, make it fit first', () => {
  expect(conflictOptions(C).map((o) => o.title)).toEqual(['Make it fit', 'The plan changed']);
  expect(conflictOptions({ ...C, planChanged: null }).map((o) => o.title)).toEqual(['Make it fit']);
});
it('rejects a stored recommendation that points at no option', () => {
  expect(decodeState(block(3, { ...S, proposals: [{ ...P, recommended: { option: 5, why: 'w' } }] }))).toBeNull();
});
it('rejects a recommendation with one option, an option with neither or both edits and a todo, and a bad option id', () => {
  const one = { ...P, options: [P.options[0]!], recommended: null };
  expect(decodeState(block(3, { ...S, proposals: [one] }))).not.toBeNull();
  expect(decodeState(block(3, { ...S, proposals: [{ ...one, recommended: { option: 0, why: 'w' } }] }))).toBeNull();
  expect(decodeState(block(3, { ...S, proposals: [{ ...one, options: [{ ...P.options[0]!, edits: [], todo: null }] }] }))).toBeNull();
  expect(decodeState(block(3, { ...S, proposals: [{ ...one, options: [{ ...P.options[0]!, todo: 'Change the code.' }] }] }))).toBeNull();
  expect(decodeState(block(3, { ...S, proposals: [{ ...one, options: [{ ...P.options[0]!, id: 'B' }] }] }))).toBeNull();
  expect(decodeState(block(3, { ...S, proposals: [{ ...one, options: [{ ...P.options[0]!, edits: [], todo: 'Change the code.' }] }] }))).not.toBeNull();
});
