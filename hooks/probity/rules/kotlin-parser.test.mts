import assert from 'node:assert/strict'
import test from 'node:test'

import type { Rule } from '@nizos/probity'

import { withKotlinFastPath } from './kotlin.ts'
import { kotlinEditFacts } from './kotlin-edit-facts.ts'
import { isSafeToParseKotlin, loadKotlinAstGrep } from './kotlin-parser.ts'

// No test here hands an unsafe text to the real parser: past 1,024 open
// strings the grammar's scanner aborts the whole process.

test('more than 1,000 string templates is not safe to parse', () => {
  assert.equal(isSafeToParseKotlin(`val s = "${'${a}'.repeat(1000)}"`), true)
  assert.equal(isSafeToParseKotlin(`val s = "${'${a}'.repeat(1001)}"`), false)
  // The nested form that aborts the scanner, counted without parsing it.
  assert.equal(isSafeToParseKotlin(`val s = ${'"${'.repeat(1025)}1${'}"'.repeat(1025)}`), false)
})

test('comment openers times text length past the cost limit is not safe to parse', () => {
  // Unclosed openers cost about their number times the length of the text.
  const code = 'val x = listOf(1, 2, 3)\n'
  assert.equal(isSafeToParseKotlin(`${'/* '.repeat(2000)}\n${code.repeat(4500)}`), false)
  assert.equal(isSafeToParseKotlin(`${'/* '.repeat(200)}\n${code.repeat(4500)}`), true)
  // A large file full of closed KDoc comments is still parsed.
  const documented = Array.from({ length: 2000 }, (_, i) => `/** Returns ${i}. */\nfun value${i}(): Int = ${i}\n`).join('\n')
  assert.ok(documented.length > 80_000)
  assert.equal(isSafeToParseKotlin(documented), true)
  const facts = kotlinEditFacts(documented, documented.replace('Returns 7.', 'Returns seven.'))
  assert.equal(facts?.codeUnchanged, true)
})

test('the loaded parser refuses text that is not safe to parse', () => {
  const parser = loadKotlinAstGrep()
  assert.ok(parser)
  // Sequential templates: the guard refuses them before the real parser runs.
  assert.throws(() => parser.parse('kotlin', `val s = "${'${a}'.repeat(1001)}"`), /not safe to parse/)
  assert.equal(parser.parse('kotlin', 'val s = "${a}"').root().kind(), 'source_file')
})

const BEFORE = `import kotlin.test.Test

class ExampleTest {
  @Test
  fun existing() {
    check(true)
  }
}
`

function oneMoreTest(body: string): string {
  return BEFORE.replace('\n}\n', `\n  @Test\n  fun added() {\n    ${body}\n  }\n}\n`)
}

async function fastPathJudged(after: string): Promise<boolean> {
  let calls = 0
  const judge: Rule = async () => {
    calls++
    return { kind: 'violation', reason: 'judged' }
  }
  await withKotlinFastPath(judge)(
    { kind: 'write', path: '/project/src/commonTest/kotlin/ExampleTest.kt', content: after },
    { readFile: async () => ({ kind: 'present', content: BEFORE }) },
  )
  return calls === 1
}

test('the single-test fast path sends text that is not safe to parse to the judge', async () => {
  assert.equal(await fastPathJudged(oneMoreTest('check("x".isNotEmpty())')), false)
  assert.equal(await fastPathJudged(oneMoreTest(`check("${'${1}'.repeat(1001)}".isNotEmpty())`)), true)
})
