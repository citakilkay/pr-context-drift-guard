import { applyEdits, classifyFile, isAgentFile, loadConfig, splitText, validateEdit, type Edit, type Option } from '../engine/index.ts';
import type { Logger, Summary } from './analyze-run.ts';
import { NotFastForwardError, type PrApi } from './github-api.ts';
import { relocate } from './locate.ts';
import { setConflictsCheck } from './check.ts';
import { renderComment } from './render.ts';
import { conflictOptions, decodeState, STICKY_MARKER, type ConflictStatus, type State, type Status } from './state.ts';
import { chooseTicks, parseTicks } from './ticks.ts';

/** A comment edit. `previousBody` is the body before the edit, when GitHub sends it; it tells which ticks came last. */
export interface CommentEvent { prNumber: number; commentId: number; commentBody: string; previousBody: string | null;
  commentAuthor: string; sender: string; senderType: string }
export interface ApplyRunDeps { api: PrApi; pushApi: PrApi; event: CommentEvent; botLogin: string; configPath: string; summary: Summary; log: Logger }
export interface ApplyOutcome { applied: string[]; rejected: string[]; outdated: string[]; dismissed: string[]; commitSha: string | null; ignored: string | null }

const WRITERS = new Set(['admin', 'maintain', 'write']);
const BRANCH_MOVED = 'The branch moved during the apply; tick again to retry.';
const LETTERS = 'ABC';

/** A picked option of a proposal or, with `tier`, of a conflict; `title` names the item in the commit message. */
interface Queued { id: string; title: string; options: Option[]; option: Option; tier: string | null }
interface Prepared { ready: Array<Queued & { edits: Edit[] }>; outdated: Queued[]; texts: Map<string, string> }

const overlaps = (a: Edit, b: Edit) => a.path === b.path && a.startLine <= b.endLine && b.startLine <= a.endLine;
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const commitFailed = (err: unknown) => `The accepted edits could not be committed (${oneLine(err instanceof Error ? err.message : String(err))}). `
  + 'The workflow needs contents: write, or a push-token that can push to this branch; tick again to retry.';

/**
 * Apply mode (comment edits, §6.3): commits the option ticked Accept or Apply on each proposal and conflict, records the proposals
 * ticked Reject and the conflicts ticked Not a conflict, and updates the conflicts check when a tier blocks (§5.4). One choice per
 * item (D-27): of several ticks the latest wins, and equally recent ones are cleared with a note. Every edit is re-read and
 * re-validated against the PR head through the API; PR code is never checked out or run. Never throws.
 */
export async function runApply(d: ApplyRunDeps): Promise<ApplyOutcome> {
  const out: ApplyOutcome = { applied: [], rejected: [], outdated: [], dismissed: [], commitSha: null, ignored: null };
  const ignore = (why: string): ApplyOutcome => ({ ...out, ignored: why });
  try {
    const { event } = d;
    if (!event.commentBody.includes(STICKY_MARKER)) return ignore('not the drift-guard comment');
    if (event.commentAuthor !== d.botLogin) {
      d.log.warning(`Context Drift Guard: the comment is by ${oneLine(event.commentAuthor)}, but this job's github-token belongs to ${d.botLogin}. Pass the same github-token to both jobs.`);
      return ignore('not the drift-guard comment');
    }
    // The bot's own updates never add a tick. With a personal github-token its owner is the bot too, and their new tick counts.
    const before = event.previousBody === null ? null : parseTicks(event.previousBody);
    const newTick = before !== null && [...parseTicks(event.commentBody)].some((key) => !before.has(key));
    if (event.senderType === 'Bot' || (event.sender === d.botLogin && !newTick)) return ignore('edited by a bot');
    if (!WRITERS.has(await d.api.role(event.sender))) return ignore('sender lacks write access');
    let pull = await d.api.getPull(event.prNumber);
    if (pull.isFork) return ignore('fork pull request');
    // Decide from the comment as it is now: the event's copy can be stale when runs queue up (a later tick, an earlier
    // apply, a fresh analysis). The event is only the trigger.
    const live = (await d.api.listComments(event.prNumber)).find((c) => c.id === event.commentId);
    if (!live || live.userLogin !== d.botLogin || !live.body.includes(STICKY_MARKER)) return ignore('not the drift-guard comment');
    const state = decodeState(live.body);
    if (!state) return ignore('no state');

    // Only pending checklist items in the bot's own state are acted on, and only on an option they hold that has edits.
    const { chosen, ambiguous } = chooseTicks(parseTicks(live.body), parseTicks(event.commentBody), before);
    const notes: string[] = [];
    const next = new Map<string, { status: Status; appliedSha?: string; appliedOption?: string }>();
    const nextConflict = new Map<string, { status: ConflictStatus; appliedSha?: string; appliedOption?: string }>();
    const stale = new Set<string>(); // conflicts whose picked option no longer fits the file: they stay open, their tick cleared
    const queued: Queued[] = [];
    for (const p of state.proposals) {
      if (p.status !== 'pending' || p.inlineCommentId !== null) continue;
      const box = chosen.get(p.id);
      if (ambiguous.has(p.id)) notes.push(`More than one box is ticked for "${oneLine(p.title)}"; tick one.`);
      else if (box?.kind === 'reject') next.set(p.id, { status: 'rejected' });
      else if (box?.kind === 'apply') {
        const option = p.options.find((o) => o.id === box.option);
        if (option && option.edits.length > 0) queued.push({ id: p.id, title: oneLine(p.title), options: p.options, option, tier: null });
      }
    }
    for (const c of state.conflicts) {
      if (c.status !== 'open' || c.inlineCommentId !== null) continue;
      const box = chosen.get(c.id);
      const options = conflictOptions(c);
      if (ambiguous.has(c.id)) notes.push(`More than one box is ticked for the conflict with the ${oneLine(c.tier)}; tick one.`);
      else if (box?.kind === 'dismiss') nextConflict.set(c.id, { status: 'dismissed' });
      else if (box?.kind === 'apply') {
        const option = options.find((o) => o.id === box.option);
        if (option && option.edits.length > 0) queued.push({ id: c.id, title: `Conflict with the ${oneLine(c.tier)}`, options, option, tier: oneLine(c.tier) });
      }
    }

    // Each item is located and validated against the current head, whole or not at all.
    const prepare = async (headSha: string): Promise<Prepared> => {
      const { config } = loadConfig(await d.api.readFile(d.configPath, headSha));
      const changed = new Set(await d.api.changedFiles(event.prNumber));
      const texts = new Map<string, string>();
      const missing = new Set<string>();
      const claimed: Edit[] = [];
      const prepared: Prepared = { ready: [], outdated: [], texts };
      for (const q of queued) {
        const edits: Edit[] = [];
        const { option } = q;
        for (const e of option.edits) {
          if (!texts.has(e.path) && !missing.has(e.path)) {
            const text = await d.api.readFile(e.path, headSha);
            if (text === null) missing.add(e.path);
            else texts.set(e.path, text);
          }
          const text = texts.get(e.path);
          if (text === undefined) break;
          const file = splitText(text);
          const at = relocate(file, e.before, e.startLine);
          if (at === null) break;
          const moved = { ...e, ...at };
          if (validateEdit(moved, file, { cls: classifyFile(e.path, config), prChangedFile: changed.has(e.path), agentFile: isAgentFile(e.path) }) !== null) break;
          if (claimed.some((c) => overlaps(c, moved)) || edits.some((c) => overlaps(c, moved))) break;
          edits.push(moved);
        }
        if (edits.length === option.edits.length) {
          claimed.push(...edits);
          prepared.ready.push({ ...q, edits });
        } else prepared.outdated.push(q);
      }
      return prepared;
    };
    const commit = async (prepared: Prepared, headSha: string): Promise<string> => {
      const byFile = new Map<string, Edit[]>();
      for (const { edits } of prepared.ready) for (const e of edits) byFile.set(e.path, [...(byFile.get(e.path) ?? []), e]);
      const files = [...byFile].map(([path, edits]) => ({ path, text: applyEdits(prepared.texts.get(path)!, edits).text }));
      const n = prepared.ready.length;
      const line = ({ id, title, options, option }: Queued) => `- ${title} (${id})${options.length > 1 ? `, option ${LETTERS[options.indexOf(option)]}` : ''}`;
      const message = [`docs(drift-guard): apply ${n} accepted context edit${n === 1 ? '' : 's'}`, '', ...prepared.ready.map(line)].join('\n');
      return d.pushApi.commitFiles(pull.headRef, headSha, files, message);
    };

    if (queued.length > 0) {
      let prepared = await prepare(pull.headSha);
      let held = false; // nothing was committed, so the accepted items stay pending
      if (prepared.ready.length > 0) {
        try {
          out.commitSha = await commit(prepared, pull.headSha).catch(async (err: unknown) => {
            if (!(err instanceof NotFastForwardError)) throw err;
            // The branch moved: re-read the head, check every item again and try once more.
            pull = await d.api.getPull(event.prNumber);
            prepared = await prepare(pull.headSha);
            return prepared.ready.length > 0 ? commit(prepared, pull.headSha) : null;
          });
        } catch (err) {
          // Said on the PR, not only in the job log: the person who ticked Accept is looking there.
          held = true;
          notes.push(err instanceof NotFastForwardError ? BRANCH_MOVED : commitFailed(err));
          if (!(err instanceof NotFastForwardError)) d.log.warning(`Context Drift Guard: ${commitFailed(err)}`);
        }
      }
      if (!held) {
        for (const q of prepared.ready) (q.tier === null ? next : nextConflict).set(q.id, { status: 'applied', appliedSha: out.commitSha ?? undefined, appliedOption: q.option.id });
        for (const q of prepared.outdated) {
          if (q.tier === null) next.set(q.id, { status: 'outdated' });
          else {
            // A conflict has no outdated status: it stays open, and the next analyze run checks it again.
            stale.add(q.id);
            notes.push(`${oneLine(q.option.title)} for the conflict with the ${q.tier} no longer matches the file; the next run checks again.`);
          }
        }
      }
    }

    for (const p of state.proposals) {
      const change = next.get(p.id);
      if (change?.status === 'applied') out.applied.push(p.id);
      if (change?.status === 'rejected') out.rejected.push(p.id);
      if (change?.status === 'outdated') out.outdated.push(p.id);
    }
    for (const c of state.conflicts) {
      const change = nextConflict.get(c.id);
      if (change?.status === 'applied') out.applied.push(c.id);
      if (change?.status === 'dismissed') out.dismissed.push(c.id);
    }
    const changed: State = {
      ...state,
      proposals: state.proposals.map((p) => {
        const change = next.get(p.id);
        return change ? { ...p, status: change.status, appliedSha: change.appliedSha ?? p.appliedSha, appliedOption: change.appliedOption ?? p.appliedOption } : p;
      }),
      conflicts: state.conflicts.map((c) => {
        const change = nextConflict.get(c.id);
        return change ? { ...c, status: change.status, appliedSha: change.appliedSha ?? c.appliedSha, appliedOption: change.appliedOption ?? c.appliedOption } : c;
      }),
    };
    // GitHub holds the runs of a commit made with the built-in token until a person approves them, so the check is set here on the head as
    // it is now (§5.4, §6.3).
    const checkNote = await setConflictsCheck(d.api, out.commitSha ?? pull.headSha, changed, d.log);
    if (checkNote !== null) notes.push(checkNote);
    const newState: State = { ...changed, notes: [...new Set([...state.notes, ...notes])] };
    // Re-read just before writing, so a box ticked while this run worked keeps its tick. Ticks on an ambiguous item are
    // cleared, and so are those of an item this run acted on; an item held by a refused commit keeps its tick.
    const latest = (await d.api.listComments(event.prNumber)).find((c) => c.id === event.commentId);
    const done = (key: string) => { const id = key.split(':')[1]!; return ambiguous.has(id) || next.has(id) || nextConflict.has(id) || stale.has(id); };
    const carried = new Set([...parseTicks(latest?.body ?? live.body)].filter((key) => !done(key)));
    await d.api.updateComment(event.commentId, renderComment(newState, { ticks: carried }));

    d.summary.add([
      '### Context Drift Guard', '',
      `Applied ${out.applied.length}, rejected ${out.rejected.length}, outdated ${out.outdated.length}, conflicts dismissed ${out.dismissed.length}.`
        + `${out.commitSha ? ` Commit: ${out.commitSha}.` : ''}`,
      ...notes.map((n) => `- ${n}`),
    ].join('\n'));
    await d.summary.write();
    return out;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    d.log.warning(`Context Drift Guard failed: ${message}`);
    try {
      d.summary.add(`### Context Drift Guard\n\nContext Drift Guard failed: ${message}`);
      await d.summary.write();
    } catch {
      // the summary is best effort
    }
    return out;
  }
}
