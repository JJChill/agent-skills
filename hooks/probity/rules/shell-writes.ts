import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, posix, relative, resolve } from 'node:path'

import type { Action, RuleEntry, RuleResult } from '@nizos/probity'
import type { Rule } from '@nizos/probity'

import { landedWithin } from './landing.js'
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
 * An inline script (`python3 - <<'EOF'`, `node -e`, `ruby -e`) counts
 * as writing the paths its write calls target: a read of a covered file
 * is not a write (#148). When a target or mode is computed, every path
 * the script names counts, as before, and the denial says how to read
 * the file instead.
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

/**
 * The paths an inline script's write calls target (issue #148), or
 * `null` when the text doesn't show them: a target or mode computed at
 * run time, a call it can't read, or a write API the interpreter's table
 * doesn't cover. `null` keeps the old reading, where every path the
 * script names counts as written.
 */
type Call = { receiver?: string; args: string[] }
type Site = { pattern: RegExp; targets: (call: Call, script: string) => (string | null)[] }

/** The top-level, comma-separated arguments of the call whose `(` is at `open`. */
function callArgs(script: string, open: number): string[] | null {
  const args: string[] = []
  let depth = 0
  let quote = ''
  let start = open + 1
  for (let i = open; i < script.length; i++) {
    const c = script[i]!
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (--depth === 0) {
        const last = script.slice(start, i).trim()
        if (last || args.length) args.push(last)
        return args
      }
    } else if (c === ',' && depth === 1) {
      args.push(script.slice(start, i).trim())
      start = i + 1
    }
  }
  return null
}

const positional = (call: Call, at: number) => call.args.filter((arg) => !/^\w+\s*=[^=]/.test(arg))[at]
const keyword = (call: Call, name: string) =>
  call.args.map((arg) => new RegExp(`^${name}\\s*=\\s*([\\s\\S]+)$`).exec(arg)?.[1]).find(Boolean)

const STRING_LITERAL = /^[rRbBuU]{0,2}(['"`])([^'"`\\$]*)\1$/
const PATH_CALL = /^(?:pathlib\.)?(?:Pure|Posix|Windows)?Path\s*\(([\s\S]*)\)$/

/** A path expression's literal value, through `Path(…)` and one plain
 *  assignment of a name; `null` for anything computed. */
function literalPath(expression: string | undefined, script: string, depth = 0): string | null {
  if (expression === undefined || depth > 4) return null
  const text = expression.trim()
  const literal = STRING_LITERAL.exec(text)
  if (literal) return literal[2]!
  const path = PATH_CALL.exec(text)
  if (path) return literalPath(path[1], script, depth + 1)
  if (!/^[A-Za-z_]\w*$/.test(text)) return null
  if (boundOtherwise(text, script)) return null
  const assignments = [...script.matchAll(new RegExp(`^[ \\t]*(?:(?:const|let|var)\\s+)?${text}\\s*=(?!=)\\s*(.+?);?[ \\t]*$`, 'gm'))]
  if (assignments.length !== 1) return null
  return literalPath(assignments[0]![1], script, depth + 1)
}

/** Whether `name` is bound other than by one plain assignment: a loop,
 *  `with … as`, an import, a parameter, tuple unpacking, or an augmented
 *  or walrus assignment. Its value is then unknown. */
function boundOtherwise(name: string, script: string): boolean {
  const word = `\\b${name}\\b`
  const patterns = [
    `\\bfor\\b[\\w\\s,()]*${word}[\\w\\s,()]*\\b(?:in|of)\\b`,
    `\\bas\\s+${name}\\b`,
    `\\bimport\\b[^\\n]*${word}`,
    `${word}\\s*(?:[-+*/%|&^@]|//|\\*\\*|<<|>>|:)=`,
    `\\b(?:def|function)\\b[^(\\n]*\\([^)]*${word}`,
    `\\blambda\\b[^:\\n]*${word}`,
    `\\([^()\\n]*${word}[^()\\n]*\\)\\s*=>`,
    `${word}\\s*=>`,
  ]
  if (patterns.some((pattern) => new RegExp(pattern).test(script))) return true
  // Tuple unpacking: `a, name = …` or `(name, b) = …` at a statement's start.
  for (const match of script.matchAll(/^[ \t]*(?:(?:const|let|var)\s+)?([\w\s,()[\]{}]*,[\w\s,()[\]{}]*?)\s*=(?!=)/gm)) {
    if (new RegExp(word).test(match[1]!)) return true
  }
  return false
}

/** A literal mode's verdict: true for a write mode, false for a read,
 *  null when the mode is computed. A missing mode is a read. */
function writeMode(mode: string | undefined, script: string): boolean | null {
  if (mode === undefined) return false
  const literal = STRING_LITERAL.exec(mode.trim())
  if (!literal) {
    const named = literalPath(mode, script)
    return named === null ? null : /[wax+]/.test(named)
  }
  return /[wax+]/.test(literal[2]!)
}

const both = (call: Call, script: string) =>
  [literalPath(positional(call, 0), script), literalPath(positional(call, 1), script)]
const first = (call: Call, script: string) => [literalPath(positional(call, 0), script)]
const second = (call: Call, script: string) => [literalPath(positional(call, 1), script)]

/** An open call's targets: none for a read, the path for a write, `null` for a computed mode. */
const opened = (path: string | undefined, mode: string | undefined, script: string) => {
  const write = writeMode(mode, script)
  if (write === null) return [null]
  return write ? [literalPath(path, script)] : []
}

// Table order matters: a call claimed by an earlier site is skipped by
// later ones (`os.unlink` before the `.unlink` of a Path).
const PYTHON_SITES: Site[] = [
  {
    // builtin open, io.open, codecs.open
    pattern: /(?<![\w.])(?:(?:io|codecs|builtins)\.)?open\s*\(/g,
    targets: (call, script) =>
      opened(positional(call, 0) ?? keyword(call, 'file'), keyword(call, 'mode') ?? positional(call, 1), script),
  },
  {
    // os.open(path, flags): a write when the flags can write.
    pattern: /\bos\.open\s*\(/g,
    targets: (call, script) => {
      const flags = positional(call, 1) ?? keyword(call, 'flags') ?? ''
      if (/O_(?:WRONLY|RDWR|CREAT|APPEND|TRUNC)\b/.test(flags)) return first(call, script)
      return /^(?:os\.)?O_RDONLY$/.test(flags.trim()) ? [] : [null]
    },
  },
  { pattern: /\bos\.(?:replace|rename)\s*\(/g, targets: both },
  { pattern: /\bos\.(?:remove|unlink)\s*\(/g, targets: first },
  { pattern: /\bshutil\.copy\w*\s*\(/g, targets: second },
  { pattern: /\bshutil\.move\s*\(/g, targets: both },
  {
    // Path.open(mode)
    pattern: /\.open\s*\(/g,
    targets: (call, script) =>
      call.receiver === undefined ? [null] : opened(call.receiver, keyword(call, 'mode') ?? positional(call, 0), script),
  },
  { pattern: /\.(?:write_text|write_bytes|unlink)\s*\(/g, targets: (call, script) => [literalPath(call.receiver, script)] },
  { pattern: /\.rename\s*\(/g, targets: (call, script) => {
    // Path.rename(target) takes one argument; other renames (a data
    // frame's columns=…) are not file writes the text can place.
    const args = call.args.filter((arg) => !/^\w+\s*=[^=]/.test(arg))
    return args.length === 1 ? [literalPath(call.receiver, script), literalPath(args[0], script)] : [null]
  } },
  { pattern: /\bfileinput\.\w+\s*\(/g, targets: (call) => (call.args.some((arg) => /\binplace\b/.test(arg)) ? [null] : []) },
]

const NODE_SITES: Site[] = [
  { pattern: /\b(?:writeFile|appendFile|createWriteStream|writeTextFile|unlink|rm)(?:Sync)?\s*\(/g, targets: first },
  { pattern: /\bcopyFile(?:Sync)?\s*\(/g, targets: second },
  { pattern: /\brename(?:Sync)?\s*\(/g, targets: both },
  { pattern: /\bopen(?:Sync)?\s*\(/g, targets: (call, script) => opened(positional(call, 0), positional(call, 1), script) },
  { pattern: /\bBun\.write\s*\(/g, targets: first },
]

const RUBY_SITES: Site[] = [
  { pattern: /\b(?:File|IO)\.write\s*\(/g, targets: first },
  { pattern: /\bFile\.open\s*\(/g, targets: (call, script) => opened(positional(call, 0), positional(call, 1), script) },
  { pattern: /\bFileUtils\.(?:cp|copy)\s*\(/g, targets: second },
  { pattern: /\bFileUtils\.(?:mv|move)\s*\(/g, targets: both },
]

function scriptSites(interpreter: string): Site[] | undefined {
  if (/^python/.test(interpreter)) return PYTHON_SITES
  if (/^(?:node|nodejs|bun|deno)$/.test(interpreter)) return NODE_SITES
  if (interpreter === 'ruby') return RUBY_SITES
  return undefined
}

/** The receiver expression before the `.` at `dot`: a name or a literal
 *  `Path('…')` call, not an attribute (`self.path`). */
function receiverBefore(script: string, dot: number): string | undefined {
  const before = script.slice(0, dot)
  const match = /(?<![\w.])((?:pathlib\.)?(?:Pure|Posix|Windows)?Path\s*\(\s*[rRbBuU]{0,2}(['"])[^'"\n]*\2\s*\)|[A-Za-z_]\w*)\s*$/.exec(before)
  return match?.[1]
}

function scriptWriteTargets(interpreter: string, script: string): string[] | null {
  const sites = scriptSites(interpreter)
  if (!sites) return null
  const targets: string[] = []
  let rest = script
  const claimed: [number, number][] = []
  for (const site of sites) {
    for (const match of script.matchAll(site.pattern)) {
      const start = match.index!
      if (claimed.some(([from, to]) => start >= from && start < to)) continue
      const open = start + match[0].length - 1
      const args = callArgs(script, open)
      if (!args) return null
      const receiver = match[0].startsWith('.') ? receiverBefore(script, start) : undefined
      for (const target of site.targets({ receiver, args }, script)) {
        if (target === null) return null
        targets.push(target)
      }
      claimed.push([start, open])
      rest = rest.slice(0, start) + ' '.repeat(open - start) + rest.slice(open)
    }
  }
  // A write API the table didn't read: fall back.
  if (SCRIPT_WRITE_APIS.some((api) => api.test(rest))) return null
  return targets
}

type Heredoc = { body: string; expands: boolean }
type Token = { kind: 'word'; text: string; heredoc?: Heredoc; substitutions: string[] } | { kind: 'op'; text: string }

export type SimpleCommand = {
  words: string[]
  redirects: { op: string; target: string }[]
  stdin: string[]
  /** Heredoc bodies the shell expands (unquoted delimiter): `$(…)` and
   *  backticks in them run (issue #121). */
  expandingStdin: string[]
  /** The commands inside the `$(…)` and backticks the shell runs in this
   *  command's words: not single-quoted ones (issue #138). */
  substitutions: string[]
  inputFiles: string[]
  /** The pipeline stage writing to this command's stdin, if any. */
  pipedFrom?: SimpleCommand
}

/** The end of the `$(…)` opening at `start`: the index after its `)`. */
function substitutionEnd(text: string, start: number): number {
  let depth = 0
  let i = start
  for (; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) break
  }
  return i + 1
}

/** The commands inside the `$(…)` and backticks of text the shell
 *  expands as a whole, like an unquoted heredoc body. */
export function substitutionsIn(text: string): string[] {
  const found: string[] = []
  for (let i = 0; i < text.length; ) {
    if (text[i] === '$' && text[i + 1] === '(') {
      const end = substitutionEnd(text, i)
      found.push(text.slice(i + 2, end - 1))
      i = end
    } else if (text[i] === '`') {
      const close = text.indexOf('`', i + 1)
      const stop = close === -1 ? text.length : close
      found.push(text.slice(i + 1, stop))
      i = stop + 1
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
function tokenize(command: string): Token[] {
  const tokens: Token[] = []
  const pending: { delimiter: string; strip: boolean; target: Heredoc }[] = []
  let word = ''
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
      tokens.push({ kind: 'word', text: word, substitutions })
    }
    word = ''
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
          const end = substitutionEnd(command, i)
          substitutions.push(command.slice(i + 2, end - 1))
          word += command.slice(i, end)
          i = end
          continue
        }
        if (command[i] === '`') {
          const close = command.indexOf('`', i + 1)
          const stop = close === -1 ? command.length : close
          substitutions.push(command.slice(i + 1, stop))
          word += command.slice(i, stop + 1)
          i = stop + 1
          continue
        }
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
      word += text
      inWord = true
      quoted = true
      i = end
      continue
    }
    if (c === '$' && command[i + 1] === '(') {
      const end = substitutionEnd(command, i)
      substitutions.push(command.slice(i + 2, end - 1))
      word += command.slice(i, end)
      i = end
      inWord = true
      continue
    }
    if (c === '`') {
      const end = command.indexOf('`', i + 1)
      const stop = end === -1 ? command.length : end
      substitutions.push(command.slice(i + 1, stop))
      word += command.slice(i, stop + 1)
      inWord = true
      i = stop + 1
      continue
    }
    const op = OPERATORS.find((candidate) => command.startsWith(candidate, i))
    if (op) {
      // `2>` and `1>>`: the digits are a file descriptor, not a word.
      if ((op.startsWith('>') || op.startsWith('<')) && inWord && !quoted && /^\d+$/.test(word)) {
        word = ''
        inWord = false
      }
      endWord()
      tokens.push({ kind: 'op', text: op })
      if (op === '<<' || op === '<<-') expectDelimiter = op
      i += op.length
      continue
    }
    word += c
    inWord = true
    i++
  }
  endWord()
  return tokens
}

function parse(tokens: Token[]): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  const empty = (): SimpleCommand => ({ words: [], redirects: [], stdin: [], expandingStdin: [], substitutions: [], inputFiles: [] })
  let current = empty()
  const flush = (pipe: boolean) => {
    const done = current.words.length || current.redirects.length || current.stdin.length ? current : undefined
    if (done) commands.push(done)
    current = empty()
    if (pipe && done) current.pipedFrom = done
  }
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!
    if (token.kind === 'word') {
      current.words.push(token.text)
      current.substitutions.push(...token.substitutions)
      continue
    }
    if (SEPARATORS.has(token.text)) {
      flush(token.text === '|' || token.text === '|&')
      continue
    }
    const next = tokens[t + 1]
    if (next?.kind !== 'word') continue
    t++
    if (token.text === '<<' || token.text === '<<-') {
      current.stdin.push(next.heredoc?.body ?? '')
      if (next.heredoc?.expands) current.expandingStdin.push(next.heredoc.body)
    } else if (token.text === '<<<') {
      current.stdin.push(next.text)
      current.expandingStdin.push(next.text)
    } else if (token.text === '<') current.inputFiles.push(next.text)
    else if (token.text === '>&' || token.text === '<&') {
      if (!/^(?:\d+|-)$/.test(next.text)) current.redirects.push({ op: '&>', target: next.text })
    } else if (WRITE_REDIRECTS.has(token.text)) current.redirects.push({ op: token.text, target: next.text })
  }
  flush(false)
  return commands
}

/** The simple commands of a shell command line, heredocs read, pipeline
 *  stages linked (`pipedFrom`). Text only: nothing runs. */
export function parseShell(command: string): SimpleCommand[] {
  return parse(tokenize(command))
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s

function nonOptions(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith('-'))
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
    } else if (tool === 'perl' && /^-[a-zA-Z]*e$/.test(arg)) {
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
} {
  const vars = new Map<string, string[]>()
  const found: string[] = []
  const guessed = new Set<string>()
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

  for (const simple of parse(tokenize(command))) {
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
    } else if (name === 'perl' && args.some((arg) => /^-[a-zA-Z]*i/.test(arg))) {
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
      const targets = scriptWriteTargets(name, script)
      if (targets) {
        targets.forEach(add)
        continue
      }
      // The write target isn't in the text: every path the script names
      // counts, and the denial says how to read a covered file instead.
      const before = found.length
      for (const literal of script.matchAll(/(['"])([^'"\n]+)\1/g)) add(literal[2]!)
      args.filter((arg) => !arg.startsWith('-') && !inline.includes(arg)).forEach(add)
      for (const values of vars.values()) values.forEach(add)
      for (const path of found.slice(before)) guessed.add(path)
    }
  }
  const assets = new Set([...assetWrites].filter((path) =>
    BINARY_ASSET.test(path) && !otherWrites.has(path) && !isDirectory(path)))
  return { paths: [...new Set(found)], worktrees, assets, guessed }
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

/** {@link shellWriteTargets}, plus which of them are binary assets (#219, #223)
 *  and which a script only names (#148). */
function scanShellTargets(command: string, root: string, cwd: string): {
  targets: string[]
  assets: Set<string>
  guessed: Set<string>
} {
  const { paths, worktrees, assets, guessed } = scanShellWrites(command, cwd)
  const inside: string[] = []
  const assetTargets = new Set<string>()
  const guessedTargets = new Set<string>()
  for (const absolute of paths) {
    // Judged where the write lands (#221): a symlink at an excluded path
    // can point at an in-scope file.
    const landed = landedWithin(root, absolute)
    const rel = within(root, landed) ?? worktrees.map((tree) => within(tree, absolute)).find(Boolean)
    if (!rel) continue
    inside.push(rel)
    if (assets.has(absolute) && BINARY_ASSET.test(landed)) assetTargets.add(rel)
    if (guessed.has(absolute)) guessedTargets.add(rel)
  }
  return { targets: [...new Set(inside)], assets: assetTargets, guessed: guessedTargets }
}

/** The directory a command runs in: the hook's `PROBITY_SESSION_CWD` when absolute, else `root`. */
function sessionCwd(root: string): string {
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
    const { targets, assets, guessed } = scanShellTargets(action.command, root, sessionCwd(root))
    const scoped = targets.filter((path) =>
      !assets.has(path) && matchers.some((matches) => matches(path) || matches(join(root, path))),
    )
    if (!scoped.length) return { kind: 'pass' }
    const named = scoped.filter((path) => guessed.has(path))
    return {
      kind: 'violation',
      reason:
        `This shell command writes ${scoped.join(', ')}, which Probity's ` +
        'content rules cover. A file changed from the shell (a redirect, ' +
        'sed -i, perl -i, tee, cp/mv, a patch, or a python/node/ruby ' +
        'script) skips those rules. Make the change with the Edit or ' +
        'Write tool (in Kiro, the write tool) so the rules can judge it.' +
        (named.length
          ? ` The script's write target or mode is computed, so every path it names counts as written. ` +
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
