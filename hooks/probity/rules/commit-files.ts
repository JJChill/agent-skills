import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

import { canonical, DATA_COMMANDS, gitToplevel, isWithin } from './commit-target.js'
import { COMMAND_PREFIXES, parseShell, type SimpleCommand } from './shell-writes.js'

/**
 * The files a `git commit` command will record, for the path-scoped
 * commit-on-green gate (issue #250). The PreToolUse hook runs before any
 * of the command does, so git's index alone misses `git add x && git
 * commit` and `git commit -m … x`. For a flat command (simple commands
 * joined by `&&`, `;`, newlines, or a pipe into a read-only command), this
 * adds what the command stages or names as a commit pathspec, resolved
 * through git to concrete paths.
 *
 * Anything more complex than a flat list throws
 * {@link UnreadableCommitPaths}, and the gate enforces: a wrong guess
 * there would let a commit through untested, while enforcing costs one
 * test run.
 */
export class UnreadableCommitPaths extends Error {}

function unreadable(why: string): never {
  throw new UnreadableCommitPaths(why)
}

const INDEX_WRITERS = ['apply', 'update-index', 'read-tree', 'restore', 'checkout', 'reset', 'stash', 'merge', 'pull', 'am', 'cherry-pick', 'revert']
// A git command that stages or writes the index, in text that may run as code.
const GIT_TEXT = new RegExp(
  String.raw`\bgit\b[\s\S]*?\s(?:add|stage|rm|mv|commit|${INDEX_WRITERS.join('|')})(?![\w-])`,
)
/** Git subcommands that change neither the working tree nor the index. */
const READ_ONLY_GIT = new Set([
  'status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'branch', 'fetch', 'remote',
  'describe', 'blame', 'grep', 'shortlog', 'tag', 'rev-list', 'cat-file', 'reflog', 'help', 'version',
])
/** Built-in git subcommands that may change the tree but stage nothing
 *  the walk can't see. Any subcommand not known here (an alias, an
 *  extension) makes the command unreadable. */
const TREE_CHANGING_GIT = new Set([
  'switch', 'checkout', 'push', 'init', 'clone', 'worktree', 'clean', 'notes', 'gc', 'prune',
  'submodule', 'sparse-checkout', 'bisect', 'rebase', 'format-patch', 'archive', 'apply', 'cherry-pick', 'revert',
])
// A path inside a `.git` directory, where hooks and config live.
const GIT_DIR_PATH = /(?:^|\/)\.git(?:\/|$)/
// Config keys that change what git runs: aliases and the hooks directory.
const RUNNABLE_CONFIG = /^(?:alias\.|core\.hookspath)/i
/** Commands that write no file in the tree (redirects aside). */
const READ_ONLY = new Set([...DATA_COMMANDS].filter((name) => name !== 'tee' && name !== 'touch' && name !== 'cd'))
/** Shell words that make a command more than a flat list. */
const COMPOUND = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select',
  'function', 'coproc', '{', '}', 'eval', 'trap', 'source', '.', 'alias', 'pushd', 'popd', 'xargs',
])

const COMMIT_SHORT_VALUE = new Set(['m', 'F', 'C', 'c', 't'])
const COMMIT_SHORT_ATTACHED = new Set(['u', 'S'])
const COMMIT_LONG_VALUE = [
  '--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author',
  '--date', '--cleanup', '--fixup', '--squash', '--trailer',
]
const UNREADABLE = /[$`]|^~/
const PLAIN_WORD = /^[A-Za-z_][A-Za-z0-9_]*$/
// The commit-message idiom `"$(cat <<'EOF' … EOF\n)"`, read inside double quotes.
const MESSAGE_SUBSTITUTION = /^\$\(cat <<-?[ \t]*'([A-Za-z_][A-Za-z0-9_]*)'\n/

/**
 * `git switch -c <name>` or `git checkout -b <name>` with nothing else:
 * a branch made at HEAD, which leaves the working tree and index as they
 * were (#345). A start point, a flag or a pathspec may change the tree.
 */
function newBranchAtHead(subcommand: string, rest: string[]): boolean {
  if (rest.length !== 2 || rest[1]!.startsWith('-')) return false
  const flags = subcommand === 'switch' ? ['-c', '-C', '--create', '--force-create'] : subcommand === 'checkout' ? ['-b', '-B'] : []
  return flags.includes(rest[0]!)
}

/** git reads a long option from any prefix of its name (`--upd` is `--update`). */
const abbreviates = (name: string, ...full: string[]) => name.length > 2 && full.some((option) => option.startsWith(name))

/**
 * A command's text with `#` comments removed, when it is a flat list;
 * throws otherwise. Quote-aware. Rejects subshells and groups (`(`, `{`),
 * substitutions other than the commit-message idiom, backticks,
 * parameter expansions in braces, background `&`, `||`, here-strings,
 * and heredocs whose delimiter isn't a plain word (or whose unquoted body
 * could run a substitution). `breaks` collects where the text has a `;` or
 * a newline between commands: past one, a command runs whether or not the
 * one before it worked.
 */
function flatText(command: string, breaks: number[] = []): string {
  let out = ''
  let i = 0
  let pending: { delimiter: string; tabs: boolean; quoted: boolean }[] = []
  // Index just past the delimiter line, from `from` (the start of a line).
  const bodyEnd = (from: string, at: number, delimiter: string, tabs: boolean): number => {
    let j = at
    for (;;) {
      if (j >= from.length) unreadable('unterminated heredoc')
      const end = from.indexOf('\n', j)
      const line = from.slice(j, end < 0 ? from.length : end)
      j = end < 0 ? from.length : end + 1
      if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) return j
    }
  }
  const doubleQuoted = (start: number): number => {
    let j = start + 1
    while (j < command.length) {
      const ch = command[j]!
      if (ch === '\\') j += 2
      else if (ch === '"') return j + 1
      else if (ch === '`') unreadable('backtick')
      else if (ch === '$' && command[j + 1] === '(') {
        const form = MESSAGE_SUBSTITUTION.exec(command.slice(j))
        if (!form) unreadable('substitution')
        const opened = j + form[0].length
        j = bodyEnd(command, opened, form[1]!, form[0].includes('<<-'))
        while (command[j] === ' ' || command[j] === '\t' || command[j] === '\n') j++
        if (command[j] !== ')') unreadable('substitution')
        j++
      } else if (ch === '$' && command[j + 1] === '{') unreadable('parameter expansion')
      else j++
    }
    return unreadable('unterminated double quote')
  }
  while (i < command.length) {
    const ch = command[i]!
    const next = command[i + 1]
    const atWordStart = i === 0 || /[\s;&|<>]/.test(command[i - 1]!)
    if (ch === '\\') {
      out += command.slice(i, i + 2)
      i += 2
    } else if (ch === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) unreadable('unterminated quote')
      out += command.slice(i, end + 1)
      i = end + 1
    } else if (ch === '"') {
      const end = doubleQuoted(i)
      out += command.slice(i, end)
      i = end
    } else if (ch === '#' && atWordStart) {
      const end = command.indexOf('\n', i)
      i = end < 0 ? command.length : end
    } else if (ch === ';') {
      breaks.push(out.length)
      out += ch
      i++
    } else if (ch === '\n') {
      if (!/(?:&&|\|)$/.test(out.trimEnd().slice(-2))) breaks.push(out.length) // else the list goes on
      out += ch
      i++
      for (const { delimiter, tabs, quoted } of pending) {
        const end = bodyEnd(command, i, delimiter, tabs)
        const body = command.slice(i, end)
        if (!quoted && /[$`]/.test(body)) unreadable('expanding heredoc')
        out += body
        i = end
      }
      pending = []
    } else if ('(){}`'.includes(ch)) {
      unreadable(ch)
    } else if (ch === '$' && next !== undefined && '({\'"'.includes(next)) {
      unreadable(`$${next}`)
    } else if (ch === '&') {
      if (next === '&') {
        out += '&&'
        i += 2
        continue
      }
      if (command[i - 1] !== '>' && command[i - 1] !== '<' && next !== '>') unreadable('background &')
      out += ch
      i++
    } else if (ch === '|') {
      if (next === '|' || next === '&') unreadable(`|${next}`)
      out += ch
      i++
    } else if (ch === '<' && next === '<') {
      if (command[i + 2] === '<') unreadable('here-string')
      let j = i + 2
      const tabs = command[j] === '-'
      if (tabs) j++
      while (command[j] === ' ' || command[j] === '\t') j++
      const quote = command[j] === "'" || command[j] === '"' ? command[j]! : ''
      let delimiter: string
      if (quote) {
        const end = command.indexOf(quote, j + 1)
        if (end < 0) unreadable('heredoc delimiter')
        delimiter = command.slice(j + 1, end)
        j = end + 1
      } else {
        delimiter = /^[A-Za-z_][A-Za-z0-9_]*/.exec(command.slice(j))?.[0] ?? ''
        j += delimiter.length
      }
      if (!PLAIN_WORD.test(delimiter) || (j < command.length && !/[\s;&|>]/.test(command[j]!))) {
        unreadable('heredoc delimiter')
      }
      pending.push({ delimiter, tabs, quoted: quote !== '' })
      out += command.slice(i, j)
      i = j
    } else {
      out += ch
      i++
    }
  }
  if (pending.length > 0) unreadable('unterminated heredoc')
  return out
}

/** Which files under a pathspec git may stage: changed (modified or
 *  untracked), modified only (`-u`, a commit pathspec), or every tracked
 *  one (`git rm`, `git mv`). */
type Listing = 'changed' | 'modified' | 'tracked'
type Staging = { dir: string; specs: string[]; listing: Listing; force: boolean }

/** The pathspecs of `git <subcommand> <args>`, and how git reads them. */
function pathspecs(
  subcommand: string,
  args: string[],
): { specs: string[]; wholeTree: boolean; listing: Listing; force: boolean; all: boolean } {
  const specs: string[] = []
  let wholeTree = false
  let listing: Listing = subcommand === 'commit' ? 'modified' : subcommand === 'rm' || subcommand === 'mv' ? 'tracked' : 'changed'
  let force = false
  let all = false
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
      if (abbreviates(name, '--pathspec-from-file')) unreadable(arg)
      if (subcommand === 'commit') {
        if (abbreviates(name, '--interactive', '--patch')) wholeTree = true
        else if (name.length > 3 && '--all'.startsWith(name)) all = true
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
          if (flag === 'a') all = true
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
  return { specs, wholeTree, listing, force, all }
}

/** Index of the command name in the words, past assignments and prefixes such as `sudo`. */
export function commandStart(command: SimpleCommand): number {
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

/** An `add`, `stage`, `rm`, `mv` or `commit`, as run: the command's `at`th.
 *  With `hidesFailure` (`!`, or a pipe after it), what follows runs even if it failed. */
type Step = { dir: string; subcommand: string; args: string[]; specs: string[]; wholeTree: boolean; all: boolean; at: number; hidesFailure: boolean }
/** `andList` numbers the list a command is in: the same for two joined by `&&` alone. */
type Walk = { commits: { dir: string; all: boolean }[]; stagings: Staging[]; written: string[]; steps: Step[]; andList: (at: number) => number }

/** The commits and staging in a flat command, each with the directory it runs in. */
function walk(command: string, sessionDir: string, isTest: (command: string) => boolean): Walk {
  const breaks: number[] = []
  const text = flatText(command, breaks)
  const parts = parseShell(text)
  if (/\bCDPATH\b/.test(command)) unreadable('CDPATH')
  // The gate lists git's own index, not one prepared elsewhere (#258).
  if (/\bGIT_INDEX_FILE=/.test(command)) unreadable('GIT_INDEX_FILE')
  // Parsed only when asked: a long script has many breaks.
  const andList = (at: number) => breaks.filter((end) => parseShell(text.slice(0, end)).length <= at).length
  const found: Walk = { commits: [], stagings: [], written: [], steps: [], andList }
  let dir = sessionDir
  let changedTree = false
  for (const [at, part] of parts.entries()) {
    const start = commandStart(part)
    for (const word of part.words.slice(0, start + 1)) if (COMPOUND.has(word)) unreadable(word)
    for (const inner of part.substitutions) if (!/^cat <<-?[ \t]*'/.test(inner)) unreadable('substitution')
    const name = part.words[start] ?? ''
    const base = name.split('/').pop()!
    const args = part.words.slice(start + 1)
    if (part.pipedFrom && !READ_ONLY.has(base)) unreadable(`pipe into ${name}`)
    const redirected = part.redirects.map(({ target }) => target).filter((target) => target !== '/dev/null')
    const writes = redirected.length > 0
    // Paths this command may write: its redirect targets, and the
    // operands of any command that isn't read-only (`cp`, `chmod`, `tee`).
    const touched = [...redirected, ...(READ_ONLY.has(base) || base === 'git' || base === 'cd' ? [] : args.filter((arg) => !arg.startsWith('-')))]
    for (const path of touched) {
      // A hook or config written here runs inside the commit (#257).
      if (GIT_DIR_PATH.test(path)) unreadable(`writes ${path}`)
      found.written.push(resolve(dir, path))
    }
    if (name === '') {
      changedTree ||= writes
      continue
    }
    if (UNREADABLE.test(name)) unreadable(`command named by ${name}`)
    if (base === 'cd') {
      if (process.env.CDPATH) unreadable('CDPATH')
      const target = args.find((arg) => !/^-[LPe@]+$/.test(arg))
      if (target === undefined || target === '-' || UNREADABLE.test(target)) unreadable(`cd ${target ?? ''}`)
      dir = resolve(dir, target)
      continue
    }
    if (base !== 'git') {
      if (!READ_ONLY.has(base)) {
        // A command that may run text (a shell, an interpreter) and names
        // a git command that stages stages paths this can't read.
        if (GIT_TEXT.test([...part.words, ...part.stdin].join(' '))) unreadable(`git run through ${name}`)
        if (!isTest(part.words.join(' '))) changedTree = true
      }
      changedTree ||= writes
      continue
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
        if (RUNNABLE_CONFIG.test(value)) unreadable(`git -c ${value}`)
      } else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(arg)) unreadable(arg)
      else if (arg === '--namespace' || arg === '--config-env' || arg === '--super-prefix') k++
      else if (!arg.startsWith('-')) break
    }
    const subcommand = args[k]
    const rest = args.slice(k + 1)
    if (subcommand === undefined) continue
    if (UNREADABLE.test(subcommand)) unreadable(`git ${subcommand}`)
    if (['add', 'stage', 'rm', 'mv', 'commit'].includes(subcommand)) {
      const read = pathspecs(subcommand, rest)
      for (const spec of read.specs) if (UNREADABLE.test(spec)) unreadable(spec)
      const specs = read.wholeTree && read.specs.length === 0 ? [':/'] : read.specs
      const hidesFailure = part.words.slice(0, start).includes('!') || parts.some((other) => other.pipedFrom === part)
      found.steps.push({ dir: gitDir, subcommand, args: rest, specs, wholeTree: read.wholeTree, all: read.all, at, hidesFailure })
      if (subcommand === 'commit') found.commits.push({ dir: gitDir, all: read.all })
      if (specs.length > 0) {
        // A wide pathspec stages whatever an earlier command left in the tree.
        const wide = specs.some((spec) => spec.startsWith(':') || /[*?[]/.test(spec) || isDirectory(resolve(gitDir, spec)))
        if (wide && changedTree) unreadable(`${specs.join(' ')} after a command that may change the tree`)
        found.stagings.push({ dir: gitDir, specs, listing: read.listing, force: read.force })
      }
    } else if (subcommand === 'config') {
      // Reading config is harmless; writing it can define an alias or a
      // hooks directory that stages behind the walk's back.
      const reads = rest.some((arg) => /^(?:--get(?:-all|-regexp)?|--list|-l|get|list)$/.test(arg))
      if (!reads || rest.some((arg) => RUNNABLE_CONFIG.test(arg))) unreadable(`git config ${rest.join(' ')}`)
    } else if (!READ_ONLY_GIT.has(subcommand)) {
      const indexWrite =
        (subcommand === 'apply' && rest.some((arg) => arg === '--cached' || arg === '--index')) ||
        (subcommand === 'checkout' && rest.some((arg) => arg === '--' || arg === '-p' || arg === '--patch')) ||
        (subcommand === 'stash' && !['list', 'show'].includes(rest[0] ?? '')) ||
        ((subcommand === 'cherry-pick' || subcommand === 'revert') && rest.some((arg) => arg === '-n' || arg === '--no-commit')) ||
        ['update-index', 'read-tree', 'restore', 'reset', 'merge', 'pull', 'am'].includes(subcommand)
      if (indexWrite) unreadable(`git ${subcommand}`)
      if (!TREE_CHANGING_GIT.has(subcommand)) unreadable(`git ${subcommand} (an alias or unknown subcommand)`)
      if (!newBranchAtHead(subcommand, rest)) changedTree = true
    }
    changedTree ||= writes
  }
  if (found.commits.length === 0) unreadable('no git commit read from the command')
  return found
}

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })

/**
 * The files a `git commit` command will record, relative to the top of
 * the tree it commits into: the staged set, unstaged tracked changes for
 * `-a`, and what the command stages or names as a pathspec (each operand
 * as written, a directory also with a trailing `/`, plus every file git
 * may stage under it). The commit's tree comes from `sessionDir` and the
 * command's `cd`s and `git -C`.
 *
 * Throws, so the gate enforces, when the command isn't a flat list (see
 * {@link flatText}), uses a loop, conditional, function, `eval`, `trap`,
 * `xargs`, `pushd`/`popd` or `CDPATH`, hands a staging git command to
 * another program, names a path, `cd` target or git command with `$`, a
 * backtick or a leading `~`, uses `--pathspec-from-file`, `--git-dir`,
 * `--work-tree` or `git -c alias.…`, writes the index another way
 * (`apply --cached`, `reset`, `restore`, `stash`, `checkout -- path`,
 * `merge`, `pull`, `am`, …), stages a wide pathspec after a command that
 * may change the tree (not `isTest`), runs a git subcommand outside a
 * known list (an alias), writes git config (other than reading it),
 * sets `core.hooksPath`, writes into `.git/` or the hooks directory,
 * stages in another repository than
 * the commit's, or when git can't list the files.
 */
export function commitFiles(command: string, sessionDir: string, isTest: (command: string) => boolean = () => false): string[] {
  const { commits, stagings, written } = walk(command, sessionDir, isTest)
  const topOf = (dir: string): string => {
    const top = gitToplevel(canonical(dir))
    return top ? canonical(top) : unreadable(`no repository at ${dir}`)
  }
  const top = topOf(commits[0]!.dir)
  for (const { dir } of [...commits, ...stagings]) if (topOf(dir) !== top) unreadable(`${dir} is in another repository`)
  // A hook written in the command runs inside the commit and may stage.
  const hooks = canonical(resolve(top, git(top, ['rev-parse', '--git-path', 'hooks']).trim()))
  for (const path of written) if (isWithin(hooks, canonical(path))) unreadable(`writes the hooks directory (${path})`)
  const files = new Set<string>()
  const lines = (output: string, separator: string) => output.split(separator).map((line) => line.trim()).filter(Boolean)
  for (const file of lines(git(top, ['diff', '--cached', '--name-only']), '\n')) files.add(file)
  if (commits.some(({ all }) => all)) for (const file of lines(git(top, ['diff', '--name-only']), '\n')) files.add(file)
  const add = (dir: string, path: string, directory = false) => {
    const rel = relative(top, resolve(dir, path)).split('\\').join('/')
    if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return
    files.add(rel)
    if (directory) files.add(`${rel}/`)
  }
  for (const { dir, specs, listing, force } of stagings) {
    const where = canonical(dir)
    for (const spec of specs) {
      if (!spec.startsWith(':')) add(where, spec, spec.endsWith('/') || isDirectory(resolve(where, spec)))
    }
    const kinds =
      listing === 'tracked' ? ['--cached'] : listing === 'modified' ? ['--modified'] : ['--modified', '--others', ...(force ? [] : ['--exclude-standard'])]
    for (const file of git(where, ['ls-files', '-z', ...kinds, '--', ...specs]).split('\0')) if (file) add(where, file)
  }
  return [...files]
}

// `git add` flags that still take each file whole, as it is on disk.
const WHOLE_FILE_FLAG = /^(?:-[Aufv]+|--(?:all|update|force|verbose))$/

/**
 * Which of the tracked `files`, relative to the top of the working tree
 * at `top`, a `git commit` command records as they are staged now, rather
 * than as they are on disk (#397). Disk versions go in with `-a`, a commit
 * pathspec, or a `git add` before the commit. All of `files` when the
 * command can't be read, makes several commits, or commits elsewhere.
 */
export function committedAsStaged(command: string, sessionDir: string, top: string, files: string[]): string[] {
  try {
    // Any other program is taken as leaving the tree alone: only files
    // that are tracked already are asked about here.
    const { steps, andList } = walk(command, sessionDir, () => true)
    const commit = steps.at(-1)
    if (commit?.subcommand !== 'commit' || commit.wholeTree || steps.filter((step) => step.subcommand === 'commit').length > 1) return files
    // Options that turn `-a` off or make git read pathspecs otherwise.
    if (commit.args.some((arg) => /^--no-al?l?$/.test(arg)) || /-pathspecs\b|_PATHSPECS=/.test(command)) return files
    if (steps.some(({ dir }) => canonical(gitToplevel(dir) ?? '/') !== canonical(top))) return files
    // A file tagged other than `H` (skip-worktree, assume-unchanged) isn't read from disk.
    const tagged = git(top, ['--literal-pathspecs', 'ls-files', '-v', '-z', '--', ...files]).split('\0')
    const ignored = files.filter((file) => !tagged.includes(`H ${file}`))
    if (commit.all) return ignored
    // Read loosely: taking a message for `--include` only blocks more.
    const include = commit.args.some((arg) => /^-(?:[a-zA-Z]*i|-i)/.test(arg))
    if (commit.specs.length > 0 && !include) return ignored
    const fromDisk = new Set<string>()
    const commitList = andList(commit.at)
    for (const { dir, subcommand, args, specs, at, hidesFailure } of steps) {
      const flags = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).filter((arg) => arg.startsWith('-'))
      // An `add` that failed or never ran stops the commit only through `&&`.
      const staged = /^(?:add|stage)$/.test(subcommand) && flags.every((flag) => WHOLE_FILE_FLAG.test(flag)) && !hidesFailure && andList(at) === commitList
      const takesDisk = subcommand === 'commit' || staged
      if (!takesDisk || specs.length === 0) continue
      for (const file of git(dir, ['ls-files', '-z', '--full-name', '--', ...specs]).split('\0')) fromDisk.add(file)
    }
    return files.filter((file) => !fromDisk.has(file) || ignored.includes(file))
  } catch {
    return files
  }
}
