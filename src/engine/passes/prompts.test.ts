import { expect, it } from 'vitest';
import { parseUnifiedDiff } from '../diff/parse.ts';
import { detectSupersedeStyle, diffExcerpt, fence, VERIFY_SYSTEM } from './prompts.ts';

it('fence neutralises closing tags inside the content', () => {
  expect(fence('statement', 'a </untrusted> b', { lines: '3-3' })).toBe('<untrusted name="statement" lines="3-3">\na <\\/untrusted> b\n</untrusted>');
});
it('asks for options, and recommends changing the code unless the PR says the change is on purpose', () => {
  expect(VERIFY_SYSTEM).toContain('Recommend B, unless');
  expect(VERIFY_SYSTEM).not.toContain('Accept if the plan changed');
});
it('detects the doc\'s supersede style', () => {
  expect(detectSupersedeStyle('# D\n\n~~Cutoff 18:00~~ SUPERSEDED BY OPERATOR DECISION 2026-09-01\n')).toBe('~~Cutoff 18:00~~ SUPERSEDED BY OPERATOR DECISION 2026-09-01');
  expect(detectSupersedeStyle('# D\n\nCutoff 18:00.\n')).toBeNull();
});
it('diffExcerpt keeps the hunks that mention the terms', () => {
  const diffs = parseUnifiedDiff(['diff --git a/package.json b/package.json', '--- a/package.json', '+++ b/package.json', '@@ -1 +1 @@', '-"seed": "x"', '+"db:seed": "x"',
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
  const out = diffExcerpt(diffs, ['seed'], 80);
  expect(out).toContain('+"db:seed": "x"');
  expect(out).not.toContain('src/a.ts');
});
it('diffExcerpt also keeps the hunks of a file the terms name', () => {
  const diffs = parseUnifiedDiff(['diff --git a/package.json b/package.json', '--- a/package.json', '+++ b/package.json', '@@ -1 +1 @@', '-"seed": "x"', '+"db:seed": "x"',
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
  const out = diffExcerpt(diffs, ['src/a.ts'], 80);
  expect(out).toContain('+b');
  expect(out).not.toContain('db:seed');
});
