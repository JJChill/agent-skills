import { enforceTdd, type Rule } from '@nizos/probity'

import { withJudgeFailureDiagnostics, withContradictionRetry } from './gates.js'
import { GENERALISING_TDD_RULE } from '../internal/generalising-tdd.js'
import { IN_PROGRESS_TDD_RULE } from '../internal/in-progress-tdd.js'

/**
 * Appended to Probity's default TDD rules for JS/TS. The defaults say
 * both "adding a test is the red step" and "judge a new red at the
 * green->red boundary too" (the refactor check), and the judge has
 * read the second as a demand that the new test was already observed
 * failing (#73; the Kotlin judge did the same in #43).
 */
export const JS_TDD_ADDENDUM = `## Adding a red test

- Adding a failing test is the red step itself. A test-file write that adds one new test (with any imports, fixtures, or helpers it needs) passes without any prior run of that test: a test cannot have failed before it exists. "Must be observed failing for the right reason" applies only to the production write that follows it, never to the test write. This holds whether the asserted behavior is missing entirely or exists but is wrong, including behavior the previous cycle just implemented.
- At a test write, the only green->red question is whether the prior green left an unmistakable refactor unmade. A passing prior run is the expected state before a new test is added, never a reason to block it. Do not block a test write because the new test has not been observed failing, because the last run was for a previous test, or because the test contradicts what production code does now.
- A type-only fix for a type-check failure needs no red. Test runners such as vitest don't type-check, so a green step can leave \`tsc --noEmit\` failing (a widened union an existing test reads a narrower field from). A write that changes only types to make the type check pass (narrowing a return type, splitting or narrowing a type alias, adding an annotation, a type guard or a type parameter), in production or test code, is part of the step that caused the failure or a refactor under green: it changes no runtime behavior, and a type-check error is not a red for new behavior to answer. In a test, restating an assertion so it type-checks is allowed when it keeps every assertion at least as strong (for example, \`toEqual\` on the whole object in place of reading one field). A write that also changes runtime behavior, or weakens what a test asserts, is judged as usual. When you block one, say which part of the write is not type-only.
- The other rules still hold: a write adding more than one new test is a violation (restructuring existing tests is not adding), and so is a production write with no observed failing test for it. Observed failing means a test run, after the test was written, whose output shows that test failing. A test written in the session with no run after it has not been observed failing, and an earlier failing run of a different test does not count.
- A port method can be the minimal green. Judge what the failing test needs from the driven ports the code already has (the methods of the interfaces or types the code under test depends on, in the current file content, and the calls the test's fakes or spies record), not from what a store, repository or use case could do with data it never receives. When the test asserts an outcome for data that no existing port method can deliver to the code under test, no store, merge, or use-case logic can make it pass. For example: the test expects Sudo B's messages offline, B was never read online, and the gateway interface can only fetch one Sudo at a time. Then adding the one port method that delivers that data to the interface, its result type, and the fake's implementation of it is the minimal green, even though the test does not name the method. An interface method is a declaration with no behavior of its own, and it usually mirrors the service it stands for: do not deny it over its signature. A parameter the test passes as \`undefined\`, \`null\` or a default (such as \`since?: number\` for "everything"), or a result field the test ignores (such as a cursor), does nothing until code behind the port uses it, and asking for a narrower signature is not a TDD objection. The code behind it (the fake, the use case) stays bounded by the test's assertions; paging, cursors, retries, or deletion handling the test does not assert are still over-implementation.
- A route that was tried and still fails is ruled out. If the session shows that a change a previous denial proposed was written, and the same test was then run and still failed the same way, do not deny the next write by proposing that route again. Judge the pending write on its own merits.
- Tightening a red test is part of the red step. When the latest relevant run shows a test failing and no production write has made it pass since, a test-file write that adds or strengthens an assertion in that test (for example, asserting which port method the use case called on a fake or spy) is not retrofitting. Retrofitting is changing a test after production code makes it pass, so that the test fits that code. Tightening must keep every existing assertion of that test at least as strong: replacing or loosening the asserted outcome so that the current production code passes is weakening, not tightening, and is a violation. The added assertion may name a member the fake or a port does not have yet (for example a count of account-wide reads on a spy): that is part of tightening, not a reason to deny it. The failure it then causes (a \`TypeError\`, an \`undefined\` value, or a type-check error) does not replace the earlier assertion failure as the red. The next write may add what both need, the port method and the fake member, as one minimal green.
${IN_PROGRESS_TDD_RULE}
${GENERALISING_TDD_RULE}`

/**
 * Probity's `enforceTdd()` with {@link JS_TDD_ADDENDUM} appended, wrapped
 * as the JS preset wires it: a self-contradicting deny is retried, and a
 * judge that returns no verdict (spend limit, auth failure) is reported
 * as an infrastructure failure rather than a TDD rejection. Use this in
 * place of `withJudgeFailureDiagnostics(withContradictionRetry(enforceTdd()))`.
 */
export function enforceJsTdd(): Rule {
  return withJudgeFailureDiagnostics(
    withContradictionRetry(
      enforceTdd({ instructions: (defaults) => `${defaults}\n\n${JS_TDD_ADDENDUM}` }),
    ),
  )
}
