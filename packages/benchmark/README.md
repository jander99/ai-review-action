# Benchmark

Scores the whole review cycle (triage → propose → judge → policy) against
cases with known answers, for every model pair in `models.json`. It calls real
provider APIs, so it is not part of `:test`; the scorer, runner and case
files are unit-tested with fakes.

## Running

```bash
LLM_API_KEY=... DECISION_API_KEY=... \
  yarn nx run benchmark:benchmark -- --runs 3 --report benchmark.md --out benchmark.json
```

| Option | Default | Meaning |
|---|---|---|
| `--models <file>` | `models.json` | Model matrix. |
| `--model <a,b>` | all | Run only these entries (by `name`). |
| `--tier <name>` | all | Only cases in this `suite.json` tier (`smoke`, `release`). |
| `--cases <text>` | all | Only cases whose id contains this text. |
| `--kind <k>` | all | `mined`, `seeded` or `clean`. |
| `--runs <n>` | 3 | Runs per case, or trajectories per case when staged. The proposer is not deterministic. |
| `--concurrency <n>` | 3 | Cases in flight per model. Lower it if you hit rate limits. |
| `--stages <n>` | 1 | Reviews per trajectory, at most 3. More than 1 turns on the staged loop; `--staged` means 3. |
| `--fix <mode>` | `reported` | Staged: `reported` fixes what each review detected, `none` re-reviews the same input. |
| `--max-findings <n>` | pipeline cap | Lower the findings one review may propose (25, or 5 for light reviews). Use 1 or 2 with `--staged` to make later reviews matter. |
| `--report <file>` | stdout | Markdown report. |
| `--out <file>` | none | Full JSON: scores plus every run's findings. |
| `--title <text>` | `AI review benchmark` | Report heading. |
| `--log-dir <dir>` | `logs/<timestamp>` | Where this invocation is recorded. |
| `--gate` | off | Check each model's `gate` and exit 1 if any fails. |

Exit codes: 0 ok, 1 gate failed, 2 bad arguments or setup (for example a
missing key).

To run on GitHub Actions, start the **Benchmark** workflow
(`gh workflow run benchmark.yml -f runs=1 -f kind=clean`). The report goes to the
job summary and the full logs to the `benchmark-logs` artifact.

## Logs

Every invocation writes to its log directory (gitignored) as it goes:

- `progress.log`: one line per finished run. Follow it with `tail -f`; Nx
  holds back console output until the command ends.
- `runs/<model>/<case>__<n>.json`: the outcome plus every proposer and judge
  call, with request, reply or error, duration and tokens.
- `meta.json`, `report.md`, `results.json`.

## Regrading

`regrade` rescores a saved `results.json` with the current grader. It makes no
proposer or judge calls and needs no API keys.

```bash
yarn nx run benchmark:benchmark -- regrade old.json --report report.md --out new.json
```

Paths are relative to `packages/benchmark`, so absolute paths are safest.

| Option | Default | Meaning |
|---|---|---|
| `--report <file>` | stdout | Markdown report. |
| `--out <file>` | none | New results file; it may not be the input. |
| `--title <text>` | `AI review benchmark (regraded)` | Report heading. |
| `--allow-unhashed` | off | Accept results with no suite hash. Nothing then proves the known bugs are the ones the run used. |

- Known bugs come from `cases/`. The run is refused when its suite hash differs
  from `suite.json`.
- Staged runs are refused: the grader decided which fixes were applied between
  reviews, so a new grader could have led to different reviews.
- Results saved without finding text (before schema v2) are graded by location
  only, with a warning.
- Saved keep and drop verdicts are used as they are, so changed thresholds have
  no effect. Gate results are not carried over.

`GRADER_VERSION` in `src/score.ts` is stamped into every result. Bump it when a
change can score the same findings differently, and regenerate
`test/fixtures/regrade/results.json`.

## Comparing runs

```bash
yarn nx run benchmark:benchmark -- compare baseline.json candidate.json --seed 133 --out comparison.json
```

`compare` reads two single-stage results and makes no provider calls. It
prints a Markdown table; `--out` also writes JSON for CI. The default seed
is `133`. Paths are relative to `packages/benchmark`.

Both files must have the same suite hash, case selection (including filters),
current grader version, run count, and model entry names. Model entries are
matched by name, not by position. Config stamps are required, but config and
commit differences are shown, not refused. Use `regrade` on both files if their grader versions are old.

The comparison draws 10,000 paired bootstrap samples, keeping every run of a
case together and drawing the same number of cases from each kind. It
rescores the observations in each sample. The report shows 95% percentile
intervals and their widths for candidate-minus-baseline deltas. An interval
that excludes zero is labelled **likely better** or **likely worse**, accounting
for the metric's direction. If either score is undefined in a resample, that
resample is omitted for that metric. Intervals based on fewer than 90% of the
resamples are marked **low coverage** because the omitted draws can skew them.
**Within noise** does not prove there was no regression, especially for the
small clean-case group.

CLI exit codes: `0` comparison gate passed, `1` gate failed, `2` incompatible
inputs or another error. The gate fails if `keptRecall` or `cleanPassRate` is
likely worse, or if the baseline measured either metric but the candidate
could not (for example, if every clean-case run failed).
Nx reports both failures as `1`. To distinguish them in CI, run
`yarn nx run benchmark:build-tests`, then invoke
`node packages/benchmark/dist-test/cli.cjs compare …` directly from the repo root.
Other metrics are informational; the separate `--gate` on a benchmark run
still checks absolute limits, including `failureRate`.

## Suite and stamps

`suite.json` pins the case corpus: `version`, `hash` and `tiers`. The hash
covers every case file's id and bytes. After editing, adding or removing a case,
`:test` fails with "cases changed; bump the suite version" until the hash is
updated, and CI fails a pull request that changes the hash without raising
`version`. Every case must be in at least one tier, and every tier id must
exist. Cases fetched at run time feed the manifest and the same hash.

`--tier <name>` runs only the cases in a tier: `smoke` is a small
representative set, `release` is every committed case. It combines with
`--cases` and `--kind`.

`meta.json`, `report.md` and `results.json` are stamped with what produced
them: `schemaVersion` (the results format), `graderVersion`, the suite version and hash, the
selection (filters and the case ids actually run), the models, the thresholds in
effect, a config hash that leaves out gate limits, the run count, stages,
findings cap, and the benchmark checkout's commit and whether it had uncommitted
changes. Each model lists the concrete ids its providers reported; the `google`
judge reports none.

When measuring run-to-run variance, check that config hashes, commits and
resolved model ids match, and that neither checkout had uncommitted changes.
`compare` also supports deliberate changes to models, thresholds and prompts.

## Cases

`cases/*.json` is generated by `scripts/generate-cases.cjs` from this repo's
history. Edit the lists in that script and re-run it from the repo root:

```bash
node packages/benchmark/scripts/generate-cases.cjs
```

- **mined**: a real fix commit reversed, so the bug becomes the change. The
  fix side is stripped so the diff cannot leak the answer. Ground truth is
  the lines the fix replaced, or the lines matching `anchors` when one fix
  covered several bugs.
- **seeded**: a clean commit plus one or more independent find/replace
  mutations. It scales
  better than mining, but the bugs are less realistic.
- **clean**: a commit with no known bug. Any kept finding counts as a false
  positive.

A finding **hits** a bug when it is in the same file and its lines overlap a
ground-truth range, with 3 lines of slack either side.

## Staged runs

A PR is often reviewed more than once: the author fixes what was found,
pushes, and asks again. `--staged` models that. A case becomes a trajectory:

1. Review the current snapshot (the first review is the case as committed).
2. Apply the stored fix for each known bug that review detected.
3. Rebuild the whole change (original base to the new head, every file) and
   review it afresh, with no memory of earlier findings.

At most **3** reviews. The loop ends early if no review has detected any known
bug, or after the one review that follows the last fix. Once a bug has been
detected, a later review that finds nothing new does not end the loop.

No model writes a fix. Fixes come from git history: a seeded case reverses its
mutations, and a mined case uses the real fix commit's hunks (bugs that depend
on the same hunks are fixed together). The generator fails unless applying
every fix reproduces the file in git, and the tests check that every partial
combination parses and declares what it uses.

A bug counts as detected when a kept finding overlaps its lines, even if the
finding describes a different problem.

| Option | Meaning |
|---|---|
| `--staged` | Same as `--stages 3`. |
| `--stages <n>` | Reviews per trajectory, 1 to 3. |
| `--fix reported` | Default. Fix what each review detected. |
| `--fix none` | Control: never fix, review the same input every time. Shows what re-running alone finds. |
| `--runs <n>` | Whole trajectories per case. |

| Metric | Meaning |
|---|---|
| `successRate` | Trajectories on bug cases that detected at least one known bug. |
| `baseRecall` | Bugs detected by the first review, over all trajectory slots. |
| `cumulativeRecall` | Bugs detected by any review, so success does not hide misses. |
| `gainedRecall` | Bugs first detected after the first review. |
| `byStage` | Per review: reviews run, newly detected bugs, false positives. |
| `cleanPassRate` | Clean-case reviews with no kept findings. |
| `failureRate` | Failed reviews over all reviews. |

`--gate` is rejected with more than one stage: the gate is defined on the
single-stage metrics.

## Metrics

| Metric | Meaning |
|---|---|
| `keptRecall` | Known bugs posted as findings. The headline number. |
| `proposedRecall` | Known bugs the proposer named, before judging. |
| `surfacedRecall` | Known bugs kept, or shown as uncertain. |
| `precision` | Kept findings that hit a known bug. Strict: a real but unlisted issue counts as false, so this is a lower bound. |
| `f1` | Harmonic mean of `keptRecall` and `precision`. |
| `judgeRetention` | Of bugs the proposer found, the share the judge kept. |
| `judgeRejection` | Of proposed findings that hit no bug, the share the judge did not keep. |
| `cleanPassRate` | Clean-case runs with no kept findings. |
| `falsePositivesPerRun` | Kept findings that hit no bug, per completed run. |
| `failureRate` | Runs that failed or produced no valid findings. These are left out of every other metric. |

Use recall and the judge metrics together to see which stage regressed. Low
`proposedRecall` points at the proposer; low `judgeRetention` or
`judgeRejection` points at the judge or the thresholds.

## Model matrix and gate

Each entry in `models.json` names a proposer (`llm`) and a judge
(`decision`). `apiKeyEnv` gives the env var that holds each key, so keys
never go in the file. `timeoutSeconds` sets the deadline for one whole request. `thresholds` overrides the policy defaults, `maxOutputTokens` the proposer's output budget, and `llm.options` (for example `{ "reasoningEffort": "low" }`) goes to the adapter. `gate`
sets `min` floors and `max` ceilings on any metric except latency and
tokens. If a gated metric could not be measured (null), the gate fails.

## Outside cases

Rules for using cases from other repositories are in
[`docs/benchmark-sources.md`](../../docs/benchmark-sources.md); the vetted
sources are in `sources.json` and the rejected ones are explained there.
