import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import type { AnalyzeResult, Conflict, FailedChecks, Option, Proposal } from '../engine/index.ts';

export type Status = 'pending' | 'applied' | 'rejected' | 'outdated' | 'resolved';
export interface StoredProposal extends Proposal {
  status: Status; inlineCommentId: number | null; raisedSha: string;
  appliedSha: string | null; appliedOption: string | null; // the applied option's id
  resolvedSha: string | null;
}
export type ConflictStatus = 'open' | 'applied' | 'resolved' | 'dismissed';
export interface StoredConflict extends Conflict {
  status: ConflictStatus; raisedSha: string; inlineCommentId: number | null;
  appliedSha: string | null; appliedOption: string | null; resolvedSha: string | null;
}
/**
 * `hierarchy` is the one the last analyze run used; `configPath` names the config for the comment's hierarchy line. `failed` is what that
 * run couldn't check; comments from v1.0.1 and earlier don't have it.
 */
export interface State {
  v: 3; headSha: string; proposals: StoredProposal[]; conflicts: StoredConflict[]; conflictsOmitted: number;
  hierarchy: AnalyzeResult['hierarchy'] | null; configPath: string; omitted: number; notes: string[]; failed?: FailedChecks | null;
}
export const STICKY_MARKER = '<!-- drift-guard:sticky -->';

const STATE_BLOCK = /<!-- drift-guard:state:v3 ([A-Za-z0-9+/=]+) -->/g; // older blocks are ignored (nothing installed used them)
const MAX_STATE_BYTES = 8 * 1024 * 1024; // a hand-edited block can't inflate past this

const Id = z.string().regex(/^[0-9a-f]{12}$/);
const EditSchema = z.object({ path: z.string(), startLine: z.number().int(), endLine: z.number().int(), before: z.string(), after: z.string() });
const TargetSchema = z.object({ path: z.string(), startLine: z.number().int(), endLine: z.number().int(), text: z.string() });
const OptionSchema = z.object({ id: Id, title: z.string(), edits: z.array(EditSchema), todo: z.string().nullable() })
  .refine((o) => (o.edits.length > 0) !== (o.todo !== null), 'an option holds edits or a todo, never both');
const StoredSchema = z.object({
  id: Id, level: z.enum(['recommended', 'worth-adding', 'optional']),
  kind: z.enum(['stale-reference', 'stale-claim', 'stale-comment', 'concept-shift', 'missing-context', 'polish']),
  title: z.string(), reason: z.string(), cause: z.string(), targets: z.array(TargetSchema), options: z.array(OptionSchema).min(1).max(3),
  recommended: z.object({ option: z.number().int().min(0), why: z.string() }).nullable(),
  status: z.enum(['pending', 'applied', 'rejected', 'outdated', 'resolved']), inlineCommentId: z.number().int().nullable(),
  raisedSha: z.string(), appliedSha: z.string().nullable(), appliedOption: Id.nullable(), resolvedSha: z.string().nullable(),
}).refine((p) => p.recommended === null || (p.options.length > 1 && p.recommended.option < p.options.length),
  'a recommendation points at one of two or more options');
const ConflictSchema = z.object({
  id: Id, tier: z.string(), higher: TargetSchema, lower: TargetSchema, reason: z.string(),
  makeItFit: OptionSchema, planChanged: OptionSchema.nullable(),
  recommended: z.object({ option: z.enum(['make-it-fit', 'plan-changed']), why: z.string() }).nullable(),
  status: z.enum(['open', 'applied', 'resolved', 'dismissed']), raisedSha: z.string(), inlineCommentId: z.number().int().nullable(),
  appliedSha: z.string().nullable(), appliedOption: Id.nullable(), resolvedSha: z.string().nullable(),
}).refine((c) => c.recommended === null || c.planChanged !== null, 'a recommendation needs both options');
const HierarchySchema = z.object({
  source: z.enum(['config', 'inferred', 'none']), tiers: z.array(z.string()),
  changedByPr: z.array(z.object({ tier: z.string(), path: z.string(), section: z.string() })), configChanged: z.boolean(), blockingTiers: z.array(z.string()),
});
const StateSchema = z.object({
  v: z.literal(3), headSha: z.string(), proposals: z.array(StoredSchema), conflicts: z.array(ConflictSchema), conflictsOmitted: z.number().int().min(0),
  hierarchy: HierarchySchema.nullable(), configPath: z.string(), omitted: z.number().int().min(0), notes: z.array(z.string()),
  failed: z.object({ checks: z.number().int().min(0), all: z.boolean(), reason: z.string() }).nullish(),
});

/** A conflict's options in their lettered order (§4.4): "Make it fit" (A), then "The plan changed" (B) where the tier allows it. */
export function conflictOptions(c: Conflict): Option[] {
  return c.planChanged === null ? [c.makeItFit] : [c.makeItFit, c.planChanged];
}

/** The hidden state block that ends the sticky comment: deflated JSON, base64-encoded inside an HTML comment. */
export function encodeState(s: State): string {
  return `<!-- drift-guard:state:v3 ${deflateRawSync(Buffer.from(JSON.stringify(s), 'utf8')).toString('base64')} -->`;
}

/** The state from a comment body: the last v3 state block, validated. Null when missing, undecodable or invalid; never throws. */
export function decodeState(body: string): State | null {
  try {
    const blocks = [...body.matchAll(STATE_BLOCK)];
    const last = blocks[blocks.length - 1];
    if (!last) return null;
    const json = inflateRawSync(Buffer.from(last[1]!, 'base64'), { maxOutputLength: MAX_STATE_BYTES }).toString('utf8');
    const parsed = StateSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
