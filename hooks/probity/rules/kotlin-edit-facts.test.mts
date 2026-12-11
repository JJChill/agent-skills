import assert from 'node:assert/strict'
import test from 'node:test'

import type { Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import { withMechanicalEditFastPath } from './kotlin.ts'
import { kotlinEditFacts } from './kotlin-edit-facts.ts'
import type { AstGrepModule, AstGrepNode } from './kotlin-parser.ts'
import { isSafeToParseKotlin } from './kotlin-parser.ts'

const PRODUCTION = '/repo/app/src/main/kotlin/com/example/Store.kt'
const KMP_PRODUCTION = '/repo/sdk/core/src/commonMain/kotlin/com/example/Store.kt'
const TEST = '/repo/app/src/test/kotlin/com/example/StoreTest.kt'

const STORE = `package com.example

import kotlin.math.max

/**
 * Keeps items in memory.
 */
class Store(private val items: MutableList<String> = mutableListOf()) {
    // How many items it holds.
    fun size(): Int = items.size

    fun add(item: String) {
        items.add(item)
        println("added $item")
    }

    fun largest(a: Int, b: Int): Int = max(a, b)
}
`

const STORE_TEST = `package com.example

import kotlin.test.Test
import kotlin.test.assertEquals

class StoreTest {
    @Test
    fun counts() {
        val store = Store()
        store.add("a")
        assertEquals(1, store.size())
        assertEquals(2, store.largest(1, 2))
    }
}
`

/** A wrapped rule that fails the test if it is ever asked. */
function judgeMustNotRun(): Rule {
  return async () => assert.fail('the judge was asked about a mechanical write')
}

/** A wrapped rule that records that it was asked. */
function judgeSpy() {
  let calls = 0
  return {
    calls: () => calls,
    rule: (async () => {
      calls++
      return { kind: 'violation', reason: 'judged' }
    }) as Rule,
  }
}

function readsAs(before: { kind: 'present'; content: string } | { kind: 'absent' } | { kind: 'unknown' }): RuleContext {
  return { readFile: async () => before }
}

async function skipped(path: string, before: string, after: string): Promise<RuleResult> {
  const rule = withMechanicalEditFastPath(judgeMustNotRun())
  return rule({ kind: 'write', path, content: after }, readsAs({ kind: 'present', content: before }))
}

async function judged(path: string, before: string, after: string): Promise<boolean> {
  const spy = judgeSpy()
  const rule = withMechanicalEditFastPath(spy.rule)
  await rule({ kind: 'write', path, content: after }, readsAs({ kind: 'present', content: before }))
  return spy.calls() === 1
}

function assertMechanicalPass(result: RuleResult, message?: string): void {
  assert.equal(result.kind, 'pass', message)
  assert.deepEqual(result.kind === 'pass' ? result.notes : undefined, [{ kind: 'mechanical-edit' }], message)
}

test('an unchanged file passes without the judge', async () => {
  assertMechanicalPass(await skipped(PRODUCTION, STORE, STORE))
})

test('comment-only edits pass without the judge', async () => {
  const cases = {
    'a KDoc edit': STORE.replace('Keeps items in memory.', 'Keeps items in memory, in the order added.'),
    'a line comment turned into a block comment': STORE.replace(
      '// How many items it holds.',
      '/* How many items it holds. */',
    ),
    'a new comment line': STORE.replace('    fun add(', '    // Adds one.\n    fun add('),
    'a removed comment': STORE.replace('    // How many items it holds.\n', ''),
  }
  for (const [name, after] of Object.entries(cases)) {
    assertMechanicalPass(await skipped(PRODUCTION, STORE, after), name)
  }
})

test('whitespace-only edits pass without the judge', async () => {
  const reindented = STORE.replace(/^ {4}/gm, '\t')
  const trailing = STORE.replace(/\n/g, '   \n')
  assertMechanicalPass(await skipped(PRODUCTION, STORE, reindented))
  assertMechanicalPass(await skipped(PRODUCTION, trailing, STORE))
})

test('comment and whitespace edits in a test file pass too', async () => {
  const after = STORE_TEST.replace('    @Test', '    // The happy path.\n    @Test').replace(/^ {4}/gm, '  ')
  assertMechanicalPass(await skipped(TEST, STORE_TEST, after))
})

test('a lone carriage return is judged, since Kotlin reads it as a line break', async () => {
  // The grammar runs a line comment past a lone CR; the compiler ends
  // the comment there and reads the rest of the line as code.
  const hidden = STORE.replace('    // How many items it holds.', '    // How many items it holds.\rfun leak() = 1')
  assert.equal(await judged(PRODUCTION, STORE, hidden), true)
  const testHidden = STORE_TEST.replace('        val store = Store()', '        // arrange\rreturn\n        val store = Store()')
  assert.equal(await judged(TEST, STORE_TEST, testHidden), true)
  const split = STORE.replace('max(a, b)', 'max(a, b) - 1')
  assert.equal(await judged(PRODUCTION, split, split.replace(' - 1', '\r- 1')), true)
})

test('a file with CRLF line endings throughout still passes a comment edit', async () => {
  const crlf = STORE.replace(/\n/g, '\r\n')
  assertMechanicalPass(await skipped(PRODUCTION, crlf, crlf.replace('Keeps items', 'Holds items')))
  assertMechanicalPass(await skipped(PRODUCTION, STORE, crlf))
})

test('tokens the grammar keeps out of the tree are still compared', async () => {
  // The `?` of a nullable type, a semicolon and an unsigned suffix are
  // in no visible node; dropping one changes behaviour.
  const body = (line: string) => STORE.replace('        println("added $item")', line)
  const pairs: [string, string][] = [
    ['        val t = item as String?', '        val t = item as String'],
    ['        val t = if (item is String? ) 1 else 2', '        val t = if (item is String ) 1 else 2'],
    ['        val t = when (item) {\n            is String? -> 1\n            else -> 2\n        }', '        val t = when (item) {\n            is String -> 1\n            else -> 2\n        }'],
    ['        val t: String? = item', '        val t: String = item'],
    ['        val t = 1u', '        val t = 1'],
    ['        val t = 1u', '        val t = 1uL'],
    ['        val t = items.size; -1', '        val t = items.size -1'],
    ['        val t = items.size - 1', '        val t = items.size; - 1'],
  ]
  for (const [before, after] of pairs) {
    const facts = kotlinEditFacts(body(before), body(after))
    assert.ok(facts, before)
    assert.equal(facts.codeUnchanged, false, `${before} | ${after}`)
    assert.equal(await judged(PRODUCTION, body(before), body(after)), true, before)
  }
  const nullable = STORE.replace('fun size(): Int', 'fun size(): Int?')
  assert.equal(await judged(PRODUCTION, nullable, STORE), true)
})

test('a line break inside a block comment is not a statement end', async () => {
  // Kotlin ignores comments when it looks for line breaks, so these two
  // read differently: one subtraction, against a value and a negation.
  const body = (line: string) => STORE.replace('fun largest(a: Int, b: Int): Int = max(a, b)', line)
  const inComment = body('fun largest(a: Int, b: Int): Int {\n        val x = a /*\n        */ - b\n        return x\n    }')
  const broken = body('fun largest(a: Int, b: Int): Int {\n        val x = a\n        - b\n        return x\n    }')
  assert.equal(await judged(PRODUCTION, inComment, broken), true)
  assert.equal(await judged(PRODUCTION, broken, inComment), true)
  // A call and its lambda: a comment with a line break in it is not a
  // line break, so only a real one is judged.
  const lambda = STORE.replace('        items.add(item)', '        items.forEach /* each */ { println(it) }')
  assertMechanicalPass(await skipped(PRODUCTION, lambda, lambda.replace('/* each */', '/* each\n         one */')))
  assert.equal(await judged(PRODUCTION, lambda, lambda.replace(' /* each */ {', '\n        { ')), true)
})

test('a nested block comment is one comment', async () => {
  const before = STORE.replace('    // How many items it holds.', '    /* How many /* nested */ items */')
  const edited = before.replace('/* nested */', '/* still nested */')
  assertMechanicalPass(await skipped(PRODUCTION, before, edited))
  // Closing the outer comment early would turn its tail into code.
  const opened = before.replace('/* nested */ items */', '*/ items */')
  assert.equal(await judged(PRODUCTION, before, opened), true)
})

test('comment markers inside literals are code, so changing them is judged', async () => {
  const withLiterals = STORE.replace(
    '        println("added $item")',
    '        println("added $item // to the list")\n' +
      '        val raw = """keep /* this */ text"""\n' +
      '        val tag = "tag: ${"// not a comment" + item}"',
  )
  for (const after of [
    withLiterals.replace('// to the list', '// to the end'),
    withLiterals.replace('/* this */', '/* that */'),
    withLiterals.replace('// not a comment', '// changed'),
  ]) {
    // Read cleanly, and read as a code change, not as an unparsable file.
    const facts = kotlinEditFacts(withLiterals, after)
    assert.ok(facts)
    assert.equal(facts.codeUnchanged, false)
    assert.equal(await judged(PRODUCTION, withLiterals, after), true)
  }
})

test('a raw string with a backslash before a quote or dollar sign is judged', async () => {
  // Raw strings have no escapes in Kotlin, but the grammar reads one, so
  // the two disagree on where the string ends and on what is a comment.
  const before = 'package com.example\n\nval a = """x\\"""\nval b = """ /* note */ + """ // """\n'
  const after = before.replace('/* note */', '/* ${System.exit(1)} */')
  assert.equal(kotlinEditFacts(before, after), null)
  assert.equal(await judged(PRODUCTION, before, after), true)
  const dollar = 'package com.example\n\nval a = """x\\$"""\n'
  assert.equal(kotlinEditFacts(dollar, dollar), null)
})

test('a comment edit in a file with ordinary character literals skips the judge', async () => {
  const chars = STORE.replace('println("added $item")', "println(\"added $item\" + '.' + '\\n' + '\\u00e9' + '\\'')")
  assertMechanicalPass(await skipped(PRODUCTION, chars, chars.replace('Keeps items', 'Holds items')))
})

test('a changed character literal or string delimiter is judged', async () => {
  // The parser keeps neither a character's value nor a string's quotes
  // as separate tokens, so literals must be compared whole.
  const before = STORE.replace('println("added $item")', "println(\"added $item\" + '.')")
  assert.equal(await judged(PRODUCTION, before, before.replace("'.'", "'!'")), true)
  assert.equal(await judged(PRODUCTION, before, before.replace('"added $item"', '"""added $item"""')), true)
})

test('whitespace inside a string literal is code', async () => {
  const before = STORE.replace('"added $item"', '"""\n            added $item\n        """')
  const reindented = before.replace('            added', '        added')
  assert.equal(await judged(PRODUCTION, before, reindented), true)
})

test('joining two lines is judged, since Kotlin ends statements at line breaks', async () => {
  const before = STORE.replace('fun size(): Int = items.size', 'fun size(): Int = items\n        .size')
  assert.equal(await judged(PRODUCTION, before, STORE), true)
})

test('a token changed in place is judged', async () => {
  const body = (expression: string) =>
    STORE.replace('fun largest(a: Int, b: Int): Int = max(a, b)', `fun largest(a: Int, b: Int): Any? = ${expression}`)
  const pairs: [string, string][] = [
    ['a + b', 'a - b'],
    ['a > 0 && b > 0', 'a > 0 || b > 0'],
    ['(a as Any) as Int', '(a as Any) as? Int'],
    ['max(a, 0)', 'max(a, 1)'],
    ['a == b', 'a != b'],
    ['(a as Any) is Int', '(a as Any) !is Int'],
    ['a.coerceAtLeast(b)', 'b.coerceAtLeast(a)'],
  ]
  for (const [before, after] of pairs) {
    assert.equal(await judged(PRODUCTION, body(before), body(after)), true, `${before} | ${after}`)
  }
})

// The two parse guards, driven by a stand-in parser. No hand-written
// input made this grammar version produce either shape (one file in a
// consuming project did produce a zero-width token), and a later
// version might produce both.
function node(kind: string, text: string, start: number, children: AstGrepNode[] = []): AstGrepNode {
  return {
    kind: () => kind,
    text: () => text,
    range: () => ({ start: { index: start }, end: { index: start + text.length } }),
    children: () => children,
    ancestors: () => [],
    findAll: () => [],
  }
}

function standIn(children: (src: string) => AstGrepNode[]): AstGrepModule {
  return {
    registerDynamicLanguage: () => {},
    parse: (_lang, src) => ({ root: () => node('source_file', src, 0, children(src)) }),
  }
}

test('a comment node that is not a well-formed comment makes the facts unusable', () => {
  const parser = standIn((src) => [node('simple_identifier', 'x', 0), node('multiline_comment', src.slice(2), 2)])
  assert.equal(kotlinEditFacts('x /* open', 'x /* open', parser), null)
  const closed = standIn((src) => [node('simple_identifier', 'x', 0), node('multiline_comment', src.slice(2), 2)])
  assert.ok(kotlinEditFacts('x /* shut */', 'x /* shut */', closed))
})

test('a zero-width token makes the facts unusable', () => {
  const parser = standIn(() => [node('simple_identifier', 'x', 0), node(')', '', 1)])
  assert.equal(kotlinEditFacts('x', 'x', parser), null)
})

// Two independent readings must agree. A stand-in that reads every file
// the same way plays a reading with a bug in it.
const blindParser = standIn((src) => [
  { ...node('string_literal', 'same', 0), range: () => ({ start: { index: 0 }, end: { index: src.length } }) },
])
const blindScanner = () => 'same'

test('the lexical scanner alone stops a pass the tree wrongly allows', () => {
  const changed = STORE.replace('items.size', 'items.size + 1')
  assert.equal(kotlinEditFacts(STORE, changed, blindParser)?.codeUnchanged, false)
  const rebound = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.fakes.println\n')
  assert.equal(kotlinEditFacts(STORE, rebound, blindParser)?.importChangeIsInert, false)
  // Both readings blind: the stand-ins really do say "unchanged".
  assert.equal(kotlinEditFacts(STORE, changed, blindParser, blindScanner)?.codeUnchanged, true)
})

test('the tree alone stops a pass the lexical scanner wrongly allows', () => {
  const changed = STORE.replace('items.size', 'items.size + 1')
  assert.equal(kotlinEditFacts(STORE, changed, undefined, blindScanner)?.codeUnchanged, false)
  const rebound = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.fakes.println\n')
  assert.equal(kotlinEditFacts(STORE, rebound, undefined, blindScanner)?.importChangeIsInert, false)
})

test('a file the lexical scanner does not understand reaches the judge', async () => {
  assert.equal(kotlinEditFacts(STORE, STORE, undefined, () => null), null)
  // A multi-dollar string, which the scanner gives up on.
  const multiDollar = STORE.replace('"added $item"', '$$"added $$item"')
  assert.equal(await judged(PRODUCTION, multiDollar, multiDollar.replace('Keeps items', 'Holds items')), true)
})

test('a code line added beside a comment change is judged', async () => {
  const after = STORE.replace('Keeps items in memory.', 'Keeps items.').replace(
    '        items.add(item)',
    '        items.add(item)\n        items.add(item)',
  )
  assert.equal(await judged(PRODUCTION, STORE, after), true)
})

test('deleting code is judged, in production and test code alike', async () => {
  // A deletion can regroup the code that is left (an `else` line gone,
  // a continuation joined to another statement), so the judge decides.
  const deleted = STORE.replace('        println("added $item")\n', '')
  for (const path of [PRODUCTION, KMP_PRODUCTION, TEST, '/repo/core/testing/src/main/kotlin/Store.kt']) {
    assert.equal(await judged(path, STORE, deleted), true, path)
  }
  const withoutFunction = STORE.replace('\n    fun largest(a: Int, b: Int): Int = max(a, b)\n', '\n')
  assert.equal(await judged(PRODUCTION, STORE, withoutFunction), true)
  const withoutAssertion = STORE_TEST.replace('        assertEquals(2, store.largest(1, 2))\n', '')
  assert.equal(await judged(TEST, STORE_TEST, withoutAssertion), true)
  const withoutElse = STORE.replace(
    '        items.add(item)\n',
    '        if (item.isEmpty()) {\n            println("empty")\n        } else {\n            items.add(item)\n        }\n',
  )
  assert.equal(await judged(PRODUCTION, withoutElse, withoutElse.replace('        } else {\n', '')), true)
})

test('removing comment delimiters that hid code is judged', async () => {
  const before = STORE.replace('    fun largest', '    /*\n    fun hidden(): Int = 0\n    */\n    fun largest')
  const after = before.replace('    /*\n', '').replace('    */\n', '')
  assert.equal(await judged(PRODUCTION, before, after), true)
})

test('a write that touches a probity marker is left to the wrappers and the judge', async () => {
  const marked = STORE.replace('    fun add(', '    // probity: mutation-probe\n    fun add(')
  assert.equal(await judged(PRODUCTION, marked, STORE), true)
  assert.equal(await judged(PRODUCTION, STORE, marked), true)
})

test('a probity marker moved to other code is guarded too', async () => {
  // The marker names the code below it, so moving it is a change.
  const marked = STORE.replace('    fun add(', '    // probity: mutation-probe\n    fun add(')
  const moved = STORE.replace('    fun largest(', '    // probity: mutation-probe\n    fun largest(')
  assert.equal(await judged(PRODUCTION, marked, moved), true)
  // Re-indenting the file keeps it where it was.
  assertMechanicalPass(await skipped(PRODUCTION, marked, marked.replace(/^ {4}/gm, '\t')))
})

test('a probity marker split across a block comment is guarded too', async () => {
  // The round-trip wrappers' marker patterns match across a line break.
  const split = STORE.replace('    fun add(', '    /* probity:\n       mutation-probe */\n    fun add(')
  assert.equal(await judged(PRODUCTION, split, split.replace('mutation-probe */', 'done */')), true)
  assert.equal(await judged(PRODUCTION, split.replace('mutation-probe */', 'done */'), split), true)
  // Right after the imports, where the grammar hangs a comment on the import.
  const afterImports = STORE.replace('import kotlin.math.max\n\n', 'import kotlin.math.max\n\n/* probity:\n   mutation-probe */\n')
  assert.equal(await judged(PRODUCTION, afterImports, afterImports.replace('mutation-probe */', 'done */')), true)
})

test('a new file, an unreadable file and unparsable source are judged', async () => {
  for (const before of [{ kind: 'absent' as const }, { kind: 'unknown' as const }]) {
    const spy = judgeSpy()
    await withMechanicalEditFastPath(spy.rule)({ kind: 'write', path: PRODUCTION, content: STORE }, readsAs(before))
    assert.equal(spy.calls(), 1, before.kind)
  }
  const broken = STORE.replace('fun size(): Int = items.size', 'fun size(: Int = items.size')
  assert.equal(await judged(PRODUCTION, broken, broken.replace('// How many', '// How many more')), true)
  assert.equal(await judged(PRODUCTION, STORE + '\n'.repeat(1024 * 1024), STORE), true)
})

test('a file with more than 1,000 templates reaches the judge', async () => {
  // Nested or side by side, past 1,024 open strings the parser's process
  // aborts; the guard refuses the text before the parser sees it.
  const deep = STORE.replace('"added $item"', `${'"${'.repeat(1025)}item${'}"'.repeat(1025)}`)
  // Asked first, so a broken guard fails here instead of aborting the process.
  assert.equal(isSafeToParseKotlin(deep), false)
  assert.equal(kotlinEditFacts(deep, deep.replace('Keeps items', 'Holds items')), null)
  assert.equal(await judged(PRODUCTION, deep, deep.replace('Keeps items', 'Holds items')), true)
  // Side by side, 1,000 are parsed as usual and 1,001 are judged.
  const wide = (n: number) => STORE.replace('"added $item"', `"${'${item}'.repeat(n)}"`)
  assertMechanicalPass(await skipped(PRODUCTION, wide(1000), wide(1000).replace('Keeps items', 'Holds items')))
  assert.equal(await judged(PRODUCTION, wide(1001), wide(1001).replace('Keeps items', 'Holds items')), true)
})

test('thousands of comment openers reach the judge without parsing', async () => {
  // Unclosed openers after a statement make the parser's time grow with
  // their square: 20,000 of them took about ten seconds.
  const before = 'package com.example\n\nval x = 1\n'
  const openers = `${before}${'/* '.repeat(20000)}\n`
  const started = performance.now()
  assert.equal(await judged(PRODUCTION, before, openers), true)
  assert.equal(await judged(PRODUCTION, openers, `${openers} `), true)
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`)
})

test('an error inside the check falls through to the judge', async () => {
  const spy = judgeSpy()
  const rule = withMechanicalEditFastPath(spy.rule)
  const ctx = { readFile: async () => ({ kind: 'present', content: 42 }) } as unknown as RuleContext
  const result = await rule({ kind: 'write', path: PRODUCTION, content: STORE }, ctx)
  assert.equal(result.kind, 'violation')
  assert.equal(spy.calls(), 1)
})

test('only Kotlin files are considered', async () => {
  assert.equal(await judged('/repo/app/src/main/java/Store.java', STORE, STORE), true)
})

// Imports: an explicit import outranks same-package, star and default
// imports, so only a change no code can refer to is skipped.

const UNUSED_IMPORT = 'import com.example.other.Unused\n'

test('reordering imports passes without the judge', async () => {
  const before = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport kotlin.math.min\n')
  const after = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.min\nimport kotlin.math.max\n')
  assertMechanicalPass(await skipped(PRODUCTION, before, after))
})

test('adding or removing an import the code never names passes, also beside other mechanical changes', async () => {
  const withUnused = STORE.replace('import kotlin.math.max\n', `import kotlin.math.max\n${UNUSED_IMPORT}`)
  assertMechanicalPass(await skipped(PRODUCTION, STORE, withUnused))
  assertMechanicalPass(await skipped(PRODUCTION, withUnused, STORE))
  assertMechanicalPass(await skipped(TEST, STORE_TEST, STORE_TEST.replace('import kotlin.test.Test\n', `import kotlin.test.Test\n${UNUSED_IMPORT}`)))
  // A name in a comment or KDoc is no use of it.
  const named = withUnused.replace('Keeps items in memory.', 'Keeps items in memory, unlike [Unused].')
  assertMechanicalPass(await skipped(PRODUCTION, STORE, named))
  const deleted = withUnused.replace('        println("added $item")\n', '')
  assert.equal(await judged(PRODUCTION, STORE, deleted), true)
})

test('an import of a name the code uses is judged, added or removed', async () => {
  // `max` here could be unresolved before, or resolve to another `max`
  // through a star, same-package or default import: the judge decides.
  const withoutImport = STORE.replace('import kotlin.math.max\n', '')
  assert.equal(await judged(PRODUCTION, withoutImport, STORE), true)
  assert.equal(await judged(PRODUCTION, STORE, withoutImport), true)
  const shadowing = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.fakes.println\n')
  assert.equal(await judged(PRODUCTION, STORE, shadowing), true)
})

test('an import of a soft-keyword name the code uses is judged', async () => {
  // `expect`, `value`, `data`, `inner` and `actual` are keywords in some
  // places and plain names elsewhere; an explicit import of one outranks
  // the star import the code used before.
  const sumTest = `package com.example

import kotlin.test.*

class SumTest {
    @Test
    fun adds() {
        expect(3) { 1 + 2 }
    }
}
`
  const rebound = sumTest.replace('import kotlin.test.*\n', 'import kotlin.test.*\nimport com.example.lenient.expect\n')
  assert.equal(await judged(TEST, sumTest, rebound), true)
  for (const name of ['value', 'data', 'inner', 'actual']) {
    const uses = STORE.replace('        println("added $item")', `        println(${name}(item))`)
    const imported = uses.replace('import kotlin.math.max\n', `import kotlin.math.max\nimport com.example.other.${name}\n`)
    assert.equal(await judged(PRODUCTION, uses, imported), true, name)
    assert.equal(await judged(PRODUCTION, imported, uses), true, name)
  }
})

test('a backticked import binds the name between its backticks', async () => {
  const uses = STORE.replace('        println("added $item")', '        println(`total of`(item))')
  const imported = uses.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.other.`total of`\n')
  assert.equal(await judged(PRODUCTION, uses, imported), true)
  const unused = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.other.`never named`\n')
  assertMechanicalPass(await skipped(PRODUCTION, STORE, unused))
  const facts = kotlinEditFacts(STORE, unused)
  assert.deepEqual(facts?.importsAdded, [{ text: 'com.example.other.`never named`', boundName: 'never named' }])
})

test('an alias import also hides its original name, so that name counts as bound', async () => {
  // Kotlin leaves an aliased import's original name out of the file's
  // star and default imports: `println` here stops resolving through
  // the star import once the alias import is added.
  const before = 'package com.example\n\nimport com.example.logging.*\n\nfun report() {\n    println("closed")\n}\n'
  const after = before.replace('import com.example.logging.*\n', 'import com.example.logging.*\nimport com.example.logging.println as logLine\n')
  assert.equal(await judged(PRODUCTION, before, after), true)
  assert.equal(await judged(PRODUCTION, after, before), true)
  assert.equal(kotlinEditFacts(before, after)?.importChangeIsInert, false)
  // Neither name used: still inert.
  const unused = before.replace('import com.example.logging.*\n', 'import com.example.logging.*\nimport com.example.other.render as draw\n')
  assertMechanicalPass(await skipped(PRODUCTION, before, unused))
})

test('an alias import is judged by the name it binds', async () => {
  const unusedAlias = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport kotlin.math.min as smallest\n')
  assertMechanicalPass(await skipped(PRODUCTION, STORE, unusedAlias))
  const usedAlias = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.fakes.Store as items\n')
  assert.equal(await judged(PRODUCTION, STORE, usedAlias), true)
})

test('a star import is judged, added or removed', async () => {
  const star = STORE.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.other.*\n')
  assert.equal(await judged(PRODUCTION, STORE, star), true)
  assert.equal(await judged(PRODUCTION, star, STORE), true)
})

test('an import of a convention name is judged even when the code never names it', async () => {
  for (const name of ['plus', 'getValue', 'component1', 'iterator', 'invoke']) {
    const after = STORE.replace('import kotlin.math.max\n', `import kotlin.math.max\nimport com.example.other.${name}\n`)
    assert.equal(await judged(PRODUCTION, STORE, after), true, name)
  }
})

test('a name used only in a string template counts as used', async () => {
  const before = STORE.replace('"added $item"', '"added $item to $Unused"')
  const after = before.replace('import kotlin.math.max\n', `import kotlin.math.max\n${UNUSED_IMPORT}`)
  assert.equal(await judged(PRODUCTION, before, after), true)
})

test('an import change beside a code change is judged', async () => {
  const after = STORE.replace('import kotlin.math.max\n', `import kotlin.math.max\n${UNUSED_IMPORT}`).replace(
    'items.size',
    'items.size + 1',
  )
  assert.equal(await judged(PRODUCTION, STORE, after), true)
})

test('kotlinEditFacts reports the import directives a write adds and removes', () => {
  const before = 'package a\n\nimport b.C\nimport b.D as E\n\nval x = C()\n'
  const after = 'package a\n\nimport b.D as E\nimport b.*\n\nval x = C()\n'
  const facts = kotlinEditFacts(before, after)
  assert.ok(facts)
  assert.equal(facts.codeOutsideImportsUnchanged, true)
  assert.equal(facts.importsUnchanged, false)
  assert.deepEqual(facts.importsAdded, [{ text: 'b.*' }])
  assert.deepEqual(facts.importsRemoved, [{ text: 'b.C', boundName: 'C' }])
  assert.equal(facts.usesName('C'), true)
  assert.equal(facts.usesName('E'), false)
  assert.equal(facts.importChangeIsInert, false)
  const unusedAdded = kotlinEditFacts(before, before.replace('import b.C\n', 'import b.C\nimport b.Unused\n'))
  assert.equal(unusedAdded?.importChangeIsInert, true)
  const conventionAdded = kotlinEditFacts(before, before.replace('import b.C\n', 'import b.C\nimport b.component2\n'))
  assert.equal(conventionAdded?.importChangeIsInert, false)
})

// The presets: the wrapper sits inside the marker wrappers.

const presets = [
  ['KMP', kmpRuleEntries, KMP_PRODUCTION, '/repo/sdk/core/src/commonTest/kotlin/com/example/StoreTest.kt'],
  ['classic Kotlin', kotlinRuleEntries, PRODUCTION, TEST],
] as const

function tddRule(entries: RuleEntry[], preset: string): Rule {
  for (const entry of entries) {
    if (typeof entry === 'function') continue
    const rule = entry.rules.find((candidate) => candidate.name.includes('enforceTdd'))
    if (rule) return rule
  }
  assert.fail(`${preset} preset should expose a TDD rule`)
}

function presetContext(before: string) {
  let calls = 0
  const ctx: RuleContext = {
    readFile: async () => ({ kind: 'present', content: before }),
    rawHistory: async () => [],
    history: async () => [],
    agent: {
      reason: async () => {
        calls++
        return { kind: 'violation', reason: 'No failing test drives this.' }
      },
    },
  }
  return { ctx, judgeCalls: () => calls }
}

for (const [preset, factory, productionPath, testPath] of presets) {
  const rule = tddRule(factory('/repo'), preset)

  test(`${preset}: a comment-only write passes without the judge`, async () => {
    const { ctx, judgeCalls } = presetContext(STORE)
    const result = await rule(
      { kind: 'write', path: productionPath, content: STORE.replace('Keeps items', 'Holds items') },
      ctx,
    )
    assertMechanicalPass(result)
    assert.equal(judgeCalls(), 0)
  })

  test(`${preset}: a behaviour change still reaches the judge`, async () => {
    const { ctx, judgeCalls } = presetContext(STORE)
    const result = await rule(
      { kind: 'write', path: productionPath, content: STORE.replace('items.size', 'items.size + 1') },
      ctx,
    )
    assert.equal(result.kind, 'violation')
    assert.equal(judgeCalls(), 1)
  })

  test(`${preset}: removing a characterization marker still meets the characterization check`, async () => {
    const marked = STORE_TEST.replace('    @Test', '    // probity: characterization\n    @Test')
    const { ctx, judgeCalls } = presetContext(marked)
    const result = await rule({ kind: 'write', path: testPath, content: STORE_TEST }, ctx)
    assert.equal(result.kind, 'violation')
    assert.match(result.kind === 'violation' ? result.reason : '', /counts/)
    assert.equal(judgeCalls(), 0)
  })

  test(`${preset}: a comment edit in a marked test is the characterization wrapper's pass`, async () => {
    const marked = STORE_TEST.replace('    @Test', '    // probity: characterization\n    @Test')
    const { ctx, judgeCalls } = presetContext(marked)
    const result = await rule(
      { kind: 'write', path: testPath, content: marked.replace('class StoreTest {', '// Store checks.\nclass StoreTest {') },
      ctx,
    )
    assert.equal(result.kind, 'pass')
    assert.deepEqual(result.kind === 'pass' ? result.notes : undefined, [{ kind: 'characterization' }])
    assert.equal(judgeCalls(), 0)
  })
}
