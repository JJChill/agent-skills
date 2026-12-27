#!/usr/bin/env bash
# Runs every JS/TS test suite in this repository: the probity-rules package,
# then the validators' and hook scripts' node:test files. It prints only the
# failing tests and each suite's `# pass` / `# fail` summary lines, and keeps
# each suite's full TAP output in .probity/. The full output is over 500 KB,
# and a tool call keeps only its start, so the summary the commit gate looks
# for would be lost (probity.config.ts, commitSuccessPattern).
#
# The gate reads output, not exit status, so a suite that fails or can't
# start prints a `# fail` line here, or the other suite's `# pass` line
# would make the run look green.
#
# Run it as `npm test` from the repository root.
set -u
cd "$(dirname "$0")/.."
mkdir -p .probity
package_out=.probity/test-probity-rules.tap
scripts_out=.probity/test-scripts.tap
# Node 23+ defaults to the spec reporter even into a file; force TAP so the
# summary and `not ok` lines below exist.
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--test-reporter=tap" npm --prefix hooks/probity test > "$package_out" 2>&1
package=$?
node --test --test-reporter=tap scripts/*-test.js scripts/lib/*-test.js hooks/*.test.mjs > "$scripts_out" 2>&1
scripts=$?

failed=0
report() { # name, status, file
  # Each failing test with its YAML block (location, error), up to 25 lines each.
  awk '/^[ \t]*not ok /{n=25} n>0{print; n--} /^[ \t]*\.\.\.$/{n=0}' "$3" | head -200
  grep -E '^# (tests|pass|fail|skipped) ' "$3"
  if [ "$2" -ne 0 ]; then
    failed=1
    echo "The $1 suite exited $2."
    grep -qE '^[ \t]*not ok ' "$3" || { echo "It reported no failing test; the end of its output:"; tail -20 "$3"; }
    echo "# fail 1"
  fi
  echo "Full output: $3"
}
report "probity-rules package" "$package" "$package_out"
report "scripts and hooks" "$scripts" "$scripts_out"
[ "$failed" -eq 0 ]
