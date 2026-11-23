import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface RepoFixture {
  dir: string;
  /** Writes (or, for null, deletes) the files, commits everything and returns the new SHA. */
  commit(files: Record<string, string | Uint8Array | null>, message: string, date?: string): Promise<string>;
  git(...args: string[]): Promise<string>;
  cleanup(): Promise<void>;
}

const FIRST_COMMIT = Date.parse('2026-06-01T00:00:00Z');

/** A throwaway git repository under os.tmpdir(), on branch main. */
export async function createRepo(): Promise<RepoFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'drift-guard-'));
  const git = (args: string[], env: Record<string, string> = {}) =>
    new Promise<string>((resolve, reject) => {
      execFile('git', ['-C', dir, ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`));
        else resolve(stdout);
      });
    });

  await git(['init', '-q', '-b', 'main']);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) {
    await git(['config', key!, value!]);
  }

  let commits = 0;
  return {
    dir,
    async commit(files, message, date) {
      for (const [path, content] of Object.entries(files)) {
        const full = join(dir, path);
        if (content === null) {
          await rm(full, { force: true });
        } else {
          await mkdir(dirname(full), { recursive: true });
          await writeFile(full, content);
        }
      }
      const when = date ?? new Date(FIRST_COMMIT + commits * 60_000).toISOString();
      commits++;
      await git(['add', '-A']);
      await git(['commit', '-q', '-m', message], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when });
      return (await git(['rev-parse', 'HEAD'])).trim();
    },
    git: (...args) => git(args),
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}
