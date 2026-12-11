/**
 * A small scanner for Kotlin's lexical rules, written from the language
 * specification and sharing nothing with the tree-sitter grammar. The
 * mechanical-edit facts use it as a second, independent reading of a
 * file, so that a bug in either one alone cannot pass a write: both must
 * agree that only comments, whitespace or inert imports changed.
 *
 * It is deliberately simple and conservative. Literals (strings, raw
 * strings, character literals, backticked names) are kept whole, string
 * templates included, and anything it does not fully understand, such
 * as an unterminated literal or comment, makes it give up.
 */

/** Kotlin's whitespace: space, tab, form feed; and its line breaks. */
const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\f'
const isLineBreak = (c: string) => c === '\n' || c === '\r'

/** What the scanner learned about a text besides its comment-free form. */
export type KotlinLexicalReport = {
  /** The comment-free text (see {@link kotlinCommentFreeText}), or null
   *  when the scanner gave up before the end. */
  text: string | null
  /** A block comment was left open. */
  unclosedComment: boolean
  /** The most strings open at once, a string inside another string's
   *  `${ }` counting one deeper. 0 when there is no string. */
  maxStringDepth: number
  /** A raw string holds a backslash right before `"` or `$`, where the
   *  tree-sitter grammar reads an escape and Kotlin does not. */
  rawStringBackslash: boolean
}

type State = { maxStringDepth: number; unclosedComment: boolean; rawStringBackslash: boolean }

/**
 * `src` with every comment removed and each run of whitespace and
 * comments outside literals reduced to one line break, when the run
 * holds a line break outside its comments, or else one space. Runs at
 * the start and end are dropped. Literals are kept exactly. Null when
 * the scanner meets something it does not fully understand.
 */
export function kotlinCommentFreeText(src: string): string | null {
  return kotlinLexicalReport(src).text
}

/** The scanner's full reading of `src`: see {@link KotlinLexicalReport}. */
export function kotlinLexicalReport(src: string): KotlinLexicalReport {
  const state: State = { maxStringDepth: 0, unclosedComment: false, rawStringBackslash: false }
  let text: string | null
  try {
    text = scan(src, state)
  } catch {
    // Nesting deep enough to exhaust the stack: not understood.
    text = null
  }
  return { text, ...state }
}

function scan(src: string, state: State): string | null {
  const out: string[] = []
  let separator = ''
  const emit = (text: string) => {
    if (out.length > 0 && separator) out.push(separator)
    separator = ''
    out.push(text)
  }
  // Kotlin reads a first line starting with `#!` as a comment.
  let i = src.startsWith('#!') ? lineCommentEnd(src, 0) : 0
  while (i < src.length) {
    const c = src[i]!
    if (isLineBreak(c)) {
      separator = '\n'
      i++
    } else if (isSpace(c)) {
      if (separator !== '\n') separator = ' '
      i++
    } else if (src.startsWith('//', i)) {
      i = lineCommentEnd(src, i)
      if (separator !== '\n') separator = ' '
    } else if (src.startsWith('/*', i)) {
      const end = blockCommentEnd(src, i, state)
      if (end < 0) return null
      i = end
      if (separator !== '\n') separator = ' '
    } else if (c === '"' || c === "'" || c === '`') {
      const end = literalEnd(src, i, state, 0)
      if (end < 0) return null
      emit(src.slice(i, end))
      i = end
    } else {
      emit(c)
      i++
    }
  }
  return out.join('')
}

/** A line comment runs to the next CR or LF, which it leaves in place. */
function lineCommentEnd(src: string, from: number): number {
  let i = from
  while (i < src.length && !isLineBreak(src[i]!)) i++
  return i
}

/** Block comments nest. -1 when one is left open. */
function blockCommentEnd(src: string, from: number, state: State): number {
  let depth = 0
  let i = from
  while (i < src.length) {
    if (src.startsWith('/*', i)) {
      depth++
      i += 2
    } else if (src.startsWith('*/', i)) {
      depth--
      i += 2
      if (depth === 0) return i
    } else {
      i++
    }
  }
  state.unclosedComment = true
  return -1
}

/** The end of the literal that opens at `from`, inside `open` strings,
 *  or -1. */
function literalEnd(src: string, from: number, state: State, open: number): number {
  const c = src[from]
  if (c === '`') {
    // A backticked name holds one or more characters, none a line break.
    for (let i = from + 1; i < src.length; i++) {
      if (src[i] === '`') return i > from + 1 ? i + 1 : -1
      if (isLineBreak(src[i]!)) return -1
    }
    return -1
  }
  if (c === "'") {
    // Exactly one character other than `'`, `\` or a line break, or one
    // escape, then the closing quote.
    const next = src[from + 1]
    if (next === undefined || next === "'" || isLineBreak(next)) return -1
    const end = next === '\\' ? escapeEnd(src, from + 1) : from + 2
    return end > 0 && src[end] === "'" ? end + 1 : -1
  }
  // A multi-dollar string (`$$"..."`) changes what a template is; give up.
  if (from > 0 && src[from - 1] === '$') return -1
  const depth = open + 1
  if (depth > state.maxStringDepth) state.maxStringDepth = depth
  return src.startsWith('"""', from)
    ? rawStringEnd(src, from + 3, state, depth)
    : stringEnd(src, from + 1, state, depth)
}

const SIMPLE_ESCAPES = new Set(['t', 'b', 'n', 'r', "'", '"', '\\', '$'])
const isHexDigit = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c)

/** The end of the escape whose backslash is at `from`, or -1 when it is
 *  not one Kotlin accepts: `\t \b \n \r \' \" \\ \$` or `\u` and four
 *  hex digits. */
function escapeEnd(src: string, from: number): number {
  const c = src[from + 1]
  if (c !== undefined && SIMPLE_ESCAPES.has(c)) return from + 2
  if (c !== 'u') return -1
  for (let k = from + 2; k < from + 6; k++) if (!isHexDigit(src[k])) return -1
  return from + 6
}

/** A regular string: Kotlin's escapes, `${ }` templates, no line breaks. */
function stringEnd(src: string, from: number, state: State, depth: number): number {
  let i = from
  while (i < src.length) {
    const c = src[i]!
    if (c === '\\') {
      i = escapeEnd(src, i)
      if (i < 0) return -1
    } else if (c === '"') {
      return i + 1
    } else if (isLineBreak(c)) {
      return -1
    } else if (src.startsWith('${', i)) {
      i = templateEnd(src, i + 2, state, depth)
      if (i < 0) return -1
    } else {
      i++
    }
  }
  return -1
}

/** A raw string: no escapes, `${ }` templates; it ends at the end of the
 *  first run of three or more quotes, the extra ones being content. */
function rawStringEnd(src: string, from: number, state: State, depth: number): number {
  let i = from
  while (i < src.length) {
    if (src.startsWith('"""', i)) {
      let end = i + 3
      while (src[end] === '"') end++
      return end
    }
    if (src[i] === '\\' && (src[i + 1] === '"' || src[i + 1] === '$')) state.rawStringBackslash = true
    if (src.startsWith('${', i)) {
      i = templateEnd(src, i + 2, state, depth)
      if (i < 0) return -1
    } else {
      i++
    }
  }
  return -1
}

/** The code of a `${ }` template up to its matching brace, or -1. */
function templateEnd(src: string, from: number, state: State, open: number): number {
  let depth = 1
  let i = from
  while (i < src.length) {
    const c = src[i]!
    if (c === '{') {
      depth++
      i++
    } else if (c === '}') {
      depth--
      i++
      if (depth === 0) return i
    } else if (c === '"' || c === "'" || c === '`') {
      i = literalEnd(src, i, state, open)
      if (i < 0) return -1
    } else if (src.startsWith('//', i)) {
      i = lineCommentEnd(src, i)
    } else if (src.startsWith('/*', i)) {
      i = blockCommentEnd(src, i, state)
      if (i < 0) return -1
    } else {
      i++
    }
  }
  return -1
}

const SEGMENT = '(?:`[^`\\n]+`|[\\p{L}\\p{N}_]+)'
/** One whole import directive on its own line of the comment-free text. */
const IMPORT_LINE = new RegExp(String.raw`^import ${SEGMENT}(?:\.${SEGMENT})*(?:\.\*| as ${SEGMENT})?;?$`, 'u')

/**
 * The comment-free text's import directives and the rest of it, as
 * lines. A line that holds anything besides one directive stays code.
 */
export function splitImportLines(text: string): { imports: string[]; rest: string[] } {
  const imports: string[] = []
  const rest: string[] = []
  for (const line of text.split('\n')) (IMPORT_LINE.test(line) ? imports : rest).push(line)
  return { imports, rest }
}

/**
 * The names an import line binds or hides: its alias and the last
 * segment it renames, or only the last segment, each without backticks.
 * Null for a star import, whose names can't be known.
 */
export function importLineNames(line: string): string[] | null {
  const match = new RegExp(`^import (?:${SEGMENT}\\.)*(${SEGMENT}|\\*)(?: as (${SEGMENT}))?;?$`, 'u').exec(line)
  if (!match || match[1] === '*') return null
  const unquote = (name: string) => name.replace(/^`|`$/g, '')
  return [match[1]!, ...(match[2] ? [match[2]] : [])].map(unquote)
}

/** Whether `name` occurs in `text` as a whole identifier, wherever it is. */
export function mentionsIdentifier(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(String.raw`(?<![\p{L}\p{N}_])${escaped}(?![\p{L}\p{N}_])`, 'u').test(text)
}
