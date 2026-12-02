import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse as parsePath, posix, relative, resolve, sep } from 'node:path'

import type { Action, RuleEntry, RuleResult } from '@nizos/probity'
import type { Rule } from '@nizos/probity'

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
]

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
 * Where a write to `path` lands (#221): every symlink on the way is
 * followed, including a last component that points at a file that
 * doesn't exist yet (a write through it creates the target) and the
 * links in the directories above it. The part that doesn't exist is
 * kept as written. Unlike `realpathSync`, this works for new files and
 * dangling links. After 40 links (a loop), the path is returned as far
 * as it got.
 */
export function resolveLinks(path: string): string {
  const start = resolve(path)
  let current = parsePath(start).root
  const queue = start.slice(current.length).split(sep).filter(Boolean)
  let hops = 0
  while (queue.length) {
    const part = queue.shift()!
    if (part === '.') continue
    if (part === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, part)
    let link: string | undefined
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next)
    } catch {
      return join(next, ...queue)
    }
    if (link === undefined || ++hops > 40) {
      current = next
      continue
    }
    if (isAbsolute(link)) current = parsePath(link).root
    queue.unshift(...link.slice(isAbsolute(link) ? parsePath(link).root.length : 0).split(sep).filter(Boolean))
  }
  return current
}

/** `path`'s realpath, or `path` resolved when it doesn't exist. */
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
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
function scanShellWrites(command: string, cwd: string): { paths: string[]; worktrees: string[]; assets: Set<string>; blind: string[] } {
  const vars = new Map<string, string[]>()
  const found: string[] = []
  // A binary-named path is a binary asset only when every write to it
  // is known to put one file there (#223): a redirect, or a copy whose
  // sources are all binary-named regular files. A directory named
  // `evil.png`, one the command makes first, or a path a script names
  // could hold source files.
  const assetWrites = new Set<string>()
  const otherWrites = new Set<string>()
  const worktrees: string[] = []
  // Links this command makes, link path -> the path it points at (#221).
  const links = new Map<string, string>()
  // Links whose target the command text hides (#221).
  // Each maps to how many times making the link recorded its own path.
  const blindLinks = new Map<string, number>()
  const writeCount = new Map<string, number>()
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
      writeCount.set(path, (writeCount.get(path) ?? 0) + 1)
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
    let args = words.slice(1)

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
    } else if (name === 'cp' || name === 'mv' || name === 'install' || name === 'ln' || name === 'rsync' || name === 'link') {
      // `-t DIR`, `--target-directory DIR`, and the attached forms
      // `-tDIR` and `--target-directory=DIR`, taken out before the flags
      // are read so `-tsrc` isn't read as `-s`.
      let targetDirValue: string | undefined
      const rest: string[] = []
      for (let at = 0; at < args.length; at++) {
        const arg = args[at]!
        const attached = /^--target-directory=(.+)$/.exec(arg) ?? (name !== 'rsync' ? /^-t(.+)$/.exec(arg) : null)
        if ((arg === '-t' && name !== 'rsync') || arg === '--target-directory') {
          targetDirValue = args[++at]
        } else if (attached) {
          targetDirValue = attached[1]
        } else {
          rest.push(arg)
        }
      }
      args = rest
      const paths = nonOptions(args)
      let sources: string[] = []
      let dest: string | undefined
      if (targetDirValue) {
        sources = paths
        dest = `${targetDirValue}/`
      } else if (paths.length >= 2) {
        sources = paths.slice(0, -1)
        dest = paths[paths.length - 1]!
      } else if (name === 'ln' && paths.length === 1) {
        // `ln -s ../x` links into the current directory.
        sources = paths
        dest = './'
      }
      if (dest !== undefined) destination(sources, dest)
      // A link is a way to write its target (#221): `ln`, `link`,
      // `cp -s`/`--symbolic-link` and `cp -l`/`--link`.
      const symbolic = (name === 'ln' && args.some((arg) => arg === '--symbolic' || /^-[a-zA-Z]*s/.test(arg))) ||
        (name === 'cp' && args.some((arg) => arg === '--symbolic-link' || /^-[a-zA-Z]*s/.test(arg)))
      const hard = name === 'link' || (name === 'ln' && !symbolic) ||
        (name === 'cp' && !symbolic && args.some((arg) => arg === '--link' || /^-[a-zA-Z]*l/.test(arg)))
      // `ln -r` takes the target relative to the current directory and
      // rewrites it; otherwise a symlink's target is relative to the link.
      const fromCwd = hard || args.some((arg) => arg === '--relative' || /^-[a-zA-Z]*r/.test(arg)) && name === 'ln'
      if ((symbolic || hard) && dest !== undefined) {
        for (const raw of sources) {
          const expanded = expand(raw)
          // A target the text doesn't show (`"$PWD/…"`, `$(pwd)/…`): a
          // write through this link in the same command is denied.
          const hidden = !expanded.length || expanded.some((text) => text.includes('$(') || text.includes('`'))
          for (const source of hidden ? [raw] : expanded) {
            for (const target of expand(dest)) {
              const intoDir = target.endsWith('/') || isDirectory(resolve(cwd, target))
              const linkPath = resolvePath(intoDir ? join(target, basename(source)) : target)
              if (hidden) {
                blindLinks.set(linkPath, (blindLinks.get(linkPath) ?? 0) + 1)
                continue
              }
              const linked = fromCwd ? resolvePath(source) : resolve(dirname(linkPath), source)
              links.set(linkPath, linked)
              record(linked, false)
            }
          }
        }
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
      for (const literal of script.matchAll(/(['"])([^'"\n]+)\1/g)) add(literal[2]!)
      args.filter((arg) => !arg.startsWith('-') && !inline.includes(arg)).forEach(add)
      for (const values of vars.values()) values.forEach(add)
    }
  }
  // A write at or beneath a link the same command made lands in the
  // link's target, which the hook can't see on disk yet (#221). Repeat
  // for a link to a link, a few levels deep.
  for (let pass = 0; pass < 8 && links.size; pass++) {
    let added = false
    for (const path of [...found]) {
      for (const [link, target] of links) {
        if (path !== link && !path.startsWith(link + sep)) continue
        const mapped = target + path.slice(link.length)
        if (found.includes(mapped)) continue
        found.push(mapped)
        otherWrites.add(mapped)
        added = true
      }
    }
    if (!added) break
  }
  const assets = new Set([...assetWrites].filter((path) =>
    BINARY_ASSET.test(path) && !otherWrites.has(path) && !isDirectory(path)))
  // A write at the link itself counts only beyond the record its creation made.
  const blind = [...new Set(found)].filter((path) => [...blindLinks].some(([link, made]) =>
    path.startsWith(link + sep) || (path === link && (writeCount.get(path) ?? 0) > made)))
  return { paths: [...new Set(found)], worktrees, assets, blind }
}

function within(base: string, absolute: string): string | undefined {
  const rel = relative(base, absolute).split(/[\\/]/).join(posix.sep)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : undefined
}

/**
 * The `root`-relative POSIX paths a shell command run in `cwd` (default:
 * `root`) writes inside `root`; see {@link shellWritePaths}. A path under
 * a worktree the command creates counts relative to that worktree's
 * root, since it is a checkout of the same repository (issue #101).
 */
export function shellWriteTargets(command: string, root: string, cwd: string = root): string[] {
  return scanShellTargets(command, root, cwd).targets
}

/** {@link shellWriteTargets}, plus which of them are binary assets (#219, #223). */
function scanShellTargets(command: string, root: string, cwd: string): { targets: string[]; assets: Set<string>; blind: string[] } {
  const { paths, worktrees, assets, blind } = scanShellWrites(command, cwd)
  const inside: string[] = []
  const assetTargets = new Set<string>()
  for (const absolute of paths) {
    const rel = written(root, absolute) ?? worktrees.map((tree) => within(tree, absolute)).find(Boolean)
    const landed = landsAt(root, absolute)
    // An asset write stays one only where it lands (#221): a binary-named
    // link to a source file puts the bytes in the source file.
    const asset = assets.has(absolute) && (landed === undefined || landed === rel ||
      (BINARY_ASSET.test(landed) && !isDirectory(resolveLinks(absolute))))
    if (rel) {
      inside.push(rel)
      if (asset) assetTargets.add(rel)
    }
    if (landed !== undefined && landed !== rel) {
      inside.push(landed)
      if (asset) assetTargets.add(landed)
    }
  }
  return { targets: [...new Set(inside)], assets: assetTargets, blind }
}

/** `absolute` relative to `root` as written, against `root` or its realpath. */
function written(root: string, absolute: string): string | undefined {
  return within(root, absolute) ?? within(canonical(root), absolute)
}

/** Where a write to `absolute` lands, relative to `root`'s realpath, once links are followed (#221). */
function landsAt(root: string, absolute: string): string | undefined {
  return within(canonical(root), resolveLinks(absolute))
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
 * the content rules judge it. Binary assets (`BINARY_ASSET`) pass, since
 * only the shell can write them: a redirect to a binary-named file, or a
 * copy of binary-named regular files, but never a directory (#223) or a
 * link to another file (#221).
 *
 * Paths match where the write lands (#221): symlinks are followed, a link
 * the command makes counts as a write to its target, and a write action
 * to a path outside every scope that is a symlink into one is denied.
 * Other write actions pass: the content rules judge them.
 *
 * Applies to: command actions (Claude Code's Bash, Kiro's shell
 * through the Kiro shim) and write actions. Relative paths resolve from the session's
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
  const inScope = (path: string) => matchers.some((matches) => matches(path) || matches(join(root, path)))
  return function forbidShellWritesToScopedFiles(action: Action): RuleResult {
    if (action.kind === 'write') {
      // The engine matches the path as written (#221): a link at an
      // excluded or out-of-scope path into a covered file would skip the
      // content rules. A path that is itself in scope is judged already.
      const absolute = resolve(root, action.path)
      const rel = written(root, absolute)
      const landed = landsAt(root, absolute)
      if (landed === undefined || landed === rel || !inScope(landed) || (rel !== undefined && inScope(rel))) {
        return { kind: 'pass' }
      }
      return {
        kind: 'violation',
        reason:
          `${action.path} is a link to ${landed}, which Probity's content ` +
          'rules cover, so this write would change it without them judging ' +
          'it. Edit the file at its own path, where the rules apply.',
      }
    }
    if (action.kind !== 'command') return { kind: 'pass' }
    const { targets, assets, blind } = scanShellTargets(action.command, root, sessionCwd(root))
    const scoped = targets.filter((path) => !assets.has(path) && inScope(path))
    if (blind.length) {
      return {
        kind: 'violation',
        reason:
          `This shell command writes through a link it makes (${blind.join(', ')}) whose target ` +
          'the command text does not show, so Probity cannot tell whether it is a file its content ' +
          'rules cover. Make the link in a command of its own, or write the target at its own path.',
      }
    }
    if (!scoped.length) return { kind: 'pass' }
    return {
      kind: 'violation',
      reason:
        `This shell command writes ${scoped.join(', ')}, which Probity's ` +
        'content rules cover. A file changed from the shell (a redirect, ' +
        'sed -i, perl -i, tee, cp/mv, a patch, or a python/node/ruby ' +
        'script) skips those rules. Make the change with the Edit or ' +
        'Write tool (in Kiro, the write tool) so the rules can judge it.',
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
