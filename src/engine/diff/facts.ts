import { classifyFile, type FileClass } from '../classify.ts';
import type { Config, FileDiff, Limits, RepoReader } from '../types.ts';
import { isIdentifierShaped, tokenize } from './tokens.ts';

export interface TokenTouch { token: string; removed: boolean; added: boolean; files: string[] }
export interface Addition { key: string; kind: 'env' | 'script' | 'workflow' | 'package' | 'directory'; name: string; file: string; evidence: string }
export interface DiffFacts {
  files: Array<{ diff: FileDiff; cls: FileClass }>;   // analysed files, sorted by path
  skippedFiles: string[];                             // over the size budget, sorted
  removedPaths: string[];                             // deleted paths plus the old side of renames
  renamed: Array<{ from: string; to: string }>;
  touchedPaths: string[];                             // analysed files whose role is code or other
  tokens: Map<string, TokenTouch>;
  scripts: { added: string[]; removed: string[] };    // npm script names
  envVars: { added: string[]; removed: string[] };
  changedLines: Map<string, Set<number>>;             // head lines added, or next to a deletion
  addedLines: Map<string, Map<number, string>>;       // head path → line → text of '+' lines
  additions: Addition[];                              // sorted by key
  codeChanged: boolean;                               // any analysed file with role code or other
}

const NON_DOCS = [':!*.md', ':!*.mdx'];
const MAX_ENV_GREPS = 40;
const ENV_READ = /process\.env\.([A-Za-z_]\w*)|process\.env\[\s*(['"])([A-Za-z_]\w*)\2\s*\]|import\.meta\.env\.([A-Za-z_]\w*)/g;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const stripBom = (text: string) => (text.startsWith('﻿') ? text.slice(1) : text);
const isCodeOrOther = (cls: FileClass) => cls.role === 'code' || cls.role === 'other';
const changeCount = (d: FileDiff) => d.hunks.reduce((n, h) => n + h.lines.filter((l) => l.type !== ' ').length, 0);
const plusLines = (d: FileDiff) => d.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+'));

/** The `scripts` keys of a package.json at a commit: empty when the file is absent, null when it doesn't parse. */
async function scriptKeys(repo: RepoReader, sha: string, path: string | null): Promise<Set<string> | null> {
  const text = path === null ? null : await repo.readFile(sha, path);
  if (text === null) return new Set();
  try {
    const scripts: unknown = JSON.parse(stripBom(text))?.scripts;
    return new Set(scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts) ? Object.keys(scripts) : []);
  } catch {
    return null;
  }
}

/** What a PR changed, from its diff: the inputs to the shortlist and the missing-context pass. */
export async function computeDiffFacts(diffs: FileDiff[], repo: RepoReader, baseSha: string, headSha: string, config: Config, limits: Limits): Promise<DiffFacts> {
  const kept = diffs.map((diff) => ({ diff, cls: classifyFile(diff.path, config) })).filter((f) => f.cls.role !== 'excluded');

  const removedPaths = [...new Set(kept.flatMap(({ diff }) =>
    diff.status === 'deleted' ? [diff.path] : diff.status === 'renamed' && diff.oldPath ? [diff.oldPath] : []))].sort(byText);
  const renamed = kept.filter(({ diff }) => diff.status === 'renamed' && diff.oldPath)
    .map(({ diff }) => ({ from: diff.oldPath!, to: diff.path })).sort((a, b) => byText(a.from, b.from));

  // Size budget: smallest files first; stop at the first one that doesn't fit.
  const bySize = [...kept].sort((a, b) => changeCount(a.diff) - changeCount(b.diff) || byText(a.diff.path, b.diff.path));
  const files: DiffFacts['files'] = [];
  let lineTotal = 0;
  for (const f of bySize) {
    const size = changeCount(f.diff);
    if (files.length + 1 > limits.maxDiffFiles || lineTotal + size > limits.maxDiffLines) break;
    files.push(f);
    lineTotal += size;
  }
  const skippedFiles = bySize.slice(files.length).map((f) => f.diff.path).sort(byText);
  files.sort((a, b) => byText(a.diff.path, b.diff.path));
  const codeFiles = files.filter((f) => isCodeOrOther(f.cls));

  const tokens = new Map<string, TokenTouch>();
  const touch = (token: string, side: 'added' | 'removed', file: string) => {
    let t = tokens.get(token);
    if (!t) tokens.set(token, (t = { token, removed: false, added: false, files: [] }));
    t[side] = true;
    if (!t.files.includes(file)) t.files.push(file);
  };
  for (const { diff } of codeFiles) {
    for (const h of diff.hunks) {
      for (const l of h.lines) {
        if (l.type === ' ') continue;
        for (const tok of tokenize(l.text)) if (isIdentifierShaped(tok)) touch(tok, l.type === '+' ? 'added' : 'removed', diff.path);
      }
    }
  }

  // npm scripts: compare the keys of each analysed package.json at base and head.
  const scriptsAdded = new Map<string, { file: string; evidence: string }>();
  const scriptsRemoved = new Map<string, string>();
  for (const { diff } of files) {
    if (basename(diff.path) !== 'package.json') continue;
    const before = await scriptKeys(repo, baseSha, diff.status === 'added' ? null : (diff.oldPath ?? diff.path));
    const after = await scriptKeys(repo, headSha, diff.status === 'deleted' ? null : diff.path);
    if (before === null || after === null) continue;
    for (const name of after) {
      if (before.has(name) || scriptsAdded.has(name)) continue;
      const line = plusLines(diff).find((l) => l.text.includes(`"${name}"`));
      scriptsAdded.set(name, { file: diff.path, evidence: line ? line.text.trim() : `"${name}"` });
    }
    for (const name of before) if (!after.has(name) && !scriptsRemoved.has(name)) scriptsRemoved.set(name, diff.path);
  }

  // Env vars read in changed code lines, kept only when the other side of the PR never mentions them outside docs.
  const envOnPlus = new Map<string, { file: string; evidence: string }>();
  const envOnMinus = new Map<string, string>();
  for (const { diff } of codeFiles) {
    for (const h of diff.hunks) {
      for (const l of h.lines) {
        if (l.type === ' ') continue;
        for (const m of l.text.matchAll(ENV_READ)) {
          const name = (m[1] ?? m[3] ?? m[4])!;
          if (l.type === '+' && !envOnPlus.has(name)) envOnPlus.set(name, { file: diff.path, evidence: l.text.trim() });
          if (l.type === '-' && !envOnMinus.has(name)) envOnMinus.set(name, diff.path);
        }
      }
    }
  }
  let greps = 0;
  const envAdded: string[] = [];
  const envRemoved: string[] = [];
  for (const name of [...envOnPlus.keys()].sort(byText)) {
    if (greps++ >= MAX_ENV_GREPS) break;
    if ((await repo.grepFiles(baseSha, name, NON_DOCS)).length === 0) envAdded.push(name);
  }
  for (const name of [...envOnMinus.keys()].sort(byText)) {
    if (greps++ >= MAX_ENV_GREPS) break;
    if ((await repo.grepFiles(headSha, name, NON_DOCS)).length === 0) envRemoved.push(name);
  }

  for (const [name, { file }] of scriptsAdded) touch(name, 'added', file);
  for (const [name, file] of scriptsRemoved) touch(name, 'removed', file);
  for (const name of envAdded) touch(name, 'added', envOnPlus.get(name)!.file);
  for (const name of envRemoved) touch(name, 'removed', envOnMinus.get(name)!);
  for (const t of tokens.values()) t.files.sort(byText);

  const changedLines = new Map<string, Set<number>>();
  const addedLines = new Map<string, Map<number, string>>();
  for (const { diff } of files) {
    const changed = new Set<number>();
    const added = new Map<number, string>();
    for (const h of diff.hunks) {
      let afterDeletion = false;
      for (const l of h.lines) {
        if (l.type === '-') {
          afterDeletion = true;
          continue;
        }
        if (l.type === '+') {
          changed.add(l.newLine!);
          added.set(l.newLine!, l.text);
        } else if (afterDeletion) changed.add(l.newLine!);
        afterDeletion = false;
      }
    }
    if (changed.size > 0) changedLines.set(diff.path, changed);
    if (added.size > 0) addedLines.set(diff.path, added);
  }

  const additions: Addition[] = [];
  for (const name of envAdded) additions.push({ key: `env:${name}`, kind: 'env', name, ...envOnPlus.get(name)! });
  for (const [name, { file, evidence }] of scriptsAdded) additions.push({ key: `script:${name}`, kind: 'script', name, file, evidence });
  const addedFiles = files.filter(({ diff }) => diff.status === 'added');
  for (const { diff } of addedFiles) {
    const firstPlus = plusLines(diff).find((l) => l.text.trim() !== '')?.text.trim() ?? diff.path;
    if (WORKFLOW.test(diff.path)) {
      const named = plusLines(diff).find((l) => /^name:/.test(l.text.trim()))?.text.trim();
      additions.push({ key: `workflow:${diff.path}`, kind: 'workflow', name: diff.path, file: diff.path, evidence: named ?? firstPlus });
    }
    if (basename(diff.path) === 'package.json') {
      let name = diff.path.includes('/') ? diff.path.slice(0, diff.path.lastIndexOf('/')) : '.';
      try {
        const declared: unknown = JSON.parse(stripBom((await repo.readFile(headSha, diff.path)) ?? ''))?.name;
        if (typeof declared === 'string' && declared !== '') name = declared;
      } catch {
        // an unparseable package.json keeps its directory as the name
      }
      const evidence = plusLines(diff).find((l) => l.text.includes('"name"'))?.text.trim() ?? firstPlus;
      additions.push({ key: `package:${name}`, kind: 'package', name, file: diff.path, evidence });
    }
  }
  if (addedFiles.length > 0) {
    const baseDirs = new Set<string>();
    for (const p of await repo.listFiles(baseSha)) {
      const segs = p.split('/');
      for (let i = 1; i < segs.length; i++) baseDirs.add(segs.slice(0, i).join('/'));
    }
    const seen = new Set<string>();
    for (const { diff } of addedFiles) {
      const segs = diff.path.split('/');
      const dirs: string[] = [];
      if (segs.length >= 2 && !segs[0]!.startsWith('.')) {
        dirs.push(segs[0]!);
        if (segs.length >= 3 && !segs[1]!.startsWith('.')) dirs.push(`${segs[0]}/${segs[1]}`);
      }
      const dir = dirs.find((d) => !baseDirs.has(d));
      if (dir === undefined || seen.has(dir)) continue;
      seen.add(dir);
      additions.push({ key: `directory:${dir}`, kind: 'directory', name: dir, file: diff.path, evidence: diff.path });
    }
  }
  additions.sort((a, b) => byText(a.key, b.key));

  return {
    files, skippedFiles, removedPaths, renamed,
    touchedPaths: codeFiles.map((f) => f.diff.path),
    tokens,
    scripts: { added: [...scriptsAdded.keys()].sort(byText), removed: [...scriptsRemoved.keys()].sort(byText) },
    envVars: { added: envAdded, removed: envRemoved },
    changedLines, addedLines, additions,
    codeChanged: codeFiles.length > 0,
  };
}
