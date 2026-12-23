import { afterEach, beforeEach, expect, it } from 'vitest';
import { FakeModel } from '../../test-support/fake-model.ts';
import { FakePrApi } from '../../test-support/fake-github.ts';
import { createRepo, type RepoFixture } from '../../test-support/git-fixture.ts';
import { GitRepo, ModelError, optionId, type AnalyzeResult, type ModelRequest } from '../engine/index.ts';
import { mergeState, runAnalyze, type AnalyzeRunDeps } from './analyze-run.ts';
import { renderComment } from './render.ts';
import { decodeState, type State, type StoredProposal } from './state.ts';
import { parseTicks } from './ticks.ts';

let fx: RepoFixture;
beforeEach(async () => { fx = await createRepo(); });
afterEach(async () => { await fx.cleanup(); });
const STALE = { holds: false, confidence: 'high', kind: 'stale-reference', consequence: 'wrong-action', title: '`seed` script was renamed',
  reason: 'This PR renames the seed script to db:seed, so this command now fails.', evidence: 'db:seed',
  options: [{ title: 'Use the new script name', replacement: { before: 'npm run seed', after: 'npm run db:seed' }, todo: null }], recommended: null, why: null };
const answer = (req: ModelRequest) => (req.purpose === 'verify' ? STALE : { items: [] });
const BASE = { 'package.json': '{"scripts":{"seed":"node seed.ts"}}\n', 'README.md': '# App\n\nRun `npm run seed` first.\n', 'seed.ts': 'export {};\n' };
const HEAD = { 'package.json': '{"scripts":{"db:seed":"node seed.ts"}}\n' };
const SEED_LINE = 'Run `npm run seed` first.';
/** HEAD, with a README change that puts the outdated line inside the diff. */
const INLINE_HEAD = { ...HEAD, 'README.md': '# App\n\nRun `npm run seed` first.\nMore.\n' };
const summary = () => ({ lines: [] as string[], add(m: string) { this.lines.push(m); }, async write() {} });
const log = { info() {}, warning() {} };
/** A log that keeps its warnings. */
const listening = () => { const warnings: string[] = []; return { warnings, log: { info() {}, warning: (m: string) => { warnings.push(m); } } }; };
const failing = (message = '401 bad key') => new FakeModel(() => { throw new ModelError('api', message); });
const clean = () => new FakeModel((req) => (req.purpose === 'verify' ? { ...STALE, holds: true } : { items: [] }));
async function setup(base: Record<string, string>, head: Record<string, string | null>, pull: Partial<FakePrApi['pull']> = {}) {
  const b = await fx.commit(base, 'base');
  const h = await fx.commit(head, 'head');
  const api = new FakePrApi({ pull: { number: 7, title: 'PR', body: '', draft: false, baseSha: b, headSha: h, headRef: 'feature', isFork: false, ...pull } });
  return { api, base: b, head: h, run: (model: FakeModel | null = new FakeModel(answer), s = summary(), over: Partial<AnalyzeRunDeps> = {}) => runAnalyze({ api,
    repo: new GitRepo(fx.dir), model, prNumber: 7, configPath: '.github/drift-guard.yml', botLogin: 'github-actions[bot]',
    now: new Date('2026-10-19T00:00:00Z'), summary: s, log, defaultModel: 'claude-sonnet-5-5', provider: 'anthropic', ...over }) };
}
/** A pending single-option README item posted inline, as an earlier run stored it. */
const stored = (id: string, before: string, after: string, p: Partial<StoredProposal> = {}): StoredProposal => {
  const edits = [{ path: 'README.md', startLine: 3, endLine: 3, before, after }];
  return { id, level: 'recommended', kind: 'stale-reference', title: `T ${id}`, reason: 'r', cause: `c-${id}`,
    targets: [{ path: 'README.md', startLine: 3, endLine: 3, text: before }], options: [{ id: optionId({ edits, todo: null }), title: 'Fix it', edits, todo: null }],
    recommended: null, status: 'pending', inlineCommentId: 5000, raisedSha: 'old', appliedSha: null, appliedOption: null, resolvedSha: null, ...p };
};
const EMPTY: State = { v: 3, headSha: 'old', omitted: 0, notes: [], proposals: [], conflicts: [], conflictsOmitted: 0, hierarchy: null, configPath: '.github/drift-guard.yml' };
const sticky = (...proposals: StoredProposal[]) => ({ id: 1, userLogin: 'github-actions[bot]', body: renderComment({ ...EMPTY, proposals }) });
const CTX = (p: Partial<Parameters<typeof mergeState>[2]> = {}): Parameters<typeof mergeState>[2] => ({ headSha: 'h1', extraNotes: [], maxProposals: 10,
  changed: new Map(), maxConflicts: 5, configPath: '.github/drift-guard.yml', conflictsChanged: new Map(), ...p });
/** The body with the box for `key` ticked. */
const tick = (body: string, key: string) => body.split('\n').map((l) => (l.endsWith(`<!-- dg:${key} -->`) ? l.replace('- [ ]', '- [x]') : l)).join('\n');
const pendingOf = (api: FakePrApi) => decodeState(api.comments[0]!.body)!.proposals.filter((p) => p.status === 'pending');
/** Run 1 raises the README item, in the sticky comment. */
async function raised() {
  const s = await setup(BASE, HEAD);
  await s.run();
  return { ...s, item: decodeState(s.api.comments[0]!.body)!.proposals[0]! };
}

it('creates one sticky comment listing the proposals', async () => {
  const { api, run } = await setup(BASE, HEAD);
  expect(await run()).toMatchObject({ posted: 'created', pending: 1, inline: 0 });
  expect(api.comments).toHaveLength(1);
  expect(api.comments[0]!.body).toContain('## Context Drift Guard: 1 proposal');
});
it('posts nothing when nothing is found and no comment exists', async () => {
  const { api, run } = await setup({ 'README.md': '# A\n' }, { 'README.md': '# A\n\nMore.\n' });
  expect((await run()).posted).toBe('none');
  expect(api.comments).toEqual([]);
});
it('updates an existing comment to say nothing is open', async () => {
  const { api, run } = await setup({ 'README.md': '# A\n' }, { 'README.md': '# A\n\nMore.\n' });
  api.comments.push({ id: 1, userLogin: 'github-actions[bot]', body: renderComment(EMPTY) });
  expect((await run()).posted).toBe('updated');
  expect(api.comments[0]!.body).toContain('no open items');
});
it('posts an inline suggestion for an edit inside the diff and points to it', async () => {
  const { api, run } = await setup(BASE, { ...HEAD, 'README.md': '# App\n\nRun `npm run seed` first.\nMore.\n' });
  expect((await run()).inline).toBe(1);
  expect(api.reviews[0]!.comments[0]).toMatchObject({ path: 'README.md', startLine: 3, line: 3 });
  expect(api.comments[0]!.body).toContain('Also posted inline');
});
it('falls back to the checklist when GitHub rejects the review', async () => {
  const { api, run } = await setup(BASE, { ...HEAD, 'README.md': '# App\n\nRun `npm run seed` first.\nMore.\n' });
  api.failReviewWith = 422;
  expect((await run()).inline).toBe(0);
  expect(api.comments[0]!.body).toMatch(/- \[ \] Accept <!-- dg:apply:[0-9a-f]{12}:[0-9a-f]{12} -->/);
  expect(api.comments[0]!.body).toContain('Inline suggestions could not be posted');
});
it('posts an inline suggestion once, however many runs follow', async () => {
  const { api, run } = await setup(BASE, INLINE_HEAD);
  for (let i = 0; i < 3; i++) await run();
  expect(api.reviews).toHaveLength(1);
  expect(pendingOf(api).map((p) => p.inlineCommentId)).toEqual([api.reviewComments[0]!.id]);
  expect(api.comments[0]!.body).not.toContain('could not be posted');
});
it('takes over an inline suggestion GitHub did not list right after it was posted', async () => {
  const { api, run } = await setup(BASE, INLINE_HEAD);
  api.lagReviewComments = 1;
  await run();
  expect(pendingOf(api).map((p) => p.inlineCommentId)).toEqual([null]);   // in the checklist as well, this once
  expect(api.comments[0]!.body).not.toContain('could not be posted');
  await run();
  expect(pendingOf(api).map((p) => p.inlineCommentId)).toEqual([api.reviewComments[0]!.id]);
  expect(api.reviews).toHaveLength(1);
});
it('never takes over a comment someone else wrote', async () => {
  const { api, run } = await setup(BASE, INLINE_HEAD);
  await run();
  const copy = { id: 9, userLogin: 'someone', body: api.reviewComments[0]!.body };
  api.comments = [];
  api.reviewComments = [copy];
  await run();
  expect(api.reviews).toHaveLength(2);
  expect(pendingOf(api).map((p) => p.inlineCommentId)).not.toEqual([9]);
});
it('rejects an inline suggestion whose thread was resolved, and never posts it again', async () => {
  const { api, run } = await setup(BASE, INLINE_HEAD);
  await run();
  api.threads = [{ resolved: true, commentIds: [api.reviewComments[0]!.id] }];
  await run();
  await run();
  expect(api.comments[0]!.body).toContain('Rejected (1)');
  expect(api.reviews).toHaveLength(1);
});
it('keeps to one comment when its token posts under another login', async () => {
  const { api, run } = await setup(BASE, HEAD);
  api.botLogin = 'my-app[bot]';
  for (let i = 0; i < 2; i++) await run(undefined, undefined, { botLogin: await api.login() });
  expect(api.comments).toHaveLength(1);
});
it('keeps a ticked box and does not re-propose rejected items on the next run', async () => {
  const { api, run, item } = await raised();
  const key = `apply:${item.id}:${item.options[0]!.id}`;
  api.comments[0]!.body = tick(api.comments[0]!.body, key);
  await run();
  expect(api.comments[0]!.body).toContain(`- [x] Accept <!-- dg:${key} -->`);
  const s = decodeState(api.comments[0]!.body)!;
  api.comments[0]!.body = renderComment({ ...s, proposals: s.proposals.map((p) => ({ ...p, status: 'rejected' as const })) });
  expect((await run()).pending).toBe(0);
  expect(api.comments[0]!.body).toContain('Rejected (1)');
});
it('never marks an inline suggestion applied from a match somewhere else', async () => {
  // A deletion's `after` is empty. The line it would delete is still there, moved up, and a blank line now sits at line 3.
  const deletion = await setup(BASE, { ...HEAD, 'README.md': '# App\nRun `npm run seed` first.\n\nMore.\n' });
  deletion.api.comments.push(sticky(stored('aaaaaaaaaaaa', SEED_LINE, '')));
  await deletion.run(new FakeModel(() => ({ items: [] })));
  expect(deletion.api.comments[0]!.body).not.toContain('applied with a suggestion commit');
  // A short `after` that also occurs on another line.
  const short = await setup({ ...BASE, 'README.md': '# App\n\n```sh\nnpm test\n```\n\n```bash\nls\n```\n' }, HEAD);
  short.api.comments.push(sticky(stored('bbbbbbbbbbbb', '```sh', '```bash')));
  await short.run(new FakeModel(() => ({ items: [] })));
  expect(short.api.comments[0]!.body).not.toContain('applied with a suggestion commit');
});
it('marks a committed inline suggestion applied and a resolved one rejected', async () => {
  const committed = await setup(BASE, { ...HEAD, 'README.md': '# App\n\nRun `npm run db:seed` first.\n' });
  committed.api.comments.push(sticky(stored('aaaaaaaaaaaa', SEED_LINE, 'Run `npm run db:seed` first.')));
  await committed.run();
  expect(committed.api.comments[0]!.body).toContain('applied with a suggestion commit');
  const resolved = await setup(BASE, HEAD);
  resolved.api.threads.push({ resolved: true, commentIds: [5000] });
  resolved.api.comments.push(sticky(stored('bbbbbbbbbbbb', SEED_LINE, 'Run `npm run db:seed` first.')));
  await resolved.run();
  expect(resolved.api.comments[0]!.body).toContain('Rejected (1)');
});
it('skips fork PRs and drafts without writing to GitHub', async () => {
  const fork = await setup(BASE, HEAD, { isFork: true });
  const s = summary();
  expect((await fork.run(undefined, s)).skipped).toBe('fork');
  expect(fork.api.comments).toEqual([]);
  expect(s.lines.join('\n')).toContain('forks are not supported');
  const draft = await setup(BASE, HEAD, { draft: true });
  expect((await draft.run()).skipped).toBe('draft');
});
it('names the provider and the models in the job summary', async () => {
  const { run } = await setup({ ...BASE, '.github/drift-guard.yml': 'model:\n  verify: gpt-6.1-sol\n' }, HEAD);
  const s = summary();
  await run(new FakeModel(answer), s, { provider: 'openai', defaultModel: 'gpt-6-luna' });
  expect(s.lines.join('\n')).toContain('Provider openai; models: verify gpt-6.1-sol, missing context gpt-6-luna, conflicts gpt-6-luna.');
});
it('asks for the api-key input when there is no key', async () => {
  const { api, run } = await setup(BASE, HEAD);
  const s = summary();
  const l = listening();
  expect((await run(null, s, { log: l.log })).skipped).toBe('no-key');
  expect(s.lines.join('\n')).toContain('No model key: set the api-key input.');
  expect(l.warnings).toEqual(['Context Drift Guard: this PR was not checked. No model key: set the api-key input.']);
  expect(api.comments).toEqual([]);   // Dependabot's runs never get the key
});
it("asks the model with the run's default model when the config names none", async () => {
  const { run } = await setup(BASE, HEAD);
  const model = new FakeModel(answer);
  await run(model, summary(), { defaultModel: 'm-run' });
  expect(new Set(model.requests.map((r) => r.model))).toEqual(new Set(['m-run']));
});
it('says on the PR, in the log and in the summary when the model fails, until a run works', async () => {
  const { api, run } = await setup(BASE, HEAD);
  const s = summary();
  const l = listening();
  expect((await run(failing(), s, { log: l.log })).posted).toBe('created');
  expect(api.comments[0]!.body).toContain('## Context Drift Guard: not checked');
  expect(s.lines.join('\n')).toContain('Model error: 401 bad key');
  expect(l.warnings).toEqual(['Context Drift Guard: this PR was not checked. 401 bad key']);
  await run(clean());
  expect(api.comments).toHaveLength(1);
  expect(api.comments[0]!.body).toContain('Nothing in this PR leaves the context out of date.');
});
it('never calls a PR clean when a later run fails', async () => {
  const { api, run } = await raised();
  api.pull.headSha = await fx.commit({ 'README.md': '# App\n\nRun `npm run db:seed` first.\n', 'docs/setup.md': '# Setup\n\nRun `npm run seed` there.\n' }, 'fix one, add another');
  await run(failing());
  expect(api.comments[0]!.body).toContain('**This PR was not checked at');
  expect(api.comments[0]!.body).not.toContain('Nothing in this PR');
});
it('keeps the open items when a later run fails, and says they are older', async () => {
  const { api, run } = await raised();
  await run(failing());
  expect(pendingOf(api)).toHaveLength(1);
  expect(api.comments[0]!.body).toContain('The items below are from an earlier run.');
});
it('only warns when some checks fail and nothing is found', async () => {
  const { api, run } = await setup(BASE, HEAD);
  const l = listening();
  const some = new FakeModel((req) => { if (req.purpose !== 'verify') throw new ModelError('api', '529 overloaded'); return { ...STALE, holds: true }; });
  expect((await run(some, undefined, { log: l.log })).posted).toBe('none');
  expect(l.warnings).toEqual(['Context Drift Guard: 1 check(s) got no usable answer from the model. 529 overloaded']);
  expect(api.comments).toEqual([]);
});

it('moves an item fixed by hand to Resolved, naming the commit', async () => {
  const { api, run } = await raised();
  const fix = await fx.commit({ 'README.md': '# App\n\nRun `npm run db:seed` first.\n' }, 'fix by hand');
  api.pull.headSha = fix;
  await run();
  expect(api.comments[0]!.body).toContain('<summary>Resolved (1)</summary>');
  expect(api.comments[0]!.body).toContain(`resolved by ${fix.slice(0, 7)}`);
});
it('keeps an item pending when the model answers differently with nothing changed', async () => {
  const { api, run } = await raised();
  await run(new FakeModel((req) => (req.purpose === 'verify' ? { ...STALE, holds: true } : { items: [] })));
  expect(pendingOf(api)).toHaveLength(1);
  expect(api.comments[0]!.body).not.toContain('Resolved');
});
it('keeps an item pending when its statement is over the check limit', async () => {
  const { api, run } = await raised();
  await run(undefined, undefined, { limits: { maxClaimChecks: 0 } });
  expect(pendingOf(api)).toHaveLength(1);
  expect(api.comments[0]!.body).not.toContain('Resolved');
});
it('resolves an item whose cause is gone', async () => {
  const { api, run } = await raised();
  api.pull.headSha = await fx.commit({ 'package.json': '{"scripts":{"seed":"node seed.ts"}}\n' }, 'restore seed');
  await run();
  expect(api.comments[0]!.body).toContain('no longer needed');
});
it('lets a fresh item with the same cause replace the old one', async () => {
  const { api, run } = await raised();
  // A code span, so the shortlist finds the command here too (plain prose is never matched).
  api.pull.headSha = await fx.commit({ 'docs/setup.md': '# Setup\n\nRun `npm run seed` there.\n' }, 'more docs');
  await run();
  const pending = pendingOf(api);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.targets.map((t) => t.path)).toEqual(['README.md', 'docs/setup.md']);
  expect(api.comments[0]!.body).not.toContain('Resolved');
});
it('keeps a tick only while its option stays the same', async () => {
  const { api, run, item } = await raised();
  api.comments[0]!.body = tick(api.comments[0]!.body, `apply:${item.id}:${item.options[0]!.id}`);
  const reworded = (req: ModelRequest) => (req.purpose === 'verify'
    ? { ...STALE, options: [{ ...STALE.options[0]!, replacement: { before: 'npm run seed', after: 'npm run db:seed -- --reset' } }] } : { items: [] });
  await run(new FakeModel(reworded));
  const now = decodeState(api.comments[0]!.body)!.proposals[0]!;
  expect([now.id === item.id, now.options[0]!.id === item.options[0]!.id]).toEqual([true, false]);
  expect(parseTicks(api.comments[0]!.body)).toEqual(new Set());
});
it('posts only single-option items inline', async () => {
  const { api, run } = await setup(BASE, { ...HEAD, 'README.md': '# App\n\nRun `npm run seed` first.\nMore.\n' });
  const two = (req: ModelRequest) => (req.purpose === 'verify' ? { ...STALE, kind: 'stale-claim', recommended: 'B', why: 'The seed step is gone.',
    options: [STALE.options[0], { title: 'Delete it', replacement: { before: SEED_LINE, after: '' }, todo: null }] } : { items: [] });
  expect((await run(new FakeModel(two))).inline).toBe(0);
  expect(api.reviews).toEqual([]);
  expect(api.comments[0]!.body).toContain('- [ ] Apply B');
});
it('resolves nothing when the analysis fails', async () => {
  const { api, run } = await raised();
  api.pull.baseSha = 'f'.repeat(40); // not in the repo: the diff fails, so analyze() returns causes: null
  await run();
  expect(api.comments[0]!.body).toContain('Analysis failed');
  expect(pendingOf(api)).toHaveLength(1);
});

it('resolves an inline item whose text was changed by hand, naming the commit', async () => {
  const { api, base, head, run } = await setup(BASE, { ...HEAD, 'README.md': '# App\n\nRun `make seed` first.\n' });
  api.comments.push(sticky(stored('aaaaaaaaaaaa', SEED_LINE, 'Run `npm run db:seed` first.', { raisedSha: base })));
  api.threads.push({ resolved: true, commentIds: [5000] }); // the hand-made change counts first
  await run(new FakeModel(() => ({ items: [] })));
  expect(api.comments[0]!.body).toContain('<summary>Resolved (1)</summary>');
  expect(api.comments[0]!.body).toContain(`resolved by ${head.slice(0, 7)}`);
  expect(api.comments[0]!.body).not.toContain('Rejected');
});
it('posts a reworded inline item again rather than keep the old suggestion', async () => {
  const { api, run } = await setup(BASE, { ...HEAD, 'README.md': '# App\n\nRun `npm run seed` first.\nMore.\n' });
  await run();
  const reworded = (req: ModelRequest) => (req.purpose === 'verify'
    ? { ...STALE, options: [{ ...STALE.options[0]!, replacement: { before: 'npm run seed', after: 'npm run db:seed -- --reset' } }] } : { items: [] });
  await run(new FakeModel(reworded));
  expect(api.reviews).toHaveLength(2);
});
it('drops carried items first when pending items pass the cap', () => {
  const carried = stored('aaaaaaaaaaaa', SEED_LINE, 'x', { inlineCommentId: null, cause: 'removed-script:seed' });
  const fresh = stored('bbbbbbbbbbbb', 'Other line.', 'y', { inlineCommentId: null, cause: 'touched:other', targets: [{ path: 'docs/a.md', startLine: 1, endLine: 1, text: 'Other line.' }] });
  const result = { proposals: [fresh], omitted: 0, notes: [], causes: ['removed-script:seed', 'touched:other'], conflicts: [], conflictsOmitted: 0 } as unknown as AnalyzeResult;
  const s = mergeState({ ...EMPTY, headSha: 'h0', proposals: [carried] }, result, CTX({ headSha: 'h1', maxProposals: 1 }));
  expect(s.proposals.map((p) => [p.id, p.status])).toEqual([['bbbbbbbbbbbb', 'pending']]);
  expect(s.omitted).toBe(1);
});
it('resolves an item fixed by hand when the commit it was raised at is gone', async () => {
  const { api, run } = await raised();
  const s = decodeState(api.comments[0]!.body)!;
  api.comments[0]!.body = renderComment({ ...s, proposals: s.proposals.map((p) => ({ ...p, raisedSha: 'f'.repeat(40) })) });
  api.pull.headSha = await fx.commit({ 'README.md': '# App\n\nRun `npm run db:seed` first.\n' }, 'fix by hand');
  expect((await run()).skipped).toBeNull();
  expect(api.comments[0]!.body).toContain('<summary>Resolved (1)</summary>');
  expect(api.comments[0]!.body).toContain('no longer needed');
});

// Final review fixes.
const SHORT = { ...BASE, 'README.md': '# App\n\n- `npm run seed`\n' };
const MOVED = { 'README.md': '# App\n\nIntro.\n\n- `npm run seed`\n' };
it('keeps an item pending when its short line only moved', async () => {
  const { api, run } = await setup(SHORT, HEAD);
  await run();
  api.pull.headSha = await fx.commit(MOVED, 'add an intro');
  await run(undefined, undefined, { limits: { maxClaimChecks: 0 } });
  expect(pendingOf(api)).toHaveLength(1);
  expect(api.comments[0]!.body).not.toContain('Resolved');
});
it('never posts a carried item inline at lines whose text has moved', async () => {
  const { api, run } = await setup(SHORT, HEAD);
  await run();
  api.pull.headSha = await fx.commit(MOVED, 'add an intro');
  await run(undefined, undefined, { limits: { maxClaimChecks: 0 } });
  expect(api.reviews).toEqual([]);
});
it('keeps a grouped item pending while one of its statements is still there', async () => {
  const { api, run } = await setup({ ...BASE, 'docs/setup.md': '# Setup\n\nRun `npm run seed` there.\n' }, HEAD);
  await run();
  expect(pendingOf(api)[0]!.targets).toHaveLength(2);
  api.pull.headSha = await fx.commit({ 'README.md': '# App\n\nRun `npm run db:seed` first.\n' }, 'fix the README by hand');
  await run(undefined, undefined, { limits: { maxClaimChecks: 0 } });
  expect(pendingOf(api)).toHaveLength(1);
  expect(api.comments[0]!.body).not.toContain('Resolved');
});
it('keeps an item pending when another proposal with the same cause is fresh', async () => {
  const { api, run } = await setup({ ...BASE, 'docs/setup.md': '# Setup\n\nRun `npm run seed` there.\n' }, HEAD);
  const answers = (readmeHolds: boolean) => new FakeModel((req) => {
    if (req.purpose !== 'verify') return { items: [] };
    if (!req.user.includes('README.md')) return STALE;
    return readmeHolds ? { ...STALE, holds: true } : { ...STALE, kind: 'stale-claim', recommended: 'B', why: 'The seed step is gone.',
      options: [STALE.options[0], { title: 'Delete it', replacement: { before: SEED_LINE, after: '' }, todo: null }] };
  });
  await run(answers(false));
  expect(pendingOf(api)).toHaveLength(2);
  await run(answers(true));
  expect(pendingOf(api).map((p) => p.targets[0]!.path).sort()).toEqual(['README.md', 'docs/setup.md']);
});
// Conflicts (§3.5, §4.4, §5.3, §5.4, §6.10).
const CFG_YAML = 'hierarchy:\n  - tier: Concept\n    paths: ["docs/CONCEPT.md"]\n  - tier: Overview\n    paths: ["docs/plan/00-OVERVIEW.md"]\n    block: true\n';
const PKG = (deps: string) => `{\n  "name": "app",\n  "dependencies": {\n${deps}    "typeorm": "^0.4.0"\n  }\n}\n`;
const PRISMA_LINE = '    "@prisma/client": "^7.0.0",\n';
const H_BASE = { '.github/drift-guard.yml': CFG_YAML, 'docs/CONCEPT.md': '# Concept\n\nThe bot trades weather markets.\n',
  'docs/plan/00-OVERVIEW.md': '# Overview\n\nORM: TypeORM. Not Prisma.\n', 'package.json': PKG('') };
const CONSISTENT = { verdict: 'consistent', confidence: 'high', higherQuote: '', lowerQuote: '', title: '', reason: '', makeItFit: { replacement: null, todo: '' },
  planChanged: null, recommended: null, why: null, detailFix: null, detailKind: null };
const CONTRA = { ...CONSISTENT, verdict: 'contradicts', higherQuote: 'ORM: TypeORM. Not Prisma.', lowerQuote: '"@prisma/client": "^7.0.0",',
  title: 'Prisma', reason: 'This PR adds @prisma/client, but the Overview locks TypeORM.', makeItFit: { replacement: null, todo: 'Remove @prisma/client.' },
  planChanged: { before: 'ORM: TypeORM. Not Prisma.', after: '~~ORM: TypeORM. Not Prisma.~~ ORM: Prisma.' }, recommended: 'make-it-fit', why: 'No stated change of plan.' };
const tiered = (tier: unknown) => new FakeModel((req) => (req.purpose === 'tier-check' ? tier : req.purpose === 'verify' ? { ...STALE, holds: true } : { items: [] }));
const conflictsOf = (api: FakePrApi) => decodeState(api.comments[0]!.body)!.conflicts;

it('reads the hierarchy from the base branch config and the rest from the head', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE), '.github/drift-guard.yml': 'hierarchy: none\nmax-proposals: 3\n' });
  await run(tiered(CONTRA));
  expect(conflictsOf(api)).toEqual([expect.objectContaining({ tier: 'Overview', status: 'open' })]);
  expect(api.comments[0]!.body).toContain('**The hierarchy config changes in this PR.**');
  expect(api.comments[0]!.body).toContain('Hierarchy, from `.github/drift-guard.yml`: Concept → Overview → code');
});
it('keeps a conflict open, or dismissed, while its quotes are unchanged', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  await run(tiered(CONTRA));
  const [raised] = conflictsOf(api);
  await run(tiered(CONSISTENT));   // the model answers differently with nothing changed
  expect(conflictsOf(api)).toEqual([expect.objectContaining({ id: raised!.id, status: 'open', raisedSha: raised!.raisedSha })]);
  const s = decodeState(api.comments[0]!.body)!;
  api.comments[0]!.body = renderComment({ ...s, conflicts: s.conflicts.map((c) => ({ ...c, status: 'dismissed' as const })) });
  await run(tiered(CONTRA));
  expect(conflictsOf(api).map((c) => [c.id, c.status])).toEqual([[raised!.id, 'dismissed']]);
  expect(api.comments[0]!.body).not.toContain('### Conflicts');
});
it('resolves a conflict when a quoted text changed, naming the commit', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  await run(tiered(CONTRA));
  const fix = await fx.commit({ 'package.json': PKG('') }, 'drop prisma');
  api.pull.headSha = fix;
  await run(tiered(CONSISTENT));
  expect(conflictsOf(api)).toEqual([expect.objectContaining({ status: 'resolved', resolvedSha: fix })]);
  expect(api.comments[0]!.body).toContain(`Conflict with the Overview: resolved by ${fix.slice(0, 7)}`);
});
it('keeps a conflict open when its quoted line only moved', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  await run(tiered(CONTRA));
  api.pull.headSha = await fx.commit({ 'package.json': `{\n  "private": true,\n${PKG(PRISMA_LINE).slice(2)}` }, 'move the line');
  await run(tiered(CONSISTENT), undefined, { limits: { maxConflictChecks: 0 } });
  expect(conflictsOf(api).map((c) => c.status)).toEqual(['open']);
});
const TOP_BASE = { '.github/drift-guard.yml': 'hierarchy:\n  - tier: Concept\n    paths: ["docs/CONCEPT.md"]\n  - tier: Overview\n    paths: ["docs/OVERVIEW.md"]\n',
  'docs/CONCEPT.md': '# Concept\n\nStorage: no `prisma`, ever.\n', 'docs/OVERVIEW.md': '# Overview\n\nWeather only.\n', 'docs/guide.md': '# Guide\n\nRead the code.\n' };
const GUIDE_HEAD = { 'docs/guide.md': '# Guide\n\nRead the code.\nWe store data with `prisma`.\n' };
const FIT = { ...CONTRA, higherQuote: 'Storage: no `prisma`, ever.', lowerQuote: 'We store data with `prisma`.', planChanged: null, recommended: null, why: null,
  reason: 'This PR stores data with prisma, but the Concept rules it out.', makeItFit: { replacement: { before: 'with `prisma`', after: 'in plain files' }, todo: 'Drop prisma.' } };
it('posts a conflict inline when its single option is a make-it-fit edit inside the diff', async () => {
  const { api, run } = await setup(TOP_BASE, GUIDE_HEAD);
  const out = await run(tiered(FIT));
  expect(out.inline).toBe(1);
  expect(api.reviews[0]!.comments[0]).toMatchObject({ path: 'docs/guide.md', startLine: 4, line: 4 });
  const body = api.reviews[0]!.comments[0]!.body;
  expect(body).toContain('**Conflict with the Concept:** This PR stores data with prisma, but the Concept rules it out.');
  expect(body).toContain('```suggestion\nWe store data in plain files.\n```');
  expect(body).toContain(`<!-- dg:inline:${conflictsOf(api)[0]!.id} -->`);
  expect(api.comments[0]!.body).toContain('Also posted inline: `docs/guide.md` (conflict with the Concept).');
});
it('dismisses an inline conflict whose thread was resolved', async () => {
  const { api, run } = await setup(TOP_BASE, GUIDE_HEAD);
  await run(tiered(FIT));
  api.threads = [{ resolved: true, commentIds: [conflictsOf(api)[0]!.inlineCommentId!] }];
  await run(tiered(FIT));
  expect(conflictsOf(api).map((c) => c.status)).toEqual(['dismissed']);
  expect(api.reviews).toHaveLength(1);
});
it('shows and checks a blocking conflict once the one ahead of it under the cap is dismissed', async () => {
  const base = { ...H_BASE, '.github/drift-guard.yml': `${CFG_YAML}max-conflicts: 1\n`, 'docs/CONCEPT.md': '# Concept\n\nStorage never uses Prisma.\n' };
  const { api, run } = await setup(base, { 'package.json': PKG(PRISMA_LINE) });
  const model = () => new FakeModel((req) => {
    if (req.purpose !== 'tier-check') return req.purpose === 'verify' ? { ...STALE, holds: true } : { items: [] };
    if (req.user.includes('Storage never uses Prisma.')) return { ...CONTRA, higherQuote: 'Storage never uses Prisma.', planChanged: null, recommended: null, why: null };
    return req.user.includes('ORM: TypeORM. Not Prisma.') ? CONTRA : CONSISTENT;
  });
  await run(model());
  expect(conflictsOf(api).map((c) => [c.tier, c.status])).toEqual([['Concept', 'open']]);
  const s = decodeState(api.comments[0]!.body)!;
  api.comments[0]!.body = renderComment({ ...s, conflicts: s.conflicts.map((c) => ({ ...c, status: 'dismissed' as const })) });
  await run(model());
  expect(conflictsOf(api).map((c) => [c.tier, c.status])).toEqual([['Overview', 'open'], ['Concept', 'dismissed']]);
  expect(api.checkRuns.at(-1)).toMatchObject({ conclusion: 'failure' });
});
it('sets the conflicts check when a tier blocks', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  await run(tiered(CONTRA));
  expect(api.checkRuns).toEqual([expect.objectContaining({ headSha: api.pull.headSha, name: 'Context Drift Guard: conflicts', conclusion: 'failure' })]);
});
it('leaves the conflicts check neutral when nothing was checked, unless a conflict is still open', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  await run(failing());
  expect(api.checkRuns.at(-1)).toMatchObject({ conclusion: 'neutral', title: 'Not checked' });
  await run(tiered(CONTRA));
  await run(failing());
  expect(api.checkRuns.at(-1)).toMatchObject({ conclusion: 'failure' });
});
it('sets no conflicts check for an inferred hierarchy', async () => {
  const { '.github/drift-guard.yml': _, ...inferred } = H_BASE;
  const { api, run } = await setup(inferred, { 'package.json': PKG(PRISMA_LINE) });
  await run(tiered(CONTRA));
  expect(decodeState(api.comments[0]!.body)!.hierarchy).toMatchObject({ source: 'inferred', blockingTiers: [] });
  expect(conflictsOf(api)).toHaveLength(1);
  expect(api.checkRuns).toEqual([]);
});
it('turns a missing checks permission into a note', async () => {
  const { api, run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  api.failCheckRunsWith = 403;
  expect((await run(tiered(CONTRA))).skipped).toBeNull();
  expect(api.comments[0]!.body).toContain('Blocking needs the checks: write permission in the workflow.');
});
it('writes the hierarchy and its source to the job summary every time', async () => {
  const { run } = await setup(H_BASE, { 'package.json': PKG(PRISMA_LINE) });
  const s = summary();
  await run(tiered(CONTRA), s);
  expect(s.lines.join('\n')).toContain('Hierarchy (config): Concept → Overview → code');
  expect(s.lines.join('\n')).toContain('| 1 | 0 | 0 | 0 |');   // conflicts, then the levels
});
it('says in the job summary when there is no hierarchy', async () => {
  const { run } = await setup(BASE, HEAD);
  const s = summary();
  await run(undefined, s);
  expect(s.lines.join('\n')).toContain('Hierarchy: none');
});
it('keeps a comment item pending when lines above its code shift', async () => {
  const code = (body: string, top = '') => ({ 'src/a.ts': `${top}/** Adds one. */\nexport function inc(n: number) {\n  return ${body};\n}\n` });
  const { api, run } = await setup(code('n + 1'), code('n + 2'));
  const comment = new FakeModel((req) => (req.purpose === 'verify'
    ? { ...STALE, kind: 'stale-comment', options: [{ title: 'Fix it', replacement: { before: 'Adds one.', after: 'Adds two.' }, todo: null }] } : { items: [] }));
  await run(comment);
  expect(pendingOf(api)).toHaveLength(1);
  api.pull.headSha = await fx.commit(code('n + 2', "import { x } from './x.ts';\n"), 'add an import');
  await run(comment, undefined, { limits: { maxClaimChecks: 0 } });
  expect(pendingOf(api)).toHaveLength(1);
  expect(api.comments[0]!.body).not.toContain('Resolved');
});
