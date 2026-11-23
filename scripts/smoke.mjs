// Runs the bundle as GitHub would: for an event it ignores, for a pull request with a wrong provider input, and for pull
// requests that build each SDK's client. Checks that it loads, says so and exits 0 each time.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function runBundle(eventName, event, inputs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'drift-guard-smoke-'));
  const eventPath = join(dir, 'event.json');
  const summaryPath = join(dir, 'summary.md');
  writeFileSync(eventPath, JSON.stringify(event));
  writeFileSync(summaryPath, '');
  const result = spawnSync(process.execPath, ['dist/index.js'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summaryPath, GITHUB_REPOSITORY: 'o/r', 'INPUT_GITHUB-TOKEN': 'x', ...inputs },
  });
  const summary = readFileSync(summaryPath, 'utf8');
  rmSync(dir, { recursive: true, force: true });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  return { status: result.status, stdout: result.stdout ?? '', summary };
}

const failures = [];
const ignored = runBundle('push', {});
if (ignored.status !== 0 || !ignored.stdout.includes('nothing to do for the "push" event')) failures.push(`push event (exit ${ignored.status})`);
const wrongInput = runBundle('pull_request', { pull_request: { number: 1, base: { sha: '0000000' } } }, { INPUT_PROVIDER: 'claude' });
if (wrongInput.status !== 0 || !wrongInput.summary.includes('Unknown provider "claude"')) failures.push(`wrong provider input (exit ${wrongInput.status})`);
// The client is built in the bundle, then the run stops at the checkout check, because the base commit doesn't exist.
for (const provider of ['anthropic', 'openai']) {
  const built = runBundle('pull_request', { pull_request: { number: 1, base: { sha: '0000000' } } }, { INPUT_PROVIDER: provider, 'INPUT_API-KEY': 'k' });
  if (built.status !== 0 || !built.stdout.includes('Set fetch-depth: 0') || built.stdout.includes('Context Drift Guard failed')) {
    failures.push(`${provider} client in the bundle (exit ${built.status})`);
  }
}
if (failures.length > 0) {
  console.error(`smoke: FAILED: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('smoke: ok');
