import type { Edit, FileDiff } from '../engine/index.ts';

/** True when GitHub can take the edit as a suggestion: its lines lie inside one hunk of a file the PR changed (§5.2). */
export function inlineEligible(edit: Edit, diffs: FileDiff[]): boolean {
  const file = diffs.find((d) => d.path === edit.path);
  if (!file || file.status === 'deleted') return false;
  return file.hunks.some((h) => h.newLines > 0 && h.newStart <= edit.startLine && edit.endLine <= h.newStart + h.newLines - 1);
}
