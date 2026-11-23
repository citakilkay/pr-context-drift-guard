import { expect, it } from 'vitest';
import { formatLabels, mergeLabels, parseLabels, type LabelRow } from './labels.ts';

const row = (proposal: string, label: LabelRow['label'] = '', p: Partial<LabelRow> = {}): LabelRow => ({ case: 'r-1', proposal, level: 'recommended', path: 'README.md',
  lines: '3-3', title: 'A "quoted", title', reason: 'line one\nline two', options: 0, recommended: '', pickOk: '', prelabel: 'key-match', label, textOk: '', notes: '', ...p });

it('round-trips rows with commas, quotes and newlines', () => {
  expect(parseLabels(formatLabels([row('a'), row('b', 'correct')]))).toEqual([row('a'), row('b', 'correct')]);
});
it('reads a file a spreadsheet saved with semicolons, written before options', () => {
  const csv = '﻿case;proposal;level;path;lines;title;reason;prelabel;label;text_ok;notes\r\nr-1;a;recommended;README.md;3-3;"A ""quoted"", title";"line one\nline two";key-match;Correct;;\r\n';
  expect(parseLabels(csv)).toEqual([row('a', 'correct')]);
});
it('refuses a file whose header lacks the case, proposal and label columns', () => {
  expect(() => parseLabels('id,verdict\r\nx,correct\r\n')).toThrow(/case, proposal, label/);
});
it('keeps existing labels and appends only new proposals', () => {
  expect(mergeLabels([row('a', 'wrong')], [row('a'), row('c')])).toEqual([row('a', 'wrong'), row('c')]);
});
it('keeps the owner\'s pick_ok when rows are merged, and round-trips the new columns', () => {
  const picked = row('a', 'correct', { options: 2, recommended: 'B', pickOk: 'yes' });
  const csv = formatLabels([picked]);
  expect(csv.split('\r\n')[0]).toBe('case,proposal,level,path,lines,title,reason,options,recommended,pick_ok,prelabel,label,text_ok,notes');
  expect(parseLabels(csv)).toEqual([picked]);
  expect(parseLabels(csv.replace(',B,yes,', ',B, No ,'))[0]!.pickOk).toBe('no');
  expect(mergeLabels([{ ...picked, pickOk: 'no' }], [{ ...picked, pickOk: '' }])).toEqual([{ ...picked, pickOk: 'no' }]);
});
