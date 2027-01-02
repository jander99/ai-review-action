# AI Review Action — Design

> Status: **v3 implemented.**

## Summary

AI Review Action makes AI reviews more repeatable. An LLM only **proposes** findings as schema-validated JSON. A **decision API** judges every judgment: is the finding supported, how severe, is it a duplicate of a prior finding (advisory only). Code thresholds the typed probabilities into keep, uncertain or drop. The result is posted as a batched inline PR review, or as a check run on non-PR events.

The reviewer starts from the filtered diff, the changed files' text near each change and the base-branch repository instructions. It then runs a capped loop with two read-only tools (search, read a file) over the head commit, and cites the lines its findings rest on. It runs no code and no shell, and only the judge and policy decide what is posted. See `lookup-design.md` for the measurements.

## Pipeline

1. `previous-reviews` reads prior bot findings (issue comments, inline review comments and review bodies, all pages) with stable finding ids. Only used when `prior-reviews: true`; the default run is stateless.
2. `run-reviews` computes the filtered diff and reads context and repository instructions from the base commit. The LLM is sent at most 200,000 characters of the diff, smallest files first. When that leaves some out, it also gets a list of the changed files with their line counts (the first 300, and how many more), tools to read the other diffs, and more rounds the larger the change. A finding may be on any changed file. A review that did not read the whole diff says so in its Scope section, names the files (the first 20; the job log has the rest), and is never a pass.
3. **Triage** (decision API) asks PR-level questions, gates review depth (light or detailed) and emits a triage line. Its cutoffs are fixed (0.7 for yes, 0.3 for no), separate from the keep and drop thresholds.
4. **Propose** (LLM): one agent per review type looks up what it needs and reports findings through a tool. `code` always runs; `review-type` adds others, each with its own short prompt file. If one type fails, the run fails.
5. **Judge** (decision API): one request per finding, 3 at a time. Any finding unjudged after the SDK's retries fails the run; a partly judged review is never posted.
6. **Policy** (`review-contract`): `P(supported) >= keep-threshold` keeps, `<= drop-threshold` drops, between is uncertain (rendered collapsed). Severity is the argmax if it clears `severity-threshold`, otherwise the lower neighbour. A duplicate-of-prior answer is counted for the summary but never changes keep/uncertain/drop, blocking or the verdict.
7. **Merge** (decision API, only with several review types): findings of different types within 10 lines of each other are compared, and only the stronger of two reports of one defect is posted. If this check fails, both are posted.
8. Render the canonical review document and post it. Findings that cannot be anchored to a diff hunk go in the review body, never dropped.

## Packages

- `review-contract`: review format, parser/validator, merge, policy, diff parsing, finding comments, proposer schema. The single source of truth for the format.
- `decisions`, `llm-clients`: provider adapters on official SDKs behind `DecisionClient` and `LlmClient`, each with a registry and a shared conformance suite. Reviews send no request through the `llm-clients` adapters: the agent uses pi's streams, and takes only the types, setup checks and limits from that package.
- `review-pipeline`: `runReviewPipeline(input, deps)`, pure orchestration over injected clients.
- `agentic-review`: the agentic proposer (on pi), its read-only repository view, and the cited-lines hand-off to the judge. The benchmark measures this same package.
- `run-reviews`: IO (event context, diff, instructions) and the call into the pipeline.
- `previous-reviews`, `post-comment`, `post-check-run`, `post-error-comment`: GitHub IO.
- `root-action`: shared orchestration and the action entry points.

## Contracts

- **Provider adapters** take `{baseUrl?, apiKey, model, timeoutMs?, options?}`. They never read `process.env`, pass key and base URL explicitly to the SDK, redact secrets from errors, and use only the SDK's built-in retries. There is no fallback from the decision API to an LLM.
- **Untrusted input:** PR content is fenced data; repo instructions come from the base SHA; judge state is JSON-encoded.
- **Failure behavior:** decision API down, or any finding unjudged, fails the check with an error comment. So does an agent that fails or never reports. A proposer whose findings all point outside the changed files or at bad line ranges ends as "no findings produced", which fails the check unless `failure-policy` is `fail-open`; it is never a clean pass.
- **Default posture:** a `COMMENT` review. `APPROVE` and `REQUEST_CHANGES` are opt-in and apply only to completed reviews.

## Release gate

Run the benchmark (`packages/benchmark/README.md`) when a change affects reviews: it reports recall and precision on cases with known answers. Releases do not depend on it. Tune default thresholds from the reports.

## Related documentation

- [README](../README.md), [Contributing](../CONTRIBUTING.md), [Security policy](../SECURITY.md), [Architecture](architecture.md).
