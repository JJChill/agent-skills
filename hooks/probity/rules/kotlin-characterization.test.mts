import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Rule, RuleContext, RuleEntry, SessionEvent } from '@nizos/probity'

import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'

const presets = [
  [
    'KMP',
    kmpRuleEntries,
    '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt',
    '/repo/sdk/core/src/commonMain/kotlin/PathId.kt',
  ],
  [
    'classic Kotlin',
    kotlinRuleEntries,
    '/repo/app/src/test/kotlin/PathIdTest.kt',
    '/repo/app/src/main/kotlin/PathId.kt',
  ],
] as const

const EXISTING_TEST = `class PathIdTest {
    @Test
    fun \`accepts plain ids\`() {
        assertTrue(PathId.isValid("abc"))
    }
}
`

// Extends an existing test class with a second test — the case the
// Kotlin fast path cannot pass, so the unwrapped judge would be asked.
const MARKED_TEST = `class PathIdTest {
    @Test
    fun \`accepts plain ids\`() {
        assertTrue(PathId.isValid("abc"))
    }

    // probity: characterization
    @Test
    fun \`rejects ids containing slashes\`() {
        assertFalse(PathId.isValid("a/b"))
        assertFalse(PathId.isValid("a\\\\b"))
    }
}
`

const RESOLVED_TEST = MARKED_TEST.replace('    // probity: characterization\n', '')

// Adds an assertion to an existing test — never a fast-path pass, so
// the judge (and its denial) is reached.
const EXTENDED_TEST = EXISTING_TEST.replace(
  '        assertTrue(PathId.isValid("abc"))\n',
  '        assertTrue(PathId.isValid("abc"))\n        assertFalse(PathId.isValid("a/b"))\n',
)

function tddRule(entries: RuleEntry[], preset: string): Rule {
  for (const entry of entries) {
    if (typeof entry === 'function') continue
    const rule = entry.rules.find((candidate) => candidate.name.includes('enforceTdd'))
    if (rule) return rule
  }
  assert.fail(`${preset} preset should expose a TDD rule`)
}

function commitGate(entries: RuleEntry[]): Rule {
  const gate = entries.find(
    (entry): entry is Rule =>
      typeof entry === 'function' && entry.name === 'enforceCharacterizationResolution',
  )
  assert.ok(gate, 'preset should include enforceCharacterizationResolution')
  return gate
}

function context(
  before: string,
  history: SessionEvent[] = [],
  verdict: { kind: 'pass' | 'violation'; reason: string } = { kind: 'pass', reason: '' },
) {
  let judged = 0
  const ctx: RuleContext = {
    readFile: async () => ({ kind: 'present', content: before }),
    rawHistory: async () => [],
    history: async () => history,
    agent: {
      reason: async () => {
        judged++
        return verdict
      },
    },
  }
  return { ctx, judgeCalls: () => judged }
}

for (const [preset, factory, testPath, productionPath] of presets) {
  const rule = tddRule(factory('/repo'), preset)

  test(`${preset}: a marked characterization test passes without the judge`, async () => {
    const { ctx, judgeCalls } = context(EXISTING_TEST, [], {
      kind: 'violation',
      reason: 'The new test must be observed failing first.',
    })
    const marked = EXTENDED_TEST.replace('    @Test', '    // probity: characterization\n    @Test')
    const result = await rule({ kind: 'write', path: testPath, content: marked }, ctx)
    assert.equal(result.kind, 'pass')
    assert.deepEqual(result.notes, [{ kind: 'characterization' }])
    assert.equal(judgeCalls(), 0)
  })

  test(`${preset}: the marker does nothing in production source`, async () => {
    const { ctx, judgeCalls } = context('object PathId', [], {
      kind: 'violation',
      reason: 'No failing test drives this.',
    })
    const result = await rule(
      {
        kind: 'write',
        path: productionPath,
        content: '// probity: characterization\nobject PathId { fun isValid(id: String) = true }',
      },
      ctx,
    )
    assert.equal(result.kind, 'violation')
    assert.equal(judgeCalls(), 1)
  })

  test(`${preset}: an unmarked test denied for lacking a red names the marker`, async () => {
    const { ctx } = context(EXISTING_TEST, [], {
      kind: 'violation',
      reason:
        'This test asserts new unimplemented behavior; it must be observed failing first.',
    })
    const result = await rule({ kind: 'write', path: testPath, content: EXTENDED_TEST }, ctx)
    assert.equal(result.kind, 'violation')
    assert.match(result.reason ?? '', /probity: characterization/)
    assert.match(result.reason ?? '', /Do not break production to manufacture a red/)
  })

  test(`${preset}: unrelated test denials carry no characterization note`, async () => {
    const { ctx } = context(EXISTING_TEST, [], {
      kind: 'violation',
      reason: 'Adds three tests in one write; add one at a time.',
    })
    const result = await rule({ kind: 'write', path: testPath, content: EXTENDED_TEST }, ctx)
    assert.equal(result.kind, 'violation')
    assert.doesNotMatch(result.reason ?? '', /probity: characterization/)
  })

  test(`${preset}: removing the marker needs a recorded failure of that backticked test`, async () => {
    const unrelatedFailure: SessionEvent = {
      kind: 'command',
      command: './gradlew test',
      output: 'PathIdTest > rejects blank ids() FAILED',
    }
    const denied = await rule(
      { kind: 'write', path: testPath, content: RESOLVED_TEST },
      context(MARKED_TEST, [unrelatedFailure]).ctx,
    )
    assert.equal(denied.kind, 'violation')
    assert.match(denied.reason ?? '', /rejects ids containing slashes/)

    const proof: SessionEvent = {
      kind: 'command',
      command: './gradlew test',
      output: 'PathIdTest > rejects ids containing slashes() FAILED\n  AssertionError',
    }
    const allowed = await rule(
      { kind: 'write', path: testPath, content: RESOLVED_TEST },
      context(MARKED_TEST, [proof]).ctx,
    )
    assert.equal(allowed.kind, 'pass')
  })

  test(`${preset}: commits are blocked while a marker is on disk`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'probity-characterization-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, 'app/src/test/kotlin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'PathIdTest.kt'), MARKED_TEST)
    const gate = commitGate(factory(root))
    const blocked = await gate({ kind: 'command', command: 'git commit -m "test"' })
    assert.equal(blocked.kind, 'violation')
    assert.match(blocked.reason ?? '', /PathIdTest\.kt/)

    writeFileSync(join(dir, 'PathIdTest.kt'), RESOLVED_TEST)
    const open = await gate({ kind: 'command', command: 'git commit -m "test"' })
    assert.equal(open.kind, 'pass')
  })
}

// The marker sits inside the test's body, so no test function follows it.
const MISPLACED_MARKER = RESOLVED_TEST.replace('slashes`() {\n', 'slashes`() {\n        // probity: characterization\n')

test('a file with a marker inside a test body can still be edited, and the marker moved above its test (#386)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const write = (content: string) => rule({ kind: 'write', path, content }, context(MISPLACED_MARKER).ctx)
  assert.equal((await write(MARKED_TEST)).kind, 'pass')
  assert.equal((await write(`import kotlin.test.Test\n\n${MISPLACED_MARKER}`)).kind, 'pass')
  // Taking it out altogether still needs the proof it can't be tied to.
  assert.equal((await write(RESOLVED_TEST)).kind, 'violation')
})

test('a write that adds a marker inside a test body is refused, saying where it goes (#386)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const result = await rule({ kind: 'write', path, content: MISPLACED_MARKER }, context(EXISTING_TEST).ctx)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /directly above the test/)
})

test('a marker declares the test that only comments and annotations separate it from (#386)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const MARK = '// probity: characterization\n'
  const cases: [name: string, content: string, kind: string][] = [
    ['above a multi-line annotation', `${MARK}@ParameterizedTest\n@CsvSource(\n  "a, (1",\n  "b, 2",\n  "c, 3",\n  "d, 4",\n)\nfun \`a\`(x: String) {}\n`, 'pass'],
    ['above a long KDoc', `${MARK}/**\n * 1\n * 2\n * 3\n * 4\n * 5\n */\n@Test\ninternal suspend fun a() {}\n`, 'pass'],
    ['inside a KDoc', `/**\n * probity: characterization\n * more\n */\n@Test fun a() {}\n`, 'pass'],
    ['above a conditional block', `${MARK}#if os(iOS)\n@Test\nfunc a() {}\n#endif\n`, 'pass'],
    ['on the function line',`@Test\nfun a() { // probity: characterization\n}\n`, 'pass'],
    ['above an annotation after a modifier', `${MARK}@Test internal @Suppress("x") fun a() {}\n`, 'pass'],
    ['above a raw string that ends in four quotes', `${MARK}@Json("""he said "(x"""")\nfun a() {}\n`, 'pass'],
    ['in a body, with another test right after', `@Test\nfun a() {\n  ${MARK}}\n@Test\nfun b() {}\n`, 'violation'],
    ['in a body, above an object with a method', `@Test\nfun a() {\n  ${MARK}  val p = object : P {\n    override fun get() = 1\n  }\n}\n`, 'violation'],
  ]
  for (const [name, content, kind] of cases) {
    const result = await rule({ kind: 'write', path, content }, context('').ctx)
    assert.equal(result.kind, kind, `${name}: ${result.reason}`)
  }
})

test('a marker directly above its test is accepted in every shape the languages allow (#391)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const MARK = '// probity: characterization\n'
  const contents = [
    `${MARK}@[Test Ignore]\nfun a() {}\n`,
    `${MARK}@[Test Tag("]")]\nfun a() {}\n`,
    `${MARK}@Foo<Bar>("x")\nfun a() {}\n`,
    `${MARK}@Foo<Map<A, B>>("x")\nfun a() {}\n`,
    `${MARK}@Test\ninternal /* why */ suspend fun a() {}\n`,
    `${MARK}/* a /* nested */ comment */\n@Test\nfun a() {}\n`,
    `${MARK}@Tag("\${names["(x"]}")\nfun a() {}\n`,
    `${MARK}@Test\nfun <T> a() {}\n`,
    `${MARK}@Test\nfun <T : Comparable<T>> a() {}\n`,
    `${MARK}@available (iOS 17, *)\n@Test\nfunc a() {}\n`,
    `${MARK}@Test("\\(name("(x"))")\nfunc a() {}\n`,
    `${MARK}@Test(#"a"(b"#)\nfunc a() {}\n`,
    `/**\n * See https://example.test/x probity: characterization\n */\n@Test\nfun a() {}\n`,
  ]
  const refused: string[] = []
  for (const content of contents) {
    const result = await rule({ kind: 'write', path, content }, context('').ctx)
    if (result.kind !== 'pass') refused.push(content)
  }
  assert.deepEqual(refused, [])
})

test('a test name with letters outside ASCII is read whole (#391)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  for (const name of ['größe', 'été', '名前を拒否する']) {
    const test = `@Test\nfun ${name}() {}\n`
    const remove = (red: string) => {
      const history: SessionEvent[] = [{ kind: 'command', command: './gradlew jvmTest', output: `T[jvm] > ${red}[jvm] FAILED` }]
      return rule({ kind: 'write', path, content: test }, context(`// probity: characterization\n${test}`, history).ctx)
    }
    assert.equal((await remove(name)).kind, 'pass', name)
    const other = await remove(`${name.slice(0, 2)}x`)
    assert.equal(other.kind, 'violation', name)
    assert.ok(other.reason?.includes(`(${name})`), other.reason)
  }
})

test('an annotation with an unclosed string is read in time that grows with its length (#386)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const content = `// probity: characterization\n@A(${'"\\'.repeat(50_000)}`
  const started = performance.now()
  await rule({ kind: 'write', path, content }, context('').ctx)
  assert.ok(performance.now() - started < 2000, 'took over 2 seconds')
})

test('a function type in the type parameters is not taken for the test name (#391)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  for (const parameters of ['<T : Comparable<T>>', '<T : () -> Unit>', '<T : List<() -> Unit>>']) {
    const test = `@Test\nfun ${parameters} keepsOrder() {}\n`
    const result = await rule({ kind: 'write', path, content: test }, context(`// probity: characterization\n${test}`).ctx)
    assert.match(result.reason ?? '', /failing \(keepsOrder\)/, parameters)
  }
})

test('only modifiers may stand before a comment between a marker and its test (#391)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const MARK = '// probity: characterization\n'
  const kind = async (content: string) => (await rule({ kind: 'write', path, content }, context('').ctx)).kind
  assert.deepEqual(
    {
      'several modifiers': await kind(`${MARK}@Test\npublic suspend /* why */ fun a() {}\n`),
      'an expression body': await kind(`@Test\nfun a() =\n  ${MARK}  value // why\n\nfun b() {}\n`),
    },
    { 'several modifiers': 'pass', 'an expression body': 'violation' },
  )
})

test('unclosed brackets and strings are read in time that grows with the length (#391)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const MARK = '// probity: characterization\n'
  const slow: string[] = []
  for (const piece of ['fun <', '@A<', '"${', '"\\(', '#"', '/*', '"${"', '[', '#', '/* /* */', '/* probity: characterization /* */\n']) {
    for (const start of [MARK, `${MARK}@A(`]) {
      const started = performance.now()
      await rule({ kind: 'write', path, content: start + piece.repeat(40_000 / piece.length) }, context('').ctx)
      if (performance.now() - started > 500) slow.push(start.slice(MARK.length) + piece)
    }
  }
  assert.deepEqual(slow, [])
})

test('a misplaced marker can go once its own test is marked, and only its own (#386)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const MARK = '// probity: characterization\n'
  const write = async (before: string, content: string, history: SessionEvent[] = []) =>
    (await rule({ kind: 'write', path, content }, context(before, history).ctx)).kind
  const file = (aboveA: string, inA: string, aboveB: string) =>
    `${aboveA}@Test\nfun a() {\n${inA}}\n\n${aboveB}@Test\nfun b() {\n}\n`
  const red: SessionEvent = { kind: 'command', command: './gradlew jvmTest', output: 'T[jvm] > a[jvm] FAILED' }

  assert.equal(await write(file('', MARK, ''), file(MARK, MARK, '')), 'pass', 'marks the test, leaving the other')
  assert.equal(await write(file(MARK, MARK, ''), file(MARK, '', '')), 'pass', 'then drops the other')
  assert.equal(await write(file(MARK, MARK, ''), file('', '', ''), [red]), 'pass', 'both go with the proof')
  assert.equal(await write(file(MARK, MARK, ''), file('', '', '')), 'violation', 'and not without it')
  assert.equal(await write(file('', MARK, MARK), file('', '', MARK)), 'violation', "another test's marker doesn't cover it")
})

test('dropping a misplaced marker is not a move when the marked test is new in the same write (#386)', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const path = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const content = `${RESOLVED_TEST}\n// probity: characterization\n@Test\nfun added() {}\n`
  const result = await rule({ kind: 'write', path, content }, context(MISPLACED_MARKER).ctx)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /could not be tied to a test function/)
})

test('a judge infrastructure failure on a test write gets no characterization note', async () => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const { ctx } = context(EXISTING_TEST, [], {
    kind: 'violation',
    reason: "could not parse verdict from validator output: You've hit your org's monthly spend limit",
  })
  const result = await rule(
    {
      kind: 'write',
      path: '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt',
      content: EXTENDED_TEST,
    },
    ctx,
  )
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /NOT judged/)
  assert.doesNotMatch(result.reason ?? '', /Do not break production to manufacture a red/)
})

test('marker removal accepts a KMP jvmTest failure line and a persisted full output', async (t) => {
  const rule = tddRule(kmpRuleEntries('/repo'), 'KMP')
  const testPath = '/repo/sdk/core/src/commonTest/kotlin/PathIdTest.kt'
  const kmpLine: SessionEvent = {
    kind: 'command',
    command: './gradlew :sdk:core:jvmTest',
    output: 'PathIdTest[jvm] > rejects ids containing slashes[jvm] FAILED\n    AssertionError',
  }
  const direct = await rule(
    { kind: 'write', path: testPath, content: RESOLVED_TEST },
    context(MARKED_TEST, [kmpLine]).ctx,
  )
  assert.equal(direct.kind, 'pass', direct.reason)

  // Claude Code keeps a 2KB preview in the transcript; the FAILED line
  // is only in the saved full output.
  const dir = mkdtempSync(join(tmpdir(), 'probity-persisted-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'tool-results'))
  const saved = join(dir, 'tool-results', 'b1x2.txt')
  writeFileSync(saved, `${'> Task :sdk:core:compileKotlinJvm\n'.repeat(200)}${kmpLine.output}\n`)
  const preview: SessionEvent = {
    kind: 'command',
    command: './gradlew :sdk:core:jvmTest',
    output: `<persisted-output>\nOutput too large (31.2KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\n> Task :sdk:core:compileKotlinJvm\n...\n</persisted-output>`,
  }
  const viaSaved = await rule(
    { kind: 'write', path: testPath, content: RESOLVED_TEST },
    context(MARKED_TEST, [preview]).ctx,
  )
  assert.equal(viaSaved.kind, 'pass', viaSaved.reason)
})
