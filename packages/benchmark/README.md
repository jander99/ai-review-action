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
| `--concurrency <n>` | 3 | Cases in flight per model. Lower it if you hit rate limits. The benchmark workflow defaults to 5 (its `concurrency` input). |
| `--stages <n>` | 1 | Reviews per trajectory, at most 3. More than 1 turns on the staged loop; `--staged` means 3. |
| `--fix <mode>` | `reported` | Staged: `reported` fixes what each review detected, `none` re-reviews the same input. |
| `--max-findings <n>` | pipeline cap | Lower the findings one review may propose (25, or 5 for light reviews). Use 1 or 2 with `--staged` to make later reviews matter. |
| `--report <file>` | stdout | Markdown report. |
| `--out <file>` | none | Full JSON: scores plus every run's findings. |
| `--title <text>` | `AI review benchmark` | Report heading. |
| `--log-dir <dir>` | `logs/<timestamp>` | Where this invocation is recorded. |
| `--gate` | off | Check each model's `gate` and exit 1 if any fails. |
| `--stability-runs <n>` | 3 | Judge repeats per fixed finding. See [Judge stability](#judge-stability). |
| `--stability-pool <n>` | 3 | Findings judged at once. The benchmark workflow defaults to 5 (its `stability-pool` input). |
| `--stability-max-retries <n>` | 10 | SDK retries per judge call; this step sends far more requests than a review, so it rides out rate limits. Only the `systemone` and `google` decision adapters honor it; a warning is logged for others. |
| `--no-stability` | off | Skip the judge-stability step. |
| `--confirm` | off | Grade each location hit: does the finding describe the known bug? See [Hit confirmation](#hit-confirmation). Not with `--stages`. |

Exit codes: 0 ok, 1 gate failed, 2 bad arguments or setup (for example a
missing key).

To run on GitHub Actions, start the **Benchmark** workflow
(`gh workflow run benchmark.yml -f runs=1 -f kind=clean`). The report goes to the
job summary and the full logs to the `benchmark-logs-<mode>-<tier>` artifact. A bare dispatch
runs the `release` tier 3 times per case, without ReviewBench or judge stability.

## Logs

Every invocation writes to its log directory (gitignored) as it goes:

- `progress.log`: one line per finished run. Follow it with `tail -f`; Nx
  holds back console output until the command ends.
- `runs/<model>/<case>__<n>.json`: the outcome plus every proposer and judge
  call, with request, reply or error, duration and tokens. An agentic proposer
  call also has a `transcript`: the prompts and tools as sent, every turn with
  its tokens and reasoning summary (if the provider sends one), and every lookup
  with its result. A failed review keeps the turns it got through. Retries inside
  the provider's SDK are not recorded.
- `stability/<model>.json`: every judge verdict and failure from the stability step.
- `meta.json`, `report.md`, `results.json`.

### Reading them

`inspect` reads log directories and calls no provider:

```bash
yarn nx run benchmark:benchmark -- inspect logs/<run> logs/<run>          # totals over the runs
yarn nx run benchmark:benchmark -- inspect logs/<run> --case <id> --run 2 # one review as a conversation
```

- The totals show tokens by stage, by case and by agent turn, how often a lookup
  showed a file that a finding cites, the judge's scores for the bugs it lost,
  kept findings on no known bug, and failed reviews.
- `--full` prints long texts whole, `--model <name>` picks one model and
  `--out <file>` writes to a file.
- The bug tables need runs of this checkout's suite, without stages.

## Judge stability

After each model's reviews, the benchmark judges the fixed findings in
`src/stability/fixtures/` (10 squash commits, 3 findings each, with the diff and
file text inline) `--stability-runs` times, using that model's decision API and
thresholds. The report's **Judge stability** section gives, per model:

- `keepDropFlipRate`: the share of findings that were kept at least once and
  dropped at least once. Keep/drop flips should be rare.
- `uncertainRate`: the share of verdicts in the uncertain band.
- verdict counts against each finding's `expected` tag (`supported`,
  `unsupported`, `borderline`).
- failed judge calls. They are counted and listed, and are in no rate.

`results.json` keeps the raw verdicts and failures under each model's
`stability`, and the log directory has the same in `stability/<model>.json`.
The number of judge calls is printed before they start (10 × 3 × runs per
model: 90 at the default 3 repeats). `--no-stability` skips the step.

`keepDropFlipRate` rises with the number of repeats, so a 3-repeat rate and a
20-repeat rate are not comparable. A model's `gate` can limit it, but only
together with the repeat count the limit was set for:

```json
"gate": { "max": { "keepDropFlipRate": 0.1 }, "stabilityRuns": 20 }
```

The gate fails when the run used another count, turned stability off, or lost more than 5% of its judge calls to errors (the verdicts left would say little about stability).
`stabilityRuns` is part of the config hash. The benchmark workflow has `stability` and `stability-runs` inputs.

Results and the report are written once the reviews finish, and again with
stability added, and after each model's stability step, so a failure there keeps the review results and the stability of the models already done. The run then exits 2 with the error in the report.

The fixtures are part of the suite hash, so editing one needs a suite version
bump. `node packages/benchmark/src/stability/generate-fixtures.cjs` rebuilds
them from commits in this repo's history; it writes every finding as
`borderline`. The old end-to-end mode (`--e2e`) is gone: repeated benchmark runs
already measure pipeline variance. The finding-overlap (Jaccard) metric went
with it, and can be computed from saved observations if wanted.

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
| `--thresholds <list>` | the run's | New policy thresholds, such as `keep=0.6,drop=0.2`. One left out stays as it was. |

- Known bugs come from `cases/`. The run is refused when its suite hash differs
  from `suite.json`.
- Staged runs are refused: the grader decided which fixes were applied between
  reviews, so a new grader could have led to different reviews.
- Results saved without finding text (before schema v2) are graded by location
  only, with a warning.
- Saved keep and drop verdicts are used as they are, unless `--thresholds` is
  given. Then they are decided again from the judge scores saved since schema
  v3. The thresholds also decide how deep a review goes (triage), and that stays
  as it was, so confirm a promising setting with a fresh run.
- A result with new thresholds cannot be added to the ledger or become a
  baseline. Gate results are not carried over. Saved judge-stability results are
  carried over as they are.

`GRADER_VERSION` in `src/score.ts` is stamped into every result. Bump it when a
change can score the same findings differently, and regenerate
`test/fixtures/regrade/results.json`.

## Replaying

`replay` takes the log directory of a run and puts its saved proposals through
this checkout's pipeline: judge request, policy and grading. Use it to measure a
judge or policy change on the same proposals, at the cost of the judge calls or
none at all. It works for one-shot and agentic runs.

```bash
yarn nx run benchmark:benchmark -- replay logs/<run> --out replayed.json
yarn nx run benchmark:benchmark -- replay logs/<run> --judge --out replayed.json
```

| Option | Default | Meaning |
|---|---|---|
| `--judge` | off | Call the judge. It needs the decision key. Off, the saved answers are used, and the replay stops if the judge would be asked something new. |
| `--judge-model <id>` | the run's | Call another judge model from the same provider. Implies `--judge`. |
| `--context-radius <n>` | `40` | Lines of code the judge sees either side of each finding. Implies `--judge`. The result records it and gets another config hash; the action itself always uses 40. |
| `--concurrency <n>` | `3` | Reviews at once. |
| `--report`, `--out`, `--title` | | As for `regrade`. |

- The proposer is never called. If this checkout words its prompt differently,
  the saved replies are used anyway and the report says so.
- Triage is the saved one. Agentic runs keep the code lines saved with each
  finding.
- The suite must be the one the run used. Staged and incomplete runs are
  refused, and external cases are left out.
- A replay is stamped `replayedFrom`. It cannot be added to the ledger or become
  a baseline; `compare` accepts it.

## Comparing runs

```bash
yarn nx run benchmark:benchmark -- compare baselines/one-shot-release.json candidate.json --seed 133 --out comparison.json
```

`compare` reads two single-stage results and makes no provider calls. It
prints a Markdown table; `--out` also writes JSON for CI. The default seed
is `133`. Paths are relative to `packages/benchmark`.

Both files must have the same suite hash, case selection (including filters),
current grader version, and model entry names. Run counts may differ, so a
[pooled baseline](#pooled-baseline) can be compared with one run. Model entries
are matched by name, not by position. Config stamps are required, but config and
commit differences are shown, not refused. Use `regrade` on both files if their
grader versions are old.

### The gate

The gate asks whether this suite got worse, for each model entry. It fails on
any of these (constants and code in `src/gate.ts`):

1. **Kept recall** is worse in a one-sided permutation test at p ≤ 0.025. Each
   case's runs are pooled and shuffled between baseline and candidate, so a case
   is only compared with itself. A run moves whole, with all its bugs.
2. **Clean pass rate** is worse in the same test.
3. **A broken clean case:** one that passed every baseline run fails 2 or more
   candidate runs. It applies only with enough baseline runs: the chance that an
   unchanged case with just 2 failed runs has both in the candidate must be at
   most 5%. With 3 candidate runs that takes 9 baseline runs.
4. The baseline measured kept recall or the clean pass rate but the candidate
   could not (for example, every clean-case run failed).

Failed runs are misses here as in the report, so a candidate cannot improve its
score by completing only the easier cases. The p-values are exact, so the same
files give the same answer. A test whose run counts could never reach 0.025, or
a rule without the runs it needs, is reported **not measurable** and does not
fail. Each model entry is tested on its own, so more entries mean more chance of
a false alarm. Shuffling assumes runs differ only by chance: a provider having a
bad day looks like a regression.

### The estimate for new code

The tables draw 10,000 paired bootstrap samples of *cases*, keeping every run of
a case together and drawing the same number of cases from each kind. That
estimates how the change would do on new cases, so **it does not gate**. It
rescores the observations in each sample, and shows 95% percentile intervals and
their widths for candidate-minus-baseline deltas. An interval that excludes zero
is labelled **likely better** or **likely worse**, accounting for the metric's
direction. If either score is undefined in a resample, that resample is omitted
for that metric. Intervals based on fewer than 90% of the resamples are marked
**low coverage** because the omitted draws can skew them. **Within noise** does
not prove there was no regression, especially for the small clean-case group.
The intervals are per metric and model, not adjusted for multiple comparisons.
`--seed` changes only these samples.

CLI exit codes: `0` comparison gate passed, `1` gate failed, `2` incompatible
inputs or another error.
Nx reports both failures as `1`. To distinguish them in CI, run
`yarn nx run benchmark:build-tests`, then invoke
`node packages/benchmark/dist-test/cli.cjs compare …` directly from the repo root.
Other metrics are informational; the separate `--gate` on a benchmark run
still checks absolute limits, including `failureRate`.

## Release baseline

Before it tags, `release.yml` calls `benchmark.yml` with `--gate` and
`compare-baseline` once for each of these, at the same time:

| Mode | Tier | Baseline |
|---|---|---|
| `one-shot` | `release` | `baselines/one-shot-release.json` |
| `lookup-pi` (agentic) | `release` | `baselines/lookup-pi-release.json` |
| `lookup-pi` (agentic) | `cross-file` | `baselines/lookup-pi-cross-file.json` |

The release is blocked if any of them fails either gate: the absolute limits in
`models.json`, or the [`compare` gate](#the-gate) against its own baseline. The
release job runs only after all three pass, or after a deliberate override. The
list is `RELEASE_SUITES` in `src/baseline.ts`; a test keeps the workflow and the
committed files in step with it.

Together the three cost about $4 at list prices. Each has its own false alarms,
so an unchanged release is blocked about 1 time in 9. If only one suite fails
and nothing explains it, use **Re-run failed jobs** once: that repeats that suite
alone. Do not re-run until it passes, because a real regression gets through
that way too. The absolute limits are a backstop for a broken provider or
prompt. They sit below anything an unchanged setup scored in 20,000 resamples of
the nine runs behind each baseline.

Order: version format, branch is `main`, override check, tag does not exist and
a check of all three baselines (no provider calls), then the benchmark, then the release.
The benchmark job has `contents: read` and gets only `LLM_API_KEY` and
`DECISION_API_KEY`, passed by name. The release job has the write token and no
provider keys. Both use the commit the workflow was started on. The report, a
token total and the comparison go to the job summary, and `logs/ci/` (results,
report, comparison, call logs) is uploaded as an artifact.

A baseline is a results file trimmed for `compare`: stamps plus every
case's observations per run, with no finding text, scores, stability or error
text. A missing baseline, or one whose suite hash, grader version, mode, model
entries, run count (fewer than 3) or case set (the whole tier) differs from the
checkout, blocks the release before any benchmark call. Adding or changing a case
therefore needs all three again.

**Update a baseline** through a PR:

1. On the branch, run the benchmark workflow (Actions → Benchmark) with its mode and
   tier, runs `3`, stages `1` and gate on. Download the logs artifact. It is a new reference, so it needs no comparison with itself.
2. Trim it: `yarn nx run benchmark:benchmark -- baseline write <results.json> --out <abs-path>/packages/benchmark/baselines/<mode>-<tier>.json`.
   A run with gate violations is refused.
3. To replace an existing baseline, also run
   `compare <old baseline> <new results.json>` (regrade both first if the grader
   version changed) and paste the report into the PR. A new baseline must not
   hide a regression, so say why any failed gate or "likely worse" row is
   acceptable.
4. Check them all: `yarn nx run benchmark:baseline-check`.

`models.json` and the profiles pin model versions, so a provider moving an
alias cannot change a result. The action's examples use `-latest`; to check for
drift, run a copy of `models.json` with the aliases and a label. A provider
retires old versions, so a pin needs a new baseline now and then. If a release is blocked and nothing changed, re-run the benchmark
on the baseline's commit (`gitCommit` in its file) to tell a provider
change from a regression. A run that threw is saved with 0 tokens, so token
totals are a lower bound; one that ran out of output budget keeps its count.

#### Pooled baseline

More baseline runs make the gate far more sensitive at no cost per release, and
the broken-clean-case rule needs them. Run the workflow several times on the same
commit (three runs of 3 give 9), then pool the results in place of step 2:

```bash
yarn nx run benchmark:benchmark -- baseline pool <run1.json> <run2.json> <run3.json> --out <abs-path>/packages/benchmark/baselines/<mode>-<tier>.json
```

The pool is one baseline with all the runs of each case, so `compare` and
`baseline check` read it like any other. It refuses runs that differ in suite
hash, grader version, case selection, config (including `--runs`, prompts, mode
and label), resolved models or commit, a run given twice, and anything
`baseline write` refuses. A pooled file cannot be added to the ledger; add its
runs instead.

**Override** (release workflow inputs): `skip-benchmark` with an
`override-reason`. Without a reason the run fails. The reason appears in the
job summary, a warning annotation and the release notes.

## Suite and stamps

`suite.json` pins the case corpus: `version`, `hash` and `tiers`. The hash
covers every case file's id and bytes and every stability fixture's. After
editing, adding or removing a case or fixture, `:test` fails with "cases changed; bump the suite version" until the hash is
updated, and CI fails a pull request that changes the hash without raising
`version`. Every case must be in at least one tier, and every tier id must
exist. Cases fetched at run time feed the manifest and the same hash.

`--tier <name>` runs only the cases in a tier: `smoke` is a small
representative set, `release` is 38 verified cases (114 trials at 3 runs: 11
mined, 16 seeded, 11 clean), `cross-file` is 14 cases whose findings can only be
confirmed from another file (3 mined, 7 seeded, 4 clean that are also in
`release`; built to measure code lookup), and `extended` holds the rest. It combines with
`--cases` and `--kind`.

`meta.json`, `report.md` and `results.json` are stamped with what produced
them: `schemaVersion` (the results format), `graderVersion`, the suite version and hash, the
selection (filters and the case ids actually run), the models, the thresholds in
effect, a config hash that leaves out gate limits, the run count, stages,
findings cap, judge-stability repeats, and the benchmark checkout's commit and whether it had uncommitted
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
  `verify/mined/verify.sh` proves each one: a test passes at the fix commit and
  fails with the old file put back. Run it from the repo root after adding or
  changing a mined case. A mined case from another repository is a `mined` entry
  in `scripts/case-definitions.json` naming the fix commit; `verify/run.sh` checks
  that its test fails with the old file.
- **seeded**: a clean commit plus one or more independent find/replace
  mutations. It scales
  better than mining, but the bugs are less realistic.
- **clean**: a commit with no known bug. Any kept finding counts as a false
  positive.

### Cases from other repositories

`scripts/case-definitions.json` lists seeded and clean cases built from other
repositories, so the review loop is tested on other code and languages:
`{id, repo, sha, kind, file, find, replace, description, license, licenseFile, notice?}`.
The generator reads the file at the pinned commit from a cache clone
(`CASE_REPO_CACHE`, default `.cache/case-repos`, gitignored), applies the one
`find`/`replace`, and writes the case with an `origin` (repo, commit, license,
license file and, when the project states one, its copyright notice). The diff
is that single edit, and the bug range is the lines the edit changes: lines
`find` and `replace` share at either end are dropped as context. Generating
twice gives identical output.

Rules, enforced by the generator and `validateCase`:

- Only MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause and ISC. For a project
  offered under several licenses, pick one allowed license and record it.
  `licenseFile` must exist at the pinned commit, in the case file's directory or
  a parent of it. A `notice`, if given, must appear in that file or a
  `NOTICE` file. Add the license text to `THIRD_PARTY_NOTICES.md`.
- `find` matches exactly once. An optional `anchor` (text on the wrong line)
  narrows a seeded bug's range when the block also carries context. The file is at most 200 KB and the diff at most
  50 KB.
- A person must confirm that a seeded edit is a real bug a reviewer should catch.
  Prefer edits that break an existing upstream test, and say which in the PR.
- Every file's language needs a syntax checker in `test/snapshot.test.cjs`
  (`CHECKERS`). Go, Python, Rust, C, Ruby and PHP use the language's own tool
  (`gofmt`, `python3`, `rustfmt`, `gcc`, `ruby`, `php`); TypeScript uses the
  compiler; Java, C# and Kotlin use tree-sitter grammars (dev dependencies, no
  toolchain). The test checks every partial-fix state, and that each case's
  edit adds no syntax problems the upstream file did not have. CI installs
  them (`node packages/benchmark/scripts/check-tools.cjs` lists what is missing
  locally); a local run without one skips that language.
- Adding or changing a case changes the suite hash: bump `suite.json`
  `version`, update the hash, add the case to a tier, and refresh the
  baselines (see Release baseline).

This repo's own cases are still defined in `generate-cases.cjs`. The generator
builds every case before it replaces `cases/`, so a failure keeps the old files.

A finding **hits** a bug when it is in the same file and its lines overlap a
ground-truth range, with 3 lines of slack either side.

## Lookup mode

`--mode lookup-pi` (workflow input `mode`) measures the action's agentic review
(`review-mode: agentic`), from the same package, `packages/agentic-review`.
Results compare directly with one-shot runs: triage, the judge's questions,
policy and thresholds are unchanged. Older ledger rows with mode `lookup` ran
the same tools on Strands Agents.

It needs an `openai` provider model and cannot run staged or external cases.
Case repositories are fetched into `.cache/case-repos`; this repo's own cases
need their commits in the clone. A mined case is read at its fix's parent
commit, so a lookup cannot find the fix's tests or changelog. Agentic results
on mined cases from before suite v8 could, and are not comparable.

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
| `strictRecall` | Like `keptRecall`, but a hit needs real line overlap: no 3-line slack. In `results.json` only. |
| `proposedRecall` | Known bugs the proposer named, before judging. |
| `surfacedRecall` | Known bugs kept, or shown as uncertain. |
| `precision` | Known bugs kept, over those plus kept findings that hit none. Repeats of one bug count once. Strict: a real but unlisted issue counts as false, so this is a lower bound. |
| `f1` | Harmonic mean of `keptRecall` and `precision`. |
| `judgeRetention` | Of bugs the proposer found, the share the judge kept. |
| `judgeRejection` | Of proposed findings that hit no bug, the share the judge did not keep. In `results.json` only: there are too few of them to read much into. |
| `cleanPassRate` | Clean-case runs with no kept findings. |
| `falsePositivesPerRun` | Kept findings that hit no bug, per completed run. |
| `duplicatesPerRun` | Kept findings that repeat a bug another kept finding hit, per completed run. |
| `recallByKind` | Proposed, surfaced and kept bugs for mined and seeded cases apart. |
| `severities` | Kept findings by the judge's severity. Not graded: cases carry no expected severity. |
| `failureRate` | Runs that failed or produced no valid findings. They are misses in recall and in the clean pass rate, and are left out of precision, latency and tokens. |

Use recall and the judge metrics together to see which stage regressed. Low
`proposedRecall` points at the proposer; a gap between `proposedRecall` and
`keptRecall` (low `judgeRetention`) points at the judge or the thresholds.

Grader v2 made failed runs misses everywhere and stopped counting repeats of
one bug as extra precision. Regrade a v1 result to compare it with a v2 one.

## Hit confirmation

`--confirm` asks the entry's decision model whether each kept finding that
overlaps a known bug actually describes it. The report gains a **Hit
confirmation** section beside the location recall:

| Field | Meaning |
|---|---|
| `confirmedRecall` | Bug slots with at least one confirmed hit, over all bug slots. |
| `hitConfirmationRate` | Confirmed hits over graded hits. |
| `unsure` | Bug slots whose hits were all marked unsure. |
| `unconfirmed` | Hits with no verdict: the call failed, or the finding had no text. |

- The grader reuses the decision API with its own prompt, so the judge's own
  provider confirms the judge's hits. That is circular: read these numbers
  as a hint, and with the location metrics.
- `confirmedRecall` is never used in a gate.
- Verdicts are cached in `results.json`, keyed by grader model, prompt version
  (`CONFIRM_PROMPT_VERSION`), bug description and ranges, and the exact finding
  and context text. Regrading recomputes the metrics from the cache and makes
  no calls. Bump the prompt version when the prompt changes.
- A failed grader call is counted, never cached, and never counted as a
  confirmed or denied hit.
- Before trusting `confirmedRecall`, measure agreement with a person.
  `confirmation-labels.json` holds kept findings that overlap a known bug,
  including hard ones such as the right line with the wrong issue. Fill each
  `person` field with `describes`, `other` or `unsure`, judging only whether
  the finding describes that bug, then grade and compare:

  ```bash
  DECISION_API_KEY=... yarn nx run benchmark:benchmark -- agreement confirmation-labels.json --out confirmation-labels.json
  ```

  It prints Cohen's kappa, raw agreement and the sample size per model.
  Unlike `regrade` and `compare`, `--out` may name the input here: the write
  keeps every pair and person label and only adds the grader verdicts, so a
  later run makes no calls. Paths are relative to `packages/benchmark`.

## Model matrix and gate

Each entry in `models.json` names a proposer (`llm`) and a judge
(`decision`). `apiKeyEnv` gives the env var that holds each key, so keys
never go in the file. `timeoutSeconds` sets the deadline for one whole request. `thresholds` overrides the policy defaults, `maxOutputTokens` the proposer's output budget, and `llm.options` (for example `{ "reasoningEffort": "low" }`) goes to the adapter. `gate`
sets `min` floors and `max` ceilings on any metric except latency and
tokens. If a gated metric could not be measured (null), the gate fails.

### Checking an external case against its upstream tests

`verify/run.sh` builds `verify/Dockerfile` (toolchains for all ten languages)
and runs `scripts/verify-mutants.cjs` in it. For each external case it runs the
upstream tests on the pinned checkout (must pass), then with the case's edit
(a seeded edit must fail a test, a clean edit must not), and writes
`verification.json`. `verify/repos.json` holds each repo's setup and test
commands and the test filter per case; test output goes to `.cache/verify-logs`.
`--repo owner/name` or `--case id` limits a run. A test fails if an external
case is missing from `verification.json` or did not behave as expected, so a
new case needs a run. An edit that no upstream test catches is not a proven bug:
leave it out. The image is rebuilt by `.github/workflows/verify-image.yml` when
its Dockerfile changes, and published to GHCR from main.

## Outside cases

Rules for using cases from other repositories are in
[`docs/benchmark-sources.md`](../../docs/benchmark-sources.md); the vetted
sources are in `sources.json` and the rejected ones are explained there.

### ReviewBench cases

`external/reviewbench.json` is the committed manifest: the pinned dataset
commit, one entry per case (repo, base and head SHAs, golden findings as bug
ranges, a content hash) and a count of every skipped finding by reason
(`too_large`, `missing_commit`, `no_location`, `not_in_diff`, `pre_existing`,
`out_of_scope`). The cases themselves are not committed.

```bash
# Rebuild the manifest from a ReviewBench clone at the pinned commit.
node scripts/import-reviewbench.cjs select --dataset <clone> --manifest external/reviewbench.json
# Keep only the cases in a list (one id per line). The committed manifest is
# the 47 that remain after the first run: 5 large ones and the ones whose
# result varied, with none that ran out of output budget.
node scripts/import-reviewbench.cjs prune --manifest external/reviewbench.json --keep <list>
# Fetch the cases by SHA into a gitignored directory. A changed hash fails.
node scripts/import-reviewbench.cjs generate --manifest external/reviewbench.json --out cases-external
# Run them next to the suite, or alone with --kind external.
yarn nx run benchmark:benchmark -- --external cases-external --tier smoke
```

Both commands need `GITHUB_TOKEN` or a logged-in `gh`. `select` keeps true
positives that are correctness bugs introduced by the PR and not low severity,
and skips diffs over the 200 KB review cap. Labels are mostly written by
models and nobody checks them by hand; the report says so. External cases are
scored with the same metrics and columns as the suite (clean pass is blank, since they have no clean cases; `--confirm` grades them too), reported apart per dataset, and the gate and the
release baseline use the internal cases only. Saved results keep external observations under `externalObservations` and list their ids under `external`, so `compare`, `regrade` and the baseline see the suite alone. They have no fixes, so
`--stages` above 1 skips them. The manifest hash goes into `meta.json` and the
report, not into `suite.json`, so adding a dataset does not invalidate the
baseline.

Release runs leave them out, and so does a manual run of the Benchmark workflow unless its `external` input is on. It then generates the ReviewBench cases
(not fatal if upstream has moved; the run then covers the suite alone and
warns) and passes `--external`, so one report holds the suite and a section for
each dataset. `kind: external` runs the ReviewBench cases alone. Agentic runs skip them.

## Nx commands

```bash
yarn nx run benchmark:compare -- <baseline.json> <candidate.json>   # no provider calls
yarn nx run benchmark:baseline-check                                # no provider calls
yarn nx g ./tools/nx/generators.json:profile savant-high --effort high
yarn nx run benchmark:benchmark -- --models profiles/savant-high.json
```

In CI, pass the profile's name to the Benchmark workflow:
`gh workflow run benchmark.yml -f profile=savant-high -f tier=release`.

Paths are relative to `packages/benchmark`. A profile is one model pair at one
reasoning effort, so runs can be compared across profiles. Each result stamps
the effort and a prompt hash, which covers every request a review makes: triage,
proposer and judge. Runs from before it covered only the proposer's system and
task prompts, so they never share a hash with later ones. Reasoning and cached tokens are recorded when the
provider reports them. Gemini thinking tokens are not counted yet.

## Trial ledger

`trials.jsonl` on the `metrics` branch holds one line per trial (model, case,
run): raw counts, tokens and time, with the profile that produced them. Derive
ratios by summing first. CI adds rows after each Benchmark or Release run
(`.github/workflows/metrics.yml`). To add an old result by hand, from a
checkout with the same suite and grader:

```bash
yarn nx run benchmark:metrics-append -- <results.json> --ledger <trials.jsonl>
```

External (ReviewBench) cases and staged runs are not recorded.

Reports group runs by the cases they covered and the content of each, not by
the suite hash, so adding cases to one tier does not split another's history.

To rank profiles (model, effort, prompt, thresholds) on any two axes:

```bash
yarn nx run benchmark:metrics-pull
yarn nx run benchmark:metrics-pareto -- --x costPerBug --y keptRecall --chart logs/pareto.html
```

Axes: `keptRecall`, `proposedRecall`, `precision`, `cleanPassRate`,
`costPerTrial`, `costPerBug`, `tokensPerBug`, `secondsPerTrial`,
`secondsPerBug`. Cost comes from `prices.json` (list prices). Profiles are only
compared within one suite and grader. A failed trial counts as a miss. One that
threw has no tokens recorded, so costs are a lower bound.

### Benchmarking a change

Every trial records the review mode, tools, skills and an optional label, so
runs of different variants are never pooled. A change that adds a mode, tool or
skill must set it in `src/stamp.ts` (`Variant`); for anything else, label the
run:

```bash
gh workflow run benchmark.yml --ref <branch> -f tier=release -f profile=savant-low -f label=wider-context
yarn nx run benchmark:metrics-pull
yarn nx run benchmark:metrics-history -- --y keptRecall
```
