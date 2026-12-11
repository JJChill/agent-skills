import assert from 'node:assert/strict'
import test from 'node:test'

import { importLineNames, kotlinCommentFreeText, mentionsIdentifier, splitImportLines } from './kotlin-lexical.ts'

const text = kotlinCommentFreeText

test('line comments are removed, and end at a line feed or a lone carriage return', () => {
  assert.equal(text('val a = 1 // one\nval b = 2'), 'val a = 1\nval b = 2')
  // Kotlin ends the comment at the CR, so what follows it is code.
  assert.equal(text('// note\rval leak = 1'), 'val leak = 1')
  assert.equal(text('val a = 1\r\nval b = 2'), 'val a = 1\nval b = 2')
})

test('block comments nest, and a line break inside one is not a line break', () => {
  assert.equal(text('val a = 1 /* x /* y */ z */ + 2'), 'val a = 1 + 2')
  assert.equal(text('val a = price /*\n*/ - discount'), 'val a = price - discount')
  assert.equal(text('val a = price\n- discount'), 'val a = price\n- discount')
  assert.equal(text('val a = 1 /* open /* nested */'), null)
})

test('whitespace runs fold to one space or one line break, and the ends are dropped', () => {
  assert.equal(text('\n\n  val a =\t1  \n\n\n    val b = 2\n'), 'val a = 1\nval b = 2')
  assert.equal(text('val a = 1 //c\n  // more\n  val b = 2'), 'val a = 1\nval b = 2')
  // Other characters are code, compared as they are.
  assert.equal(text('val a\u00a0= 1'), 'val a\u00a0= 1')
})

test('regular strings keep comment markers, escapes and templates as content', () => {
  assert.equal(text('val s = "a // b /* c */ \\" d" // e'), 'val s = "a // b /* c */ \\" d"')
  assert.equal(text('val s = "${x + "// in" /* c */}" + 1'), 'val s = "${x + "// in" /* c */}" + 1')
  assert.equal(text('val s = "${ mapOf(1 to 2).map { (k, v) -> "$k" } }"'), 'val s = "${ mapOf(1 to 2).map { (k, v) -> "$k" } }"')
  assert.equal(text('val s = "open\nval t = 1'), null)
  assert.equal(text('val s = "${ unbalanced "'), null)
})

test('raw strings have no escapes, so a backslash before the closing quotes ends nothing early', () => {
  // The grammar reads `\"` here as an escape; Kotlin does not.
  const desync = 'val a = """x\\"""\nval b = """ /* ${System.exit(1)} */ + """ // """'
  assert.equal(text(desync), 'val a = """x\\"""\nval b = """ /* ${System.exit(1)} */ + """')
  assert.equal(text('val s = """a\n  // b\n  """.trimIndent()'), 'val s = """a\n  // b\n  """.trimIndent()')
  // Extra quotes before the closing three are content.
  assert.equal(text('val s = """a"""" + 1'), 'val s = """a"""" + 1')
  assert.equal(text('val s = """${"}"}"""'), 'val s = """${"}"}"""')
  assert.equal(text('val s = """open'), null)
})

test('character literals and backticked names are literals', () => {
  assert.equal(text("val c = '/' // c\nval d = '\\''"), "val c = '/'\nval d = '\\''")
  assert.equal(text('fun `a // b`() = 1'), 'fun `a // b`() = 1')
  assert.equal(text("val c = '\n'"), null)
  assert.equal(text('fun `open\n() = 1'), null)
})

test('a multi-dollar string is not understood, so it is reported as such', () => {
  assert.equal(text('val s = $$"""a ${b} $$c"""'), null)
})

test('import lines are told apart from code', () => {
  const comment_free = text('package a\n\nimport b.C\nimport b.`d e` as F // x\nimport b.*\nimport c.D; val x = 1\nval y = 2')
  assert.ok(comment_free)
  assert.deepEqual(splitImportLines(comment_free), {
    imports: ['import b.C', 'import b.`d e` as F', 'import b.*'],
    rest: ['package a', 'import c.D; val x = 1', 'val y = 2'],
  })
})

test('an import line names what it binds and what it hides', () => {
  assert.deepEqual(importLineNames('import b.C'), ['C'])
  assert.deepEqual(importLineNames('import b.println as logLine'), ['println', 'logLine'])
  assert.deepEqual(importLineNames('import b.`total of`'), ['total of'])
  assert.equal(importLineNames('import b.*'), null)
  assert.equal(importLineNames('val x = 1'), null)
})

test('a whole identifier is found anywhere, strings included', () => {
  assert.equal(mentionsIdentifier('println("$logLine")', 'logLine'), true)
  assert.equal(mentionsIdentifier('val x = maxOf(1, 2)', 'max'), false)
  assert.equal(mentionsIdentifier('fun `total of`() = 1', 'total of'), true)
  assert.equal(mentionsIdentifier('val x = 1', 'x'), true)
})
