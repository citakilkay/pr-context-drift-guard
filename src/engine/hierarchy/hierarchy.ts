import picomatch from 'picomatch';
import type { TierEntry } from '../types.ts';

/** A base file placed in a tier. `entry` is its config entry's index; `parents` are its parent-link targets (inferred only). */
export interface PlacedDoc { path: string; tier: string; height: number; entry: number; readOnly: boolean; block: boolean; draftPlanChanges: boolean;
  parents: string[] }
/** A repository's document hierarchy (§3.5): its tiers, top first, and the base files placed in them. */
export interface Hierarchy {
  source: 'config' | 'inferred' | 'none';
  tiers: string[];
  docs: ReadonlyMap<string, PlacedDoc>;
  /** Whether `higher`'s binding statements bind `lower`, a doc or code on the same branch (§3.5 rule 1). */
  binds(higher: string, lower: string): boolean;
}

export const NO_HIERARCHY: Hierarchy = { source: 'none', tiers: [], docs: new Map(), binds: () => false };

type Matcher = (path: string) => boolean;
const compile = (patterns: readonly string[]): Matcher => {
  const fns = patterns.map((p) => picomatch(p, { dot: true, nocase: true }));
  return (path) => fns.some((fn) => fn(path));
};

/**
 * Builds the binding rule over placed docs. A higher doc binds a lower one when it isn't read-only, sits in a higher tier (or the
 * lower side is code or a doc outside the hierarchy), and its `binds` scope (null: everything) takes the lower path. A lower doc
 * with parent links is on its parents' branch: it is bound by its parents and by whatever binds them, so a chain that stops below
 * the top still has the top above it.
 */
export function makeHierarchy(source: 'config' | 'inferred', tiers: string[], docs: Map<string, PlacedDoc>, scopes: Array<Matcher | null>): Hierarchy {
  if (docs.size === 0) return NO_HIERARCHY;
  const binds = (higher: string, lower: string, seen: Set<string>): boolean => {
    const h = docs.get(higher);
    if (!h || h.readOnly || higher === lower) return false;
    const l = docs.get(lower);
    if (l && l.height <= h.height) return false;
    const scope = scopes[h.entry];
    if (scope && !scope(lower)) return false;
    if (!l || l.parents.length === 0) return true;
    if (seen.has(lower)) return false; // a parent-link cycle
    seen.add(lower);
    return l.parents.some((p) => p === higher || binds(higher, p, seen));
  };
  return { source, tiers, docs, binds: (higher, lower) => binds(higher, lower, new Set()) };
}

/**
 * The hierarchy a config gives, placed over the base branch's files: tiers in order of first appearance, each file in the first entry
 * that matches it. `isReadOnly` classifies with the base config, so a PR can't free a doc from binding (§3.5, §6.6).
 */
export function hierarchyFromConfig(entries: TierEntry[], baseFiles: string[], isReadOnly: (path: string) => boolean): Hierarchy {
  const tiers = [...new Set(entries.map((e) => e.tier))];
  const matchers = entries.map((e) => compile(e.paths));
  const docs = new Map<string, PlacedDoc>();
  for (const path of baseFiles) {
    const entry = matchers.findIndex((m) => m(path));
    if (entry < 0) continue;
    const e = entries[entry]!;
    const height = tiers.indexOf(e.tier);
    docs.set(path, { path, tier: e.tier, height, entry, readOnly: isReadOnly(path), block: e.block, draftPlanChanges: e.draftPlanChanges ?? height > 0, parents: [] });
  }
  return makeHierarchy('config', tiers, docs, entries.map((e) => (e.binds === null ? null : compile(e.binds))));
}
