import { isAgentFile } from '../classify.ts';
import type { DiffFacts } from '../diff/facts.ts';
import { isIdentifierShaped, STOPWORDS, tokenize } from '../diff/tokens.ts';
import { commentsForChange, type CodeComment } from '../index/comments.ts';
import { docLines, type Claim, type IndexedDoc, type Section } from '../index/markdown.ts';
import { proseOf } from '../index/refs.ts';
import type { Limits, RepoReader } from '../types.ts';
import type { CoChange } from './cochange.ts';

export type CandidateSource = 'ref-removed' | 'comment' | 'plan-mention' | 'mention' | 'co-change';
export interface Candidate {
  key: string;            // `${path}:${startLine}`
  cause: string; causeText: string; source: CandidateSource; priority: number;
  path: string; startLine: number; endLine: number; text: string; section: string;
  access: 'plan' | 'living'; keyDoc: boolean; target: 'doc' | 'comment';
  leading: boolean;       // a leading doc: plan access, or a glossary; only these get the concept-shift options (§3.3, §3.4)
  matched: string[]; codeExcerpt: string | null;
}
export interface ShortlistInput {
  facts: DiffFacts; docs: Map<string, IndexedDoc>; comments: Map<string, CodeComment[]>; coChange: CoChange[];
  headFiles: ReadonlySet<string>; texts: Map<string, string>; repo: RepoReader; headSha: string; limits: Limits;
}

const NON_DOCS = [':!*.md', ':!*.mdx', ':!*.mdc'];
const MAX_TOKEN_GREPS = 60;
const MAX_EXCERPT_LINES = 80;
const CO_CHANGE_LINES = 60;
const GENERIC_NAMES = new Set(['index', 'main', 'types', 'utils', 'util', 'test', 'spec', 'readme', 'config', 'constants', 'helpers', 'mod', 'lib']);
const SCRIPT_RUN = /^(?:npm|pnpm|yarn|bun) run (\S+)/;
const CI_WORD = /\bCI\b/;
const WORKFLOW_WORDS = /\b(?:workflows?|github actions)\b/i;
const WORD_CHAR = /[A-Za-z0-9_$]/;
const STOP = new Set([...STOPWORDS].map((w) => w.toLowerCase()));

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const bareName = (base: string) => (base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base);
const quoted = (names: string[]) => names.map((n) => `\`${n}\``).join(', ');
/** A file name that may stand for its path: 4 or more characters, and not a generic name such as `index` or `utils`. */
export const distinctive = (name: string) => name.length >= 4 && !GENERIC_NAMES.has(bareName(name).toLowerCase());

function normalize(path: string): string | null {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') out.push(seg);
    else if (out.pop() === undefined) return null;
  }
  return out.length > 0 ? out.join('/') : null;
}

/**
 * Finds the paths a path or link ref points to. The doc's folder is tried first, as an exact path; then the repo root,
 * where a ref matches a path that equals it, ends with `/` + ref, or (for a bare file name) has it as a distinctive basename.
 */
function pathIndex(paths: Iterable<string>) {
  const all = new Set(paths);
  const byBase = new Map<string, string[]>();
  for (const p of all) byBase.set(basename(p), [...(byBase.get(basename(p)) ?? []), p]);
  return (docPath: string, ref: string): Array<{ path: string; term: string }> => {
    const dir = docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/')) : '';
    const fromDoc = ref.startsWith('/') ? null : normalize(dir ? `${dir}/${ref}` : ref);
    if (fromDoc !== null && all.has(fromDoc)) return [{ path: fromDoc, term: fromDoc }];
    const fromRoot = normalize(ref);
    if (fromRoot === null) return [];
    const same = byBase.get(basename(fromRoot)) ?? [];
    if (fromRoot.includes('/')) return same.filter((p) => p === fromRoot || p.endsWith(`/${fromRoot}`)).map((path) => ({ path, term: fromRoot }));
    return distinctive(fromRoot) ? same.map((path) => ({ path, term: fromRoot })) : [];
  };
}

interface ClaimTerms {
  values: string[];      // all terms: ref values, code and command tokens, identifier-shaped prose tokens
  pathRefs: string[];    // path and link ref values
  codeTokens: string[];  // tokens of code and command refs: 3 or more characters, not stopwords
  removable: string[];   // code-ref tokens and env names: what a removed token makes stale
  commands: string[];
  prose: string;         // text outside code spans and links
}

function claimTerms(claim: Claim): ClaimTerms {
  const keep = (t: string) => t.length >= 3 && !STOP.has(t.toLowerCase());
  const t: ClaimTerms = { values: [], pathRefs: [], codeTokens: [], removable: [], commands: [], prose: proseOf(claim.text) };
  const envs: string[] = [];
  for (const r of claim.refs) {
    if (r.kind === 'path' || r.kind === 'link') t.pathRefs.push(r.value);
    else if (r.kind === 'env') envs.push(r.value);
    else {
      const tokens = tokenize(r.value).filter(keep);
      t.codeTokens.push(...tokens);
      if (r.kind === 'code') t.removable.push(...tokens);
      else t.commands.push(r.value);
    }
  }
  t.removable.push(...envs);
  t.values = [...new Set([...t.pathRefs, ...envs, ...t.codeTokens, ...tokenize(t.prose).filter(isIdentifierShaped)])];
  return t;
}

/** Each section's own lines: from its heading to the next heading of any level. */
export function ownRanges(sections: Section[]): Section[] {
  const sorted = [...sections].sort((a, b) => a.startLine - b.startLine);
  return sorted
    .map((s, i) => ({ ...s, endLine: Math.min(s.endLine, (sorted[i + 1]?.startLine ?? Number.POSITIVE_INFINITY) - 1) }))
    .filter((s) => s.endLine >= s.startLine);
}

/** The terms that occur in `text` as whole words, case-insensitively, prose included. */
export function wholeWordHits(text: string, terms: string[]): string[] {
  const hay = text.toLowerCase();
  const hits: string[] = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (needle === '') continue;
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
      if (!WORD_CHAR.test(hay[at - 1] ?? ' ') && !WORD_CHAR.test(hay[at + needle.length] ?? ' ')) {
        hits.push(term);
        break;
      }
    }
  }
  return hits.sort(byText);
}

/** A doc's lines: from its text when it was read, else rebuilt from its claims (lines outside any claim come back blank). */
function linesOf(doc: IndexedDoc, text: string | undefined): string[] {
  if (text !== undefined) return docLines(text);
  const lines: string[] = [];
  for (const c of doc.index.claims) c.text.split('\n').forEach((l, i) => { lines[c.startLine - 1 + i] = l; });
  return Array.from({ length: lines.length }, (_, i) => lines[i] ?? '');
}

const isLeading = (doc: IndexedDoc) => doc.access === 'plan' || /(^|\/)glossary\.mdx?$/i.test(doc.path);

function docCandidate(doc: IndexedDoc, claim: Claim, source: CandidateSource, priority: number, cause: string, causeText: string, matched: string[]): Candidate {
  return {
    key: `${doc.path}:${claim.startLine}`, cause, causeText, source, priority, path: doc.path, startLine: claim.startLine, endLine: claim.endLine,
    text: claim.text, section: claim.section, access: doc.access, keyDoc: doc.key, target: 'doc', leading: isLeading(doc), matched, codeExcerpt: null,
  };
}

/** Picks the statements worth asking the model about, without the model (§6.2 step 3), best first. */
export async function buildShortlist(input: ShortlistInput): Promise<{ candidates: Candidate[]; unchecked: number; causes: string[] }> {
  const { facts, docs, limits } = input;
  const found = new Map<string, Candidate>();
  // Every cause seen, including a claim's weaker ones and claims over the limit: an item whose cause is still here stays open (§5.3).
  const causes = new Set<string>();
  // A claim found by several sources keeps the highest priority and merges what matched.
  const add = (c: Candidate) => {
    causes.add(c.cause);
    const prev = found.get(c.key);
    if (!prev) {
      found.set(c.key, c);
      return;
    }
    const matched = [...new Set([...prev.matched, ...c.matched])].sort(byText);
    found.set(c.key, c.priority > prev.priority ? { ...c, matched } : { ...prev, matched });
  };
  const claims = [...docs.values()].flatMap((doc) => doc.index.claims.map((claim) => ({ doc, claim, terms: claimTerms(claim) })));

  // ref-removed: links and paths to deleted or renamed files.
  const removedIndex = pathIndex(facts.removedPaths.filter((p) => !input.headFiles.has(p)));
  const renamedTo = new Map(facts.renamed.map((r) => [r.from, r.to]));
  for (const { doc, claim, terms } of claims) {
    const hits = [...new Set(terms.pathRefs.flatMap((ref) => removedIndex(doc.path, ref).map((m) => m.path)))].sort(byText);
    if (hits.length === 0) continue;
    const to = renamedTo.get(hits[0]!);
    const text = to ? `The PR renames \`${hits[0]}\` to \`${to}\`.` : `The PR deletes \`${hits[0]}\`.`;
    add(docCandidate(doc, claim, 'ref-removed', 100, `removed-path:${hits[0]}`, text, hits));
  }

  // ref-removed: `npm run <name>` for a removed script.
  const removedScripts = new Set(facts.scripts.removed);
  for (const { doc, claim, terms } of claims) {
    const names = [...new Set(terms.commands.map((c) => SCRIPT_RUN.exec(c)?.[1]).filter((n): n is string => n !== undefined && removedScripts.has(n)))].sort(byText);
    if (names.length > 0) add(docCandidate(doc, claim, 'ref-removed', 100, `removed-script:${names[0]}`, `The PR removes the npm script \`${names[0]}\`.`, names));
  }

  // ref-removed: code and env names the PR removed and the code no longer has. Grep the most-referenced first.
  const removedOnly = new Set([...facts.tokens.values()].filter((t) => t.removed && !t.added).map((t) => t.token));
  const references = new Map<string, number>();
  for (const { terms } of claims) for (const t of new Set(terms.removable)) if (removedOnly.has(t)) references.set(t, (references.get(t) ?? 0) + 1);
  const gone = new Set<string>();
  for (const [token] of [...references].sort((a, b) => b[1] - a[1] || byText(a[0], b[0])).slice(0, MAX_TOKEN_GREPS)) {
    if ((await input.repo.grepFiles(input.headSha, token, NON_DOCS)).length === 0) gone.add(token);
  }
  for (const { doc, claim, terms } of claims) {
    const names = [...new Set(terms.removable.filter((t) => gone.has(t)))].sort(byText);
    if (names.length > 0) add(docCandidate(doc, claim, 'ref-removed', 100, `removed-token:${names[0]}`, `The PR removes \`${names[0]}\`; it no longer appears in the code.`, names));
  }

  // comment: comments on, or attached to, changed code.
  for (const [path, comments] of input.comments) {
    const changed = facts.changedLines.get(path);
    if (!changed) continue;
    const lines = docLines(input.texts.get(path) ?? '');
    for (const c of commentsForChange(comments, changed)) {
      const at = c.attachedTo;
      const [s, e] = at ? [at.startLine, at.endLine] : [c.startLine, c.endLine];
      // The cause names the declaration, so a line shift above it keeps the cause and the item's id. A comment with no named
      // declaration falls back to its line, as `changed-code-at:`, which isDeterministicCause doesn't trust: a shift moves it.
      add({
        key: `${path}:${c.startLine}`, cause: at?.name ? `changed-code:${path}:${at.name}` : `changed-code-at:${path}:${s}`,
        causeText: `The PR changes the code this comment describes (${at?.name ? `\`${at.name}\`, ` : ''}lines ${s}–${e}).`,
        source: 'comment', priority: 90, path, startLine: c.startLine, endLine: c.endLine, text: c.text, section: at?.name ?? '',
        access: 'living', keyDoc: false, target: 'comment', leading: false, matched: at?.name ? [at.name] : [],
        codeExcerpt: at ? lines.slice(s - 1, Math.min(e, s + MAX_EXCERPT_LINES - 1)).join('\n') : null,
      });
    }
  }

  // plan-mention and mention: claims that share a term with what the PR touched.
  const tokenTerms = new Set(facts.tokens.keys());
  const touchedIndex = pathIndex(facts.touchedPaths);
  const pathTerms = new Set<string>();
  for (const p of facts.touchedPaths) {
    pathTerms.add(p);
    for (const name of [basename(p), bareName(basename(p))]) if (distinctive(name)) pathTerms.add(name);
  }
  for (const { doc, claim, terms } of claims) {
    if (claim.kind === 'heading') continue;
    const matched = new Set<string>();
    for (const v of terms.values) if (tokenTerms.has(v)) matched.add(v);
    for (const ref of terms.pathRefs) for (const m of touchedIndex(doc.path, ref)) matched.add(m.term);
    for (const t of terms.codeTokens) if (pathTerms.has(t)) matched.add(t);
    if (matched.size === 0) continue;
    const names = [...matched].sort(byText);
    const planLike = doc.access === 'plan' || doc.key;
    const priority = planLike ? 80 : names.length >= 2 ? 70 : 50;
    add(docCandidate(doc, claim, planLike ? 'plan-mention' : 'mention', priority, `touched:${names[0]}`, `The PR changes code that involves ${quoted(names.slice(0, 3))}.`, names));
  }

  // plan-mention: CI claims in key docs and agent files when a workflow is added or removed.
  const workflows = [...facts.additions.filter((a) => a.kind === 'workflow').map((a) => a.name), ...facts.removedPaths.filter((p) => p.startsWith('.github/workflows/'))].sort(byText);
  if (workflows.length > 0) {
    for (const { doc, claim, terms } of claims) {
      if (claim.kind === 'heading' || !(doc.key || isAgentFile(doc.path))) continue;
      if (!CI_WORD.test(terms.prose) && !WORKFLOW_WORDS.test(terms.prose)) continue;
      add(docCandidate(doc, claim, 'plan-mention', 80, 'touched:ci-workflows', `The PR adds or removes a CI workflow (\`${workflows[0]}\`).`, workflows));
    }
  }

  // co-change: the two best sections of each co-changed doc that hold no candidate yet.
  const allTerms = [...new Set([...tokenTerms, ...pathTerms])];
  for (const cc of input.coChange) {
    const doc = docs.get(cc.doc);
    if (!doc) continue;
    const lines = linesOf(doc, input.texts.get(cc.doc));
    const taken = [...found.values()].filter((c) => c.path === cc.doc);
    const picks = ownRanges(doc.index.sections)
      .filter((s) => !taken.some((c) => c.startLine <= s.endLine && s.startLine <= c.endLine))
      .map((s) => ({ s, hits: wholeWordHits(lines.slice(s.startLine - 1, s.endLine).join('\n'), allTerms) }))
      .filter((x) => x.hits.length > 0)
      .sort((a, b) => b.hits.length - a.hits.length || a.s.startLine - b.s.startLine)
      .slice(0, 2);
    for (const { s, hits } of picks) {
      const endLine = Math.min(s.endLine, s.startLine + CO_CHANGE_LINES - 1);
      add({
        key: `${cc.doc}:${s.startLine}`, cause: `co-change:${cc.doc}`,
        causeText: `This doc changed together with ${quoted(cc.with.slice(0, 3))} in ${cc.count} commits during the 180 days before this PR.`,
        source: 'co-change', priority: 60, path: cc.doc, startLine: s.startLine, endLine, text: lines.slice(s.startLine - 1, endLine).join('\n'),
        section: s.heading, access: doc.access, keyDoc: doc.key, target: 'doc', leading: isLeading(doc), matched: hits, codeExcerpt: null,
      });
    }
  }

  // Best first (D-29). Docs: references to removed things, then by the summed rarity of what they matched, where a term that `df`
  // of the doc candidates matched counts ln((candidates + 1) / df), then the old order. Comments on changed code take at most
  // two fifths of the checks while docs wait, and the rest when docs run out.
  const all = [...found.values()];
  const byOldOrder = (a: Candidate, b: Candidate) =>
    b.priority - a.priority || Number(b.keyDoc) - Number(a.keyDoc) || (a.access === b.access ? 0 : a.access === 'plan' ? -1 : 1)
    || b.matched.length - a.matched.length || byText(a.path, b.path) || a.startLine - b.startLine;
  const docCandidates = all.filter((c) => c.target === 'doc');
  const matchedOf = (c: Candidate) => [...new Set(c.matched.map((m) => m.toLowerCase()))].sort(byText);
  const holders = new Map<string, number>();
  for (const c of docCandidates) for (const m of matchedOf(c)) holders.set(m, (holders.get(m) ?? 0) + 1);
  const rarity = new Map(docCandidates.map((c) => [c.key, matchedOf(c).reduce((sum, m) => sum + Math.log((docCandidates.length + 1) / holders.get(m)!), 0)]));
  const removedFirst = (c: Candidate) => (c.source === 'ref-removed' ? 0 : 1);
  const rankedDocs = docCandidates.sort((a, b) => removedFirst(a) - removedFirst(b) || rarity.get(b.key)! - rarity.get(a.key)! || byOldOrder(a, b));
  const rankedComments = all.filter((c) => c.target === 'comment').sort(byOldOrder);
  const cap = limits.maxClaimChecks;
  const forComments = Math.min(rankedComments.length, Math.max(cap - rankedDocs.length, Math.floor((cap * 2) / 5)));
  const keptDocs = rankedDocs.slice(0, Math.max(0, cap - forComments));
  const kept = [...keptDocs.filter((c) => c.source === 'ref-removed'), ...rankedComments.slice(0, forComments), ...keptDocs.filter((c) => c.source !== 'ref-removed')];
  return { candidates: kept, unchecked: all.length - kept.length, causes: [...causes].sort(byText) };
}
