import { expect, it } from 'vitest';
import { NO_HIERARCHY } from './hierarchy.ts';
import { inferHierarchy, resolveHierarchy } from './infer.ts';

it('takes the order a repository states about its own docs', async () => {
  const files = { 'docs/agents/issue-tracker.md': 'Changes propagate Concept → Platform → Overview → MVP → Sprint → Task.\n',
    'docs/BILLING_CONCEPT.md': '# Concept\n', 'docs/plan/PLATFORM-OVERVIEW.md': '# Platform\n', 'docs/plan/billing/00-OVERVIEW.md': '# O\n',
    'docs/plan/billing/01-MVP.md': '# MVP\n', 'docs/learning/MISSION.md': '# Log\n' };
  const h = await inferHierarchy(Object.keys(files), async (p) => files[p as keyof typeof files] ?? null, () => false);
  expect(h.source).toBe('inferred');
  expect(h.tiers).toEqual(['Concept', 'Platform', 'Overview', 'MVP']);   // tiers with no docs are left out
  expect(h.docs.get('docs/plan/PLATFORM-OVERVIEW.md')!.tier).toBe('Platform');   // the more specific name wins
  expect(h.docs.has('docs/learning/MISSION.md')).toBe(false);
  expect(h.docs.get('docs/plan/billing/01-MVP.md')).toMatchObject({ height: 3, block: false, draftPlanChanges: true });
});
it('falls back to common names, and needs two tiers', async () => {
  const one = await inferHierarchy(['docs/vision.md', 'README.md'], async () => '# x\n', () => false);
  expect(one.source).toBe('none');
  const two = await inferHierarchy(['docs/vision.md', 'docs/adr/0001-orm.md', 'src/a.ts'], async () => '# x\n', () => false);
  expect(two.tiers).toEqual(['Concept', 'Overview']);
});
it('reads parent links to place a doc and to bind it to its branch only', async () => {
  const files: Record<string, string> = { 'docs/CONCEPT.md': '# C\n', 'docs/a/OVERVIEW.md': '# A\n', 'docs/b/OVERVIEW.md': '# B\n',
    'docs/a/plan-x.md': 'Parent: [A](OVERVIEW.md)\n\n# X\n' };
  const h = await inferHierarchy(Object.keys(files), async (p) => files[p] ?? null, () => false);
  expect(h.binds('docs/a/OVERVIEW.md', 'docs/a/plan-x.md')).toBe(true);
  expect(h.binds('docs/b/OVERVIEW.md', 'docs/a/plan-x.md')).toBe(false);
});
it('lets a higher doc bind a doc whose parent chain stops below it', async () => {
  // plan-x names only its Overview; the Concept binds that Overview, so it binds plan-x too (§3.5 rule 1)
  const files: Record<string, string> = { 'docs/CONCEPT.md': '# C\n', 'docs/a/OVERVIEW.md': '# A\n', 'docs/a/plan-x.md': '**Parent:** [A](./OVERVIEW.md)\n' };
  const h = await inferHierarchy(Object.keys(files), async (p) => files[p] ?? null, () => false);
  expect(h.binds('docs/CONCEPT.md', 'docs/a/plan-x.md')).toBe(true);
});
it('reads a chain from an agent file, cleaned of emphasis, and skips a chain that maps fewer than two names', async () => {
  const files: Record<string, string> = { 'AGENTS.md': 'Read these: Glossary -> Index -> Notes.\n\nDocs flow **Vision** -> PRD -> Tasks, top down.\n',
    'docs/VISION.md': '# V\n', 'docs/PRD.md': '# P\n', 'docs/specs/login.md': '# L\n' };
  const h = await inferHierarchy(Object.keys(files), async (p) => files[p] ?? null, () => false);
  expect(h.tiers).toEqual(['Vision', 'PRD', 'Tasks']);
  expect(h.docs.get('docs/specs/login.md')!.tier).toBe('Tasks');   // a folder word
});
it('marks read-only docs, which never bind', async () => {
  const h = await inferHierarchy(['docs/vision.md', 'docs/research/overview.md', 'docs/OVERVIEW.md'], async () => '# x\n', (p) => p.includes('research'));
  expect(h.docs.get('docs/research/overview.md')!.readOnly).toBe(true);
  expect(h.binds('docs/research/overview.md', 'src/a.ts')).toBe(false);
});
it('resolves a configured hierarchy, none, or an inferred one', async () => {
  const files = ['docs/vision.md', 'docs/adr/0001-orm.md'];
  const read = async () => '# x\n';
  expect((await resolveHierarchy([{ tier: 'Top', paths: ['docs/vision.md'], block: true, draftPlanChanges: null, binds: null }], files, read, () => false)).source).toBe('config');
  expect(await resolveHierarchy('none', files, read, () => false)).toBe(NO_HIERARCHY);
  expect((await resolveHierarchy(null, files, read, () => false)).source).toBe('inferred');
});
