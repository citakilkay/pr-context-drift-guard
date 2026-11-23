import { expect, it } from 'vitest';
import { parseUnifiedDiff } from '../engine/index.ts';
import { inlineEligible } from './inline.ts';

const diffs = parseUnifiedDiff(['diff --git a/README.md b/README.md', '--- a/README.md', '+++ b/README.md', '@@ -10,0 +11,2 @@', '+a', '+b'].join('\n'));
const edit = (path: string, s: number, e: number) => ({ path, startLine: s, endLine: e, before: '', after: '' });
it('allows suggestions only inside one hunk of a changed file', () => {
  expect(inlineEligible(edit('README.md', 11, 12), diffs)).toBe(true);
  expect(inlineEligible(edit('README.md', 10, 12), diffs)).toBe(false);
  expect(inlineEligible(edit('AGENTS.md', 11, 11), diffs)).toBe(false);
});
