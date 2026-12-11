import { loadKotlinAstGrep, type AstGrepModule, type AstGrepNode } from './kotlin-parser.js'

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
   *  and import is the same and in the same order, and no line break
   *  between two tokens appeared or went away. */
  codeUnchanged: boolean
  /** As `codeUnchanged`, leaving the import directives out. */
  codeOutsideImportsUnchanged: boolean
  /** Outside the imports, how many whole code lines the write removed
   *  when every other code line is unchanged and in order (0 when none
   *  was); null when a code line was added or changed. */
  removedCodeLines: number | null
  /** Import directives the write added or removed (as multisets, so a
   *  reordering adds and removes nothing). */
  importsAdded: KotlinImport[]
  importsRemoved: KotlinImport[]
  /** A line holding a `probity:` marker was added, removed or edited. */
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
}

/** Probity's `readFile` serves files up to 1 MiB; anything larger is judged. */
const MAX_CHARS = 1024 * 1024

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
}

/**
 * The facts for a write that turns `before` into `after`, or null when
 * they can't be trusted: no parser, a file over the size the rules read,
 * or source the parser could not read cleanly. Null means "ask the judge".
 */
export function kotlinEditFacts(
  before: string,
  after: string,
  parser: AstGrepModule | null = loadKotlinAstGrep(),
): KotlinEditFacts | null {
  if (!parser || before.length > MAX_CHARS || after.length > MAX_CHARS) return null
  const a = scan(parser, before)
  const b = scan(parser, after)
  if (!a || !b) return null
  const outsideUnchanged = sameList(a.lines, b.lines)
  const importTexts = (s: Scan) => s.imports.map((i) => i.text)
  const importsUnchanged = sameList(importTexts(a), importTexts(b))
  return {
    unchanged: before === after,
    importsUnchanged,
    codeUnchanged: outsideUnchanged && importsUnchanged,
    codeOutsideImportsUnchanged: outsideUnchanged,
    removedCodeLines: outsideUnchanged
      ? 0
      : isSubsequence(b.lines, a.lines)
        ? a.lines.length - b.lines.length
        : null,
    importsAdded: multisetMinus(b.imports, a.imports),
    importsRemoved: multisetMinus(a.imports, b.imports),
    probityMarkersChanged: !sameList(markerLines(before), markerLines(after)),
    usesName: (name) => uses(a, name) || uses(b, name),
  }
}

/**
 * The file's code as lines of tokens. A line here is a run of tokens
 * with no line break between them, so a multi-line string stays one
 * token and Kotlin's newline-sensitive statement ends are kept. Tokens
 * on a line are joined with a marker for "touching" or "spaced", so a
 * re-indent or trailing whitespace changes nothing but `a+b` becoming
 * `a + b` does (it is rare and the judge can have it).
 */
function scan(parser: AstGrepModule, src: string): Scan | null {
  const root = parser.parse('kotlin', src).root()
  const atoms: { text: string; start: number; end: number }[] = []
  const imports: KotlinImport[] = []
  const names = new Set<string>()
  const literals: string[] = []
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
      return
    }
    if (kind === 'import_header') {
      const directive = importOf(node)
      if (directive) imports.push(directive)
      else clean = false
      return
    }
    const children = node.children()
    if (LITERALS.has(kind) || children.length === 0) {
      const { start, end } = node.range()
      // A zero-width token is one the parser invented to recover from
      // broken source.
      if (end.index <= start.index) {
        clean = false
        return
      }
      const text = node.text()
      atoms.push({ text, start: start.index, end: end.index })
      if (LITERALS.has(kind)) literals.push(text)
      else if (IDENTIFIERS.has(kind)) names.add(unquote(text))
      return
    }
    for (const child of children) visit(child)
  }
  visit(root)
  if (!clean) return null
  atoms.sort((x, y) => x.start - y.start)
  const lines: string[] = []
  let line = ''
  atoms.forEach((atom, i) => {
    if (i > 0) {
      const gap = src.slice(atoms[i - 1]!.end, atom.start)
      if (gap.includes('\n')) {
        lines.push(line)
        line = ''
      } else {
        line += gap.length > 0 ? '\u0002' : '\u0001'
      }
    }
    line += atom.text
  })
  if (atoms.length > 0) lines.push(line)
  return { lines, imports, names, literals }
}

function importOf(node: AstGrepNode): KotlinImport | null {
  let path = ''
  let star = false
  let alias: string | undefined
  for (const child of node.children()) {
    const kind = child.kind()
    // The parser hangs the comments that follow an import (often the
    // next declaration's KDoc) on the import itself.
    if (COMMENTS.has(kind)) continue
    if (!IMPORT_PARTS.has(kind)) return null
    if (kind === 'identifier') {
      if (child.children().some((part) => COMMENTS.has(part.kind()))) return null
      path = child.text().replace(/\s+/g, '')
    } else if (kind === 'wildcard_import') star = true
    else if (kind === 'import_alias') {
      const parts = child.children()
      if (parts.some((part) => COMMENTS.has(part.kind()))) return null
      alias = unquote(parts[parts.length - 1]?.text() ?? '')
    }
  }
  if (!path || (alias !== undefined && (star || !alias))) return null
  const boundName = star ? undefined : (alias ?? unquote(path.split('.').pop() ?? ''))
  return {
    text: path + (star ? '.*' : '') + (alias ? ` as ${alias}` : ''),
    ...(boundName ? { boundName } : {}),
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

/** Whether `part` is `whole` with some entries taken out, order kept. */
function isSubsequence(part: readonly string[], whole: readonly string[]): boolean {
  let j = 0
  for (const value of whole) if (j < part.length && value === part[j]) j++
  return j === part.length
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
