# Repeat-stability study

Measures how stable the judge is when it sees the same finding many times.
It is a release gate, not a CI job — it costs real decision-API calls.

## Running it

```bash
DECISION_PROVIDER=systemone \
DECISION_API_KEY=... \
DECISION_MODEL=subq-snap-latest \
  yarn nx run review-pipeline:study -- --runs 20 --out study-report.json
```

`--e2e` also runs the whole pipeline `--runs` times per fixture and adds an
`endToEnd` list (`fixture`, `overlap`, `keptCounts`). It needs `LLM_PROVIDER`,
`LLM_API_KEY`, `LLM_MODEL` and optionally `LLM_BASE_URL`. `overlap` is the mean
pairwise Jaccard of the kept finding sets (1 = identical, matched by file and
overlapping line range); the proposer is still non-deterministic, so expect
it below 1.

Optional: `DECISION_BASE_URL` (for SubQ, `https://api.subq.ai`), `--runs` (default
20), `--out` (default: print the report). E2E tuning: `STUDY_POOL` (concurrency,
default 3), `STUDY_MAX_RETRIES`, `STUDY_FIXTURE` (one fixture), `STUDY_VERBOSE`,
`STUDY_REASONING_EFFORT` (`minimal|low|medium|high`, `openai` provider only).
Don't run two e2e studies at once against one key; they trip rate limits.

## Fixtures

`fixtures/<sha>.json` holds one squash commit from `main`: the diff (excluding
`dist/`), the touched files' text, and three hand-written findings tagged
`supported`, `unsupported` or `borderline`. Regenerate a diff with:

```bash
git diff <sha>~1 <sha> -- . ':(exclude)dist/**' ':(exclude)packages/*/dist*/**'
```

## Release gate

Read from `keepDropFlipRate` and `uncertainRate` in the report:

- `keepDropFlipRate` — the share of findings that got both `keep` and `drop`
  across runs. Any flip means the thresholds are too tight for the judge's
  noise; treat a non-zero rate as a signal to widen the uncertain band.
- `uncertainRate` — the share of runs that landed in the uncertain band. A high
  rate is honest but costly: it means most findings need a second look.

Cross-check each finding's `expected` tag against its `verdicts`: a
`supported` finding that mostly drops, or an `unsupported` one that mostly
keeps, is a calibration bug, not noise.

## Known-bug recall

Moved to `packages/benchmark`, which scores recall, precision and false positives
over mined, seeded and clean cases for every model in a matrix. See
`packages/benchmark/README.md`. Reports from the old `bug-recall.ts` stay in
`reports/` for comparison.

## Runtime metrics

The study records wall-clock per successful run (`meanMs`, `p50Ms`, `p95Ms`,
`maxMs`) and mean tokens per run (`llmIn`, `llmOut`, `decisionIn`). Run with `STUDY_POOL=1` for clean latency; a
larger pool adds queueing to the numbers. Runs that skip the proposer count as 0 tokens.
