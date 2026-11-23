import { expect, it } from 'vitest';
import type { TierEntry } from '../types.ts';
import { hierarchyFromConfig } from './hierarchy.ts';

const E = (tier: string, paths: string[], p: Partial<TierEntry> = {}): TierEntry => ({ tier, paths, block: false, draftPlanChanges: null, binds: null, ...p });
const FILES = ['docs/CONCEPT.md', 'docs/plan/weather/00-OVERVIEW.md', 'docs/plan/news/00-OVERVIEW.md', 'docs/plan/weather/01-MVP.md',
  'apps/weather/src/a.ts', 'apps/news/src/b.ts', 'README.md', 'docs/research/notes.md'];
const H = hierarchyFromConfig([E('Concept', ['docs/CONCEPT.md']),
  E('Overview', ['docs/plan/weather/00-OVERVIEW.md'], { binds: ['docs/plan/weather/**', 'apps/weather/**'] }),
  E('Overview', ['docs/plan/news/00-OVERVIEW.md'], { binds: ['docs/plan/news/**', 'apps/news/**'] }),
  E('MVP and phases', ['docs/plan/*/0[1-9]-*.md'], { block: true })], FILES, (p) => p.startsWith('docs/research/'));

it('places base files by tier, top first, with per-tier defaults', () => {
  expect(H.source).toBe('config');
  expect(H.tiers).toEqual(['Concept', 'Overview', 'MVP and phases']);
  expect(H.docs.get('docs/CONCEPT.md')).toMatchObject({ height: 0, draftPlanChanges: false, block: false });
  expect(H.docs.get('docs/plan/weather/01-MVP.md')).toMatchObject({ height: 2, draftPlanChanges: true, block: true });
  expect(H.docs.has('README.md')).toBe(false);
});
it('lets a higher doc bind lower tiers, outside docs and code, on its own branch only', () => {
  expect(H.binds('docs/CONCEPT.md', 'apps/news/src/b.ts')).toBe(true);
  expect(H.binds('docs/plan/weather/00-OVERVIEW.md', 'docs/plan/weather/01-MVP.md')).toBe(true);
  expect(H.binds('docs/plan/weather/00-OVERVIEW.md', 'apps/news/src/b.ts')).toBe(false);
  expect(H.binds('docs/plan/weather/00-OVERVIEW.md', 'docs/plan/news/00-OVERVIEW.md')).toBe(false);   // same tier
  expect(H.binds('docs/plan/weather/01-MVP.md', 'docs/CONCEPT.md')).toBe(false);                     // upward
});
it('never lets a read-only doc bind', () => {
  const R = hierarchyFromConfig([E('Concept', ['docs/research/notes.md']), E('Tasks', ['docs/plan/**'])], FILES, (p) => p.startsWith('docs/research/'));
  expect(R.binds('docs/research/notes.md', 'apps/weather/src/a.ts')).toBe(false);
  expect(R.docs.get('docs/research/notes.md')!.readOnly).toBe(true);
});
it('puts a file matched by two entries in the first one', () => {
  const T = hierarchyFromConfig([E('Overview', ['docs/plan/**']), E('MVP', ['docs/plan/*/01-*.md'])], FILES, () => false);
  expect(T.docs.get('docs/plan/weather/01-MVP.md')!.tier).toBe('Overview');
});
it('has no source when no base file is placed', () => {
  expect(hierarchyFromConfig([E('Concept', ['docs/VISION.md'])], FILES, () => false)).toMatchObject({ source: 'none', tiers: [] });
});
