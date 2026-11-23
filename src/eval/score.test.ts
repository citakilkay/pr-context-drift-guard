import { expect, it } from 'vitest';
import type { Conflict, Proposal } from '../engine/index.ts';
import type { ConflictLabelRow } from './conflict-labels.ts';
import { computeMetrics, keyHits, matchesKey, type CaseResult } from './score.ts';
import type { LabelRow } from './labels.ts';

const edit = (path: string, start: number, end = start) => ({ path, startLine: start, endLine: end, before: 'a', after: 'b' });
const P = (id: string, level: Proposal['level'] = 'recommended', start = 10, end = 12): Proposal =>
  ({ id, level, kind: 'stale-claim', title: 't', reason: 'r', cause: 'c', targets: [{ path: 'README.md', startLine: start, endLine: end, text: 'a' }],
    options: [{ id: 'aaaaaaaaaaaa', title: 'Fix it', edits: [edit('README.md', start, end)], todo: null }], recommended: null });
const usage = { calls: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };
const result = (caseId: string, proposals: Proposal[], p: Partial<CaseResult> = {}): CaseResult => ({ caseId, split: 'dev', type: 'stripped-replay', proposals,
  conflicts: [], quiet: false, expectedHigher: [], keyHunks: 2, keyHit: 1, usage, ms: 1000, notes: [], ...p });
const row = (c: string, proposal: string, label: LabelRow['label'], p: Partial<LabelRow> = {}): LabelRow =>
  ({ case: c, proposal, level: 'recommended', path: 'README.md', lines: '10-12', title: 't', reason: 'r', options: 1, recommended: '', pickOk: '',
    prelabel: 'no-key', label, textOk: '', notes: '', ...p });

it('matches proposals to the key within 3 lines on the same path', () => {
  expect(matchesKey(P('a'), [{ path: 'README.md', startLine: 14, endLine: 15 }])).toBe(true);
  expect(matchesKey(P('a'), [{ path: 'README.md', startLine: 20, endLine: 21 }])).toBe(false);
  expect(matchesKey(P('a'), [{ path: 'other.md', startLine: 10, endLine: 12 }])).toBe(false);
  expect(keyHits([P('a')], [{ path: 'README.md', startLine: 11, endLine: 11 }, { path: 'README.md', startLine: 40, endLine: 41 }])).toBe(1);
});
it('computes precision over labelled Recommended rows only, gate-ready from 30', () => {
  const m = computeMetrics([result('r-1', [P('a'), P('b'), P('c'), P('d', 'optional')])], [row('r-1', 'a', 'correct'), row('r-1', 'b', 'wrong'), row('r-1', 'c', '')]);
  expect(m.recommended).toEqual({ labelled: 2, correct: 1, precision: 0.5, gateReady: false });
  expect(m.byLevel).toEqual({ recommended: 3, 'worth-adding': 0, optional: 1 });
  expect(m.keyRecall).toBe(0.5);
  const many = Array.from({ length: 30 }, (_, i) => P(`p${i}`));
  expect(computeMetrics([result('r-2', many)], many.map((p) => row('r-2', p.id, 'correct'))).recommended.gateReady).toBe(true);
});

const twoPlaces = (id: string): Proposal => ({ ...P(id), options: [{ id: 'aaaaaaaaaaaa', title: 'A', edits: [edit('docs/x.md', 1)], todo: null },
  { id: 'bbbbbbbbbbbb', title: 'B', edits: [edit('README.md', 10)], todo: null }], recommended: { option: 1, why: 'w' } });

it('matches the key with any option\'s edits', () => {
  const p = twoPlaces('m');
  expect(matchesKey(p, [{ path: 'README.md', startLine: 9, endLine: 9 }])).toBe(true);
  expect(keyHits([p], [{ path: 'docs/x.md', startLine: 1, endLine: 1 }, { path: 'README.md', startLine: 9, endLine: 9 }])).toBe(2);
});
it('counts items with options and the picks judged right', () => {
  const results = [result('r-1', [twoPlaces('m')]), result('r-2', [P('s')])];
  const labels = [row('r-1', 'm', 'correct', { options: 2, recommended: 'B', pickOk: 'yes' }), row('r-2', 's', 'correct')];
  expect(computeMetrics(results, labels).picks).toEqual({ items: 1, labelled: 1, right: 1 });
  expect(computeMetrics(results, [row('r-1', 'm', 'correct', { options: 2, recommended: 'B', pickOk: 'no' })]).picks).toEqual({ items: 1, labelled: 1, right: 0 });
});

const conflict = (id: string, line: number): Conflict => ({ id, tier: 'Overview', reason: 'r',
  higher: { path: 'docs/plan/00-OVERVIEW.md', startLine: line, endLine: line, text: 'ORM: TypeORM.' },
  lower: { path: 'package.json', startLine: 4, endLine: 4, text: '"@prisma/client": "^7.0.0",' },
  makeItFit: { id: 'aaaaaaaaaaaa', title: 'Make it fit', edits: [], todo: 'Remove it.' }, planChanged: null, recommended: null });
const clabel = (c: string, conflictId: string, label: ConflictLabelRow['label']): ConflictLabelRow => ({ case: c, conflict: conflictId, tier: 'Overview',
  higherPath: 'docs/plan/00-OVERVIEW.md', higherLines: '3-3', lowerPath: 'package.json', lowerLines: '4-4', reason: 'r', recommended: '',
  prelabel: 'no-key', label, pickOk: '', notes: '' });
const KEY = [{ path: 'docs/plan/00-OVERVIEW.md', startLine: 3, endLine: 3 }];

it('scores conflict precision, quiet cases with a conflict, and seeded cases caught', () => {
  const results = [result('h-1', [], { type: 'stripped-higher-doc', conflicts: [conflict('c1', 3)], expectedHigher: KEY }),
    result('s-1', [], { type: 'seeded', conflicts: [conflict('c2', 5)], expectedHigher: KEY }), result('q-1', [], { quiet: true }),
    result('s-2', [], { type: 'seeded', conflicts: [conflict('c3', 40)], expectedHigher: KEY })];
  const conflictLabels = [clabel('h-1', 'c1', 'real'), clabel('s-1', 'c2', 'not'), clabel('x-9', 'c9', 'real')];
  expect(computeMetrics(results, [], conflictLabels)).toMatchObject({ conflicts: { raised: 3, labelled: 2, real: 1, precision: 0.5, gateReady: false },
    quiet: { cases: 1, withConflict: 0 }, seeded: { cases: 2, caught: 1 } });
  expect(computeMetrics([result('q-2', [], { quiet: true, conflicts: [conflict('c4', 3)] })], []).quiet).toEqual({ cases: 1, withConflict: 1 });
  const many = Array.from({ length: 20 }, (_, i) => conflict(`k${i}`, 3));
  expect(computeMetrics([result('h-2', [], { conflicts: many })], [], many.map((c) => clabel('h-2', c.id, 'real'))).conflicts.gateReady).toBe(true);
});
