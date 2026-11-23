import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { analyze, DEFAULT_MODELS, GitRepo, loadConfig, PRICES, type BuiltInProvider, type Conflict, type Effort, type ModelClient, type Proposal } from '../engine/index.ts';
import { CachedModel } from './cache.ts';
import type { EvalCase, ExpectedHunk, Split } from './cases.ts';
import { mergeConflictLabels, readConflictLabels, writeConflictLabels, type ConflictLabelRow } from './conflict-labels.ts';
import { readLabelFile, writeLabelFile } from './csv.ts';
import { evalHome } from './home.ts';
import { formatLabels, mergeLabels, parseLabels, type LabelRow } from './labels.ts';
import { computeMetrics, keyHits, matchesKey, quotesKey, type CaseResult, type Metrics } from './score.ts';

/** `maxCostUsd` caps this run; `totalCapUsd` caps the eval's spend over all runs (D-20's $40 unless the owner raises it). */
export interface RunOptions { name: string; split: Split | 'all'; provider: BuiltInProvider; model?: string; effort?: Effort; maxCostUsd: number;
  totalCapUsd?: number; limit?: number; home?: string; gitDir?: string }
/** `model` is the run's default model: --model, else the provider's default. */
export interface RunMeta { runId: string; provider: BuiltInProvider; model: string; effort: Effort; stoppedAtBudget: boolean; spentUsd: number | null; maxCostUsd: number }

/** D-20: stop and ask the owner before the eval's total model spend passes this. */
export const TOTAL_CAP_USD = 40;

const pad = (n: number) => String(n).padStart(2, '0');
export const stamp = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
export const pct = (x: number | null) => (x === null ? '–' : `${Math.round(x * 100)} %`);
export const usd = (x: number | null) => (x === null ? 'unknown' : `$${x.toFixed(4)}`);

function table(title: string, m: Metrics): string {
  const r = m.recommended;
  const c = m.conflicts;
  return [
    `## ${title}`, '', '| Measure | Value |', '|---|---|',
    `| Cases | ${m.cases} |`,
    `| Proposals (Recommended / Worth adding / Optional) | ${m.byLevel.recommended} / ${m.byLevel['worth-adding']} / ${m.byLevel.optional} |`,
    `| Median proposals per case | ${m.medianProposals} |`,
    `| Key recall | ${pct(m.keyRecall)} |`,
    `| Recommended precision | ${pct(r.precision)} (n = ${r.labelled}${r.gateReady ? ', gate-ready' : ', not gate-ready: needs 30 labels'}) |`,
    `| Items with options (recommended judged right) | ${m.picks.items} (${m.picks.right} of ${m.picks.labelled} labelled) |`,
    `| Conflicts raised | ${c.raised} |`,
    `| Conflicts judged real | ${pct(c.precision)} (n = ${c.labelled}${c.gateReady ? ', gate-ready' : ', not gate-ready: needs 20 labels'}) |`,
    `| Quiet cases with a conflict | ${m.quiet.withConflict} of ${m.quiet.cases} |`,
    `| Seeded conflicts caught | ${m.seeded.caught} of ${m.seeded.cases} |`,
    `| Cost | ${usd(m.costUsd)} |`,
    `| Median time | ${(m.medianMs / 1000).toFixed(1)} s |`,
  ].join('\n');
}

/** The run's report: a dev table and a holdout table, plus the budget line when the run stopped there. */
export function renderReport(meta: RunMeta, dev: Metrics, holdout: Metrics): string {
  return [
    `# Eval run ${meta.runId}`, '',
    `Provider ${meta.provider}, model ${meta.model}, effort ${meta.effort}. Spent ${usd(meta.spentUsd)}.`,
    ...(meta.stoppedAtBudget ? ['', `Stopped at the budget of $${meta.maxCostUsd}.`] : []),
    '', table('Dev', dev), '', table('Holdout', holdout), '',
  ].join('\n');
}

/** A new labels.csv row for a proposal: where its recommended option points (else any option, else the item), and its options. */
export function freshRow(caseId: string, p: Proposal, expected: ExpectedHunk[]): LabelRow {
  const at = (p.recommended ? p.options[p.recommended.option]?.edits[0] : undefined) ?? p.options.flatMap((o) => o.edits)[0] ?? p.targets[0];
  return {
    case: caseId, proposal: p.id, level: p.level, path: at?.path ?? '', lines: at ? `${at.startLine}-${at.endLine}` : '', title: p.title, reason: p.reason,
    options: p.options.length, recommended: p.recommended ? 'ABC'[p.recommended.option] as LabelRow['recommended'] : '', pickOk: '',
    prelabel: matchesKey(p, expected) ? 'key-match' : 'no-key', label: '', textOk: '', notes: '',
  };
}

/** A new conflict-labels.csv row for a conflict: both quotes' places, its recommended option, and whether it quotes the key. */
export function freshConflictRow(caseId: string, c: Conflict, expectedHigher: ExpectedHunk[]): ConflictLabelRow {
  return {
    case: caseId, conflict: c.id, tier: c.tier, higherPath: c.higher.path, higherLines: `${c.higher.startLine}-${c.higher.endLine}`,
    lowerPath: c.lower.path, lowerLines: `${c.lower.startLine}-${c.lower.endLine}`, reason: c.reason, recommended: c.recommended?.option ?? '',
    prelabel: quotesKey(c, expectedHigher) ? 'key-match' : 'no-key', label: '', pickOk: '', notes: '',
  };
}

/** The owner's labels; none when labels.csv doesn't exist yet. Any other failure throws, so the labels are never written over. */
export async function readLabels(home: string): Promise<LabelRow[]> {
  const csv = await readLabelFile(join(home, 'labels.csv'));
  return csv === null ? [] : parseLabels(csv);
}

/** Replaces labels.csv through a temp file and keeps the previous copy as labels.csv.bak: the labels are the gate's evidence. */
export async function writeLabels(home: string, rows: LabelRow[]): Promise<void> {
  await writeLabelFile(join(home, 'labels.csv'), formatLabels(rows));
}

/** The eval's real model spend over all runs so far, from spend.json; nothing yet when the file doesn't exist. */
async function readSpend(home: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(join(home, 'spend.json'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  const total = (JSON.parse(text) as { totalUsd?: unknown }).totalUsd;
  if (typeof total !== 'number' || !Number.isFinite(total)) throw new Error(`spend.json in ${home} has no totalUsd number.`);
  return total;
}

/** Each split's metrics for a run's results, with the labels as they are now. */
export function splitMetrics(results: CaseResult[], labels: LabelRow[], conflictLabels: ConflictLabelRow[]): { dev: Metrics; holdout: Metrics } {
  const split = (s: Split) => computeMetrics(results.filter((r) => r.split === s), labels, conflictLabels);
  return { dev: split('dev'), holdout: split('holdout') };
}

/** Writes report.md from a run's results and the labels as they are now. */
export async function writeReport(runDir: string, meta: RunMeta, results: CaseResult[], labels: LabelRow[], conflictLabels: ConflictLabelRow[]): Promise<void> {
  const { dev, holdout } = splitMetrics(results, labels, conflictLabels);
  await writeFile(join(runDir, 'report.md'), renderReport(meta, dev, holdout));
}

/**
 * Replays the eval's cases through analyze with cached model calls. Stops before a case once the run's spend reaches
 * `maxCostUsd`, or the eval's total (spend.json, updated after every case) reaches `totalCapUsd`; it doesn't start at
 * all past the total line. Then writes results.json and report.md and merges new rows into labels.csv for the owner to label.
 */
export async function runEval(opts: RunOptions, deps: { model: ModelClient; now?: () => Date }): Promise<{ runDir: string; stoppedAtBudget: boolean; results: CaseResult[] }> {
  const home = opts.home ?? evalHome(opts.name);
  // Cases built before the conflict cases (milestone 8) have neither field: they expect no conflict quote and aren't quiet cases.
  const cases = (JSON.parse(await readFile(join(home, 'cases.json'), 'utf8')) as EvalCase[])
    .map((c) => ({ ...c, expectedHigher: c.expectedHigher ?? [], quiet: c.quiet ?? false }));
  const { config } = loadConfig(await readFile(join(home, 'config.yml'), 'utf8'));
  if (opts.effort) config.model.effort = opts.effort;
  // --model sets the run's default model, else the provider's default; a step the config names a model for keeps it.
  const defaultModel = opts.model ?? DEFAULT_MODELS[opts.provider];
  for (const m of new Set([config.model.verify ?? defaultModel, config.model.missing ?? defaultModel, config.model.conflicts ?? defaultModel])) {
    if (!Object.hasOwn(PRICES, m)) throw new Error(`No price is known for the model ${m}, and the budget guard needs one.`);
  }

  const totalCap = opts.totalCapUsd ?? TOTAL_CAP_USD;
  const spentBefore = await readSpend(home);
  if (spentBefore >= totalCap) {
    throw new Error(`The eval has spent $${spentBefore.toFixed(2)}, which reaches the $${totalCap} line for total spend (D-20). `
      + 'Ask the owner before spending more; --total-cap raises the line.');
  }
  const budget = Math.min(opts.maxCostUsd, totalCap - spentBefore);

  const runId = `${stamp((deps.now ?? (() => new Date()))())}-${opts.provider}-${defaultModel}`;
  const runDir = join(home, 'runs', runId);
  const repo = new GitRepo(opts.gitDir ?? join(home, 'repo.git'));
  const model = new CachedModel(deps.model, join(home, 'cache'));
  const picked = cases.filter((c) => opts.split === 'all' || c.split === opts.split).slice(0, opts.limit ?? cases.length);

  // Both label files are read before any model call: one the owner's spreadsheet broke stops the run before anything is written.
  const labelsBefore = await readLabels(home);
  const conflictLabelsBefore = await readConflictLabels(home);
  const results: CaseResult[] = [];
  let spent = 0;
  let stoppedAtBudget = false;
  for (const c of picked) {
    if (spent >= budget) {
      stoppedAtBudget = true;
      break;
    }
    const started = performance.now();
    // The eval has one config, so it is the base config too: the case's hierarchy is resolved at its base commit (§3.5).
    const r = await analyze({ repo, baseSha: c.baseSha, headSha: c.headSha, pr: { title: c.title, body: c.body }, config, baseConfig: config, defaultModel, model,
      now: new Date(c.date) });
    spent += r.usage.costUsd ?? 0;
    // Recorded after every case, so a run that is stopped part-way still counts toward the total.
    await writeFile(join(home, 'spend.json'), `${JSON.stringify({ totalUsd: spentBefore + spent })}\n`);
    results.push({ caseId: c.id, split: c.split, type: c.type, proposals: r.proposals, conflicts: r.conflicts, quiet: c.quiet, expectedHigher: c.expectedHigher,
      keyHunks: c.expected.length, keyHit: keyHits(r.proposals, c.expected), usage: r.usage, ms: Math.round(performance.now() - started), notes: r.notes });
  }

  const meta: RunMeta = { runId, provider: opts.provider, model: defaultModel, effort: config.model.effort, stoppedAtBudget, spentUsd: spent,
    maxCostUsd: opts.maxCostUsd };
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'results.json'), `${JSON.stringify({ meta, results }, null, 2)}\n`);

  const byId = new Map(cases.map((c) => [c.id, c]));
  const fresh = results.flatMap((r) => r.proposals.map((p) => freshRow(r.caseId, p, byId.get(r.caseId)?.expected ?? [])));
  const labels = mergeLabels(labelsBefore, fresh);
  await writeLabels(home, labels);
  const conflictLabels = mergeConflictLabels(conflictLabelsBefore, results.flatMap((r) => r.conflicts.map((c) => freshConflictRow(r.caseId, c, r.expectedHigher))));
  await writeConflictLabels(home, conflictLabels);
  await writeReport(runDir, meta, results, labels, conflictLabels);
  return { runDir, stoppedAtBudget, results };
}
