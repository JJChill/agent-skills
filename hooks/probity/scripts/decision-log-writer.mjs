#!/usr/bin/env node
/**
 * Writes one decision line for `probity-claude` (issue #267), in a
 * detached child the hook does not wait for. Everything that touches
 * the state directory runs here, because none of it is bounded in time
 * (`decision-log.mjs`): finding the log (`decisionLogTarget`, which
 * reads the agent-controlled `.git`), hashing paths, and the append.
 *
 *   node decision-log-writer.mjs <project dir>     the line's JSON on stdin
 *   node decision-log-writer.mjs --check [dir]     where the log goes, and whether a line can be written there
 *
 * The first form never throws and always exits 0: a line it cannot
 * write is lost, and when the log directory itself is usable it notes
 * the reason in the errors file beside the log (`errorsFileFor` in
 * `decision-log.mjs`). `PROBITY_DECISION_LOG_PATHS=hash` replaces
 * `file` and each of `writes` with a keyed hash.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { OUTSIDE, appendLine, checkedLogDirectory, decisionLogTarget, errorsFileFor, fileProblem, formatDecisionLine } from './decision-log.mjs'

/**
 * The most standard input read. A line is at most 4,096 bytes, so more
 * than this is not one the hook sent, and it is dropped unread.
 */
export const MAX_INPUT_BYTES = 16 * 1024

/** The file in the decisions base directory that holds the path-hash key. */
export const KEY_NAME = '.path-hash-key'
const KEY_BYTES = 32

/** Where `PROBITY_DECISION_LOG_PATHS=hash` has the line's paths hashed. */
export function hashesPaths(env) {
  return typeof env.PROBITY_DECISION_LOG_PATHS === 'string' && env.PROBITY_DECISION_LOG_PATHS.trim().toLowerCase() === 'hash'
}

/**
 * `stream` read to its end as text, or null once more than `max` bytes
 * arrive (the stream is then let go) or it fails.
 */
export function readBounded(stream, max = MAX_INPUT_BYTES) {
  return new Promise((done) => {
    const chunks = []
    let size = 0
    stream.on('data', (chunk) => {
      size += chunk.length
      if (size > max) {
        stream.destroy()
        done(null)
        return
      }
      chunks.push(chunk)
    })
    stream.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    stream.on('error', () => done(null))
  })
}

/**
 * Where the key lives for `target`: the decisions base directory, one
 * level above the repository's folder in the default location, else the
 * log's own directory. Not a repository's folder, so a path hashes the
 * same across months and worktrees.
 */
function keyTarget(target) {
  const levels = target.levels.length > 0 ? target.levels.slice(0, -1) : []
  return { base: target.base, levels }
}

const KEY_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const KEY_CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

/**
 * The key at `file`: `{ key }` for a regular file of this user's, one
 * link, `0600`, exactly {@link KEY_BYTES} long; `{ missing: true }` when
 * there is none; else `{ problem }` in the log file's words
 * (`fileProblem`'s, `open failed: <code>`), or `wrong size`.
 */
function keyState(file, uid) {
  let fd
  try {
    fd = openSync(file, KEY_READ_FLAGS)
    const stats = fstatSync(fd)
    const problem = fileProblem(stats, uid) ?? (stats.size === KEY_BYTES ? null : 'wrong size')
    if (problem) return { problem, stats }
    const key = Buffer.alloc(KEY_BYTES)
    if (readSync(fd, key, 0, KEY_BYTES, 0) !== KEY_BYTES) return { problem: 'wrong size' }
    const now = lstatSync(file)
    return now.dev === stats.dev && now.ino === stats.ino ? { key, stats } : { problem: 'moved' }
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true }
    return { problem: `open failed: ${typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) ? error.code : 'error'}` }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function readKey(file, uid) {
  return keyState(file, uid).key ?? null
}

/** How many times a writer pauses for another writer's key to lose its second link, {@link KEY_SETTLE_PAUSE_MS} each. */
export const KEY_SETTLE_TRIES = 50
const KEY_SETTLE_PAUSE_MS = 2
/** A key whose links last changed longer ago than this was left with two by a stopped writer; `--check` names the fix. */
const KEY_SETTLE_WINDOW_MS = 2_000

function pauseForKey() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, KEY_SETTLE_PAUSE_MS)
}

/**
 * The key once it is in place. A writer links its key into place and
 * removes its private name straight after ({@link createKey}); between
 * the two the key has two links and the read refuses it. A second
 * writer waits that moment out, 100 ms at most, and only for a key
 * linked just now, so a key a stopped writer left with two links costs
 * no wait.
 */
function settledKey(file, uid, { pause = pauseForKey, now = Date.now } = {}) {
  for (let tries = 0; ; tries += 1) {
    const state = keyState(file, uid)
    if (state.key) return state.key
    const justLinked = state.problem === 'links' && Math.abs(now() - state.stats.ctimeMs) < KEY_SETTLE_WINDOW_MS
    if (!justLinked || tries === KEY_SETTLE_TRIES) return null
    pause()
  }
}

/**
 * Makes the key whole under a private name, then links it into place,
 * which fails when another writer got there first; that writer's key
 * is then the one read. So no reader ever sees a key half written.
 */
function createKey(directory, file) {
  const scratch = join(directory, `${KEY_NAME}.${process.pid}.${randomBytes(6).toString('hex')}`)
  let fd
  try {
    fd = openSync(scratch, KEY_CREATE_FLAGS, 0o600)
    const key = randomBytes(KEY_BYTES)
    if (writeSync(fd, key, 0, KEY_BYTES) !== KEY_BYTES) return
    closeSync(fd)
    fd = undefined
    try {
      linkSync(scratch, file)
    } catch {
      // Another writer's key is in place, or none can be: the read decides.
    }
  } catch {
    // No key: the read below finds none, and the paths are dropped.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    try {
      unlinkSync(scratch)
    } catch {}
  }
}

/**
 * The path-hash key for `target`, made on first use, or null when it
 * can't be made or read safely. Never throws. `pause` and `now` are for
 * tests: the wait in {@link settledKey} and the clock it reads.
 */
export function pathKey(target, clock = {}) {
  try {
    const uid = process.getuid?.()
    if (uid === undefined) return null
    const directory = checkedLogDirectory(keyTarget(target))
    if (directory.problem) return null
    const file = join(directory.path, KEY_NAME)
    return readKey(file, uid) ?? (createKey(directory.path, file), settledKey(file, uid, clock))
  } catch {
    return null
  }
}

/** A path as its HMAC-SHA-256 under `key`, cut to 16 hex digits. */
export function hashPath(key, path) {
  return createHmac('sha256', key).update(path).digest('hex').slice(0, 16)
}

/** `path` hashed under `key`, except the marker {@link OUTSIDE}, which is no path and stays as it is. */
const hashedOrMarker = (key, path) => (path === OUTSIDE ? path : hashPath(key, path))

/**
 * `line` with `file` and each of `writes` hashed under `key`; with no
 * key, both are dropped and `missing` says so, so no path is ever
 * written in plain when hashing was asked for. The marker
 * {@link OUTSIDE} is kept as it is. Every key keeps its place
 * in schema order (`rules`, then `kiro`, then `truncated` last); a new
 * `missing` goes where the schema puts it, after `ms`. The hook measured
 * the line before the paths were hashed, so a line that loses `kiro` to
 * the cap there may have fitted with its hashed paths.
 */
export function withHashedPaths(line, key) {
  if (line.file === undefined && line.writes === undefined) return line
  const out = {}
  const addMissing = () => {
    out.missing = [...(Array.isArray(line.missing) ? line.missing : []), 'paths']
  }
  let missingPlaced = Boolean(key)
  for (const [name, value] of Object.entries(line)) {
    if (!missingPlaced && (name === 'missing' || name === 'rules' || name === 'kiro' || name === 'truncated')) {
      addMissing()
      missingPlaced = true
      if (name === 'missing') continue
    }
    if (name === 'file' || name === 'writes') {
      if (!key) continue
      if (name === 'file' && typeof value === 'string') out.file = hashedOrMarker(key, value)
      else if (name === 'writes' && Array.isArray(value)) out.writes = value.map((path) => hashedOrMarker(key, String(path)))
      else out[name] = value
      continue
    }
    out[name] = value
  }
  if (!missingPlaced) addMissing()
  return out
}

/** Notes `problem` in the errors file beside the log ({@link errorsFileFor}), through the same appender; best effort. */
function recordDrop(target, problem, now) {
  const file = errorsFileFor(target)
  if (file === null) return
  const line = formatDecisionLine({ at: now.toISOString(), problem })
  if (line) appendLine({ ...target, file }, line)
}

/**
 * Writes the line in `text` (its JSON, as the hook sent it) to the
 * decision log for `projectDir`. Returns null when it was written or the
 * log is off, else why not. Never throws.
 */
export function writeDecision(text, { projectDir, env = process.env, home, now = new Date() } = {}) {
  try {
    let line
    try {
      line = JSON.parse(text)
    } catch {
      return 'entry is not JSON'
    }
    if (line === null || typeof line !== 'object' || Array.isArray(line)) return 'entry is not JSON'
    const target = decisionLogTarget({ env, projectDir, now, ...(home !== undefined && { home }) })
    if (target === null) return null
    if (target.problem) return target.problem
    if (hashesPaths(env)) line = withHashedPaths(line, pathKey(target))
    const formatted = formatDecisionLine(line)
    const problem = formatted === null ? 'entry is not JSON' : appendLine(target, formatted)
    if (problem) recordDrop(target, problem, now)
    return problem
  } catch {
    return 'error'
  }
}

/**
 * `path` quoted for a POSIX shell, or null when it holds a control
 * character: a newline would split a pasted command, so such a path
 * gets a description instead.
 */
function shellQuoted(path) {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(path)) return null
  return `'${path.replaceAll("'", "'\\''")}'`
}

/** What a user can do about a refused log file or directory: a command, `what` to do in words, and `why` beside it. */
const REMEDIES = [
  ['open to others', (q) => `chmod 600 ${q}`, 'make the file readable and writable by its owner only'],
  ['writable by others', (q) => `chmod go-w ${q}`, 'remove write permission for the group and others from the directory'],
  ['links', (q) => `the file has another hard link: move ${q} away and the next line starts a new one`, 'move the file away, as it has another hard link; the next line starts a new one'],
  ['not a regular file', (q) => `move ${q} away`, 'move it away'],
  ['not a directory', (q) => `move ${q} away`, 'move it away'],
]

/** The remedy line for `problem` at `path`, or null when there is none. */
function remedy(problem, path) {
  const fix = REMEDIES.find(([end]) => problem.endsWith(end))
  return fix ? fixLine(path, fix[1], fix[2]) : null
}

/** `To fix it:` with the command for `path`, or the words alone when the path can't be quoted safely. */
function fixLine(path, command, words) {
  const quoted = shellQuoted(path)
  return quoted === null
    ? `To fix it: ${words}. No command is printed, because the path holds a control character.`
    : `To fix it: ${command(quoted)}`
}

/** The names in `directory` of key scratch files whose writer is gone (`.path-hash-key.<pid>.<hex>`). */
function leftoverKeys(directory) {
  const pattern = new RegExp(`^${KEY_NAME.replace('.', '\\.')}\\.([1-9]\\d*)\\.[0-9a-f]+$`)
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  return names.filter((name) => {
    const pid = pattern.exec(name)?.[1]
    if (pid === undefined) return false
    try {
      process.kill(Number(pid), 0)
      return false
    } catch (error) {
      return error?.code === 'ESRCH'
    }
  })
}

/** The same file system entry, by device and inode; false when either can't be looked at. */
function sameFile(a, b) {
  try {
    const [x, y] = [lstatSync(a), lstatSync(b)]
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

/**
 * The `--check` lines about the path-hash key for `target`, and whether
 * a refused key fails the check. Only looks: the key is made by the
 * next hook call. A refused key is named in the log file's words, with
 * a remedy: remove the key, so the next call makes a new one, whose
 * hashes do not match the old key's. A writer stopped between linking
 * its scratch file into place and removing it leaves the key with two
 * links; removing the scratch file then fixes it and keeps the key.
 * Other scratch files a stopped writer left are listed: they are never
 * read, but each holds random bytes the user may want gone.
 */
function checkKey(target, uid) {
  const directory = checkedLogDirectory(keyTarget(target))
  if (directory.problem) return { failed: true, lines: [`The path-hash key has nowhere to go: ${directory.problem}.`] }
  const file = join(directory.path, KEY_NAME)
  const leftovers = leftoverKeys(directory.path).map((name) => join(directory.path, name))
  const state = keyState(file, uid)
  const lines = []
  let failed = false
  if (state.key) lines.push('Paths are hashed.')
  else if (state.missing) lines.push('Paths are hashed; the key is made on the next hook call.')
  else {
    failed = true
    lines.push(`Paths are hashed, but the key is refused, so lines are written without paths: ${file}: key file: ${state.problem}.`)
    const linked = state.problem === 'links' ? leftovers.find((leftover) => sameFile(leftover, file)) : undefined
    if (linked) lines.push(fixLine(linked, (q) => `rm ${q} (the key stays, so hashes keep matching)`, 'remove the leftover scratch file that is the second link; the key stays, so hashes keep matching'))
    else lines.push(fixLine(file, (q) => `rm ${q} (hashes made after this will not match older ones)`, 'remove the key file; hashes made after this will not match older ones'))
  }
  for (const leftover of leftovers) {
    if (state.problem === 'links' && sameFile(leftover, file)) continue
    const quoted = shellQuoted(leftover)
    lines.push(`Left by a writer that was stopped, not in use: ${quoted ?? 'a scratch key file whose path holds a control character'}`)
  }
  return { failed, lines }
}

const CHECK_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * The `--check` report for `projectDir`: lines to print and the exit
 * code, 0 when the log is off or a line can be written, 1 otherwise (a
 * refused path-hash key included, and a host with no user ids, where no
 * line is ever written). It makes the log's directories as the next
 * hook call would, so their checks are the appender's own, but never a
 * file: not the log, and not the path-hash key.
 */
export function checkLog({ projectDir, env = process.env, home, now = new Date() } = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid === undefined) return { code: 1, lines: ['The decision log is not supported on this platform: it needs user ids to check who owns its files.'] }
  const target = decisionLogTarget({ env, projectDir, now, ...(home !== undefined && { home }) })
  if (target === null) return { code: 0, lines: [`The decision log is off (PROBITY_DECISION_LOG=${env.PROBITY_DECISION_LOG}).`] }
  if (target.problem) {
    const said = [`The decision log has nowhere to go: ${target.problem}.`]
    if (typeof target.instead === 'string') {
      const quoted = shellQuoted(target.instead)
      said.push(`To fix it: set PROBITY_DECISION_LOG to another name, such as ${quoted ?? 'decisions.jsonl in the same folder'}.`)
    }
    return { code: 1, lines: said }
  }
  const lines = [`Decision log: ${target.file}`]
  const fail = (problem, path) => {
    lines.push(`A line cannot be written there: ${path}: ${problem}.`)
    const fix = remedy(problem, path)
    if (fix) lines.push(fix)
    return { code: 1, lines }
  }
  // The level that failed, so the remedy acts on it and not on a path below it.
  const directory = checkedLogDirectory(target)
  if (directory.problem) return fail(directory.problem, directory.at ?? dirname(target.file))
  let fd
  try {
    fd = openSync(target.file, CHECK_FLAGS)
    const problem = fileProblem(fstatSync(fd), uid)
    if (problem) return fail(`log file: ${problem}`, target.file)
    lines.push('A line can be written there.')
  } catch (error) {
    if (error?.code !== 'ENOENT') return fail(`open failed: ${typeof error?.code === 'string' ? error.code : 'error'}`, target.file)
    lines.push('The file is made on the next hook call; its directory is fine.')
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
  if (!hashesPaths(env)) return { code: 0, lines }
  const key = checkKey(target, uid)
  return { code: key.failed ? 1 : 0, lines: [...lines, ...key.lines] }
}

async function main(argv) {
  if (argv[0] === '--check') {
    let projectDir
    try {
      projectDir = argv[1] ?? process.cwd()
    } catch {
      projectDir = ''
    }
    const { code, lines } = checkLog({ projectDir })
    process.stdout.write(`${lines.join('\n')}\n`)
    process.exitCode = code
    return
  }
  // A parent that never closes the pipe can't keep this process for long.
  setTimeout(() => process.exit(0), 30_000).unref()
  try {
    const text = await readBounded(process.stdin)
    if (text !== null && typeof argv[0] === 'string') writeDecision(text, { projectDir: argv[0] })
  } catch {
    // The line is lost; the hook has answered already.
  }
  process.exitCode = 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await main(process.argv.slice(2))
}
