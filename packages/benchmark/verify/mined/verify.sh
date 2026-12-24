#!/usr/bin/env bash
# Proves each mined bug: its test passes at the fix commit and fails once the
# file under test goes back to the version before the fix.
#   packages/benchmark/verify/mined/verify.sh   (from the repo root)
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'for d in "$work"/*/; do git worktree remove --force "$d"; done; rm -rf "$work"' EXIT
failed=0
export VERIFY_NODE_MODULES="$work/122576e/node_modules"

checkout() {
  [ -d "$work/$1" ] && return
  git worktree add -q --detach "$work/$1" "$1"
  [ "$1" = 924ecdb ] || (cd "$work/$1" && corepack yarn install --immutable >/dev/null)
}

# case | fix commit | file | package | test (blank: the fix commit's own tests)
while IFS='|' read -r name commit file package testfile; do
  checkout "$commit"
  dir="$work/$commit"
  cmd="corepack yarn nx run $package:test --skip-nx-cache"
  if [ -n "$testfile" ]; then
    mkdir -p "$dir/packages/$package/verify"
    cp "$here/$testfile" "$dir/packages/$package/verify/"
    build="corepack yarn nx run $package:build-tests --skip-nx-cache"
    [ "$package" = root-action ] && build="corepack yarn nx run $package:build --skip-nx-cache"
    [ "$testfile" = copilot-exec.test.cjs ] || [ "$testfile" = secrets-passed-as-env.test.cjs ] && build=true
    cmd="$build && node --test packages/$package/verify/$testfile"
  fi
  (cd "$dir" && eval "$cmd") >"$work/fixed.log" 2>&1; fixed=$?
  git -C "$dir" checkout -q "$commit^" -- "$file"
  (cd "$dir" && eval "$cmd") >"$work/buggy.log" 2>&1; buggy=$?
  git -C "$dir" checkout -q "$commit" -- .
  git -C "$dir" clean -qfd -- "packages/$package/verify"
  if [ $fixed = 0 ] && [ $buggy != 0 ]; then
    echo "ok   $name"
  else
    echo "FAIL $name (fixed=$fixed buggy=$buggy)"; grep -aE '✖|error|not ok' "$work/fixed.log" | head -5; failed=1
  fi
done <<'CASES'
post-review-swallowed-error|122576e|packages/post-comment/src/review.ts|post-comment|post-review-swallowed-error.test.cjs
diff-header-in-hunk|122576e|packages/review-contract/src/diff.ts|review-contract|
diff-section-split|122576e|packages/review-pipeline/src/context.ts|review-pipeline|diff-section-split.test.cjs
render-unsanitized|122576e|packages/review-pipeline/src/render.ts|review-pipeline|
event-on-failed-review|122576e|packages/root-action/src/orchestrate.ts|root-action|event-on-failed-review.test.cjs
git-diff-failure-silent|122576e|packages/run-reviews/src/main.ts|run-reviews|
secrets-passed-as-env|122576e|.github/workflows/ai-review.yml|run-reviews|secrets-passed-as-env.test.cjs
copilot-exec-unchecked|924ecdb|packages/run-reviews/src/main.ts|run-reviews|copilot-exec.test.cjs
CASES
exit $failed
