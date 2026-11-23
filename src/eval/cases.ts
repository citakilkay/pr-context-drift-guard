import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyFile, GitRepo, isStatusOnlyChange, parseUnifiedDiff, resolveHierarchy, type Config, type Hierarchy } from '../engine/index.ts';

/** Lines of the case's head version of the doc. */
export interface ExpectedHunk { path: string; startLine: number; endLine: number }
export type Split = 'dev' | 'holdout';
/**
 * `keyDocs` are the docs a stripped case puts back as they were in the commit's parent: living docs for a replay, binding tier docs
 * for a stripped higher-doc case, whose old-side hunks are `expectedHigher` (the lines a conflict should quote).
 */
export interface CaseCandidate { type: 'stripped-replay' | 'doc-sync-pair' | 'stripped-higher-doc'; commit: string; docCommit: string | null; date: string;
  subject: string; body: string; keyDocs: string[]; expected: ExpectedHunk[]; expectedHigher: ExpectedHunk[]; codeFiles: number; codeLines: number }
/** `quiet`: the case changes no doc in the hierarchy and has no `expectedHigher`, so it should raise no conflict (§8). */
export interface EvalCase { id: string; type: CaseCandidate['type'] | 'seeded'; split: Split; sourceCommit: string; baseSha: string; headSha: string;
  title: string; body: string; date: string; expected: ExpectedHunk[]; expectedHigher: ExpectedHunk[]; quiet: boolean }

export interface CommitInfo { sha: string; parent: string | null; date: string; subject: string; body: string }
export interface Changes { status: Map<string, string>; lines: Map<string, number> }

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isMarkdown = (path: string) => /\.(?:md|mdx|mdc)$/i.test(path);

export function git(dir: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', dir, '-c', 'core.quotepath=false', ...args], { env: { ...process.env, ...opts.env }, maxBuffer: 512 * 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]} failed: ${String(stderr).trim() || err.message}`)) : resolve(stdout)));
    child.stdin?.on('error', () => {});
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

/** Non-merge commits reachable from HEAD, newest first, with dates normalised to UTC ISO strings. */
export async function listCommits(dir: string): Promise<CommitInfo[]> {
  const out = await git(dir, ['log', '--no-merges', '--format=%x1e%H%x1f%P%x1f%cI%x1f%s%x1f%b', 'HEAD']);
  return out.split('\x1e').slice(1).map((record) => {
    const [sha = '', parents = '', date = '', subject = '', body = ''] = record.split('\x1f');
    return { sha: sha.trim(), parent: parents.trim().split(' ')[0] || null, date: new Date(date.trim()).toISOString(), subject, body: body.trim() };
  });
}

export async function changesOf(dir: string, parent: string, sha: string, config: Config): Promise<Changes> {
  const fields = (await git(dir, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', parent, sha])).split('\0');
  const status = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i]) status.set(fields[i + 1]!, fields[i]!);
  const lines = new Map<string, number>();
  if ([...status.keys()].some((p) => isCodeFile(p, config))) {
    for (const record of (await git(dir, ['diff-tree', '-r', '-z', '--no-renames', '--numstat', parent, sha])).split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
      if (m) lines.set(m[3]!, (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2])));
    }
  }
  return { status, lines };
}

/** A changed path whose class is code or other; excluded files don't count. */
function isCodeFile(path: string, config: Config): boolean {
  const role = classifyFile(path, config).role;
  return role === 'code' || role === 'other';
}

export function codeStats(ch: Changes, config: Config): { files: number; lines: number } {
  const code = [...ch.status.keys()].filter((p) => isCodeFile(p, config));
  return { files: code.length, lines: code.reduce((n, p) => n + (ch.lines.get(p) ?? 0), 0) };
}

/** Whether a TypeScript or JavaScript file (class code) changed: a replay needs one (D-21, amended 2026-10-21). */
function changesClassCode(ch: Changes, config: Config): boolean {
  return [...ch.status.keys()].some((p) => classifyFile(p, config).role === 'code');
}

/** The old-side lines of a doc's hunks from `parent` to `sha`, leaving out hunks that only change task status. */
export async function oldSideHunks(dir: string, parent: string, sha: string, path: string): Promise<ExpectedHunk[]> {
  const [diff] = parseUnifiedDiff(await git(dir, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--src-prefix=a/', '--dst-prefix=b/', parent, sha, '--', path]));
  return (diff?.hunks ?? [])
    .filter((h) => !isStatusOnlyChange(h.lines.filter((l) => l.type === '-').map((l) => l.text), h.lines.filter((l) => l.type === '+').map((l) => l.text)))
    .map((h) => ({ path, startLine: Math.max(h.oldStart, 1), endLine: h.oldStart + Math.max(h.oldLines, 1) - 1 }));
}

/** The hierarchy at a commit, from the eval's config, as an analysis of a PR based there would resolve it (§3.5). */
export async function hierarchyAt(gitDir: string, sha: string, config: Config): Promise<Hierarchy> {
  const repo = new GitRepo(gitDir);
  const files = (await repo.listFiles(sha)).filter((p) => classifyFile(p, config).role !== 'excluded');
  const readOnly = (p: string) => {
    const c = classifyFile(p, config);
    return c.role === 'context' && c.access === 'read-only';
  };
  return resolveHierarchy(config.hierarchy, files, (p) => repo.readFile(sha, p), readOnly);
}

/**
 * Whether a candidate makes a quiet case (§8, D-26): it expects no conflict, and its replayed PR (the commit, less the key docs a
 * replay puts back) changes no doc placed in the hierarchy at its parent. A stripped replay whose key docs include a binding tier
 * doc isn't quiet either: the stripped edit may be a change of plan, so its PR may contradict the old text, as a stripped higher-doc
 * case does. A doc-sync pair's key docs are the author's later sync of the docs to the code, so they don't count (PILOT, key 3).
 */
export async function isQuiet(gitDir: string, c: CaseCandidate, config: Config): Promise<boolean> {
  if (c.expectedHigher.length > 0) return false;
  const parent = (await git(gitDir, ['rev-parse', `${c.commit}^1`])).trim();
  const hierarchy = await hierarchyAt(gitDir, parent, config);
  if (c.type === 'stripped-replay' && c.keyDocs.some((p) => hierarchy.docs.get(p)?.readOnly === false)) return false;
  const paths = (await git(gitDir, ['diff', '--name-only', '--no-renames', '-z', parent, c.commit])).split('\0').filter(Boolean)
    .filter((p) => c.type === 'doc-sync-pair' || !c.keyDocs.includes(p));
  return !paths.some((p) => hierarchy.docs.has(p));
}

/** Modified markdown docs (living or plan) whose edits aren't only task status, with their old-side hunk lines. */
async function keyDocsOf(dir: string, parent: string, sha: string, ch: Changes, config: Config): Promise<{ keyDocs: string[]; expected: ExpectedHunk[] }> {
  const keyDocs: string[] = [];
  const expected: ExpectedHunk[] = [];
  for (const [path, status] of [...ch.status].sort((a, b) => byText(a[0], b[0]))) {
    if (status !== 'M') continue;
    const cls = classifyFile(path, config);
    if (cls.role !== 'context' || cls.format !== 'markdown' || cls.access === 'read-only') continue;
    const hunks = await oldSideHunks(dir, parent, sha, path);
    if (hunks.length === 0) continue;
    keyDocs.push(path);
    expected.push(...hunks);
  }
  return { keyDocs, expected };
}

/**
 * The pilot history's replay cases (D-21): stripped replays (code and living docs changed together, with at least one
 * TypeScript or JavaScript file) and doc-sync pairs (an implementation commit followed by a "doc sync" commit). Sorted by date.
 */
export async function findCandidates(gitDir: string, config: Config, opts: { maxCodeFiles?: number; maxCodeLines?: number } = {}): Promise<CaseCandidate[]> {
  const maxFiles = opts.maxCodeFiles ?? 40;
  const maxLines = opts.maxCodeLines ?? 3000;
  const inLimits = (s: { files: number; lines: number }) => s.files >= 1 && s.files <= maxFiles && s.lines <= maxLines;
  const commits = await listCommits(gitDir);
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const cache = new Map<string, Changes>();
  const changes = async (c: CommitInfo) => {
    let ch = cache.get(c.sha);
    if (!ch) cache.set(c.sha, (ch = await changesOf(gitDir, c.parent!, c.sha, config)));
    return ch;
  };

  const out: CaseCandidate[] = [];
  const usedAsA = new Set<string>();
  for (const b of commits) {
    const a = b.parent ? bySha.get(b.parent) : undefined;
    if (!a?.parent || !/docs?[- ]sync/i.test(b.subject)) continue;
    const bChanges = await changes(b);
    if (bChanges.status.size === 0 || ![...bChanges.status.keys()].every(isMarkdown)) continue;
    const aStats = codeStats(await changes(a), config);
    if (!inLimits(aStats)) continue;
    const { keyDocs, expected } = await keyDocsOf(gitDir, a.sha, b.sha, bChanges, config);
    if (keyDocs.length === 0) continue;
    usedAsA.add(a.sha);
    out.push({ type: 'doc-sync-pair', commit: a.sha, docCommit: b.sha, date: a.date, subject: a.subject, body: a.body, keyDocs, expected, expectedHigher: [],
      codeFiles: aStats.files, codeLines: aStats.lines });
  }
  for (const c of commits) {
    if (!c.parent || usedAsA.has(c.sha)) continue;
    const ch = await changes(c);
    const stats = codeStats(ch, config);
    if (!inLimits(stats) || !changesClassCode(ch, config)) continue;
    const { keyDocs, expected } = await keyDocsOf(gitDir, c.parent, c.sha, ch, config);
    if (keyDocs.length === 0) continue;
    out.push({ type: 'stripped-replay', commit: c.sha, docCommit: null, date: c.date, subject: c.subject, body: c.body, keyDocs, expected, expectedHigher: [],
      codeFiles: stats.files, codeLines: stats.lines });
  }
  return out.sort((x, y) => byText(x.date, y.date) || byText(x.commit, y.commit));
}

/** k picks spread evenly over the list: indices round(i * (n - 1) / (k - 1)); with k = 1, the first item. */
export function spread<T>(items: T[], k: number): T[] {
  if (k <= 0) return [];
  if (k === 1) return items.slice(0, 1);
  return Array.from({ length: k }, (_, i) => items[Math.round((i * (items.length - 1)) / (k - 1))]!);
}

/** Up to `maxPairs` pairs and the rest replays, each spread by date; merged by date, every third case held out. */
export function selectCases(cands: CaseCandidate[], count: number, maxPairs: number): Array<CaseCandidate & { split: Split }> {
  const byDate = (a: CaseCandidate, b: CaseCandidate) => byText(a.date, b.date) || byText(a.commit, b.commit);
  const pairs = cands.filter((c) => c.type === 'doc-sync-pair').sort(byDate);
  const replays = cands.filter((c) => c.type === 'stripped-replay').sort(byDate);
  const pickedPairs = spread(pairs, Math.min(maxPairs, count, pairs.length));
  const pickedReplays = spread(replays, Math.min(count - pickedPairs.length, replays.length));
  return [...pickedPairs, ...pickedReplays].sort(byDate).map((c, i) => ({ ...c, split: i % 3 === 2 ? 'holdout' as const : 'dev' as const }));
}

/**
 * Turns a candidate into a case. A pair runs from A's parent to A. A replay's (or a stripped higher-doc case's) head is C with its
 * key docs put back as they were in C's parent, built with git plumbing (a temporary index, never a working tree) and kept under
 * refs/drift-eval/. `config` places the docs that decide whether the case is quiet.
 */
export async function materializeCase(gitDir: string, c: CaseCandidate & { split: Split }, config: Config): Promise<EvalCase> {
  const id = c.type === 'doc-sync-pair' ? `p-${c.docCommit!.slice(0, 7)}` : `${c.type === 'stripped-higher-doc' ? 'h' : 'r'}-${c.commit.slice(0, 7)}`;
  const parent = (await git(gitDir, ['rev-parse', `${c.commit}^1`])).trim();
  let headSha = c.commit;
  if (c.type !== 'doc-sync-pair') {
    const index = join(tmpdir(), `drift-eval-index-${randomBytes(6).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await git(gitDir, ['read-tree', c.commit], { env });
      for (const doc of c.keyDocs) {
        await git(gitDir, ['update-index', '-z', '--index-info'], { env, input: await git(gitDir, ['ls-tree', '-z', parent, '--', doc]) });
      }
      const tree = (await git(gitDir, ['write-tree'], { env })).trim();
      const message = (await git(gitDir, ['show', '-s', '--format=%B', c.commit])).trimEnd();
      const who = { GIT_AUTHOR_NAME: 'drift-eval', GIT_AUTHOR_EMAIL: 'eval@localhost', GIT_COMMITTER_NAME: 'drift-eval', GIT_COMMITTER_EMAIL: 'eval@localhost',
        GIT_AUTHOR_DATE: c.date, GIT_COMMITTER_DATE: c.date };
      headSha = (await git(gitDir, ['commit-tree', tree, '-p', parent, '-m', message], { env: who })).trim();
      await git(gitDir, ['update-ref', `refs/drift-eval/${id}`, headSha]);
    } finally {
      await rm(index, { force: true });
    }
  }
  const quiet = await isQuiet(gitDir, c, config);
  return { id, type: c.type, split: c.split, sourceCommit: c.commit, baseSha: parent, headSha, title: c.subject, body: c.body, date: c.date,
    expected: c.expected, expectedHigher: c.expectedHigher, quiet };
}
