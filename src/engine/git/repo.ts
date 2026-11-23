import { execFile } from 'node:child_process';
import { parseUnifiedDiff } from '../diff/parse.ts';
import type { FileDiff, RepoReader } from '../types.ts';

const MAX_BUFFER = 512 * 1024 * 1024;

interface GitResult { code: number; stdout: Buffer; stderr: string }

/** Runs git without a shell. Resolves with the exit code; rejects only when git can't run or its output overflows. */
function runGit(dir: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', dir, '-c', 'core.quotepath=false', ...args], { encoding: 'buffer', maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (err && typeof code !== 'number') reject(err);
      else resolve({ code: typeof code === 'number' ? code : 0, stdout, stderr: stderr.toString('utf8') });
    });
  });
}

async function gitOk(dir: string, args: string[]): Promise<Buffer> {
  const r = await runGit(dir, args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim()}`);
  return r.stdout;
}

/** RepoReader over the git CLI. Works on normal and bare repositories. */
export class GitRepo implements RepoReader {
  readonly gitDir: string;

  constructor(gitDir: string) {
    this.gitDir = gitDir;
  }

  async readFile(sha: string, path: string): Promise<string | null> {
    const r = await runGit(this.gitDir, ['cat-file', 'blob', `${sha}:${path}`]);
    if (r.code === 128) return null;
    if (r.code !== 0) throw new Error(`git cat-file failed (exit ${r.code}): ${r.stderr.trim()}`);
    if (r.stdout.subarray(0, 8000).includes(0)) return null;
    try {
      // ignoreBOM keeps a leading BOM in the text (the default strips it), so splitText sees it and edits write it back.
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(r.stdout);
    } catch {
      return null;
    }
  }

  async listFiles(sha: string): Promise<string[]> {
    const out = await gitOk(this.gitDir, ['ls-tree', '-r', '-z', '--name-only', sha]);
    return out.toString('utf8').split('\0').filter(Boolean).sort();
  }

  async diff(baseSha: string, headSha: string): Promise<FileDiff[]> {
    const out = await gitOk(this.gitDir, [
      'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '-U3', '--src-prefix=a/', '--dst-prefix=b/', `${baseSha}...${headSha}`,
    ]);
    return parseUnifiedDiff(out.toString('utf8'));
  }

  async grepFiles(sha: string, word: string, pathspecs: string[] = []): Promise<string[]> {
    const args = ['grep', '-l', '-z', '-F', '-w', '-e', word, sha];
    if (pathspecs.length > 0) args.push('--', ...pathspecs);
    const r = await runGit(this.gitDir, args);
    if (r.code === 1) return [];
    if (r.code !== 0) throw new Error(`git grep failed (exit ${r.code}): ${r.stderr.trim()}`);
    const prefix = `${sha}:`;
    return r.stdout.toString('utf8').split('\0').filter(Boolean).map((p) => (p.startsWith(prefix) ? p.slice(prefix.length) : p)).sort();
  }

  async commitDate(sha: string): Promise<Date> {
    const out = await gitOk(this.gitDir, ['show', '-s', '--format=%cI', sha]);
    return new Date(out.toString('utf8').trim());
  }

  async lastCommitTouching(fromSha: string, toSha: string, path: string): Promise<string | null> {
    const out = await gitOk(this.gitDir, ['log', '-1', '--format=%H', `${fromSha}..${toSha}`, '--', path]);
    return out.toString('utf8').trim() || null;
  }

  async changeSets(untilSha: string, since: Date): Promise<string[][]> {
    const out = await gitOk(this.gitDir, ['log', '--no-merges', '--format=%x00%H', '--name-only', `--since=${since.toISOString()}`, untilSha]);
    return out.toString('utf8').split('\0').slice(1).map((chunk) => chunk.split('\n').slice(1).filter(Boolean).sort());
  }
}
