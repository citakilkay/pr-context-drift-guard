import { isDeepStrictEqual } from 'node:util';
import { assemble } from './assemble.ts';
import { classifyFile, type FileClass } from './classify.ts';
import { conflictCandidates } from './conflicts/candidates.ts';
import { computeDiffFacts } from './diff/facts.ts';
import { resolveHierarchy } from './hierarchy/infer.ts';
import { extractComments, type CodeComment } from './index/comments.ts';
import { indexDocument, type DocIndex, type IndexedDoc } from './index/markdown.ts';
import { BudgetedModel } from './model/budget.ts';
import { checkCascades } from './passes/cascade.ts';
import { checkPairs } from './passes/conflict.ts';
import { findMissingContext, unmentionedAdditions } from './passes/missing.ts';
import { verifyCandidates, type PassResult } from './passes/verify.ts';
import { coChangedDocs } from './shortlist/cochange.ts';
import { buildShortlist, ownRanges } from './shortlist/shortlist.ts';
import { DEFAULT_LIMITS, type AnalyzeInput, type AnalyzeResult, type Conflict, type Draft, type FailedChecks, type HierarchyReport } from './types.ts';

const MAX_DOC_BYTES = 300_000;
const MAX_DOCS = 2000;
const READ_CONCURRENCY = 8;
const MAX_ERROR_NOTES = 3;
const NO_PASS: PassResult = { drafts: [], dropped: {}, errors: [] };
const NO_HIERARCHY: HierarchyReport = { source: 'none', tiers: [], changedByPr: [], configChanged: false, blockingTiers: [] };

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

async function mapLimit<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

const mergeCounts = (...all: Array<Record<string, number>>) => {
  const out: Record<string, number> = {};
  for (const counts of all) for (const [k, v] of Object.entries(counts)) out[k] = (out[k] ?? 0) + v;
  return out;
};

/** The drop reasons of a check whose model call failed, or whose answer never matched the schema. */
const FAILED = ['model-error', 'bad-output'];

/**
 * The checks that got no usable answer. An answered check always leaves a finding or another drop reason, so with none of those, none
 * was answered.
 */
function failedChecks(passes: PassResult[], conflicts: number): FailedChecks | null {
  const dropped = Object.entries(mergeCounts(...passes.map((p) => p.dropped)));
  const count = (keep: (why: string) => boolean) => dropped.reduce((n, [why, k]) => n + (keep(why) ? k : 0), 0);
  const checks = count((why) => FAILED.includes(why));
  if (checks === 0) return null;
  const answered = conflicts + passes.reduce((n, p) => n + p.drafts.length, 0) + count((why) => why !== 'budget' && !FAILED.includes(why));
  return { checks, all: answered === 0, reason: passes.flatMap((p) => p.errors)[0] ?? 'the answers did not match the expected format' };
}

/**
 * A drift draft without the options that would reword or add to a doc whose tier allows no drafts (§3.5): there only reference
 * fixes are proposed. Null when that leaves no edit, or takes the recommended option.
 */
function withinTiers(d: Draft, allowsDrafts: (path: string) => boolean): Draft | null {
  if (d.kind === 'stale-reference') return d;
  const keep = d.options.map((o, i) => ({ o, i })).filter(({ o }) => o.edit === null || allowsDrafts(o.edit.path));
  if (keep.length === d.options.length) return d;
  if (keep.every(({ o }) => o.edit === null) || (d.recommended && !keep.some(({ i }) => i === d.recommended!.option))) return null;
  const recommended = d.recommended && keep.length > 1 ? { option: keep.findIndex(({ i }) => i === d.recommended!.option), why: d.recommended.why } : null;
  return { ...d, options: keep.map(({ o }) => o), recommended };
}

/** The engine's pipeline (§6.2): from a PR's base and head to conflicts with higher docs and ranked context-edit proposals. Never throws (D-07). */
export async function analyze(input: AnalyzeInput): Promise<AnalyzeResult> {
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  const model = new BudgetedModel(input.model, { maxCalls: limits.maxModelCalls, maxTokens: limits.maxTokens });
  const empty = { candidates: 0, checked: 0, drafts: 0, dropped: {} };
  try {
    const { repo, baseSha, headSha, config, baseConfig } = input;
    const notes: string[] = [];

    const diffs = await repo.diff(baseSha, headSha);
    const facts = await computeDiffFacts(diffs, repo, baseSha, headSha, config, limits);
    if (facts.skippedFiles.length > 0) {
      const shown = facts.skippedFiles.slice(0, 10).join(', ');
      notes.push(`Skipped ${facts.skippedFiles.length} file(s) over the size budget: ${shown}${facts.skippedFiles.length > 10 ? ', …' : ''}.`);
    }

    const headFiles = await repo.listFiles(headSha);
    const classes = new Map<string, FileClass>(headFiles.map((p) => [p, classifyFile(p, config)]));
    for (const d of diffs) if (!classes.has(d.path)) classes.set(d.path, classifyFile(d.path, config));

    // Plan and living context docs only: read-only docs are never read.
    const texts = new Map<string, string>();
    const docPaths = headFiles.filter((p) => {
      const c = classes.get(p)!;
      return c.role === 'context' && c.access !== 'read-only';
    });
    let skippedDocs = Math.max(0, docPaths.length - MAX_DOCS);
    const docs = new Map<string, IndexedDoc>();
    const read = await mapLimit(docPaths.slice(0, MAX_DOCS), READ_CONCURRENCY, async (path) => ({ path, text: await repo.readFile(headSha, path) }));
    for (const { path, text } of read) {
      if (text === null) continue;
      if (Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) {
        skippedDocs++;
        continue;
      }
      const cls = classes.get(path)!;
      if (cls.role !== 'context' || cls.access === 'read-only') continue;
      texts.set(path, text);
      docs.set(path, { path, access: cls.access, key: cls.key, format: cls.format, index: indexDocument(path, text, cls.format) });
    }
    if (skippedDocs > 0) notes.push(`Skipped ${skippedDocs} large context file(s).`);

    // The hierarchy and what binds come from the base branch (§3.5, §6.6): a PR can't change what binds it.
    const baseFiles = (await repo.listFiles(baseSha)).filter((p) => classifyFile(p, baseConfig).role !== 'excluded');
    const readOnlyAtBase = (p: string) => {
      const c = classifyFile(p, baseConfig);
      return c.role === 'context' && c.access === 'read-only';
    };
    const hierarchy = await resolveHierarchy(baseConfig.hierarchy, baseFiles, (p) => repo.readFile(baseSha, p), readOnlyAtBase);
    // Statements are read at head: binding tier docs even where the head config calls them read-only, and changed read-only docs,
    // whose changes are still checked against the tiers above (§3.5).
    const conflictDocs = new Map<string, { index: DocIndex }>(docs);
    const extra = [...new Set([...[...hierarchy.docs.values()].filter((d) => !d.readOnly).map((d) => d.path),
      ...facts.files.filter((f) => f.cls.role === 'context' && f.diff.status !== 'deleted').map((f) => f.diff.path)])].filter((p) => !docs.has(p));
    for (const { path, text } of await mapLimit(extra, READ_CONCURRENCY, async (path) => ({ path, text: await repo.readFile(headSha, path) }))) {
      if (text === null || Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) continue;
      const head = classes.get(path) ?? classifyFile(path, config);
      const base = classifyFile(path, baseConfig);
      const format = head.role === 'context' ? head.format : base.role === 'context' ? base.format : null;
      if (format === null) continue;
      texts.set(path, text);
      conflictDocs.set(path, { index: indexDocument(path, text, format) });
    }
    const changedByPr = diffs.flatMap((d) => {
      const placed = hierarchy.docs.get(d.path) ?? (d.oldPath === null ? undefined : hierarchy.docs.get(d.oldPath));
      if (!placed || placed.readOnly) return [];
      const changed = [...(facts.changedLines.get(d.path) ?? [])];
      const first = changed.length > 0 ? Math.min(...changed) : d.hunks[0]?.newStart ?? 0;
      const index = d.status === 'deleted' ? undefined : conflictDocs.get(d.path)?.index;
      const own = index ? ownRanges(index.sections).find((s) => s.startLine <= first && first <= s.endLine) : undefined;
      return [{ height: placed.height, tier: placed.tier, path: d.path, section: own?.heading ?? '' }];
    }).sort((a, b) => a.height - b.height || byText(a.path, b.path)).map(({ height: _, ...c }) => c);
    const configured = Array.isArray(baseConfig.hierarchy) ? baseConfig.hierarchy : [];
    const report: HierarchyReport = {
      source: hierarchy.source, tiers: hierarchy.tiers, changedByPr, configChanged: !isDeepStrictEqual(config.hierarchy, baseConfig.hierarchy),
      blockingTiers: hierarchy.source === 'config' ? hierarchy.tiers.filter((t) => configured.some((e) => e.tier === t && e.block)) : [],
    };

    const comments = new Map<string, CodeComment[]>();
    const changedCode = facts.files.filter((f) => f.cls.role === 'code' && f.diff.status !== 'deleted').map((f) => f.diff.path);
    for (const { path, text } of await mapLimit(changedCode, READ_CONCURRENCY, async (path) => ({ path, text: await repo.readFile(headSha, path) }))) {
      if (text === null) continue;
      texts.set(path, text);
      const found = extractComments(path, text);
      if (found) comments.set(path, found);
    }

    const prPaths = new Set(diffs.flatMap((d) => (d.oldPath !== null && d.oldPath !== d.path ? [d.path, d.oldPath] : [d.path])));
    const coChange = await coChangedDocs(repo, baseSha, facts.touchedPaths, new Set(docs.keys()), prPaths);
    const shortlist = await buildShortlist({ facts, docs, comments, coChange, headFiles: new Set(headFiles), texts, repo, headSha, limits });
    if (shortlist.unchecked > 0) notes.push(`${shortlist.unchecked} statement(s) were not checked (limit ${limits.maxClaimChecks} per run).`);
    const candidates = conflictCandidates({ hierarchy, facts, docs: conflictDocs, texts, drift: shortlist.candidates, limits });
    if (candidates.unchecked > 0) notes.push(`${candidates.unchecked} statement(s) in higher docs were not checked (limit ${limits.maxConflictChecks} per run).`);
    // Before the passes, so their causes are known even when the budget stops the missing-context pass.
    const unmentioned = await unmentionedAdditions(facts.additions, repo, headSha);
    const causes = [...new Set([...shortlist.causes, ...unmentioned.map((a) => `missing:${a.key}`), ...candidates.causes])].sort(byText);

    // Pass order (§6.8): tier checks, higher tiers first, then the cascade, then verify, then missing context. Once the budget
    // stops a pass, the later ones are skipped and what they would have checked counts as not checked.
    const common = { model, effort: config.model.effort, now: input.now, concurrency: limits.concurrency };
    const conflictModel = config.model.conflicts ?? input.defaultModel;
    let stopped = false;
    const run = async <R extends { dropped: Record<string, number> }>(left: number, pass: () => Promise<R>, skipped: R): Promise<R> => {
      if (stopped) return { ...skipped, dropped: left > 0 ? { budget: left } : {} };
      const r = await pass();
      stopped = (r.dropped.budget ?? 0) > 0;
      return r;
    };
    const tier = await run(candidates.pairs.length, () => checkPairs({ pairs: candidates.pairs, hierarchy, facts, texts, classes, prChangedFiles: prPaths,
      pr: input.pr, modelName: conflictModel, ...common }), { conflicts: [], drafts: [], dropped: {}, errors: [] });
    const cascade = await run(candidates.cascades.length, () => checkCascades({ cascades: candidates.cascades, texts, classes, prChangedFiles: prPaths,
      modelName: conflictModel, ...common }), NO_PASS);
    const toVerify = shortlist.candidates.filter((c) => !candidates.routed.has(c.key));
    const verify = await run(toVerify.length, () => verifyCandidates({ candidates: toVerify, diffs: facts.files.map((f) => f.diff), texts, classes,
      prChangedFiles: prPaths, modelName: config.model.verify ?? input.defaultModel, pr: input.pr, ...common }), NO_PASS);
    const missing = await run(0, () => findMissingContext({ pr: input.pr, facts, unmentioned, docs, texts, classes, coChange,
      model, modelName: config.model.missing ?? input.defaultModel, effort: config.model.effort, maxItems: limits.maxMissingItems, now: input.now }), NO_PASS);

    const passes = [tier, cascade, verify, missing];
    const notChecked = passes.reduce((n, p) => n + (p.dropped.budget ?? 0), 0);
    if (notChecked > 0) notes.push(`Model calls stopped at the per-run limit; ${notChecked} statement(s) were not checked.`);
    const badOutput = passes.reduce((n, p) => n + (p.dropped['bad-output'] ?? 0), 0);
    if (badOutput > 0) notes.push(`${badOutput} model answer(s) didn't match the expected shape after a retry and were dropped.`);
    for (const message of passes.flatMap((p) => p.errors).slice(0, MAX_ERROR_NOTES)) notes.push(`Model error: ${message}`);

    // Drift drafts may only fix references in a tier without plan-change drafts; the tier check and the cascade already keep to that.
    const allowsDrafts = (path: string) => hierarchy.docs.get(path)?.draftPlanChanges ?? true;
    const limited: Record<string, number> = {};
    const drift = [...verify.drafts, ...missing.drafts].flatMap((d) => {
      const kept = withinTiers(d, allowsDrafts);
      if (kept === null) limited['no-drafts-in-tier'] = (limited['no-drafts-in-tier'] ?? 0) + 1;
      return kept === null ? [] : [kept];
    });
    const result = assemble([...tier.drafts, ...cascade.drafts, ...drift], { rejectedIds: input.rejectedIds ?? new Set(), maxProposals: config.maxProposals });

    // Conflicts dismissed on this PR go before the cap, and the cap is the base branch's, so neither a dismissal nor the PR's own
    // config can push a blocking conflict out of sight (§5.4).
    const height = (c: Conflict) => hierarchy.docs.get(c.higher.path)?.height ?? 0;
    const dismissed = input.dismissedIds ?? new Set<string>();
    if (tier.conflicts.some((c) => dismissed.has(c.id))) limited['dismissed-before'] = tier.conflicts.filter((c) => dismissed.has(c.id)).length;
    const ranked = tier.conflicts.filter((c) => !dismissed.has(c.id)).map((c, i) => ({ c, i })).sort((a, b) => height(a.c) - height(b.c) || a.i - b.i).map(({ c }) => c);
    const failed = (verify.dropped.budget ?? 0) + (verify.dropped['model-error'] ?? 0);
    return {
      proposals: result.proposals, omitted: result.omitted, notes, usage: model.usage,
      conflicts: ranked.slice(0, baseConfig.maxConflicts), conflictsOmitted: Math.max(0, ranked.length - baseConfig.maxConflicts), hierarchy: report,
      stats: {
        candidates: shortlist.candidates.length, checked: shortlist.candidates.length - failed,
        drafts: passes.reduce((n, p) => n + p.drafts.length, 0),
        dropped: mergeCounts(...passes.map((p) => p.dropped), limited, result.dropped),
      },
      causes, failed: failedChecks(passes, tier.conflicts.length),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { proposals: [], omitted: 0, notes: [`Analysis failed: ${reason}`], usage: model.usage,
      conflicts: [], conflictsOmitted: 0, hierarchy: NO_HIERARCHY, stats: empty, causes: null, failed: { checks: 0, all: true, reason } };
  }
}
