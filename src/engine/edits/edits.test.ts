import { expect, it } from 'vitest';
import { applyEdits, buildEdit, locateEdit } from './edits.ts';
import { splitText } from './text.ts';

const FILE = splitText('# T\n\nRun `npm run seed` first.\nThen `npm start`.\n');

it('buildEdit widens a replacement to whole lines', () => {
  expect(buildEdit('README.md', FILE, { startLine: 3, endLine: 4 }, 'npm run seed', 'npm run db:seed')).toEqual({
    path: 'README.md', startLine: 3, endLine: 3, before: 'Run `npm run seed` first.', after: 'Run `npm run db:seed` first.',
  });
});
it('buildEdit returns null when the text is missing or ambiguous in the range', () => {
  expect(buildEdit('README.md', FILE, { startLine: 3, endLine: 4 }, 'npm run lint', 'x')).toBeNull();
  expect(buildEdit('README.md', FILE, { startLine: 3, endLine: 4 }, 'npm', 'pnpm')).toBeNull();
});
it('applyEdits keeps CRLF, BOM and a missing final newline', () => {
  const out = applyEdits('﻿a\r\nb\r\nc', [{ path: 'x.md', startLine: 2, endLine: 2, before: 'b', after: 'B1\nB2' }]);
  expect(out.text).toBe('﻿a\r\nB1\r\nB2\r\nc');
  expect(out.applied).toHaveLength(1);
});
it('locateEdit finds text whose line count differs from the recorded range', () => {
  // Plan 2 locates an applied suggestion by searching for its `after`, which can be longer than the lines it replaced.
  expect(locateEdit(splitText('a\nB1\nB2\nc\n'), { path: 'x.md', startLine: 2, endLine: 2, before: 'B1\nB2', after: '' })).toEqual({ startLine: 2, endLine: 3 });
});
it('applyEdits leaves an empty file when every line is deleted', () => {
  expect(applyEdits('a\n', [{ path: 'x.md', startLine: 1, endLine: 1, before: 'a', after: '' }]).text).toBe('');
});
it('applyEdits relocates moved text and marks vanished text outdated', () => {
  const out = applyEdits('new\nx\ny\n', [
    { path: 'a.md', startLine: 1, endLine: 1, before: 'x', after: 'X' },
    { path: 'a.md', startLine: 3, endLine: 3, before: 'gone', after: 'G' },
  ]);
  expect(out.text).toBe('new\nX\ny\n');
  expect(out.applied.map((e) => e.startLine)).toEqual([2]);
  expect(out.outdated.map((e) => e.before)).toEqual(['gone']);
});
