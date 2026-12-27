/**
 * Which files `probity-judge-report` reads, and how it opens them
 * (#267). A folder of the decision log is one the judged agent can
 * write to, so a member is looked at without being opened, opened
 * without following a link or waiting for a FIFO's writer, and checked
 * again on its descriptor. A member that fails any of this is skipped
 * and counted, never fatal, and its name never reaches the output. A
 * message carries an error's code and at most a path the user typed,
 * made printable.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

/** What to read: a file, or a folder whose `*.jsonl` members are read in name order, not below it. `shown` is how a message names it. */
export type Source = { path: string; folder: boolean; shown: string }
/** Why a file was passed over: an errors file, not a regular file, could not be looked at or opened, or already read. */
export type Skip = 'errors' | 'not-regular' | 'unreadable' | 'repeated'
/** The calls made, which a test replaces to play a member that changes between the look and the open. */
export type SourceFs = {
  readdir: (path: string) => string[]
  lstat: (path: string) => { isFile(): boolean }
  open: (path: string, flags: number) => number
  fstat: (fd: number, options: { bigint: true }) => { isFile(): boolean; dev: bigint; ino: bigint }
  close: (fd: number) => void
}
const nodeFs: SourceFs = { readdir: (path) => readdirSync(path), lstat: lstatSync, open: openSync, fstat: fstatSync, close: closeSync }

/** How a file is opened: read only, never waiting for a FIFO's writer. A folder's member is also opened without following a link. */
export const READ = constants.O_RDONLY | constants.O_NONBLOCK
export const MEMBER = READ | constants.O_NOFOLLOW

/** A source that cannot be read: its printable name and the error's code, or `not a regular file`. */
export class SourceError extends Error {
  constructor(
    readonly shown: string,
    readonly why: string,
  ) {
    super(`cannot read ${shown}: ${why}`)
  }
}

/** An error's code (`EACCES`), never its message, which names the path; `error` when there is none. */
export function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'error'
}

/** `path` with every character outside printable ASCII as `?`, so a typed path cannot move the cursor or set a terminal's title. */
export function printablePath(path: string): string {
  return path.replace(/[^\x20-\x7e]/g, '?')
}

/**
 * The descriptor of each file to read, in order, opened only when its
 * turn comes so that one is held at a time; the caller reads and closes
 * it. A file reached a second time, by any path, is skipped by its
 * device and inode. Throws {@link SourceError} for a source the user
 * gave that cannot be read: a folder that cannot be listed, or a file
 * that cannot be opened or is not a regular file.
 */
export function* openSources(
  sources: Source[],
  { isErrorsFile, skip, fs = nodeFs }: { isErrorsFile: (name: string) => boolean; skip: (why: Skip) => void; fs?: SourceFs },
): Generator<{ fd: number; shown: string }> {
  const seen = new Set<string>()
  // The writer writes these names in lower case; on a case-insensitive volume another case can be the same file.
  const errorsName = (name: string) => isErrorsFile(name.toLowerCase())
  /** The descriptor when `fd` is a regular file not read yet, else null, closed and counted. */
  const kept = (fd: number, shown: string, member: boolean): number | null => {
    let stats: { isFile(): boolean; dev: bigint; ino: bigint }
    try {
      // As BigInt: a network mount's inodes can pass 2^53, where Numbers round many files to one key.
      stats = fs.fstat(fd, { bigint: true })
    } catch (error) {
      fs.close(fd)
      if (!member) throw new SourceError(shown, codeOf(error))
      skip('unreadable')
      return null
    }
    if (!stats.isFile()) {
      fs.close(fd)
      if (!member) throw new SourceError(shown, 'not a regular file')
      skip('not-regular')
      return null
    }
    const key = `${stats.dev}:${stats.ino}`
    if (seen.has(key)) {
      fs.close(fd)
      skip('repeated')
      return null
    }
    seen.add(key)
    return fd
  }
  for (const source of sources) {
    if (!source.folder) {
      if (errorsName(basename(source.path))) {
        skip('errors')
        continue
      }
      let fd: number
      try {
        fd = fs.open(source.path, READ)
      } catch (error) {
        throw new SourceError(source.shown, codeOf(error))
      }
      const file = kept(fd, source.shown, false)
      if (file !== null) yield { fd: file, shown: source.shown }
      continue
    }
    let names: string[]
    try {
      names = fs.readdir(source.path)
    } catch (error) {
      throw new SourceError(source.shown, codeOf(error))
    }
    for (const name of names.filter((each) => each.endsWith('.jsonl')).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (errorsName(name)) {
        skip('errors')
        continue
      }
      const member = join(source.path, name)
      let fd: number
      try {
        // A look opens nothing; a member gone since the listing fails here.
        if (!fs.lstat(member).isFile()) {
          skip('not-regular')
          continue
        }
        // ELOOP here is a member swapped for a link after the look.
        fd = fs.open(member, MEMBER)
      } catch {
        skip('unreadable')
        continue
      }
      const file = kept(fd, source.shown, true)
      if (file !== null) yield { fd: file, shown: source.shown }
    }
  }
}
