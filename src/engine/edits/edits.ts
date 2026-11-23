import type { Edit } from '../types.ts';
import { joinText, splitText, type FileText } from './text.ts';

const countNewlines = (s: string) => s.split('\n').length - 1;

/**
 * Turns a model's `before`/`after` replacement into a whole-line Edit. `before` must occur exactly once within the
 * range (as given, or else trimmed). Null when it doesn't, or when the edit would change nothing.
 */
export function buildEdit(path: string, file: FileText, range: { startLine: number; endLine: number }, before: string, after: string): Edit | null {
  const text = file.lines.slice(range.startLine - 1, range.endLine).join('\n');
  let needle = before;
  let at = text.indexOf(needle);
  if (at < 0) {
    needle = before.trim();
    at = text.indexOf(needle);
  }
  if (at < 0 || needle === '' || text.indexOf(needle, at + 1) >= 0) return null;

  const end = at + needle.length;
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const nextBreak = text.indexOf('\n', end);
  const lineEnd = nextBreak < 0 ? text.length : nextBreak;
  const whole = text.slice(lineStart, lineEnd);
  const replaced = text.slice(lineStart, at) + after + text.slice(end, lineEnd);
  if (replaced === whole) return null;
  const startLine = range.startLine + countNewlines(text.slice(0, lineStart));
  return { path, startLine, endLine: startLine + countNewlines(whole), before: whole, after: replaced };
}

/**
 * Where `edit.before` is now: its recorded lines if they still match, else the one place its lines match, else null
 * (gone, or ambiguous). Compares over `before`'s own line count, so a caller can locate any text, such as an `after`.
 */
export function locateEdit(file: FileText, edit: Edit): { startLine: number; endLine: number } | null {
  const want = edit.before.split('\n');
  const matchesAt = (start: number) => start >= 1 && start + want.length - 1 <= file.lines.length && want.every((l, i) => file.lines[start - 1 + i] === l);
  const span = (start: number) => ({ startLine: start, endLine: start + want.length - 1 });
  if (matchesAt(edit.startLine)) return span(edit.startLine);
  let found: number | null = null;
  for (let start = 1; start + want.length - 1 <= file.lines.length; start++) {
    if (!matchesAt(start)) continue;
    if (found !== null) return null;
    found = start;
  }
  return found === null ? null : span(found);
}

/**
 * Applies edits to a file's text. Each edit is located first; one that can't be, or that overlaps an earlier edit,
 * is outdated. The rest are applied bottom-up, keeping the file's line endings, BOM and final-newline state.
 */
export function applyEdits(text: string, edits: Edit[]): { text: string; applied: Edit[]; outdated: Edit[] } {
  const file = splitText(text);
  const applied: Edit[] = [];
  const outdated: Edit[] = [];
  for (const edit of edits) {
    const at = locateEdit(file, edit);
    if (at === null || applied.some((o) => at.startLine <= o.endLine && o.startLine <= at.endLine)) outdated.push(edit);
    else applied.push({ ...edit, ...at });
  }
  const lines = [...file.lines];
  for (const e of [...applied].sort((a, b) => b.startLine - a.startLine)) {
    lines.splice(e.startLine - 1, e.endLine - e.startLine + 1, ...(e.after === '' ? [] : e.after.split(/\r?\n/)));
  }
  return { text: joinText({ ...file, lines }), applied, outdated };
}
