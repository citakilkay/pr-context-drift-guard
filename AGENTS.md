# AGENTS.md

Instructions for coding agents working in this repository (Claude Code, Codex, Antigravity, Cursor, etc.).

## Overview

**PR Context Drift Guard** is a TypeScript GitHub Action backed by a GitHub-independent analysis engine. On each pull request it proposes minimal edits to docs, code comments, config templates, and AI-agent context files, and checks changes against the repository's document hierarchy for contradictions. Reviewers accept or reject proposals directly on GitHub via inline suggestions or checkboxes in a single sticky comment.

- Default branch: `main`.
- Runtime: Node 24+ (`runs.using: node24`). Node runs `.ts` sources directly via type stripping, and `tsc` only type-checks (`erasableSyntaxOnly`). Keep `.ts` extensions on relative imports.

## Commands

Requires Node 24+ and `git` on `PATH`.

```bash
npm run typecheck                                             # tsc type check only
npm test                                                      # full vitest suite
npx vitest run src/engine/assemble.test.ts                    # single test file
npx vitest run src/engine/assemble.test.ts -t "groups drafts" # filter by test name
npm run build                                                 # bundle src/action/entry.ts -> dist/index.js, dist/licenses.txt
npm run smoke:dist                                            # run dist/index.js with synthetic GitHub events
npm run eval                                                  # offline replay evaluation CLI (prints usage)
```

Full CI check:

```bash
npm run typecheck && npm test && npm run build && git diff --exit-code -- dist/ && npm run smoke:dist
```

`dist/index.js` and `dist/licenses.txt` (the bundled packages' license texts) are committed to the repository, and CI fails if a fresh build differs from `dist/`. Whenever you modify `src/engine/`, `src/action/`, or runtime dependencies, run `npm run build` and commit `dist/` alongside your changes.

## Architecture

Three modules with a strict dependency boundary:

1. **Engine (`src/engine/`)**: Pure analysis library with zero GitHub dependencies. `src/engine/boundary.test.ts` fails on any import of `@actions/*`, `@octokit/*`, or `src/action/`. Both the Action and the eval CLI import the engine exclusively through `src/engine/index.ts`.
   - `diff/` & `classify.ts`: Parses unified diffs and classifies paths (`excluded`, `code`, `context` with `read-only`/`plan`/`living` access, or `other`).
   - `hierarchy/` & `conflicts/`: Resolves configured or inferred document hierarchies and selects candidate pairs ranked by anchor rarity, then tier height.
   - `index/` & `shortlist/`: Indexes Markdown claims/references, extracts comments near changed TypeScript/JavaScript code, and deterministically ranks statements to check without calling a model.
   - `passes/`: Verifies shortlisted claims (`verify.ts`), checks hierarchy conflicts (`conflict.ts`) and top-down cascades (`cascade.ts`), and detects missing context (`missing.ts`).
   - `assemble.ts`: Assigns levels (`recommended`, `worth-adding`, `optional`), groups drafts by cause, computes stable fingerprints, deduplicates overlapping edits, and applies caps.
   - `model/`: `ModelClient` adapters for Anthropic and OpenAI-compatible APIs (OpenAI, Gemini, DeepSeek, and custom servers), wrapped with `BudgetedModel` token/call caps and `completeValidated` Zod schema enforcement.

2. **Action (`src/action/`)**: GitHub event wrapper (`main.ts` -> `entry.ts`).
   - **Analyze (`pull_request`, `analyze-run.ts`)**: Runs `analyze()` on the checked-out repo, maintains one sticky comment (`<!-- drift-guard:sticky -->`), posts inline review suggestions when single-option edits fall inside the PR diff, and updates the optional `Context Drift Guard: conflicts` check run when a configured tier sets `block: true`.
   - **Apply (`issue_comment` edited, `apply-run.ts`)**: Reads ticked checkboxes from the live sticky comment, verifies write permission, re-locates and re-validates edits against the current PR head via the GitHub API, and commits accepted edits through the Git Data API without checking out or executing PR code.
   - **State (`state.ts`, `ticks.ts`, `render.ts`)**: Deflated, base64-encoded JSON stored in a hidden HTML comment block inside the sticky comment.

3. **Eval (`src/eval/`)**: Offline CLI that replays git history as synthetic pull requests (stripped replays, doc-sync pairs, stripped higher-doc updates, and seeded contradictions) with disk-cached model responses.

## Invariants

- **Never fail the workflow job**: `analyze()`, `loadConfig()`, `decodeState()`, and `main()` never throw uncaught errors and never call `core.setFailed`. Failures degrade to warnings, comment notes, or job summary messages.
- **Precision before recall**: If an edit cannot be uniquely located or fails validation, drop it rather than guessing.
- **Untrusted repository and PR input**: All repo/PR text sent to a model must be wrapped in `fence()` (`src/engine/passes/prompts.ts`). Every proposed edit passes `validateEdit` before rendering and again before committing. Rendered comment lines neutralise `<!--` and leading code fences so model/PR text cannot inject checkbox markers.
- **Stable fingerprints**: Proposal IDs hash the cause and replaced target text (never the proposed replacement), so rejections persist across rewordings while checkbox ticks bind to the exact option fingerprint shown to the reviewer.
- **Isolated credentials**: Provider, API key, and base URL come strictly from workflow inputs; SDK clients are constructed inside `withoutEnv` (`src/engine/model/env.ts`) so ambient runner environment variables cannot hijack requests.
- **Preserve file formatting**: Keep each edited file's BOM, CRLF/LF line endings, and trailing newline (`src/engine/edits/text.ts`). Repository sources use LF.

## Testing

Tests live beside source files as `*.test.ts` and run completely offline using `test-support/fake-model.ts` (`FakeModel`), `test-support/fake-github.ts` (`FakePrApi`), and `test-support/git-fixture.ts` (`createRepo`).
