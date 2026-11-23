import type { FileClass } from '../classify.ts';
import { codeWithoutComments, extractComments } from '../index/comments.ts';
import type { Edit } from '../types.ts';
import { joinText, type FileText } from './text.ts';

export type Rejection = 'not-a-surface' | 'read-only' | 'before-mismatch' | 'no-change' | 'too-large' | 'task-status' | 'outside-comment' | 'code-changed';
export interface EditPolicy { cls: FileClass; prChangedFile: boolean; agentFile: boolean }
export const EDIT_LIMITS = { maxAfterChars: 4000, maxAfterLines: 40, maxAddedLines: 10, maxAddedLinesAgentFile: 3 } as const;

/** Checkboxes, status emojis (with or without U+FE0F) and whole status words: task tracking the bot never changes (D-04). */
const STATUS_MARK = /\[[ xX]\]|(?:✅|☑|✔|❌|⬜|🟢|🟡|🔴|⏳|🚧)️?|\b(?:done|delivered|completed?|in\s+progress|todo|to\s+do|pending|blocked|shipped)\b/giu;

const marks = (lines: string[]) =>
  [...lines.join('\n').matchAll(STATUS_MARK)].map((m) => m[0].toLowerCase().replaceAll('️', '').replace(/\s+/g, ' '));
const withoutMarks = (lines: string[]) => lines.join('\n').replace(STATUS_MARK, '').replace(/\s+/g, ' ').trim();

/** True when the sequence of status marks differs between before and after. */
export function changesTaskStatus(before: string[], after: string[]): boolean {
  const a = marks(before);
  const b = marks(after);
  return a.length !== b.length || a.some((m, i) => m !== b[i]);
}

/** True when the lines are equal once status marks are removed and whitespace is collapsed. */
export function isStatusOnlyChange(before: string[], after: string[]): boolean {
  return withoutMarks(before) === withoutMarks(after);
}

/** The §6.6 checks every edit passes before it can become a proposal or be committed. Null means valid. */
export function validateEdit(edit: Edit, file: FileText, policy: EditPolicy): Rejection | null {
  const { cls } = policy;
  if (cls.role === 'context' && cls.access === 'read-only') return 'read-only';
  if (cls.role === 'code' && !policy.prChangedFile) return 'not-a-surface';
  if (cls.role !== 'context' && cls.role !== 'code') return 'not-a-surface';

  const inRange = edit.startLine >= 1 && edit.endLine >= edit.startLine && edit.endLine <= file.lines.length;
  if (!inRange || file.lines.slice(edit.startLine - 1, edit.endLine).join('\n') !== edit.before) return 'before-mismatch';
  if (edit.after === edit.before) return 'no-change';

  const beforeLines = edit.before.split('\n');
  const afterLines = edit.after === '' ? [] : edit.after.split('\n');
  const added = afterLines.length - beforeLines.length;
  if (edit.after.length > EDIT_LIMITS.maxAfterChars || afterLines.length > EDIT_LIMITS.maxAfterLines || added > EDIT_LIMITS.maxAddedLines
    || (policy.agentFile && added > EDIT_LIMITS.maxAddedLinesAgentFile)) return 'too-large';
  if (changesTaskStatus(beforeLines, afterLines) || isStatusOnlyChange(beforeLines, afterLines)) return 'task-status';

  if (cls.role === 'code') {
    const original = joinText(file);
    const comments = extractComments(edit.path, original) ?? [];
    for (let line = edit.startLine; line <= edit.endLine; line++) {
      if (!comments.some((c) => c.startLine <= line && line <= c.endLine)) return 'outside-comment';
    }
    const lines = [...file.lines];
    lines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1, ...afterLines);
    if (codeWithoutComments(edit.path, joinText({ ...file, lines })) !== codeWithoutComments(edit.path, original)) return 'code-changed';
  }
  return null;
}
