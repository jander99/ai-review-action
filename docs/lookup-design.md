# Design proposal: let the reviewer look around

Status: implemented, on pi, and since v3 the only way reviews run (see the fourth round below). The rest is the record of how it was chosen.

## Problem

The reviewer sees the diff, the changed files and repo instructions. The judge sees the diff hunks and 40 lines around each finding. Neither can check callers or related files.

## Proposal

Run the proposer as a small agent on [Strands Agents](https://github.com/strands-agents/harness-sdk) (`@strands-agents/sdk`, Apache-2.0), behind an opt-in input. One-shot stays the default.

1. **Propose.** The LLM gets two read-only tools, `search` and `read_file`, limited to tracked files at the head commit. Hard caps on calls, turns and tokens.
2. **Cite.** Each finding lists the file and line ranges it relies on. Code, not the model, reads those lines.
3. **Judge.** The decision model gets the hunks plus only the cited lines.
4. **Policy.** Unchanged, and still deterministic.

Later, only if measurements justify it: the decision model filters search results, or decides when to stop looking.

## Spike results

SubQ `savant` (low effort) and `snap`, 5 runs each. Throwaway script with its own short prompt, not our proposer prompt. "Kept" means P(supported) >= 0.5, not our policy thresholds. The judge got every lookup, not just cited lines.

**Cross-file bug** (written for the spike: `fence()` parameters swapped, callers not updated)

| | one-shot | with lookups |
|---|---|---|
| Runs that found it | 5/5 | 5/5 |
| Names the broken callers | no | in some runs |
| Findings kept | 5 of 5 | 6 of 6 |
| Input tokens, mean | 1.5k | 43k |
| Seconds, mean | 10 | 16 |

The judge dropped 5 of 6 lookup-based findings when it saw only the diff, and kept all 6 when it saw the lookups.

**Clean case** (`clean-knip-config`)

| | one-shot | with lookups |
|---|---|---|
| Findings proposed | 3 | 4 |
| Findings kept | 1 | 3 |
| Claims that the removed exports break something | 2 | 1 |
| Input tokens, mean | 4.9k | 62k |
| Seconds, mean | 118 | 137 |

Lookups did not clearly help here. They produced new findings, and the judge accepted at least one false one ("breaks the prompt contract test", P=0.98; no test references the removed functions). The other kept findings were not checked.

## What this means

- The harness works with SubQ: LLM through the Responses API, decisions through `TypeSafeDecisionModel` with the URL rewritten by a custom `fetch`.
- The judge must see the evidence the proposer used.
- The spike does **not** show that lookups find more bugs.
- More evidence can make the judge more trusting. Sending cited lines only is a guess at a fix, not yet tested.
- Cost rises a lot: 13x to 29x input tokens.

## Constraints

- Adapter rules still apply: keys passed explicitly, errors redacted, no LLM stand-in for the decision model (do not use `LLMDecisionModel`).
- Tools read git objects only (no symlinks, untracked files or shell). Results are untrusted data.
- More repository content reaches the model provider. Say so in the README.

## Second round: cross-file cases and new prompts

7 cases (`packages/benchmark/lookup-cases/` at `505e04c`, since removed: 4 bugs that reach into unchanged files, 3 safe changes that look risky), 5 runs each, SubQ. "Current" is today's `PROPOSER_SYSTEM_PROMPT` (plus a short tool note for lookup); "new" is a researched draft. A decision model graded whether a finding matched the seeded bug.

| | current one-shot | current lookup | new one-shot | new lookup |
|---|---|---|---|---|
| Bug runs where the bug was proposed | 19/20 | 20/20 | 19/20 | 20/20 |
| Bug runs where it was kept | 15/20 | 20/20 | 19/20 | 20/20 |
| Clean runs with a kept finding | 11/15 | 1/15 | 2/15 | 0/15 |
| Input tokens, mean | 6.8k | 31k | 7.0k | 39k |
| Seconds, mean | 45 | 21 | 35 | 24 |

The judge saw the diff only for one-shot and the cited lines for lookup. With the diff only, it kept the bug in 11/20 (current) and 5/20 (new) lookup runs. Cited lines did as well as every lookup.

Read with care:

- The bugs are too easy to guess: one-shot proposes almost all of them, so these cases cannot show that lookup finds more.
- All three clean cases have the same shape (a default argument removed), so the false-finding numbers may not generalize.
- The new prompts were written knowing lookup had produced "removed code breaks callers" claims.
- 7 cases from 3 small repositories, one model. The release tier has not been run with the new prompt.

## Answers to the open questions

- **Bundling:** works on Node 22 and later; adds about 4.1 MB to `dist/main.cjs` (roughly 68%). Strands 1.30.0 wants `openai ^6` and `@google/genai ^2`; we pin 7.79.0 and 3.12.0. Only construction was tested on our versions.
- **Decision models:** keep `packages/decisions`. `HttpDecisionModel` sends no model name, so SubQ rejects it (422) unless a custom `fetch` adds one. It does not retry, and there is no Google adapter.
- **Errors:** Strands needs wrapping. Set `retryStrategy: null` (a 429 sent 18 requests) and `NullConversationManager` (the default may trim the diff). Refusals are lost, auth and transient errors are not typed, turn and token limits return without error, errors are not redacted, and an empty key falls back to environment variables.
- **Anthropic and Gemini:** untested live. In the source, Google ignores the top-level `maxTokens`.

## Still open

- Model access beyond SubQ (OpenRouter is to be researched).
- Bugs that cannot be guessed from the diff.
- Whether a hand-written tool loop in `llm-clients` is less work than wrapping Strands.

## Plan

1. Try the new one-shot prompt on the release tier. It needs no new dependency and can ship alone.
2. Add harder cross-file cases, plus clean cases of other shapes.
3. Build the opt-in lookup mode.
4. Compare both modes on those cases and the release tier. Adopt only if kept recall rises without clean pass rate falling.

## Third round: lookup mode in the benchmark

`--mode lookup`, SubQ savant at low effort, 3 runs per case, one run of each
tier. Same triage, judge questions and thresholds as one-shot.

| | cross-file one-shot | cross-file lookup | release one-shot | release lookup |
|---|---|---|---|---|
| Bugs proposed | 0.80 | 1.00 | 0.84 | 0.88 |
| Bugs kept | 0.23 | 0.97 | 0.54 | 0.77 |
| Precision | 0.73 | 0.90 | 0.95 | 1.00 |
| Clean cases passed | 0.83 | 0.78 | 0.93 | 1.00 |
| Cost per bug kept | $0.0166 | $0.0051 | $0.0074 (2 runs) | $0.0055 |
| Median seconds | 24 | 20 | 11 | 17 |
| Input tokens, mean | 6.2k | 47k (39k cached) | 6.9k | 40k (31k cached) |

Read with care:

- Two things changed together: the reviewer can look things up, and the judge
  sees the cited lines. This run does not say how much each is worth.
- The cross-file cases were built so that the proof is in another file.
- Seeded cases leave the upstream tests asserting the old behaviour, and the
  reviewer read test files in some lookups. Those bugs would also fail CI.
- Mined cases are read at the fix commit, which can hold the fix's own tests.
  Recall rose by about as much on seeded cases, which have no such commit.
- One model, one provider.

## Fourth round: pi against Strands

`--mode lookup-pi` (pi 1.11.0 on our OpenAI SDK version) with the same tools,
limits, prompt and model settings. One run of each tier, 3 runs per case.

| | cross-file Strands | cross-file pi | release Strands | release pi |
|---|---|---|---|---|
| Bugs kept | 0.97 | 0.93 | 0.77 | 0.75 |
| Precision | 0.90 | 0.93 | 1.00 | 1.00 |
| Clean cases passed | 0.78 | 0.83 | 1.00 | 1.00 |
| Cost per bug kept | $0.0051 | $0.0050 | $0.0055 | $0.0065 |
| Median seconds | 20 | 17 | 17 | 17 |

Every difference in kept recall and clean pass rate is within noise. Decision:
build the action's agentic mode on pi, which adds far less to the bundle
(about 0.6 to 1.2 MB against 4.1 MB).
