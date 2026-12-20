#!/usr/bin/env bash
# Runs every JS/TS test suite in this repository: the probity-rules package,
# then the validators' and hook scripts' node:test files. It prints only the
# failing tests and each suite's `# pass` / `# fail` summary lines, and keeps
# the full TAP output in .probity/test.tap. The full output is over 500 KB,
# and a tool call keeps only its start, so the summary the commit gate looks
# for would be lost (probity.config.ts, commitSuccessPattern).
#
# Run it as `npm test` from the repository root.
set -u
cd "$(dirname "$0")/.."
out=.probity/test.tap
mkdir -p .probity
npm --prefix hooks/probity test > "$out" 2>&1
package=$?
node --test --test-reporter=tap scripts/*-test.js scripts/lib/*-test.js hooks/*.test.mjs >> "$out" 2>&1
scripts=$?
grep -E '^not ok ' "$out" | head -50
grep -E '^# (tests|pass|fail|skipped) ' "$out"
echo "Full output: $out"
[ "$package" -eq 0 ] && [ "$scripts" -eq 0 ]
