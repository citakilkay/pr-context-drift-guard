# PR Context Drift Guard

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![GitHub Actions](https://img.shields.io/badge/GitHub%20Actions-Node%2024-2088FF)](action.yml)

A GitHub Action that reads every pull request and proposes the minimal edits needed to keep your **docs, code comments, config templates, and AI-agent context files** (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`, skills, ADRs) accurate — while flagging changes that contradict your project's **higher-level concept or architecture docs**.

- **Free & self-contained (BYOK):** Runs entirely inside your GitHub Actions runner using your repository's own API key (**Anthropic**, **OpenAI**, **Google Gemini**, **DeepSeek**, or any **OpenAI-compatible** endpoint like OpenRouter, Groq, or Ollama). No external server, no telemetry.
- **Accept or reject in seconds:** Single-option edits inside the PR diff post as native **GitHub inline suggestions**. Everything else goes into **one sticky PR comment** with checkboxes (`Accept`, `Apply A` / `Apply B`, `Reject`, `Not a conflict`) — tick a box and the bot commits the edit straight to the PR branch.
- **Non-blocking & workflow-agnostic:** Never judges whether your code works, never checks task completion or flips task-tracking checkboxes, never edits executable code, and never fails a CI job unless you explicitly opt in to blocking hierarchy conflicts.

---

## Quick Start

1. Add your model provider's API key as a repository secret named `MODEL_API_KEY` (**Settings → Secrets and variables → Actions**).
2. Add `.github/workflows/drift-guard.yml` and merge it to your default branch (`main`):

```yaml
name: Context Drift Guard
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [edited]

# Per pull request, a newer push replaces a waiting one and a newer tick a waiting tick. Other comment edits stay out of their way.
concurrency:
  group: drift-guard-${{ github.event_name }}-${{ github.event.pull_request.number || contains(github.event.comment.body, '<!-- drift-guard:sticky -->') && github.event.issue.number || github.run_id }}

jobs:
  analyze:
    if: github.event_name == 'pull_request'
    concurrency: drift-guard-${{ github.event.pull_request.number }} # the two jobs take turns
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      # checks: write   # uncomment only if you set `block: true` on a hierarchy tier
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: citakilkay/pr-context-drift-guard@v1
        with:
          provider: anthropic # anthropic | openai | gemini | deepseek | openai-compatible
          api-key: ${{ secrets.MODEL_API_KEY }}

  apply:
    if: >-
      github.event_name == 'issue_comment' &&
      github.event.issue.pull_request &&
      contains(github.event.comment.body, '<!-- drift-guard:sticky -->')
    concurrency: drift-guard-${{ github.event.issue.number }}
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
      # checks: write   # uncomment only if you set `block: true` on a hierarchy tier
    steps:
      - uses: citakilkay/pr-context-drift-guard@v1
        with:
          mode: apply
```

> **Note:** Checkbox `Accept` / `Apply` triggers run on `issue_comment` events, which GitHub executes from your **default branch**. Merge the workflow file to `main` first for checkbox commits to activate.

> **No comment on a pull request?** The bot comments when it finds something, or when it could not check the PR at all (a rejected key, no credit, a provider outage). Otherwise it stays quiet, and the workflow run's summary shows what it checked.

### Provider Examples

Swap the `with:` block on the `analyze` step for any supported provider:

| Provider | Built-in Default Model | Workflow Inputs |
|---|---|---|
| **Anthropic** | `claude-sonnet-5-5` | `provider: anthropic` + `api-key: ${{ secrets.MODEL_API_KEY }}` |
| **OpenAI** | `gpt-6-luna` | `provider: openai` + `api-key: ${{ secrets.MODEL_API_KEY }}` |
| **Google Gemini** | `gemini-3.5-flash-lite` | `provider: gemini` + `api-key: ${{ secrets.MODEL_API_KEY }}` |
| **DeepSeek** | `deepseek-flash` | `provider: deepseek` + `api-key: ${{ secrets.MODEL_API_KEY }}` |
| **OpenRouter / Ollama / Custom** | *(required via `model`)* | `provider: openai-compatible`, `base-url: https://openrouter.ai/api/v1`, `model: anthropic/claude-sonnet-5-5`, `api-key: ${{ secrets.MODEL_API_KEY }}` |

You can override `model:` on any built-in provider (for example `model: claude-haiku-5-5` or `model: deepseek-v4-pro`), or configure different models per pass in `.github/drift-guard.yml`.

---

## What It Checks

### 1. Context Drift (Ranked by Consequence)

Instead of feeding an entire diff to an agent and asking open-ended questions, PR Context Drift Guard deterministically shortlists specific claims, references, comments, and co-changed docs, then verifies **one statement at a time** against structured schemas:

| Level | Meaning | Typical Examples |
|---|---|---|
| **Recommended** | Leaving the text as-is will mislead a developer or coding agent into a wrong command, broken path, or false assumption | Renamed/removed scripts, paths, env vars, routes, stale claims (`"There is no CI"`), stale JSDoc on changed functions |
| **Worth adding** | Context is accurate so far, but omits something new introduced by the PR | Undocumented environment variables (`.env.example`), new commands, new modules or conventions |
| **Optional** | Clarity or consistency polish (collapsed by default) | Cross-links or duplicate wording |

When multiple fixes make sense (e.g., adding a new env var to `.env.example` vs. `README.md`, or updating a decision doc vs. changing the code), the proposal presents up to **3 lettered options**, marks one **`· recommended`**, and gives a one-line reason why.

### 2. Document Hierarchy & Concept Alignment

AI-assisted repositories often organize docs from high-level intent down to implementation details. Higher tiers bind lower tiers and code:

- **Upward contradiction → Conflict:** If a PR's code or lower doc contradicts a binding rule/decision in a higher doc (without updating that higher doc in the same PR), the bot raises a **Conflict** above all proposals with two ways out: **Make it fit** (change the PR) or **The plan changed** (supersede/update the higher doc, allowed on every tier except the top Concept tier by default).
- **Top-down change → Cascade:** When a PR updates a higher-tier doc, lower-tier docs that now disagree receive ordinary **Recommended** proposals so the change propagates cleanly downward.
- **Descriptive details follow code:** Renamed paths, commands, or counts inside higher docs are treated as normal drift proposals rather than conflicts.

---

## Example PR Comment

````markdown
## Context Drift Guard: 1 conflict, 2 proposals

### Conflicts

**1. Goes against the Overview: "ORM: TypeORM … Not Prisma"**
This PR adds `@prisma/client` and a Prisma schema, while `docs/00-OVERVIEW.md` locks TypeORM as the ORM.
`docs/00-OVERVIEW.md` line 24; this PR: `package.json` line 19: `"@prisma/client": "^6.0.0"`

**A. Make it fit** · recommended

Remove `@prisma/client` and the Prisma schema from this PR, and keep TypeORM.

_The bot can't make this change. Make it in this PR, and the bot checks again after your next push._

**B. The plan changed**

<details><summary>Proposed edit</summary>

`docs/00-OVERVIEW.md` lines 24–24

```diff
- - ORM: TypeORM across all services (not Prisma).
+ - ~~ORM: TypeORM across all services (not Prisma).~~ SUPERSEDED 2026-11-23: migrated to Prisma.
```
</details>

- [ ] Apply B

Why A: `00-OVERVIEW.md` locks TypeORM and the PR description does not state an intentional ORM migration.

- [ ] Not a conflict

### Recommended

**1. `AGENTS.md`: `seed` script was renamed to `db:seed`**
This PR renames the `seed` npm script to `db:seed`, so `npm run seed` in setup instructions now fails.

<details><summary>Proposed edit</summary>

`AGENTS.md` lines 18–18

```diff
- Run `npm run seed` before starting the local server.
+ Run `npm run db:seed` before starting the local server.
```
</details>

- [ ] Accept
- [ ] Reject

### Worth adding

**2. `.env.example`: New `API_MAX_RETRIES` setting isn't documented**
This PR reads `process.env.API_MAX_RETRIES` in the HTTP client, and no context file mentions it.

**A. Add to `.env.example`** · recommended

<details><summary>Proposed edit</summary> … </details>

- [ ] Apply A

**B. Document in `README.md` Configuration**

<details><summary>Proposed edit</summary> … </details>

- [ ] Apply B

Why A: `.env.example` already lists every other `API_*` client setting.

- [ ] Reject
````

---

## Document Hierarchy Setup

Works out of the box **without configuration**:
1. **Configured (`.github/drift-guard.yml`):** Guaranteed order, optional branch scoping (`binds`), and optional merge-blocking (`block: true`).
2. **Inferred automatically:** If `hierarchy` is omitted, the engine reads any explicit chain stated in your docs (e.g., `Concept → Overview → MVP → Sprint → Task`), `Parent:` links at the top of Markdown files, or standard doc names (`CONCEPT.md`, `VISION.md`, `OVERVIEW.md`, `docs/adr/**`, `MVP.md`, `docs/specs/**`). Inferred hierarchies are always displayed in the job summary and never block merges.
3. **Disabled:** Set `hierarchy: none` in `.github/drift-guard.yml` to run drift detection only.

**Recommended hierarchy for AI-driven repositories:**
`Concept` → `Platform` *(optional, multi-app repos)* → `Overview & ADRs` → `MVP & Phases` → `Sprint` → `Tasks / Specs` → `Code`

---

## Configuration (`.github/drift-guard.yml`)

Configuration is completely optional. Create `.github/drift-guard.yml` only when you want to customize paths, hierarchy rules, models, or caps:

```yaml
context:
  include: ["prompts/**/*.txt"]                      # extra context files beyond Markdown, .cursorrules, .env.example
  exclude: ["vendor/**", "docs/generated/**"]        # never read or edited
  read-only: ["notes/**", "docs/sprints/**"]         # read for background, never edited, never bind in hierarchy
  key-docs: ["README.md", "AGENTS.md", "CLAUDE.md"]  # read first; preferred targets for missing context

hierarchy:                                           # ordered top-down; omit to infer, or set `none` to disable
  - tier: Concept
    paths: ["docs/CONCEPT.md"]
    block: true                                      # fail `Context Drift Guard: conflicts` check on open conflicts
    draft-plan-changes: false                        # default is false for top tier, true for lower tiers
  - tier: Overview
    paths: ["docs/00-OVERVIEW.md", "docs/adr/**"]
    block: true
  - tier: Service A
    paths: ["services/a/OVERVIEW.md"]
    binds: ["services/a/**"]                         # branch scoping: binds only files under services/a/
  - tier: Tasks
    paths: ["docs/specs/**", "docs/sprints/**"]

comments:
  languages: [typescript, javascript]                # code comment drift languages

model:                                               # optional per-step model overrides (provider stays in workflow)
  verify: claude-haiku-5-5
  missing: claude-sonnet-5-5
  conflicts: claude-sonnet-5-5
  effort: medium                                     # low | medium | high

max-proposals: 10                                    # 1–50 (default: 10)
max-conflicts: 5                                     # 1–20 (default: 5)
skip-drafts: true                                    # skip draft PRs until marked ready for review
```

**Built-in defaults:**
- **Editable context surfaces:** `**/*.md`, `**/*.mdx`, `**/*.mdc`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.cursor/rules/**`, `.env.example` / `.env.sample` / `.env.template`, and comments in changed TypeScript/JavaScript files.
- **Read-only by default:** `CHANGELOG*`, `HISTORY*`, `**/archive/**`, `**/archived/**`, `**/research/**`, `**/reports/**` (unless explicitly listed in `context.include`).
- **Always excluded / protected:** `.github/workflows/**`, lockfiles, `node_modules/`, `dist/`, `*.min.js`, source maps, generated files, and binaries.

---

## Action Inputs

| Input | Default | Description |
|---|---|---|
| `mode` | `auto` | `auto` (`analyze` on `pull_request`, `apply` on `issue_comment`), `analyze`, or `apply` |
| `provider` | `anthropic` | `anthropic`, `openai`, `gemini`, `deepseek`, or `openai-compatible` |
| `api-key` | — | Provider API key from a repository secret (required in `analyze` mode) |
| `model` | *(provider default)* | Model override for all passes (required when `provider: openai-compatible`) |
| `base-url` | — | Custom endpoint URL (allowed only when `provider: openai-compatible`) |
| `github-token` | `${{ github.token }}` | Token used for PR comments, inline review suggestions, check runs, and reading files. If you change it, pass the same token to both jobs |
| `push-token` | — | Optional PAT or GitHub App token used only to commit accepted edits, so CI runs on the bot's commit without waiting for approval |
| `config-path` | `.github/drift-guard.yml` | Path to optional repository configuration file |

---

## Security, Permissions & Fork PRs

- **Prompt-injection defenses:** PR titles, descriptions, diffs, and repository files are wrapped inside escaped `<untrusted>` fences before reaching any model. Every model response must pass strict schema validation and deterministic file-boundary checks (`validateEdit`) — workflows, lockfiles, and non-comment code lines can never be modified, even if a prompt injection attempts it.
- **No code execution on `apply`:** The `apply` job never checks out or runs code from the PR branch; it verifies writer permissions, re-matches target lines via the GitHub API, and creates a commit directly via the Git Data API.
- **Credential isolation:** Provider, API key, and server URL come strictly from workflow inputs (never from repository config files or runner environment variables).
- **Fork pull requests:** Skipped in v1 with a notice, because GitHub withholds secrets on `pull_request` events from forks and pushing accepted edits back to a fork requires elevated cross-repo permissions.
- **`GITHUB_TOKEN` commits & CI re-runs:** When the bot commits an accepted edit with the default `GITHUB_TOKEN`, GitHub holds the pull request's workflow runs until someone with write access selects **Approve workflows to run** in the merge box. To have CI run on that commit by itself, pass a fine-grained PAT or GitHub App token to `push-token`.

---

## Cost & Performance

Because deterministic shortlisting filters your repository down to affected claims before calling the model (capped per run by `BudgetedModel`), runs stay fast and inexpensive:

- **Median runtime:** ~20–35 seconds per PR.
- **Typical cost per PR:** ~\$0.01–\$0.06 on `claude-haiku-5-5` or `deepseek-flash`, and ~\$0.15–\$0.25 on `claude-sonnet-5-5` (well below the \$0.50–\$2.00 cost of full agentic PR review sessions).
- On a 69-case historical replay benchmark (drift replays, doc-sync pairs, quiet PRs, and seeded concept contradictions), `claude-sonnet-5-5` achieved **94% conflict precision** (15 of 16) with **0 false conflicts across 21 quiet PRs**, and **73% precision on Recommended proposals** (19 of 26). *(Note: Anthropic and DeepSeek were benchmarked directly; OpenAI and Gemini adapters share the same validated contract with provisional default models.)*

---

## Development

Requires **Node.js 24+** and `git`.

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run smoke
```

## License

[MIT](LICENSE)
