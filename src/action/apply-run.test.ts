import { expect, it } from 'vitest';
import { FakePrApi } from '../../test-support/fake-github.ts';
import { optionId, type Edit } from '../engine/index.ts';
import { runApply, type ApplyRunDeps, type CommentEvent } from './apply-run.ts';
import { renderComment } from './render.ts';
import { CHECK_NAME } from './check.ts';
import { decodeState, type State, type StoredConflict, type StoredProposal } from './state.ts';
import { parseTicks } from './ticks.ts';

const AGENTS = '# Agents\n\nThere is no lint and no CI.\n';
const README = '# App\n\nRun `npm run seed` first.\n';
const option = (title: string, edits: Edit[]) => ({ id: optionId({ edits, todo: null }), title, edits, todo: null });
/** A pending item; with several `afters`, one option each, the first recommended. */
const multiItem = (id: string, path: string, line: number, before: string, afters: string[]): StoredProposal => ({ id, level: 'recommended', kind: 'stale-claim',
  title: `Fix ${path}`, reason: 'r', cause: `c-${id}`, targets: [{ path, startLine: line, endLine: line, text: before }],
  options: afters.map((after, i) => option(`Option ${i + 1}`, [{ path, startLine: line, endLine: line, before, after }])),
  recommended: afters.length > 1 ? { option: 0, why: 'w' } : null,
  status: 'pending', inlineCommentId: null, raisedSha: 'h0', appliedSha: null, appliedOption: null, resolvedSha: null });
const item = (id: string, path: string, line: number, before: string, after: string) => multiItem(id, path, line, before, [after]);
const A = item('aaaaaaaaaaaa', 'AGENTS.md', 3, 'There is no lint and no CI.', 'There is no lint; drift-guard.yml is the only CI.');
const B = item('bbbbbbbbbbbb', 'README.md', 3, 'Run `npm run seed` first.', 'Run `npm run db:seed` first.');
const W = item('cccccccccccc', '.github/workflows/drift-guard.yml', 1, 'on: push', 'on: [push, pull_request]');
const summary = () => ({ lines: [] as string[], add(m: string) { this.lines.push(m); }, async write() {} });
const log = { info() {}, warning() {} };

type Tick = ['apply', string, string] | ['reject', string] | ['dismiss', string];
const accept = (p: StoredProposal, i = 0): Tick => ['apply', p.id, p.options[i]!.id];
const keyOf = (t: Tick) => (t[0] === 'apply' ? `apply:${t[1]}:${t[2]}` : `${t[0]}:${t[1]}`);
/** The body with the box for `t` ticked. */
const tick = (body: string, t: Tick) => body.split('\n').map((l) => (l.endsWith(`<!-- dg:${keyOf(t)} -->`) ? l.replace(/^- \[ \]/, '- [x]') : l)).join('\n');

/**
 * The live comment has `ticks` ticked. The event's body has `event.ticks` (default: the same), and the body before that edit has
 * `event.previous` (default: none; null: unknown).
 */
function setup(proposals: StoredProposal[], ticks: Tick[], files: Record<string, string> = { 'AGENTS.md': AGENTS, 'README.md': README },
  event: { ticks?: Tick[]; previous?: Tick[] | null } = {}, extra: Partial<State> = {}) {
  const api = new FakePrApi({ pull: { number: 7, title: 'PR', body: '', draft: false, baseSha: 'b1', headSha: 'h1', headRef: 'feature', isFork: false },
    files: { ...files, '.github/workflows/drift-guard.yml': 'on: push\n' }, changed: ['package.json', '.github/workflows/drift-guard.yml'],
    roles: { owner: 'admin', guest: 'read' } });
  const state: State = { v: 3, headSha: 'h1', omitted: 0, notes: [], proposals, conflicts: [], conflictsOmitted: 0, hierarchy: null,
    configPath: '.github/drift-guard.yml', ...extra };
  const plain = renderComment(state);
  const ticked = (ts: Tick[]) => ts.reduce(tick, plain);
  api.comments.push({ id: 1000, userLogin: 'github-actions[bot]', body: ticked(ticks) });
  const commentBody = ticked(event.ticks ?? ticks);
  const previousBody = event.previous === null ? null : ticked(event.previous ?? []);
  const run = (p: Partial<CommentEvent> = {}, pushApi: FakePrApi = api, over: Partial<ApplyRunDeps> = {}) => runApply({ api, pushApi, botLogin: 'github-actions[bot]',
    configPath: '.github/drift-guard.yml', summary: summary(), log, ...over,
    event: { prNumber: 7, commentId: 1000, commentBody, previousBody, commentAuthor: 'github-actions[bot]', sender: 'owner', senderType: 'User', ...p } });
  return { api, run };
}

it('commits accepted edits in one commit and marks them applied', async () => {
  const { api, run } = setup([A, B], [accept(A), accept(B)]);
  const out = await run();
  expect(out.applied).toEqual([A.id, B.id]);
  expect(api.commits).toHaveLength(1);
  expect(api.commits[0]!.message.split('\n')[0]).toBe('docs(drift-guard): apply 2 accepted context edits');
  expect(api.files.get('AGENTS.md')).toBe('# Agents\n\nThere is no lint; drift-guard.yml is the only CI.\n');
  expect(api.comments[0]!.body).toContain(`applied in ${out.commitSha}`);
});
it('moves a rejected proposal to the Rejected list without committing', async () => {
  const { api, run } = setup([A, B], [['reject', B.id]]);
  expect((await run()).rejected).toEqual([B.id]);
  expect(api.commits).toEqual([]);
  expect(api.comments[0]!.body).toContain('Rejected (1)');
});
it('ignores comments that are not ours, the bot itself, and users without write access', async () => {
  const { api, run } = setup([A], [accept(A)]);
  expect((await run({ commentAuthor: 'someone' })).ignored).toBe('not the drift-guard comment');
  expect((await run({ sender: 'github-actions[bot]', senderType: 'Bot' })).ignored).toBe('edited by a bot');
  expect((await run({ sender: 'guest' })).ignored).toBe('sender lacks write access');
  expect(api.commits).toEqual([]);
});
it('counts a new tick by the person whose token the bot posts with, and ignores its own updates under that login', async () => {
  const { api, run } = setup([A], [accept(A)]);
  api.comments[0]!.userLogin = 'owner';
  const asOwner = (p: Partial<CommentEvent> = {}) => run({ commentAuthor: 'owner', ...p }, undefined, { botLogin: 'owner' });
  expect((await asOwner({ previousBody: api.comments[0]!.body })).ignored).toBe('edited by a bot');   // no new tick
  expect((await asOwner({ previousBody: null })).ignored).toBe('edited by a bot');
  expect((await asOwner()).applied).toEqual([A.id]);
});
it('says when the comment was posted with another github-token than this job has', async () => {
  const warnings: string[] = [];
  const { run } = setup([A], [accept(A)]);
  await run({ commentAuthor: 'my-app[bot]' }, undefined, { log: { info() {}, warning: (m) => { warnings.push(m); } } });
  expect(warnings).toEqual(["Context Drift Guard: the comment is by my-app[bot], but this job's github-token belongs to github-actions[bot]. Pass the same github-token to both jobs."]);
});
it('applies moved text and marks vanished text outdated', async () => {
  const { api, run } = setup([A, B], [accept(A), accept(B)],
    { 'AGENTS.md': '# Agents\n\nNew intro.\n\nThere is no lint and no CI.\n', 'README.md': '# App\n\nRun `npm run db:seed` first.\n' });
  const out = await run();
  expect([out.applied, out.outdated]).toEqual([[A.id], [B.id]]);
  expect(api.files.get('AGENTS.md')).toBe('# Agents\n\nNew intro.\n\nThere is no lint; drift-guard.yml is the only CI.\n');
  expect(api.comments[0]!.body).toContain('Outdated (1)');
});
it('retries once when the branch moved', async () => {
  const { api, run } = setup([A], [accept(A)]);
  api.notFastForwardTimes = 1;
  expect((await run()).applied).toEqual([A.id]);
  expect(api.commits).toHaveLength(1);
});
it('acts on the live comment, not the possibly stale event payload', async () => {
  const { api, run } = setup([A, B], [accept(A)]);
  api.comments[0]!.body = tick(api.comments[0]!.body, accept(B)); // ticked after this event fired
  expect((await run()).applied).toEqual([A.id, B.id]);
  const queued = await run(); // a queued run carrying the same, now stale, payload
  expect([queued.applied, queued.outdated, api.commits.length]).toEqual([[], [], 1]);
});
it('marks an edit outdated rather than moving short, common text to another place', async () => {
  const G = item('eeeeeeeeeeee', 'README.md', 3, '```sh', '```bash');
  const { api, run } = setup([G], [accept(G)], { 'AGENTS.md': AGENTS, 'README.md': '# App\n\nRun this:\n\n```js\nx\n```\n\n```sh\nnpm test\n```\n' });
  expect((await run()).outdated).toEqual([G.id]);
  expect(api.commits).toEqual([]);
});
it('leaves the items pending when the branch moves twice', async () => {
  const { api, run } = setup([A], [accept(A)]);
  api.notFastForwardTimes = 2;
  const out = await run();
  expect([out.applied, out.outdated, api.commits.length]).toEqual([[], [], 0]);
  expect(api.comments[0]!.body).toContain('The branch moved during the apply');
  expect(api.comments[0]!.body).toContain(`- [x] Accept <!-- dg:${keyOf(accept(A))} -->`);
});
it('says on the PR when GitHub refuses the commit, and leaves the items pending', async () => {
  const { api, run } = setup([A], [accept(A)]);
  api.failCommitWith = 403;
  const out = await run();
  expect([out.applied, out.outdated, api.commits.length]).toEqual([[], [], 0]);
  expect(api.comments[0]!.body).toContain('The accepted edits could not be committed (HTTP 403)');
  expect(api.comments[0]!.body).toContain(`- [x] Accept <!-- dg:${keyOf(accept(A))} -->`);
});
it('applies an item whole or not at all when accepted edits overlap', async () => {
  const A2 = item('dddddddddddd', 'AGENTS.md', 3, 'There is no lint and no CI.', 'There is no CI.');
  const { api, run } = setup([A, A2], [accept(A), accept(A2)]);
  const out = await run();
  expect([out.applied, out.outdated]).toEqual([[A.id], [A2.id]]);
  expect(api.commits).toHaveLength(1);
});
it('never commits a hand-edited edit that targets a workflow file', async () => {
  const { api, run } = setup([W], [accept(W)]);
  expect((await run()).outdated).toEqual([W.id]);
  expect(api.commits).toEqual([]);
});
it('commits through the push-token API when one is given', async () => {
  const { api, run } = setup([A], [accept(A)]);
  const pushApi = new FakePrApi({ pull: api.pull });
  await run({}, pushApi);
  expect([api.commits.length, pushApi.commits.length]).toEqual([0, 1]);
});

const M = multiItem('ffffffffffff', 'AGENTS.md', 3, 'There is no lint and no CI.', ['There is no lint; drift-guard.yml is the only CI.', '']);

it('commits the ticked option of an item with several', async () => {
  const { api, run } = setup([M], [['apply', M.id, M.options[1]!.id]]);
  const out = await run();
  expect(out.applied).toEqual([M.id]);
  expect(api.files.get('AGENTS.md')).toBe('# Agents\n\n');
  expect(api.comments[0]!.body).toContain(`applied B in ${out.commitSha}`);
  expect(api.commits[0]!.message).toContain(`- Fix AGENTS.md (${M.id}), option B`);
});
it('lets the latest tick win when two options of one item are ticked', async () => {
  const { api, run } = setup([M], [accept(M, 0), accept(M, 1)], undefined, { ticks: [accept(M, 0)], previous: [] });
  await run();
  expect(api.files.get('AGENTS.md')).toBe('# Agents\n\n'); // B applied
});
it('does nothing for an item whose ticks are equally recent, and clears them', async () => {
  const { api, run } = setup([M], [accept(M, 0), accept(M, 1)], undefined, { ticks: [accept(M, 0), accept(M, 1)], previous: [] });
  const out = await run();
  expect([out.applied, api.commits.length]).toEqual([[], 0]);
  expect(api.comments[0]!.body).toContain('More than one box is ticked for');
  expect(parseTicks(api.comments[0]!.body)).toEqual(new Set());
});
// Conflicts (§4.4, §5.3, §5.4).
const OVERVIEW = '# Overview\n\nORM: TypeORM. Not Prisma.\n';
const PLAN_EDIT: Edit = { path: 'docs/plan/00-OVERVIEW.md', startLine: 3, endLine: 3, before: 'ORM: TypeORM. Not Prisma.', after: '~~ORM: TypeORM. Not Prisma.~~ ORM: Prisma.' };
const conflict = (id: string, tier = 'Overview'): StoredConflict => ({ id, tier, reason: 'This PR adds @prisma/client, but the Overview locks TypeORM.',
  higher: { path: 'docs/plan/00-OVERVIEW.md', startLine: 3, endLine: 3, text: 'ORM: TypeORM. Not Prisma.' },
  lower: { path: 'package.json', startLine: 4, endLine: 4, text: '"@prisma/client": "^7.0.0",' },
  makeItFit: { id: optionId({ edits: [], todo: 'Remove @prisma/client.' }), title: 'Make it fit', edits: [], todo: 'Remove @prisma/client.' },
  planChanged: option('The plan changed', [PLAN_EDIT]), recommended: { option: 'make-it-fit', why: 'w' },
  status: 'open', raisedSha: 'h0', inlineCommentId: null, appliedSha: null, appliedOption: null, resolvedSha: null });
const OPEN = conflict('121212121212');
const BLOCKING = { source: 'config' as const, tiers: ['Concept', 'Overview'], changedByPr: [], configChanged: false, blockingTiers: ['Overview'] };
const FILES = { 'AGENTS.md': AGENTS, 'README.md': README, 'docs/plan/00-OVERVIEW.md': OVERVIEW };
const planChanged = (c: StoredConflict): Tick => ['apply', c.id, c.planChanged!.id];

it('applies the ticked conflict option and records it applied', async () => {
  const { api, run } = setup([], [planChanged(OPEN)], FILES, {}, { conflicts: [OPEN] });
  const out = await run();
  expect(api.files.get('docs/plan/00-OVERVIEW.md')).toContain('~~ORM: TypeORM. Not Prisma.~~');
  expect(decodeState(api.comments[0]!.body)!.conflicts[0]).toMatchObject({ status: 'applied', appliedOption: OPEN.planChanged!.id, appliedSha: out.commitSha });
  expect(api.commits[0]!.message).toContain(`- Conflict with the Overview (${OPEN.id}), option B`);
  expect(api.comments[0]!.body).toContain(`Conflict with the Overview: applied B in ${out.commitSha}`);
  expect(api.checkRuns).toEqual([]);   // no tier blocks
});
it('dismisses a conflict and updates the conflicts check on the current head', async () => {
  const other = conflict('343434343434');
  const { api, run } = setup([], [['dismiss', OPEN.id]], FILES, {}, { conflicts: [OPEN, other], hierarchy: BLOCKING });
  await run();
  expect(decodeState(api.comments[0]!.body)!.conflicts.map((c) => c.status)).toEqual(['dismissed', 'open']);
  expect(api.commits).toEqual([]);
  expect(api.checkRuns).toEqual([expect.objectContaining({ headSha: 'h1', name: CHECK_NAME, conclusion: 'failure', title: '1 blocking conflict' })]);
  const last = setup([], [['dismiss', OPEN.id]], FILES, {}, { conflicts: [OPEN], hierarchy: BLOCKING });
  await last.run();
  expect(last.api.checkRuns.at(-1)).toMatchObject({ name: 'Context Drift Guard: conflicts', conclusion: 'success', title: 'No blocking conflicts' });
});
it('sets the check on the head this run committed', async () => {
  const { api, run } = setup([], [planChanged(OPEN)], FILES, {}, { conflicts: [OPEN], hierarchy: BLOCKING });
  const out = await run();
  expect(api.checkRuns).toEqual([expect.objectContaining({ headSha: out.commitSha, conclusion: 'success' })]);
});
it('turns a missing checks permission into a note', async () => {
  const { api, run } = setup([], [['dismiss', OPEN.id]], FILES, {}, { conflicts: [OPEN], hierarchy: BLOCKING });
  api.failCheckRunsWith = 403;
  const out = await run();
  expect(out.ignored).toBeNull();
  expect(api.comments[0]!.body).toContain('Blocking needs the checks: write permission in the workflow.');
  expect(decodeState(api.comments[0]!.body)!.conflicts[0]!.status).toBe('dismissed');
});
it('leaves a conflict open, with its tick, when GitHub refuses the commit', async () => {
  const { api, run } = setup([], [planChanged(OPEN)], FILES, {}, { conflicts: [OPEN] });
  api.failCommitWith = 403;
  await run();
  expect(api.commits).toEqual([]);
  expect(api.comments[0]!.body).toContain('The accepted edits could not be committed (HTTP 403)');
  expect(decodeState(api.comments[0]!.body)!.conflicts[0]!.status).toBe('open');
  expect(api.comments[0]!.body).toContain(`- [x] Apply B <!-- dg:${keyOf(planChanged(OPEN))} -->`);
});
it('keeps a conflict open, with a note, when its option no longer matches the file', async () => {
  const { api, run } = setup([], [planChanged(OPEN)], { ...FILES, 'docs/plan/00-OVERVIEW.md': '# Overview\n\nORM: Prisma.\n' }, {}, { conflicts: [OPEN] });
  await run();
  expect(api.commits).toEqual([]);
  expect(decodeState(api.comments[0]!.body)!.conflicts[0]!.status).toBe('open');
  expect(api.comments[0]!.body).toContain('The plan changed for the conflict with the Overview no longer matches the file; the next run checks again.');
  expect(parseTicks(api.comments[0]!.body)).toEqual(new Set());
});
it('never applies a conflict\'s todo option', async () => {
  const { api, run } = setup([], [], FILES, {}, { conflicts: [OPEN] });
  api.comments[0]!.body += `\n- [x] Apply A <!-- dg:apply:${OPEN.id}:${OPEN.makeItFit.id} -->`;
  await run({ commentBody: api.comments[0]!.body });
  expect(api.commits).toEqual([]);
  expect(decodeState(api.comments[0]!.body)!.conflicts[0]!.status).toBe('open');
});
it('never applies an option that is not in the state, or a todo option', async () => {
  const todo = { id: '0123456789ab', title: 'Change the code to fit', edits: [], todo: 'Remove the workflow.' };
  const T: StoredProposal = { ...M, options: [M.options[0]!, todo], recommended: { option: 1, why: 'w' } };
  const { api, run } = setup([T, B], []);
  api.comments[0]!.body += `\n- [x] Apply B <!-- dg:apply:${T.id}:${todo.id} -->\n- [x] Apply C <!-- dg:apply:${B.id}:abcdefabcdef -->`;
  const out = await run({ commentBody: api.comments[0]!.body });
  expect([out.applied, api.commits.length]).toEqual([[], 0]);
});
