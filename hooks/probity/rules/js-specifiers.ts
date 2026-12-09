/**
 * Import specifiers of a JS/TS source file, for `enforceLayeredImports`
 * (issue #253). A best-effort, single-pass lexer, not a parser: it
 * blanks comments, template-literal text and regex literals, and swaps
 * each string literal for a `"#n"` token, so the import forms are
 * matched on code alone.
 *
 * Known limits: in a .tsx/.jsx file, element text is read as code. A
 * `/*` right after a word (`<p>src/*.ts</p>`) is not taken for a
 * comment there, and a `/*` or backtick that never closes is read as
 * plain text, so neither hides the rest of the file. Two backticks in
 * element text still blank what lies between them, and an apostrophe
 * blanks the rest of its line.
 */

/** File extensions read as JS/TS. */
export const JS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'] as const

export const JS_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/

const JSX_FILE = /\.[jt]sx$/

/** Punctuation after which a `/` starts a regex literal, not a division. */
const BEFORE_REGEX_PUNCT = new Set('(,=:[!&|?{};+-*%<>~^')

/** Keywords after which a `/` starts a regex literal. */
const BEFORE_REGEX_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
])

const WORD = /[\w$]/
const SPACE = /\s/

/**
 * Import forms whose specifier is a lone string (or substitution-free
 * template) literal: `import … from 'x'`, `export … from 'x'`,
 * `import 'x'`, `import('x')`, `require('x')` and
 * `import x = require('x')`. `from "x"` is valid only in an import or
 * export declaration, so the keyword is enough to tell it from other
 * code.
 */
const JS_IMPORT =
  /(?<![\w$.])(?:(?:from|import)\s*"#(\d+)"|(?:import|require)\s*\(\s*"#(\d+)"\s*[,)])/g

/** `/// <reference path="…" />`: a file dependency, relative to the file. */
const TRIPLE_SLASH_PATH = /^[ \t]*\/\/\/[ \t]*<reference\s+path\s*=\s*(["'])(.*?)\1/gm

type Lexed = { code: string; strings: string[] }

function lex(source: string, jsx: boolean): Lexed {
  const strings: string[] = []
  const parts: string[] = []
  let i = 0
  let depth = 0
  // Brace depth outside each open `${`, innermost last.
  const substitutions: number[] = []
  // The last significant character emitted, and the identifier it ends.
  let lastSig = ''
  let lastWord = ''
  // Whitespace, and a line break in it, since the last significant one.
  let spaced = false
  let newline = false
  // `lastWord` follows `.` or `?.`: a property (`o.in`), not a keyword.
  let property = false
  // A `+` or `-` after an operand on the same line: a second one, right
  // after it, makes `++`/`--` postfix. A line break resets it, as ASI
  // makes `a\n++b` a prefix.
  let pendingPostfix = ''
  // Past this index a `/*` never closes (an unclosed one is read as text).
  const lastClose = source.lastIndexOf('*/')
  // Once one backtick fails to close, so does every later one.
  let templatesClosed = true

  /** The last token is a keyword after which `/` starts a regex
   *  (`return`), not a property that shares its name (`o.return`). */
  function afterKeyword(): boolean {
    return WORD.test(lastSig) && !property && BEFORE_REGEX_WORDS.has(lastWord)
  }

  /** Whether the last significant token ends an operand: a name that
   *  isn't such a keyword, or `)`/`]`. Postfix `!`, `++` and `--` keep
   *  it one, so a `/` after them is a division. */
  function afterOperand(): boolean {
    if (lastSig === ')' || lastSig === ']') return true
    return WORD.test(lastSig) && !afterKeyword()
  }

  function emit(text: string): void {
    parts.push(text)
    for (const c of text) {
      if (SPACE.test(c)) {
        spaced = true
        if (c === '\n') newline = true
        continue
      }
      const sign = c === '+' || c === '-'
      const postfix =
        (c === '!' && !spaced && afterOperand()) ||
        (sign && c === pendingPostfix && lastSig === c && !spaced)
      pendingPostfix = sign && !newline && afterOperand() ? c : ''
      if (postfix) {
        // Reads as the operand it follows.
        lastWord = ''
        lastSig = ')'
        property = false
      } else if (WORD.test(c)) {
        const continues = WORD.test(lastSig) && !spaced
        if (!continues) property = lastSig === '.'
        lastWord = continues ? lastWord + c : c
        lastSig = c
      } else {
        lastWord = ''
        lastSig = c
        property = false
      }
      spaced = false
      newline = false
    }
  }

  function token(value: string): void {
    emit(`"#${strings.length}"`)
    strings.push(value)
  }

  function regexAllowed(): boolean {
    if (lastSig === '') return true
    if (jsx && lastSig === '<') return false
    if (BEFORE_REGEX_PUNCT.has(lastSig)) return true
    return afterKeyword()
  }

  /** Skips template text from `i` to its closing backtick or next `${`. */
  function skipTemplate(): void {
    while (i < source.length) {
      if (source[i] === '\\') i += 2
      else if (source[i] === '`') {
        i += 1
        return
      } else if (source[i] === '$' && source[i + 1] === '{') {
        i += 2
        substitutions.push(depth)
        depth += 1
        return
      } else i += 1
    }
  }

  /** A template from `start` (after its backtick): its text when it has
   *  no substitution, `null` when it has one, `undefined` when it never
   *  closes. Sets `i` past it in the first case. */
  function simpleTemplate(start: number): string | null | undefined {
    let j = start
    let value = ''
    while (j < source.length) {
      const c = source[j]
      if (c === '\\') {
        value += source[j + 1] ?? ''
        j += 2
      } else if (c === '`') {
        i = j + 1
        return value
      } else if (c === '$' && source[j + 1] === '{') {
        return null
      } else {
        value += c
        j += 1
      }
    }
    return undefined
  }

  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? source.length : end
    } else if (
      ch === '/' &&
      next === '*' &&
      !(jsx && WORD.test(lastSig) && !spaced) &&
      lastClose >= i + 2
    ) {
      i = source.indexOf('*/', i + 2) + 2
      emit(' ')
    } else if (ch === '"' || ch === "'") {
      let j = i + 1
      let value = ''
      while (j < source.length && source[j] !== ch && source[j] !== '\n') {
        if (source[j] === '\\') {
          value += source[j + 1] ?? ''
          j += 2
        } else {
          value += source[j]
          j += 1
        }
      }
      i = j + 1
      token(value)
    } else if (ch === '`') {
      const simple = templatesClosed ? simpleTemplate(i + 1) : undefined
      if (typeof simple === 'string') {
        token(simple)
      } else if (simple === undefined) {
        // No unescaped backtick follows, so none later can close either.
        templatesClosed = false
        emit(ch)
        i += 1
      } else {
        i += 1
        emit('``')
        skipTemplate()
      }
    } else if (ch === '/' && regexAllowed()) {
      let j = i + 1
      let inClass = false
      while (j < source.length && source[j] !== '\n') {
        if (source[j] === '\\') j += 1
        else if (source[j] === '[') inClass = true
        else if (source[j] === ']') inClass = false
        else if (source[j] === '/' && !inClass) break
        j += 1
      }
      i = j + 1
      emit('/./')
    } else if (ch === '}' && substitutions.at(-1) === depth - 1) {
      substitutions.pop()
      depth -= 1
      i += 1
      emit('``')
      skipTemplate()
    } else {
      if (ch === '{') depth += 1
      if (ch === '}') depth -= 1
      emit(ch)
      i += 1
    }
  }
  return { code: parts.join(''), strings }
}

/** The specifiers a JS/TS file imports, as written. A triple-slash
 *  reference path is returned file-relative (`./x.d.ts`). */
export function jsSpecifiers(path: string, content: string): string[] {
  const { code, strings } = lex(content, JSX_FILE.test(path))
  const imports = [...code.matchAll(JS_IMPORT)].map((m) => strings[Number(m[1] ?? m[2])]!)
  const references = [...content.matchAll(TRIPLE_SLASH_PATH)].map(([, , ref]) =>
    /^\.\.?\/|^\//.test(ref!) ? ref! : `./${ref}`,
  )
  return [...references, ...imports]
}
