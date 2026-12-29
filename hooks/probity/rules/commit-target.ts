import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

import { COMMAND_PREFIXES, parseShell, sessionCwd, substitutionsIn, type SimpleCommand } from './shell-writes.js'

/**
 * Which git working tree a `git commit` command records into, so commit
 * gates check that tree rather than the hook's own checkout. Claude Code
 * creates `isolation: "worktree"` sub-agent trees inside the project at
 * .claude/worktrees/<name>/, and a commit there must be judged by that
 * tree's files (issues #39, #57).
 */

// `git commit`, including global options before the subcommand
// (`git -C <dir> commit`, `git -c key=value commit`, `git --no-pager
// commit`), but not plumbing that merely starts with the word
// (`git commit-tree`, `git commit-graph`).
export const GIT_COMMIT =
  /\bgit(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:=\S+)?))*\s+commit(?![\w-])/

// Commands that treat their arguments and stdin as data, never as code:
// `git commit` in an issue body, an echo or a heredoc written to a file
// is not a commit (issue #121). Every other command might run the text
// (a shell, `eval`, `xargs`, `find -exec`, an interpreter), so for those
// the words still count wherever they appear.
export const DATA_COMMANDS = new Set([
  'cat', 'echo', 'printf', 'tee', 'gh', 'glab', 'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail',
  'wc', 'jq', 'yq', 'ls', 'mkdir', 'touch', 'cd', 'pushd', 'popd', 'test', '[', 'true', 'false',
  'sort', 'uniq', 'cut', 'tr', 'diff', 'column', 'base64', 'pbcopy',
])
// git's global options that take a separate value (`git -C <dir> commit`).
export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'])
export function gitSubcommand(args: string[]): string | undefined {
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!
    if (GIT_VALUE_OPTIONS.has(arg)) k++
    else if (!arg.startsWith('-')) return arg
  }
  return undefined
}

/** Where one simple command, run in `shell`, commits: [] when it doesn't. */
function commitsOf(command: SimpleCommand, shell: Shell): Known[] {
  // `$(…)` and backticks run wherever the shell expands them, so judge
  // the command inside: `$(cat <<'EOF' … EOF)` only prints its text.
  const inner = [...command.substitutions, ...command.expandingStdin.flatMap(substitutionsIn)]
  const found = inner.flatMap((text) => commitPlaces(text, { ...shell, depth: shell.depth + 1 }))
  const start = commandStart(command.words)
  const name = basename(command.words[start] ?? '')
  if (name === 'git') {
    return gitSubcommand(command.words.slice(start + 1)) === 'commit' ? [...found, ...gitDirectories(command.words, start, shell)] : found
  }
  if (name === '' || DATA_COMMANDS.has(name)) return found
  // A command that may execute text: its words, its stdin, and whatever a
  // pipeline feeds it.
  const texts: string[] = []
  for (let from: SimpleCommand | undefined = command; from; from = from.pipedFrom) {
    texts.push(...from.words, ...from.stdin)
    // `timeout 60 git -C <dir> commit`, or `echo git … | sh`.
    const { words } = from
    for (const [k, word] of words.entries()) {
      if (basename(word) !== 'git' || gitSubcommand(words.slice(k + 1)) !== 'commit') continue
      const moved = words.includes('env') && words.slice(0, k).some((option) => /^(?:-C|--chdir)/.test(option))
      found.push(...(moved ? [null] : gitDirectories(words, k, shell)))
    }
  }
  if (!GIT_COMMIT.test(texts.join('\n'))) return found
  // `inner` has the substitutions already; reading them again here would
  // never end for a word that is nothing else.
  const read = command.substitutions.filter((sub) => GIT_COMMIT.test(sub))
  const without = (text: string) =>
    read.reduce((rest, sub) => {
      const cut = rest.replaceAll(`$(${sub})`, () => '').replaceAll(`\`${sub}\``, () => '')
      // One that isn't closed was read to the end of the text.
      const open = [`$(${sub}`, `\`${sub}`].map((start) => cut.indexOf(start)).find((at) => at >= 0)
      return cut.slice(0, open)
    }, text)
  for (const text of texts) found.push(...commitPlaces(without(text), { ...shell, depth: shell.depth + 1 }))
  return found.length > 0 ? found : shell.dirs
}

/**
 * Whether a shell command runs `git commit` (issue #121): `git` with
 * `commit` as its subcommand, or the words reaching a command that might
 * execute them. Text that is only data (a heredoc written to a file with
 * `cat`, an `echo`, a `gh` issue body) does not count. When in doubt it
 * counts, so the commit gates fail closed.
 */
export function isGitCommit(command: string): boolean {
  return commitDirectories(command, '/').length > 0
}

/** Each directory `command`, started in `from`, may run `git commit` in (issue #419). */
export function commitDirectories(command: string, from: string): (string | null)[] {
  return commitPlaces(command, startIn([from]))
}

/**
 * For each test run in `command`, started in one of `from`, the directories
 * it may be in (issue #421). `runs` says whether a command's text runs tests.
 */
export function runDirectories(command: string, from: Known[], runs: (text: string) => boolean): Known[][] {
  const found = runPlaces(command, startIn(from), runs)
  if (found.length > 0 || !runs(command)) return found
  // Only the command as a whole reads as a run, so it is where any of its steps is.
  const steps: Known[] = []
  walk(command, startIn(from), (part, shell) => {
    if (!['', 'cd', 'pushd', 'popd'].includes(basename(part.words[commandStart(part.words)] ?? ''))) steps.push(...shell.dirs)
  })
  return [steps.length > 0 ? unique(steps) : [null]]
}

function runPlaces(command: string, from: Shell, runs: (text: string) => boolean): Known[][] {
  if (from.depth > 8) return [[null]] // see commitPlaces
  const found: Known[][] = []
  walk(command, from, (part, shell) => {
    const inner = { ...shell, depth: shell.depth + 1 }
    const read = (texts: string[]) => texts.filter(runs).flatMap((text) => runPlaces(text, inner, runs))
    const substituted = read([...part.substitutions, ...part.expandingStdin.flatMap(substitutionsIn)])
    found.push(...substituted)
    const name = basename(part.words[commandStart(part.words)] ?? '')
    if (substituted.length > 0 || name === '' || DATA_COMMANDS.has(name)) return
    const runner = part.words.findIndex((word) => DIRECTORY_OPTIONS.has(basename(word)))
    // Text for another shell: `bash -c "…"`, or `echo "…" | sh`.
    const texts: string[] = []
    if (runner < 0) for (let at: SimpleCommand | undefined = part; at; at = at.pipedFrom) texts.push(...at.words, ...at.stdin)
    const handed = read(texts.filter((text) => /\s/.test(text)))
    if (handed.length > 0) found.push(...handed)
    else if (runs(part.words.join(' '))) found.push(runnerDirectories(part.words, runner, shell))
  })
  return found
}

/** The options with which a test runner is given its project's directory, or a file in it. */
const DIRECTORY_OPTIONS = new Map([
  ['npm', ['--prefix', '-C']],
  ['pnpm', ['--dir', '-C']],
  ['yarn', ['--cwd']],
  ['bun', ['--cwd']],
  ['npx', ['--prefix']],
  ['vitest', ['--root', '-r', '--dir']],
  ['jest', ['--rootDir', '-c', '--config']],
  ['gradlew', ['--project-dir', '-p']],
  ['gradle', ['--project-dir', '-p']],
  ['swift', ['--package-path']],
  ['xcodebuild', ['-project', '-workspace']],
  ['make', ['--directory', '-C']],
])

/** Where the runner at `words[runner]` tests; the shell's directories for one not listed. */
function runnerDirectories(words: string[], runner: number, shell: Shell): Known[] {
  const before = runner < 0 ? words : words.slice(0, runner)
  if (before.some((word) => basename(word) === 'env') && before.some((word) => /^(?:-C|--chdir)/.test(word))) return [null]
  const at = words.findIndex((word) => /^--path(?:=|$)/.test(word))
  if (at >= 0 && words.some((word) => basename(word) === 'xcresulttool')) {
    // It reads a finished run's result. A bundle kept outside this repository doesn't say whose.
    const bundle = move(shell, words[at]!.split(/=(.*)/s)[1] ?? words[at + 1] ?? '')
    const roots = worktreeRoots(process.cwd())
    return bundle.every((path) => path !== null && owningTree(path, roots) !== null) ? bundle : shell.dirs
  }
  let options: string[] = []
  let within: string | undefined
  for (let k = Math.max(runner, 0); k < words.length; k++) {
    const word = words[k]!
    // `npx vitest`; past `--`, the options are for whatever the script runs.
    if (word === '--') options = ['--root', '--rootDir']
    options = [...options, ...(DIRECTORY_OPTIONS.get(basename(word)) ?? [])]
    let [option, value] = word.split(/=(.*)/s) as [string, string?]
    if (/^-\w[^=]/.test(word) && options.includes(word.slice(0, 2))) [option, value] = [word.slice(0, 2), word.slice(2)]
    if (!options.includes(option)) continue
    value ??= words[k + 1] ?? ''
    // A folder of tests or a config file places the run only when no option gives the project.
    if (!['--dir', '-c', '--config'].includes(option)) return move(shell, value)
    if (!value.startsWith('{')) within ??= value
  }
  return within === undefined ? shell.dirs : move(shell, within)
}

/** A directory or a variable's value; null when the command's text doesn't show it. */
export type Known = string | null
/** What a command starts from. Several values are the ones it may have. */
type Shell = {
  dirs: Known[]
  vars: Map<string, Known[]>
  /** Where `cd -` goes. */
  previous: Known[]
  /** Where each `popd` goes, the next one last. */
  stack: Known[][]
  /** How many commands' texts it is inside. */
  depth: number
  /** How it is if the later steps of the current `&&` list don't run. */
  skipped?: Shell | undefined
}
/** Commands that set the variables in their arguments. */
const ASSIGNERS = new Set(['export', 'declare', 'local', 'readonly', 'typeset'])
/** Commands taken to work, so that what follows them after `&&` runs. */
const SURE_COMMANDS = new Set(['', ':', 'true', 'cd', 'pushd', 'popd', 'echo', 'printf', 'export', 'set'])
/** A shell that may be any of `shells`; the first one's stack stands. */
function merged(shells: Shell[]): Shell {
  const vars = new Map<string, Known[]>()
  // Where one of them doesn't set a variable, it has the session's value.
  for (const name of new Set(shells.flatMap((shell) => [...shell.vars.keys()]))) {
    vars.set(name, unique(shells.flatMap((shell) => shell.vars.get(name) ?? [null])))
  }
  return { ...shells[0]!, dirs: unique(shells.flatMap(({ dirs }) => dirs)), vars, skipped: undefined }
}
const startIn = (dirs: Known[]): Shell => ({ dirs, vars: new Map(), previous: [null], stack: [], depth: 0 })
const copyOf = (shell: Shell): Shell => ({ ...shell, vars: new Map(shell.vars) })

/** `values` once each. Past what a command would plausibly mean, unknown: a
 *  loop can multiply them until the hook runs out of memory. */
function unique(values: Known[]): Known[] {
  const each = [...new Set(values.map((value) => (value !== null && value.length > 4096 ? null : value)))]
  return each.length > 64 ? [null] : each
}

function commitPlaces(command: string, from: Shell): Known[] {
  if (!GIT_COMMIT.test(command)) return []
  // Text whose brackets don't balance can read as itself again, without end.
  if (from.depth > 8) return from.dirs
  const found: Known[] = []
  walk(command, from, (part, shell) => found.push(...commitsOf(part, shell)))
  return unique(found)
}

/** Calls `visit` with each simple command in `command` and the shell it runs in. */
function walk(command: string, from: Shell, visit: (part: SimpleCommand, shell: Shell) => void): void {
  let shell = copyOf(from)
  let last = '' // the command before
  // Each open `if` or `case`: how it started, how its earlier branches ended,
  // and whether no branch at all may run (not once it has an `else`).
  const branches: { start: Shell; ended: Shell[]; skippable: boolean }[] = []
  const outside: { subshell: number; shell: Shell }[] = [] // each open subshell, and what it left
  for (const part of parseShell(command)) {
    const inside = part.subshells ?? []
    while (outside.length > 0 && !inside.includes(outside.at(-1)!.subshell)) shell = outside.pop()!.shell
    const enters = inside.length > outside.length
    // How the shell is if a step of the list so far failed.
    const failed = () => (!shell.skipped ? shell : SURE_COMMANDS.has(last) ? shell.skipped : merged([shell.skipped, shell]))
    const inner = enters && part.orElse ? failed() : shell
    for (const subshell of inside.slice(outside.length)) {
      outside.push({ subshell, shell })
      shell = { ...copyOf(inner), skipped: undefined }
    }
    const start = commandStart(part.words)
    const name = basename(part.words[start] ?? '')
    const args = part.words.slice(start + 1)
    // After `||`, how the shell is if what came before worked, so this doesn't run.
    let worked: Shell | undefined
    // Past the end of a `&&` list, the steps after one that may fail may not have run.
    if (part.andThen) {
      if (!enters && !SURE_COMMANDS.has(last)) shell.skipped = copyOf(failed())
    } else if (part.orElse && !enters) {
      worked = { ...shell, skipped: undefined }
      shell = { ...copyOf(failed()), skipped: undefined }
    } else if (shell.skipped) {
      const held = part.words.slice(0, start).some((word) => word === 'then' || word === 'do')
      shell = held ? { ...shell, skipped: undefined } : merged([shell, shell.skipped])
    }
    last = name
    // Each branch of an `if` or `case` starts where that did, and what follows it may be after any of them.
    const nextBranch = (otherwise: boolean) => {
      const branch = branches.at(-1)
      if (!branch) return
      branch.ended.push(shell)
      shell = copyOf(branch.start)
      if (otherwise) branch.skippable = false
    }
    if (part.arm) nextBranch(false)
    for (const word of part.words.slice(0, start)) {
      if (word === 'if' || word === 'while' || word === 'until') branches.push({ start: copyOf(shell), ended: [], skippable: true })
      else if (word === 'elif' || word === 'else') nextBranch(word === 'else')
    }
    if (name === 'case' || name === 'for') branches.push({ start: copyOf(shell), ended: [], skippable: true })
    if (name === 'fi' || name === 'esac' || name === 'done') {
      const branch = branches.pop()
      if (branch) shell = merged([shell, ...branch.ended, ...(branch.skippable ? [branch.start] : [])])
    }
    visit(part, shell)
    if (name === 'cd' || name === 'pushd' || name === 'popd') {
      const target = args.find((arg) => arg === '-' || !arg.startsWith('-'))
      const moved =
        name === 'popd' ? (shell.stack.at(-1) ?? [null])
        : target === '-' ? shell.previous
        : name === 'pushd' && target === undefined ? [null] // it swaps the top two
        : move(shell, target ?? '~')
      if (name === 'pushd') shell.stack = [...shell.stack, shell.dirs]
      else if (name === 'popd') shell.stack = shell.stack.slice(0, -1)
      shell.previous = shell.dirs
      shell.dirs = moved
    } else if ((name === 'eval' || name === 'function') && /\b(?:cd|pushd|popd)\b/.test(args.join(' '))) shell.dirs = [null]
    else if (name === 'for') shell.vars.set(args[0] ?? '', unique(args.slice(2).flatMap((value) => expand(value, shell))))
    else if (name === 'unset') for (const variable of args) shell.vars.delete(variable)
    else if (name === 'read') for (const variable of args) shell.vars.set(variable, [null])
    else if (name === '' || ASSIGNERS.has(name) || /^\w+\+=/.test(part.words[start]!)) {
      for (const word of part.words) {
        const [, variable, added, value] = /^(\w+)(\+?)=(.*)$/s.exec(word) ?? []
        if (variable !== undefined) shell.vars.set(variable, added ? [null] : expand(value!, shell))
      }
    }
    if (worked) shell = name === 'exit' || name === 'return' ? worked : merged([worked, shell])
  }
}

/** The directories `target` names from where the shell is. */
function move(shell: Shell, target: string): Known[] {
  return unique(
    shell.dirs.flatMap((dir) =>
      expand(target, { ...shell, dirs: [dir] }).map((path) =>
        path !== null && isAbsolute(path) ? resolve(path) : path === null || dir === null ? null : resolve(dir, path),
      ),
    ),
  )
}

/** The values `text` may have once the shell has expanded it. */
function expand(text: string, { dirs, vars }: Shell): Known[] {
  let values: Known[] = ['']
  const spelled = text
    .replace(/^~(?=\/|$)/, () => '$HOME')
    .replaceAll('$(pwd)', () => '$PWD')
    .replaceAll('$(mktemp -d)', () => '/dev/null/mktemp') // new, so no tree that is known
    .replace(/\$\(git rev-parse --show-toplevel(?: 2> ?\/dev\/null)?\)/g, () => TOPLEVEL)
  for (const piece of spelled.split(/(\$\w+|\$\{\w+\}|\$\(toplevel\))/)) {
    const name = /^\$\{?(\w+)\}?$/.exec(piece)?.[1]
    const read =
      piece === TOPLEVEL ? dirs.map((dir) => dir && gitToplevel(dir))
      : name === undefined ? [/[$`*?]|\{[^}]*,/.test(piece) ? null : piece] // a glob or a list the shell fills in
      : name === 'PWD' ? dirs
      : vars.get(name)?.length ? vars.get(name)!
      : [name === 'HOME' ? (process.env.HOME ?? null) : null]
    values = unique(values.flatMap((before) => read.map((next) => (before === null || next === null ? null : before + next))))
  }
  return values
}
const TOPLEVEL = '$(toplevel)'

/** Where the `git` at `words[start]` works: null when its text gives only a
 *  git directory, or sets it in the environment. */
function gitDirectories(words: string[], start: number, shell: Shell): Known[] {
  let at = shell
  let bare =
    shell.vars.has('GIT_DIR') || shell.vars.has('GIT_WORK_TREE') ||
    words.slice(0, start).some((word) => /^GIT_(?:DIR|WORK_TREE)=/.test(word))
  let workTree: string | undefined
  for (let k = start + 1; words[k]?.startsWith('-'); k++) {
    const [option, attached] = words[k]!.split(/=(.*)/s) as [string, string?]
    const value = GIT_VALUE_OPTIONS.has(option) ? (attached ?? words[++k] ?? '') : ''
    if (option === '-C') at = { ...at, dirs: move(at, value) }
    else if (option === '--git-dir') bare = value !== '.git'
    else if (option === '--work-tree') workTree = value
  }
  if (workTree !== undefined) return move(at, workTree)
  return bare ? [null] : at.dirs
}

/** Index of the command name in `words`, past assignments and prefixes such as `sudo`. */
function commandStart(words: string[]): number {
  let k = 0
  while (k < words.length && (/^[A-Za-z_]\w*=/.test(words[k]!) || COMMAND_PREFIXES.has(words[k]!))) k++
  return k
}

export function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * The toplevel (canonical) of each working tree `command` commits into, as
 * far as its text and git say.
 */
export function commitTrees(command: string, from: string = sessionCwd(process.cwd())): string[] {
  const tops = commitDirectories(command, from).map((dir) => (dir === null ? null : gitToplevel(dir)))
  return [...new Set(tops.filter((top) => top !== null).map(canonical))]
}

export function gitToplevel(dir: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

/** True when `child` is `parent` itself or lies below it. */
export function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/**
 * The trees a gate for `base` checks when `command` commits: the toplevel of
 * each working tree it commits into that is nested strictly inside `base` (a
 * linked worktree or submodule below the project), and null, meaning "check
 * `base` as usual", for a commit anywhere else or one that can't be placed.
 */
export function nestedCommitTrees(command: string, base: string, from?: string): (string | null)[] {
  const outer = canonical(base)
  const trees = commitTrees(command, from).map((tree) => (outer !== tree && isWithin(outer, tree) ? tree : null))
  return trees.length > 0 ? [...new Set(trees)] : [null]
}

/** Every working tree of the repository `dir` is in (`git worktree list`), canonical; [] when git can't say. */
export function worktreeRoots(dir: string): string[] {
  try {
    return execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => canonical(line.slice('worktree '.length)))
  } catch {
    return []
  }
}

/** The tree among `roots` that holds `path` (the deepest, so a nested worktree wins), or null. */
export function owningTree(path: string, roots: string[]): string | null {
  const target = canonical(path)
  return roots
    .filter((root) => isWithin(root, target))
    .reduce<string | null>((deepest, root) => (deepest && deepest.length >= root.length ? deepest : root), null)
}

/**
 * The directory a command says it runs in: a leading `cd <absolute dir>`
 * followed by `&&` or `;`. Null when it doesn't say, or says it relative to a
 * directory the transcript doesn't record.
 */
export function leadingCdDirectory(command: string): string | null {
  const cd = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/)
  const dir = cd?.[1]?.replace(/^(['"])(.*)\1$/, '$2')
  return dir && isAbsolute(dir) ? dir : null
}

/** Splits on top-level `;`, `&&`, `||`, `|`, background `&`, and
 *  newlines, quote-aware, without splitting a redirect's `&` (`2>&1`).
 *  Shared by the Gradle (Kotlin) and JS test-command checks. */
export function splitTopLevelCommands(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      current += ch
      if (ch === quote && command[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    const isRedirectAmpersand =
      ch === '&' &&
      (command[i - 1] === '>' ||
        command[i - 1] === '<' ||
        command[i + 1] === '>')
    if ('\n|;&'.includes(ch) && !isRedirectAmpersand) {
      if ('|&'.includes(ch) && command[i + 1] === ch) i++
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  segments.push(current)
  return segments
}
