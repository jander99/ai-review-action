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
| `--cases <text>` | all | Only cases whose id contains this text, or any of several separated by commas. |
| `--kind <k>` | all | `mined`, `seeded` or `clean`. |
| `--runs <n>` | 3 | Runs per case. The proposer is not deterministic. |
| `--concurrency <n>` | 3 | Cases in flight per model. Lower it if you hit rate limits. The benchmark workflow defaults to 10 (its `concurrency` input). SubQ allows an organization [40 requests at once](https://docs.subq.ai/using-the-api/rate-limits/) on its Build tier, so start at most four such runs together. |
| `--max-findings <n>` | pipeline cap | Lower the findings one review may propose (25, or 5 for light reviews). |
| `--report <file>` | stdout | Markdown report. |
| `--out <file>` | none | Full JSON: scores plus every run's findings. |
| `--title <text>` | `AI review benchmark` | Report heading. |
| `--log-dir <dir>` | `logs/<timestamp>` | Where this invocation is recorded. |
| `--gate` | off | Check each model's `gate` and exit 1 if any fails. |

Exit codes: 0 ok, 1 gate failed, 2 bad arguments or setup (for example a
missing key).

To run on GitHub Actions, start the **Benchmark** workflow
(`gh workflow run benchmark.yml`). By default it runs all 60 cases 3 times. The report is in the job summary and
the logs in the `benchmark-logs` artifact. Nothing else runs the benchmark, and
releases do not wait for it.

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
- The bug tables need runs of this checkout's suite.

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
- Results saved without finding text (before schema v2) are graded by location
  only, with a warning.
- Saved keep and drop verdicts are used as they are, unless `--thresholds` is
  given. Then they are decided again from the judge scores saved since schema
  v3. Thresholds do not affect what the proposer is asked (triage has its own
  fixed cutoffs), but still confirm a promising setting with a fresh run.
- A result with new thresholds cannot be added to the ledger or become a
  baseline. Gate results are not carried over.

`GRADER_VERSION` in `src/score.ts` is stamped into every result. Bump it when a
change can score the same findings differently, and regenerate
`test/fixtures/regrade/results.json`.

## Hit check

Grading goes by location: a kept finding within 3 lines of a known bug counts
as finding it, even if it describes something else. So every benchmark run also
asks the decision model whether each such finding describes the bug:
`describes`, `other` or `unsure`. The report shows **confirmed recall**, the
share of bugs with at least one finding that describes them.

- It is one short judge call per hit, about 155 for a full run. Calls that fail
  do not fail the run. `confirmedRecall` is empty while an unchecked hit could
  still change it.
- **It never gates.** The judge's own model checks findings the judge kept, so
  it is not independent. Every other metric still goes by location.
- Answers are saved on the findings (`verdicts`), so `regrade`, `compare` and
  baselines use them without calls. `compare` measures `confirmedRecall` only
  when the same model and question checked both sides.
- Bump `HIT_PROMPT_VERSION` in `src/confirm.ts` when the question changes, then
  check the baseline again with `confirm`.

To check a saved run, with no new reviews:

```bash
yarn nx run benchmark:benchmark -- confirm results.json --out checked.json --report checked.md
```

It asks only about hits with no answer yet, so running it on its own output
fills gaps. It exits 1 if a call failed. Without a local key, start the
Benchmark workflow with `confirm-runs` set to the run ids, and the `profile`
they used, if any; the
`confirmed-results` artifact has the checked files.

### Agreement with a person

`hit-labels.json` holds 40 real hits: 20 the check accepted and 20 it rejected,
in mixed order and not marked. A person sets each `person` to `describes` (same root cause or
same failure, in any wording), `other` or `unsure`. Then

```bash
yarn nx run benchmark:benchmark -- agreement hit-labels.json
```

asks the model about the labelled ones and prints raw agreement, Cohen's kappa
and every disagreement. The `confirm-runs` workflow prints it too. Rejections
are over-represented on purpose, so this does not estimate agreement over a
whole run. **Until a person has labelled them, treat confirmed recall as a
hint.**

## Replaying

`replay` takes the log directory of a run and puts its saved proposals through
this checkout's pipeline: judge request, policy and grading. Use it to measure a
judge or policy change on the same proposals, at the cost of the judge calls or
none at all. One-shot runs, from before that mode was removed, are refused.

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
- Triage is the saved one, and so are the code lines saved with each finding.
- The suite must be the one the run used. Incomplete runs are refused.
- A replay is stamped `replayedFrom`. It cannot be added to the ledger or become
  a baseline; `compare` accepts it.

## Comparing runs

```bash
yarn nx run benchmark:benchmark -- compare baselines/lookup-pi.json candidate.json --seed 133 --out comparison.json
```

`compare` reads two results and makes no provider calls. It
prints a Markdown table; `--out` also writes JSON for CI. The default seed
is `133`. Paths are relative to `packages/benchmark`.

Both files must have the same suite hash, case selection (including filters),
current grader version, and model entry names. Run counts may differ, so a
[pooled baseline](#baselines) can be compared with one run. Model entries
are matched by name, not by position. Config stamps are required, but config and
commit differences are shown, not refused. Use `regrade` on both files if their
grader versions are old.

### Token warning

`compare` shows how tokens per review changed: `llmIn`, `llmOut`,
`decisionIn` (judge input) and `total`. Means cover completed runs only. It
warns when a mean rose by at least this much **and** its 95% interval is above
zero:

| llmIn | llmOut | decisionIn | total |
|---:|---:|---:|---:|
| 20% | 35% | 15% | 15% |

It is a warning only. It does not change the exit code, the gate or baselines.

- No warning does not mean no rise. Smaller rises are not flagged, so read the
  percentages too.
- Identical configs differ by chance. Across nine saved runs of Run 1 (#190),
  the interval alone called a rise 7 times in 72 checks. With these limits it
  never did. The limits were picked from those same runs, so expect some false
  warnings on new ones, most on the small cross-file set (14 cases).
- A completed run with a zero count means the provider did not report it. That
  count and `total` then show as **unknown**.
- A run that failed has no tokens here, so wasted spend is not counted.
- With `--out`, see `models[].tokens` in the JSON.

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
still checks the absolute limits in `models.json`, including `failureRate`.

## Baselines

A baseline is a results file kept to compare later runs with:
`baselines/lookup-pi.json`. It is trimmed to what `compare` reads: stamps plus
every case's observations per run and the hit-check answers, with no finding
text, scores or error text.
The committed one is for suite v12, pooled from three runs of 3 on `28ed33e`
from #251 (keep threshold 0.6).

With `compare-baseline` on, the Benchmark workflow compares its run with the
baseline and fails if the [gate](#the-gate) does. It stops before any paid call
if the file is missing. A baseline only fits the suite and grader it was made
with, so changing a case needs a new one.

More baseline runs make the gate far more sensitive, and the broken-clean-case
rule needs them. To make a baseline, through a PR:

1. Run the workflow several times on the same commit (three runs of 3 give 9) and
   download the `benchmark-logs` artifacts.
2. Pool the results:

   ```bash
   yarn nx run benchmark:benchmark -- baseline pool <run1.json> <run2.json> <run3.json> --out <abs-path>/packages/benchmark/baselines/lookup-pi.json
   ```

   `baseline write <results.json> --out <file>` trims a single run instead.
3. To replace an existing baseline, also run
   `compare <old baseline> <new results.json>` (regrade both first if the grader
   version changed) and paste the report into the PR. A new baseline must not
   hide a regression, so say why any failed gate or "likely worse" row is
   acceptable.

The pool is one baseline with all the runs of each case. It refuses runs that
differ in suite hash, grader version, hit check, case selection, config (including
`--runs`, prompts, mode and label), resolved models or commit, a run given
twice, and a run with gate violations. A pooled file cannot be added to the
ledger; add its runs instead.

`models.json` and the profiles pin model versions, so a provider moving an
alias cannot change a result. The action's examples use `-latest`; to check for
drift, run a copy of `models.json` with the aliases and a label. A provider
retires old versions, so a pin needs a new baseline now and then. If a comparison
fails and nothing changed, run the benchmark again on the baseline's commit
(`gitCommit` in its file) to tell a provider change from a regression. A run that
threw is saved with 0 tokens, so token totals are a lower bound; one that ran
out of output budget keeps its count.

The absolute limits in `models.json` (`--gate`, off by default) sit far
below a normal run. They catch a broken setup; use the baseline comparison to
find a regression.

## Suite and stamps

`suite.json` pins the case corpus with a `version` and a `hash` over every case
file's id and bytes. After editing, adding or removing a case, `:test` fails with
"cases changed; bump the suite version" until the hash is updated, and CI fails a
pull request that changes the hash without raising `version`.

There is one set of 65 cases (22 mined, 24 seeded, 19 clean). Fourteen of the bugs can only be confirmed from another file (7 mined, 7
seeded), which is what code lookup is for. `--cases` and `--kind` narrow a run.

`meta.json`, `report.md` and `results.json` are stamped with what produced
them: `schemaVersion` (the results format), `graderVersion`, the suite version and hash, the
selection (filters and the case ids actually run), the models, the thresholds in
effect, a config hash that leaves out gate limits, the run count,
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

### Large cases

Five seeded cases, `seeded-large-*`, are whole ranges of commits: one or more
releases of another project, or this repo's own last 25 changes. Their diffs are
300,000 to 580,000 characters, over what one prompt holds, and each has four bugs
in four files. They test whether a review finds its way through a change it cannot
be given at once. The runner cuts the diff as the action does.

They are the entries of `scripts/case-definitions.json` with a `base` and a list of
`mutations`. Such a case has `large: true` and stores only the files with bugs; a run
reads the rest from the repository. The real changes in the range can hold real bugs
that nobody listed, so read their precision as a lower bound. The bugs were confirmed
by reading, not by running upstream tests.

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
- Every file's language needs a syntax checker in `test/case-files.test.cjs`
  (`CHECKERS`). Go, Python, Rust, C, Ruby and PHP use the language's own tool
  (`gofmt`, `python3`, `rustfmt`, `gcc`, `ruby`, `php`); TypeScript uses the
  compiler; Java, C# and Kotlin use tree-sitter grammars (dev dependencies, no
  toolchain). The test checks every partial-fix state, and that each case's
  edit adds no syntax problems the upstream file did not have. CI installs
  them (`node packages/benchmark/scripts/check-tools.cjs` lists what is missing
  locally); a local run without one skips that language.
- Adding or changing a case changes the suite hash: bump `suite.json`
  `version`, update the hash, and refresh the baselines (see
  [Baselines](#baselines)).

This repo's own cases are still defined in `generate-cases.cjs`. The generator
builds every case before it replaces `cases/`, so a failure keeps the old files.

A finding **hits** a bug when it is in the same file and its lines overlap a
ground-truth range, with 3 lines of slack either side.

## What is reviewed

The benchmark runs the action's own agentic reviewer, from
`packages/agentic-review`. Stamps, the baseline and the ledger call it
`lookup-pi`. Older rows can also say `one-shot`, a mode since removed, or
`lookup`, the same tools on Strands Agents.

It needs an `openai` provider model.
Case repositories are fetched into `.cache/case-repos`; this repo's own cases
need their commits in the clone. A mined case is read at its fix's parent
commit, so a lookup cannot find the fix's tests or changelog. Agentic results
on mined cases from before suite v8 could, and are not comparable.

## Metrics

| Metric | Meaning |
|---|---|
| `keptRecall` | Known bugs posted as findings. The headline number. |
| `strictRecall` | Like `keptRecall`, but a hit needs real line overlap: no 3-line slack. In `results.json` only. |
| `confirmedRecall` | Like `keptRecall`, but a kept finding must describe the bug. See [Hit check](#hit-check). `hitVerdicts` has the counts. |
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

Use recall and the judge metrics together to see which step regressed. Low
`proposedRecall` points at the proposer; a gap between `proposedRecall` and
`keptRecall` (low `judgeRetention`) points at the judge or the thresholds.

Grader v2 made failed runs misses everywhere and stopped counting repeats of
one bug as extra precision. Regrade a v1 result to compare it with a v2 one.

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

Rules for using cases from other repositories, and the review datasets we
rejected, are in [`docs/benchmark-sources.md`](../../docs/benchmark-sources.md).

## Nx commands

```bash
yarn nx run benchmark:compare -- <baseline.json> <candidate.json>   # no provider calls
yarn nx g ./tools/nx/generators.json:profile savant-high --effort high
yarn nx run benchmark:benchmark -- --models profiles/savant-high.json
```

In CI, pass the profile's name to the Benchmark workflow:
`gh workflow run benchmark.yml -f profile=savant-high`.

Paths are relative to `packages/benchmark`. A profile is one model pair at one
reasoning effort, so runs can be compared across profiles. Each result stamps
the effort and a prompt hash, which covers every request a review makes: triage,
proposer and judge. Runs from before it covered only the proposer's system and
task prompts, so they never share a hash with later ones. Reasoning and cached tokens are recorded when the
provider reports them. Gemini thinking tokens are not counted yet.

## Trial ledger

`trials.jsonl` on the `metrics` branch holds one line per trial (model, case,
run): raw counts, tokens and time, with the profile that produced them. Derive
ratios by summing first. CI adds rows after each Benchmark run
(`.github/workflows/metrics.yml`). To add an old result by hand, from a
checkout with the same suite and grader:

```bash
yarn nx run benchmark:metrics-append -- <results.json> --ledger <trials.jsonl>
```

Reports group runs by the cases they covered and the content of each, not by
the suite hash. Rows from before suite v9 also name the tier that ran.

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
gh workflow run benchmark.yml --ref <branch> -f profile=savant-low -f label=wider-context
yarn nx run benchmark:metrics-pull
yarn nx run benchmark:metrics-history -- --y keptRecall
```
