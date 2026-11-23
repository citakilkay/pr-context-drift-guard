import { expect, it } from 'vitest';
import { CONFLICT_LABEL_COLUMNS, formatConflictLabels, mergeConflictLabels, parseConflictLabels, type ConflictLabelRow } from './conflict-labels.ts';

const row = (conflict: string, label: ConflictLabelRow['label'] = '', p: Partial<ConflictLabelRow> = {}): ConflictLabelRow => ({ case: 'h-1', conflict,
  tier: 'Overview', higherPath: 'docs/plan/00-OVERVIEW.md', higherLines: '3-3', lowerPath: 'package.json', lowerLines: '4-4',
  reason: 'A "quoted", reason\nline two', recommended: 'make-it-fit', prelabel: 'key-match', label, pickOk: '', notes: '', ...p });

it('round-trips conflict labels with commas, quotes and newlines', () => {
  const csv = formatConflictLabels([row('a'), row('b', 'real', { pickOk: 'yes' })]);
  expect(csv.split('\r\n')[0]).toBe(CONFLICT_LABEL_COLUMNS.join(','));
  expect(CONFLICT_LABEL_COLUMNS).toEqual(['case', 'conflict', 'tier', 'higher_path', 'higher_lines', 'lower_path', 'lower_lines', 'reason', 'recommended',
    'prelabel', 'label', 'pick_ok', 'notes']);
  expect(parseConflictLabels(csv)).toEqual([row('a'), row('b', 'real', { pickOk: 'yes' })]);
});
it('reads a conflict-labels.csv a spreadsheet saved with semicolons, and normalises typed labels', () => {
  const csv = '﻿case;conflict;tier;higher_path;higher_lines;lower_path;lower_lines;reason;recommended;prelabel;label;pick_ok;notes\r\n'
    + 'h-1;a;Overview;docs/plan/00-OVERVIEW.md;3-3;package.json;4-4;"A ""quoted"", reason\nline two";make-it-fit;key-match; Real ;No;\r\n';
  expect(parseConflictLabels(csv)).toEqual([row('a', 'real', { pickOk: 'no' })]);
});
it('refuses a header without case, conflict and label', () => {
  expect(() => parseConflictLabels('id,verdict\r\nx,real\r\n')).toThrow(/conflict-labels\.csv has no case, conflict, label column/);
});
it('round-trips conflict labels and keeps the owner\'s labels on merge', () => {
  expect(mergeConflictLabels([row('a', 'not')], [row('a'), row('c')])).toEqual([row('a', 'not'), row('c')]);
});
