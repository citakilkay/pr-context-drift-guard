import { z } from 'zod';
import { isAgentFile, type FileClass } from '../classify.ts';
import { buildEdit } from '../edits/edits.ts';
import { splitText } from '../edits/text.ts';
import { validateEdit, type EditPolicy } from '../edits/validate.ts';
import { ModelError } from '../model/errors.ts';
import { completeValidated } from '../model/validated.ts';
import type { Candidate } from '../shortlist/shortlist.ts';
import type { Draft, DraftOption, Effort, FileDiff, ModelClient, Recommendation } from '../types.ts';
import { detectSupersedeStyle, diffExcerpt, toModelSchema, VERIFY_SYSTEM, verifyUserPrompt } from './prompts.ts';

const Replacement = z.object({ before: z.string(), after: z.string() });
export const VerifyAnswer = z.object({
  holds: z.boolean(), confidence: z.enum(['high', 'medium', 'low']),
  kind: z.enum(['stale-reference', 'stale-claim', 'stale-comment', 'concept-shift', 'polish']),
  consequence: z.enum(['wrong-action', 'incomplete', 'cosmetic']),
  title: z.string(), reason: z.string(), evidence: z.string(),
  options: z.array(z.object({ title: z.string(), replacement: Replacement.nullable(), todo: z.string().nullable() })),
  recommended: z.enum(['A', 'B', 'C']).nullable(), why: z.string().nullable(),
});
export interface PassResult { drafts: Draft[]; dropped: Record<string, number>; errors: string[] }
export interface VerifyArgs {
  candidates: Candidate[]; diffs: FileDiff[]; texts: Map<string, string>; classes: Map<string, FileClass>;
  prChangedFiles: ReadonlySet<string>; model: ModelClient; modelName: string; effort: Effort; now: Date; concurrency: number;
  pr: { title: string; body: string };
}

const SCHEMA = toModelSchema(VerifyAnswer);
const MAX_REASON_WORDS = 40;
const MAX_OPTIONS = 3;
const MAX_TODO_CHARS = 200;
export const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/**
 * Asks the model about each shortlisted statement, `concurrency` at a time, and keeps the valid stale verdicts as drafts with one to
 * three options (§4.5). A todo option survives only in a leading doc's concept shift; with several options, the recommended one must survive.
 */
export async function verifyCandidates(args: VerifyArgs): Promise<PassResult> {
  const { candidates } = args;
  const dropped: Record<string, number> = {};
  const drop = (why: string, n = 1) => { dropped[why] = (dropped[why] ?? 0) + n; };
  const errors: string[] = [];
  const drafts: Array<Draft | null> = candidates.map(() => null);
  const today = args.now.toISOString().slice(0, 10);
  const supersede = new Map<string, string | null>();
  let next = 0;
  let stopped = false;

  const check = async (c: Candidate, i: number): Promise<void> => {
    let style: string | null = null;
    if (c.leading) {
      if (!supersede.has(c.path)) supersede.set(c.path, detectSupersedeStyle(args.texts.get(c.path) ?? ''));
      style = supersede.get(c.path) ?? null;
    }
    const user = verifyUserPrompt(c, diffExcerpt(args.diffs, c.matched, 80), style, today, args.pr);
    let a: z.infer<typeof VerifyAnswer>;
    try {
      a = await completeValidated(args.model, { purpose: 'verify', model: args.modelName, effort: args.effort, system: VERIFY_SYSTEM, user, schema: SCHEMA, maxOutputTokens: 4096 }, VerifyAnswer);
    } catch (err) {
      if (err instanceof ModelError && err.kind === 'budget') {
        stopped = true;
        return drop('budget');
      }
      if (err instanceof ModelError && err.kind === 'invalid') return drop('bad-output');
      errors.push(err instanceof Error ? err.message : String(err));
      return drop('model-error');
    }

    if (a.holds) return drop('holds');
    if (a.confidence === 'low') return drop('low-confidence');
    const answered = a.options.slice(0, MAX_OPTIONS);
    if (answered.length === 0) return drop('no-edit');
    const text = args.texts.get(c.path);
    const file = text === undefined ? null : splitText(text);
    const policy: EditPolicy = { cls: args.classes.get(c.path) ?? { role: 'other' }, prChangedFile: args.prChangedFiles.has(c.path), agentFile: isAgentFile(c.path) };
    let failure: string | null = null;
    const build = (o: (typeof answered)[number]): DraftOption | null => {
      if (o.replacement === null) {
        const todo = (o.todo ?? '').replace(/\s+/g, ' ').trim();
        return c.leading && a.kind === 'concept-shift' && todo.length > 0 && todo.length <= MAX_TODO_CHARS ? { title: o.title, edit: null, todo } : null;
      }
      const edit = file && buildEdit(c.path, file, { startLine: c.startLine, endLine: c.endLine }, o.replacement.before, o.replacement.after);
      if (!file || !edit) {
        failure ??= 'edit-not-located';
        return null;
      }
      const rejection = validateEdit(edit, file, policy);
      if (rejection !== null) {
        failure ??= `invalid:${rejection}`;
        return null;
      }
      return { title: o.title, edit, todo: null };
    };
    const surviving = answered.map(build).flatMap((o, index) => (o ? [{ o, index }] : []));

    let recommended: Recommendation | null = null;
    if (answered.length >= 2) {
      const option = surviving.findIndex(({ index }) => a.recommended !== null && index === 'ABC'.indexOf(a.recommended));
      if (option < 0) return drop('recommended-invalid');
      recommended = { option, why: a.why ?? '' };
    }
    if (surviving.length === 0) return drop(failure ?? 'no-edit');
    if (surviving.every(({ o }) => o.edit === null)) return drop('todo-only');
    if (surviving.length === 1) recommended = null;
    if (recommended && (recommended.why.trim() === '' || wordCount(recommended.why) > MAX_REASON_WORDS)) return drop('why-too-long');
    if (wordCount(a.reason) > MAX_REASON_WORDS) return drop('reason-too-long');
    drafts[i] = {
      cause: c.cause, kind: c.target === 'comment' ? 'stale-comment' : a.kind, consequence: a.consequence, confidence: a.confidence,
      title: a.title, reason: a.reason, target: { path: c.path, startLine: c.startLine, endLine: c.endLine, text: c.text },
      options: surviving.map(({ o }) => o), recommended, evidence: a.evidence,
    };
  };

  const worker = async () => {
    while (!stopped && next < candidates.length) {
      const i = next++;
      await check(candidates[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(args.concurrency, candidates.length)) }, worker));
  if (next < candidates.length) drop('budget', candidates.length - next); // never sent
  return { drafts: drafts.filter((d): d is Draft => d !== null), dropped, errors };
}
