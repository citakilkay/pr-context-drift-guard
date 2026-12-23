import type { Logger } from './analyze-run.ts';
import type { CheckRun, PrApi } from './github-api.ts';
import type { State } from './state.ts';

export const CHECK_NAME = 'Context Drift Guard: conflicts';
export const CHECKS_PERMISSION_NOTE = 'Blocking needs the checks: write permission in the workflow.';

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const statusOf = (err: unknown) => (err as { status?: unknown } | null)?.status;

/**
 * The conflicts check (§5.4): failure while an open conflict's tier blocks, neutral when the last run checked nothing, else success.
 * Null when no tier blocks, so no check run is made; the analyze run names blocking tiers only for a configured hierarchy, since an
 * inferred one never blocks.
 */
export function conflictsConclusion(s: State): Omit<CheckRun, 'name'> | null {
  const blocking = s.hierarchy?.blockingTiers ?? [];
  if (blocking.length === 0) return null;
  const open = s.conflicts.filter((c) => c.status === 'open' && blocking.includes(c.tier));
  if (open.length === 0 && s.failed?.all) return { conclusion: 'neutral', title: 'Not checked', summary: 'The last run could not check this pull request, so conflicts may be missing. This does not block the merge.' };
  if (open.length === 0) return { conclusion: 'success', title: 'No blocking conflicts', summary: `No open conflict with a blocking tier (${blocking.map(oneLine).join(', ')}).` };
  return {
    conclusion: 'failure', title: `${open.length} blocking conflict${open.length === 1 ? '' : 's'}`,
    summary: open.map((c) => `- Goes against the ${oneLine(c.tier)}: "${oneLine(c.higher.text).slice(0, 80)}"`).join('\n'),
  };
}

/**
 * Sets the conflicts check on `headSha` when a tier blocks. Never throws (D-07): a missing checks permission (403, 404) comes back as
 * a note for the comment, and any other error is logged as a warning.
 */
export async function setConflictsCheck(api: PrApi, headSha: string, s: State, log: Logger): Promise<string | null> {
  const check = conflictsConclusion(s);
  if (check === null) return null;
  try {
    await api.setCheckRun(headSha, { name: CHECK_NAME, ...check });
    return null;
  } catch (err) {
    if (statusOf(err) === 403 || statusOf(err) === 404) return CHECKS_PERMISSION_NOTE;
    log.warning(`Context Drift Guard: the conflicts check could not be set (${oneLine(err instanceof Error ? err.message : String(err))}).`);
    return null;
  }
}
