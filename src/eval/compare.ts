import { pct, usd, type RunMeta } from './run.ts';
import type { Metrics } from './score.ts';

const rate = (n: number, of: number) => pct(of === 0 ? null : n / of);

/** The eval's runs side by side, one row per run and split, to choose a provider and model on accuracy and price (§6.5, §8). */
export function renderComparison(runs: Array<{ meta: RunMeta; dev: Metrics; holdout: Metrics }>): string {
  const row = (meta: RunMeta, split: 'dev' | 'holdout', m: Metrics) => `| ${[
    meta.runId, meta.provider, meta.model, split, m.cases, pct(m.keyRecall), `${pct(m.recommended.precision)} (n = ${m.recommended.labelled})`,
    `${pct(m.conflicts.precision)} (n = ${m.conflicts.labelled})`, rate(m.quiet.withConflict, m.quiet.cases), rate(m.seeded.caught, m.seeded.cases),
    m.medianProposals, usd(m.costUsd), `${(m.medianMs / 1000).toFixed(1)} s`,
  ].join(' | ')} |`;
  return [
    '# Eval comparison', '',
    '| Run | Provider | Model | Split | Cases | Key recall | Recommended precision | Conflict precision | Quiet with a conflict | Seeded caught | Median proposals | Cost | Median time |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...runs.flatMap(({ meta, dev, holdout }) => [row(meta, 'dev', dev), row(meta, 'holdout', holdout)]),
    '',
  ].join('\n');
}
