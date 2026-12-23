export type Level = 'recommended' | 'worth-adding' | 'optional';
export type DriftKind = 'stale-reference' | 'stale-claim' | 'stale-comment' | 'concept-shift' | 'missing-context' | 'polish';
export type Consequence = 'wrong-action' | 'incomplete' | 'cosmetic';
export type Confidence = 'high' | 'medium' | 'low';
export type Effort = 'low' | 'medium' | 'high';

/** 1-based inclusive lines of the head version. `before` is those lines joined with '\n'; `after` replaces them ('' deletes them). */
export interface Edit { path: string; startLine: number; endLine: number; before: string; after: string }
/** The statement an item is about: its lines in the head version and their text, which the proposal id fingerprints. */
export interface Target { path: string; startLine: number; endLine: number; text: string }
/** One way to fix an item (§4.5): edits the bot commits, or a one-line `todo` a person carries out; never both. */
export interface Option { id: string; title: string; edits: Edit[]; todo: string | null }
/** The option the bot would pick, as an index into `options`, with a one-line why. */
export interface Recommendation { option: number; why: string }
export interface Proposal { id: string; level: Level; kind: DriftKind; title: string; reason: string; cause: string;
  targets: Target[]; options: Option[]; recommended: Recommendation | null }
export interface DraftOption { title: string; edit: Edit | null; todo: string | null }
/** One model finding before grouping. */
export interface Draft { cause: string; kind: DriftKind; consequence: Consequence; confidence: Confidence; title: string; reason: string;
  target: Target; options: DraftOption[]; recommended: Recommendation | null; evidence: string }
/** Text quoted exactly from a file at head, with the lines it spans. */
export interface Quote { path: string; startLine: number; endLine: number; text: string }
/**
 * A lower doc or code that contradicts a binding statement of a higher doc (§4.4). "Make it fit" changes the PR: an edit in a lower doc
 * the bot may edit, else a todo. "The plan changed" updates the higher doc, where its tier allows it. With both, one is recommended.
 */
export interface Conflict { id: string; tier: string; higher: Quote; lower: Quote; reason: string;
  makeItFit: Option; planChanged: Option | null; recommended: { option: 'make-it-fit' | 'plan-changed'; why: string } | null }

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';
export interface DiffLine { type: '+' | '-' | ' '; text: string; oldLine: number | null; newLine: number | null }
export interface Hunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: DiffLine[] }
/** path: head path (for deleted files, the base path). oldPath: base path, null when added. */
export interface FileDiff { path: string; oldPath: string | null; status: FileStatus; binary: boolean; hunks: Hunk[] }

export interface RepoReader {
  readFile(sha: string, path: string): Promise<string | null>;               // null: missing, binary or not UTF-8
  listFiles(sha: string): Promise<string[]>;                                 // sorted
  diff(baseSha: string, headSha: string): Promise<FileDiff[]>;               // merge-base diff, renames, 3 lines of context
  grepFiles(sha: string, word: string, pathspecs?: string[]): Promise<string[]>; // fixed-string whole-word; sorted paths
  commitDate(sha: string): Promise<Date>;
  changeSets(untilSha: string, since: Date): Promise<string[][]>;           // non-merge commits after `since`, newest first; sorted paths each
  lastCommitTouching(fromSha: string, toSha: string, path: string): Promise<string | null>; // newest commit in from..to touching path
}

/** One entry of the configured hierarchy (§3.5, §6.7). `draftPlanChanges` null takes the tier's default; `binds` null binds everything below. */
export interface TierEntry { tier: string; paths: string[]; block: boolean; draftPlanChanges: boolean | null; binds: string[] | null }

export interface Config {
  include: string[]; exclude: string[]; readOnly: string[]; keyDocs: string[];
  /** The tiers, top first; 'none' turns the conflict check off; null infers a hierarchy from the base branch's docs. */
  hierarchy: TierEntry[] | 'none' | null;
  commentLanguages: Array<'typescript' | 'javascript'>;
  maxProposals: number; maxConflicts: number; skipDrafts: boolean;
  /** A model per step; null leaves the step to the run's default model (AnalyzeInput.defaultModel). */
  model: { verify: string | null; missing: string | null; conflicts: string | null; effort: Effort };
}

export interface ModelUsage { calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number | null }
export type TokenUsage = Omit<ModelUsage, 'calls' | 'costUsd'>;
export interface ModelRequest {
  purpose: 'verify' | 'missing-find' | 'missing-edit' | 'tier-check' | 'cascade';
  model: string; effort: Effort; system: string; user: string;
  schema: Record<string, unknown>; maxOutputTokens: number;
}
export interface ModelResponse { value: unknown; usage: TokenUsage }
export interface ModelClient { complete(req: ModelRequest): Promise<ModelResponse> }

export interface Limits { maxDiffFiles: number; maxDiffLines: number; maxClaimChecks: number; maxConflictChecks: number; maxCascadeChecks: number; maxMissingItems: number; maxModelCalls: number; maxTokens: number; concurrency: number }
export const DEFAULT_LIMITS: Limits = { maxDiffFiles: 300, maxDiffLines: 20_000, maxClaimChecks: 25, maxConflictChecks: 12, maxCascadeChecks: 6, maxMissingItems: 5, maxModelCalls: 60, maxTokens: 400_000, concurrency: 4 };

export interface AnalyzeInput {
  repo: RepoReader; baseSha: string; headSha: string;
  pr: { title: string; body: string };
  config: Config; model: ModelClient; now: Date;
  /** The base branch's config: the hierarchy and the read-only paths that decide what binds come from here, never the head (§3.5, §6.6). */
  baseConfig: Config;
  /** The model for every step the config names none for: the workflow's `model` input or the provider's default. */
  defaultModel: string;
  rejectedIds?: ReadonlySet<string>;
  /** Conflicts dismissed on this PR (Not a conflict): left out before the cap, so they never hide one still open (§4.4). */
  dismissedIds?: ReadonlySet<string>; limits?: Partial<Limits>;
}
/**
 * What a run couldn't check: how many checks got no usable answer from the model, whether none got one, and the first reason. An analysis
 * that failed before any check has `checks: 0`.
 */
export interface FailedChecks { checks: number; all: boolean; reason: string }
/** The hierarchy a run used (§3.5): where it came from, its tiers, the PR's changes to its docs, and which tiers block (config only). */
export interface HierarchyReport {
  source: 'config' | 'inferred' | 'none'; tiers: string[];
  changedByPr: Array<{ tier: string; path: string; section: string }>; configChanged: boolean; blockingTiers: string[];
}
export interface AnalyzeResult {
  proposals: Proposal[]; omitted: number; notes: string[]; usage: ModelUsage;
  /** Conflicts with higher docs, higher tiers first, capped at `maxConflicts`; the rest are counted in `conflictsOmitted`. */
  conflicts: Conflict[]; conflictsOmitted: number; hierarchy: HierarchyReport;
  stats: { candidates: number; checked: number; drafts: number; dropped: Record<string, number> };
  /** Every cause this run saw, checked or not, sorted; null when the analysis failed. A later run resolves an item whose cause is gone (§5.3). */
  causes: string[] | null;
  /** Null when every check got an answer. A run that failed must never read as a clean one. */
  failed: FailedChecks | null;
}
