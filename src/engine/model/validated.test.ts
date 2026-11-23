import { expect, it } from 'vitest';
import { z } from 'zod';
import { FakeModel } from '../../../test-support/fake-model.ts';
import type { ModelRequest } from '../types.ts';
import { ModelError } from './errors.ts';
import { completeValidated } from './validated.ts';

const REQ: ModelRequest = { purpose: 'verify', model: 'm', effort: 'medium', system: 'S', user: 'U', schema: {}, maxOutputTokens: 100 };
const Answer = z.object({ holds: z.boolean() });
const queue = (xs: unknown[]) => new FakeModel(() => { const x = xs.shift(); if (x instanceof Error) throw x; return x; });

it('returns a valid first answer with one call', async () => {
  const m = queue([{ holds: true }]);
  expect(await completeValidated(m, REQ, Answer)).toEqual({ holds: true });
  expect(m.requests).toHaveLength(1);
});
it('asks once more with the validation errors, and takes the second answer', async () => {
  const m = queue([{ holds: 'yes' }, { holds: false }]);
  expect(await completeValidated(m, REQ, Answer)).toEqual({ holds: false });
  expect(m.requests[1]!.user.startsWith('U\n\nYour previous answer was not valid: holds:')).toBe(true);
  expect(m.requests[1]!.user).toContain('Answer again with one JSON object that matches the schema.');
  expect({ ...m.requests[1]!, user: 'U' }).toEqual(REQ);
});
it('retries once after output that is not JSON', async () => {
  const m = queue([new ModelError('parse', 'the response is not valid JSON'), { holds: true }]);
  expect(await completeValidated(m, REQ, Answer)).toEqual({ holds: true });
  expect(m.requests[1]!.user).toContain('Your previous answer was not valid: the response is not valid JSON. Answer again');
});
it('names the answer itself (root) and lists at most five issues', async () => {
  const root = queue(['nope', { holds: true }]);
  await completeValidated(root, REQ, Answer);
  expect(root.requests[1]!.user).toContain('not valid: (root): ');
  const Seven = z.object({ a: z.boolean(), b: z.boolean(), c: z.boolean(), d: z.boolean(), e: z.boolean(), f: z.boolean(), g: z.boolean() });
  const many = queue([{}, { a: true, b: true, c: true, d: true, e: true, f: true, g: true }]);
  await completeValidated(many, REQ, Seven);
  expect(many.requests[1]!.user).toContain('not valid: a: ');
  expect(many.requests[1]!.user).toContain('; e: ');
  expect(many.requests[1]!.user).not.toContain('; f: ');
});
it('gives up after a second bad answer with an invalid ModelError', async () => {
  const m = queue([{}, {}]);
  await expect(completeValidated(m, REQ, Answer)).rejects.toMatchObject({ kind: 'invalid',
    message: expect.stringContaining('the answer did not match the schema after one retry: holds: ') });
  expect(m.requests).toHaveLength(2);
});
it('never retries API errors, refusals, cut-off answers or the budget', async () => {
  for (const kind of ['api', 'refusal', 'truncated', 'budget'] as const) {
    const m = queue([new ModelError(kind, 'x'), { holds: true }]);
    await expect(completeValidated(m, REQ, Answer)).rejects.toMatchObject({ kind });
    expect(m.requests).toHaveLength(1);
  }
});
