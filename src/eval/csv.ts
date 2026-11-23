import { copyFile, readFile, rename, writeFile } from 'node:fs/promises';

/** One field as RFC 4180 writes it: quoted when it holds a comma, a quote or a line break. */
const quote = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** RFC 4180: a header row, then one CRLF-terminated record per row. */
export function formatCsv(columns: string[], records: string[][]): string {
  return `${[columns.join(','), ...records.map((r) => r.map(quote).join(','))].join('\r\n')}\r\n`;
}

/**
 * RFC 4180 records. Accepts LF or CRLF line ends, a leading BOM, and `;` between fields when the header row uses it:
 * spreadsheets add the BOM, and save with `;` in locales that write decimals with a comma.
 */
export function parseCsv(input: string): string[][] {
  const text = input.startsWith('﻿') ? input.slice(1) : input;
  const header = text.split(/[\r\n]/, 1)[0]!;
  const separator = header.includes(';') && !header.includes(',') ? ';' : ',';
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') field += text[++i]!;
      else quoted = false;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === separator) {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || record.length > 0) records.push([...record, field]);
  return records;
}

/**
 * The non-blank records of a labels file as maps from header name to value. Throws when the header lacks a required column:
 * read as blank rows, the owner's labels would be written over (D-21).
 */
export function readRecords(csv: string, file: string, required: string[], columns: string[]): Array<(column: string) => string> {
  const [header, ...records] = parseCsv(csv);
  if (!header) return [];
  const at = new Map(header.map((h, i) => [h.trim(), i]));
  const missing = required.filter((c) => !at.has(c));
  if (missing.length > 0) {
    throw new Error(`${file} has no ${missing.join(', ')} column (its header is "${header.join(',')}"); it needs the columns ${columns.join(', ')}.`);
  }
  return records.filter((r) => r.some((v) => v !== '')).map((r) => (column: string) => r[at.get(column) ?? -1] ?? '');
}

/** A labels file's text; null only when the file doesn't exist. Any other failure throws, so the labels are never written over. */
export async function readLabelFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Replaces a labels file through a temp file and keeps the previous copy as `<file>.bak`: the labels are the gate's evidence. */
export async function writeLabelFile(path: string, text: string): Promise<void> {
  try {
    await copyFile(path, `${path}.bak`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
}
