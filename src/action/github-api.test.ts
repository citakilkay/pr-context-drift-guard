import { expect, it } from 'vitest';
import { createPrApi, NotFastForwardError } from './github-api.ts';

type Route = [method: string, path: RegExp, status: number, body: unknown];
function fakeGitHub(routes: Route[]) {
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const hit = routes.find(([m, p]) => m === method && p.test(String(url)));
    if (!hit) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(hit[3]), { status: hit[2], headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

it('names the login its token posts under', async () => {
  const gh = fakeGitHub([['POST', /\/graphql$/, 200, { data: { viewer: { login: 'my-app[bot]' } } }]]);
  expect(await createPrApi('t', 'o', 'r', { fetch: gh.fetch }).login()).toBe('my-app[bot]');
});
it('creates a review on the right side, with start_line only for ranges', async () => {
  const gh = fakeGitHub([['POST', /\/pulls\/7\/reviews$/, 200, { id: 99 }]]);
  const api = createPrApi('t', 'o', 'r', { fetch: gh.fetch });
  await api.createReview(7, 'h1', [{ path: 'b.md', startLine: 7, line: 9, body: 'x' }, { path: 'a.md', startLine: 3, line: 3, body: 'y' }]);
  const sent = gh.calls[0]!.body;
  expect(sent).toMatchObject({ commit_id: 'h1', event: 'COMMENT' });
  expect(sent.comments[0]).toEqual({ path: 'b.md', line: 9, side: 'RIGHT', start_line: 7, start_side: 'RIGHT', body: 'x' });
  expect(sent.comments[1]).toEqual({ path: 'a.md', line: 3, side: 'RIGHT', body: 'y' });
});
it('lists the newest inline comments of the pull request, without the outdated ones', async () => {
  // As GitHub sends them (seen 2026-12-23): an outdated comment's line is null.
  const gh = fakeGitHub([['GET', /\/pulls\/7\/comments\?/, 200, [
    { id: 502, path: 'b.md', line: 9, original_line: 9, pull_request_review_id: 99, body: 'x', user: { login: 'github-actions[bot]' } },
    { id: 501, path: 'a.md', line: null, original_line: 3, pull_request_review_id: 98, body: 'y', user: { login: 'github-actions[bot]' } },
    { id: 500, path: 'a.md', line: 4, original_line: 4, pull_request_review_id: 97, body: 'z', user: null }]]]);
  expect(await createPrApi('t', 'o', 'r', { fetch: gh.fetch }).listReviewComments(7)).toEqual([
    { id: 502, body: 'x', userLogin: 'github-actions[bot]' }, { id: 500, body: 'z', userLogin: '' }]);
  expect(gh.calls[0]!.url).toMatch(/sort=created&direction=desc&per_page=100$/);
});
it('maps role_name and treats a missing collaborator as none', async () => {
  const gh = fakeGitHub([['GET', /collaborators\/alice\/permission/, 200, { permission: 'write', role_name: 'maintain' }]]);
  const api = createPrApi('t', 'o', 'r', { fetch: gh.fetch });
  expect(await api.role('alice')).toBe('maintain');
  expect(await api.role('bob')).toBe('none');
});
it('reads files at a ref and returns null when missing', async () => {
  const gh = fakeGitHub([['GET', /contents\/docs%2Fa\.md\?ref=H|contents\/docs\/a\.md\?ref=H/, 200, { type: 'file', encoding: 'base64', size: 3, content: Buffer.from('hi\n').toString('base64') }]]);
  const api = createPrApi('t', 'o', 'r', { fetch: gh.fetch });
  expect(await api.readFile('docs/a.md', 'H')).toBe('hi\n');
  expect(await api.readFile('docs/none.md', 'H')).toBeNull();
});
it('keeps a byte-order mark when reading a file', async () => {
  const gh = fakeGitHub([['GET', /contents\/a\.md\?ref=H/, 200, { type: 'file', encoding: 'base64', size: 6, content: Buffer.from('﻿hi\n').toString('base64') }]]);
  expect(await createPrApi('t', 'o', 'r', { fetch: gh.fetch }).readFile('a.md', 'H')).toBe('﻿hi\n');
});
it('treats a pull request from a deleted fork as a fork', async () => {
  const pull = (headRepo: unknown) => ({ number: 7, title: 'T', body: null, draft: false, base: { sha: 'b', repo: { full_name: 'o/r' } }, head: { sha: 'h', ref: 'f', repo: headRepo } });
  const same = fakeGitHub([['GET', /\/pulls\/7$/, 200, pull({ full_name: 'o/r' })]]);
  expect(await createPrApi('t', 'o', 'r', { fetch: same.fetch }).getPull(7)).toMatchObject({ isFork: false, body: '' });
  const gone = fakeGitHub([['GET', /\/pulls\/7$/, 200, pull(null)]]);
  expect((await createPrApi('t', 'o', 'r', { fetch: gone.fetch }).getPull(7)).isFork).toBe(true);
});
it('creates a completed check run on the head commit', async () => {
  const gh = fakeGitHub([['POST', /\/repos\/o\/r\/check-runs$/, 201, { id: 1 }]]);
  await createPrApi('t', 'o', 'r', { fetch: gh.fetch }).setCheckRun('H', { name: 'Context Drift Guard: conflicts', conclusion: 'failure', title: '1 blocking conflict', summary: 's' });
  expect(gh.calls[0]).toMatchObject({ method: 'POST', body: { name: 'Context Drift Guard: conflicts', head_sha: 'H', status: 'completed', conclusion: 'failure',
    output: { title: '1 blocking conflict', summary: 's' } } });
});
it('commits on top of the parent, keeps file modes, and reports a moved branch', async () => {
  const routes = (refStatus: number, refBody: unknown): Route[] => [
    ['GET', /\/git\/commits\/P$/, 200, { sha: 'P', tree: { sha: 'T' } }],
    ['GET', /\/git\/trees\/T/, 200, { sha: 'T', truncated: false, tree: [{ path: 'docs/a.md', mode: '100755', type: 'blob', sha: 'x' }] }],
    ['POST', /\/git\/blobs$/, 201, { sha: 'B' }],
    ['POST', /\/git\/trees$/, 201, { sha: 'T2' }],
    ['POST', /\/git\/commits$/, 201, { sha: 'C' }],
    ['PATCH', /\/git\/refs\/heads%2Ffeature$|\/git\/refs\/heads\/feature$/, refStatus, refBody],
  ];
  const ok = fakeGitHub(routes(200, { ref: 'refs/heads/feature', object: { sha: 'C' } }));
  expect(await createPrApi('t', 'o', 'r', { fetch: ok.fetch }).commitFiles('feature', 'P', [{ path: 'docs/a.md', text: 'new\n' }], 'm')).toBe('C');
  expect(ok.calls.find((c) => c.url.endsWith('/git/trees') && c.method === 'POST')!.body.tree[0]).toMatchObject({ path: 'docs/a.md', mode: '100755', sha: 'B' });
  const moved = fakeGitHub(routes(422, { message: 'Update is not a fast forward' }));
  await expect(createPrApi('t', 'o', 'r', { fetch: moved.fetch }).commitFiles('feature', 'P', [{ path: 'docs/a.md', text: 'x' }], 'm'))
    .rejects.toBeInstanceOf(NotFastForwardError);
});
