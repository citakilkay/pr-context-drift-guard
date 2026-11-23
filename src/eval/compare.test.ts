import { expect, it } from 'vitest';
import { renderComparison } from './compare.ts';
import type { RunMeta } from './run.ts';
import type { Metrics } from './score.ts';

const metrics = (over: Partial<Metrics> = {}): Metrics => ({ cases: 3, byLevel: { recommended: 1, 'worth-adding': 0, optional: 0 }, medianProposals: 1,
  keyRecall: 0.5, recommended: { labelled: 0, correct: 0, precision: null, gateReady: false }, picks: { items: 0, labelled: 0, right: 0 },
  conflicts: { raised: 0, labelled: 0, real: 0, precision: null, gateReady: false }, quiet: { cases: 0, withConflict: 0 }, seeded: { cases: 0, caught: 0 },
  costUsd: 0.0123, medianMs: 2500, ...over });
const run = (provider: RunMeta['provider'], model: string) => ({
  meta: { runId: `20261020-120000-${provider}-${model}`, provider, model, effort: 'medium' as const, stoppedAtBudget: false, spentUsd: 0.02, maxCostUsd: 5 },
  dev: metrics(),
  holdout: metrics({ cases: 2, costUsd: null, recommended: { labelled: 4, correct: 3, precision: 0.75, gateReady: false },
    conflicts: { raised: 3, labelled: 2, real: 1, precision: 0.5, gateReady: false }, quiet: { cases: 4, withConflict: 1 }, seeded: { cases: 2, caught: 2 } }),
});

it('compares runs side by side, one row per run and split', () => {
  const md = renderComparison([run('anthropic', 'claude-sonnet-5-5'), run('deepseek', 'deepseek-flash')]);
  expect(md).toContain('| Run | Provider | Model | Split | Cases | Key recall | Recommended precision | Conflict precision | Quiet with a conflict | Seeded caught | Median proposals | Cost | Median time |');
  expect(md.split('\n').filter((l) => l.startsWith('| 2026'))).toHaveLength(4);
});
it('shows the cost in dollars or as unknown, the precisions with their label counts, and the conflict rates', () => {
  const md = renderComparison([run('deepseek', 'deepseek-flash')]);
  expect(md).toContain('| 20261020-120000-deepseek-deepseek-flash | deepseek | deepseek-flash | dev | 3 | 50 % | – (n = 0) | – (n = 0) | – | – | 1 | $0.0123 | 2.5 s |');
  expect(md).toContain('| 20261020-120000-deepseek-deepseek-flash | deepseek | deepseek-flash | holdout | 2 | 50 % | 75 % (n = 4) | 50 % (n = 2) | 25 % | 100 % | 1 | unknown | 2.5 s |');
});
