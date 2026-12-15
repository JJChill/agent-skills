import type { Stats } from 'node:fs'

// The checks `kiroJudge` makes on its directory and agent file (#307).
// They mirror `directoryProblem` and `fileProblem` in
// `scripts/decision-log.mjs`, with the same words, which `rules/` cannot
// import: it compiles to `dist/rules/`, where the `.mjs` sits at another
// relative depth. Kept here, outside the package's exports, so a test
// can give them a `uid` that is not the file's.

/** What is wrong with a directory for user `uid`, or null when it is fine. */
export function directoryProblem(stats: Stats, uid: number): string | null {
  if (!stats.isDirectory()) return 'not a directory'
  if (stats.uid !== uid) return 'owner'
  if (stats.mode & 0o022) return 'writable by others'
  return null
}

/** What is wrong with an opened file for user `uid`, or null when it is fine. */
export function fileProblem(stats: Stats, uid: number): string | null {
  if (!stats.isFile()) return 'not a regular file'
  if (stats.uid !== uid) return 'owner'
  if (stats.nlink !== 1) return 'links'
  if (stats.mode & 0o077) return 'open to others'
  return null
}
