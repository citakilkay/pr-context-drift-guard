import { describe, expect, it } from 'vitest';
import type { FileClass } from '../classify.ts';
import { splitText } from './text.ts';
import { isStatusOnlyChange, validateEdit, type EditPolicy } from './validate.ts';

const living: EditPolicy = { cls: { role: 'context', access: 'living', format: 'markdown', key: false }, prChangedFile: false, agentFile: false };
const FILE = splitText('# T\n\nRun `npm run seed` first.\n');
const fix = { path: 'README.md', startLine: 3, endLine: 3, before: 'Run `npm run seed` first.', after: 'Run `npm run db:seed` first.' };

describe('validateEdit', () => {
  it('accepts a minimal doc edit', () => expect(validateEdit(fix, FILE, living)).toBeNull());
  it('rejects read-only docs, non-surfaces and code files the PR did not change', () => {
    const check = (cls: FileClass, prChangedFile = false) => validateEdit(fix, FILE, { cls, prChangedFile, agentFile: false });
    expect(check({ role: 'context', access: 'read-only', format: 'markdown', key: false })).toBe('read-only');
    expect(check({ role: 'other' })).toBe('not-a-surface');
    expect(check({ role: 'code', lang: 'typescript' })).toBe('not-a-surface');
  });
  it('rejects a stale before and an empty change', () => {
    expect(validateEdit({ ...fix, before: 'Run `npm test` first.' }, FILE, living)).toBe('before-mismatch');
    expect(validateEdit({ ...fix, after: fix.before }, FILE, living)).toBe('no-change');
  });
  it('rejects edits that change task status, and allows edits that keep it', () => {
    const f = splitText('- [ ] Ship it\n| T-1 | ✅ Done |\n');
    expect(validateEdit({ path: 't.md', startLine: 1, endLine: 1, before: '- [ ] Ship it', after: '- [x] Ship it' }, f, living)).toBe('task-status');
    expect(validateEdit({ path: 't.md', startLine: 2, endLine: 2, before: '| T-1 | ✅ Done |', after: '| T-1 | ✅ Done, see ADR-5 |' }, f, living)).toBeNull();
  });
  it('limits any edit to 10 added lines and 4,000 characters', () => {
    expect(validateEdit({ ...fix, after: [fix.before, ...Array<string>(11).fill('x')].join('\n') }, FILE, living)).toBe('too-large');
    expect(validateEdit({ ...fix, after: `Run ${'x'.repeat(4000)}` }, FILE, living)).toBe('too-large');
  });
  it('limits additions to agent files to 3 lines', () => {
    const add = { ...fix, path: 'AGENTS.md', after: [fix.before, 'a', 'b', 'c', 'd'].join('\n') };
    expect(validateEdit(add, FILE, { ...living, agentFile: true })).toBe('too-large');
  });
  it('allows comment-only edits in changed code and rejects code changes', () => {
    const src = splitText('/** Adds two numbers. */\nexport const add = (a: number, b: number) => a + b;\n');
    const code: EditPolicy = { cls: { role: 'code', lang: 'typescript' }, prChangedFile: true, agentFile: false };
    const line1 = { path: 'm.ts', startLine: 1, endLine: 1, before: '/** Adds two numbers. */' };
    expect(validateEdit({ ...line1, after: '/** Adds two numbers and rounds the result. */' }, src, code)).toBeNull();
    expect(validateEdit({ ...line1, after: '/** Adds */ export const x = 1; /* */' }, src, code)).toBe('code-changed');
    expect(validateEdit({ path: 'm.ts', startLine: 2, endLine: 2, before: 'export const add = (a: number, b: number) => a + b;',
      after: 'export const add = (a: number, b: number) => a - b;' }, src, code)).toBe('outside-comment');
  });
});
it('isStatusOnlyChange spots checkbox and status-word edits', () => {
  expect(isStatusOnlyChange(['- [ ] DEC-13 cutoff'], ['- [x] DEC-13 cutoff'])).toBe(true);
  expect(isStatusOnlyChange(['| DEC-13 | In progress |'], ['| DEC-13 | ✅ Delivered |'])).toBe(true);
  expect(isStatusOnlyChange(['Cutoff is 18:00.'], ['Cutoff is 17:00.'])).toBe(false);
});
