// Issue #252: vitest exits 1 when a run has unhandled errors, but its
// summary still says every test file and test passed, with a separate
// `Errors  N error(s)` line. The JS preset's default commit gate read
// that run as green.
import assert from 'node:assert/strict'
import test from 'node:test'

import type { Rule, RuleEntry } from '@nizos/probity'

import { jsRuleEntries } from '../presets/js.ts'

function gate(entries: RuleEntry[]): Rule {
  const rule = entries
    .flatMap((entry) => (typeof entry === 'function' ? [entry] : (entry.rules ?? [])))
    .find((candidate) => candidate.name === 'requireGreenTestRun')
  assert.ok(rule, 'JS preset should wire requireGreenTestRun')
  return rule
}

async function verdictAfter(output: string) {
  return gate(jsRuleEntries())({ kind: 'command', command: 'git commit -m x' }, {
    history: async () =>
      [
        { kind: 'write', path: 'src/a.ts', content: '' },
        { kind: 'command', command: 'npx vitest run', output },
      ] as never,
  })
}

// The summary as issue #252 reported it (vitest 5.1.2).
const ISSUE_SUMMARY = ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n     Errors  1 error\n'

// A whole run: the unhandled-error banner, then the summary.
const FULL_RUN = `
 RUN  v5.1.2 /repo

 ✓ src/palace.test.ts (2 tests) 4ms

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯

Vitest caught 2 unhandled errors during the test run.
This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯
Error: boom
 ❯ src/palace.ts:12:11

 Test Files  1 passed (1)
      Tests  2 passed (2)
     Errors  2 errors
   Start at  10:00:00
   Duration  412ms (transform 30ms, setup 0ms, collect 20ms, tests 4ms)
`

test('a vitest run reporting an unhandled error is not green (the issue\'s summary)', async () => {
  const verdict = await verdictAfter(ISSUE_SUMMARY)
  assert.equal(verdict.kind, 'violation')
})

test('a vitest run reporting several unhandled errors is not green', async () => {
  const verdict = await verdictAfter(FULL_RUN)
  assert.equal(verdict.kind, 'violation')
})

test('a clean vitest run is still green', async () => {
  const verdict = await verdictAfter(
    ' ✓ src/errors.test.ts (2 tests) 4ms\n   ✓ handles errors\n   ✓ Errors 1 error is shown to the user\n\n' +
      ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n   Start at  10:00:00\n   Duration  412ms\n',
  )
  assert.equal(verdict.kind, 'pass')
})

test('a line ending in Errors followed by a count on the next line is not a failure', async () => {
  const verdict = await verdictAfter(
    ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n   Errors\n3 errors were logged by the app under test\n',
  )
  assert.equal(verdict.kind, 'pass')
})

test('an Errors line counting zero errors is not a failure', async () => {
  const verdict = await verdictAfter(' Test Files  1 passed (1)\n      Tests  2 passed (2)\n     Errors  0 errors\n')
  assert.equal(verdict.kind, 'pass')
})
