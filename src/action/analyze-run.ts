import { analyze, isDeterministicCause, loadConfig, splitText, type AnalyzeResult, type Edit, type Limits, type ModelClient, type Quote, type RepoReader } from '../engine/index.ts';
import { setConflictsCheck } from './check.ts';
import type { PrApi } from './github-api.ts';
import { inlineEligible } from './inline.ts';
import { containsText, relocate } from './locate.ts';
import { renderComment, renderConflictSuggestion, renderSuggestion } from './render.ts';
import { conflictOptions, decodeState, STICKY_MARKER, type State, type StoredConflict, type StoredProposal } from './state.ts';
import { parseTicks } from './ticks.ts';

export interface Summary { add(markdown: string): void; write(): Promise<void> }
export interface Logger { info(m: string): void; warning(m: string): void }
/** `defaultModel` serves every step the config names no model for; `provider` is the workflow's provider input. */
export interface AnalyzeRunDeps { api: PrApi; repo: RepoReader; model: ModelClient | null; defaultModel: string; provider: string;
  prNumber: number; configPath: string; botLogin: string; now: Date; summary: Summary; log: Logger; limits?: Partial<Limits> }
export interface AnalyzeOutcome { posted: 'none' | 'created' | 'updated'; inline: number; pending: number; skipped: 'fork' | 'draft' | 'no-key' | 'error' | null }

const MAX_HISTORY = 20;
const INLINE_FAILED = 'Inline suggestions could not be posted; they are listed below instead.';

const optionIds = (p: { options: Array<{ id: string }> }) => p.options.map((o) => o.id).join(',');
const conflictOptionIds = (c: StoredConflict | AnalyzeResult['conflicts'][number]) => conflictOptions(c).map((o) => o.id).join(',');
const targetKey = (t: { path: string; text: string }) => JSON.stringify([t.path, t.text]);

/**
 * The new state from this run's proposals and conflicts (§5.3, §6.10). A fresh proposal keeps a previous pending item's status, raised
 * commit and inline comment (the comment only while its options are unchanged). A previous pending item not proposed again is dropped
 * when a fresh one replaces it; moves to Resolved when a commit changed its targets (`ctx.changed`, which names
 * that commit) or its diff-derived cause is gone; and otherwise stays pending, since a run that didn't re-check it, or a model
 * that now answers differently with nothing changed, proves nothing. Pending items past the cap, carried ones last, count as
 * omitted. Applied, rejected, outdated and resolved items stay as history (the last 20).
 *
 * Conflicts follow the same rule. A fresh conflict dismissed before stays dismissed; one already open keeps its raised commit and,
 * while its options are unchanged, its inline comment. An open conflict not raised again is resolved when one of its quoted texts is
 * gone (`ctx.conflictsChanged`, naming the commit), and otherwise stays open. Open conflicts past `maxConflicts` count as omitted.
 */
export function mergeState(previous: State | null, result: AnalyzeResult,
  ctx: { headSha: string; extraNotes: string[]; maxProposals: number; changed: ReadonlyMap<string, string | null>;
    maxConflicts: number; configPath: string; conflictsChanged: ReadonlyMap<string, string | null> }): State {
  const prevPending = (previous?.proposals ?? []).filter((p) => p.status === 'pending');
  const byId = new Map(prevPending.map((p) => [p.id, p]));
  const fresh: StoredProposal[] = result.proposals.map((p) => {
    const prev = byId.get(p.id);
    return { ...p, status: 'pending', inlineCommentId: prev && optionIds(prev) === optionIds(p) ? prev.inlineCommentId : null,
      raisedSha: prev?.raisedSha ?? ctx.headSha, appliedSha: null, appliedOption: prev?.appliedOption ?? null, resolvedSha: null };
  });
  const freshIds = new Set(fresh.map((p) => p.id));
  const freshCauses = new Set(fresh.map((p) => p.cause));
  const freshTargets = new Set(fresh.flatMap((p) => p.targets.map(targetKey)));

  const carried: StoredProposal[] = [];
  const resolved: StoredProposal[] = [];
  // A fresh proposal replaces an item that shares one of its targets. A shared cause alone replaces only a missing-context
  // item, which is one per cause; other causes cover every statement that names the same thing.
  const replaced = (p: StoredProposal) => p.targets.some((t) => freshTargets.has(targetKey(t))) || (p.cause.startsWith('missing:') && freshCauses.has(p.cause));
  for (const p of prevPending) {
    if (freshIds.has(p.id) || replaced(p)) continue;
    if (ctx.changed.has(p.id)) resolved.push({ ...p, status: 'resolved', resolvedSha: ctx.changed.get(p.id) ?? null });
    else if (result.causes !== null && isDeterministicCause(p.cause) && !result.causes.includes(p.cause)) resolved.push({ ...p, status: 'resolved', resolvedSha: null });
    else carried.push(p);
  }

  const pending = [...fresh, ...carried];
  const history = [...(previous?.proposals ?? []).filter((p) => p.status !== 'pending' && !freshIds.has(p.id)), ...resolved].slice(-MAX_HISTORY);

  const prevConflicts = previous?.conflicts ?? [];
  const dismissed = new Set(prevConflicts.filter((c) => c.status === 'dismissed').map((c) => c.id));
  const openBefore = new Map(prevConflicts.filter((c) => c.status === 'open').map((c) => [c.id, c]));
  const freshConflicts: StoredConflict[] = result.conflicts.filter((c) => !dismissed.has(c.id)).map((c) => {
    const prev = openBefore.get(c.id);
    return { ...c, status: 'open', raisedSha: prev?.raisedSha ?? ctx.headSha, inlineCommentId: prev && conflictOptionIds(prev) === conflictOptionIds(c) ? prev.inlineCommentId : null,
      appliedSha: null, appliedOption: null, resolvedSha: null };
  });
  const freshConflictIds = new Set(freshConflicts.map((c) => c.id));
  const carriedConflicts: StoredConflict[] = [];
  const resolvedConflicts: StoredConflict[] = [];
  for (const c of openBefore.values()) {
    if (freshConflictIds.has(c.id)) continue;
    if (ctx.conflictsChanged.has(c.id)) resolvedConflicts.push({ ...c, status: 'resolved', resolvedSha: ctx.conflictsChanged.get(c.id) ?? null });
    else carriedConflicts.push(c);
  }
  const open = [...freshConflicts, ...carriedConflicts];
  const conflictHistory = [...prevConflicts.filter((c) => c.status !== 'open' && !freshConflictIds.has(c.id)), ...resolvedConflicts].slice(-MAX_HISTORY);
  return {
    v: 3, headSha: ctx.headSha, proposals: [...pending.slice(0, ctx.maxProposals), ...history],
    conflicts: [...open.slice(0, ctx.maxConflicts), ...conflictHistory],
    conflictsOmitted: result.conflictsOmitted + Math.max(0, open.length - ctx.maxConflicts), hierarchy: result.hierarchy, configPath: ctx.configPath, failed: result.failed,
    omitted: result.omitted + Math.max(0, pending.length - ctx.maxProposals), notes: [...result.notes, ...ctx.extraNotes],
  };
}

/** Analyze mode (pull request events): one sticky comment, inline suggestions where GitHub allows them, and a job summary. Never throws. */
export async function runAnalyze(d: AnalyzeRunDeps): Promise<AnalyzeOutcome> {
  const outcome: AnalyzeOutcome = { posted: 'none', inline: 0, pending: 0, skipped: null };
  const skip = async (skipped: AnalyzeOutcome['skipped'], note: string): Promise<AnalyzeOutcome> => {
    d.summary.add(`### Context Drift Guard\n\n${note}`);
    await d.summary.write();
    return { ...outcome, skipped };
  };
  try {
    const pull = await d.api.getPull(d.prNumber);
    if (pull.isFork) return await skip('fork', 'Skipped: pull requests from forks are not supported in v1.');
    const { config, warnings } = loadConfig(await d.repo.readFile(pull.headSha, d.configPath));
    const extraNotes = warnings.map((w) => `Config: ${w}`);
    // What binds comes from the base branch (§3.5, §6.6); its warnings were the base PR's to see, so only the head's become notes.
    const baseConfig = loadConfig(await d.repo.readFile(pull.baseSha, d.configPath)).config;
    if (pull.draft && config.skipDrafts) return await skip('draft', 'Skipped: draft pull request.');
    if (d.model === null) {
      d.log.warning('Context Drift Guard: this PR was not checked. No model key: set the api-key input.');
      return await skip('no-key', 'No model key: set the api-key input.');
    }

    const sticky = (await d.api.listComments(d.prNumber)).find((c) => c.userLogin === d.botLogin && c.body.includes(STICKY_MARKER));
    let previous = sticky ? decodeState(sticky.body) : null;

    const heads = new Map<string, Promise<string | null>>();
    const atHead = (path: string) => {
      if (!heads.has(path)) heads.set(path, d.repo.readFile(pull.headSha, path));
      return heads.get(path)!;
    };
    /**
     * The commit that changed an item's targets since it was raised: undefined while any target's text is still anywhere in its
     * file (moved is not fixed, and a grouped item half fixed is still open), null when the commit can't be named, for example
     * when the raised commit is gone. A grouped item names the commit that last touched its first target.
     */
    const changedBy = async (p: StoredProposal): Promise<string | null | undefined> => {
      for (const t of p.targets) {
        const text = await atHead(t.path);
        if (text !== null && containsText(splitText(text), t.text)) return undefined;
      }
      const first = p.targets[0];
      return first ? d.repo.lastCommitTouching(p.raisedSha, pull.headSha, first.path).catch(() => null) : undefined;
    };
    /**
     * The commit that changed a conflict's quoted text since it was raised: undefined while both quotes are still in their files (a
     * quote that only moved still holds), null when the commit can't be named. A quote is exact text, part of a line or several lines.
     */
    const conflictChangedBy = async (c: StoredConflict): Promise<string | null | undefined> => {
      const gone = async (q: Quote) => {
        const text = await atHead(q.path);
        return text === null || !splitText(text).lines.join('\n').includes(q.text);
      };
      const quote = (await gone(c.higher)) ? c.higher : (await gone(c.lower)) ? c.lower : null;
      return quote === null ? undefined : d.repo.lastCommitTouching(c.raisedSha, pull.headSha, quote.path).catch(() => null);
    };

    // Inline suggestions (§5.2): committed on GitHub means applied; a target changed by hand means resolved; a resolved
    // thread means rejected.
    if (previous?.proposals.some((p) => p.status === 'pending' && p.inlineCommentId !== null)) {
      const threads = new Set((await d.api.listReviewThreads(d.prNumber)).filter((t) => t.resolved).flatMap((t) => t.commentIds));
      const proposals: StoredProposal[] = [];
      for (const p of previous.proposals) {
        if (p.status !== 'pending' || p.inlineCommentId === null) {
          proposals.push(p);
          continue;
        }
        const e = p.options[0]!.edits[0]!;
        const text = await atHead(e.path);
        // A deletion leaves no text to find; anything else must be found where the suggestion put it (or be distinctive).
        const committed = text !== null && e.after !== '' && relocate(splitText(text), e.after, e.startLine) !== null;
        const by = committed ? undefined : await changedBy(p);
        if (committed) proposals.push({ ...p, status: 'applied', appliedSha: null, appliedOption: p.options[0]!.id });
        else if (by !== undefined) proposals.push({ ...p, status: 'resolved', resolvedSha: by });
        else if (threads.has(p.inlineCommentId)) proposals.push({ ...p, status: 'rejected' });
        else proposals.push(p);
      }
      previous = { ...previous, proposals };
    }
    // Inline conflicts, in the same order: the suggestion committed means applied, a quoted text changed means resolved, and a
    // resolved thread means dismissed (Not a conflict).
    if (previous?.conflicts.some((c) => c.status === 'open' && c.inlineCommentId !== null)) {
      const threads = new Set((await d.api.listReviewThreads(d.prNumber)).filter((t) => t.resolved).flatMap((t) => t.commentIds));
      const conflicts: StoredConflict[] = [];
      for (const c of previous.conflicts) {
        const e = c.makeItFit.edits[0];
        if (c.status !== 'open' || c.inlineCommentId === null || !e) {
          conflicts.push(c);
          continue;
        }
        const text = await atHead(e.path);
        const committed = text !== null && e.after !== '' && relocate(splitText(text), e.after, e.startLine) !== null;
        const by = committed ? undefined : await conflictChangedBy(c);
        if (committed) conflicts.push({ ...c, status: 'applied', appliedSha: null, appliedOption: c.makeItFit.id });
        else if (by !== undefined) conflicts.push({ ...c, status: 'resolved', resolvedSha: by });
        else if (threads.has(c.inlineCommentId)) conflicts.push({ ...c, status: 'dismissed' });
        else conflicts.push(c);
      }
      previous = { ...previous, conflicts };
    }

    const rejectedIds = new Set((previous?.proposals ?? []).filter((p) => p.status === 'rejected').map((p) => p.id));
    const dismissedIds = new Set((previous?.conflicts ?? []).filter((c) => c.status === 'dismissed').map((c) => c.id));
    const result = await analyze({
      repo: d.repo, baseSha: pull.baseSha, headSha: pull.headSha, pr: { title: pull.title, body: pull.body }, config, baseConfig, model: d.model,
      defaultModel: d.defaultModel, now: d.now, rejectedIds, dismissedIds, limits: d.limits,
    });
    const changed = new Map<string, string | null>();
    for (const p of previous?.proposals ?? []) {
      if (p.status !== 'pending' || p.inlineCommentId !== null) continue;
      const by = await changedBy(p);
      if (by !== undefined) changed.set(p.id, by);
    }
    const conflictsChanged = new Map<string, string | null>();
    for (const c of previous?.conflicts ?? []) {
      if (c.status !== 'open' || c.inlineCommentId !== null) continue;
      const by = await conflictChangedBy(c);
      if (by !== undefined) conflictsChanged.set(c.id, by);
    }
    let state = mergeState(previous, result, { headSha: pull.headSha, extraNotes, maxProposals: config.maxProposals, changed,
      maxConflicts: baseConfig.maxConflicts, configPath: d.configPath, conflictsChanged });

    // Only an item with one option of one edit can be a GitHub suggestion; one with several stays in the comment (§5.2). A conflict
    // goes inline only when its one option is a make-it-fit edit.
    const candidates = state.proposals.filter((p) => p.status === 'pending' && p.inlineCommentId === null && p.options.length === 1 && p.options[0]!.edits.length === 1);
    const conflictCandidates = state.conflicts.filter((c) => c.status === 'open' && c.inlineCommentId === null && c.planChanged === null && c.makeItFit.edits.length === 1);
    // A diff that fails here (the analysis has noted why) only means no suggestions this run.
    const diffs = candidates.length + conflictCandidates.length > 0 ? await d.repo.diff(pull.baseSha, pull.headSha).catch(() => null) : null;
    if (diffs !== null) {
      // A carried item's lines can be stale: a suggestion there would replace other text, so its edit must still be in place.
      const inPlace = async (e: Edit) => {
        const text = await atHead(e.path);
        return text !== null && splitText(text).lines.slice(e.startLine - 1, e.endLine).join('\n') === e.before;
      };
      const eligible: Array<{ id: string; edit: Edit; body: string }> = [];
      for (const p of candidates) {
        const e = p.options[0]!.edits[0]!;
        if (inlineEligible(e, diffs) && await inPlace(e)) eligible.push({ id: p.id, edit: e, body: renderSuggestion(p) });
      }
      for (const c of conflictCandidates) {
        const e = c.makeItFit.edits[0]!;
        if (inlineEligible(e, diffs) && await inPlace(e)) eligible.push({ id: c.id, edit: e, body: renderConflictSuggestion(c) });
      }
      if (eligible.length > 0) {
        // The bot's inline comments by their text, the newest winning. One already there, from a run that couldn't record its id, is taken
        // over and not posted again.
        const byBody = async () => new Map((await d.api.listReviewComments(d.prNumber)).filter((c) => c.userLogin === d.botLogin).reverse().map((c) => [c.body, c.id]));
        try {
          let ids = await byBody();
          const fresh = eligible.filter((x) => !ids.has(x.body));
          if (fresh.length > 0) {
            await d.api.createReview(d.prNumber, pull.headSha, fresh.map(({ edit: e, body }) => ({ path: e.path, startLine: e.startLine, line: e.endLine, body })));
            ids = await byBody().catch(() => ids);
          }
          // A comment GitHub doesn't list yet has no id: its item is in the checklist as well this time, and the next run takes it over.
          const commentFor = new Map(eligible.flatMap((x) => (ids.has(x.body) ? [[x.id, ids.get(x.body)!] as const] : [])));
          state = { ...state, proposals: state.proposals.map((p) => (commentFor.has(p.id) ? { ...p, inlineCommentId: commentFor.get(p.id)! } : p)),
            conflicts: state.conflicts.map((c) => (c.status === 'open' && commentFor.has(c.id) ? { ...c, inlineCommentId: commentFor.get(c.id)! } : c)) };
          outcome.inline = eligible.length;
        } catch {
          state = { ...state, notes: [...state.notes, INLINE_FAILED] };
        }
      }
    }

    // The conflicts check is set here, before the comment, so a missing permission is said on the PR (§5.4, D-07).
    const checkNote = await setConflictsCheck(d.api, pull.headSha, state, d.log);
    if (checkNote !== null) state = { ...state, notes: [...state.notes, checkNote] };

    const pending = state.proposals.filter((p) => p.status === 'pending');
    const openConflicts = state.conflicts.filter((c) => c.status === 'open');
    outcome.pending = pending.length + openConflicts.length;
    if (sticky) {
      // Re-read the comment so a box ticked while this run was working survives the update. A reworded option has a new
      // option id, so a tick on its old text matches no box and is dropped.
      const latest = (await d.api.listComments(d.prNumber)).find((c) => c.id === sticky.id);
      await d.api.updateComment(sticky.id, renderComment(state, { ticks: parseTicks(latest?.body ?? sticky.body) }));
      outcome.posted = 'updated';
    } else if (state.proposals.length > 0 || state.conflicts.length > 0 || state.failed?.all) {
      await d.api.createComment(d.prNumber, renderComment(state));
      outcome.posted = 'created';
    }

    if (result.failed) {
      const { all, checks, reason } = result.failed;
      d.log.warning(`Context Drift Guard: ${all ? 'this PR was not checked' : `${checks} check(s) got no usable answer from the model`}. ${reason}`);
    }
    const count = (level: StoredProposal['level']) => pending.filter((p) => p.level === level).length;
    const u = result.usage;
    d.summary.add([
      '### Context Drift Guard', '',
      '| Conflicts | Recommended | Worth adding | Optional | Inline | Model calls | Tokens in / out | Cost |', '|---|---|---|---|---|---|---|---|',
      `| ${openConflicts.length} | ${count('recommended')} | ${count('worth-adding')} | ${count('optional')} | ${outcome.inline} | ${u.calls} | ${u.inputTokens} / ${u.outputTokens} | ${u.costUsd === null ? 'unknown price' : `$${u.costUsd.toFixed(4)}`} |`,
      '', result.hierarchy.source === 'none' ? 'Hierarchy: none' : `Hierarchy (${result.hierarchy.source}): ${[...result.hierarchy.tiers, 'code'].join(' → ')}`,
      '', `Provider ${d.provider}; models: verify ${config.model.verify ?? d.defaultModel}, missing context ${config.model.missing ?? d.defaultModel}, `
        + `conflicts ${config.model.conflicts ?? d.defaultModel}.`,
      ...(state.notes.length > 0 ? ['', ...state.notes.map((n) => `- ${n}`)] : []),
    ].join('\n'));
    await d.summary.write();
    return outcome;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    d.log.warning(`Context Drift Guard failed: ${message}`);
    try {
      d.summary.add(`### Context Drift Guard\n\nContext Drift Guard failed: ${message}`);
      await d.summary.write();
    } catch {
      // the summary is best effort
    }
    return { ...outcome, skipped: 'error' };
  }
}
