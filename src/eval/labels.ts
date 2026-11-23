import type { Level } from '../engine/index.ts';
import { formatCsv, readRecords } from './csv.ts';

/** `options` is the item's option count; `recommended` its recommended option's letter; `pickOk` the owner's verdict on that pick. */
export interface LabelRow { case: string; proposal: string; level: Level; path: string; lines: string; title: string; reason: string;
  options: number; recommended: '' | 'A' | 'B' | 'C'; pickOk: '' | 'yes' | 'no';
  prelabel: 'key-match' | 'no-key'; label: '' | 'correct' | 'wrong' | 'noise'; textOk: '' | 'yes' | 'no'; notes: string }
export const LABEL_COLUMNS = ['case', 'proposal', 'level', 'path', 'lines', 'title', 'reason', 'options', 'recommended', 'pick_ok', 'prelabel', 'label', 'text_ok', 'notes'];

const FIELDS: Array<keyof LabelRow> = ['case', 'proposal', 'level', 'path', 'lines', 'title', 'reason', 'options', 'recommended', 'pickOk', 'prelabel', 'label', 'textOk', 'notes'];
const LABELS = new Set(['correct', 'wrong', 'noise']);
const YES_NO = new Set(['yes', 'no']);
const LETTERS = new Set(['A', 'B', 'C']);
// The option columns came with milestone 7: a file written before them, such as the early probe's, still reads.
const REQUIRED = ['case', 'proposal', 'label'];

/** RFC 4180: a header row, then one CRLF-terminated record per row; fields with commas, quotes or line breaks are quoted. */
export function formatLabels(rows: LabelRow[]): string {
  return formatCsv(LABEL_COLUMNS, rows.map((r) => FIELDS.map((f) => String(r[f]))));
}

/**
 * Label rows from labels.csv, matched to columns by header name. Labels the owner typed are normalised (case, spaces).
 * Throws when the header lacks a key column: read as blank rows, the owner's labels would be written over (D-21).
 */
export function parseLabels(csv: string): LabelRow[] {
  return readRecords(csv, 'labels.csv', REQUIRED, LABEL_COLUMNS).map((get) => {
    const label = get('label').trim().toLowerCase();
    const textOk = get('text_ok').trim().toLowerCase();
    const options = Number.parseInt(get('options'), 10);
    const recommended = get('recommended').trim().toUpperCase();
    const pickOk = get('pick_ok').trim().toLowerCase();
    return {
      case: get('case'), proposal: get('proposal'), level: get('level') as Level, path: get('path'), lines: get('lines'),
      title: get('title'), reason: get('reason'), options: Number.isInteger(options) && options > 0 ? options : 0,
      recommended: LETTERS.has(recommended) ? recommended as LabelRow['recommended'] : '', pickOk: YES_NO.has(pickOk) ? pickOk as LabelRow['pickOk'] : '',
      prelabel: get('prelabel') === 'key-match' ? 'key-match' : 'no-key',
      label: LABELS.has(label) ? label as LabelRow['label'] : '', textOk: YES_NO.has(textOk) ? textOk as LabelRow['textOk'] : '', notes: get('notes'),
    };
  });
}

/** Keeps every existing row (and its labels); appends fresh rows for (case, proposal) pairs not seen yet. */
export function mergeLabels(existing: LabelRow[], fresh: LabelRow[]): LabelRow[] {
  const seen = new Set(existing.map((r) => `${r.case}\0${r.proposal}`));
  const out = [...existing];
  for (const r of fresh) {
    const key = `${r.case}\0${r.proposal}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}
