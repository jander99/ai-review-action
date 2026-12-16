# Sourcing benchmark cases

A bad label makes the benchmark reward the wrong behavior, and a badly licensed
case cannot be committed. These rules apply to every case from outside this
repo. The per-source facts are in
[`packages/benchmark/sources.json`](../packages/benchmark/sources.json), which
the importers read.

## Vetting rules

A case is used only if all of these hold.

- **The defect is confirmed** by a merged fix, a test that fails before and
  passes after, or a person. A model-written label is not trusted until checked.
- **The change introduces it.** Pre-existing defects are out.
- **It is visible** from the diff and the files we send to the reviewer.
- **The pinned head is the commit that was reviewed** and still has the defect.
  A PR's final head may already contain the fix.
- **Nothing leaks the answer**, neither the diff nor the files we send. Drop
  tests added by the fix, or reject the case.
- **Base and head SHAs are pinned**, and both can be fetched.

## Adopting a source

1. Pin a commit of the dataset and record a SHA-256 of its license file.
2. Hand-check a random sample. Record the case ids, how they were drawn, who
   checked them and every label error.
3. Set `status` to `adopted` or `rejected`, with the reason.

`adopted` means cases may be taken from the source. It does not mean its labels
are trusted: each imported case still has to meet the rules above.

A `spotCheck.checkedBy` that names a model does not satisfy "a person". A person
confirms the sample before the first import from that source.

Re-run the spot check and re-check the license when you move `pinnedCommit`.

## Licensing

- A dataset's license does not cover the code it points to. Record the license
  of every upstream repo a case comes from.
- Prefer fetching by SHA at run time. Commit third-party code only when its
  license allows redistribution, and include the required notice.
- No license means no use.

## Training data leakage

Public benchmarks may be in a model's training data, so a good score on one can
overstate what the reviewer does on new code. Note this for each source, and
keep a set of our own recent cases as a check.

## Fix commits

Outside review datasets have no stored fixes, so they cannot test the review,
fix, review loop. For that, mine fix commits from permissively licensed repos:
pick commits that name the bug and add a regression test. The fix and the test
confirm the defect; drop the test from what the reviewer sees. These are chosen
repo by repo, so they are not listed in `sources.json`.

## Current sources

Spot checks of 2026-12-15, done by Claude and **not yet confirmed by a person**.

| Source | Status | Spot check | Why |
|---|---|---|---|
| ReviewBench | adopted | 8 checked: 5 hold, 1 partly wrong, 1 not a defect, 1 unconfirmed | SHAs, line ranges and `scope`; check each case before import |
| AACR-Bench | rejected | 12 checked: 4 hold, 5 wrong or not a defect, 3 unverifiable or unconfirmed | Label errors in human-written comments too |
| Martian code-review-benchmark | rejected | not run | No line ranges or SHAs |
| Defects4J | rejected | not run | Bug and fix pairs in Java, not review labels |
| BugsJS | rejected | not run | Bug and fix pairs, unmaintained |
| BugsInPy | rejected | not run | No license |

Both samples are small: they show that label errors exist, not how often.

Notes for the importer:

- ReviewBench: only 41 of its 2,591 true positives (1.6%) come from human review
  comments. Use `scope` to drop pre-existing issues. Mirrors of the source repos
  are in the `review-bench` GitHub organization.
