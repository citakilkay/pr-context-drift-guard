import { execFile } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { z } from 'zod';
import { createModelClient, KEY_ENV, loadConfig, parseProvider, type Effort, type Proposal } from '../engine/index.ts';
import { findCandidates, materializeCase, selectCases, type EvalCase } from './cases.ts';
import { findHigherDocCandidates, materializeSeeded, selectHigher, selectQuiet } from './conflict-cases.ts';
import { readConflictLabels, writeConflictLabels } from './conflict-labels.ts';
import { renderComparison } from './compare.ts';
import { loadDotEnv } from './dotenv.ts';
import { evalHome } from './home.ts';
import { applyAnswers, renderReviewPage, ReviewAnswers, ReviewQuestionSchema, reviewData, type ReviewQuestion } from './review.ts';
import { readLabels, runEval, splitMetrics, stamp, writeLabels, writeReport, type RunMeta } from './run.ts';
import type { CaseResult } from './score.ts';

const USAGE = `Usage:
  npm run eval -- init --name <n> --source <repo path> --config <yml>
  npm run eval -- cases --name <n> [--count 30] [--max-pairs 6] [--higher 20] [--quiet 0] [--seeded]
  npm run eval -- run --name <n> --split dev|holdout|all [--provider anthropic|openai|gemini|deepseek] [--model m] [--effort low|medium|high] [--max-cost 5] [--total-cap 40] [--limit n]
  npm run eval -- report --name <n> --run <runId>
  npm run eval -- compare --name <n> --runs <runId,runId,…>
  npm run eval -- review --name <n> [--apply <answers.json>]`;

class UsageError extends Error {}

const positiveInt = (value: string, flag: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} must be a whole number`);
  return n;
};

async function init(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, source: { type: 'string' }, config: { type: 'string' } } });
  if (!values.name || !values.source || !values.config) throw new UsageError('init needs --name, --source and --config');
  const home = evalHome(values.name);
  await mkdir(home, { recursive: true });
  await promisify(execFile)('git', ['clone', '--bare', '--no-hardlinks', values.source, join(home, 'repo.git')]);
  await copyFile(values.config, join(home, 'config.yml'));
  console.log(`Set up ${home}`);
}

/** A seed file in <home>/seeded/ (D-26): a hand-made contradiction for the owner to confirm. */
const SeedSchema = z.object({
  id: z.string(), base: z.string(), files: z.record(z.string(), z.string()), title: z.string(), body: z.string().default(''),
  expectedHigher: z.array(z.object({ path: z.string(), startLine: z.number().int().min(1), endLine: z.number().int().min(1) })),
});

async function cases(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, count: { type: 'string', default: '30' }, 'max-pairs': { type: 'string', default: '6' },
    higher: { type: 'string', default: '20' }, quiet: { type: 'string', default: '0' }, seeded: { type: 'boolean', default: false } } });
  if (!values.name) throw new UsageError('cases needs --name');
  const home = evalHome(values.name);
  const gitDir = join(home, 'repo.git');
  const { config, warnings } = loadConfig(await readFile(join(home, 'config.yml'), 'utf8'));
  for (const w of warnings) console.error(`Config: ${w}`);
  const candidates = await findCandidates(gitDir, config);
  const picked = selectCases(candidates, positiveInt(values.count, '--count'), positiveInt(values['max-pairs'], '--max-pairs'));
  const built: EvalCase[] = [];
  for (const c of picked) built.push(await materializeCase(gitDir, c, config));
  const drift = built.length;
  // Quiet cases the drift selection left out, when asked for (D-26): the gate needs 20 quiet cases, and the drift set stays as it is.
  let topUp = '';
  const quiet = positiveInt(values.quiet, '--quiet');
  if (quiet > 0) {
    const { picked: extra, available } = await selectQuiet(gitDir, candidates, new Set(picked.map((c) => c.commit)), quiet, config);
    for (const c of extra) built.push(await materializeCase(gitDir, c, config));
    topUp = `Quiet top-up: ${extra.length} added from ${available} quiet candidates left. `;
  }
  // Conflict cases (D-26): stripped higher-doc updates from the history, and, with --seeded, the seeds in <home>/seeded/.
  if (!Array.isArray(config.hierarchy)) console.log('No stripped higher-doc cases: config.yml states no hierarchy (see Plan 1 Task 17 Step 3c).');
  const higherCandidates = await findHigherDocCandidates(gitDir, config);
  for (const c of selectHigher(higherCandidates, positiveInt(values.higher, '--higher'))) built.push(await materializeCase(gitDir, c, config));
  let seeds = 0;
  if (values.seeded) {
    const dir = join(home, 'seeded');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
    for (const [i, f] of files.entries()) {
      const parsed = SeedSchema.safeParse(JSON.parse(await readFile(join(dir, f), 'utf8')));
      if (!parsed.success) throw new Error(`${join(dir, f)} is not a seed: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
      built.push({ ...await materializeSeeded(gitDir, parsed.data), split: i % 3 === 2 ? 'holdout' : 'dev' });
      seeds++;
    }
  }
  await writeFile(join(home, 'cases.json'), `${JSON.stringify(built, null, 2)}\n`);
  const count = (type: EvalCase['type'], list: Array<{ type: string }>) => list.filter((c) => c.type === type).length;
  const selected = built.slice(0, drift);
  console.log(`${drift} cases (${count('stripped-replay', selected)} stripped replays, ${count('doc-sync-pair', selected)} doc-sync pairs; `
    + `${selected.filter((c) => c.split === 'dev').length} dev, ${selected.filter((c) => c.split === 'holdout').length} holdout) `
    + `from ${count('stripped-replay', candidates)} replay and ${count('doc-sync-pair', candidates)} pair candidates. ${topUp}`
    + `Conflict cases: ${count('stripped-higher-doc', built)} stripped higher-doc (from ${higherCandidates.length} candidates), ${seeds} seeded; `
    + `${built.filter((c) => c.quiet).length} quiet.`);
}

async function run(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    name: { type: 'string' }, split: { type: 'string' }, provider: { type: 'string', default: 'anthropic' }, model: { type: 'string' },
    effort: { type: 'string' }, 'max-cost': { type: 'string', default: '5' }, 'total-cap': { type: 'string' }, limit: { type: 'string' },
  } });
  if (!values.name || !values.split) throw new UsageError('run needs --name and --split');
  if (values.split !== 'dev' && values.split !== 'holdout' && values.split !== 'all') throw new UsageError('--split must be dev, holdout or all');
  // Generic servers work but aren't evaluated (§6.5).
  const provider = parseProvider(values.provider);
  if (provider === null || provider === 'openai-compatible') throw new UsageError('--provider must be anthropic, openai, gemini or deepseek');
  if (values.effort !== undefined && !['low', 'medium', 'high'].includes(values.effort)) throw new UsageError('--effort must be low, medium or high');
  const maxCostUsd = Number(values['max-cost']);
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new UsageError('--max-cost must be a number of US dollars');
  // Only the owner raises the line for the eval's total spend (D-20).
  const totalCapUsd = values['total-cap'] === undefined ? undefined : Number(values['total-cap']);
  if (totalCapUsd !== undefined && (!Number.isFinite(totalCapUsd) || totalCapUsd < 0)) throw new UsageError('--total-cap must be a number of US dollars');
  const envFile = await loadDotEnv();
  const apiKey = process.env[KEY_ENV[provider]];
  if (!apiKey) throw new Error(`Set ${KEY_ENV[provider]} in ${envFile}, or in the environment, to run the eval.`);
  const out = await runEval(
    { name: values.name, split: values.split, provider, model: values.model, effort: values.effort as Effort | undefined, maxCostUsd, totalCapUsd,
      limit: values.limit === undefined ? undefined : positiveInt(values.limit, '--limit') },
    { model: createModelClient({ provider, apiKey }) },
  );
  console.log(`Ran ${out.results.length} case(s)${out.stoppedAtBudget ? ' and stopped at the budget' : ''}. Report: ${join(out.runDir, 'report.md')}`);
}

/**
 * A run's results. A run written before options (milestone 7), such as the early probe's, can't be scored with today's measures; one
 * written before conflicts (milestone 8) scores as a run that raised none. The conflict answer keys (`expectedHigher`, `quiet`) come
 * from cases.json as it is now, like the labels: the owner may extend a key after a run (Plan 1 Task 17 Step 5).
 */
async function readRun(home: string, runId: string): Promise<{ meta: RunMeta; results: CaseResult[] }> {
  const run = JSON.parse(await readFile(join(home, 'runs', runId, 'results.json'), 'utf8')) as { meta: RunMeta; results: Array<Partial<CaseResult> & CaseResult> };
  if (run.results.some((r) => r.proposals.some((p) => !Array.isArray((p as Partial<Proposal>).options)))) {
    throw new Error(`Run ${runId} was written before options (milestone 7), so it can't be scored now.`);
  }
  let current = new Map<string, EvalCase>();
  try {
    current = new Map((JSON.parse(await readFile(join(home, 'cases.json'), 'utf8')) as EvalCase[]).map((c) => [c.id, c]));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return { meta: run.meta, results: run.results.map((r) => {
    const c = current.get(r.caseId);
    return { ...r, type: r.type ?? 'stripped-replay', conflicts: r.conflicts ?? [], quiet: c?.quiet ?? r.quiet ?? false,
      expectedHigher: c?.expectedHigher ?? r.expectedHigher ?? [] };
  }) };
}

async function report(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, run: { type: 'string' } } });
  if (!values.name || !values.run) throw new UsageError('report needs --name and --run');
  const home = evalHome(values.name);
  const runDir = join(home, 'runs', values.run);
  const { meta, results } = await readRun(home, values.run);
  await writeReport(runDir, meta, results, await readLabels(home), await readConflictLabels(home));
  console.log(`Rebuilt ${join(runDir, 'report.md')}`);
}

async function compare(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, runs: { type: 'string' } } });
  const ids = (values.runs ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (!values.name || ids.length === 0) throw new UsageError('compare needs --name and --runs');
  const home = evalHome(values.name);
  const labels = await readLabels(home);
  const conflictLabels = await readConflictLabels(home);
  const runs: Parameters<typeof renderComparison>[0] = [];
  for (const id of ids) {
    const { meta, results } = await readRun(home, id);
    runs.push({ meta, ...splitMetrics(results, labels, conflictLabels) });
  }
  const path = join(home, `compare-${stamp(new Date())}.md`);
  await writeFile(path, renderComparison(runs));
  console.log(`Comparison: ${path}`);
}

/** The questions for the owner in <home>/review-questions.json; none when the file doesn't exist. */
async function readQuestions(path: string): Promise<ReviewQuestion[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const parsed = z.array(ReviewQuestionSchema).safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${path} isn't a list of review questions: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

/**
 * The owner labels on a page, never in the label files (Plan 1 Task 17 Step 5): `review` writes <home>/review.html, which saves the
 * answers to a file, and `review --apply` writes those answers into labels.csv, conflict-labels.csv and review-questions.json.
 * Don't apply while a run is going: a run writes the label files from the copy it read when it started.
 */
async function review(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, apply: { type: 'string' } } });
  if (!values.name) throw new UsageError('review needs --name');
  const home = evalHome(values.name);
  const questionsFile = join(home, 'review-questions.json');
  const questions = await readQuestions(questionsFile);
  if (values.apply !== undefined) {
    const parsed = ReviewAnswers.safeParse(JSON.parse(await readFile(values.apply, 'utf8')));
    if (!parsed.success) throw new Error(`${values.apply} isn't a review answers file: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    if (parsed.data.name !== values.name) throw new Error(`${values.apply} holds answers for ${parsed.data.name}, not ${values.name}.`);
    const out = applyAnswers({ labels: await readLabels(home), conflictLabels: await readConflictLabels(home), questions }, parsed.data);
    if (out.counts.labels > 0) await writeLabels(home, out.labels);
    if (out.counts.conflicts > 0) await writeConflictLabels(home, out.conflictLabels);
    if (out.counts.questions > 0) await writeFile(questionsFile, `${JSON.stringify(out.questions, null, 2)}\n`);
    console.log(`Applied ${out.counts.labels} proposal label(s), ${out.counts.conflicts} conflict label(s) and ${out.counts.questions} answer(s).`);
    return;
  }
  const runs: Array<{ id: string; results: CaseResult[] }> = [];
  for (const id of (await readdir(join(home, 'runs'))).sort()) {
    try {
      runs.push({ id, results: (await readRun(home, id)).results });
    } catch (err) {
      console.error(`Left out run ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const data = reviewData({ name: values.name, generated: new Date().toISOString(), cases: JSON.parse(await readFile(join(home, 'cases.json'), 'utf8')) as EvalCase[],
    labels: await readLabels(home), conflictLabels: await readConflictLabels(home), runs, questions });
  const path = join(home, 'review.html');
  await writeFile(path, renderReviewPage(data));
  console.log(`Review page: ${path} (${data.proposals.length} proposals, ${data.conflicts.length} conflicts, ${data.questions.length} questions)`);
}

const commands: Record<string, (args: string[]) => Promise<void>> = { init, cases, run, report, compare, review };

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  const run = command !== undefined && Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!run) {
    console.error(USAGE);
    return 1;
  }
  try {
    await run(args);
    return 0;
  } catch (err) {
    console.error(err instanceof UsageError ? `${err.message}\n${USAGE}` : err instanceof Error ? err.message : String(err));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
