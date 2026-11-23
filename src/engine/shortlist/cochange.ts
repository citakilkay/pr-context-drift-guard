import type { RepoReader } from '../types.ts';

export interface CoChange { doc: string; count: number; with: string[] }

const DAY_MS = 86_400_000;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Docs that changed together with the PR's touched paths in at least `minCount` commits during the `days` before the
 * base commit (§6.2). Docs the PR itself changes are left out.
 */
export async function coChangedDocs(
  repo: RepoReader, baseSha: string, touchedPaths: string[], docPaths: ReadonlySet<string>, changedInPr: ReadonlySet<string>,
  opts: { days?: number; minCount?: number } = {},
): Promise<CoChange[]> {
  const days = opts.days ?? 180;
  const minCount = opts.minCount ?? 3;
  if (touchedPaths.length === 0 || docPaths.size === 0) return [];
  const touched = new Set(touchedPaths);
  const since = new Date((await repo.commitDate(baseSha)).getTime() - days * DAY_MS);

  const seen = new Map<string, { count: number; with: Set<string> }>();
  for (const paths of await repo.changeSets(baseSha, since)) {
    const alongside = paths.filter((p) => touched.has(p));
    if (alongside.length === 0) continue;
    for (const doc of paths) {
      if (!docPaths.has(doc) || changedInPr.has(doc)) continue;
      const s = seen.get(doc) ?? { count: 0, with: new Set<string>() };
      s.count++;
      for (const p of alongside) s.with.add(p);
      seen.set(doc, s);
    }
  }
  return [...seen]
    .filter(([, s]) => s.count >= minCount)
    .map(([doc, s]) => ({ doc, count: s.count, with: [...s.with].sort(byText) }))
    .sort((a, b) => b.count - a.count || byText(a.doc, b.doc));
}
