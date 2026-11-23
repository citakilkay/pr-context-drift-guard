import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../engine/index.ts';
import { changesOf, codeStats, git, hierarchyAt, isQuiet, listCommits, oldSideHunks, spread, type CaseCandidate, type EvalCase, type ExpectedHunk, type Split } from './cases.ts';

/** A hand-made contradiction (D-26): files laid over a base commit, and the higher lines a conflict should quote. */
export interface Seed { id: string; base: string; files: Record<string, string>; title: string; body: string; expectedHigher: ExpectedHunk[] }

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const SEED_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Commits that changed a binding tier doc together with lower docs or code it binds (D-26). Replayed with only the tier doc's edit put
 * back, they are conflict answer keys: the tier doc's old-side hunks are `expectedHigher`. The tier docs come from the eval's config
 * at each commit's parent, so the config must state a hierarchy: inferring one at every commit of a long history takes hours, and
 * an answer key needs tiers that don't shift between commits. Sorted by date.
 */
export async function findHigherDocCandidates(gitDir: string, config: Config, opts: { maxCodeFiles?: number; maxCodeLines?: number } = {}): Promise<CaseCandidate[]> {
  const maxFiles = opts.maxCodeFiles ?? 40;
  const maxLines = opts.maxCodeLines ?? 3000;
  const out: CaseCandidate[] = [];
  if (!Array.isArray(config.hierarchy)) return out;
  for (const c of await listCommits(gitDir)) {
    if (!c.parent) continue;
    const ch = await changesOf(gitDir, c.parent, c.sha, config);
    const hierarchy = await hierarchyAt(gitDir, c.parent, config);
    const higher = [...ch.status].filter(([path, status]) => status === 'M' && hierarchy.docs.get(path)?.readOnly === false).map(([path]) => path).sort(byText);
    if (higher.length === 0) continue;
    if (![...ch.status.keys()].some((p) => !higher.includes(p) && higher.some((h) => hierarchy.binds(h, p)))) continue;
    const stats = codeStats(ch, config);
    if (stats.files > maxFiles || stats.lines > maxLines) continue;
    const keyDocs: string[] = [];
    const expectedHigher: ExpectedHunk[] = [];
    for (const path of higher) {
      const hunks = await oldSideHunks(gitDir, c.parent, c.sha, path);
      if (hunks.length === 0) continue;
      keyDocs.push(path);
      expectedHigher.push(...hunks);
    }
    if (keyDocs.length === 0) continue;
    out.push({ type: 'stripped-higher-doc', commit: c.sha, docCommit: null, date: c.date, subject: c.subject, body: c.body, keyDocs, expected: [], expectedHigher,
      codeFiles: stats.files, codeLines: stats.lines });
  }
  return out.sort((x, y) => byText(x.date, y.date) || byText(x.commit, y.commit));
}

/** Up to `count` higher-doc candidates spread by date, every third held out, as the drift cases are. */
export function selectHigher(cands: CaseCandidate[], count: number): Array<CaseCandidate & { split: Split }> {
  return spread(cands, Math.min(count, cands.length)).map((c, i) => ({ ...c, split: i % 3 === 2 ? 'holdout' as const : 'dev' as const }));
}

/**
 * Quiet answer keys beyond the drift selection (D-26): up to `count` of the replay and pair candidates that `taken` (the drift
 * selection's commits) left out and that make quiet cases, spread by date, every third held out. The drift set and its splits stay
 * as they were. `available` is how many quiet candidates were left.
 */
export async function selectQuiet(gitDir: string, cands: CaseCandidate[], taken: Set<string>, count: number, config: Config):
  Promise<{ picked: Array<CaseCandidate & { split: Split }>; available: number }> {
  const left: CaseCandidate[] = [];
  for (const c of cands) if (!taken.has(c.commit) && await isQuiet(gitDir, c, config)) left.push(c);
  const picked = spread(left, Math.min(count, left.length)).map((c, i) => ({ ...c, split: i % 3 === 2 ? 'holdout' as const : 'dev' as const }));
  return { picked, available: left.length };
}

/**
 * A seeded case: the seed's files written over its base with a temporary index (never a working tree), committed and kept under
 * refs/drift-eval/<id>. It expects a conflict, so it is never quiet; the caller sets the split.
 */
export async function materializeSeeded(gitDir: string, seed: Seed): Promise<EvalCase> {
  if (!SEED_ID.test(seed.id)) throw new Error(`The seed id "${seed.id}" must be letters, digits, ".", "_" or "-".`);
  const base = (await git(gitDir, ['rev-parse', '--verify', `${seed.base}^{commit}`])).trim();
  const date = new Date((await git(gitDir, ['show', '-s', '--format=%cI', base])).trim()).toISOString();
  const index = join(tmpdir(), `drift-eval-index-${randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  let headSha: string;
  try {
    await git(gitDir, ['read-tree', base], { env });
    for (const [path, text] of Object.entries(seed.files).sort((a, b) => byText(a[0], b[0]))) {
      const blob = (await git(gitDir, ['hash-object', '-w', '--stdin'], { input: text })).trim();
      await git(gitDir, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
    }
    const tree = (await git(gitDir, ['write-tree'], { env })).trim();
    const who = { GIT_AUTHOR_NAME: 'drift-eval', GIT_AUTHOR_EMAIL: 'eval@localhost', GIT_COMMITTER_NAME: 'drift-eval', GIT_COMMITTER_EMAIL: 'eval@localhost',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    headSha = (await git(gitDir, ['commit-tree', tree, '-p', base, '-m', seed.body === '' ? seed.title : `${seed.title}\n\n${seed.body}`], { env: who })).trim();
    await git(gitDir, ['update-ref', `refs/drift-eval/${seed.id}`, headSha]);
  } finally {
    await rm(index, { force: true });
  }
  return { id: seed.id, type: 'seeded', split: 'dev', sourceCommit: base, baseSha: base, headSha, title: seed.title, body: seed.body, date,
    expected: [], expectedHigher: seed.expectedHigher, quiet: false };
}
