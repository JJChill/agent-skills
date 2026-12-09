import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

import { canonical, DATA_COMMANDS, gitToplevel } from './commit-target.js'
import { COMMAND_PREFIXES, parseShell, type SimpleCommand } from './shell-writes.js'

/**
 * The paths a shell command stages or names for the commit it makes
 * (issue #250). The commit gate's PreToolUse hook runs before any of
 * the command does, so the index alone misses `git add x && git commit`
 * and `git commit -m … x`. This reads `git add`/`git stage`/`git rm`/
 * `git mv` operands and `git commit` pathspecs from the command text,
 * and resolves each through git to the changed files it covers, so a
 * directory, `.`, a glob or `-A` becomes a list of concrete paths.
 *
 * Throws {@link UnreadableCommitPaths} when the command may stage paths
 * that can't be read from its text; the gate then treats the commit as
 * in scope. See {@link sameCommandCommitPaths} for the cases.
 */
export class UnreadableCommitPaths extends Error {}

/** Git subcommands that write the index (or the tree and index) besides staging. */
const INDEX_WRITERS = ['apply', 'update-index', 'read-tree', 'restore', 'checkout', 'reset', 'stash', 'merge', 'pull', 'am', 'cherry-pick', 'revert']
// A git command that stages or writes the index, in text that may run as code.
const GIT_TEXT = new RegExp(
  String.raw`\bgit\b[\s\S]*?\s(?:add|stage|rm|mv|commit|${INDEX_WRITERS.join('|')})(?![\w-])`,
)
/** Git subcommands that change neither the working tree nor the index. */
const READ_ONLY_GIT = new Set([
  'status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'branch', 'fetch', 'remote', 'config',
  'describe', 'blame', 'grep', 'shortlog', 'tag', 'rev-list', 'cat-file', 'reflog', 'help', 'version',
])
/** Commands that write no file in the tree (redirects aside). */
const READ_ONLY = new Set([...DATA_COMMANDS].filter((name) => name !== 'tee' && name !== 'touch'))

const COMMIT_SHORT_VALUE = new Set(['m', 'F', 'C', 'c', 't'])
const COMMIT_SHORT_ATTACHED = new Set(['u', 'S'])
const COMMIT_LONG_VALUE = [
  '--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author',
  '--date', '--cleanup', '--fixup', '--squash', '--trailer',
]
const UNREADABLE = /[$`]|^~/

/** git reads a long option from any prefix of its name (`--upd` is `--update`). */
const abbreviates = (name: string, ...full: string[]) => name.length > 2 && full.some((option) => option.startsWith(name))

/** Which files under a pathspec git may stage: changed (modified or
 *  untracked), modified only (`-u`, a commit pathspec), or every tracked
 *  one (`git rm`, `git mv`). */
type Listing = 'changed' | 'modified' | 'tracked'
type Staging = { dir: string; specs: string[]; listing: Listing; force: boolean; wide: boolean }
type Event =
  | { seq: number; kind: 'stage'; staging: Staging }
  | { seq: number; kind: 'unreadable'; why: string }
  | { seq: number; kind: 'commit' }
  | { seq: number; kind: 'mutates' }

/** The pathspecs of `git <subcommand> <args>`, and how git reads them. */
function pathspecs(
  subcommand: string,
  args: string[],
): { specs: string[]; wholeTree: boolean; listing: Listing; force: boolean; unreadable?: string } {
  const specs: string[] = []
  let wholeTree = false
  let listing: Listing = subcommand === 'commit' ? 'modified' : subcommand === 'rm' || subcommand === 'mv' ? 'tracked' : 'changed'
  let force = false
  const add = subcommand === 'add' || subcommand === 'stage'
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!
    if (arg === '--') {
      specs.push(...args.slice(k + 1))
      break
    }
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0]!
      const attached = arg.includes('=')
      if (abbreviates(name, '--pathspec-from-file')) return { specs, wholeTree, listing, force, unreadable: arg }
      if (subcommand === 'commit') {
        if (abbreviates(name, '--interactive', '--patch')) wholeTree = true
        else if (!attached && abbreviates(name, ...COMMIT_LONG_VALUE)) k++
      } else if (add) {
        if (abbreviates(name, '--all', '--no-ignore-removal', '--interactive', '--patch', '--edit')) wholeTree = true
        if (abbreviates(name, '--update')) {
          wholeTree = true
          listing = 'modified'
        }
        if (abbreviates(name, '--force')) force = true
        if (!attached && abbreviates(name, '--chmod')) k++
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let at = 1; at < arg.length; at++) {
        const flag = arg[at]!
        if (subcommand === 'commit') {
          if (COMMIT_SHORT_VALUE.has(flag)) {
            if (at === arg.length - 1) k++
            break
          }
          if (COMMIT_SHORT_ATTACHED.has(flag)) break
          if (flag === 'p') wholeTree = true
        } else if (add) {
          if ('Aipe'.includes(flag)) wholeTree = true
          if (flag === 'u') {
            wholeTree = true
            listing = 'modified'
          }
          if (flag === 'f') force = true
        }
      }
      continue
    }
    specs.push(arg)
  }
  return { specs, wholeTree, listing, force }
}

/** Index of the command name in the words, past assignments and prefixes such as `sudo`. */
function commandStart(command: SimpleCommand): number {
  let k = 0
  while (k < command.words.length && (/^[A-Za-z_]\w*=/.test(command.words[k]!) || COMMAND_PREFIXES.has(command.words[k]!))) k++
  return k
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** A command line split at its top-level subshells, `( … )`, which scope a
 *  `cd`, skipping heredoc bodies. Null when it can't be split reliably
 *  (unbalanced quotes or parentheses, an unterminated heredoc). */
type Piece = string | Piece[]
function subshells(command: string): Piece[] | null {
  let i = 0
  const skipSingle = () => {
    const end = command.indexOf("'", i + 1)
    if (end < 0) throw new Error('quote')
    i = end + 1
  }
  const skipBacktick = () => {
    let j = i + 1
    while (j < command.length && command[j] !== '`') j += command[j] === '\\' ? 2 : 1
    if (j >= command.length) throw new Error('backtick')
    i = j + 1
  }
  // Heredocs whose bodies start at the next newline.
  let pending: { delimiter: string; tabs: boolean }[] = []
  const heredoc = (): boolean => {
    // At `<<`; a here-string `<<<` has no body.
    if (command[i] !== '<' || command[i + 1] !== '<') return false
    if (command[i + 2] === '<') {
      i += 3
      return true
    }
    let j = i + 2
    const tabs = command[j] === '-'
    if (tabs) j++
    while (command[j] === ' ' || command[j] === '\t') j++
    const quote = command[j] === "'" || command[j] === '"' ? command[j]! : ''
    let delimiter: string
    if (quote) {
      const end = command.indexOf(quote, j + 1)
      if (end < 0) throw new Error('heredoc delimiter')
      delimiter = command.slice(j + 1, end)
      j = end + 1
    } else {
      const word = /^[^\s;&|()<>]+/.exec(command.slice(j))?.[0] ?? ''
      delimiter = word.replace(/[\\'"]/g, '')
      j += word.length
    }
    if (!delimiter) throw new Error('heredoc delimiter')
    pending.push({ delimiter, tabs })
    i = j
    return true
  }
  const newline = (): boolean => {
    if (command[i] !== '\n' || pending.length === 0) return false
    i++
    for (const { delimiter, tabs } of pending) {
      for (;;) {
        if (i >= command.length) throw new Error('unterminated heredoc')
        const end = command.indexOf('\n', i)
        const line = command.slice(i, end < 0 ? command.length : end)
        i = end < 0 ? command.length : end + 1
        if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break
      }
    }
    pending = []
    return true
  }
  const skipSubstitution = (): void => {
    // At `(` after `$`.
    let depth = 0
    while (i < command.length) {
      const ch = command[i]!
      if (ch === '\\') i += 2
      else if (ch === "'") skipSingle()
      else if (ch === '"') skipDouble()
      else if (ch === '`') skipBacktick()
      else if (heredoc() || newline()) continue
      else {
        if (ch === '(') depth++
        if (ch === ')' && --depth === 0) {
          i++
          return
        }
        i++
      }
    }
    throw new Error('substitution')
  }
  function skipDouble(): void {
    i++
    while (i < command.length) {
      const ch = command[i]!
      if (ch === '\\') i += 2
      else if (ch === '"') {
        i++
        return
      } else if (ch === '`') skipBacktick()
      else if (ch === '$' && command[i + 1] === '(') {
        i++
        skipSubstitution()
      } else i++
    }
    throw new Error('double quote')
  }
  const stack: Piece[][] = [[]]
  let start = 0
  const flushText = () => {
    if (i > start) stack[stack.length - 1]!.push(command.slice(start, i))
  }
  try {
    while (i < command.length) {
      const ch = command[i]!
      if (ch === '\\') i += 2
      else if (ch === "'") skipSingle()
      else if (ch === '"') skipDouble()
      else if (ch === '`') skipBacktick()
      else if (ch === '$' && command[i + 1] === '(') {
        i++
        skipSubstitution()
      } else if (heredoc() || newline()) continue
      else if (ch === '(') {
        flushText()
        const group: Piece[] = []
        stack[stack.length - 1]!.push(group)
        stack.push(group)
        start = ++i
      } else if (ch === ')') {
        flushText()
        if (stack.length === 1) return null
        stack.pop()
        start = ++i
      } else i++
    }
  } catch {
    return null
  }
  flushText()
  return stack.length === 1 && pending.length === 0 ? stack[0]! : null
}

/** Every event in `command`, in the order the shell meets it. */
function events(command: string, shellDir: string): Event[] {
  const found: Event[] = []
  let seq = 0
  const unreadable = (why: string) => found.push({ seq, kind: 'unreadable', why })

  const visit = (part: SimpleCommand, dir: string): string => {
    seq++
    for (const inner of part.substitutions) {
      const nested = events(inner, dir)
      if (nested.some((event) => event.kind === 'stage' || event.kind === 'unreadable' || event.kind === 'commit')) {
        unreadable('git in a substitution')
      } else if (nested.some((event) => event.kind === 'mutates')) found.push({ seq, kind: 'mutates' })
    }
    if (part.redirects.some(({ target }) => target !== '/dev/null')) found.push({ seq, kind: 'mutates' })
    const start = commandStart(part)
    const name = part.words[start] ?? ''
    const base = name.split('/').pop()!
    const args = part.words.slice(start + 1)
    if (name === '') return dir
    if (UNREADABLE.test(name)) {
      unreadable(`command named by ${name}`)
      return dir
    }
    if (base === 'cd' || base === 'pushd') {
      const target = args.find((arg) => !arg.startsWith('-') || arg === '-')
      if (target === undefined || target === '-' || UNREADABLE.test(target)) {
        unreadable(`cd ${target ?? ''}`)
        return dir
      }
      return resolve(dir, target)
    }
    if (base === 'popd') {
      unreadable('popd')
      return dir
    }
    if (base !== 'git') {
      if (READ_ONLY.has(base)) return dir
      // A command that may run text (a shell, eval, xargs) and names a
      // git command that stages stages paths this can't read.
      const texts = [...part.words, ...part.stdin]
      for (let from = part.pipedFrom; from; from = from.pipedFrom) texts.push(...from.words, ...from.stdin)
      if (GIT_TEXT.test(texts.join(' '))) unreadable(`git run through ${name}`)
      else found.push({ seq, kind: 'mutates' })
      return dir
    }
    let gitDir = dir
    let k = 0
    for (; k < args.length; k++) {
      const arg = args[k]!
      if (arg === '-C') {
        const value = args[++k] ?? ''
        if (UNREADABLE.test(value)) unreadable(`git -C ${value}`)
        gitDir = resolve(gitDir, value)
      } else if (arg === '-c') {
        const value = args[++k] ?? ''
        if (/^alias\./i.test(value)) unreadable(`git -c ${value}`)
      } else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(arg)) {
        unreadable(arg)
        if (!arg.includes('=')) k++
      } else if (arg === '--namespace' || arg === '--config-env' || arg === '--super-prefix') k++
      else if (!arg.startsWith('-')) break
    }
    const subcommand = args[k]
    const rest = args.slice(k + 1)
    if (subcommand === undefined) return dir
    if (UNREADABLE.test(subcommand)) {
      unreadable(`git ${subcommand}`)
      return dir
    }
    if (subcommand === 'commit') found.push({ seq, kind: 'commit' })
    if (['add', 'stage', 'rm', 'mv', 'commit'].includes(subcommand)) {
      const read = pathspecs(subcommand, rest)
      if (read.unreadable) unreadable(read.unreadable)
      for (const spec of read.specs) if (UNREADABLE.test(spec)) unreadable(spec)
      const specs = read.wholeTree && read.specs.length === 0 ? [':/'] : read.specs
      if (specs.length === 0) return dir
      const wide = specs.some((spec) => spec.startsWith(':') || /[*?[]/.test(spec) || isDirectory(resolve(gitDir, spec)))
      found.push({ seq, kind: 'stage', staging: { dir: gitDir, specs, listing: read.listing, force: read.force, wide } })
      return dir
    }
    if (READ_ONLY_GIT.has(subcommand)) return dir
    const indexWrite =
      (subcommand === 'apply' && rest.some((arg) => arg === '--cached' || arg === '--index')) ||
      (subcommand === 'checkout' && rest.some((arg) => arg === '--' || arg === '-p' || arg === '--patch')) ||
      (subcommand === 'stash' && !['list', 'show'].includes(rest[0] ?? '')) ||
      ((subcommand === 'cherry-pick' || subcommand === 'revert') && rest.some((arg) => arg === '-n' || arg === '--no-commit')) ||
      ['update-index', 'read-tree', 'restore', 'reset', 'merge', 'pull', 'am'].includes(subcommand)
    if (indexWrite) unreadable(`git ${subcommand}`)
    else found.push({ seq, kind: 'mutates' })
    return dir
  }

  const walk = (pieces: Piece[], dir: string) => {
    for (const piece of pieces) {
      // A subshell starts where its parent is, and its `cd` stays inside it.
      if (Array.isArray(piece)) walk(piece, dir)
      else for (const part of parseShell(piece)) dir = visit(part, dir)
    }
  }
  const split = subshells(command)
  if (split) walk(split, shellDir)
  else {
    const parts = parseShell(command)
    const scopedCd = /[()]/.test(command) && parts.some((part) => ['cd', 'pushd'].includes(part.words[commandStart(part)] ?? ''))
    if (scopedCd) unreadable('cd in a command that could not be split at its subshells')
    let dir = shellDir
    for (const part of parts) dir = visit(part, dir)
  }
  return found
}

/**
 * Paths, relative to the top of the repository at `root`, that `command`
 * stages or passes to `git commit` as a pathspec, up to its last `git
 * commit`: each operand as written (a directory also with a trailing
 * `/`), plus every file git may stage under its pathspec. `shellDir` is
 * where the command starts, for its `cd`s and relative paths.
 *
 * Throws, so the gate treats the commit as in scope, when before the
 * last commit the command:
 * - names a path, a `cd` target, a git command or subcommand with `$`,
 *   a backtick or a leading `~`, or uses `--pathspec-from-file`,
 *   `--git-dir`/`--work-tree`, `git -c alias.…`, `popd` or `cd -`;
 * - stages inside `$(…)`, or hands a staging git command to something
 *   that may run it (`xargs`, `sh -c`, `eval`);
 * - writes the index another way (`git apply --cached/--index`,
 *   `update-index`, `read-tree`, `restore`, `checkout … -- path`,
 *   `reset`, `stash`, `merge`, `pull`, `am`, `cherry-pick -n`);
 * - stages a wide pathspec (whole tree, `.`, a directory, a glob, magic)
 *   after a command that may have changed the tree;
 * - or when git can't list the files.
 */
export function sameCommandCommitPaths(command: string, root: string, shellDir: string = root): string[] {
  const top = canonical(gitToplevel(canonical(root)) ?? root)
  const all = events(command, shellDir)
  const lastCommit = all.reduce((last, event) => (event.kind === 'commit' ? event.seq : last), -1)
  const inWindow = all.filter((event) => lastCommit < 0 || event.seq <= lastCommit)
  for (const event of inWindow) {
    if (event.kind === 'unreadable') throw new UnreadableCommitPaths(event.why)
    if (event.kind === 'stage' && event.staging.wide && inWindow.some((other) => other.kind === 'mutates' && other.seq < event.seq)) {
      throw new UnreadableCommitPaths(`${event.staging.specs.join(' ')} after a command that may change the tree`)
    }
  }
  const paths = new Set<string>()
  const add = (dir: string, path: string, directory = false) => {
    const rel = relative(top, resolve(dir, path)).split('\\').join('/')
    if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return
    paths.add(rel)
    if (directory) paths.add(`${rel}/`)
  }
  for (const event of inWindow) {
    if (event.kind !== 'stage') continue
    const { dir, specs, listing, force } = event.staging
    const where = canonical(dir)
    for (const spec of specs) {
      if (!spec.startsWith(':')) add(where, spec, spec.endsWith('/') || isDirectory(resolve(where, spec)))
    }
    const kinds =
      listing === 'tracked' ? ['--cached'] : listing === 'modified' ? ['--modified'] : ['--modified', '--others', ...(force ? [] : ['--exclude-standard'])]
    const listed = execFileSync('git', ['ls-files', '-z', ...kinds, '--', ...specs], {
      cwd: where,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    })
    for (const file of listed.split('\0')) if (file) add(where, file)
  }
  return [...paths]
}
