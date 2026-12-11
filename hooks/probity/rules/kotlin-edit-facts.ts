import {
  isSafeToParseKotlin,
  loadKotlinAstGrep,
  type AstGrepModule,
  type AstGrepNode,
} from './kotlin-parser.js'
import {
  importLineNames,
  kotlinCommentFreeText,
  mentionsIdentifier,
  splitImportLines,
} from './kotlin-lexical.js'

/**
 * What a Kotlin write changes, decided on the whole file before and
 * after it with the tree-sitter Kotlin parser, never on an edit
 * snippet. It reports facts only: each rule decides which facts let a
 * write through without its judge, because an import change that is
 * harmless to one rule is exactly what another one judges.
 */
export type KotlinEditFacts = {
  /** The file is byte for byte the same. */
  unchanged: boolean
  /** The import directives are the same and in the same order. */
  importsUnchanged: boolean
  /** Only comments and whitespace changed: every token, string literal
   *  and import is the same and in the same order, so is any code the
   *  grammar keeps between tokens, and no line break between two tokens
   *  appeared or went away. */
  codeUnchanged: boolean
  /** As `codeUnchanged`, leaving the import directives out. */
  codeOutsideImportsUnchanged: boolean
  /** Import directives the write added or removed (as multisets, so a
   *  reordering adds and removes nothing). */
  importsAdded: KotlinImport[]
  importsRemoved: KotlinImport[]
  /** No import the write added or removed can change what any code in
   *  the file refers to (true when the imports were only reordered or
   *  are unchanged). An explicit import outranks same-package, star and
   *  default imports, so adding or removing one can rebind a name the
   *  file uses. A directive is inert only when it binds one known name
   *  (not a star import), that name is not one Kotlin calls by
   *  convention, and the code never uses it. */
  importChangeIsInert: boolean
  /** A comment mentioning probity, or a line holding `probity:`, was
   *  added, removed, edited or moved to other code. */
  probityMarkersChanged: boolean
  /** Whether the file's code outside its imports, before or after the
   *  write, names `name`: as an identifier, or anywhere inside a string
   *  literal, where a template can refer to it. */
  usesName: (name: string) => boolean
}

/** One `import` directive. */
export type KotlinImport = {
  /** Without `import` and spacing: `a.b.C`, `a.b.*`, `a.b.C as D`. */
  text: string
  /** The simple name it binds in the file: the alias, else the last
   *  segment. Absent for a star import, whose names can't be known. */
  boundName?: string
  /** For an alias import, the last segment it renames. Kotlin leaves
   *  that name out of the file's star and default imports, so it is
   *  bound as well, in the sense that adding the import changes what it
   *  resolves to. */
  hiddenName?: string
}

/** Probity's `readFile` serves files up to 1 MiB; anything larger is judged. */
const MAX_CHARS = 1024 * 1024

/**
 * Kotlin ends a line comment at a lone carriage return and reads it as a
 * line break, but the grammar runs the comment on past it, so code after
 * one would look like comment text. No Kotlin source needs a lone CR.
 */
const LONE_CARRIAGE_RETURN = /\r(?!\n)/

const COMMENTS = new Set(['line_comment', 'multiline_comment'])
// Kept whole: whitespace and `//` inside a literal are code.
const LITERALS = new Set(['string_literal', 'character_literal'])
const IDENTIFIERS = new Set(['simple_identifier', 'type_identifier'])
const IMPORT_PARTS = new Set(['import', 'identifier', '.', 'wildcard_import', 'import_alias', ';'])

type Scan = {
  lines: string[]
  imports: KotlinImport[]
  names: Set<string>
  literals: string[]
  /** Every comment that mentions probity: its whole text and how many
   *  tokens come before it. */
  markerComments: string[]
}

/**
 * The facts for a write that turns `before` into `after`, or null when
 * they can't be trusted: no parser, a file over the size the rules read,
 * a lone carriage return, text not safe to parse, or source the parser
 * or the lexical scanner could not read cleanly. Null means "ask the
 * judge".
 *
 * Two independent readings decide every "unchanged": the tree-sitter
 * parse and a lexical scanner written from the Kotlin specification
 * ({@link kotlinCommentFreeText}). Each has been wrong where the grammar
 * and the compiler disagree, so a fact that lets a write through holds
 * only when both readings say so, and a bug in one alone sends the
 * write to the judge.
 */
export function kotlinEditFacts(
  before: string,
  after: string,
  parser: AstGrepModule | null = loadKotlinAstGrep(),
  scanner: (src: string) => string | null = kotlinCommentFreeText,
): KotlinEditFacts | null {
  if (!parser || before.length > MAX_CHARS || after.length > MAX_CHARS) return null
  if (LONE_CARRIAGE_RETURN.test(before) || LONE_CARRIAGE_RETURN.test(after)) return null
  // Checked here too, so a stand-in parser gets the same inputs.
  if (!isSafeToParseKotlin(before) || !isSafeToParseKotlin(after)) return null
  const lexicalBefore = scanner(before)
  const lexicalAfter = scanner(after)
  if (lexicalBefore === null || lexicalAfter === null) return null
  const a = scan(parser, before)
  const b = scan(parser, after)
  if (!a || !b) return null
  const linesBefore = splitImportLines(lexicalBefore)
  const linesAfter = splitImportLines(lexicalAfter)
  const lexicallySame = lexicalBefore === lexicalAfter
  const lexicallySameOutsideImports = sameList(linesBefore.rest, linesAfter.rest)
  const lexicallyUses = (name: string) =>
    mentionsIdentifier(linesBefore.rest.join('\n'), name) || mentionsIdentifier(linesAfter.rest.join('\n'), name)
  const outsideUnchanged = sameList(a.lines, b.lines) && lexicallySameOutsideImports
  const importTexts = (s: Scan) => s.imports.map((i) => i.text)
  const importsUnchanged = sameList(importTexts(a), importTexts(b)) && sameList(linesBefore.imports, linesAfter.imports)
  const importsAdded = multisetMinus(b.imports, a.imports)
  const importsRemoved = multisetMinus(a.imports, b.imports)
  const usesName = (name: string) => uses(a, name) || uses(b, name) || lexicallyUses(name)
  const inert = (names: string[] | null) =>
    names !== null && names.every((name) => !bindsByConvention(name) && !usesName(name))
  // The scanner's own reading of which import lines changed, so a
  // directive the tree missed is still checked.
  const changedImportLines = [
    ...multisetMinusText(linesAfter.imports, linesBefore.imports),
    ...multisetMinusText(linesBefore.imports, linesAfter.imports),
  ]
  return {
    unchanged: before === after,
    importsUnchanged,
    codeUnchanged: outsideUnchanged && importsUnchanged && lexicallySame,
    codeOutsideImportsUnchanged: outsideUnchanged,
    importsAdded,
    importsRemoved,
    importChangeIsInert:
      outsideUnchanged &&
      [...importsAdded, ...importsRemoved].every(({ boundName, hiddenName }) =>
        inert(boundName === undefined ? null : [boundName, ...(hiddenName ? [hiddenName] : [])]),
      ) &&
      changedImportLines.every((line) => inert(importLineNames(line))),
    probityMarkersChanged:
      !sameList(a.markerComments, b.markerComments) || !sameList(markerLines(before), markerLines(after)),
    usesName,
  }
}

/**
 * Names Kotlin calls by convention, not by name: operators, indexing,
 * `invoke`, `for` loops, `in`, delegates and destructuring. An import
 * of one can change what such code calls without the file naming it.
 */
const CONVENTION_NAMES = new Set([
  'plus', 'minus', 'times', 'div', 'rem', 'mod', 'rangeTo', 'rangeUntil', 'unaryPlus',
  'unaryMinus', 'not', 'inc', 'dec', 'plusAssign', 'minusAssign', 'timesAssign',
  'divAssign', 'remAssign', 'modAssign', 'compareTo', 'equals', 'contains', 'get', 'set',
  'invoke', 'iterator', 'hasNext', 'next', 'getValue', 'setValue', 'provideDelegate',
])

function bindsByConvention(name: string): boolean {
  return CONVENTION_NAMES.has(name) || /^component\d+$/.test(name)
}

/**
 * The file's code as lines of tokens. A line here is a run of code with
 * no line break between its tokens, so a multi-line string stays one
 * token and Kotlin's newline-sensitive statement ends are kept. Comments
 * and imports are cut out first, so a line break inside a block comment
 * is no line break, as in Kotlin. Whatever else lies between two tokens
 * is compared too, with whitespace runs folded to one space: the grammar
 * keeps some code in no node (a nullable type's `?`, a semicolon, an
 * unsigned literal's suffix), and anything a later grammar hides must
 * show up as a change. So a re-indent or trailing whitespace changes
 * nothing, but `a+b` becoming `a + b` does (it is rare and the judge can
 * have it).
 */
function scan(parser: AstGrepModule, src: string): Scan | null {
  const root = parser.parse('kotlin', src).root()
  const atoms: { text: string; start: number; end: number }[] = []
  // Comments and imports: not compared, or compared on their own.
  const cuts: { start: number; end: number }[] = []
  const imports: KotlinImport[] = []
  const names = new Set<string>()
  const literals: string[] = []
  const markerComments: string[] = []
  let clean = true
  const visit = (node: AstGrepNode): void => {
    if (!clean) return
    const kind = node.kind()
    if (kind === 'ERROR') {
      clean = false
      return
    }
    if (COMMENTS.has(kind)) {
      // tree-sitter can read an unclosed `/*` as code; a comment node
      // that isn't a well-formed comment means the parse can't be trusted.
      const text = node.text()
      if (!text.startsWith('//') && !(text.startsWith('/*') && text.endsWith('*/'))) clean = false
      // Whole, because a marker can run across the lines of a block
      // comment, and with the number of tokens before it, because it
      // names the code that follows it.
      if (/probity/i.test(text)) markerComments.push(`${atoms.length}:${text}`)
      cuts.push(rangeOf(node))
      return
    }
    if (kind === 'import_header') {
      const directive = importOf(node)
      if (directive) imports.push(directive)
      else clean = false
      // The comments the parser hangs on an import still count as comments.
      for (const child of node.children()) if (COMMENTS.has(child.kind())) visit(child)
      cuts.push(rangeOf(node))
      return
    }
    const children = node.children()
    // A name is one token: a soft keyword used as a name (`value`,
    // `expect`, `data`) has a keyword child the walk must not descend to.
    if (LITERALS.has(kind) || IDENTIFIERS.has(kind) || children.length === 0) {
      const { start, end } = rangeOf(node)
      // A zero-width token is one the parser invented to recover from
      // broken source.
      if (end <= start) {
        clean = false
        return
      }
      const text = node.text()
      // The grammar reads a backslash in a raw string as an escape, where
      // Kotlin reads none, so before `"` or `$` the two part ways.
      if (kind === 'string_literal' && text.startsWith('"""') && /\\["$]/.test(text)) {
        clean = false
        return
      }
      atoms.push({ text, start, end })
      if (LITERALS.has(kind)) literals.push(text)
      else if (IDENTIFIERS.has(kind)) names.add(unquote(text))
      return
    }
    for (const child of children) visit(child)
  }
  visit(root)
  if (!clean) return null
  atoms.sort((x, y) => x.start - y.start)
  cuts.sort((x, y) => x.start - y.start)

  let next = 0
  // The source between two offsets with every cut taken out.
  const between = (from: number, to: number): string => {
    while (next < cuts.length && cuts[next]!.end <= from) next++
    let out = ''
    let at = from
    for (let k = next; k < cuts.length && cuts[k]!.start < to; k++) {
      if (cuts[k]!.start > at) out += src.slice(at, cuts[k]!.start)
      at = Math.max(at, cuts[k]!.end)
    }
    return at < to ? out + src.slice(at, to) : out
  }
  const fold = (text: string) => text.replace(/\s+/g, ' ')
  const lines: string[] = []
  let line = ''
  const addGap = (gap: string): void => {
    const parts = gap.split('\n')
    if (parts.length === 1) {
      line += `\u0001${fold(gap)}\u0001`
      return
    }
    const head = fold(parts[0]!.trimEnd())
    if (head) line += `\u0001${head}`
    if (line) lines.push(line)
    for (const part of parts.slice(1, -1)) {
      const text = fold(part.trim())
      if (text) lines.push(text)
    }
    line = fold(parts[parts.length - 1]!.trimStart())
    if (line) line += '\u0001'
  }
  // Text before the first token starts a line; text after the last ends one.
  addGap(`\n${between(0, atoms[0]?.start ?? src.length)}`)
  atoms.forEach((atom, i) => {
    if (i > 0) addGap(between(atoms[i - 1]!.end, atom.start))
    line += atom.text
  })
  if (atoms.length > 0) addGap(`${between(atoms[atoms.length - 1]!.end, src.length)}\n`)
  if (line) lines.push(line)
  return { lines, imports, names, literals, markerComments }
}

function rangeOf(node: AstGrepNode): { start: number; end: number } {
  const { start, end } = node.range()
  return { start: start.index, end: end.index }
}

function importOf(node: AstGrepNode): KotlinImport | null {
  let path = ''
  let last = ''
  let star = false
  let alias: string | undefined
  for (const child of node.children()) {
    const kind = child.kind()
    // The parser hangs the comments that follow an import (often the
    // next declaration's KDoc) on the import itself.
    if (COMMENTS.has(kind)) continue
    if (!IMPORT_PARTS.has(kind)) return null
    if (kind === 'identifier') {
      // Segments one by one: a backticked segment can hold spaces.
      const segments: string[] = []
      for (const part of child.children()) {
        if (part.kind() === 'simple_identifier') segments.push(part.text())
        else if (part.kind() !== '.') return null
      }
      if (segments.length === 0) return null
      path = segments.join('.')
      last = unquote(segments[segments.length - 1]!)
    } else if (kind === 'wildcard_import') star = true
    else if (kind === 'import_alias') {
      const parts = child.children()
      if (parts.some((part) => COMMENTS.has(part.kind()))) return null
      alias = unquote(parts[parts.length - 1]?.text() ?? '')
    }
  }
  if (!path || (alias !== undefined && (star || !alias))) return null
  const boundName = star ? undefined : (alias ?? last)
  return {
    text: path + (star ? '.*' : '') + (alias ? ` as ${alias}` : ''),
    ...(boundName ? { boundName } : {}),
    ...(alias && last ? { hiddenName: last } : {}),
  }
}

function uses(scan: Scan, name: string): boolean {
  if (scan.names.has(name)) return true
  const word = new RegExp(`(?<!\\w)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`)
  return scan.literals.some((literal) => word.test(literal))
}

function unquote(name: string): string {
  return name.replace(/^`|`$/g, '')
}

function markerLines(src: string): string[] {
  return src
    .split('\n')
    .filter((line) => line.includes('probity:'))
    .map((line) => line.trim())
}

function sameList(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((value, i) => value === y[i])
}

function multisetMinus(x: KotlinImport[], y: KotlinImport[]): KotlinImport[] {
  const left = new Map<string, number>()
  for (const directive of y) left.set(directive.text, (left.get(directive.text) ?? 0) + 1)
  return x.filter((directive) => {
    const n = left.get(directive.text) ?? 0
    if (n === 0) return true
    left.set(directive.text, n - 1)
    return false
  })
}

function multisetMinusText(x: string[], y: string[]): string[] {
  const left = new Map<string, number>()
  for (const line of y) left.set(line, (left.get(line) ?? 0) + 1)
  return x.filter((line) => {
    const n = left.get(line) ?? 0
    if (n === 0) return true
    left.set(line, n - 1)
    return false
  })
}
