import assert from 'node:assert/strict'
import test from 'node:test'

import type { Rule } from '@nizos/probity'

import { withKotlinFastPath } from './kotlin.ts'
import { kotlinEditFacts } from './kotlin-edit-facts.ts'
import {
  guardKotlinParse,
  isSafeToParseKotlin,
  KOTLIN_PARSE_BUDGET_MS,
  KOTLIN_PARSE_CACHE_ENTRIES,
  loadKotlinAstGrep,
  resetKotlinAstGrep,
  type AstGrepModule,
} from './kotlin-parser.ts'

// No test here hands an unsafe text to the real parser: past 1,024 open
// strings the grammar's scanner aborts the whole process. A refusal by
// the guard is an error the loader throws before the grammar sees the
// text, so the tests that expect one never reach it.

const nested = (depth: number) => `val s = ${'"${'.repeat(depth)}1${'}"'.repeat(depth)}\n`
const code = (bytes: number) => {
  let text = ''
  for (let i = 0; text.length < bytes; i++) text += `fun g${i}(a: Int) = a + ${i}\n`
  return text
}

test('text holding more than 1,000 `${` is not safe to parse, nested or not', () => {
  assert.equal(isSafeToParseKotlin(nested(1000)), true)
  // Checked before anything deeper is handed to the loader, so a broken
  // limit fails here instead of aborting the test process.
  assert.equal(isSafeToParseKotlin(nested(1001)), false)
  for (const depth of [1025, 5000]) {
    assert.equal(isSafeToParseKotlin(nested(depth)), false, String(depth))
    assert.throws(() => loadKotlinAstGrep()!.parse('kotlin', nested(depth)), /not safe to parse/)
  }
  const sideBySide = (n: number) => `val s = "${'${a}'.repeat(n)}"\n`
  assert.equal(isSafeToParseKotlin(sideBySide(1000)), true)
  assert.equal(isSafeToParseKotlin(sideBySide(1001)), false)
  assert.equal(loadKotlinAstGrep()!.parse('kotlin', sideBySide(1000)).root().kind(), 'source_file')
})

test('strings the grammar leaves open without nesting are bounded by the count', () => {
  // A template with a syntax error leaves its string open for the
  // grammar, and an empty template stays open for it, so its stack can
  // grow past 1,024 while the strings never nest. Only the guard is
  // asked: the parser would abort.
  const leaked = `class Store {\n${Array.from({ length: 1025 }, (_, i) => `    val a${i} = "\${ ) }"`).join('\n')}\n}\n`
  assert.equal(isSafeToParseKotlin(leaked), false)
  const tower = `val v = ${'"${} f('.repeat(1100)}"a"${') }"'.repeat(1100)}\n`
  assert.equal(isSafeToParseKotlin(tower), false)
})

test('strings hidden behind a lenient character literal are counted', () => {
  // Inside a template, the grammar reads a too-long character literal as
  // code and opens every string in it; the scanner must not call that
  // one literal. Only the guard is asked: the parser would abort.
  const hidden = `val s = "\${ '${'"${'.repeat(1030)}1${'}"'.repeat(1030)}' }"\n`
  assert.equal(isSafeToParseKotlin(hidden), false)
  assert.equal(isSafeToParseKotlin(`val s = "\${ '${'"${'.repeat(10)}1${'}"'.repeat(10)}' }"\n`), true)
})

test('the fallback bounds comment openers times length at 25 million', () => {
  // Text the scanner can't follow (a multi-dollar string) falls back to
  // the counts; closed comments are cheap, so this only tests the bound.
  const base = 'val m = $$"a"\n'
  const fill = (length: number, openers: number) => {
    const comments = '/* x */\n'.repeat(openers)
    return base + comments + 'x'.repeat(length - base.length - comments.length)
  }
  assert.equal(isSafeToParseKotlin(fill(100_000, 250)), true)
  assert.equal(isSafeToParseKotlin(fill(100_000, 251)), false)
  assert.equal(isSafeToParseKotlin(fill(1_000_000, 25)), true)
  assert.equal(isSafeToParseKotlin(fill(1_000_000, 26)), false)
})

test('thousands of templates side by side are not safe to parse', () => {
  // They never nest, but the count is the only bound that does not
  // depend on how the grammar recovers from errors.
  const builders = Array.from({ length: 3000 }, (_, i) => `fun m${i}(a: String) = "row $i: \${a} and \${a.length}"`).join('\n')
  assert.equal(isSafeToParseKotlin(builders), false)
  assert.throws(() => loadKotlinAstGrep()!.parse('kotlin', builders), /not safe to parse/)
})

test('an unclosed block comment is not safe to parse, however short the file', () => {
  // Unclosed openers make parsing slow in proportion to the text after them.
  const unclosed = `package a\n\nval x = 1\n/* open\n${code(1000)}`
  assert.equal(isSafeToParseKotlin(unclosed), false)
  const started = performance.now()
  assert.throws(() => loadKotlinAstGrep()!.parse('kotlin', unclosed), /not safe to parse/)
  assert.ok(performance.now() - started < 100)
  assert.equal(isSafeToParseKotlin('val x = 1 /* shut */\nval s = "/* in a string"'), true)
})

test('a large file with a KDoc on every function is parsed, and a comment edit in it skips the judge', () => {
  const documented = Array.from({ length: 7000 }, (_, i) => `/** Returns ${i}. */\nfun value${i}(): Int = ${i}\n`).join('\n')
  assert.ok(documented.length > 300 * 1024)
  assert.equal(isSafeToParseKotlin(documented), true)
  const facts = kotlinEditFacts(documented, documented.replace('Returns 7.', 'Returns seven.'))
  assert.equal(facts?.codeUnchanged, true)
})

test('text the scanner cannot follow falls back to the count limits', () => {
  // A multi-dollar string: the scanner gives up, so the counts decide.
  const multiDollar = 'val s = $$"""a $$b"""\n'
  assert.equal(isSafeToParseKotlin(`${multiDollar}val t = "${'${a}'.repeat(10)}"\n`), true)
  assert.equal(isSafeToParseKotlin(`${multiDollar}val t = "${'${a}'.repeat(1001)}"\n`), false)
  assert.equal(isSafeToParseKotlin(`${multiDollar}${'/* x */\n'.repeat(3000)}${code(70_000)}`), false)
})

test('a raw string with a backslash before a quote falls back to the comment cost bound', () => {
  // There the grammar's string boundaries differ from the scanner's, so
  // the scanner's reading of which comments are closed can't be trusted.
  const desync = 'val a = """x\\"""\n'
  const comments = `${'/* x */\n'.repeat(3000)}${code(70_000)}`
  assert.equal(isSafeToParseKotlin(comments), true)
  assert.equal(isSafeToParseKotlin(`${desync}${comments}`), false)
  assert.equal(isSafeToParseKotlin(`${desync}val t = "\${a}"\n`), true)
})

const BEFORE = `import kotlin.test.Test

class ExampleTest {
  @Test
  fun existing() {
    check(true)
  }
}
`

function oneMoreTest(before: string, body: string): string {
  return before.replace('\n}\n', `\n  @Test\n  fun added() {\n    ${body}\n  }\n}\n`)
}

async function fastPath(before: string, after: string): Promise<{ judged: boolean; notes?: unknown }> {
  let calls = 0
  const judge: Rule = async () => {
    calls++
    return { kind: 'violation', reason: 'judged' }
  }
  const result = await withKotlinFastPath(judge)(
    { kind: 'write', path: '/project/src/commonTest/kotlin/ExampleTest.kt', content: after },
    { readFile: async () => ({ kind: 'present', content: before }) },
  )
  return { judged: calls === 1, notes: result.kind === 'pass' ? result.notes : undefined }
}

test('the single-test fast path passes a test file with 1,000 templates and judges one with more', async () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => `  private val row${i} = "row $i: \${1} \${2}"`).join('\n')
  const withRows = (n: number) => BEFORE.replace('class ExampleTest {\n', `class ExampleTest {\n${rows(n)}\n`)
  const passed = await fastPath(withRows(500), oneMoreTest(withRows(500), 'check(row1.isNotEmpty())'))
  assert.equal(passed.judged, false)
  assert.deepEqual(passed.notes, [{ kind: 'fast-path' }])
  assert.equal((await fastPath(withRows(501), oneMoreTest(withRows(501), 'check(row1.isNotEmpty())'))).judged, true)
})

test('the single-test fast path sends text that is not safe to parse to the judge, quickly', async () => {
  assert.equal((await fastPath(BEFORE, oneMoreTest(BEFORE, 'check(true)'))).judged, false)
  const deep = oneMoreTest(BEFORE, `check(${nested(1025).slice(8, -1)} == "1")`)
  // Asked first, so a broken guard fails here instead of aborting the process.
  assert.equal(isSafeToParseKotlin(deep), false)
  assert.equal((await fastPath(BEFORE, deep)).judged, true)
  // Unclosed comment openers after a statement, before a long file: this
  // took over ten seconds when the guard only counted openers.
  const slow = `${BEFORE}val pad = 1\n${'/* '.repeat(2000)}\n${code(90_000)}`
  const started = performance.now()
  assert.equal((await fastPath(slow, oneMoreTest(slow, 'check(true)'))).judged, true)
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`)
})

// A stand-in for the grammar's parse that counts its calls and, on a
// fake clock, takes `cost(code)` milliseconds per parse. No test below
// depends on how fast the real grammar is.
function standIn(cost: (code: string) => number = () => 1) {
  let now = 0
  const parsed: string[] = []
  const grammar: AstGrepModule['parse'] = (_language, code) => {
    parsed.push(code)
    now += cost(code)
    return { root: () => ({ kind: () => code }) as never }
  }
  return { grammar, parsed, clock: () => now }
}

test('the same text parsed twice reaches the grammar once and gets the same tree', () => {
  const { grammar, parsed, clock } = standIn()
  const parse = guardKotlinParse(grammar, { clock })
  const first = parse('kotlin', 'val a = 1\n')
  assert.equal(parse('kotlin', 'val a = 1\n'), first)
  assert.deepEqual(parsed, ['val a = 1\n'])
})

test('different texts each reach the grammar', () => {
  const { grammar, parsed, clock } = standIn()
  const parse = guardKotlinParse(grammar, { clock })
  const a = parse('kotlin', 'val a = 1\n')
  const b = parse('kotlin', 'val b = 2\n')
  assert.notEqual(a, b)
  assert.equal(b.root().kind(), 'val b = 2\n')
  assert.deepEqual(parsed, ['val a = 1\n', 'val b = 2\n'])
})

test('the same text in another language is parsed on its own', () => {
  const { grammar, parsed, clock } = standIn()
  const parse = guardKotlinParse(grammar, { clock })
  assert.notEqual(parse('kotlin', 'val a = 1\n'), parse('other', 'val a = 1\n'))
  assert.equal(parsed.length, 2)
})

test('a parse that runs over the budget and then throws still sets the budget', () => {
  let now = 0
  const parse = guardKotlinParse(
    (_language, code) => {
      now += KOTLIN_PARSE_BUDGET_MS + 1
      if (code === 'bad') throw new Error('grammar failed')
      return { root: () => ({ kind: () => code }) as never }
    },
    { clock: () => now },
  )
  assert.throws(() => parse('kotlin', 'bad'), /grammar failed/)
  assert.throws(() => parse('kotlin', 'bad'), /time budget/)
  assert.throws(() => parse('kotlin', 'val a = 1\n'), /time budget/)
  assert.equal(now, KOTLIN_PARSE_BUDGET_MS + 1)
})

test('the cache keeps the newest trees and drops the oldest first', () => {
  const { grammar, parsed, clock } = standIn()
  const parse = guardKotlinParse(grammar, { clock })
  const texts = Array.from({ length: KOTLIN_PARSE_CACHE_ENTRIES + 1 }, (_, i) => `val v${i} = ${i}\n`)
  for (const text of texts) parse('kotlin', text)
  // The second to the last are still kept.
  for (const text of texts.slice(1)) parse('kotlin', text)
  assert.equal(parsed.length, texts.length)
  // The first was dropped, so it is parsed again.
  parse('kotlin', texts[0]!)
  assert.equal(parsed.length, texts.length + 1)
})

test('after a parse over the budget, new text throws and the slow tree is still returned', () => {
  const slow = 'val slow = 1\n'
  const { grammar, parsed, clock } = standIn((code) => (code === slow ? KOTLIN_PARSE_BUDGET_MS + 1 : KOTLIN_PARSE_BUDGET_MS))
  const parse = guardKotlinParse(grammar, { clock })
  // A parse that takes the whole budget, and no more, is within it.
  parse('kotlin', 'val fast = 1\n')
  parse('kotlin', 'val next = 1\n')
  const tree = parse('kotlin', slow)
  assert.equal(parse('kotlin', slow), tree)
  assert.equal(parse('kotlin', 'val fast = 1\n').root().kind(), 'val fast = 1\n')
  assert.throws(() => parse('kotlin', 'val later = 1\n'), /time budget/)
  assert.deepEqual(parsed, ['val fast = 1\n', 'val next = 1\n', slow])
})

test('text that is not safe to parse throws before the cache or the budget is looked at', () => {
  const { grammar, parsed, clock } = standIn(() => KOTLIN_PARSE_BUDGET_MS + 1)
  const parse = guardKotlinParse(grammar, { clock })
  assert.throws(() => parse('kotlin', nested(1001)), /not safe to parse/)
  parse('kotlin', 'val a = 1\n')
  assert.throws(() => parse('kotlin', nested(1001)), /not safe to parse/)
  assert.deepEqual(parsed, ['val a = 1\n'])
})

test('the loader returns the same tree for the same text', () => {
  const text = `${BEFORE}\nval reused = 1\n`
  const parser = loadKotlinAstGrep()!
  assert.equal(parser.parse('kotlin', text), parser.parse('kotlin', text))
})

test('the single-test fast path sends a write to the judge when its first parse runs over the budget', async () => {
  const after = oneMoreTest(BEFORE, 'check(true)')
  try {
    // Each reading of the clock is a budget and a bit later than the last,
    // so the first parse runs over it.
    let now = 0
    resetKotlinAstGrep({ clock: () => (now += KOTLIN_PARSE_BUDGET_MS + 1) })
    let calls = 0
    const result = await withKotlinFastPath(async () => {
      calls++
      return { kind: 'pass' }
    })(
      { kind: 'write', path: '/project/src/commonTest/kotlin/ExampleTest.kt', content: after },
      { readFile: async () => ({ kind: 'present', content: BEFORE }) },
    )
    assert.equal(calls, 1)
    assert.deepEqual(result.kind === 'pass' ? result.notes : undefined, [{ kind: 'kotlin-fast-path-unavailable' }])
    assert.match(result.kind === 'pass' ? (result.reason ?? '') : '', /Kotlin fast path unavailable \(parsing failed\)/)
  } finally {
    resetKotlinAstGrep()
  }
  // With the real clock the same write gets the fast path.
  assert.deepEqual((await fastPath(BEFORE, after)).notes, [{ kind: 'fast-path' }])
})
