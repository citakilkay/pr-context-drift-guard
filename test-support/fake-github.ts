import { NotFastForwardError, type CheckRun, type IssueComment, type PrApi, type PullInfo, type ReviewComment, type ReviewCommentInput, type ReviewThread, type Role } from '../src/action/github-api.ts';

/** An in-memory PrApi for the run tests: one pull request, its head files, comments, reviews and commits. */
export class FakePrApi implements PrApi {
  pull: PullInfo;
  files: Map<string, string>;
  changed: string[];
  comments: IssueComment[] = [];
  threads: ReviewThread[] = [];
  reviews: Array<{ commitSha: string; comments: ReviewCommentInput[] }> = [];
  /** The inline comments on the pull request, newest first. */
  reviewComments: ReviewComment[] = [];
  /** The login this token's comments appear under. */
  botLogin = 'github-actions[bot]';
  commits: Array<{ branch: string; parentSha: string; files: Array<{ path: string; text: string }>; message: string; sha: string }> = [];
  /** When set, createReview fails with an error carrying this HTTP status. */
  failReviewWith: number | null = null;
  /** listReviewComments misses comments posted since the last call this many times, as a lagging read would. */
  lagReviewComments = 0;
  /** commitFiles reports a moved branch this many times before it succeeds. */
  notFastForwardTimes = 0;
  /** When set, commitFiles fails with an error carrying this HTTP status. */
  failCommitWith: number | null = null;
  checkRuns: Array<{ headSha: string; name: string; conclusion: string; title: string; summary: string }> = [];
  /** When set, setCheckRun fails with an error carrying this HTTP status. */
  failCheckRunsWith: number | null = null;
  readonly #roles: Record<string, Role>;
  #nextCommentId = 1000;
  #nextReviewCommentId = 5000;
  #unseen = 0;

  constructor(init: { pull: PullInfo; files?: Record<string, string>; changed?: string[]; roles?: Record<string, Role> }) {
    this.pull = init.pull;
    this.files = new Map(Object.entries(init.files ?? {}));
    this.changed = init.changed ?? [];
    this.#roles = init.roles ?? {};
  }

  async login(): Promise<string> {
    return this.botLogin;
  }

  async getPull(): Promise<PullInfo> {
    return { ...this.pull };
  }

  async changedFiles(): Promise<string[]> {
    return [...this.changed];
  }

  async listComments(): Promise<IssueComment[]> {
    return this.comments.map((c) => ({ ...c }));
  }

  async createComment(_n: number, body: string): Promise<number> {
    const id = this.#nextCommentId++;
    this.comments.push({ id, body, userLogin: this.botLogin });
    return id;
  }

  async updateComment(id: number, body: string): Promise<void> {
    const comment = this.comments.find((c) => c.id === id);
    if (!comment) throw Object.assign(new Error('Not Found'), { status: 404 });
    comment.body = body;
  }

  async createReview(_n: number, commitSha: string, comments: ReviewCommentInput[]): Promise<void> {
    if (this.failReviewWith !== null) throw Object.assign(new Error(`HTTP ${this.failReviewWith}`), { status: this.failReviewWith });
    this.reviews.push({ commitSha, comments });
    for (const c of comments) this.reviewComments.unshift({ id: this.#nextReviewCommentId++, body: c.body, userLogin: this.botLogin });
    this.#unseen = comments.length;
  }

  async listReviewComments(): Promise<ReviewComment[]> {
    const hidden = this.#unseen > 0 && this.lagReviewComments-- > 0 ? this.#unseen : 0;
    this.#unseen = 0;
    return this.reviewComments.slice(hidden).map((c) => ({ ...c }));
  }

  async listReviewThreads(): Promise<ReviewThread[]> {
    return this.threads.map((t) => ({ ...t, commentIds: [...t.commentIds] }));
  }

  async role(user: string): Promise<Role> {
    return Object.hasOwn(this.#roles, user) ? this.#roles[user]! : 'none';
  }

  async readFile(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async commitFiles(branch: string, parentSha: string, files: Array<{ path: string; text: string }>, message: string): Promise<string> {
    if (this.notFastForwardTimes > 0) {
      this.notFastForwardTimes--;
      throw new NotFastForwardError();
    }
    if (this.failCommitWith !== null) throw Object.assign(new Error(`HTTP ${this.failCommitWith}`), { status: this.failCommitWith });
    for (const f of files) this.files.set(f.path, f.text);
    const sha = `c${this.commits.length + 1}`;
    this.pull.headSha = sha;
    this.commits.push({ branch, parentSha, files, message, sha });
    return sha;
  }

  async setCheckRun(headSha: string, run: CheckRun): Promise<void> {
    if (this.failCheckRunsWith !== null) throw Object.assign(new Error(`HTTP ${this.failCheckRunsWith}`), { status: this.failCheckRunsWith });
    this.checkRuns.push({ headSha, ...run });
  }
}
