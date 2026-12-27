# Sourcing benchmark cases

A bad label makes the benchmark reward the wrong behavior, and a badly licensed
case cannot be committed. These rules apply to every case from outside this
repo. No outside
review dataset is in use: every case is mined or seeded by us.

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
3. Record a rejected source under [Rejected sources](#rejected-sources) with the
   reason.

Adopting a source does not mean its labels are trusted: each imported case still
has to meet the rules above. Re-run the check and re-check the license when you
move the pinned commit.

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
repo by repo.

## Rejected sources

Do not import from these.

### ReviewBench

[review-bench/ReviewBench](https://github.com/review-bench/ReviewBench), MIT, used
at `e8321ec0` from December 2026 as an optional set apart from the suite, then
removed. **Its labels are mostly model-written and its cases rarely finished.**
Only 41 of its 2,591 true positives (1.6%) come from human review comments. Of 8
findings we checked, 5 held, 1 was partly wrong, 1 was not a defect and 1 was
unconfirmed. About a third of trials failed, nearly all by using the whole
64,000-token output budget. It never gated anything and informed no decision.

### AACR-Bench

[alibaba/aacr-bench](https://github.com/alibaba/aacr-bench), Apache-2.0, checked
at `93c953cb`. **Too many labels are wrong or cannot be checked.** 658 of its 863
v2.1 comments are model-written. We checked 12 "Code Defect" comments, 6 drawn
from all of them and 6 from the human-written ones: 4 hold, 4 are wrong, 1 is not
a defect and 3 could not be verified.

- **Wrong:** FreeCAD#20825 warns that `_local` may be left uninitialized, but all
  three constructors set it. mpv#16090, immich#18043 and vllm#19756 describe
  behavior the pinned code does not have.
- **Not a defect:** immich#14777 is test cleanup advice.
- **Unverifiable:** the head commits of keycloak#36457 and keycloak#37504 return
  404. keycloak#40283 says a dependency was added by mistake, which the diff
  cannot show.

Human-written comments were not reliably better: 3 of 6 held.

### Martian code-review-benchmark

[withmartian/code-review-benchmark](https://github.com/withmartian/code-review-benchmark),
MIT, checked at `9a73ab29`. **Its labels cannot be scored here.** A golden
comment has text, severity and category, but no file or line range, so we cannot
tell whether a finding hit it. It records no base or head SHA either.

### Defects4J and BugsJS

[rjust/defects4j](https://github.com/rjust/defects4j) (`8c16da82`) and
[BugsJS/bug-dataset](https://github.com/BugsJS/bug-dataset) (`7abbad3e`), both
MIT. **They are not review datasets.** They hold bug and fix pairs, not review
comments on a change, so each case would have to be built by us and each
project's license checked. BugsJS has also had no commit since 2019.

### BugsInPy

[soarsmu/BugsInPy](https://github.com/soarsmu/BugsInPy), checked at `11c5f1ee`.
**No license file was found,** so we have no permission to reuse it.
