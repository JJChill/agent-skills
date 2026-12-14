/**
 * The decision log's location, and an appender that writes one line to
 * it safely (issue #267). `decision-log-writer.mjs` calls it, in a child
 * `probity-claude` starts and does not wait for.
 *
 * Plain JavaScript with no dependency, because `probity-claude.mjs`
 * imports it at hook time.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * How the log file is opened: append only, created `0600` when missing,
 * never through a symlink, and never waiting for a FIFO's reader.
 */
const OPEN_FLAG_NAMES = ['O_WRONLY', 'O_APPEND', 'O_CREAT', 'O_NOFOLLOW', 'O_NONBLOCK']
const OPEN_FLAGS = OPEN_FLAG_NAMES.every((name) => typeof constants[name] === 'number')
  ? OPEN_FLAG_NAMES.reduce((flags, name) => flags | constants[name], 0)
  : null

/** What is wrong with a log directory for user `uid`, or null when it is fine. */
export function directoryProblem(stats, uid) {
  if (!stats.isDirectory()) return 'not a directory'
  if (stats.uid !== uid) return 'owner'
  if (stats.mode & 0o022) return 'writable by others'
  return null
}

/**
 * What is wrong with an opened log file for user `uid`, or null when it
 * is fine. The appender creates the file `0600`, so a group or other
 * permission bit means someone changed it, and the file is refused
 * rather than fixed. Access control lists are not checked: the mode
 * bits don't show them, and reading them needs `listxattr` or `acl(3)`.
 */
export function fileProblem(stats, uid) {
  if (!stats.isFile()) return 'not a regular file'
  if (stats.uid !== uid) return 'owner'
  if (stats.nlink !== 1) return 'links'
  if (stats.mode & 0o077) return 'open to others'
  return null
}

/**
 * Appends `text`, which must be one line (one newline, at its end), to
 * `target.file` (from {@link decisionLogTarget}) in a single write. Returns null when the text was written, and otherwise
 * why not, as a short fixed string such as `log file: links` or
 * `open failed: ELOOP` that never holds the text or a path, so a caller
 * can report it. Never throws: a log that can't be written safely loses
 * only this text.
 *
 * What is bounded and what is not: the work is a fixed number of system
 * calls (`mkdir` and `stat` for the base and each level, then `open`,
 * `fstat`, `lstat`, one `write` of at most the text's size, and
 * `close`), and no call waits for a FIFO's reader or follows a symlink
 * at the file. Their time is not bounded. Each call is synchronous, and
 * on a regular file `O_NONBLOCK` does nothing, so on a stalled network
 * or FUSE mount or a busy disk, any of
 * them can block in the kernel for as long as the file system takes,
 * and nothing in this process can interrupt it. A caller that must
 * answer in time runs this off its own path.
 *
 * A `{ problem }` target from {@link decisionLogTarget} returns its
 * problem and creates nothing. A null target means the log is off, and
 * the caller checks for it first: passed here, it gives `no target`,
 * which a caller that reports every reason would then report on every
 * call while the user has the log turned off. A caller that reports a
 * reason names `target.file` beside it, since the reason holds no path.
 *
 * `target.base` is created `0700` when missing and may be a symlink the
 * user made; it must then be a directory the user owns that no one else
 * can write to. Each of `target.levels` below it is created `0700` and
 * must be a real directory (not a symlink) passing the same checks. The
 * file must sit directly in the last of them. It is opened with
 * {@link OPEN_FLAGS}, and after the open it must be a regular file with
 * one link that the user owns, still at the same path, in the same
 * directory as was checked. On a host with no user ids (Windows), the
 * log is off.
 */
export function appendLine(target, text) {
  let fd
  try {
    const uid = process.getuid?.()
    if (uid === undefined || OPEN_FLAGS === null) return 'unsupported host'
    if (typeof target?.problem === 'string') return target.problem
    if (typeof text !== 'string') return 'text is not a string'
    if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) return 'text is not one line'
    if (typeof target?.file !== 'string' || !target.file || typeof target.base !== 'string' || !target.base) return 'no target'
    const directory = logDirectory(target, uid)
    if (directory.problem) return directory.problem
    if (resolve(dirname(target.file)) !== resolve(directory.path)) return 'file not in the log directory'
    fd = openSync(target.file, OPEN_FLAGS, 0o600)
    const stats = fstatSync(fd)
    const problem = fileProblem(stats, uid)
    if (problem) return `log file: ${problem}`
    if (!sameEntry(lstatSync(target.file), stats)) return 'log file moved'
    if (!sameEntry(directory.look(directory.path), directory.stats)) return 'log directory moved'
    const buffer = Buffer.from(text)
    return writeSync(fd, buffer, 0, buffer.length) === buffer.length ? null : 'short write'
  } catch (error) {
    return failure(error)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/** A thrown error as a fixed string: the call and the error code, never the message, which names the path. */
function failure(error) {
  const call = typeof error?.syscall === 'string' && /^[a-z]+$/.test(error.syscall) ? error.syscall : 'call'
  return typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) ? `${call} failed: ${error.code}` : 'error'
}

/**
 * The checked log directory for `target`, made where missing: its path,
 * its stats, and how to look at it again; or `{ problem, at }` when the
 * base or a level fails a check, `at` being the path of that level (for
 * a level that is a symlink, the symlink itself). Throws on a
 * file-system error, which the caller catches.
 */
function logDirectory({ base, levels }, uid) {
  if (!Array.isArray(levels) || !levels.every(isLevelName)) return { problem: 'bad levels' }
  mkdirSync(base, { recursive: true, mode: 0o700 })
  let directory = { path: base, look: statSync, stats: statSync(base) }
  const problem = directoryProblem(directory.stats, uid)
  if (problem) return { problem: `base directory: ${problem}`, at: base }
  for (const level of levels) {
    const path = join(directory.path, level)
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    directory = { path, look: lstatSync, stats: lstatSync(path) }
    const problem = directoryProblem(directory.stats, uid)
    if (problem) return { problem: `log directory: ${problem}`, at: path }
  }
  return directory
}

function isLevelName(level) {
  return typeof level === 'string' && level !== '' && level !== '.' && level !== '..' && !/[\\/]/.test(level)
}

/**
 * The checked directory for `target` (`base` and `levels`, as for
 * {@link appendLine}), made where missing: `{ path }`, or `{ problem }`
 * when a level fails a check or the file system refuses, with `at`, the
 * path of the level that failed, when one did. Never throws.
 * For a file other than the log that must sit beside it under the same
 * checks, such as the writer's key.
 */
export function checkedLogDirectory(target) {
  try {
    const uid = process.getuid?.()
    if (uid === undefined) return { problem: 'unsupported host' }
    if (typeof target?.base !== 'string' || !target.base) return { problem: 'no target' }
    const directory = logDirectory(target, uid)
    if (!directory.problem) return { path: directory.path }
    return directory.at === undefined ? { problem: directory.problem } : { problem: directory.problem, at: directory.at }
  } catch (error) {
    return { problem: failure(error) }
  }
}

function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

/**
 * The longest decision line, newline included. Kept to one small write
 * so that parallel appends on a local file system stay whole.
 */
export const LINE_CAP = 4096

/**
 * What the hook writes in `file` or `writes` for a path outside every
 * tree, so no absolute path reaches the line. A marker, not a path: the
 * writer keeps it as it is when it hashes paths.
 */
export const OUTSIDE = '(outside)'

/**
 * Keys an over-long line keeps longest: what it is, when it was, and
 * what was decided, by whom and how long it took. The judged agent
 * chooses `file` and `writes`, which come before `decision` in schema
 * order, so dropping keys from the end must never reach these.
 */
const IDENTITY = new Set(['v', 'id', 'at', 'decision', 'by', 'class', 'ms'])

/**
 * The longest identity value, as JSON, that the last cut keeps. Seven
 * such values stay well under the cap, so the line always fits.
 */
const IDENTITY_VALUE_BYTES = 256

/**
 * `entry` as one JSON line of at most `cap` bytes, or null when it is
 * not a plain object that JSON can write. An over-long entry is cut and
 * gets `truncated: true`: items come off the end of its last non-empty
 * array that is not an {@link IDENTITY} key first (an identity value is
 * never emptied, whatever its type), then whole keys from the end, keeping the
 * {@link IDENTITY} keys (`v`, `id`, `at`, `decision`, `by`, `class`,
 * `ms`) until nothing else is left. While the line is more than twice
 * the cap, each pass halves what it cuts; nearer the cap, a pass cuts
 * as many items or keys as cover the excess. After {@link MAX_PASSES}
 * passes, or once only the identity is left, only the identity is kept, less any value longer than
 * {@link IDENTITY_VALUE_BYTES} as JSON, which is dropped whole: the one
 * case in which an identity key is lost (a hook line's `by` passes the report's
 * 400-character `CHAIN` form, but a line from elsewhere may not). So the
 * time stays close to linear in the entry's size. The entry passed in
 * is not changed.
 */
export function formatDecisionLine(entry, cap = LINE_CAP) {
  try {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
    let line = `${JSON.stringify(entry)}\n`
    if (Buffer.byteLength(line) <= cap) return line
    const cut = { ...entry, truncated: true }
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      line = `${JSON.stringify(cut)}\n`
      const size = Buffer.byteLength(line)
      if (size <= cap) return line
      if (!shorten(cut, size, cap)) break
    }
    const identity = {}
    for (const key of Object.keys(entry)) {
      if (IDENTITY.has(key) && jsonBytes(entry[key]) <= IDENTITY_VALUE_BYTES) identity[key] = entry[key]
    }
    identity.truncated = true
    line = `${JSON.stringify(identity)}\n`
    if (Buffer.byteLength(line) <= cap) return line
    return `${JSON.stringify(typeof entry.v === 'number' ? { v: entry.v, truncated: true } : { truncated: true })}\n`
  } catch {
    return null
  }
}

/** The most passes {@link formatDecisionLine} makes over an over-long entry. */
const MAX_PASSES = 64

/** Makes `cut`, whose line is `size` bytes, shorter by one pass; false when only identity is left. */
function shorten(cut, size, cap) {
  const far = size > 2 * cap
  const excess = size - cap
  const keys = Object.keys(cut).filter((key) => key !== 'truncated').reverse()
  const list = keys.find((key) => !IDENTITY.has(key) && Array.isArray(cut[key]) && cut[key].length > 0)
  if (list) {
    const items = cut[list]
    const count = far ? Math.ceil(items.length / 2) : covering(items.slice().reverse(), (item) => jsonBytes(item) + 1, excess)
    cut[list] = items.slice(0, items.length - count)
    return true
  }
  const droppable = keys.filter((key) => !IDENTITY.has(key))
  if (droppable.length === 0) return false
  const count = far ? Math.ceil(droppable.length / 2) : covering(droppable, (key) => jsonBytes(key) + jsonBytes(cut[key]) + 2, excess)
  for (const key of droppable.slice(0, count)) delete cut[key]
  return true
}

/** How many of `items`, from the first, it takes for their `bytes` to reach `excess`; at least one. */
function covering(items, bytes, excess) {
  let total = 0
  let count = 0
  for (const item of items) {
    count++
    total += bytes(item)
    if (total >= excess) break
  }
  return Math.max(count, 1)
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value) ?? '')
}

/** Formats `entry` ({@link formatDecisionLine}) and appends it ({@link appendLine}): null when written, else why not. */
export function appendDecisionLine(target, entry) {
  const line = formatDecisionLine(entry)
  return line === null ? 'entry is not JSON' : appendLine(target, line)
}

/**
 * The log file's name for the time `now`: one file per UTC month, never
 * renamed. Change the naming here only.
 */
export function logFileName(now) {
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${now.getUTCFullYear()}-${month}.jsonl`
}

/**
 * Where the writer notes a line it could not write to `target.file`
 * (a target from {@link decisionLogTarget}). In the default location,
 * whose folder holds only this repository's log, it is `errors.jsonl`
 * beside the monthly files. Where `PROBITY_DECISION_LOG` names a file
 * or a folder, the folder is the user's and may hold other things, so
 * the name comes from the log file's: `mine.errors.jsonl` beside
 * `mine.jsonl`, `2026-05.errors.jsonl` beside `2026-05.jsonl`. A reader
 * of the log skips every file named `errors.jsonl` or ending in
 * `.errors.jsonl` ({@link isErrorsFile}). Null when `target.file` is
 * itself such a file, so a refused errors file is not noted anywhere.
 */
export function errorsFileFor(target) {
  if (typeof target?.file !== 'string' || isErrorsFile(basename(target.file))) return null
  const defaultLocation = Array.isArray(target.levels) && target.levels.length > 0
  return join(dirname(target.file), defaultLocation ? 'errors.jsonl' : basename(target.file).replace(/(\.jsonl)?$/, '.errors.jsonl'))
}

/** Whether a file named `name` holds dropped-line notes, not decision lines ({@link errorsFileFor}). */
export function isErrorsFile(name) {
  return name === 'errors.jsonl' || name.endsWith('.errors.jsonl')
}

/**
 * The default log directory, as a base the user chose (the XDG state
 * directory, which may be a link) and the levels below it that the
 * appender owns and checks one by one. Change the default location here
 * only. Null when there is no home directory to put it in: `home` must
 * be an absolute path, or the log would land inside the working
 * directory.
 */
export function defaultLogDirectory(env, home, projectDir) {
  const xdg = env.XDG_STATE_HOME
  // The XDG spec says a relative value is invalid and is to be ignored.
  const base = typeof xdg === 'string' && isAbsolute(xdg) ? xdg : usableHome(home) ? join(home, '.local', 'state') : null
  if (!base) return null
  return { base, levels: ['probity', 'decisions', repositoryKey(projectDir)] }
}

/** Values of `PROBITY_DECISION_LOG` that turn the log off, compared in lower case. */
const OFF = new Set(['off', '0', 'false', 'no', 'none'])

/** Why a `PROBITY_DECISION_LOG` with an errors file's name is refused ({@link decisionLogTarget}). */
export const RESERVED_NAME = 'PROBITY_DECISION_LOG: the name errors.jsonl, and any name ending in .errors.jsonl, is kept for notes about lines that could not be written'

/** Whether `env.PROBITY_DECISION_LOG` turns the log off. Reads nothing else, so the hook can ask it on its own path. */
export function decisionLogOff(env) {
  const setting = typeof env?.PROBITY_DECISION_LOG === 'string' ? env.PROBITY_DECISION_LOG.trim() : ''
  return OFF.has(setting.toLowerCase())
}

/**
 * Where the decision log goes: a target for {@link appendLine}, null
 * when the log is off, or `{ problem }` when there is nowhere usable to
 * put it, which {@link appendLine} returns as its reason without
 * creating anything. Only an off value gives null, so a caller can
 * report every `{ problem }`. A missing home or working directory gives
 * a `{ problem }`, not a throw.
 *
 * `PROBITY_DECISION_LOG` set to `off`, `0`, `false`, `no` or `none`, in
 * any case, turns the log off. A leading `~/` is the home directory,
 * because a hook config passes the value without a shell to expand it.
 * Any other value must then be an absolute path: a relative one would
 * put the log inside a worktree, where it goes when the worktree does.
 * A path ending in `.jsonl` names the file; any other path names a
 * directory of monthly files. A file named `errors.jsonl` or ending in
 * `.errors.jsonl` is refused ({@link RESERVED_NAME}): those names are
 * kept for notes about lines that could not be written, which a reader
 * skips ({@link isErrorsFile}); the problem target carries `instead`, a
 * name in the same folder to suggest. Unset or blank, the log goes to
 * {@link defaultLogDirectory}, which needs a home directory that is an
 * absolute path (or an absolute `XDG_STATE_HOME`) and a working
 * directory that still exists (`no home directory`, `no working
 * directory`).
 *
 * A target's `file` is the path to append to; `base` must be a
 * directory only the user can write to, and each of `levels` a real
 * directory below it (see {@link appendLine}).
 *
 * The default location runs {@link repositoryKey}, whose calls are not
 * bounded in time, so neither is this. A caller that must answer in
 * time does not call this on its own path.
 */
export function decisionLogTarget({ env = process.env, home = safeHome(), projectDir = safeCwd(), now = new Date() } = {}) {
  const setting = typeof env.PROBITY_DECISION_LOG === 'string' ? env.PROBITY_DECISION_LOG.trim() : ''
  if (decisionLogOff(env)) return null
  if (setting) {
    let path = setting
    if (path.startsWith('~/')) {
      if (!usableHome(home)) return { problem: 'PROBITY_DECISION_LOG: no home directory for ~/' }
      path = join(home, path.slice(2))
    }
    if (!isAbsolute(path)) return { problem: 'PROBITY_DECISION_LOG: not an absolute path' }
    path = resolve(path)
    if (isErrorsFile(basename(path))) return { problem: RESERVED_NAME, instead: join(dirname(path), 'decisions.jsonl') }
    if (path.endsWith('.jsonl')) return { base: dirname(path), levels: [], file: path }
    return { base: path, levels: [], file: join(path, logFileName(now)) }
  }
  if (typeof projectDir !== 'string' || !projectDir) return { problem: 'no working directory' }
  const directory = defaultLogDirectory(env, home, projectDir)
  if (!directory) return { problem: 'no home directory' }
  return { ...directory, file: join(directory.base, ...directory.levels, logFileName(now)) }
}

/** Whether `home` can hold the log: a non-empty absolute path. */
function usableHome(home) {
  return typeof home === 'string' && home !== '' && isAbsolute(home)
}

function safeHome() {
  try {
    return homedir()
  } catch {
    return ''
  }
}

/** The working directory, or `''` when it has been removed or can't be read. */
function safeCwd() {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

/**
 * The key that names a repository's log directory: a readable label and
 * the first 8 hex digits of a SHA-256 of the git common directory's real
 * path. Every worktree of a repository shares its common directory, so
 * they share a key, and removing a worktree doesn't change it. Found
 * from `.git` with file reads only, no `git` process. The search goes
 * up from `dir` and stops at the first folder holding an entry named
 * `.git`; when that entry is not a directory or a `.git` file leading
 * to one (an orphaned worktree's `.git` file, a FIFO, a symlink to a
 * file, a file over 4,096 bytes), the key comes from that folder, so it
 * is the same from every subfolder. Outside git, the
 * key comes from `dir`'s own real path. The real path is the one
 * `realpath(3)` gives, which on a case- or normalization-insensitive
 * file system is the name on disk, not the one asked for; see
 * {@link keyForPath} for the rest. Never throws. Never waits on a FIFO
 * or reads a device, but its `realpath`, `open`, `stat` and `read`
 * calls are synchronous and not bounded in time, as in
 * {@link appendLine}: the agent controls `.git`, so it can point the
 * lookup at a stalled mount. A caller that must answer in time does not
 * call this on its own path.
 */
export function repositoryKey(dir) {
  const start = realOrResolved(dir)
  const anchor = gitAnchor(start)
  return anchor === null ? keyForPath(start, false) : keyForPath(anchor.path, anchor.isGit)
}

/**
 * The key for a path that is already canonical: `isGit` says whether it
 * is a git common directory. The path is put in Unicode NFC first, so
 * one folder gets one key however its name is composed, and the label
 * replaces each code point outside `A-Za-z0-9._-` with one `_`. A pure
 * function of its arguments: `scripts/decision-log-keys.json` holds
 * vectors that every port of it checks.
 *
 * A path that is not valid UTF-8 (possible on Linux) reaches this
 * function as Node decodes it, with each invalid sequence replaced by
 * U+FFFD, so two names that differ only in their invalid bytes share a
 * key. A port must decode the path's bytes the same way before anything
 * else: in Python, `os.fsencode(path).decode('utf-8', errors='replace')`,
 * not the `surrogateescape` string `os.fsdecode` gives, whose UTF-8
 * encoding raises.
 */
export function keyForPath(path, isGit) {
  const anchor = path.normalize('NFC')
  return `${repositoryLabel(anchor, isGit)}-${createHash('sha256').update(anchor).digest('hex').slice(0, 8)}`
}

/**
 * The label part of a key. For a common directory named `.git` (or any
 * dot name, such as a bare clone kept in `.bare`), the folder holding
 * it; otherwise its own name without `.git` (a bare repository, or a
 * submodule's directory under `.git/modules`).
 */
function repositoryLabel(anchor, isGit) {
  let name = basename(anchor)
  if (isGit) name = name.startsWith('.') ? basename(dirname(anchor)) : name.replace(/\.git$/, '')
  const label = name.replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^\.+/, '').slice(0, 40)
  return label || 'repo'
}

/**
 * What the key is computed from for `start`: the real path of the git
 * common directory, the folder holding a `.git` that exists in some form
 * but leads to no git directory, or null outside git. The walk upward
 * stops at the first folder holding an entry named `.git`, whatever it
 * is, so every subfolder of one checkout gets the same key.
 */
function gitAnchor(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    const entry = openedEntry(dotGit, { linkedDirectory: true })
    if (entry?.kind === 'directory') return { path: realOrResolved(dotGit), isGit: true }
    if (entry?.kind === 'file') {
      const common = commonFromGitFile(dotGit, entry.text)
      return common === null ? { path: dir, isGit: false } : { path: common, isGit: true }
    }
    if (entry?.kind === 'other') return { path: dir, isGit: false }
    if (dirname(dir) === dir) return null
  }
}

/**
 * A `.git` file starts with `gitdir:` and names the gitdir on the rest of
 * its first line, without the spaces and tabs around it, as git reads it; anything else in the file is ignored,
 * and a file that doesn't start that way leads nowhere. A linked
 * worktree's gitdir holds `commondir`, the path to the common directory;
 * a submodule's gitdir is its own common directory. Null when the file
 * doesn't lead to a directory.
 */
function commonFromGitFile(dotGit, text) {
  const match = /^gitdir:[ \t]*([^\r\n]*)/.exec(text)
  const named = match ? match[1].replace(/[ \t]+$/, '') : ''
  if (!named) return null
  const gitdir = resolve(dirname(dotGit), named)
  if (!isDirectory(gitdir)) return null
  const commondir = openedEntry(join(gitdir, 'commondir'))
  const pointer = commondir?.kind === 'file' ? commondir.text.trim() : ''
  const common = pointer ? resolve(gitdir, pointer) : gitdir
  return isDirectory(common) ? realOrResolved(common) : null
}

/** How `.git` and `commondir` are opened: read only, never through a final symlink, never waiting for a FIFO's writer. */
const READ_FLAG_NAMES = ['O_RDONLY', 'O_NOFOLLOW', 'O_NONBLOCK']
const READ_FLAGS = READ_FLAG_NAMES.every((name) => typeof constants[name] === 'number')
  ? READ_FLAG_NAMES.reduce((flags, name) => flags | constants[name], 0)
  : null

/** The longest `.git` or `commondir` file that is read. */
const SMALL_FILE = 4096

/**
 * What is at `path`, from one open with {@link READ_FLAGS}: a directory,
 * a regular file of at most 4,096 bytes with its text, `other` for an
 * entry that exists but is neither (a FIFO, a device, a socket, a longer
 * file, a symlink), or null when nothing is there.
 * The type and size come from `fstat` on the descriptor and the text from
 * one bounded read of that same descriptor, so swapping the path for a
 * FIFO or a device between a look and the read can't make it block.
 * With `linkedDirectory`, an entry that can't be opened this way is
 * looked at with `stat` to say whether it leads to a directory (some
 * tools link `.git` to one); `stat` and `lstat` never open what they
 * look at. Never throws.
 */
function openedEntry(path, { linkedDirectory = false } = {}) {
  if (READ_FLAGS === null) return null
  let fd
  try {
    fd = openSync(path, READ_FLAGS)
    const stats = fstatSync(fd)
    if (stats.isDirectory()) return { kind: 'directory' }
    if (!stats.isFile() || stats.size > SMALL_FILE) return { kind: 'other' }
    const buffer = Buffer.alloc(SMALL_FILE)
    const length = readSync(fd, buffer, 0, SMALL_FILE, 0)
    return { kind: 'file', text: buffer.toString('utf8', 0, length) }
  } catch {
    if (linkedDirectory && isDirectory(path)) return { kind: 'directory' }
    return exists(path) ? { kind: 'other' } : null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/** Whether there is an entry at `path` of any kind, a dangling symlink included. Only looks. */
function exists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Whether `path` is a directory, following links. Only looks: never opens it. */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * The path as `realpath(3)` gives it, or resolved as typed when it
 * doesn't exist, or as typed when even that fails (a relative path once
 * the working directory is gone). Never throws.
 */
function realOrResolved(path) {
  try {
    return realpathSync.native(path)
  } catch {}
  try {
    return resolve(path)
  } catch {
    return String(path)
  }
}
