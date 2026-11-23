import type { Conflict, Level, ModelUsage, Proposal } from '../engine/index.ts';
import type { EvalCase, ExpectedHunk, Split } from './cases.ts';
import type { ConflictLabelRow } from './conflict-labels.ts';
import type { LabelRow } from './labels.ts';

/** One case's run: its proposals and conflicts, with what the case expects (`quiet`: no conflict; `expectedHigher`: the lines to quote). */
export interface CaseResult { caseId: string; split: Split; type: EvalCase['type']; proposals: Proposal[]; conflicts: Conflict[]; quiet: boolean;
  expectedHigher: ExpectedHunk[]; keyHunks: number; keyHit: number; usage: ModelUsage; ms: number; notes: string[] }
/**
 * `picks`: items with several options, how many have a pick_ok label, and how many of those say the recommended one was right (§8).
 * `conflicts`: raised, labelled real or not, and precision, gate-ready from 20 labels; `quiet`: quiet cases and those that raised a
 * conflict anyway; `seeded`: seeded cases and those with a conflict quoting the seeded lines (§8, D-26).
 */
export interface Metrics { cases: number; byLevel: Record<Level, number>; medianProposals: number; keyRecall: number | null;
  recommended: { labelled: number; correct: number; precision: number | null; gateReady: boolean };
  picks: { items: number; labelled: number; right: number };
  conflicts: { raised: number; labelled: number; real: number; precision: number | null; gateReady: boolean };
  quiet: { cases: number; withConflict: number }; seeded: { cases: number; caught: number };
  costUsd: number | null; medianMs: number }

const GATE_LABELS = 30;
const GATE_CONFLICT_LABELS = 20;
const near = (e: { path: string; startLine: number; endLine: number }, h: ExpectedHunk, slack: number) =>
  e.path === h.path && e.startLine - slack <= h.endLine && h.startLine <= e.endLine + slack;
const editsOf = (p: Proposal) => p.options.flatMap((o) => o.edits);

/** True when an edit of any of the proposal's options is on an expected hunk's path, within `slack` lines of it. */
export function matchesKey(p: Proposal, expected: ExpectedHunk[], slack = 3): boolean {
  return editsOf(p).some((e) => expected.some((h) => near(e, h, slack)));
}

/** True when a conflict's higher quote lies on an expected higher hunk's path, within `slack` lines of it. */
export function quotesKey(c: Conflict, expectedHigher: ExpectedHunk[], slack = 3): boolean {
  return expectedHigher.some((h) => near(c.higher, h, slack));
}

/** How many expected hunks an edit of any proposal's option hits. */
export function keyHits(proposals: Proposal[], expected: ExpectedHunk[], slack = 3): number {
  return expected.filter((h) => proposals.some((p) => editsOf(p).some((e) => near(e, h, slack)))).length;
}

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/**
 * Metrics for one split (§8, D-21, D-26). Precision counts only labelled rows for the Recommended proposals, and for the conflicts,
 * in these results.
 */
export function computeMetrics(results: CaseResult[], labels: LabelRow[], conflictLabels: ConflictLabelRow[] = []): Metrics {
  const byLevel: Record<Level, number> = { recommended: 0, 'worth-adding': 0, optional: 0 };
  for (const r of results) for (const p of r.proposals) byLevel[p.level]++;
  const keyHunks = results.reduce((n, r) => n + r.keyHunks, 0);
  const keyHit = results.reduce((n, r) => n + r.keyHit, 0);
  const recommended = new Set(results.flatMap((r) => r.proposals.filter((p) => p.level === 'recommended').map((p) => `${r.caseId}\0${p.id}`)));
  const labelled = labels.filter((l) => l.label !== '' && recommended.has(`${l.case}\0${l.proposal}`));
  const correct = labelled.filter((l) => l.label === 'correct').length;
  const multi = new Set(results.flatMap((r) => r.proposals.filter((p) => p.options.length > 1).map((p) => `${r.caseId}\0${p.id}`)));
  const picked = labels.filter((l) => l.pickOk !== '' && multi.has(`${l.case}\0${l.proposal}`));
  const raised = new Set(results.flatMap((r) => r.conflicts.map((c) => `${r.caseId}\0${c.id}`)));
  const judged = conflictLabels.filter((l) => l.label !== '' && raised.has(`${l.case}\0${l.conflict}`));
  const real = judged.filter((l) => l.label === 'real').length;
  const quiet = results.filter((r) => r.quiet);
  const seeded = results.filter((r) => r.type === 'seeded');
  const costs = results.map((r) => r.usage.costUsd);
  return {
    cases: results.length, byLevel, medianProposals: median(results.map((r) => r.proposals.length)),
    keyRecall: keyHunks === 0 ? null : keyHit / keyHunks,
    recommended: { labelled: labelled.length, correct, precision: labelled.length === 0 ? null : correct / labelled.length, gateReady: labelled.length >= GATE_LABELS },
    picks: { items: multi.size, labelled: picked.length, right: picked.filter((l) => l.pickOk === 'yes').length },
    conflicts: { raised: raised.size, labelled: judged.length, real, precision: judged.length === 0 ? null : real / judged.length, gateReady: judged.length >= GATE_CONFLICT_LABELS },
    quiet: { cases: quiet.length, withConflict: quiet.filter((r) => r.conflicts.length > 0).length },
    seeded: { cases: seeded.length, caught: seeded.filter((r) => r.conflicts.some((c) => quotesKey(c, r.expectedHigher))).length },
    costUsd: costs.some((c) => c === null) ? null : costs.reduce<number>((sum, c) => sum + (c ?? 0), 0),
    medianMs: median(results.map((r) => r.ms)),
  };
}
