import { fingerprint } from '../assemble.ts';
import type { DiffFacts } from '../diff/facts.ts';
import type { Hierarchy } from '../hierarchy/hierarchy.ts';
import { docLines, type DocIndex } from '../index/markdown.ts';
import { ownRanges, wholeWordHits, type Candidate } from '../shortlist/shortlist.ts';
import type { Limits } from '../types.ts';
import { anchorsOf, anchorSources, sharedAnchors, type Anchors } from './anchors.ts';

/** A claim in a placed doc that may bind what is below it, with its head lines and text. */
export interface Statement { path: string; tier: string; height: number; startLine: number; endLine: number; text: string; section: string }
/** A section of a lower doc: its own lines, from its heading to the next heading of any level. */
export interface LowerSection { startLine: number; endLine: number; text: string; section: string }
/**
 * A higher statement and a lower change to check against it (§6.10). For code, the diff is the lower side and `lowerPath` and `lower`
 * are null; for a doc, `lower` is the changed section. `drift` is the shortlist candidate the pair replaces, so it is checked once.
 */
export interface Pair { key: string; kind: 'code' | 'doc'; higher: Statement; lowerPath: string | null; lower: LowerSection | null;
  matched: string[]; drift: Candidate | null }
/** A higher statement the PR changed, and a section of a lower doc that may need to follow it (the cascade). */
export interface CascadePair { key: string; higher: Statement; lower: LowerSection & { path: string; tier: string }; matched: string[] }

/**
 * The cause of the proposals a changed higher statement cascades into: its doc and a fingerprint of its text, never its line, so a
 * line added above it keeps the cause, the proposals' ids and a rejection (§5.3); changing the statement again changes it.
 */
export const cascadeCause = (higher: Statement) => `cascade:${higher.path}:${fingerprint([higher.text])}`;
/** The cause of a stale-detail draft from a pair: the routed drift candidate's, else the first anchor it matched. */
export const pairCause = (p: Pair) => p.drift?.cause ?? `touched:${p.matched[0] ?? p.higher.path}`;

export interface CandidatesInput {
  hierarchy: Hierarchy; facts: DiffFacts; docs: ReadonlyMap<string, { index: DocIndex }>; texts: Map<string, string>;
  drift: Candidate[]; limits: Limits;
}

const STATEMENT_KINDS = new Set(['paragraph', 'list-item', 'table-row']);
// Struck-through text is superseded and never binds; the text after it on the same line may hold the new decision.
const STRUCK = /~~[^~\n]+~~/g;
// An all-caps word from code, a constant or an emphasised word in a comment, matches only where a statement writes it in capitals:
// `AFTER` in a comment says nothing about every "after" in the docs.
const CAPS_WORD = /^[A-Z]+$/;
const inCapitals = (text: string, word: string) => new RegExp(`(?<![A-Za-z0-9_$])${word}(?![A-Za-z0-9_$])`).test(text);

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const withAdded = (added: ReadonlyMap<number, string> | undefined, startLine: number, endLine: number) =>
  added !== undefined && [...added.keys()].some((n) => n >= startLine && n <= endLine);

interface Placed { s: Statement; match: string; anchors: Anchors }

/**
 * Best first (D-29): by the summed rarity of the anchors an item matched, where an anchor that `df` of the items' subjects share
 * counts ln((subjects + 1) / df), so a term that many statements mention says little about any one of them; then higher tiers
 * first, then the subject's path and line. The subject is what the cap chooses between: the higher statement of a pair, the
 * lower section of a cascade.
 */
function byRarity<T extends { key: string; higher: Statement; matched: string[] }>(items: T[], subject: (t: T) => { path: string; startLine: number }): T[] {
  const matchedOf = (t: T) => [...new Set(t.matched.map((m) => m.toLowerCase()))].sort(byText);
  const at = (t: T) => `${subject(t).path}:${subject(t).startLine}`;
  const holders = new Map<string, Set<string>>();
  for (const t of items) {
    for (const a of matchedOf(t)) {
      let s = holders.get(a);
      if (!s) holders.set(a, (s = new Set()));
      s.add(at(t));
    }
  }
  const n = new Set(items.map(at)).size;
  const score = new Map(items.map((t) => [t.key, matchedOf(t).reduce((sum, a) => sum + Math.log((n + 1) / holders.get(a)!.size), 0)]));
  return [...items].sort((a, b) => score.get(b.key)! - score.get(a.key)! || a.higher.height - b.higher.height
    || byText(subject(a).path, subject(b).path) || subject(a).startLine - subject(b).startLine || byText(a.key, b.key));
}

/**
 * Pairs higher statements with what the PR changed, without the model (§6.10): code it binds, through shared anchors; changed
 * sections of lower docs; and, for the cascade, sections of lower docs below a statement the PR changed. Drift candidates in
 * placed docs become code pairs. Each list is ranked by how rare its shared anchors are, higher tiers breaking ties, and capped
 * (D-29). `causes` holds the causes of every pair and cascade, capped or not, so an item a later run didn't re-check stays open (§5.3).
 */
export function conflictCandidates(input: CandidatesInput): { pairs: Pair[]; cascades: CascadePair[]; routed: Set<string>; unchecked: number; causes: string[] } {
  const { hierarchy, facts, docs, texts, limits } = input;

  const statements: Placed[] = [];
  for (const [path, placed] of hierarchy.docs) {
    const doc = docs.get(path);
    if (placed.readOnly || !doc) continue;
    for (const c of doc.index.claims) {
      if (!STATEMENT_KINDS.has(c.kind)) continue;
      const match = c.text.replace(STRUCK, ' ');
      const s = { path, tier: placed.tier, height: placed.height, startLine: c.startLine, endLine: c.endLine, text: c.text, section: c.section };
      statements.push({ s, match, anchors: anchorsOf(match, [c.section]) });
    }
  }

  const pairs = new Map<string, Pair>();
  const addPair = (p: Pair) => {
    if (!pairs.has(p.key)) pairs.set(p.key, p);
  };

  // Code pairs: a statement and the code it binds, through anchors that come from those files.
  const sources = [...anchorSources(facts).values()];
  for (const st of statements) {
    const bound = new Set(facts.touchedPaths.filter((f) => hierarchy.binds(st.s.path, f)));
    if (bound.size === 0) continue;
    const terms = sources.filter((a) => [...a.files].some((f) => bound.has(f))).map((a) => a.term);
    const hits = wholeWordHits(st.match, terms).filter((t) => !CAPS_WORD.test(t) || inCapitals(st.match, t));
    if (hits.length > 0) addPair({ key: `code:${st.s.path}:${st.s.startLine}`, kind: 'code', higher: st.s, lowerPath: null, lower: null, matched: hits, drift: null });
  }
  for (const c of input.drift) {
    const placed = hierarchy.docs.get(c.path);
    if (c.target !== 'doc' || !placed || placed.readOnly) continue;
    const key = `code:${c.path}:${c.startLine}`;
    const found = pairs.get(key);
    if (found) {
      found.drift = c;
      found.matched = [...new Set([...found.matched, ...c.matched])].sort(byText);
      continue;
    }
    const s = statements.find((st) => st.s.path === c.path && st.s.startLine === c.startLine)?.s
      ?? { path: c.path, tier: placed.tier, height: placed.height, startLine: c.startLine, endLine: c.endLine, text: c.text, section: c.section };
    addPair({ key, kind: 'code', higher: s, lowerPath: null, lower: null, matched: [...c.matched].sort(byText), drift: c });
  }

  const sectionsOf = (path: string): LowerSection[] => {
    const doc = docs.get(path);
    const text = texts.get(path);
    if (!doc || text === undefined) return [];
    const lines = docLines(text);
    return ownRanges(doc.index.sections).map((s) => ({ startLine: s.startLine, endLine: s.endLine, text: lines.slice(s.startLine - 1, s.endLine).join('\n'), section: s.heading }));
  };

  // Doc pairs: each changed section of a context doc the PR changed, read-only ones included, and the statements that bind it.
  for (const { diff, cls } of facts.files) {
    if (cls.role !== 'context' || diff.status === 'deleted') continue;
    const added = facts.addedLines.get(diff.path);
    for (const lower of sectionsOf(diff.path).filter((s) => withAdded(added, s.startLine, s.endLine))) {
      const own = anchorsOf(lower.text);
      for (const st of statements) {
        if (!hierarchy.binds(st.s.path, diff.path)) continue;
        const hits = sharedAnchors(own, st.anchors);
        if (hits) addPair({ key: `doc:${st.s.path}:${st.s.startLine}>${diff.path}:${lower.startLine}`, kind: 'doc', higher: st.s, lowerPath: diff.path, lower, matched: hits, drift: null });
      }
    }
  }

  // Cascade pairs: a statement the PR changed, and the sections it binds in placed docs that may take drafts.
  const cascades = new Map<string, CascadePair>();
  for (const st of statements.filter((x) => withAdded(facts.addedLines.get(x.s.path), x.s.startLine, x.s.endLine))) {
    for (const [path, placed] of hierarchy.docs) {
      if (placed.readOnly || !placed.draftPlanChanges || !hierarchy.binds(st.s.path, path)) continue;
      for (const lower of sectionsOf(path)) {
        const hits = sharedAnchors(anchorsOf(lower.text), st.anchors);
        const key = `cascade:${st.s.path}:${st.s.startLine}>${path}:${lower.startLine}`;
        if (hits && !cascades.has(key)) cascades.set(key, { key, higher: st.s, lower: { ...lower, path, tier: placed.tier }, matched: hits });
      }
    }
  }

  const rankedPairs = byRarity([...pairs.values()], (p) => p.higher);
  const kept = rankedPairs.slice(0, limits.maxConflictChecks);
  return {
    pairs: kept,
    cascades: byRarity([...cascades.values()], (c) => c.lower).slice(0, limits.maxCascadeChecks),
    routed: new Set(kept.flatMap((p) => (p.drift ? [p.drift.key] : []))),
    unchecked: rankedPairs.length - kept.length,
    causes: [...new Set([...rankedPairs.map(pairCause), ...[...cascades.values()].map((c) => cascadeCause(c.higher))])].sort(byText),
  };
}
