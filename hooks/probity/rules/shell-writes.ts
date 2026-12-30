import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, posix, relative, resolve } from 'node:path'

import type { Action, RuleEntry, RuleResult } from '@nizos/probity'
import type { Rule } from '@nizos/probity'

import { landedWithin } from './landing.js'
import { declaresEncoding, hasLoneCarriageReturn, pythonWriteTargets } from './inline-script.js'
import { buildMatcher, isRuleBlock } from './scoping.js'

/**
 * Shell-write screen (issue #79).
 *
 * Probity's content rules judge write actions: Write, Edit and
 * NotebookEdit in Claude Code, the write tool in Kiro. A file changed
 * by a shell command (`sed -i`, `cat > file <<EOF`, `tee`, `cp`, a
 * `python3 - <<'EOF' … open(p, 'w')` script) arrives as a command
 * action, so none of those rules see it. Scripted edits are an
 * ordinary shell idiom, which makes the bypass easy to take by
 * accident.
 *
 * This rule reads a command for the files it writes and denies it when
 * one of them falls inside a files-scoped block, with a redirect to
 * the write tool. It is deterministic and free. It reads the command
 * text only: it does not run it, and it can't see a write made by a
 * script file named on the command line (`python3 tool.py`), through
 * `find -exec`/`xargs`, or to a path computed at run time. Those still
 * pass; see hooks/PROBITY.md.
 *
 * An inline python script (`python3 - <<'EOF'`, `python3 -c`) the
 * screen fully reads counts as writing only the paths its write calls
 * target: a read of a covered file is not a write (#148). Any other
 * script that calls a file-writing API counts every path it names, and
 * the denial says how to read the file instead; see inline-script.ts.
 */

const SEPARATORS = new Set([';', '&&', '||', '|', '|&', '&', '(', ')', '\n', ';;'])
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '<>'])
const OPERATORS = [
  '&>>', '<<<', '<<-', '&&', '||', '|&', ';;', '&>', '>>', '>|', '>&', '<<', '<>', '<&',
  ';', '|', '&', '(', ')', '>', '<',
]
export const COMMAND_PREFIXES = new Set([
  'sudo', 'env', 'command', 'exec', 'time', 'nohup', 'nice', 'builtin',
  'do', 'then', 'else', 'elif', 'if', 'while', 'until', '{', '!',
])
const INTERPRETER = /^(?:python(?:\d[\d.]*)?|node|nodejs|ruby|perl|bun|deno|php)$/

/** Script APIs that write a file, across the interpreters above. */
const SCRIPT_WRITE_APIS = [
  // Python
  /\bopen\s*\([^)]*?,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]/,
  /\.write_(?:text|bytes)\s*\(/,
  /\bshutil\.(?:copy\w*|move)\s*\(/,
  /\bos\.(?:replace|rename)\s*\(/,
  /\bfileinput\.\w+\([^)]*inplace/,
  // Node, Bun, Deno
  /\b(?:writeFile|appendFile|createWriteStream|copyFile|rename|writeTextFile)(?:Sync)?\s*\(/,
  /\bBun\.write\s*\(/,
  // Ruby
  /\b(?:File|IO)\.write\s*\(/,
  /\bFile\.open\s*\([^)]*['"][wa]/,
  /\bFileUtils\.(?:cp|mv|copy|move)\b/,
  // Perl, PHP
  /\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,\s*['"]?\+?>/,
  /\bfile_put_contents\s*\(/,
  // Python deletions, Path.open with a write mode, and an open whose
  // mode is a name, which may hold a write mode (#148)
  /\bos\.(?:remove|unlink)\s*\(/,
  /\.unlink\s*\(/,
  /\.open\s*\(\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]/,
  /\bopen\s*\([^,)]+,\s*(?:mode\s*=\s*)?[A-Za-z_]\w*\s*[,)]/,
]

type Heredoc = { body: string; expands: boolean }

/**
 * Whether a python command's arguments run the inline text: `-c` (what
 * follows is the script's argv), `-` or no operand at all (the script is
 * stdin). A script path or `-m module` runs something else. `-W` and
 * `-X` take a value (#148 review 5).
 */
function runsInlineScript(args: string[]): boolean {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!
    if (/^-[a-zA-Z]*c$/.test(arg) || arg === '-') return true
    if (/^-[a-zA-Z]*m$/.test(arg)) return false
    if (arg === '-W' || arg === '-X') at++
    else if (!arg.startsWith('-')) return false
  }
  return true
}

/** Every run of path characters holding a `/` or `.`, with each of its
 *  tails that still does (`+ACI-src/a.kt` yields `src/a.kt`). Runs over
 *  1,024 characters are cut there. */
function pathTails(script: string): string[] {
  const found: string[] = []
  for (const match of script.matchAll(/[\w./~-]+/g)) {
    const run = match[0].slice(0, 1024)
    for (let at = 0; at < run.length; at++) {
      const tail = run.slice(at)
      if (!/[/.]/.test(tail)) break
      found.push(tail)
    }
  }
  return found
}

/** Every quoted string in a script, read quote by quote (so an empty
 *  `''` doesn't shift the pairing), escapes kept as written. */
function quotedStrings(script: string): string[] {
  const found: string[] = []
  for (let i = 0; i < script.length; i++) {
    const quote = script[i]!
    if (quote !== "'" && quote !== '"' && quote !== '`') continue
    let j = i + 1
    for (; j < script.length && script[j] !== quote && script[j] !== '\n'; j++) {
      if (script[j] === '\\') j++
    }
    if (j > i + 1) found.push(script.slice(i + 1, j))
    i = j
  }
  return found
}
type Token =
  | { kind: 'word'; text: string; heredoc?: Heredoc; substitutions: string[]; expands?: boolean }
  | { kind: 'op'; text: string; wideFd?: boolean }

/** Unquoted text the shell can turn into other words: globs, braces,
 *  variables, substitutions. `@{u}` and `^{commit}` have no comma or `..`, so
 *  they stay as they are. */
const EXPANDS = /[*?[\]{}$`]/
const LITERAL_BRACES = /[@^]\{[-\w]*\}/g
const LEADING_ASSIGNMENT = /^[A-Za-z_]\w*=/
/** The start of a double-quoted expansion that can still give several words:
 *  `$@`, `${a[@]}`, zsh's `$=a`, `${=a}` and `${(f)a}`. Not a default value
 *  that holds such a character (`${a:-(none)}`). */
const SPLITS_IN_QUOTES = /^\$(?:@|[\^~#]*=|\w+\[@|\{[\^~#=]*[=(]|\{[^}:]*@)/

export type SimpleCommand = {
  words: string[]
  redirects: { op: string; target: string }[]
  stdin: string[]
  /** Heredoc bodies the shell expands (unquoted delimiter): `$(…)` and
   *  backticks in them run (issue #121). */
  expandingStdin: string[]
  /** The text of each `<<<` word. */
  hereStrings: string[]
  /** The commands inside the `$(…)` and backticks the shell runs in this
   *  command's words and here-strings: not single-quoted ones (issue #138). */
  substitutions: string[]
  inputFiles: string[]
  /** The first text here the shell could turn into words that `words` doesn't
   *  show (#385): an unquoted expansion, or a redirect zsh or bash reads
   *  otherwise (`<1-2>`, `12>log`, `>&-word`). */
  expands?: string
  /** The pipeline stage writing to this command's stdin, if any. */
  pipedFrom?: SimpleCommand
  /** The `( … )` subshells it runs in, outermost first, numbered as they open. */
  subshells?: number[]
  /** It follows `||`, so it runs only when the command before it failed. */
  orElse?: boolean
  /** It follows `&&`, so it runs only when the command before it worked. */
  andThen?: boolean
  /** It is the first in an arm of a `case`. */
  arm?: boolean
}

/**
 * The end of the `$(…)` opening at `start`: the index after its `)`, where the
 * parentheses balance as plain text. With `quoteAware`, where `closingParen`
 * finds it; `sure` is false when that can't tell.
 */
function substitutionEnd(text: string, start: number, quoteAware = false): { end: number; sure: boolean } {
  const close = quoteAware ? closingParen(text, start) : undefined
  if (close !== undefined) return { end: close, sure: true }
  let depth = 0
  let i = start
  for (; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) break
  }
  return { end: i + 1, sure: !quoteAware }
}

/** The index after the backtick closing the one at `start`: the next one, or
 *  with `quoteAware` the next not written `\``, which is a nested one. */
function backtickEnd(text: string, start: number, quoteAware = false): number {
  let i = start + 1
  while (i < text.length && text[i] !== '`') i += quoteAware && text[i] === '\\' ? 2 : 1
  return Math.min(i, text.length) + 1
}

/** The index after the `)` closing the `$(` at `start`, past quotes, comments
 *  and heredoc bodies (#385). Undefined when there is none, or for syntax with
 *  parentheses of its own (`case`, `${x%)}`). */
function closingParen(text: string, start: number): number | undefined {
  const docs: { delimiter: string; strip: boolean }[] = []
  let depth = 0
  let quoted = false // inside double quotes, where only `$(…)` and backticks nest
  let i = start
  while (i < text.length) {
    const c = text[i]!
    const rest = text.slice(i, i + 200)
    if (c === '\\') i += 2
    else if (c === '`') i = backtickEnd(text, i, true)
    else if (c === '"') {
      quoted = !quoted
      i++
    } else if (i > start && rest.startsWith('$(')) {
      const end = closingParen(text, i)
      if (end === undefined) return undefined
      i = end
    } else if (/^\$\{[^}]*[()'"]/.test(rest)) return undefined
    else if (quoted) i++
    else if (c === "'") {
      const ansi = text[i - 1] === '$'
      i++
      while (i < text.length && text[i] !== "'") i += ansi && text[i] === '\\' ? 2 : 1
      i++
    } else if (c === '#' && /[\s;&|(]/.test(text[i - 1] ?? '')) {
      while (i < text.length && text[i] !== '\n') i++
    } else if (/^case\s/.test(rest) && !/\w/.test(text[i - 1] ?? '')) return undefined
    else if (rest.startsWith('<<<')) i += 3
    else if (rest.startsWith('<<')) {
      const doc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(rest)
      if (!doc) return undefined
      docs.push({ delimiter: (doc[2] ?? doc[3] ?? doc[4])!, strip: doc[1] === '-' })
      i += doc[0].length
    } else if (c === '\n') {
      i++
      for (const { delimiter, strip } of docs.splice(0)) {
        for (let line = ''; line !== delimiter; ) {
          if (i >= text.length) return undefined
          const end = text.indexOf('\n', i)
          const stop = end === -1 ? text.length : end
          line = strip ? text.slice(i, stop).replace(/^\t+/, '') : text.slice(i, stop)
          i = stop + 1
        }
      }
    } else {
      i++
      if (c === '(') depth++
      else if (c === ')' && --depth === 0) return i
    }
  }
  return undefined
}

/** The commands inside the `$(…)` and backticks of text the shell
 *  expands as a whole, like an unquoted heredoc body. */
export function substitutionsIn(text: string): string[] {
  const found: string[] = []
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\\') i += 2 // `\$(` and `` \` `` print as text
    else if (text[i] === '$' && text[i + 1] === '(') {
      const { end } = substitutionEnd(text, i)
      found.push(text.slice(i + 2, end - 1))
      i = end
    } else if (text[i] === '`') {
      const end = backtickEnd(text, i)
      found.push(text.slice(i + 1, end - 1))
      i = end
    } else i++
  }
  return found
}

const ANSI_C_ESCAPES: Record<string, number> = {
  n: 0x0a, t: 0x09, r: 0x0d, a: 0x07, b: 0x08, e: 0x1b, E: 0x1b, f: 0x0c, v: 0x0b,
  '\\': 0x5c, "'": 0x27, '"': 0x22, '?': 0x3f,
}
const utf8 = (text: string) => [...Buffer.from(text, 'utf8')]

/**
 * Decodes the body of a bash `$'…'` string starting at `start` (just past
 * the opening quote). Returns the text and the index after the closing
 * quote. As in bash, `\xHH` and `\NNN` are raw bytes (decoded as UTF-8 at
 * the end), and the word ends at the first NUL. An escape left undecoded
 * (an unknown one like `\\q`, or `\\U` above U+10FFFF, which bash emits as
 * raw bytes) stays as written: safe for matching paths, never a throw.
 */
function ansiC(command: string, start: number): [string, number] {
  const bytes: number[] = []
  let nul = false
  let i = start
  const push = (...values: number[]) => {
    for (const value of values) {
      if (value === 0) nul = true
      if (!nul) bytes.push(value)
    }
  }
  while (i < command.length && command[i] !== "'") {
    const c = command[i]!
    if (c !== '\\' || i + 1 >= command.length) {
      const char = String.fromCodePoint(command.codePointAt(i)!)
      push(...utf8(char))
      i += char.length
      continue
    }
    const next = command[i + 1]!
    const width = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0
    const digits = width ? new RegExp(`^[0-9a-fA-F]{1,${width}}`).exec(command.slice(i + 2))?.[0] : undefined
    const octal = /^[0-7]{1,3}/.exec(command.slice(i + 1))?.[0]
    if (digits) {
      const value = parseInt(digits, 16)
      if (next === 'x') push(value)
      else if (value <= 0x10ffff) push(...(value === 0 ? [0] : utf8(String.fromCodePoint(value))))
      else push(...utf8(command.slice(i, i + 2 + digits.length)))
      i += 2 + digits.length
    } else if (octal) {
      push(parseInt(octal, 8) & 0xff)
      i += 1 + octal.length
    } else if (next === 'c' && command[i + 2] === '\\' && i + 3 < command.length) {
      // `\c\\` and `\c\'`: bash pairs the backslashes before decoding, so the
      // escaped character is the control target and the quote still closes.
      push(command.charCodeAt(i + 3) & 0x1f)
      i += 4
    } else if (next === 'c' && i + 2 < command.length && command[i + 2] !== "'") {
      push(command.charCodeAt(i + 2) & 0x1f)
      i += 3
    } else if (next in ANSI_C_ESCAPES) {
      push(ANSI_C_ESCAPES[next]!)
      i += 2
    } else {
      push(...utf8('\\' + next)) // unknown escapes stay as written, as in bash
      i += 2
    }
  }
  return [Buffer.from(bytes).toString('utf8'), i + 1]
}

/** Splits a shell command into words and operators, reading heredoc
 *  bodies into the word token of their delimiter. Quoting is removed;
 *  `$(…)` and backticks stay inside their word as written, and the ones
 *  outside single quotes are also listed as the word's substitutions. */
function tokenize(command: string, quoteAware: boolean): Token[] {
  const tokens: Token[] = []
  const pending: { delimiter: string; strip: boolean; target: Heredoc }[] = []
  let word = ''
  let bare = '' // the part of the word the shell expands
  let substitutions: string[] = []
  let inWord = false
  let quoted = false
  let expectDelimiter: string | undefined
  let i = 0

  const endWord = () => {
    if (!inWord) return
    if (expectDelimiter) {
      // A quoted delimiter (<<'EOF', <<"EOF", <<\EOF) turns expansion off.
      const target = { body: '', expands: !quoted }
      pending.push({ delimiter: word, strip: expectDelimiter === '<<-', target })
      tokens.push({ kind: 'word', text: word, heredoc: target, substitutions })
      expectDelimiter = undefined
    } else {
      tokens.push({ kind: 'word', text: word, substitutions, expands: EXPANDS.test(bare.replace(LITERAL_BRACES, '')) })
    }
    word = ''
    bare = ''
    substitutions = []
    inWord = false
    quoted = false
  }

  const readHeredocs = () => {
    for (const doc of pending) {
      const lines: string[] = []
      while (i < command.length) {
        const end = command.indexOf('\n', i)
        const line = command.slice(i, end === -1 ? command.length : end)
        i = end === -1 ? command.length : end + 1
        const compared = doc.strip ? line.replace(/^\t+/, '') : line
        if (compared === doc.delimiter) break
        lines.push(line)
      }
      doc.target.body = lines.join('\n')
    }
    pending.length = 0
  }

  while (i < command.length) {
    const c = command[i]!
    if (c === '\n') {
      endWord()
      tokens.push({ kind: 'op', text: '\n' })
      i++
      readHeredocs()
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }
    if (c === '#' && !inWord) {
      while (i < command.length && command[i] !== '\n') i++
      continue
    }
    if (c === '\\') {
      if (command[i + 1] === '\n') {
        i += 2
        continue
      }
      word += command[i + 1] ?? ''
      inWord = true
      quoted = true // `\1>log` writes the word 1; `<<\EOF` turns expansion off
      i += 2
      continue
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      const stop = end === -1 ? command.length : end
      word += command.slice(i + 1, stop)
      inWord = true
      quoted = true
      i = stop + 1
      continue
    }
    if (c === '"') {
      i++
      while (i < command.length && command[i] !== '"') {
        if (command[i] === '$' && command[i + 1] === '(') {
          // A substitution may hold quotes of its own: `"$(cat <<'EOF' …)"`.
          const { end, sure } = substitutionEnd(command, i, quoteAware)
          if (!sure) bare += '$' // what follows may be read wrongly
          substitutions.push(command.slice(i + 2, end - 1))
          word += command.slice(i, end)
          i = end
          continue
        }
        if (command[i] === '`') {
          const end = backtickEnd(command, i, quoteAware)
          substitutions.push(command.slice(i + 1, end - 1))
          word += command.slice(i, end)
          i = end
          continue
        }
        if (command[i] === '$' && SPLITS_IN_QUOTES.test(command.slice(i))) bare += '$'
        if (command[i] === '\\' && /["\\$`]/.test(command[i + 1] ?? '')) i++
        word += command[i]
        i++
      }
      i++
      inWord = true
      quoted = true
      continue
    }
    if (c === '$' && command[i + 1] === "'") {
      // ANSI-C quoting (#191): `$'a\nb'` is one word with a real newline.
      const [text, end] = ansiC(command, i + 2)
      // A NUL ends the whole argument in zsh, and only this string in bash.
      if (/\\(?:0{1,3}(?![0-7])|x0{1,2}(?![\da-f])|u0+(?![\da-f])|c@)/i.test(command.slice(i, end))) bare += '$'
      word += text
      inWord = true
      quoted = true
      i = end
      continue
    }
    if (c === '$' && command[i + 1] === '(') {
      const { end } = substitutionEnd(command, i, quoteAware)
      substitutions.push(command.slice(i + 2, end - 1))
      word += command.slice(i, end)
      bare += '$'
      i = end
      inWord = true
      continue
    }
    if (c === '`') {
      const end = backtickEnd(command, i, quoteAware)
      substitutions.push(command.slice(i + 1, end - 1))
      word += command.slice(i, end)
      bare += '`'
      inWord = true
      i = end
      continue
    }
    const op = OPERATORS.find((candidate) => command.startsWith(candidate, i))
    if (op) {
      // `2>` and `1>>`: the digits are a file descriptor, not a word.
      // zsh reads only one digit that way, so in `12>log` it keeps the word `12`.
      let wideFd = false
      if ((op.startsWith('>') || op.startsWith('<')) && inWord && !quoted && /^\d+$/.test(word)) {
        wideFd = word.length > 1
        word = ''
        bare = ''
        inWord = false
      }
      endWord()
      tokens.push({ kind: 'op', text: op, wideFd })
      if (op === '<<' || op === '<<-') expectDelimiter = op
      i += op.length
      continue
    }
    word += c
    bare += c
    inWord = true
    i++
  }
  endWord()
  return tokens
}

function parse(tokens: Token[]): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  const empty = (): SimpleCommand => ({ words: [], redirects: [], stdin: [], expandingStdin: [], hereStrings: [], substitutions: [], inputFiles: [] })
  let current = empty()
  // `case` until its `esac`; undefined for a `(` that opens no subshell: `f()`, `(a|b)`.
  const open: (number | 'case' | undefined)[] = []
  let opened = 0
  const flush = (pipe: boolean) => {
    const done = current.words.length || current.redirects.length || current.stdin.length ? current : undefined
    if (done) commands.push(done)
    const subshells = open.filter((id) => typeof id === 'number')
    if (done && subshells.length > 0) done.subshells = subshells
    const name = done?.words.find((word) => !COMMAND_PREFIXES.has(word))
    if (name === 'case') open.push('case')
    else if (name === 'esac' && open.at(-1) === 'case') open.pop()
    const { orElse, andThen, arm } = current
    current = empty()
    if (!done) Object.assign(current, orElse && { orElse }, andThen && { andThen }, arm && { arm }) // `&&` ends the line
    if (pipe && done) current.pipedFrom = done
  }
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!
    if (token.kind === 'word') {
      current.words.push(token.text)
      current.substitutions.push(...token.substitutions)
      // Not a brace that opens or closes a group, or `A=$B` before the command.
      const assigns = current.words.every((word) => LEADING_ASSIGNMENT.test(word))
      if (token.expands && !/^[{}]$/.test(token.text) && !assigns) current.expands ??= token.text
      continue
    }
    if (SEPARATORS.has(token.text)) {
      const grouped = current.words.some((word) => !COMMAND_PREFIXES.has(word)) // after `do` or `!`, a `(` opens a subshell
      if (token.text === '(' && grouped) current.expands ??= '(' // a zsh pattern: `(a|b)`
      flush(token.text === '|' || token.text === '|&')
      if (token.text === '||') current.orElse = true
      else if (token.text === '&&') current.andThen = true
      let before = t - 1
      while (tokens[before]?.text === '\n') before--
      const pattern = open.at(-1) === 'case' && (grouped || [';;', 'in'].includes(tokens[before]?.text ?? '')) // `(a)` in a `case`
      if (token.text === '(' && !pattern) open.push(grouped ? undefined : ++opened)
      else if (token.text === ')' && open.at(-1) === 'case') current.arm = true
      else if (token.text === ')') open.pop()
      continue
    }
    const next = tokens[t + 1]
    // zsh takes a `|`, `!` or `&` right after a redirect as part of it (`>&| log`,
    // `>! log`, `>>& log`), so the word that follows is the file, not an argument.
    if (/[<>]/.test(token.text) && next && ['|', '!', '&'].includes(next.text)) current.expands ??= `${token.text}${next.text}`
    if (next?.kind !== 'word') continue
    // zsh reads `<1-2>` as a glob, and `>&-word` closes the output, then has a word.
    const range = token.text === '<' && /^\d*-\d*$/.test(next.text) && tokens[t + 2]?.text.startsWith('>')
    const closes = /^[<>]&$/.test(token.text) && /^-./.test(next.text)
    if (token.wideFd || range || closes) current.expands ??= `${token.text}${next.text}`
    t++
    if (token.text === '<<' || token.text === '<<-') {
      current.stdin.push(next.heredoc?.body ?? '')
      if (next.heredoc?.expands) current.expandingStdin.push(next.heredoc.body)
    } else if (token.text === '<<<') {
      // Its escapes are already read, so what it runs comes from the word itself.
      current.stdin.push(next.text)
      current.hereStrings.push(next.text)
      current.substitutions.push(...next.substitutions)
    } else if (token.text === '<') current.inputFiles.push(next.text)
    else if (token.text === '>&' || token.text === '<&') {
      if (!/^(?:\d+|-)$/.test(next.text)) current.redirects.push({ op: '&>', target: next.text })
    } else if (WRITE_REDIRECTS.has(token.text)) current.redirects.push({ op: token.text, target: next.text })
  }
  flush(false)
  return commands
}

/** The simple commands of a shell command line, heredocs read, pipeline
 *  stages linked (`pipedFrom`). Text only: nothing runs. `quoteAware` ends a
 *  `$(…)` past the quotes and heredocs in it, as most shells do. It can hide a
 *  later command when it or the shell reads those otherwise (bash 3.2 does),
 *  so judge both readings (#385). */
export function parseShell(command: string, { quoteAware = false } = {}): SimpleCommand[] {
  return parse(tokenize(command, quoteAware))
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s

function nonOptions(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith('-'))
}

/**
 * How perl reads one switch bundle (#237): whether it turns on `-i`,
 * and whether it ends in a bare `-e`/`-E`, so the next argument is the
 * script. `-0` and `-l` take digits; `-i` takes the rest as a backup
 * suffix; `-e` with text after it is the script itself; `-M`, `-m`,
 * `-I`, `-x`, `-d`, `-D`, `-V`, `-F` and `-C` take the rest as a value.
 */
function perlSwitches(arg: string): { inPlace: boolean; scriptNext: boolean } {
  const none = { inPlace: false, scriptNext: false }
  if (!/^-[^-]/.test(arg)) return none
  for (let at = 1; at < arg.length; at++) {
    const switchChar = arg[at]!
    if (switchChar === '0') {
      if (/[xX]/.test(arg[at + 1] ?? '')) {
        at++
        while (/[0-9a-fA-F]/.test(arg[at + 1] ?? '')) at++
      } else {
        while (/[0-7]/.test(arg[at + 1] ?? '')) at++
      }
    } else if (switchChar === 'l') {
      while (/[0-7]/.test(arg[at + 1] ?? '')) at++
    } else if (switchChar === 'i') {
      return { inPlace: true, scriptNext: false }
    } else if (switchChar === 'e' || switchChar === 'E') {
      return { inPlace: false, scriptNext: at === arg.length - 1 }
    } else if (/[MmIxdDVFC]/.test(switchChar) || !/[a-zA-Z]/.test(switchChar)) {
      return none
    }
  }
  return none
}

/** The file operands of an in-place `sed` or `perl` call: script
 *  arguments (`-e`/`-f` values, else sed's first operand) and a BSD
 *  `-i ''`/`-i .bak` suffix left out. */
function inPlaceFiles(args: string[], tool: 'sed' | 'perl'): string[] {
  const files: string[] = []
  let scripted = false
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!
    if (/^-[ef]$|^--(?:expression|file)$/.test(arg) || (tool === 'perl' && arg === '-E')) {
      scripted = true
      at++
    } else if (arg === '-i' && tool === 'sed' && /^(?:$|\.)/.test(args[at + 1] ?? '-')) {
      at++
    } else if (/^--(?:expression|file)=/.test(arg)) {
      scripted = true
    } else if (tool === 'perl' && perlSwitches(arg).scriptNext) {
      scripted = true
      at++
    } else if (!arg.startsWith('-')) {
      files.push(arg)
    }
  }
  return tool === 'sed' && !scripted ? files.slice(1) : files
}

/** The diff's file paths, with git's `a/` and `b/` prefixes removed. */
function patchPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(/^(?:\+\+\+|---) (\S+)/gm)) {
    const path = match[1]!
    if (path === '/dev/null') continue
    paths.push(path.replace(/^[ab]\//, ''))
  }
  return paths
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Binary file types: images, fonts, audio, video and PDF. Edit and Write
 * can't write them and no content rule can judge them, so the shell is
 * the only way in (#219). SVG is text, so it isn't here.
 */
const BINARY_ASSET = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|heic|heif|avif|ttf|otf|woff2?|mp3|m4a|wav|aac|ogg|flac|mp4|m4v|mov|webm|pdf)$/i

/**
 * The absolute paths a shell command run in `cwd` writes, as far as the
 * command text shows. For an interpreter script that calls a
 * file-writing API, every path the command mentions counts, since the
 * script may name its target through a variable or an argument.
 */
export function shellWritePaths(command: string, cwd: string): string[] {
  return scanShellWrites(command, cwd).paths
}

/** Options of `git worktree add` that take a value (`-b <branch>`, …). */
const WORKTREE_ADD_VALUE_FLAGS = new Set(['-b', '-B', '--reason'])

/**
 * {@link shellWritePaths}, plus the roots of the worktrees the command
 * creates with `git worktree add` (issue #101). A write there lands in a
 * checkout of the same repository, which doesn't exist yet when the hook
 * runs.
 */
function scanShellWrites(command: string, cwd: string): {
  paths: string[]
  worktrees: string[]
  assets: Set<string>
  /** Paths counted only because a script whose write target the text
   *  doesn't show names them (#148). */
  guessed: Set<string>
  /** Paths an inline interpreter script writes or names (#266). */
  scripted: Set<string>
} {
  const vars = new Map<string, string[]>()
  const found: string[] = []
  const guessed = new Set<string>()
  const scripted = new Set<string>()
  // A binary-named path is a binary asset only when every write to it
  // is known to put one file there (#223): a redirect, or a copy whose
  // sources are all binary-named regular files. A directory named
  // `evil.png`, one the command makes first, or a path a script names
  // could hold source files.
  const assetWrites = new Set<string>()
  const otherWrites = new Set<string>()
  const worktrees: string[] = []
  const start = cwd

  const expand = (text: string): string[] => {
    const ref = /\$\{?([A-Za-z_]\w*)\}?/.exec(text)
    if (!ref) return [text]
    const values = vars.get(ref[1]!)
    if (!values) return []
    return values.flatMap((value) => expand(text.replace(ref[0], value)))
  }
  const resolvePath = (text: string) => resolve(cwd, text.replace(/^~(?=\/)/, process.env.HOME ?? '~'))
  const record = (candidate: string, oneFile: boolean) => {
    for (const text of expand(candidate)) {
      if (!text || text.includes('$(') || text.includes('`')) continue
      const path = resolvePath(text)
      found.push(path)
      ;(oneFile ? assetWrites : otherWrites).add(path)
    }
  }
  // One argument only, so `.forEach(add)` can't pass an index as a flag.
  const add = (candidate: string) => record(candidate, false)
  const destination = (sources: string[], dest: string) => {
    const expanded = sources.flatMap(expand)
    const fileCopy = expanded.length > 0 &&
      expanded.every((source) => BINARY_ASSET.test(source) && isFile(resolvePath(source)))
    for (const target of expand(dest)) {
      if (target.endsWith('/') || isDirectory(resolve(cwd, target))) {
        for (const source of sources) record(join(target, basename(source)), fileCopy)
      } else {
        record(target, fileCopy)
      }
    }
  }

  for (const simple of parseShell(command)) {
    for (const redirect of simple.redirects) record(redirect.target, true)

    let words = [...simple.words]
    while (words.length && ASSIGNMENT.test(words[0]!)) {
      const [, name, value] = ASSIGNMENT.exec(words.shift()!)!
      vars.set(name!, expand(value!))
    }
    while (words.length && (COMMAND_PREFIXES.has(words[0]!) || ASSIGNMENT.test(words[0]!) || /^-/.test(words[0]!))) {
      words.shift()
    }
    if (!words.length) continue
    const name = basename(words[0]!)
    const args = words.slice(1)

    if (name === 'export' || name === 'local' || name === 'declare' || name === 'readonly') {
      for (const arg of args) {
        const assignment = ASSIGNMENT.exec(arg)
        if (assignment) vars.set(assignment[1]!, expand(assignment[2]!))
      }
    } else if (name === 'for') {
      const inAt = args.indexOf('in')
      if (args[0] && inAt !== -1) vars.set(args[0], args.slice(inAt + 1).filter((arg) => arg !== 'do'))
    } else if (name === 'cd') {
      const target = expand(args[0] ?? start)[0]
      if (target) cwd = resolve(cwd, target)
    } else if (name === 'tee') {
      nonOptions(args).forEach(add)
    } else if (name === 'sed' || name === 'gsed') {
      const inPlace = args.some((arg) => /^--in-place/.test(arg) || /^-[a-zA-Z]*i/.test(arg))
      if (inPlace) inPlaceFiles(args, 'sed').forEach(add)
    } else if (name === 'perl' && args.some((arg) => perlSwitches(arg).inPlace)) {
      inPlaceFiles(args, 'perl').forEach(add)
    } else if (name === 'cp' || name === 'mv' || name === 'install' || name === 'ln' || name === 'rsync') {
      const targetDir = args.findIndex((arg) => arg === '-t' || arg === '--target-directory')
      const paths = nonOptions(args)
      if (targetDir !== -1 && args[targetDir + 1]) {
        destination(paths.filter((path) => path !== args[targetDir + 1]), `${args[targetDir + 1]}/`)
      } else if (paths.length >= 2) {
        destination(paths.slice(0, -1), paths[paths.length - 1]!)
      }
    } else if (name === 'dd') {
      for (const arg of args) if (arg.startsWith('of=')) add(arg.slice(3))
    } else if (name === 'truncate') {
      nonOptions(args).forEach(add)
    } else if (name === 'git' && args.includes('worktree')) {
      // `git [-C <dir>] worktree add [options] <path> [<commit-ish>]`
      const dirFlag = args.indexOf('-C')
      const base = dirFlag !== -1 && args[dirFlag + 1] ? resolve(cwd, args[dirFlag + 1]!) : cwd
      const sub = args.slice(args.indexOf('worktree') + 1)
      if (sub[0] === 'add') {
        for (let at = 1; at < sub.length; at++) {
          const arg = sub[at]!
          if (WORKTREE_ADD_VALUE_FLAGS.has(arg)) at++
          else if (!arg.startsWith('-')) {
            for (const path of expand(arg)) worktrees.push(resolve(base, path))
            break
          }
        }
      }
    } else if (name === 'patch' || (name === 'git' && args[0] === 'apply')) {
      const files = name === 'git' ? nonOptions(args.slice(1)) : []
      const patchFile = args.findIndex((arg) => arg === '-i' || arg === '--input')
      if (patchFile !== -1 && args[patchFile + 1]) files.push(args[patchFile + 1]!)
      const texts = [
        ...simple.stdin,
        ...[...files, ...simple.inputFiles].flatMap(expand).map((file) => readText(resolve(cwd, file))),
      ]
      texts.flatMap(patchPaths).forEach(add)
    } else if (INTERPRETER.test(name)) {
      const inline = args.flatMap((arg, at) => (/^-[a-zA-Z]*[ce]$/.test(arg) ? [args[at + 1] ?? ''] : []))
      const script = [...simple.stdin, ...inline].join('\n')
      if (!SCRIPT_WRITE_APIS.some((api) => api.test(script))) continue
      // Text the shell expands (an unquoted heredoc, a here-string, a -c
      // argument) can turn into code python runs and the screen never
      // reads (#148 review 2).
      const expanded =
        simple.substitutions.length > 0 ||
        [...simple.expandingStdin, ...simple.hereStrings].some((text) => /[$`]/.test(text)) ||
        inline.some((text) => /[$`]/.test(text))
      // Python runs one source: the -c argument (ignoring stdin), else the
      // last heredoc or here-string. Several sources joined can open a
      // ''' string in one that hides the real write in another (#148
      // review 4), so only a single-source script is narrowed.
      const singleSource = simple.stdin.length + inline.length === 1
      // And only text python runs (#148 review 5): with a `<` input file, a
      // pipe into it, or a script or module operand, python runs something
      // the screen can't see.
      const runsInline = !simple.inputFiles.length && !simple.pipedFrom && runsInlineScript(args)
      // Only a python script the screen fully reads is narrowed to its
      // write calls' targets (#148); see inline-script.ts.
      const targets = /^python/.test(name) && !expanded && singleSource && runsInline ? pythonWriteTargets(script) : null
      if (targets) {
        const before = found.length
        targets.forEach(add)
        for (const path of found.slice(before)) scripted.add(path)
        continue
      }
      // The write target isn't in the text: every path the script names
      // counts, and the denial says how to read a covered file instead.
      const before = found.length
      for (const literal of script.matchAll(/(['"])([^'"\n]+)\1/g)) add(literal[2]!)
      quotedStrings(script).forEach(add)
      // When python or the shell may not run the text as written (a
      // utf-7 comment, a `$(…)` that prints code), a path can appear
      // unquoted or with a prefix: count every path-like run, and each
      // of its tails.
      if (expanded || declaresEncoding(script) || hasLoneCarriageReturn(script)) pathTails(script).forEach(add)
      args.filter((arg) => !arg.startsWith('-') && !inline.includes(arg)).forEach(add)
      for (const values of vars.values()) values.forEach(add)
      for (const path of found.slice(before)) {
        guessed.add(path)
        scripted.add(path)
      }
    }
  }
  const assets = new Set([...assetWrites].filter((path) =>
    BINARY_ASSET.test(path) && !otherWrites.has(path) && !isDirectory(path)))
  return { paths: [...new Set(found)], worktrees, assets, guessed, scripted }
}

function within(base: string, absolute: string): string | undefined {
  const rel = relative(base, absolute).split(/[\\/]/).join(posix.sep)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : undefined
}

/**
 * The `root`-relative POSIX paths a shell command run in `cwd` (default:
 * `root`) writes inside `root`; see {@link shellWritePaths}. A path under
 * a worktree the command creates counts relative to that worktree's
 * root, since it is a checkout of the same repository (issue #101). A
 * path counts where it lands: through a symlink, the file it points at,
 * when that is inside `root` (issue #221).
 */
export function shellWriteTargets(command: string, root: string, cwd: string = root): string[] {
  return scanShellTargets(command, root, cwd).targets
}

/** {@link shellWriteTargets}, plus which of them are binary assets (#219, #223),
 *  which a script only names (#148) and which an inline script writes (#266). */
function scanShellTargets(command: string, root: string, cwd: string): {
  targets: string[]
  assets: Set<string>
  guessed: Set<string>
  scripted: Set<string>
} {
  const { paths, worktrees, assets, guessed, scripted } = scanShellWrites(command, cwd)
  const inside: string[] = []
  const assetTargets = new Set<string>()
  const guessedTargets = new Set<string>()
  const scriptedTargets = new Set<string>()
  for (const absolute of paths) {
    // Judged where the write lands (#221): a symlink at an excluded path
    // can point at an in-scope file.
    const landed = landedWithin(root, absolute)
    const rel = within(root, landed) ?? worktrees.map((tree) => within(tree, absolute)).find(Boolean)
    if (!rel) continue
    inside.push(rel)
    if (assets.has(absolute) && BINARY_ASSET.test(landed)) assetTargets.add(rel)
    if (guessed.has(absolute)) guessedTargets.add(rel)
    if (scripted.has(absolute)) scriptedTargets.add(rel)
  }
  return { targets: [...new Set(inside)], assets: assetTargets, guessed: guessedTargets, scripted: scriptedTargets }
}

/** The directory a command runs in: the hook's `PROBITY_SESSION_CWD` when absolute, else `root`. */
export function sessionCwd(root: string): string {
  const cwd = process.env.PROBITY_SESSION_CWD
  return cwd && isAbsolute(cwd) ? cwd : root
}

/**
 * Denies a shell command that writes a file inside any of `scopes` —
 * the `files` lists of the config's files-scoped blocks, each with its
 * own `!`-negations — so the edit goes through the write tool, where
 * the content rules judge it. Write actions pass: they are judged
 * already. So do binary assets (`BINARY_ASSET`), which only the shell
 * can write: a redirect to a binary-named file, or a copy of binary-named
 * regular files, but never a directory (#223).
 *
 * Applies to: command actions (Claude Code's Bash, Kiro's shell
 * through the Kiro shim). Relative paths resolve from the session's
 * cwd, which probity-claude passes as `PROBITY_SESSION_CWD`; without it,
 * from `root`.
 */
export function forbidShellWritesToScopedFiles(options: {
  /** The directory the scope globs are relative to; default: the hook
   *  process's working directory, the project root. */
  root?: string
  scopes: readonly (readonly string[])[]
}): Rule {
  const root = options.root ?? process.cwd()
  const matchers = options.scopes.map((globs) => buildMatcher(globs))
  return function forbidShellWritesToScopedFiles(action: Action): RuleResult {
    if (action.kind !== 'command') return { kind: 'pass' }
    const { targets, assets, guessed, scripted } = scanShellTargets(action.command, root, sessionCwd(root))
    const scoped = targets.filter((path) =>
      !assets.has(path) && matchers.some((matches) => matches(path) || matches(join(root, path))),
    )
    if (!scoped.length) return { kind: 'pass' }
    const named = scoped.filter((path) => guessed.has(path))
    // #266: what agents had to work out after a denial.
    return {
      kind: 'violation',
      reason:
        `This shell command writes ${scoped.join(', ')}, which Probity's ` +
        'content rules cover. A file changed from the shell (a redirect, ' +
        'sed -i, perl -i, tee, cp/mv, a patch, or a python/node/ruby ' +
        'script) skips those rules. Make the change with the Edit or ' +
        'Write tool (in Kiro, the write tool)' +
        (scoped.length > 1 ? ', one call per file,' : '') +
        ' so the rules can judge it.' +
        (scoped.some((path) => scripted.has(path))
          ? ' A script that works out the new text can print it, or write it outside ' +
            'the covered paths, for the Edit or Write tool to put in.'
          : '') +
        ' Nothing in this command ran, so any other steps in it (a branch switch, ' +
        'a build, a test) still need running, without the write.' +
        (named.length
          ? ` Probity can't tell from the script which files it writes, so every path it names counts as written. ` +
            `If it only reads ${named.join(', ')}, read that with the Read tool, or copy it outside ` +
            'the covered paths first (cp to /tmp) and have the script read the copy.'
          : ''),
    }
  }
}

/**
 * Puts {@link forbidShellWritesToScopedFiles} first in a preset's
 * entries, screening every files-scoped block's globs. Call it after
 * `withExcludeGlobs`, so excluded paths stay writable from the shell.
 * `enabled: false` returns the entries unchanged.
 */
export function withShellWriteScreen(
  entries: readonly RuleEntry[],
  options: { root?: string; enabled?: boolean } = {},
): RuleEntry[] {
  if (options.enabled === false) return [...entries]
  const scopes = entries.flatMap((entry) => (isRuleBlock(entry) && entry.files ? [[...entry.files]] : []))
  if (!scopes.length) return [...entries]
  return [forbidShellWritesToScopedFiles({ root: options.root, scopes }), ...entries]
}
