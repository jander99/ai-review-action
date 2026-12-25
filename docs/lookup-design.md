# Design proposal: let the reviewer look around

Status: proposal, not approved. It would reverse `design-vision.md` ("no agent loop, no tool calling").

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

## Open questions

- Does the SDK bundle into `dist/`, and how much does it add?
- Can `HttpDecisionModel` reach SubQ? It sends no model name. Otherwise keep `packages/decisions`, which also covers Google.
- How do Strands errors and retries map onto `LlmError`?
- Do Anthropic and Gemini behave the same? Only OpenAI-style was tried.

## Plan

1. Add benchmark cases whose bug cannot be seen from the diff, plus clean cases where a plausible cross-file worry is false.
2. Build the opt-in mode.
3. Compare both modes on those cases and the release tier. Adopt only if kept recall rises without clean pass rate falling.
