import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { gitCalls } from './commit-alias.js'
import { gitToplevel } from './commit-target.js'

/**
 * Commands that commit code from another commit or a patch (#258). No run
 * in the session has tested that code, so a green run before one says
 * nothing about what it commits.
 */

/** An option of `cherry-pick` or `revert` that changes the tree and commits nothing (to `git am`, `-n` is `--no-verify`). */
const COMMITS_NOTHING = /^(?:-[exrs]*n[exrs]*|--no-commit|--abort)$/

/** An option that ends the operation, or only shows its state or its help. */
const ENDS_OR_SHOWS = /^(?:--abort|--quit|-h|--help|--show-current-patch(?:=.*)?)$/

/** Whether a recorded command brought a change in uncommitted, so that runs before it tested other code. */
export function bringsInUncommitted(command: string): boolean {
  return gitCalls(command, process.cwd()).some(({ name, args }) =>
    name === 'apply'
      ? args.includes('--apply') || !args.some((arg) => /^--(?:check|stat|numstat|summary)$/.test(arg))
      : (name === 'cherry-pick' || name === 'revert') && args.some((arg) => COMMITS_NOTHING.test(arg)),
  )
}

/** An option that changes neither which commits are taken nor the paths they land on. */
const PLAIN_OPTION = /^(?:-[xseS]|--signoff|--edit|--no-edit|--ff|--gpg-sign|--mainline=\d+)$/
/** The option before the parent number a merge commit is picked against (`-m` means something else to `git am`). */
const MAINLINE = /^(?:-m|--mainline)$/

/** The files that the commits, or for `git am` the patch files, named in `args` change; null when that can't be read. */
function incomingFiles(name: string, args: string[], dir: string): string[] | null {
  const mainline = (k: number) => name !== 'am' && MAINLINE.test(args[k] ?? '')
  const sources = args.filter((arg, k) => !PLAIN_OPTION.test(arg) && !mainline(k) && !mainline(k - 1))
  if (sources.length === 0 || sources.some((arg) => arg.startsWith('-'))) return null
  // From the top: below it, git leaves out the files elsewhere in the tree.
  const top = gitToplevel(dir)
  if (top === null) return null
  const listing =
    name === 'am'
      ? ['apply', '--numstat', '-z', '--', ...sources.map((patch) => resolve(dir, patch))]
      : // A merge commit's files are listed against each parent. Not `git show`,
        // which prints a tag's own text, and no signature check: either
        // would hide the first path.
        ['log', '--no-walk', '--no-show-signature', '--name-only', '--format=', '--no-renames', '--diff-merges=separate', '-z', ...sources, '--']
  try {
    // `--numstat` gives a moved file's new path only.
    if (name === 'am' && sources.some((patch) => /^rename from /m.test(readFileSync(resolve(dir, patch), 'utf8')))) return null
    return execFileSync('git', listing, { cwd: top, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      .split('\0')
      .map((line) => line.split('\t').at(-1)!)
      .filter(Boolean)
  } catch {
    return null
  }
}

/**
 * How to bring the change in without committing it, when `command`
 * commits one directly; else null. With `covered`, only a change to a
 * matching file counts, or one whose files can't be read.
 */
export function directIncomingCommit(command: string, cwd: string, covered?: RegExp): string | null {
  for (const { name, args, dir, leads } of gitCalls(command, cwd)) {
    if (name !== 'cherry-pick' && name !== 'revert' && name !== 'am') continue
    // To `git am`, `-n` is `--no-verify`.
    if (args.some((arg) => ENDS_OR_SHOWS.test(arg))) continue
    if (name !== 'am' && args.some((arg) => COMMITS_NOTHING.test(arg)) && !args.includes('--commit')) continue
    if (covered && leads && incomingFiles(name, args, dir)?.some((file) => covered.test(file)) === false) continue
    return name === 'am' ? 'git apply --index <patch>' : `git ${name} --no-commit <commit>`
  }
  return null
}
