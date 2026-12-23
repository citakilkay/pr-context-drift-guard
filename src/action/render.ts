import type { Conflict, Edit, Level, Option, Proposal, Quote } from '../engine/index.ts';
import { conflictOptions, encodeState, STICKY_MARKER, type State, type StoredConflict, type StoredProposal } from './state.ts';
import { boxKey, type Box } from './ticks.ts';

export const MAX_COMMENT_CHARS = 65_536;

const LEVEL_LABEL: Record<Level, string> = { recommended: 'Recommended', 'worth-adding': 'Worth adding', optional: 'Optional' };
const LEVEL_RANK: Record<Level, number> = { recommended: 0, 'worth-adding': 1, optional: 2 };
const LETTERS = 'ABC';
const TODO_NOTE = '_The bot can\'t make this change. Make it in this PR, and the bot checks again after your next push._';
const MAX_QUOTE = 80;
const MAX_NOTICES = 5;
const MAX_TITLE_FILES = 3;
const MAX_FAILURE = 200;
type Hide = 'none' | 'optional';

/** A code fence longer than any backtick run in the text, so the text can't close it early. */
export function fenceFor(text: string, info = ''): { open: string; close: string } {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return { open: `${ticks}${info}`, close: ticks };
}

/**
 * Model- and PR-influenced text on one line, with `<!--` neutralised. The checklist is parsed back from this comment,
 * so no title, reason, option, todo, why, path or note may form a line like `- [x] Apply A <!-- dg:apply:… -->`.
 */
const inline = (text: string) => text.replace(/\s*[\r\n]+\s*/g, ' ').replaceAll('<!--', '&lt;!--');
/** inline(), for text that starts a line: a leading ``` or ~~~ run is escaped so it can't open a code fence over the boxes. */
const lineStart = (text: string) => inline(text).replace(/^(\s*)(`{3,}|~{3,})/, '$1\\$2');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cut = (text: string, max = MAX_QUOTE) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** inline() in a code span whose backtick run is longer than any in the text. */
const codeSpan = (text: string) => {
  const t = inline(text);
  const ticks = '`'.repeat(Math.max(1, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${t}${pad}${ticks}`;
};
const where = (q: Quote) => `\`${inline(q.path)}\` ${q.startLine === q.endLine ? `line ${q.startLine}` : `lines ${q.startLine}–${q.endLine}`}`;
/** A conflict's title (§5.1): its tier and the higher quote, cut to 80 characters. */
const conflictTitle = (c: Conflict) => `Goes against the ${inline(c.tier)}: "${cut(inline(c.higher.text))}"`;
/** The files an item is about: those the recommended option edits, else option 0, else the first target. Past three, they are counted. */
const filesOf = (p: Proposal) => {
  const edited = [p.recommended ? p.options[p.recommended.option] : undefined, p.options[0]].find((o) => o && o.edits.length > 0)?.edits;
  const files = [...new Set((edited ?? p.targets.slice(0, 1)).map((e) => `\`${inline(e.path)}\``))];
  const more = files.length - MAX_TITLE_FILES;
  return files.slice(0, MAX_TITLE_FILES).join(', ') + (more > 0 ? ` and ${plural(more, 'more file')}` : '');
};

/** Every line of the edit: Accept commits exactly what is shown here, so nothing is cut short. */
function diffBlock(e: Edit): string[] {
  const side = (text: string, sign: '-' | '+') => (text === '' ? [] : text.split('\n').map((l) => `${sign}${l}`));
  const body = [...side(e.before, '-'), ...side(e.after, '+')].join('\n');
  const f = fenceFor(body, 'diff');
  return [`\`${inline(e.path)}\` lines ${e.startLine}–${e.endLine}`, '', f.open, body, f.close];
}

const editDetails = (summary: string, o: Option) => [`<details><summary>${summary}</summary>`, '', ...o.edits.flatMap((e) => [...diffBlock(e), '']), '</details>', ''];
const proposedEdit = (o: Option) => editDetails('Proposed edit', o);

/**
 * One item (§5.1): its options and boxes. One option keeps Accept and Reject; several get a letter each, the recommended label, an
 * Apply box per edit option and the why. An item whose diffs are hidden gets no boxes: a reviewer can only apply text they can see (D-07).
 */
function checklistItem(p: StoredProposal, n: number, ticks: ReadonlySet<string> | undefined, showDiff: boolean): string[] {
  const box = (label: string, b: Box) => `- [${ticks?.has(boxKey(b)) ? 'x' : ' '}] ${label} <!-- dg:${boxKey(b)} -->`;
  const reject = box('Reject', { kind: 'reject', id: p.id });
  const out = [`**${n}. ${filesOf(p)}: ${inline(p.title)}**`, lineStart(p.reason), ''];
  if (p.options.length === 1) {
    const only = p.options[0]!;
    if (!showDiff) return [...out, '_The proposed edit is too large to show in this comment, so it can\'t be accepted here._', ''];
    return [...out, ...proposedEdit(only), box('Accept', { kind: 'apply', id: p.id, option: only.id }), reject, ''];
  }
  for (const [i, o] of p.options.entries()) {
    const letter = LETTERS[i]!;
    out.push(`**${letter}. ${inline(o.title)}**${p.recommended?.option === i ? ' · recommended' : ''}`, '');
    if (o.todo !== null) out.push(lineStart(o.todo), '', TODO_NOTE, '');
    else if (showDiff) out.push(...proposedEdit(o), box(`Apply ${letter}`, { kind: 'apply', id: p.id, option: o.id }), '');
  }
  if (p.recommended) out.push(`Why ${LETTERS[p.recommended.option]}: ${inline(p.recommended.why)}`, '');
  return showDiff ? [...out, reject, ''] : [...out, '_These options are too large to show in this comment, so none can be applied here._', ''];
}

/**
 * One open conflict (§4.4, §5.1): its title, reason and quotes, its lettered options ("Make it fit", then "The plan changed" where the
 * tier allows it) with an Apply box per edit option, the why, and Not a conflict. Its edits are always shown: the size guard drops a
 * conflict rather than hide a draft it keeps a box for.
 */
function conflictItem(c: StoredConflict, n: number, ticks: ReadonlySet<string> | undefined): string[] {
  const box = (label: string, b: Box) => `- [${ticks?.has(boxKey(b)) ? 'x' : ' '}] ${label} <!-- dg:${boxKey(b)} -->`;
  const pick = c.recommended === null ? -1 : c.recommended.option === 'make-it-fit' ? 0 : 1;
  const out = [`**${n}. ${conflictTitle(c)}**`, lineStart(c.reason), `${where(c.higher)}; this PR: ${where(c.lower)}: ${codeSpan(cut(c.lower.text))}`, ''];
  for (const [i, o] of conflictOptions(c).entries()) {
    const letter = LETTERS[i]!;
    out.push(`**${letter}. ${inline(o.title)}**${pick === i ? ' · recommended' : ''}`, '');
    if (o.todo !== null) out.push(lineStart(o.todo), '', TODO_NOTE, '');
    else out.push(...editDetails(o === c.planChanged ? `Draft (updates ${inline(o.edits[0]!.path)})` : 'Proposed edit', o), box(`Apply ${letter}`, { kind: 'apply', id: c.id, option: o.id }), '');
  }
  if (c.recommended) out.push(`Why ${LETTERS[pick]}: ${inline(c.recommended.why)}`, '');
  if (c.planChanged === null) out.push(`If the ${inline(c.tier)} really changed, update it yourself in this PR.`, '');
  return [...out, box('Not a conflict', { kind: 'dismiss', id: c.id }), ''];
}

/** "applied B in <sha>" for an item with several options, "applied in <sha>" for one. */
function appliedLine(item: { appliedSha: string | null; appliedOption: string | null }, options: Option[]): string {
  if (!item.appliedSha) return 'applied with a suggestion commit';
  const i = options.length > 1 ? options.findIndex((o) => o.id === item.appliedOption) : -1;
  return `applied ${i >= 0 ? `${LETTERS[i]} ` : ''}in ${inline(item.appliedSha)}`;
}
const resolvedLine = (sha: string | null) => (sha ? `resolved by ${inline(sha.slice(0, 7))}` : 'no longer needed');

/** The higher-doc and config notices (§4.4, §3.5): reports with nothing to fix. */
function notices(s: State): string[] {
  const h = s.hierarchy;
  const out: string[] = [];
  if (h && h.changedByPr.length > 0) {
    const lines = h.changedByPr.slice(0, MAX_NOTICES)
      .map((c) => `**This PR changes a higher doc:** \`${inline(c.path)}\`${c.section === '' ? '' : ` §${inline(c.section)}`} (${inline(c.tier)}).`);
    if (h.changedByPr.length > MAX_NOTICES) lines.push(`…and ${h.changedByPr.length - MAX_NOTICES} more.`);
    if (!s.failed?.all) lines.push('Docs below it were checked against the new text.');
    out.push(lines.join('\n'), '');
  }
  if (h?.configChanged) out.push('**The hierarchy config changes in this PR.** The new hierarchy applies once it is merged.', '');
  return out;
}

/** What the last run couldn't check, said in the open and not under Notes: a run that failed must never read as a clean one. */
function failureLine(s: State, items: number): string[] {
  if (!s.failed) return [];
  const { checks, all, reason } = s.failed;
  const at = s.headSha.slice(0, 7);
  const why = `(${codeSpan(cut(inline(reason), MAX_FAILURE))})`;
  const what = !all ? `**At ${at}, ${plural(checks, 'check')} got no usable answer from the model** ${why}, so something may be missing here.`
    : `**This PR was not checked at ${at}:** ${checks === 0 ? 'the analysis failed' : 'the model gave no usable answer'} ${why}.`
      + (items > 0 ? ' The items below are from an earlier run.' : '');
  return [`${what} Push again or re-run the workflow to retry.`, ''];
}

/** The hierarchy line (§3.5), when a conflict, a cascade proposal or a higher-doc notice is shown. */
function hierarchyLine(s: State): string[] {
  const h = s.hierarchy;
  if (!h || h.source === 'none') return [];
  const involved = s.conflicts.length > 0 || h.changedByPr.length > 0 || s.proposals.some((p) => p.status === 'pending' && p.cause.startsWith('cascade:'));
  if (!involved) return [];
  const from = h.source === 'config' ? `from \`${inline(s.configPath)}\`` : 'inferred from the repository\'s docs';
  return [`Hierarchy, ${from}: ${[...h.tiers.map(inline), 'code'].join(' → ')}`, ''];
}

function compose(s: State, ticks: ReadonlySet<string> | undefined, hide: Hide): string {
  const pending = s.proposals.filter((p) => p.status === 'pending');
  const checklist = pending.filter((p) => p.inlineCommentId === null);
  const open = s.conflicts.filter((c) => c.status === 'open');
  const out = [STICKY_MARKER];
  if (pending.length === 0 && open.length === 0) {
    out.push(`## Context Drift Guard: ${s.failed?.all ? 'not checked' : 'no open items'}`, '', ...notices(s), ...failureLine(s, 0));
    if (!s.failed) out.push(`Checked ${s.headSha.slice(0, 7)}. Nothing in this PR leaves the context out of date.`, '');
  } else {
    const counts = [open.length > 0 ? plural(open.length, 'conflict') : null, pending.length > 0 ? plural(pending.length, 'proposal') : null];
    const files = new Set(pending.flatMap((p) => p.options.flatMap((o) => o.edits.map((e) => e.path)))).size;
    const higher = new Set(open.map((c) => c.higher.path)).size;
    const what = [open.length > 0 ? `goes against ${plural(higher, 'higher doc')}` : null,
      pending.length > 0 ? `changes things that ${plural(files, 'context file')} describe${files === 1 ? 's' : ''}` : null];
    out.push(`## Context Drift Guard: ${counts.filter((c) => c !== null).join(', ')}`, '', ...notices(s), ...failureLine(s, pending.length + open.length),
      `This PR ${what.filter((w) => w !== null).join(' and ')}. `
      + 'Tick **Accept**, or **Apply** under the option you want, and the bot commits it to this branch. '
      + 'Where an item has options, the bot marks the one it recommends. '
      + (open.length > 0 ? 'Tick **Not a conflict** and that conflict won\'t be raised again on this PR unless its quoted text changes. ' : '')
      + 'Tick **Reject** and it won\'t be proposed again on this PR. '
      + 'Or make your own change in this PR: the bot checks again after your next push.', '');
  }

  const conflicts = open.filter((c) => c.inlineCommentId === null);
  if (conflicts.length > 0) {
    out.push('### Conflicts', '');
    conflicts.forEach((c, i) => out.push(...conflictItem(c, i + 1, ticks)));
  }

  let n = 0;
  for (const [level, heading] of [['recommended', '### Recommended'], ['worth-adding', '### Worth adding']] as const) {
    const items = checklist.filter((p) => p.level === level);
    if (items.length === 0) continue;
    out.push(heading, '');
    for (const p of items) out.push(...checklistItem(p, ++n, ticks, true));
  }
  const optional = checklist.filter((p) => p.level === 'optional');
  if (optional.length > 0) {
    out.push(`<details><summary>Optional (${optional.length})</summary>`, '');
    for (const p of optional) out.push(...checklistItem(p, ++n, ticks, hide === 'none'));
    out.push('</details>', '');
  }

  const inlined = [...pending.filter((p) => p.inlineCommentId !== null).map((p) => `${filesOf(p)} (${inline(p.title)})`),
    ...open.filter((c) => c.inlineCommentId !== null).map((c) => `\`${inline(c.lower.path)}\` (conflict with the ${inline(c.tier)})`)];
  if (inlined.length > 0) out.push(`Also posted inline: ${inlined.join('; ')}.`, '');

  const applied = [...s.conflicts.filter((c) => c.status === 'applied').map((c) => `- ✅ Conflict with the ${inline(c.tier)}: ${appliedLine(c, conflictOptions(c))}`),
    ...s.proposals.filter((p) => p.status === 'applied').map((p) => `- ✅ ${inline(p.title)}: ${appliedLine(p, p.options)}`)];
  if (applied.length > 0) out.push('### Applied', '', ...applied, '');
  const resolved = [...s.conflicts.filter((c) => c.status === 'resolved').map((c) => `- Conflict with the ${inline(c.tier)}: ${resolvedLine(c.resolvedSha)}`),
    ...s.proposals.filter((p) => p.status === 'resolved').map((p) => `- ${inline(p.title)}: ${resolvedLine(p.resolvedSha)}`)];
  if (resolved.length > 0) out.push(`<details><summary>Resolved (${resolved.length})</summary>`, '', ...resolved, '', '</details>', '');
  const dismissed = s.conflicts.filter((c) => c.status === 'dismissed');
  if (dismissed.length > 0) out.push(`<details><summary>Dismissed (${dismissed.length})</summary>`, '', ...dismissed.map((c) => `- ${conflictTitle(c)}`), '', '</details>', '');
  for (const [status, label] of [['rejected', 'Rejected'], ['outdated', 'Outdated']] as const) {
    const items = s.proposals.filter((p) => p.status === status);
    if (items.length > 0) out.push(`<details><summary>${label} (${items.length})</summary>`, '', ...items.map((p) => `- ${inline(p.title)}`), '', '</details>', '');
  }
  if (s.conflictsOmitted > 0) out.push(`${s.conflictsOmitted} more conflict(s) were left out by the limit.`, '');
  if (s.omitted > 0) out.push(`${s.omitted} more proposal(s) were left out by the limit.`, '');
  out.push(...hierarchyLine(s));
  if (s.notes.length > 0) out.push(`<details><summary>Notes (${s.notes.length})</summary>`, '', ...s.notes.map((note) => `- ${inline(note)}`), '', '</details>', '');
  out.push(encodeState(s));
  return out.join('\n');
}

/**
 * The sticky comment (§5.1). `ticks` are box keys to show ticked. Over GitHub's size limit it hides Optional diffs (those items lose
 * their boxes), then drops pending Optional items, then drops the lowest-ranked pending item one at a time, then open conflicts from
 * the lowest tier up; a conflict's draft is never hidden. The embedded state always matches the text.
 */
export function renderComment(s: State, opts: { ticks?: ReadonlySet<string> } = {}): string {
  let state = s;
  let hide: Hide = 'none';
  let body = compose(state, opts.ticks, hide);
  const drop = (gone: StoredProposal[]) => {
    state = { ...state, proposals: state.proposals.filter((p) => !gone.includes(p)), omitted: state.omitted + gone.length };
  };
  if (body.length > MAX_COMMENT_CHARS) {
    hide = 'optional';
    body = compose(state, opts.ticks, hide);
  }
  if (body.length > MAX_COMMENT_CHARS) {
    drop(state.proposals.filter((p) => p.status === 'pending' && p.level === 'optional'));
    body = compose(state, opts.ticks, hide);
  }
  while (body.length > MAX_COMMENT_CHARS) {
    const pending = state.proposals.filter((p) => p.status === 'pending');
    if (pending.length === 0) break;
    const lowest = pending.reduce((low, p) => (LEVEL_RANK[p.level] >= LEVEL_RANK[low.level] ? p : low));
    drop([lowest]);
    body = compose(state, opts.ticks, hide);
  }
  const height = (c: StoredConflict) => {
    const i = state.hierarchy?.tiers.indexOf(c.tier) ?? -1;
    return i < 0 ? Number.POSITIVE_INFINITY : i;
  };
  while (body.length > MAX_COMMENT_CHARS) {
    const open = state.conflicts.filter((c) => c.status === 'open');
    if (open.length === 0) break;
    const lowest = open.reduce((low, c) => (height(c) >= height(low) ? c : low));
    state = { ...state, conflicts: state.conflicts.filter((c) => c !== lowest), conflictsOmitted: state.conflictsOmitted + 1 };
    body = compose(state, opts.ticks, hide);
  }
  return body;
}

/** An inline review comment for a conflict whose one option is a make-it-fit edit (§5.2): its tier and reason, then the suggestion. */
export function renderConflictSuggestion(c: Conflict): string {
  const after = c.makeItFit.edits[0]!.after;
  const f = fenceFor(after, 'suggestion');
  return `**Conflict with the ${inline(c.tier)}:** ${inline(c.reason)}\n\n${f.open}\n${after}\n${f.close}\n<!-- dg:inline:${c.id} -->`;
}

/** An inline review comment for a single-option proposal: the level and reason, then a GitHub suggestion block with the new text. */
export function renderSuggestion(p: Proposal): string {
  const after = p.options[0]!.edits[0]!.after;
  const f = fenceFor(after, 'suggestion');
  return `**${LEVEL_LABEL[p.level]}:** ${inline(p.reason)}\n\n${f.open}\n${after}\n${f.close}\n<!-- dg:inline:${p.id} -->`;
}
