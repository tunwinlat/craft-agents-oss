#!/usr/bin/env bash
# Run every unit test file in the repo, each in its own `bun test` process, and fail on any
# failure that is not listed in scripts/ci/known-failing-tests.txt.
#
# Why per file: a single `bun test` process shares mock.module state between files, so results
# depend on file order (files that pass alone fail in the full run and vice versa), and
# `bun run test` stops before the *.isolated.ts files when the first stage fails. One process per
# file is deterministic and parallelizes.
#
# Exit status:
#   0  every file passed, or failed and is listed as known-failing
#   1  a file outside the list failed, a listed file now passes (remove it from the list), or a
#      listed file no longer exists
#
# Environment (all optional):
#   RUN_TESTS_JOBS           parallel processes (default 4)
#   RUN_TESTS_TIMEOUT        seconds per file (default 300)
#   RUN_TESTS_KNOWN_FAILING  allowlist path (default scripts/ci/known-failing-tests.txt)
#   RUN_TESTS_FILE_LIST      file with one test path per line, instead of `git ls-files`
#   RUN_TESTS_CMD            command that receives ./<file> (default "bun test"), used by the self-test
#
# A file that fails but passes on one immediate retry is reported as FLAKY and does not fail the
# run; the list of flaky files is printed at the end so they can be fixed.
set -u

root="$(git rev-parse --show-toplevel)"
cd "$root" || exit 2

jobs="${RUN_TESTS_JOBS:-4}"
limit="${RUN_TESTS_TIMEOUT:-300}"
known_file="${RUN_TESTS_KNOWN_FAILING:-scripts/ci/known-failing-tests.txt}"
test_cmd="${RUN_TESTS_CMD:-bun test}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if [ -n "${RUN_TESTS_FILE_LIST:-}" ]; then
  cp "$RUN_TESTS_FILE_LIST" "$work/files.txt"
else
  git ls-files \
    | grep -E '\.(test|spec)\.(ts|tsx)$|\.isolated\.ts$' \
    | grep -v '^node_modules/' > "$work/files.txt"
fi
sort -o "$work/files.txt" "$work/files.txt"

# Known-failing entries: "path  # reason" (blank lines and lines starting with # are ignored).
: > "$work/known.txt"
if [ -f "$known_file" ]; then
  sed -e 's/[[:space:]]*#.*$//' -e 's/^[[:space:]]*//' "$known_file" | grep -v '^$' | sort > "$work/known.txt"
fi

total="$(wc -l < "$work/files.txt" | tr -d ' ')"
echo "Running $total test files, $jobs at a time (timeout ${limit}s each)"

run_one() {
  f="$1"; work="$2"; limit="$3"; test_cmd="$4"
  log="$work/logs/$(printf '%s' "$f" | tr '/' '_').log"
  # shellcheck disable=SC2086
  if timeout "$limit" $test_cmd "./$f" > "$log" 2>&1; then
    echo "PASS $f"
  elif grep -qxF "$f" "$work/known.txt"; then
    echo "FAIL $f"        # known failing: no retry, it must stay red or leave the list
  elif timeout "$limit" $test_cmd "./$f" > "$log.retry" 2>&1; then
    echo "FLAKY $f"
  else
    cat "$log.retry" >> "$log"
    echo "FAIL $f"
  fi
}
export -f run_one
mkdir -p "$work/logs"
xargs -a "$work/files.txt" -P "$jobs" -I{} bash -c 'run_one "$@"' _ {} "$work" "$limit" "$test_cmd" > "$work/results.txt"

grep '^FAIL ' "$work/results.txt" | cut -d' ' -f2- | sort > "$work/failed.txt"
grep '^FLAKY ' "$work/results.txt" | cut -d' ' -f2- | sort > "$work/flaky.txt"
grep '^PASS ' "$work/results.txt" | cut -d' ' -f2- | sort > "$work/passed.txt"

comm -23 "$work/failed.txt" "$work/known.txt" > "$work/unexpected.txt"      # failed, not listed
comm -12 "$work/passed.txt" "$work/known.txt" > "$work/fixed.txt"            # listed, now passing
comm -23 "$work/known.txt" "$work/files.txt" > "$work/missing.txt"           # listed, no such file

status=0
in_actions() { [ "${GITHUB_ACTIONS:-}" = "true" ]; }

if [ -s "$work/unexpected.txt" ]; then
  status=1
  echo
  echo "FAILED test files (not in $known_file):"
  while read -r f; do
    in_actions && echo "::group::$f"
    tail -n 80 "$work/logs/$(printf '%s' "$f" | tr '/' '_').log"
    in_actions && echo "::endgroup::"
    in_actions && echo "::error file=$f::test file failed"
    echo "  - $f"
  done < "$work/unexpected.txt"
fi

if [ -s "$work/fixed.txt" ]; then
  status=1
  echo
  echo "These files are listed in $known_file but now pass; remove them from the list:"
  sed 's/^/  - /' "$work/fixed.txt"
fi

if [ -s "$work/missing.txt" ]; then
  status=1
  echo
  echo "These entries in $known_file do not match any test file; remove or fix them:"
  sed 's/^/  - /' "$work/missing.txt"
fi

if [ -s "$work/flaky.txt" ]; then
  echo
  echo "FLAKY (failed, then passed on retry; fix these):"
  sed 's/^/  - /' "$work/flaky.txt"
  in_actions && while read -r f; do echo "::warning file=$f::flaky test file (passed only on retry)"; done < "$work/flaky.txt"
fi

echo
echo "Summary: $(wc -l < "$work/passed.txt" | tr -d ' ') passed, $(wc -l < "$work/flaky.txt" | tr -d ' ') flaky, $(wc -l < "$work/failed.txt" | tr -d ' ') failed ($(grep -cxF -f "$work/known.txt" "$work/failed.txt" 2>/dev/null || true) known), $total total"
exit "$status"
