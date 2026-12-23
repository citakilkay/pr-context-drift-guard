import { getOctokit } from '@actions/github';

export interface PullInfo { number: number; title: string; body: string; draft: boolean; baseSha: string; headSha: string; headRef: string; isFork: boolean }
export interface IssueComment { id: number; body: string; userLogin: string }
export interface ReviewCommentInput { path: string; startLine: number; line: number; body: string }
export interface ReviewComment { id: number; body: string; userLogin: string }
export interface ReviewThread { resolved: boolean; commentIds: number[] }
export type Role = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

/** The branch moved since its head was read, so the commit couldn't be added on top of it. */
export class NotFastForwardError extends Error {
  constructor(message = 'the branch moved') {
    super(message);
    this.name = 'NotFastForwardError';
  }
}

/** The GitHub calls the Action makes, behind an interface so tests can use an in-memory fake. */
export interface PrApi {
  /** The login the token's comments appear under, such as `github-actions[bot]`. */
  login(): Promise<string>;
  getPull(n: number): Promise<PullInfo>;
  changedFiles(n: number): Promise<string[]>;
  listComments(n: number): Promise<IssueComment[]>;
  createComment(n: number, body: string): Promise<number>;
  updateComment(id: number, body: string): Promise<void>;
  /** Posts one review with these inline comments; throws on HTTP errors. */
  createReview(n: number, commitSha: string, comments: ReviewCommentInput[]): Promise<void>;
  /** Of the pull request's 100 newest inline comments, those not outdated, newest first. */
  listReviewComments(n: number): Promise<ReviewComment[]>;
  listReviewThreads(n: number): Promise<ReviewThread[]>;
  role(user: string): Promise<Role>;
  /** Null when missing, binary or not UTF-8. */
  readFile(path: string, ref: string): Promise<string | null>;
  commitFiles(branch: string, parentSha: string, files: Array<{ path: string; text: string }>, message: string): Promise<string>;
  /** A completed check run on `headSha` (§5.4); throws on HTTP errors, such as 403 without the checks: write permission. */
  setCheckRun(headSha: string, run: CheckRun): Promise<void>;
}
/** `neutral` passes a required check without claiming success. */
export interface CheckRun { name: string; conclusion: 'success' | 'failure' | 'neutral'; title: string; summary: string }

const ROLES = new Set<Role>(['admin', 'maintain', 'write', 'triage', 'read', 'none']);
const statusOf = (err: unknown) => (err as { status?: unknown } | null)?.status;

type ThreadsQuery = { repository: { pullRequest: { reviewThreads: { nodes: Array<{ isResolved: boolean; comments: { nodes: Array<{ databaseId: number | null }> } }> } } | null } };
const THREADS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { isResolved comments(first: 20) { nodes { databaseId } } } } } }
}`;

/** Decodes file bytes like GitRepo: a NUL byte early on means binary, and the text must be UTF-8. The BOM is kept. */
function decodeText(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8000).includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** PrApi over Octokit, authenticated with `token`. `fetch` replaces the HTTP layer (tests). */
export function createPrApi(token: string, owner: string, repo: string, opts: { fetch?: typeof fetch } = {}): PrApi {
  const octokit = getOctokit(token, opts.fetch ? { request: { fetch: opts.fetch } } : {});
  const { rest } = octokit;
  return {
    async login() {
      return (await octokit.graphql<{ viewer: { login: string } }>('query { viewer { login } }')).viewer.login;
    },
    async getPull(n) {
      const { data } = await rest.pulls.get({ owner, repo, pull_number: n });
      return {
        number: data.number, title: data.title, body: data.body ?? '', draft: data.draft ?? false, baseSha: data.base.sha, headSha: data.head.sha,
        headRef: data.head.ref, isFork: !data.head.repo || data.head.repo.full_name !== data.base.repo.full_name,
      };
    },
    async changedFiles(n) {
      const files = await octokit.paginate(rest.pulls.listFiles, { owner, repo, pull_number: n, per_page: 100 });
      return files.map((f) => f.filename);
    },
    async listComments(n) {
      const comments = await octokit.paginate(rest.issues.listComments, { owner, repo, issue_number: n, per_page: 100 });
      return comments.map((c) => ({ id: c.id, body: c.body ?? '', userLogin: c.user?.login ?? '' }));
    },
    async createComment(n, body) {
      return (await rest.issues.createComment({ owner, repo, issue_number: n, body })).data.id;
    },
    async updateComment(id, body) {
      await rest.issues.updateComment({ owner, repo, comment_id: id, body });
    },
    async createReview(n, commitSha, comments) {
      await rest.pulls.createReview({
        owner, repo, pull_number: n, commit_id: commitSha, event: 'COMMENT',
        comments: comments.map((c) => ({
          path: c.path, line: c.line, side: 'RIGHT' as const,
          ...(c.startLine < c.line ? { start_line: c.startLine, start_side: 'RIGHT' as const } : {}), body: c.body,
        })),
      });
    },
    async listReviewComments(n) {
      const { data } = await rest.pulls.listReviewComments({ owner, repo, pull_number: n, sort: 'created', direction: 'desc', per_page: 100 });
      // An outdated comment has no line any more, and its suggestion can't be committed.
      return data.filter((c) => c.line != null).map((c) => ({ id: c.id, body: c.body, userLogin: c.user?.login ?? '' }));
    },
    async listReviewThreads(n) {
      const res = await octokit.graphql<ThreadsQuery>(THREADS, { owner, name: repo, number: n });
      return (res.repository.pullRequest?.reviewThreads.nodes ?? []).map((t) => ({
        resolved: t.isResolved, commentIds: t.comments.nodes.map((c) => c.databaseId).filter((id): id is number => id !== null),
      }));
    },
    async role(user) {
      try {
        const { data } = await rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: user });
        const named = (data as { role_name?: string }).role_name;
        if (named !== undefined && ROLES.has(named as Role)) return named as Role;
        return ROLES.has(data.permission as Role) ? data.permission as Role : 'none';
      } catch (err) {
        if (statusOf(err) === 404) return 'none';
        throw err;
      }
    },
    async readFile(path, ref) {
      try {
        const { data } = await rest.repos.getContent({ owner, repo, path, ref });
        if (Array.isArray(data) || data.type !== 'file') return null;
        let content = data.content ?? '';
        // The contents API leaves `content` empty for files over 1 MB; the blob API returns them.
        if (content === '' && data.size > 0) content = (await rest.git.getBlob({ owner, repo, file_sha: data.sha })).data.content;
        return decodeText(Buffer.from(content, 'base64'));
      } catch (err) {
        if (statusOf(err) === 404) return null;
        throw err;
      }
    },
    async commitFiles(branch, parentSha, files, message) {
      const { data: parent } = await rest.git.getCommit({ owner, repo, commit_sha: parentSha });
      const { data: tree } = await rest.git.getTree({ owner, repo, tree_sha: parent.tree.sha, recursive: 'true' });
      const modes = new Map(tree.tree.map((e) => [e.path, e.mode]));
      const entries = [];
      for (const f of files) {
        const { data: blob } = await rest.git.createBlob({ owner, repo, content: f.text, encoding: 'utf-8' });
        const mode = (modes.get(f.path) ?? '100644') as '100644' | '100755' | '040000' | '160000' | '120000';
        entries.push({ path: f.path, mode, type: 'blob' as const, sha: blob.sha });
      }
      const { data: newTree } = await rest.git.createTree({ owner, repo, base_tree: parent.tree.sha, tree: entries });
      const { data: commit } = await rest.git.createCommit({ owner, repo, message, tree: newTree.sha, parents: [parentSha] });
      try {
        await rest.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: commit.sha, force: false });
      } catch (err) {
        if (statusOf(err) === 422 && /fast.forward/i.test(err instanceof Error ? err.message : String(err))) throw new NotFastForwardError();
        throw err;
      }
      return commit.sha;
    },
    async setCheckRun(headSha, run) {
      await rest.checks.create({ owner, repo, name: run.name, head_sha: headSha, status: 'completed', conclusion: run.conclusion,
        output: { title: run.title, summary: run.summary } });
    },
  };
}
