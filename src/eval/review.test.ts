import { expect, it } from 'vitest';
import type { Conflict, Proposal } from '../engine/index.ts';
import type { EvalCase } from './cases.ts';
import type { ConflictLabelRow } from './conflict-labels.ts';
import type { LabelRow } from './labels.ts';
import { applyAnswers, renderReviewPage, reviewData, type ReviewQuestion } from './review.ts';
import type { CaseResult } from './score.ts';

const CASE: EvalCase = { id: 'r-1', type: 'stripped-replay', split: 'dev', sourceCommit: 'c1', baseSha: 'b1', headSha: 'h1', title: 'Rename the limit',
  body: 'Renames retryLimit.', date: '2026-10-01T00:00:00.000Z', expected: [{ path: 'docs/guide.md', startLine: 3, endLine: 3 }], expectedHigher: [], quiet: false };
const proposal = (after: string): Proposal => ({ id: 'p1', level: 'recommended', kind: 'stale-reference', title: 'Rename the limit', reason: 'The PR renames it.',
  cause: 'removed-token:retryLimit', targets: [{ path: 'docs/guide.md', startLine: 3, endLine: 3, text: 'Set `retryLimit`.' }],
  options: [{ id: 'o1', title: 'Rename it', edits: [{ path: 'docs/guide.md', startLine: 3, endLine: 3, before: 'Set `retryLimit`.', after }], todo: null }], recommended: null });
const CONFLICT: Conflict = { id: 'k1', tier: 'Overview', higher: { path: 'docs/plan/00-OVERVIEW.md', startLine: 5, endLine: 5, text: 'No stop-loss.' },
  lower: { path: 'src/stop.ts', startLine: 2, endLine: 2, text: 'sell()' }, reason: 'The PR adds a stop-loss.',
  makeItFit: { id: 'm1', title: 'Make it fit', edits: [], todo: 'Remove the stop-loss.' }, planChanged: null, recommended: null };
const result = (p: Proposal, conflicts: Conflict[] = []): CaseResult => ({ caseId: 'r-1', split: 'dev', type: 'stripped-replay', proposals: [p], conflicts,
  quiet: false, expectedHigher: [], keyHunks: 1, keyHit: 1, usage: { calls: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
  ms: 1, notes: [] });
const ROW: LabelRow = { case: 'r-1', proposal: 'p1', level: 'recommended', path: 'docs/guide.md', lines: '3-3', title: 'Rename the limit', reason: 'The PR renames it.',
  options: 1, recommended: '', pickOk: '', prelabel: 'key-match', label: '', textOk: '', notes: 'agent: correct, text_ok yes: the author made this edit.' };
const CROW: ConflictLabelRow = { case: 'r-1', conflict: 'k1', tier: 'Overview', higherPath: 'docs/plan/00-OVERVIEW.md', higherLines: '5-5', lowerPath: 'src/stop.ts',
  lowerLines: '2-2', reason: 'The PR adds a stop-loss.', recommended: '', prelabel: 'no-key', label: '', pickOk: '', notes: '' };
const QUESTION: ReviewQuestion = { id: 'seed-key:s-1', question: 'Add 01-MVP.md 382–383 to the key?', options: ['yes', 'no'], agent: 'yes', why: 'They bind.',
  owner: '', ownerComment: '' };

it('joins each row with every run\'s version of its item, merging identical ones', () => {
  const data = reviewData({ name: 'p', generated: '2026-10-28T20:00:00.000Z', cases: [CASE], labels: [ROW], conflictLabels: [CROW], questions: [QUESTION],
    runs: [{ id: 'run-a', results: [result(proposal('Set `maxRetries`.'), [CONFLICT])] }, { id: 'run-b', results: [result(proposal('Set `maxRetries`.'))] },
      { id: 'run-c', results: [result(proposal('Set `maxRetries` (default 3).'))] }] });
  expect(data.proposals).toHaveLength(1);
  expect(data.proposals[0]!.versions.map((v) => v.runs)).toEqual([['run-a', 'run-b'], ['run-c']]);
  expect(data.conflicts[0]!.versions).toEqual([{ runs: ['run-a'], item: CONFLICT }]);
  expect(data.cases).toEqual([expect.objectContaining({ id: 'r-1', title: 'Rename the limit', body: 'Renames retryLimit.', expected: CASE.expected })]);
  expect(data.questions).toEqual([QUESTION]);
});

it('renders one offline page, with the data escaped so repository text can\'t end its script', () => {
  const hostile = proposal('</script><script>alert(1)</script>');
  const html = renderReviewPage(reviewData({ name: 'p', generated: 'g', cases: [CASE], labels: [ROW], conflictLabels: [], questions: [],
    runs: [{ id: 'run-a', results: [result(hostile)] }] }));
  expect(html.startsWith('<!doctype html>')).toBe(true);
  expect(html).toContain('<script type="application/json" id="review-data">');
  expect(html).not.toContain('</script><script>alert(1)');
  expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?https?:/i);
  expect(html).not.toMatch(/@import|url\(\s*["']?https?:/i);
  // the page's own script parses, and the embedded data reads back whole
  const scripts = [...html.matchAll(/<script(?: type="application\/json" id="review-data")?>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  expect(scripts).toHaveLength(2);
  expect(JSON.parse(scripts[0]!).proposals[0].versions[0].item.options[0].edits[0].after).toBe('</script><script>alert(1)</script>');
  expect(() => new Function(scripts[1]!)).not.toThrow();
});

it('writes the owner\'s answers into their columns only, keeps the agent\'s note, and adds the owner\'s comment', () => {
  const out = applyAnswers({ labels: [ROW, { ...ROW, proposal: 'p2' }], conflictLabels: [CROW], questions: [QUESTION] }, {
    name: 'p', labels: [{ case: 'r-1', proposal: 'p1', label: 'correct', textOk: 'no', pickOk: '', comment: 'Wrong default.' }],
    conflicts: [{ case: 'r-1', conflict: 'k1', label: 'real', pickOk: '', comment: '' }], questions: [{ id: 'seed-key:s-1', answer: 'no', comment: 'Rule A holds.' }] });
  expect(out.labels[0]).toEqual({ ...ROW, label: 'correct', textOk: 'no', notes: `${ROW.notes} | owner: Wrong default.` });
  expect(out.labels[1]).toEqual({ ...ROW, proposal: 'p2' });
  expect(out.conflictLabels[0]).toEqual({ ...CROW, label: 'real' });
  expect(out.questions[0]).toEqual({ ...QUESTION, owner: 'no', ownerComment: 'Rule A holds.' });
  expect(out.counts).toEqual({ labels: 1, conflicts: 1, questions: 1 });
});

it('refuses answers that name a row the files don\'t have, or a value a column doesn\'t take', () => {
  const state = { labels: [ROW], conflictLabels: [CROW], questions: [QUESTION] };
  const none = { name: 'p', labels: [], conflicts: [], questions: [] };
  expect(() => applyAnswers(state, { ...none, labels: [{ case: 'r-1', proposal: 'zz', label: 'correct', textOk: '', pickOk: '', comment: '' }] })).toThrow(/r-1\/zz/);
  expect(() => applyAnswers(state, { ...none, questions: [{ id: 'seed-key:s-1', answer: 'maybe', comment: '' }] })).toThrow(/maybe/);
  expect(() => applyAnswers(state, { ...none, questions: [{ id: 'nope', answer: 'yes', comment: '' }] })).toThrow(/nope/);
});
