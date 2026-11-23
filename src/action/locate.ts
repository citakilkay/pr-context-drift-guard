import { locateEdit, type FileText } from '../engine/index.ts';

const distinctive = (text: string) => text.includes('\n') || text.replace(/\s/g, '').length >= 20;

/**
 * Where `text`'s lines are now: at `line` if they still match there, else at the one other place they match, but only
 * when the text is distinctive. A short, common line (a fence, a table rule) found elsewhere is more likely a different
 * place than the one the reviewer saw.
 */
export function relocate(file: FileText, text: string, line: number): { startLine: number; endLine: number } | null {
  const at = locateEdit(file, { path: '', startLine: line, endLine: line, before: text, after: '' });
  return at === null || (at.startLine !== line && !distinctive(text)) ? null : at;
}

/**
 * Whether `text`'s lines are still anywhere in the file. The Resolved check asks this rather than `relocate`, whose rule fits
 * the opposite risk: a short line that merely moved is still there, so its item isn't fixed (§5.3).
 */
export function containsText(file: FileText, text: string): boolean {
  const lines = text.split('\n');
  for (let i = 0; i + lines.length <= file.lines.length; i++) if (lines.every((l, k) => file.lines[i + k] === l)) return true;
  return false;
}
