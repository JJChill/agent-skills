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
 * the reason in `errors.jsonl` there. `PROBITY_DECISION_LOG_PATHS=hash`
 * replaces `file` and each of `writes` with a keyed hash.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { appendLine, checkedLogDirectory, decisionLogTarget, fileProblem, formatDecisionLine } from './decision-log.mjs'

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

/** The key at `file`: a regular file of this user's, one link, `0600`, exactly {@link KEY_BYTES} long; else null. */
function readKey(file, uid) {
  let fd
  try {
    fd = openSync(file, KEY_READ_FLAGS)
    const stats = fstatSync(fd)
    if (fileProblem(stats, uid) || stats.size !== KEY_BYTES) return null
    const key = Buffer.alloc(KEY_BYTES)
    if (readSync(fd, key, 0, KEY_BYTES, 0) !== KEY_BYTES) return null
    const now = lstatSync(file)
    return now.dev === stats.dev && now.ino === stats.ino ? key : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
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

/** The path-hash key for `target`, made on first use, or null when it can't be made or read safely. Never throws. */
export function pathKey(target) {
  try {
    const uid = process.getuid?.()
    if (uid === undefined) return null
    const directory = checkedLogDirectory(keyTarget(target))
    if (directory.problem) return null
    const file = join(directory.path, KEY_NAME)
    return readKey(file, uid) ?? (createKey(directory.path, file), readKey(file, uid))
  } catch {
    return null
  }
}

/** A path as its HMAC-SHA-256 under `key`, cut to 16 hex digits. */
export function hashPath(key, path) {
  return createHmac('sha256', key).update(path).digest('hex').slice(0, 16)
}

/**
 * `line` with `file` and each of `writes` hashed under `key`; with no
 * key, both are dropped and `missing` says so, so no path is ever
 * written in plain when hashing was asked for.
 */
export function withHashedPaths(line, key) {
  if (line.file === undefined && line.writes === undefined) return line
  const { rules, ...rest } = line
  const out = { ...rest }
  if (key) {
    if (typeof out.file === 'string') out.file = hashPath(key, out.file)
    if (Array.isArray(out.writes)) out.writes = out.writes.map((path) => hashPath(key, String(path)))
  } else {
    delete out.file
    delete out.writes
    out.missing = [...(Array.isArray(out.missing) ? out.missing : []), 'paths']
  }
  return rules === undefined ? out : { ...out, rules }
}

/** Notes `problem` in `errors.jsonl` beside the log, through the same appender; best effort. */
function recordDrop(target, problem, now) {
  if (typeof target.file !== 'string' || basename(target.file) === 'errors.jsonl') return
  const errors = { ...target, file: join(dirname(target.file), 'errors.jsonl') }
  const line = formatDecisionLine({ at: now.toISOString(), problem })
  if (line) appendLine(errors, line)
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

/** What a user can do about a refused log file or directory, or null. */
function remedy(problem, path) {
  if (problem.endsWith('open to others')) return `chmod 600 '${path}'`
  if (problem.endsWith('writable by others')) return `chmod go-w '${path}'`
  if (problem.endsWith('links')) return `the file has another hard link: move '${path}' away and the next line starts a new one`
  if (problem.endsWith('not a regular file') || problem.endsWith('not a directory')) return `move '${path}' away`
  return null
}

const CHECK_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * The `--check` report for `projectDir`: lines to print and the exit
 * code, 0 when the log is off or a line can be written, 1 otherwise. It
 * makes the log's directories as the next hook call would, so their
 * checks are the appender's own, but never the log file itself.
 */
export function checkLog({ projectDir, env = process.env, home, now = new Date() } = {}) {
  const target = decisionLogTarget({ env, projectDir, now, ...(home !== undefined && { home }) })
  if (target === null) return { code: 0, lines: [`The decision log is off (PROBITY_DECISION_LOG=${env.PROBITY_DECISION_LOG}).`] }
  if (target.problem) return { code: 1, lines: [`The decision log has nowhere to go: ${target.problem}.`] }
  const lines = [`Decision log: ${target.file}`]
  const fail = (problem, path) => {
    lines.push(`A line cannot be written there: ${path}: ${problem}.`)
    const fix = remedy(problem, path)
    if (fix) lines.push(`To fix it: ${fix}`)
    return { code: 1, lines }
  }
  const directory = checkedLogDirectory(target)
  if (directory.problem) return fail(directory.problem, dirname(target.file))
  const uid = process.getuid?.()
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
  if (hashesPaths(env)) {
    lines.push(pathKey(target) ? 'Paths are hashed.' : 'Paths are hashed, but the key cannot be made or read, so lines are written without paths.')
  }
  return { code: 0, lines }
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
