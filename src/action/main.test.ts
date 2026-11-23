import { expect, it } from 'vitest';
import { chooseMode, commentEvent } from './main.ts';

it.each([
  ['pull_request', 'auto', 'analyze'], ['issue_comment', 'auto', 'apply'], ['push', 'auto', null], ['pull_request_target', 'auto', null],
  ['push', 'analyze', 'analyze'], ['issue_comment', 'apply', 'apply'], ['pull_request', 'bogus', null],
])('chooseMode(%s, %s) is %s', (event, input, mode) => expect(chooseMode(event, input)).toBe(mode));
it('reads the comment edit, with the body before it when GitHub sends one', () => {
  const payload = { issue: { number: 7, pull_request: {} }, comment: { id: 1, body: 'new', user: { login: 'github-actions[bot]' } }, sender: { login: 'owner', type: 'User' } };
  expect(commentEvent({ ...payload, changes: { body: { from: 'old' } } })).toEqual({ prNumber: 7, commentId: 1, commentBody: 'new', previousBody: 'old',
    commentAuthor: 'github-actions[bot]', sender: 'owner', senderType: 'User' });
  expect(commentEvent(payload)!.previousBody).toBeNull();
  expect(commentEvent({ ...payload, changes: { body: { from: 42 } } })!.previousBody).toBeNull();
  expect(commentEvent({ ...payload, issue: { number: 7 } })).toBeNull();
});
