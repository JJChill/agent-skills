import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'

import { commandStart } from './commit-files.js'
import { GIT_VALUE_OPTIONS, isGitCommit } from './commit-target.js'
import { parseShell } from './shell-writes.js'

type Aliases = ReadonlyMap<string, string>

/** How many aliases of aliases are followed; it also ends an alias that leads back to itself. */
const MAX_DEPTH = 5

/** git's own commands that people run. git ignores an alias with such a name, so none is looked up. */
const GIT_COMMANDS = new Set(
  (
    'add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore checkout ' +
    'checkout-index cherry cherry-pick clean clone commit commit-graph commit-tree config count-objects describe diff ' +
    'diff-files diff-index diff-tree difftool fast-export fast-import fetch for-each-ref format-patch fsck gc grep ' +
    'hash-object help hook init log ls-files ls-remote ls-tree maintenance merge merge-base merge-file merge-tree ' +
    'mergetool mv name-rev notes pack-refs patch-id prune pull push range-diff read-tree rebase reflog refs remote repack ' +
    'replace request-pull rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref ' +
    'sparse-checkout stage stash status submodule switch symbolic-ref tag update-index update-ref var verify-commit ' +
    'verify-tag version whatchanged worktree write-tree'
  ).split(' '),
)

/** What the git alias `name` stands for in the config git reads in `cwd`, or ''. */
function aliasValue(name: string, cwd: string): string {
  try {
    return execFileSync('git', ['config', '--get', `alias.${name}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim()
  } catch {
    return ''
  }
}

/**
 * The subcommand in `args`, the words after `git`, with the directory git
 * looks in and the aliases given with `-c`. These options are read here,
 * and none is passed on: a lookup that took the command's own options
 * could be made to run the alias.
 */
function readGit(args: string[], cwd: string, given: Aliases) {
  const aliases = new Map(given)
  let dir = cwd
  let placed = true
  let k = 0
  for (; k < args.length && args[k]!.startsWith('-'); k++) {
    if (/^--(?:git-dir|work-tree)(?:=|$)/.test(args[k]!)) placed = false
    if (!GIT_VALUE_OPTIONS.has(args[k]!)) continue
    const option = args[k]
    const value = args[++k] ?? ''
    if (option === '-C') {
      if (existsSync(resolve(dir, value))) dir = resolve(dir, value)
      else placed = false
    }
    const alias = option === '-c' ? /^alias\.([^=]+)=([^]*)$/i.exec(value) : null
    if (alias) aliases.set(alias[1]!, alias[2]!)
  }
  return { name: args[k], args: args.slice(k + 1), dir, aliases, placed }
}

/**
 * `leads`: `dir` is known, and nothing but `cd` comes before the call, so
 * the tree and refs it reads are the ones the hook sees.
 */
export type GitCall = { name: string; args: string[]; dir: string; aliases: Aliases; leads: boolean }

/** Each `git <name> <args>` that `command` runs itself, with the directory its `cd`s and `-C` lead to. */
export function gitCalls(command: string, cwd: string, given: Aliases = new Map()): GitCall[] {
  const calls: GitCall[] = []
  let first = true
  let here = cwd
  for (const part of parseShell(command)) {
    const [program = '', ...args] = part.words.slice(commandStart(part))
    const leads: boolean = first
    first = false
    if (program === 'cd') {
      const operand = args.find((arg) => !arg.startsWith('-'))
      if (operand !== undefined && existsSync(resolve(here, operand))) {
        here = resolve(here, operand)
        first = leads
      }
    }
    if (basename(program) !== 'git') continue
    const { name, placed, ...call } = readGit(args, here, given)
    const elsewhere = part.words.some((word) => /^GIT_(?:DIR|WORK_TREE)=/.test(word))
    if (name !== undefined) calls.push({ name, leads: leads && placed && !elsewhere, ...call })
  }
  return calls
}

/**
 * The git alias through which `command` runs `git commit`, or null (#258).
 * The commit gates read the command's own words, so an alias hides the
 * commit from them, with any `-a` it holds and the tree it commits in.
 */
export function commitAlias(command: string, cwd: string, given: Aliases = new Map(), depth = 1): string | null {
  for (const { name, dir, aliases } of gitCalls(command, cwd, given)) {
    if (GIT_COMMANDS.has(name)) continue
    const value = aliases.get(name) ?? aliasValue(name, dir)
    if (value === '') continue
    const expanded = value.startsWith('!') ? value.slice(1) : `git ${value}`
    if (isGitCommit(expanded) || (depth < MAX_DEPTH && commitAlias(expanded, dir, aliases, depth + 1) !== null)) return name
  }
  return null
}
