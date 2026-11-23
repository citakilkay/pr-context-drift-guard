import { createHash } from 'node:crypto';
import type { Confidence, Consequence, Draft, DriftKind, Edit, Level, Option, Proposal, Target } from './types.ts';

const LEVEL_RANK: Record<Level, number> = { recommended: 0, 'worth-adding': 1, optional: 2 };
const KIND_RANK: Record<DriftKind, number> = { 'stale-reference': 0, 'stale-claim': 1, 'stale-comment': 2, 'concept-shift': 3, 'missing-context': 4, polish: 5 };
const CONFIDENCE_RANK: Record<Confidence, number> = { high: 0, medium: 1, low: 2 };

type Place = { path: string; startLine: number };
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPosition = (a: Place, b: Place) => byText(a.path, b.path) || a.startLine - b.startLine;
const overlaps = (a: Edit, b: Edit) => a.path === b.path && a.startLine <= b.endLine && b.startLine <= a.endLine;
const sameTarget = (a: Target, b: Target) => a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine && a.text === b.text;
/** 12 hex characters of SHA-256 over a JSON encoding, so a newline inside a text can't make two different contents hash alike. */
export const fingerprint = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
const sortedJson = (items: unknown[][]) => items.map((i) => JSON.stringify(i)).sort(byText);

/** The level follows the consequence of leaving the context as it is (§4.1); polish is always optional. */
export function levelFor(kind: DriftKind, consequence: Consequence): Level {
  if (kind === 'polish') return 'optional';
  return consequence === 'wrong-action' ? 'recommended' : consequence === 'incomplete' ? 'worth-adding' : 'optional';
}

/** A stable fingerprint of what needs fixing (§6.1): the cause and the targets' paths and texts. Option text and line numbers never change it. */
export function proposalId(cause: string, targets: Array<{ path: string; text: string }>): string {
  return fingerprint([cause, sortedJson(targets.map((t) => [t.path, t.text]))]);
}

/** A fingerprint of what an option would do: its edits' paths and texts and its todo. Changed text gets a new id; a pure line shift keeps it. */
export function optionId(o: { edits: Array<Pick<Edit, 'path' | 'before' | 'after'>>; todo: string | null }): string {
  return fingerprint([sortedJson(o.edits.map((e) => [e.path, e.before, e.after])), o.todo]);
}

/** A conflict's fingerprint (§6.1): both quotes with their paths, so a dismissal lasts while neither quoted text changes (§4.4). */
export function conflictId(higher: { path: string; text: string }, lower: { path: string; text: string }): string {
  return fingerprint([higher.path, higher.text, lower.path, lower.text]);
}

const DETERMINISTIC = /^(?:(?:removed-path|removed-script|removed-token|changed-code|touched|co-change|cascade):|missing:(?:env|script|workflow|package|directory):)/;

/**
 * Whether a cause comes from the diff itself, so a later run that no longer finds it means the cause is gone (§5.3); false for
 * names the model chose, and for a comment's line-based `changed-code-at:` cause, which a line shift changes.
 */
export function isDeterministicCause(cause: string): boolean {
  return DETERMINISTIC.test(cause);
}

const option = (title: string, edits: Edit[], todo: string | null): Option => ({ id: optionId({ edits, todo }), title, edits, todo });
/** Where a proposal sorts: the first edit of the recommended option, else of option 0, else the first target. */
const placeOf = (p: Proposal): Place => (p.recommended ? p.options[p.recommended.option]?.edits[0] : undefined) ?? p.options[0]?.edits[0] ?? p.targets[0]!;

/**
 * A proposal without the lines higher proposals claimed, or the reason it is dropped. A single option loses its overlapping edits; an item
 * with several options loses each option that overlaps, and goes when that takes its recommended option or leaves only todos.
 */
function fit(p: Proposal, isFree: (e: Edit) => boolean): Proposal | string {
  if (p.options.length === 1) {
    const only = p.options[0]!;
    const edits = only.edits.filter(isFree);
    if (edits.length === 0) return 'overlap';
    return edits.length === only.edits.length ? p : { ...p, options: [option(only.title, edits, only.todo)] };
  }
  const keep = p.options.map((o, i) => ({ o, i })).filter(({ o }) => o.edits.every(isFree));
  if (keep.length === 0 || (p.recommended && !keep.some(({ i }) => i === p.recommended!.option))) return 'overlap';
  if (keep.every(({ o }) => o.edits.length === 0)) return 'todo-only';
  const recommended = p.recommended && keep.length > 1 ? { option: keep.findIndex(({ i }) => i === p.recommended!.option), why: p.recommended.why } : null;
  return { ...p, options: keep.map(({ o }) => o), recommended };
}

/**
 * Turns drafts into proposals (§4.3, §4.5). Single-option drafts that share a cause become one proposal with one option of minimal,
 * non-overlapping edits; a draft with several options stays its own proposal, with its recommendation. Drops proposals rejected earlier on
 * this PR, resolves overlaps in rank order, then keeps the top `maxProposals`.
 */
export function assemble(drafts: Draft[], opts: { rejectedIds: ReadonlySet<string>; maxProposals: number }): { proposals: Proposal[]; omitted: number; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};
  const drop = (why: string) => { dropped[why] = (dropped[why] ?? 0) + 1; };

  const proposals: Proposal[] = [];
  const groups = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (d.options.length === 1 && d.options[0]!.edit === null) drop('todo-only');
    else if (d.options.length === 1) groups.set(d.cause, [...(groups.get(d.cause) ?? []), d]);
    else proposals.push({ id: proposalId(d.cause, [d.target]), level: levelFor(d.kind, d.consequence), kind: d.kind, title: d.title, reason: d.reason,
      cause: d.cause, targets: [d.target], options: d.options.map((o) => option(o.title, o.edit ? [o.edit] : [], o.todo)), recommended: d.recommended });
  }
  for (const [cause, group] of groups) {
    const lead = group.reduce((best, d) => {
      const a = LEVEL_RANK[levelFor(d.kind, d.consequence)] - LEVEL_RANK[levelFor(best.kind, best.consequence)];
      return a < 0 || (a === 0 && CONFIDENCE_RANK[d.confidence] < CONFIDENCE_RANK[best.confidence]) ? d : best;
    });
    const edits: Edit[] = [];
    for (const e of group.map((d) => d.options[0]!.edit!).sort(byPosition)) if (!edits.some((k) => overlaps(k, e))) edits.push(e);
    const targets: Target[] = [];
    for (const t of group.map((d) => d.target).sort(byPosition)) if (!targets.some((k) => sameTarget(k, t))) targets.push(t);
    proposals.push({ id: proposalId(cause, targets), level: levelFor(lead.kind, lead.consequence), kind: lead.kind, title: lead.title, reason: lead.reason,
      cause, targets, options: [option(lead.options[0]!.title, edits, null)], recommended: null });
  }

  const live = proposals.filter((p) => {
    if (!opts.rejectedIds.has(p.id)) return true;
    drop('rejected-before');
    return false;
  });
  live.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || byPosition(placeOf(a), placeOf(b)) || byText(a.cause, b.cause));

  const claimed: Edit[] = [];
  const isFree = (e: Edit) => !claimed.some((c) => overlaps(c, e));
  const kept: Proposal[] = [];
  for (const p of live) {
    const fitted = fit(p, isFree);
    if (typeof fitted === 'string') {
      drop(fitted);
      continue;
    }
    claimed.push(...fitted.options.flatMap((o) => o.edits));
    kept.push(fitted);
  }
  return { proposals: kept.slice(0, opts.maxProposals), omitted: Math.max(0, kept.length - opts.maxProposals), dropped };
}
