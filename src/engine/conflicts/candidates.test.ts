import { expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../config.ts';
import { computeDiffFacts } from '../diff/facts.ts';
import { parseUnifiedDiff } from '../diff/parse.ts';
import { hierarchyFromConfig } from '../hierarchy/hierarchy.ts';
import { indexDocument, type IndexedDoc } from '../index/markdown.ts';
import type { Candidate } from '../shortlist/shortlist.ts';
import { DEFAULT_LIMITS, type Limits, type RepoReader, type TierEntry } from '../types.ts';
import { changeAnchors, textAnchors } from './anchors.ts';
import { conflictCandidates } from './candidates.ts';

const unused = () => { throw new Error('not used'); };
const REPO: RepoReader = { readFile: async () => null, listFiles: async () => [], grepFiles: async () => [], diff: unused, commitDate: unused,
  changeSets: unused, lastCommitTouching: unused };
const E = (tier: string, paths: string[], p: Partial<TierEntry> = {}): TierEntry => ({ tier, paths, block: false, draftPlanChanges: null, binds: null, ...p });
const TIERS = [E('Concept', ['docs/CONCEPT.md']), E('Overview', ['docs/plan/00-OVERVIEW.md']), E('MVP', ['docs/plan/0[1-9]-*.md']),
  E('Guides', ['docs/guides/**'], { draftPlanChanges: false }), E('Tasks', ['docs/plan/sprints/**'])];
const READ_ONLY = (p: string) => p.includes('/sprints/');

const OVERVIEW = '# Overview\n\n## Stack\n\nORM: TypeORM. Not Prisma.\n\n## Limits\n\nRetry limit: `retryLimit` is 5.\n';
const DOCS: Record<string, string> = {
  'docs/CONCEPT.md': '# Concept\n\nThe bot trades weather markets and nothing else.\n',
  'docs/plan/00-OVERVIEW.md': OVERVIEW,
  'docs/plan/01-MVP.md': '# MVP\n\n## M1\n\nM1 retries each order up to `retryLimit` times.\n',
  'docs/guides/retries.md': '# Retries\n\nTune `retryLimit` with care.\n',
  'docs/plan/sprints/S1/T-2.md': '# T-2\n\n## Design\n\nRaise `retryLimit` to 8 for the CLOB client.\n',
};
const modified = (path: string, hunk: string) => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n${hunk}`;
const PKG = modified('package.json', '@@ -1,3 +1,4 @@\n {\n   "dependencies": {\n+    "@prisma/client": "^7.0.0",\n     "typeorm": "^0.4.0"');
const TASK = modified('docs/plan/sprints/S1/T-2.md', '@@ -5 +5 @@\n-Raise `retryLimit` to 6 for the CLOB client.\n+Raise `retryLimit` to 8 for the CLOB client.');
const OVERVIEW_EDIT = modified('docs/plan/00-OVERVIEW.md', '@@ -9 +9 @@\n-Retry limit: `retryLimit` is 3.\n+Retry limit: `retryLimit` is 5.');
const importIn = (path: string) => modified(path, "@@ -1 +1,2 @@\n import { a } from './a.ts';\n+import { PrismaClient } from '@prisma/client';");

async function build(o: { docs?: Record<string, string>; diff: string[]; tiers?: TierEntry[]; drift?: Candidate[]; limits?: Partial<Limits> }) {
  const files = o.docs ?? DOCS;
  const docs = new Map<string, IndexedDoc>(Object.entries(files).map(([path, text]) =>
    [path, { path, access: 'plan', key: false, format: 'markdown', index: indexDocument(path, text, 'markdown') }]));
  const limits = { ...DEFAULT_LIMITS, ...o.limits };
  const facts = await computeDiffFacts(parseUnifiedDiff(o.diff.join('\n')), REPO, 'b', 'h', DEFAULT_CONFIG, limits);
  return conflictCandidates({ hierarchy: hierarchyFromConfig(o.tiers ?? TIERS, Object.keys(files), READ_ONLY), facts, docs,
    texts: new Map(Object.entries(files)), drift: o.drift ?? [], limits });
}
const candidate = (path: string, startLine: number, text: string): Candidate => ({ key: `${path}:${startLine}`, cause: 'touched:prisma',
  causeText: 'The PR changes code that involves `prisma`.', source: 'plan-mention', priority: 80, path, startLine, endLine: startLine, text,
  section: 'Overview > Stack', access: 'plan', keyDoc: false, target: 'doc', leading: true, matched: ['prisma'], codeExcerpt: null });

it('pairs a higher statement with a code change that shares an anchor', async () => {
  // Overview claim "ORM: TypeORM … Not Prisma" and a PR adding the package @prisma/client
  const r = await build({ diff: [PKG, TASK, OVERVIEW_EDIT] });
  expect(r.pairs[0]).toMatchObject({ kind: 'code', higher: { path: 'docs/plan/00-OVERVIEW.md', tier: 'Overview', startLine: 5 }, lowerPath: null,
    lower: null, matched: ['prisma'], drift: null });
});
it('pairs a lower doc\'s changed section with higher statements it shares anchors with', async () => {
  // the PR edits a task file section that mentions `retryLimit`; the MVP doc's claim names retryLimit
  const r = await build({ diff: [PKG, TASK, OVERVIEW_EDIT] });
  expect(r.pairs.map((p) => [p.kind, p.lowerPath])).toContainEqual(['doc', 'docs/plan/sprints/S1/T-2.md']);
  expect(r.pairs.find((p) => p.kind === 'doc' && p.higher.path === 'docs/plan/01-MVP.md')).toMatchObject({
    lowerPath: 'docs/plan/sprints/S1/T-2.md', lower: { startLine: 3, endLine: 5, section: 'Design' }, matched: ['retrylimit'] });
});
it('pairs a changed higher statement with lower sections for the cascade, skipping read-only and no-draft tiers', async () => {
  const r = await build({ diff: [PKG, TASK, OVERVIEW_EDIT] });
  expect(r.cascades.map((c) => c.lower.path)).toEqual(['docs/plan/01-MVP.md']);
  expect(r.cascades[0]).toMatchObject({ higher: { path: 'docs/plan/00-OVERVIEW.md', startLine: 9 },
    lower: { startLine: 3, endLine: 5, section: 'M1', tier: 'MVP' }, matched: ['retrylimit'] });
});
it('routes a drift candidate in a tier doc into a pair, so each statement is checked once', async () => {
  const r = await build({ diff: [PKG], drift: [candidate('docs/plan/00-OVERVIEW.md', 5, 'ORM: TypeORM. Not Prisma.'), candidate('README.md', 1, 'Uses Prisma.')] });
  expect(r.routed.has('docs/plan/00-OVERVIEW.md:5')).toBe(true);
  expect(r.routed.has('README.md:1')).toBe(false);
  expect(r.pairs.find((p) => p.drift?.key === 'docs/plan/00-OVERVIEW.md:5')).toMatchObject({ kind: 'code', higher: { startLine: 5 } });
});
it('breaks ties by tier, higher first, and caps the pairs', async () => {
  // three pairs (Concept, Overview, MVP) through the same anchor, maxConflictChecks 2
  const docs = { ...DOCS, 'docs/CONCEPT.md': '# Concept\n\nStorage: no Prisma, ever.\n', 'docs/plan/01-MVP.md': '# MVP\n\nM1 ships without Prisma.\n' };
  const r = await build({ docs, diff: [PKG], limits: { maxConflictChecks: 2 } });
  expect(r.pairs.map((p) => p.higher.tier)).toEqual(['Concept', 'Overview']);
  expect(r.unchecked).toBe(1);
});
it('ranks pairs by how rare their shared anchors are, so a term many statements mention can\'t crowd out a distinctive one', async () => {
  // @prisma/client makes "client" an anchor too: three Concept statements use the word, one Overview statement names Prisma
  const docs = { ...DOCS, 'docs/CONCEPT.md': '# Concept\n\nEach client trades weather markets.\n\nA client never sells early.\n\nThe client logs every order.\n' };
  const r = await build({ docs, diff: [PKG], limits: { maxConflictChecks: 1 } });
  expect(r.pairs.map((p) => [p.higher.tier, p.matched])).toEqual([['Overview', ['prisma']]]);
  expect(r.unchecked).toBe(3);
});
it('ranks cascades the same way, by how rare the anchors they share with the changed statement are', async () => {
  const docs = {
    'docs/CONCEPT.md': DOCS['docs/CONCEPT.md']!,
    'docs/plan/00-OVERVIEW.md': '# Overview\n\n## Limits\n\nRetry limit: `retryLimit` is 5, and `backoffMs` doubles.\n',
    'docs/plan/01-MVP.md': '# MVP\n\n## M1\n\nM1 retries up to `retryLimit` times.\n\n## M2\n\nM2 logs `retryLimit` on each try.\n\n## M3\n\nM3 caps `retryLimit` at 9.\n\n## M4\n\nM4 waits `backoffMs` between tries.\n',
  };
  const edit = modified('docs/plan/00-OVERVIEW.md', '@@ -5 +5 @@\n-Retry limit: `retryLimit` is 3, and `backoffMs` doubles.\n+Retry limit: `retryLimit` is 5, and `backoffMs` doubles.');
  const r = await build({ docs, diff: [edit], limits: { maxCascadeChecks: 1 } });
  expect(r.cascades.map((c) => [c.lower.section, c.matched])).toEqual([['M4', ['backoffms']]]);
});
it('matches an all-caps word from code only where a statement writes it in capitals', async () => {
  const docs = { 'docs/CONCEPT.md': '# Concept\n\nOrders settle after the market resolves.\n', 'docs/plan/00-OVERVIEW.md': '# Overview\n\nSizing runs AFTER both gates.\n' };
  const comment = modified('src/size.ts', '@@ -1 +1,2 @@\n export const a = 1;\n+// Sizing runs only AFTER both gates.');
  expect((await build({ docs, diff: [comment] })).pairs.map((p) => [p.higher.tier, p.matched])).toEqual([['Overview', ['AFTER']]]);
});
it('ignores struck-through text and code blocks in tier docs', async () => {
  const struck = { 'docs/CONCEPT.md': DOCS['docs/CONCEPT.md']!, 'docs/plan/00-OVERVIEW.md': '# Overview\n\n~~ORM: TypeORM. Not Prisma.~~ Superseded.\n\n```\nNot Prisma\n```\n' };
  expect((await build({ docs: struck, diff: [PKG] })).pairs).toEqual([]);
});
it('keeps the text after a strike, where a supersede record puts the new decision', async () => {
  const docs = { 'docs/CONCEPT.md': DOCS['docs/CONCEPT.md']!, 'docs/plan/00-OVERVIEW.md': '# Overview\n\n~~ORM: Prisma.~~ ORM: TypeORM; Prisma is out.\n' };
  expect((await build({ docs, diff: [PKG] })).pairs.map((p) => p.matched)).toEqual([['prisma']]);
});
it('pairs a statement only through changes in files it binds', async () => {
  const tiers = [E('Concept', ['docs/CONCEPT.md']), E('Overview', ['docs/plan/00-OVERVIEW.md'], { binds: ['apps/weather/**'] })];
  const docs = { 'docs/CONCEPT.md': DOCS['docs/CONCEPT.md']!, 'docs/plan/00-OVERVIEW.md': OVERVIEW };
  expect((await build({ docs, tiers, diff: [importIn('apps/news/src/db.ts')] })).pairs).toEqual([]);
  // a bound file changed too, but Prisma came in through the unbound one
  const both = [importIn('apps/news/src/db.ts'), modified('apps/weather/src/a.ts', '@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;')];
  expect((await build({ docs, tiers, diff: both })).pairs).toEqual([]);
  expect((await build({ docs, tiers, diff: [importIn('apps/weather/src/db.ts')] })).pairs.map((p) => p.matched)).toEqual([['prisma']]);
});
it('takes anchors from added dependencies, imported packages, touched tokens and file names', async () => {
  const facts = await computeDiffFacts(parseUnifiedDiff([PKG, importIn('apps/news/src/db.ts')].join('\n')), REPO, 'b', 'h', DEFAULT_CONFIG, DEFAULT_LIMITS);
  const anchors = changeAnchors(facts);
  expect(anchors).toEqual(expect.arrayContaining(['@prisma/client', 'prisma', 'client', 'prismaclient', 'package.json', 'db.ts']));
  expect(anchors).not.toContain('typeorm');   // an unchanged line
  expect(anchors).not.toContain('package');   // a plain word: bare file names count only when identifier-shaped
});
it('takes text anchors from refs, identifier-shaped prose and heading words', () => {
  expect(textAnchors('## Retry policy\n\nSet `retryLimit = 5` in [config](src/config.ts) via CLOB_MAX.\n'))
    .toEqual(['clob_max', 'config.ts', 'policy', 'retry', 'retrylimit', 'retrylimit = 5', 'src/config.ts']);
});
