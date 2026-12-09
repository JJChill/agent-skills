import { execFileSync } from 'node:child_process'
import { isAbsolute, relative, resolve } from 'node:path'

import { canonical, DATA_COMMANDS, GIT_VALUE_OPTIONS } from './commit-target.js'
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
 * Throws {@link UnreadableCommitPaths} when the command stages or names
 * paths that can't be read from its text (a variable, a substitution,
 * `xargs`, `sh -c`, `--pathspec-from-file`); the gate then treats the
 * commit as in scope.
 */
export class UnreadableCommitPaths extends Error {}

const STAGING_SUBCOMMANDS = new Set(['add', 'stage', 'rm', 'mv', 'commit'])
// Mentions of a staging git command, for text that may run as code.
const STAGING_TEXT = /\bgit\b[^\n]*?\s(?:add|stage|rm|mv|commit)(?![\w-])/

// `git commit` options that take the next word as their value.
const COMMIT_SHORT_VALUE = new Set(['m', 'F', 'C', 'c', 't'])
const COMMIT_SHORT_ATTACHED = new Set(['u', 'S'])
const COMMIT_LONG_VALUE = new Set([
  '--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author',
  '--date', '--cleanup', '--fixup', '--squash', '--trailer',
])
// `git add` options that mean "every changed file", with or without a pathspec.
const ADD_WHOLE_TREE = new Set(['--all', '--update', '--no-ignore-removal'])
const UNREADABLE = /[$`]|^~/

// `tracked`: the operands name files to remove or move, so every tracked
// file under them counts, changed or not.
type Staging = { dir: string; specs: string[]; tracked: boolean }

function unreadable(why: string): never {
  throw new UnreadableCommitPaths(why)
}

/** The pathspecs of `git <subcommand> <args>`, and whether it stages every changed file. */
function pathspecs(subcommand: string, args: string[]): { specs: string[]; wholeTree: boolean } {
  const specs: string[] = []
  let wholeTree = false
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!
    if (arg === '--') {
      specs.push(...args.slice(k + 1))
      break
    }
    if (arg.startsWith('--pathspec-from-file')) unreadable(arg)
    if (arg.startsWith('--')) {
      const name = arg.split('=')[0]!
      if (subcommand === 'commit' && COMMIT_LONG_VALUE.has(name) && !arg.includes('=')) k++
      else if (subcommand !== 'commit' && name === '--chmod' && !arg.includes('=')) k++
      if (subcommand !== 'commit' && ADD_WHOLE_TREE.has(name)) wholeTree = true
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      if (subcommand === 'commit') {
        for (let at = 1; at < arg.length; at++) {
          const flag = arg[at]!
          if (COMMIT_SHORT_VALUE.has(flag)) {
            if (at === arg.length - 1) k++
            break
          }
          if (COMMIT_SHORT_ATTACHED.has(flag)) break
        }
      } else if ((subcommand === 'add' || subcommand === 'stage') && /[Au]/.test(arg)) {
        wholeTree = true
      }
      continue
    }
    specs.push(arg)
  }
  return { specs, wholeTree }
}

/** Commands named in the words, past assignments and prefixes such as `sudo`. */
function commandStart(command: SimpleCommand): number {
  let k = 0
  while (k < command.words.length && (/^[A-Za-z_]\w*=/.test(command.words[k]!) || COMMAND_PREFIXES.has(command.words[k]!))) k++
  return k
}

/** Every staging git command in `command`, with the directory it runs in. */
function stagingCommands(command: string, shellDir: string): Staging[] {
  const found: Staging[] = []
  const simple = parseShell(command)
  const changesDirectory = simple.some((part) => ['cd', 'pushd', 'popd'].includes(part.words[commandStart(part)] ?? ''))
  // A subshell or group scopes its `cd`, which the parsed list doesn't
  // show. Quoted text (a `fix(scope): …` message) is not a subshell.
  const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '')
  if (changesDirectory && /[(){}]/.test(unquoted)) unreadable('cd inside a subshell')
  let dir = shellDir
  for (const part of simple) {
    // `$(cat <<'EOF' … EOF)` only prints a message; `$(git add x)` stages.
    if (part.substitutions.some((inner) => stagingCommands(inner, dir).length > 0)) unreadable('git in a substitution')
    const start = commandStart(part)
    const name = part.words[start] ?? ''
    const args = part.words.slice(start + 1)
    if (name === 'cd' || name === 'pushd') {
      const target = args.find((arg) => !arg.startsWith('-'))
      if (target === undefined || UNREADABLE.test(target)) unreadable(`cd ${target ?? ''}`)
      dir = resolve(dir, target)
      continue
    }
    if (name === 'popd') unreadable('popd')
    if (name.split('/').pop() !== 'git') {
      // A command that may run text (a shell, eval, xargs) and mentions
      // a staging git command stages paths this can't read.
      if (name === '' || DATA_COMMANDS.has(name.split('/').pop()!)) continue
      const texts = [...part.words, ...part.stdin]
      for (let from = part.pipedFrom; from; from = from.pipedFrom) texts.push(...from.words, ...from.stdin)
      if (STAGING_TEXT.test(texts.join('\n'))) unreadable(`git run through ${name}`)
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
      } else if (arg === '--git-dir' || arg === '--work-tree' || /^--(?:git-dir|work-tree)=/.test(arg)) {
        unreadable(arg)
      } else if (GIT_VALUE_OPTIONS.has(arg)) k++
      else if (!arg.startsWith('-')) break
    }
    const subcommand = args[k]
    if (subcommand === undefined || !STAGING_SUBCOMMANDS.has(subcommand)) continue
    const { specs, wholeTree } = pathspecs(subcommand, args.slice(k + 1))
    for (const spec of specs) if (UNREADABLE.test(spec)) unreadable(spec)
    const tracked = subcommand === 'rm' || subcommand === 'mv'
    if (wholeTree && specs.length === 0) found.push({ dir: gitDir, specs: [':/'], tracked })
    else if (specs.length > 0) found.push({ dir: gitDir, specs, tracked })
  }
  return found
}

/**
 * Paths, relative to `root`, that `command` stages or passes to
 * `git commit` as a pathspec: each operand as written, plus every
 * modified, deleted or untracked (not ignored) file its pathspec covers
 * (every tracked one, for `git rm` and `git mv`).
 * `shellDir` is where the command starts, for its `cd`s and relative
 * paths. Throws when git can't resolve a pathspec or the command's
 * paths can't be read (see {@link UnreadableCommitPaths}).
 */
export function sameCommandCommitPaths(command: string, root: string, shellDir: string = root): string[] {
  const top = canonical(root)
  const paths = new Set<string>()
  const add = (dir: string, path: string) => {
    const rel = relative(top, resolve(dir, path))
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) paths.add(rel.split('\\').join('/'))
  }
  for (const { dir, specs, tracked } of stagingCommands(command, shellDir)) {
    const where = canonical(dir)
    for (const spec of specs) if (!spec.startsWith(':')) add(where, spec)
    const listed = execFileSync(
      'git',
      ['ls-files', '-z', tracked ? '--cached' : '--modified', '--others', '--exclude-standard', '--', ...specs],
      { cwd: where, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    for (const file of listed.split('\0')) if (file) add(where, file)
  }
  return [...paths]
}
