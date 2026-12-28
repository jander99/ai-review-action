#!/usr/bin/env bash
# Builds the verification image and runs verify-mutants.cjs in it.
#   packages/benchmark/verify/run.sh [--suite held-out] [--repo owner/name] [--case id]
# Dependency caches live in the `ai-review-verify-home` volume; delete it to
# start clean. The case repos are read from CASE_REPO_CACHE (default
# .cache/case-repos), which the generator fills. Test output goes to
# .cache/verify-logs.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
image="${VERIFY_IMAGE:-ai-review-verify}"
cache="${CASE_REPO_CACHE:-$root/.cache/case-repos}"

docker build -q -t "$image" "$root/packages/benchmark/verify" >/dev/null
mkdir -p "$cache" "$root/.cache/verify-logs"
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v ai-review-verify-home:/home/verify \
  -v "$cache":/cache:ro \
  -v "$root/packages/benchmark":/benchmark \
  -v "$root/.cache/verify-logs":/logs \
  -e CASE_REPO_CACHE=/cache -e VERIFY_LOGS=/logs \
  "$image" node /benchmark/scripts/verify-mutants.cjs "$@"
