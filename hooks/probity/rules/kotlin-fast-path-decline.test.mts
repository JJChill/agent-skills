import assert from 'node:assert/strict'
import test from 'node:test'

import type { RuleResult } from '@nizos/probity'

import {
  KOTLIN_FAST_PATH_DECLINE_REASONS,
  KOTLIN_FAST_PATH_DECLINED_NOTE,
  withKotlinFastPath,
} from './kotlin.ts'
import { resetKotlinAstGrep } from './kotlin-parser.ts'

const TEST_PATH = '/project/src/test/kotlin/ExampleTest.kt'

const before = `import kotlin.test.Test

class ExampleTest {
  @Test
  fun existing() {
    check(true)
  }
}
`

const addedTest = `
  @Test
  fun added() {
    check(true)
  }
`

/** Inserts `text` before the class's closing brace. */
function insertInClass(source: string, text: string): string {
  return source.replace(/\n}\n$/, `\n${text}}\n`)
}

type Before = { kind: 'present'; content: string } | { kind: 'absent' } | { kind: 'unknown' }

function judgeSpy(result: RuleResult = { kind: 'pass' }) {
  let calls = 0
  return {
    calls: () => calls,
    rule: async () => {
      calls += 1
      return result
    },
  }
}

async function run(
  after: string,
  previous: Before | string = before,
  options: { path?: string; judge?: RuleResult } = {},
) {
  const judge = judgeSpy(options.judge)
  const file = typeof previous === 'string' ? { kind: 'present' as const, content: previous } : previous
  const result = await withKotlinFastPath(judge.rule)(
    { kind: 'write', path: options.path ?? TEST_PATH, content: after },
    { readFile: async () => file },
  )
  return { result, calls: judge.calls() }
}

function noteKinds(result: RuleResult): string[] | undefined {
  return result.kind === 'pass' ? result.notes?.map((note) => note.kind) : undefined
}

function declineNotes(result: RuleResult): string[] {
  return (noteKinds(result) ?? []).filter((kind) =>
    kind.startsWith(KOTLIN_FAST_PATH_DECLINED_NOTE),
  )
}

const disabledBefore = before
  .replace('import kotlin.test.Test', 'import kotlin.test.Ignore\nimport kotlin.test.Test')
  .replace('class ExampleTest {', '@Ignore\nclass ExampleTest {')

const helperBefore = insertInClass(before, '\n  fun helper() {\n    check(true)\n  }\n')

// One write per reason, each failing that check before any later one.
const DECLINES: { reason: string; after: string; previous?: Before | string }[] = [
  {
    reason: 'not-insert-only',
    after: insertInClass(before.replace('fun existing()', 'fun renamed()'), addedTest),
  },
  {
    reason: 'existing-test-changed',
    after: before.replace('    check(true)\n', '    check(true)\n    check(1 == 1)\n'),
  },
  {
    reason: 'no-new-test',
    after: insertInClass(before, '\n  private fun helper() = 1\n'),
  },
  {
    reason: 'several-new-tests',
    after: insertInClass(before, addedTest + addedTest.replace('added', 'another')),
  },
  {
    reason: 'duplicates-existing-test',
    after: insertInClass(before, '\n  @Test\n  fun existing() {\n    check(true)\n  }\n'),
  },
  {
    reason: 'new-test-outside-insertion',
    previous: helperBefore,
    after: helperBefore.replace('  fun helper()', '  @Test\n  fun helper()'),
  },
  {
    reason: 'disabling-control-added',
    after: insertInClass(before, addedTest.replace('  @Test', '  @Ignore\n  @Test')),
  },
  {
    reason: 'test-container-header-changed',
    after: before.replace(
      'class ExampleTest {',
      'class AddedTest {\n  @Test\n  fun added() {\n    check(true)\n  }\n}\n\n@Suppress("unused")\nclass ExampleTest {',
    ),
  },
  {
    reason: 'shadows-existing-test-identifier',
    after: insertInClass(before, `\n  private fun check(value: Boolean) = Unit\n${addedTest}`),
  },
  {
    reason: 'test-not-in-top-level-class',
    after: `${before}\n@Test\nfun added() {\n  check(true)\n}\n`,
  },
  {
    reason: 'test-class-disabled',
    previous: disabledBefore,
    after: insertInClass(disabledBefore, addedTest),
  },
  {
    reason: 'new-file-not-one-class',
    previous: { kind: 'absent' },
    after: `import kotlin.test.Test\n\nclass Helper\n\nclass NewTest {${addedTest}}\n`,
  },
  {
    reason: 'new-file-extra-functions',
    previous: { kind: 'absent' },
    after: `import kotlin.test.Test\n\nclass NewTest {${addedTest}\n  private fun helper() = 1\n}\n`,
  },
  {
    reason: 'new-test-class-extra-members',
    after: `${before}\nclass AddedTest {${addedTest}\n  private fun helper() = 1\n}\n`,
  },
  {
    // The inserted text ends with the `class ` that follows it, so the
    // first way to place it starts inside the new class's header.
    reason: 'new-class-placement-ambiguous',
    after: before.replace('class ExampleTest {', `class AddedTest {${addedTest}}\n\nclass ExampleTest {`),
  },
  {
    reason: 'insertion-has-other-code',
    after: insertInClass(before, `\n  private val expected = true\n${addedTest}`),
  },
]

for (const { reason, after, previous } of DECLINES) {
  test(`a declined single-test write is noted as ${reason}`, async () => {
    const { result, calls } = await run(after, previous)

    assert.equal(calls, 1)
    assert.equal(result.kind, 'pass')
    assert.deepEqual(noteKinds(result), [`${KOTLIN_FAST_PATH_DECLINED_NOTE}${reason}`])
  })
}

test('every exported decline reason is produced by a write above', () => {
  assert.deepEqual(
    [...KOTLIN_FAST_PATH_DECLINE_REASONS],
    DECLINES.map(({ reason }) => reason),
  )
})

test('the decline note kind is the prefix and a reason', () => {
  assert.equal(KOTLIN_FAST_PATH_DECLINED_NOTE, 'kotlin-fast-path-declined:')
  for (const reason of KOTLIN_FAST_PATH_DECLINE_REASONS) {
    assert.match(reason, /^[a-z]+(?:-[a-z]+)*$/)
  }
})

test('a write that takes the fast path carries no decline note', async () => {
  const { result, calls } = await run(insertInClass(before, addedTest))

  assert.equal(calls, 0)
  assert.deepEqual(noteKinds(result), ['fast-path'])
})

test('a new test file that takes the fast path carries no decline note', async () => {
  const { result, calls } = await run(
    `import kotlin.test.Test\n\nclass NewTest {${addedTest}}\n`,
    { kind: 'absent' },
  )

  assert.equal(calls, 0)
  assert.deepEqual(noteKinds(result), ['fast-path'])
})

test('a whole new test class added to an existing file takes the fast path', async () => {
  const { result, calls } = await run(`${before}\nclass AddedTest {${addedTest}}\n`)

  assert.equal(calls, 0)
  assert.deepEqual(noteKinds(result), ['fast-path'])
})

test('a new class with a helper, placed two ways, is noted for the helper', async () => {
  // At the end of the file this class is judged for its extra member,
  // so the placement is not what turned it away.
  const { result, calls } = await run(
    before.replace(
      'class ExampleTest {',
      `class AddedTest {${addedTest}\n  private fun helper() = 1\n}\n\nclass ExampleTest {`,
    ),
  )

  assert.equal(calls, 1)
  assert.deepEqual(noteKinds(result), [`${KOTLIN_FAST_PATH_DECLINED_NOTE}new-test-class-extra-members`])
})

test('a declined write the judge denies keeps the violation as it is', async () => {
  const violation = { kind: 'violation' as const, reason: 'No failing test was observed.' }
  const { result, calls } = await run(
    insertInClass(before, addedTest + addedTest.replace('added', 'another')),
    before,
    { judge: violation },
  )

  assert.equal(calls, 1)
  assert.equal(JSON.stringify(result), JSON.stringify(violation))
})

test('a production path or a non-Kotlin file gets no decline note', async () => {
  const twoTests = insertInClass(before, addedTest + addedTest.replace('added', 'another'))
  for (const path of [
    '/project/src/main/kotlin/Example.kt',
    '/project/src/test/kotlin/ExampleTest.java',
  ]) {
    const { result, calls } = await run(twoTests, before, { path })

    assert.equal(calls, 1)
    assert.deepEqual(result, { kind: 'pass' })
  }
})

test('the fast-path-unavailable cases carry no decline note', async () => {
  const after = insertInClass(before, addedTest + addedTest.replace('added', 'another'))

  const unknown = await run(after, { kind: 'unknown' })
  assert.deepEqual(noteKinds(unknown.result), ['kotlin-fast-path-unavailable'])
  assert.match(
    unknown.result.kind === 'pass' ? (unknown.result.reason ?? '') : '',
    /current file content unavailable/,
  )

  const judge = judgeSpy()
  const failing = await withKotlinFastPath(judge.rule, {
    patterns: [Symbol('invalid ast-grep pattern')],
  })({ kind: 'write', path: TEST_PATH, content: after }, { readFile: async () => ({ kind: 'present', content: before }) })
  assert.deepEqual(noteKinds(failing), ['kotlin-fast-path-unavailable'])
  assert.match(failing.kind === 'pass' ? (failing.reason ?? '') : '', /parsing failed/)
  assert.deepEqual(declineNotes(failing), [])
})

// In the presets `concurrentJudges` wraps the whole chain, so its
// `started-early` note comes after the decline note; here it stands in
// for any note the wrapped rule returns.
test('notes already on the judge pass are kept, with the decline note last', async () => {
  const { result } = await run(
    insertInClass(before, addedTest + addedTest.replace('added', 'another')),
    before,
    { judge: { kind: 'pass', reason: 'judged', notes: [{ kind: 'started-early' }, { kind: 'judge-own' }] } },
  )

  assert.deepEqual(result, {
    kind: 'pass',
    reason: 'judged',
    notes: [
      { kind: 'started-early' },
      { kind: 'judge-own' },
      { kind: `${KOTLIN_FAST_PATH_DECLINED_NOTE}several-new-tests` },
    ],
  })
})

test('naming a decline reason parses each text once', async () => {
  for (const { reason, after, previous } of [
    ...DECLINES,
    { reason: 'fast path', after: insertInClass(before, addedTest), previous: before },
  ]) {
    // Each real parse reads the clock twice; a cached tree reads it not at all.
    let reads = 0
    resetKotlinAstGrep({ clock: () => (reads += 1, 0) })
    try {
      await run(after, previous)
    } finally {
      resetKotlinAstGrep()
    }
    const file = previous ?? before
    const texts = new Set([after, typeof file === 'string' ? file : ''])
    if (reason !== 'not-insert-only') {
      assert.equal(reads / 2, texts.size, reason)
    } else {
      assert.equal(reads, 0, reason)
    }
  }
})
