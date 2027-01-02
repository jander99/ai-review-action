# AI Review Action

[![CI](https://github.com/jander99/ai-review-action/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jander99/ai-review-action/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

AI Review Action reviews pull requests and pushes with a large language model, then judges every proposed finding through a decision API so only well-supported findings are published. One model proposes, a decision model scores each finding against a keep/uncertain/drop policy, and the action posts the result as a batched PR review or a check run.

> **Coming from v2?** v3 lets the LLM read any tracked file, and only `openai` providers work for now. See [Migration from v2](#migration-from-v2), or the [v2 README](https://github.com/jander99/ai-review-action/blob/v2/README.md).

## Prerequisites

- A **Linux x64** runner (`ubuntu-latest` is fine).
- `actions/checkout` with `fetch-depth: 0` so the action can resolve the base commit and read repository instructions from it.
- `git` on `PATH`.
- A credential for the proposing LLM and one for the decision API, passed as the `llm-api-key` and `decision-api-key` inputs (store them as repository secrets).
- Node 24 on the runner (the action declares `using: node24`; GitHub-hosted runners provide it).

## Quickstart

```yaml
name: AI Review

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write
  checks: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0

      # For production, replace v3 with a full commit SHA.
      - uses: jander99/ai-review-action@v3
        with:
          llm-provider: openai
          llm-model: gpt-5
          llm-api-key: ${{ secrets.OPENAI_API_KEY }}
          decision-provider: systemone
          decision-base-url: https://api.subq.ai
          decision-model: subq-snap-latest
          decision-api-key: ${{ secrets.SUBQ_API_KEY }}
          post-comment: true
```

In production, resolve the `v3` tag to its full commit SHA and pin the action to it.

## Review types

The `code` review always runs. `review-type` adds others:

```yaml
review-type: security, accessibility   # code, security and one of your own
```

Each name needs a prompt file. The action looks in your repository first, then in its own [`prompts`](prompts) (`code` and `security`):

- **Add your own:** put the prompt in `.github/ai-review/<name>.md`. Names use lowercase letters, numbers and dashes.
- **Replace ours:** a file named `code.md` or `security.md` there is used instead of the shipped one.
- **Base branch only:** your files are read from the base commit, so a pull request cannot change its own review. A new file works once it is merged.
- **A name with no file fails the review** before any model is called.

All types share one triage and one posted review. Each added type runs its own agent, with its own lookups, so it costs about as many proposer tokens again. When two types report findings within 10 lines of each other, the decision model is asked whether they are the same defect, and only the stronger one is posted. A blocking finding is never dropped for one that does not block. If any type fails, no review is posted.

Use `prompts` for extra instructions that apply to every type, such as `prompts: text:We support Node 18.` A `file:` prompt is read from **your** checkout, not from this repository.

## Provider matrix

The proposing LLM and the decision API are chosen independently.

| Role | Input prefix | Supported providers |
|---|---|---|
| Proposing LLM | `llm-` | `openai`, and OpenAI-compatible gateways |
| Decision judge | `decision-` | `systemone` (TypeSafe and SubQ), `google` |

Each provider pair needs its own credentials:

```yaml
# OpenAI proposes, SubQ judges
llm-provider: openai
llm-model: gpt-5
llm-api-key: ${{ secrets.OPENAI_API_KEY }}
decision-provider: systemone
decision-base-url: https://api.subq.ai
decision-model: subq-snap-latest
decision-api-key: ${{ secrets.SUBQ_API_KEY }}
```

```yaml
# SubQ proposes, Google judges
llm-provider: openai
llm-base-url: https://api.subq.ai/v1
llm-model: subq-savant-latest
llm-api-key: ${{ secrets.SUBQ_API_KEY }}
decision-provider: google
decision-model: gemini-2.5-flash
decision-api-key: ${{ secrets.GEMINI_API_KEY }}
```

`anthropic` and `gemini` are known names for the proposing LLM but **not supported
yet**: using one fails the run with a message saying so.

Any provider can be pointed at a compatible gateway with `llm-base-url` or `decision-base-url`.

## Setup reference: credentials and endpoints

Every run needs one credential for the proposing LLM and one for the decision API, passed as `llm-api-key` and `decision-api-key`. The env var column below lists the conventional secret names you'd store them under.

| Provider | Input value | Conventional secret | Default base URL | Notes |
|---|---|---|---|---|
| OpenAI | `llm-provider: openai` | `OPENAI_API_KEY` | `https://api.openai.com/v1` | For a compatible gateway, set `llm-base-url`. It must support the Responses API with tools. |
| TypeSafe | `decision-provider: systemone` | `TYPESAFE_API_KEY` | `https://api.typesafe.ai` | |
| SubQ | `decision-provider: systemone` | `SUBQ_API_KEY` | `https://api.subq.ai` | Same adapter as TypeSafe; pass `decision-base-url: https://api.subq.ai`. Verified wire-compatible. |
| Google | `decision-provider: google` | `GEMINI_API_KEY` | `https://generativelanguage.googleapis.com` | |

If an LLM endpoint supports the OpenAI Responses API with tools, use `llm-provider: openai` with its `llm-base-url`. Both roles are required and independent — you can pair any LLM with any decision provider. The adapters do not read keys from the environment themselves: pass the key as `llm-api-key` / `decision-api-key` (the names above are the conventional secret names; `ai-review.yml` passes `secrets.LLM_API_KEY` and `secrets.DECISION_API_KEY` through those inputs).

### GitHub token

`github-token` is optional and defaults to `github.token`. It is only used to publish results:

| Event | Permission needed | What it does |
|---|---|---|
| `pull_request` | `pull-requests: write` | Posts a batched PR review with inline comments. |
| all | `checks: write` | Publishes a check run on the reviewed commit. |
| all | `contents: read` | Reads the diff and repository instructions from the base commit. |

The review, or the reason it failed, is also written to the workflow run's summary page. That needs no permission. It is skipped when `post-comment` and `post-check-run` are both `false`.

Without a token the review still runs, its outputs are still set and the run's summary is still written. It cannot post anywhere else, and the action emits a warning instead of failing.

### Minimal workflow

```yaml
permissions:
  contents: read
  pull-requests: write
  checks: write

steps:
  - uses: actions/checkout@v7
    with:
      fetch-depth: 0     # required: the action resolves the base commit
  - uses: jander99/ai-review-action@v3
    with:
      llm-provider: openai
      llm-model: gpt-5
      llm-api-key: ${{ secrets.OPENAI_API_KEY }}
      decision-provider: systemone
      decision-base-url: https://api.subq.ai
      decision-model: subq-snap-latest
      decision-api-key: ${{ secrets.SUBQ_API_KEY }}
```

### Check run

Every event gets a check run named `check-name` on the reviewed commit (the PR head for `pull_request`), so branch protection can require it. A re-run for the same commit updates that check run instead of adding another. Give the workflow job a different name from `check-name`: GitHub lists the job as a check too, and two checks with one name are ambiguous to require. PRs from forks get a read-only token, so the action can only warn there.

| Outcome | Conclusion |
|---|---|
| Verdict `pass` | `success` |
| Verdict `warn` (non-blocking or uncertain findings) | `neutral` |
| Verdict `block` | `failure` |
| Nothing produced (`no_findings_produced`) | `failure` (`neutral` with `fail-open`) |
| Review could not complete | `failure` (`neutral` with `fail-open`) |

GitHub treats `neutral` as passing a required check.

### Blocking policy

Each finding carries a category chosen by the proposing LLM: `security`, `data-loss`, `correctness`, `error-handling`, `concurrency`, `breaking-change`, `configuration`, `performance` or `other`. A kept finding is **blocking** when its judged severity is `blocker`, or its category is in `block-categories`. The default blocks only `security` and `data-loss`; widen it for repositories where other classes must not merge, for example `security,data-loss,breaking-change,configuration`. Uncertain findings never block.

### Prior reviews

By default each run is **stateless**: prior review comments are never fetched, so two runs on the same commit produce the same verdict. This is what makes the review safe as a required check: an earlier false positive cannot keep the check red, and an earlier "resolved" cannot hide a regression.

Set `prior-reviews: true` to pass earlier bot findings to the judge as advisory context. Even then, prior state never changes `blocking` or the verdict: a finding the judge matches to an earlier one is still kept, dropped or uncertain on its own merits, and the review's `Unresolved from prior review` count is informational only. The trade-off is that the verdict is no longer a pure function of the commit: the judge sees extra context and may answer differently.

### Verdict

The `verdict` output is what to gate on:

```json
{
  "schemaVersion": 1,
  "verdict": "block",
  "findings": [
    { "file": "k3s/app.yaml", "line": 12, "severity": "major", "category": "data-loss",
      "blocking": true, "status": "kept", "summary": "...", "evidence": "..." }
  ],
  "counts": { "kept": 1, "uncertain": 0, "dropped": 2, "blocking": 1 },
  "provenance": {
    "llmProvider": "openai", "llmModel": "...", "decisionProvider": "systemone", "decisionModel": "...",
    "prompts": ["type:code", "file:review-prompt.md"], "promptHash": "sha256...",
    "contextHashes": [{ "path": "CHANGELOG.md", "sha256": "..." }],
    "prTitleHash": "...", "prBodyHash": "...",
    "actionVersion": "v3", "actionCommit": "", "bundleHash": "...",
    "baseSha": "...", "headSha": "...",
    "thresholds": { "keep": 0.6, "drop": 0.3, "severity": 0.5 },
    "blockCategories": ["security", "data-loss"], "reasoningEffort": "low",
    "maxOutputTokens": 12000, "contextPerFileChars": 40000, "contextMaxChars": 120000
  }
}
```

`block` means at least one blocking finding. `warn` means non-blocking or uncertain findings, or that part of the change could not be reviewed (a diff the LLM did not read in full, or every proposed finding pointed outside the changed files). Otherwise `pass`. When some of the diff was not read, the review's Scope section says "Partial review" and names up to 20 files whose diff the LLM did not read in full (the job log has them all), and the step warns. `status` is `kept` or `uncertain` (`repeated` is reserved and no longer produced: prior reviews are advisory). Read the value through an environment variable in shell steps, never by interpolating it into the script.

Provenance records everything the verdict is a function of: both providers and models, the prompt sources and their hash, content hashes of the context artifacts and of the PR title and body, the action ref plus the bundle hash (the ref is a moving tag; the hash identifies the exact code), base and head SHA, thresholds, block categories, reasoning effort, output token limit and context size limits. No secrets and no base URLs are recorded. The same footer is appended to the posted review after truncation, so it survives even a body cut at `max-comment-chars`.

### Failures

A provider error, timeout, empty reply or publication error means the review did not complete. With the default `failure-policy: fail-closed` the check run concludes `failure` with the reason in its summary, `verdict` is empty, and the step fails. `fail-open` concludes `neutral` and only warns. **`fail-open` is for advisory use; never use it for a required check.** An invalid input fails the step under either policy.

A token that cannot write checks only warns: no check run exists, so a required one stays unmet. If the job is killed before the action finishes, likewise no check is published.

### Context files

A version bump is often one line, and what matters is elsewhere. Generate it in earlier steps and pass the paths:

```yaml
  - run: |
      mkdir -p review-context
      helm show values repo/chart --version "$OLD" > review-context/values-old.yaml
      helm show values repo/chart --version "$NEW" > review-context/values-new.yaml
  - uses: jander99/ai-review-action@v3
    with:
      context-paths: review-context
      # ...plus the usual inputs
```

Files are read in the order listed (directory contents by name), cut to the per-file and total budgets on a line boundary, and noted in the review when cut or left out. Paths must exist inside the workspace and outside `.git`; symlinks leading elsewhere are rejected, and symlinks inside a listed directory are skipped. Both models receive the content, and the judge receives it once per finding, which adds to decision token usage.

### Review locally

Run the same review on any local git repository, without posting anything.
Clone this repository, then:

```bash
corepack enable && yarn install --immutable
ln -s "$PWD/bin/ai-review" ~/.local/bin/ai-review

cd /path/to/your/repo
export LLM_API_KEY=... DECISION_API_KEY=...
ai-review                      # everything since the merge base, uncommitted included
ai-review --base origin/dev --title "Add retry to uploads"
```

The review goes to stdout and progress to stderr. Exit codes: 0 pass or warn,
1 block, 2 setup error or incomplete review. A review is incomplete when part
of the change was too large to read or judge; a blocking finding still exits 1.
A run whose proposed findings all pointed outside the changed files or at bad
line ranges is incomplete (exit 2), not a clean pass; the action fails that case, or reports it as neutral with
`failure-policy: fail-open`. Relative paths in `--prompts`, `--context-paths`
and `--out` are resolved against the current directory, and context files must
be inside the repository. Untracked files that are not ignored are part of the
review, so their contents are sent to the providers.
The LLM can also look up any of them, or any tracked file.
`--review-type security` adds a security review.
`ai-review --help` lists the options.

### Running the benchmark locally

`packages/benchmark` runs the full review cycle over cases with known bugs (and clean
cases with none) for each model in `packages/benchmark/models.json`, and reports
recall, precision and false positives:

```bash
LLM_API_KEY=... DECISION_API_KEY=... \
  yarn nx run benchmark:benchmark -- --runs 3 --report benchmark.md --out benchmark.json
```

See `packages/benchmark/README.md`.

## What gets sent where

Your diff, file contents the pipeline reads for context, any `context-paths` files, and the repository instruction files go to the proposing LLM provider, and so do **any other tracked file** the model asks to read and, on a very large change, commit subjects ([Agentic review](#agentic-review)). The decision provider gets the diff with the PR title and body, to triage the change, and then each proposed finding with its surrounding context, the lines it cites and any `context-paths` files. Both providers see review material; neither sees your other provider's credential.

## Agentic review

Every review is agentic: the proposing LLM can search and read the repository at
the head commit before it reports (at most 3 rounds of 6 lookups, and 14 turns of
up to 12,000 output tokens). It is given the changed files' text within 100 lines
of each change and can read the rest.

A change with more than 200,000 characters of diff does not fit in one message.
The smallest diffs are sent first, with a list of every changed file, and the LLM
reads the others itself. It can also list files and see a file's last commits
(id, date and subject). It gets one more round for every 1,000 changed lines, up
to 12 rounds, and stops looking things up at about 150,000 tokens. If it reports
with diffs unread, it is asked once to go on. Files it still did not read are
named in the review, which is then marked partial.

Each finding cites the lines it rests on.
Code reads those lines and adds them to that finding's judge request.

In this repository's benchmark (SubQ, low effort, December 2026) it kept 93% of
known bugs over nine runs, against 70% for the single-request reviews that v2 ran
by default, at about the same cost. On bugs that can only be confirmed from
another file it kept 100% against 24%. That is one pair of models, so expect
different numbers with others.

Before you use it:

- **Any tracked file can reach the LLM provider**, not only changed ones: the
  model chooses what to read. Do not use it on a repository with committed
  secrets. Lines the model cites also reach the decision provider.
- The provider must support the OpenAI Responses API with tools.
- It takes several LLM requests per review and many input tokens (mostly cached
  on providers that cache).

## Inputs

| Input | Required | Default | Description |
|---|---:|---|---|
| `github-token` | No | `github.token` | Token used to publish results. Needs `checks: write`, plus `pull-requests: write` on PR events. |
| `review-type` | No | `code` | Reviews to add to `code`, which always runs. See [Review types](#review-types). |
| `prompts` | No | — | Extra instructions for every review: comma-separated sources, each prefixed `file:` or `text:`. |
| `llm-provider` | No | `openai` | Proposing LLM provider. Only `openai` for now; `anthropic` and `gemini` are [not supported yet](#provider-matrix). |
| `llm-base-url` | No | — | Override the LLM provider base URL. |
| `llm-model` | **Yes** | — | Model id for the proposing LLM. |
| `llm-api-key` | **Yes** | — | API key for the proposing LLM. |
| `review-mode` | No | — | Leave empty. `one-shot` was removed in v3 and fails the run. See [Agentic review](#agentic-review). |
| `llm-max-output-tokens` | No | `12000` | Most output tokens in one LLM reply, hidden reasoning included. A review takes several replies. Values above 12000 count as 12000. A report that is overdue may take twice the limit. |
| `llm-timeout-seconds` | No | `2400` | Seconds one proposing-LLM request may take, start to finish; a review makes several. Replies are streamed, so a long silent reasoning phase is fine up to this limit. Reasoning models can take 30 minutes or more on a large diff. |
| `llm-reasoning-effort` | No | `low` | Reasoning effort for the proposing LLM, sent as `reasoning.effort`. Which values work depends on the provider and model, and a rejected one fails the review. Higher effort is slower. `default` sends no setting, which non-reasoning models need. |
| `decision-provider` | **Yes** | — | Decision provider: `systemone` or `google`. |
| `decision-base-url` | No | — | Override the decision provider base URL. |
| `decision-model` | **Yes** | — | Model id for the judging decision API. |
| `decision-api-key` | **Yes** | — | API key for the decision provider. |
| `keep-threshold` | No | `0.6` | Minimum support probability to keep a finding. |
| `drop-threshold` | No | `0.3` | Maximum support probability to drop a finding; between the two thresholds it is uncertain. |
| `severity-threshold` | No | `0.5` | Judge severity below this is treated as a suggestion. |
| `block-categories` | No | `security,data-loss` | Finding categories that block a merge. See [Blocking policy](#blocking-policy). |
| `context-paths` | No | — | Extra context files or directories. See [Context files](#context-files). |
| `context-per-file-chars` | No | `40000` | Characters kept from each context file. |
| `context-max-chars` | No | `120000` | Characters kept from all context files together. |
| `prior-reviews` | No | `false` | Feed earlier bot review findings to the judge as advisory context (PR events only). See [Prior reviews](#prior-reviews). |
| `verdict-path` | No | — | Also write the verdict JSON to this file, relative to the workspace. |
| `review-event` | No | `COMMENT` | PR review event: `COMMENT`, `REQUEST_CHANGES`, or `APPROVE`. |
| `post-comment` | No | `true` | Post the review to the PR (PR events only). |
| `post-check-run` | No | `true` | Publish the review as a check run (on PRs, in addition to the PR review). |
| `max-comment-chars` | No | `65000` | Truncate the PR review body at this length (GitHub caps comments at 65536). |
| `check-name` | No | `ai-review` | Check run name, the one to require in branch protection. |
| `check-conclusion` | No | — | Override the check conclusion (`action_required`, `cancelled`, `failure`, `neutral`, `success`, `skipped`, `stale`, `timed_out`). Empty derives it from the [verdict](#check-run). |
| `failure-policy` | No | `fail-closed` | `fail-closed` or `fail-open`. See [Failures](#failures). |
| `check-details-url` | No | `https://github.com` | URL linked from the check run details. |

## Outputs

| Output | Description |
|---|---|
| `review` | The rendered review document (markdown). Empty when there was nothing to review. |
| `verdict` | [Verdict JSON](#verdict). Empty on failure. |
| `triage` | One-line triage of the PR (empty when triage was skipped). |
| `comment-url` | URL of the posted PR review. |
| `check-run-url` | URL of the created check run. |
| `review-output-path` | Runner-local path to the written review document. |
| `findings-kept` | Findings kept after judging and policy. |
| `findings-uncertain` | Findings in the uncertain band (not posted inline). |
| `findings-dropped` | Findings dropped as unsupported, duplicate, or below threshold. |
| `tokens` | JSON token usage: `{ llmInput, llmOutput, decisionInput }`. |
| `failure-reason` | Canonical failure message; empty on success. |

## How it works

1. `run-reviews` resolves the event context, computes the filtered diff, and reads repository instructions from the **base** commit — a pull request cannot change the rules it is reviewed under.
2. The proposer asks the LLM for findings as a schema-validated JSON document. It may first [look things up](#agentic-review).
3. Each finding is judged by the decision API in a small worker pool. Support probability above `keep-threshold` keeps it, below `drop-threshold` drops it, and anything between is uncertain.
4. Kept findings are rendered into the canonical review document with inline comments anchored to the diff. Findings that cannot be anchored inline (deleted files, off-diff lines, cross-hunk ranges) go in the review body instead.
5. After a successful post, earlier reviews and inline comments carrying this action's markers are hidden as outdated (and gating `APPROVE`/`REQUEST_CHANGES` reviews are dismissed), so repeated pushes do not stack overlapping reviews. Cleanup is best effort: a failure warns and never changes the verdict.
6. A rejected review document is never published: PR events get an error comment, other events get a failing check run.

## Migration from v2

| v2 | v3 |
|---|---|
| `review-mode: one-shot`, or `review-mode` unset | Every review is [agentic](#agentic-review), so any tracked file can reach the LLM provider. An explicit `one-shot` fails the run: remove it. |
| `review-mode: agentic` | Still accepted, no longer needed. |
| `llm-provider: anthropic` or `gemini` | Not supported yet. Use `openai` or an OpenAI-compatible gateway, or stay on v2. |
| `llm-provider` required | Optional, `openai` by default. |
| `llm-max-output-tokens` default `64000` | `12000` per reply, which is also the most it allows. |
| `llm-base-url` gateway with structured output | The gateway must support the Responses API **with tools**. |
| Results on the PR and check run | Also on the workflow run's summary page. Setting both `post-comment` and `post-check-run` to `false` turns it off. |

## Migration from v1

| v1 | v2 |
|---|---|
| `tool: opencode` / `tool: claude` | Removed — the action talks to LLM APIs directly |
| `model: provider/model` | `llm-provider` + `llm-model` |
| `models:` (comma-separated) | Removed — one proposing model per run |
| OpenCode install step (`setup-opencode`) | Removed |
| `opencode-config`, `permission`, `opencode-version`, `claude-version`, `debug`, `timeout-minutes`, `fail-on-error` | Removed |
| `ANTHROPIC_API_KEY` etc. as the only credential path | `llm-api-key` / `decision-api-key` inputs (env vars are not read) |

## Versioning

Releases are tagged `vX.Y.Z`. The moving major tag (`@v3`) receives non-breaking updates only. For maximum supply-chain safety, pin a full commit SHA:

```yaml
- uses: jander99/ai-review-action@<sha> # v3.0.0
```

## Sub-actions

The root action is the consumer-facing entrypoint. The individual packages (`run-reviews`, `post-comment`, `post-check-run`, `post-error-comment`, `previous-reviews`, `review-contract`, `decisions`, `llm-clients`, `agentic-review`, `review-pipeline`) remain available as standalone sub-actions and libraries for callers who want fine-grained composition.

## License

[MIT](LICENSE)
