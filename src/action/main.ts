import * as core from '@actions/core';
import { context } from '@actions/github';
import { GitRepo } from '../engine/index.ts';
import { runAnalyze, type Logger, type Summary } from './analyze-run.ts';
import { runApply, type CommentEvent } from './apply-run.ts';
import { createPrApi } from './github-api.ts';
import { modelSetup } from './model-setup.ts';

/** Comments and reviews made with GITHUB_TOKEN appear as this user; used when GitHub doesn't say whose token it is. */
const BOT_LOGIN = 'github-actions[bot]';

/** The mode for an event: pull requests analyze, comment edits apply; an explicit `analyze` or `apply` input wins. */
export function chooseMode(eventName: string, input: string): 'analyze' | 'apply' | null {
  if (input === 'analyze' || input === 'apply') return input;
  if (input !== 'auto') return null;
  if (eventName === 'pull_request') return 'analyze';
  if (eventName === 'issue_comment') return 'apply';
  return null;
}

/** The comment edit that starts an apply run, or null when the comment isn't on a pull request. */
export function commentEvent(payload: typeof context.payload): CommentEvent | null {
  const { issue, comment, sender, changes } = payload;
  if (!issue?.pull_request || !comment) return null;
  const from: unknown = changes?.body?.from;
  return {
    prNumber: issue.number, commentId: comment.id, commentBody: comment.body ?? '', previousBody: typeof from === 'string' ? from : null,
    commentAuthor: comment.user?.login ?? '', sender: sender?.login ?? '', senderType: sender?.type ?? '',
  };
}

/** The Action's entry point. Never fails the job (D-07): problems become warnings and a job summary. */
export async function main(): Promise<void> {
  try {
    const mode = chooseMode(context.eventName, core.getInput('mode') || 'auto');
    if (mode === null) {
      core.notice(`Context Drift Guard: nothing to do for the "${context.eventName}" event.`);
      return;
    }
    const { owner, repo } = context.repo;
    const api = createPrApi(core.getInput('github-token'), owner, repo);
    // A github-token from an app or a person posts under another login, and the bot must find its own comments again.
    const botLogin = () => api.login().catch(() => BOT_LOGIN);
    const configPath = core.getInput('config-path') || '.github/drift-guard.yml';
    const summary: Summary = { add: (markdown) => { core.summary.addRaw(markdown, true); }, write: async () => { await core.summary.write(); } };
    const log: Logger = { info: (m) => core.info(m), warning: (m) => core.warning(m) };

    if (mode === 'analyze') {
      const pullRequest = context.payload.pull_request;
      if (!pullRequest) {
        core.warning('Context Drift Guard: analyze mode runs on pull request events.');
        return;
      }
      // Provider, key, model and server come only from the workflow inputs (§6.6); a wrong combination stops here.
      const setup = modelSetup({ provider: core.getInput('provider') || 'anthropic', apiKey: core.getInput('api-key'),
        model: core.getInput('model'), baseUrl: core.getInput('base-url') });
      if (setup.problem !== null) {
        core.warning(`Context Drift Guard: ${setup.problem}`);
        summary.add(`### Context Drift Guard\n\n${setup.problem}`);
        await summary.write();
        return;
      }
      const repoReader = new GitRepo(process.env.GITHUB_WORKSPACE ?? process.cwd());
      try {
        await repoReader.commitDate(String(pullRequest.base?.sha));
      } catch {
        core.warning('Set fetch-depth: 0 on actions/checkout so the base commit is available.');
        return;
      }
      const outcome = await runAnalyze({
        api, repo: repoReader, model: setup.client, defaultModel: setup.defaultModel, provider: setup.provider,
        prNumber: pullRequest.number, configPath, botLogin: await botLogin(), now: new Date(), summary, log,
      });
      core.info(`Context Drift Guard: ${outcome.skipped ? `skipped (${outcome.skipped})` : `${outcome.pending} pending, ${outcome.inline} inline, comment ${outcome.posted}`}.`);
      return;
    }

    const event = commentEvent(context.payload);
    if (!event) {
      core.notice('Context Drift Guard: this comment is not on a pull request.');
      return;
    }
    const pushToken = core.getInput('push-token');
    const outcome = await runApply({
      api, pushApi: pushToken ? createPrApi(pushToken, owner, repo) : api, botLogin: await botLogin(), configPath, summary, log, event,
    });
    core.info(`Context Drift Guard: ${outcome.ignored ? `ignored (${outcome.ignored})` : `applied ${outcome.applied.length}, rejected ${outcome.rejected.length}, outdated ${outcome.outdated.length}`}.`);
  } catch (err) {
    core.warning(`Context Drift Guard failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
