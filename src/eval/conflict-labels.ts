import { join } from 'node:path';
import { formatCsv, readLabelFile, readRecords, writeLabelFile } from './csv.ts';

/**
 * One conflict for the owner to label (§8): `label` says whether the PR really contradicts a binding statement, `pickOk` whether
 * the recommended option was the right one. `recommended` is make-it-fit, plan-changed, or '' without a recommendation.
 */
export interface ConflictLabelRow { case: string; conflict: string; tier: string; higherPath: string; higherLines: string; lowerPath: string;
  lowerLines: string; reason: string; recommended: string; prelabel: 'key-match' | 'no-key'; label: '' | 'real' | 'not'; pickOk: '' | 'yes' | 'no'; notes: string }
export const CONFLICT_LABEL_COLUMNS = ['case', 'conflict', 'tier', 'higher_path', 'higher_lines', 'lower_path', 'lower_lines', 'reason', 'recommended',
  'prelabel', 'label', 'pick_ok', 'notes'];

const FIELDS: Array<keyof ConflictLabelRow> = ['case', 'conflict', 'tier', 'higherPath', 'higherLines', 'lowerPath', 'lowerLines', 'reason', 'recommended',
  'prelabel', 'label', 'pickOk', 'notes'];
const FILE = 'conflict-labels.csv';
const REQUIRED = ['case', 'conflict', 'label'];
const LABELS = new Set(['real', 'not']);
const YES_NO = new Set(['yes', 'no']);

export function formatConflictLabels(rows: ConflictLabelRow[]): string {
  return formatCsv(CONFLICT_LABEL_COLUMNS, rows.map((r) => FIELDS.map((f) => r[f])));
}

/** Conflict label rows, matched to columns by header name; typed labels are normalised. Throws on a header without a key column. */
export function parseConflictLabels(csv: string): ConflictLabelRow[] {
  return readRecords(csv, FILE, REQUIRED, CONFLICT_LABEL_COLUMNS).map((get) => {
    const label = get('label').trim().toLowerCase();
    const pickOk = get('pick_ok').trim().toLowerCase();
    return {
      case: get('case'), conflict: get('conflict'), tier: get('tier'), higherPath: get('higher_path'), higherLines: get('higher_lines'),
      lowerPath: get('lower_path'), lowerLines: get('lower_lines'), reason: get('reason'), recommended: get('recommended').trim(),
      prelabel: get('prelabel') === 'key-match' ? 'key-match' : 'no-key', label: LABELS.has(label) ? label as ConflictLabelRow['label'] : '',
      pickOk: YES_NO.has(pickOk) ? pickOk as ConflictLabelRow['pickOk'] : '', notes: get('notes'),
    };
  });
}

/** Keeps every existing row (and its labels); appends fresh rows for (case, conflict) pairs not seen yet. */
export function mergeConflictLabels(existing: ConflictLabelRow[], fresh: ConflictLabelRow[]): ConflictLabelRow[] {
  const seen = new Set(existing.map((r) => `${r.case}\0${r.conflict}`));
  const out = [...existing];
  for (const r of fresh) {
    const key = `${r.case}\0${r.conflict}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** The owner's conflict labels; none only when conflict-labels.csv doesn't exist yet. */
export async function readConflictLabels(home: string): Promise<ConflictLabelRow[]> {
  const csv = await readLabelFile(join(home, FILE));
  return csv === null ? [] : parseConflictLabels(csv);
}

/** Replaces conflict-labels.csv through a temp file, keeping conflict-labels.csv.bak. */
export async function writeConflictLabels(home: string, rows: ConflictLabelRow[]): Promise<void> {
  await writeLabelFile(join(home, FILE), formatConflictLabels(rows));
}
