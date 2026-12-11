/**
 * The first-parent walk shared by probity-review-record (the CI checker)
 * and probity-review-report, so both read the same commits for a range:
 * the merges INTO the branch, or with `all` every first-parent commit
 * (squash-merge workflows).
 */
import { execFileSync } from 'node:child_process'

export type Git = (...args: string[]) => string

/** Runs git in `root`; throws when git exits non-zero. */
export function gitIn(root: string): Git {
  return (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
}

const walk = (range: string, all: boolean) => ['--first-parent', '--reverse', ...(all ? [] : ['--merges']), range]

/** Commit SHAs, oldest first. Throws when git cannot list the range. */
export function firstParentCommits(git: Git, range: string, all: boolean): string[] {
  return git('rev-list', ...walk(range, all)).split('\n').filter(Boolean)
}

export type CommitMessage = { commit: string; subject: string; message: string }

/**
 * Each commit's message, oldest first, read with one git call. Fields and
 * commits are separated by NUL (`-z`), the one byte a commit message
 * cannot hold.
 */
export function firstParentMessages(git: Git, range: string, all: boolean): CommitMessage[] {
  const fields = git('log', '-z', '--format=%H%x00%s%x00%B', ...walk(range, all)).split('\0')
  const commits: CommitMessage[] = []
  for (let i = 0; i + 2 < fields.length; i += 3) {
    commits.push({ commit: fields[i]!.trim(), subject: fields[i + 1]!, message: fields[i + 2]! })
  }
  return commits
}
