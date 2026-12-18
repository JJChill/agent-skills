#!/usr/bin/env node
// agent-skills Probity decision copy (Stop, SessionEnd)
//
// probity-claude keeps a decision log (one short line per hook call, no code)
// under ~/.local/state/probity/decisions/<repository key>/. In a cloud
// session that folder is on the container's disk and goes when the session
// ends, so cloud denials never reached a weekly review (hq#33).
//
// When AGENT_SKILLS_DECISION_DIR names an absolute folder that persists (a
// Claude project's shared folder, /mnt/project-files/probity-decisions), this
// hook copies the session's own lines there at the end of each turn:
// <dir>/<repository>/<session_id>.jsonl, rewritten whole each time, so the
// copy holds the session once. `probity-judge-report <dir>/<repository>`
// then reads them as it reads a decision log.
//
// The copy keeps no path and no reason text: `reason` is dropped, and `file`
// and `writes` become `h:` plus 12 hex digits of a hash over the session id
// and the path, so a rewrite of a denied file still matches within the
// session and nothing matches across sessions.
//
// <repository> is the lower-cased name of the origin remote of the clone the
// log belongs to (as HQ's Mac evidence export names its files), found among
// the git checkouts under $CLAUDE_PROJECT_DIR; else the log's own label.
//
// It prints nothing, never blocks, and always exits 0.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ID = /^[\w-]{1,128}$/
const NAME = /^[a-z0-9_-][a-z0-9._-]{0,63}$/
const SKIP = new Set(['node_modules', '.git', 'build', 'dist', '.gradle'])

/** The folder the copies go in, or null when unset or relative. */
export function copyDirectory(env = process.env) {
  const dir = env.AGENT_SKILLS_DECISION_DIR
  return dir && isAbsolute(dir) ? dir : null
}

/** Where probity-claude keeps its decision logs by default. */
function decisionsRoot(env) {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state')
  return join(state, 'probity', 'decisions')
}

const hash = (text) => createHash('sha256').update(text).digest('hex')

/** A decision line with no path and no reason text. */
export function sanitize(line, session) {
  const stand = (path) => `h:${hash(`${session}\0${path}`).slice(0, 12)}`
  const { reason, ...clean } = line
  if (typeof clean.file === 'string') clean.file = stand(clean.file)
  if (Array.isArray(clean.writes)) clean.writes = clean.writes.map((path) => stand(String(path)))
  return clean
}

/** The origin name of the git checkout at `repo`, lower-cased, or null. */
function originName(repo) {
  try {
    const config = readFileSync(join(repo, '.git', 'config'), 'utf8')
    const url = config.match(/\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/)?.[1]
    if (!url) return null
    const name = basename(url.replace(/\/+$/, '')).replace(/\.git$/, '').toLowerCase()
    return NAME.test(name) ? name : null
  } catch {
    return null
  }
}

/** Repository-key hash (8 hex) → origin name, for the git checkouts under `project`. */
function namesByKey(project, depth = 4) {
  const names = new Map()
  const walk = (dir, level) => {
    if (level > depth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === '.git') {
        const name = originName(dir)
        if (name) names.set(hash(realpathSync(join(dir, '.git')).normalize('NFC')).slice(0, 8), name)
        continue
      }
      if (!SKIP.has(entry.name)) walk(join(dir, entry.name), level + 1)
    }
  }
  walk(project, 0)
  return names
}

/** The folder name a repository key's copies go in. */
function nameOf(key, names) {
  const match = key.match(/^(.*)-([0-9a-f]{8})$/)
  const known = match && names.get(match[2])
  if (known) return known
  const label = (match ? match[1] : key).toLowerCase().replace(/^[.]+/, '')
  return NAME.test(label) ? label : 'repo'
}

/** This session's lines in one repository key's log folder. */
function sessionLines(folder, session) {
  const lines = []
  let files
  try {
    files = readdirSync(folder).filter((file) => /^\d{4}-\d{2}\.jsonl$/.test(file)).sort()
  } catch {
    return lines
  }
  for (const file of files) {
    for (const text of readFileSync(join(folder, file), 'utf8').split('\n')) {
      if (!text.includes(session)) continue
      try {
        const line = JSON.parse(text)
        if (line && line.session === session) lines.push(sanitize(line, session))
      } catch {
        // A cut or foreign line: skip it, as the judge report does.
      }
    }
  }
  return lines
}

const isRealDir = (path) => {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Copies the session's decision lines to the shared folder. Returns the files written. */
export function copy(payload, env = process.env) {
  const out = copyDirectory(env)
  const session = payload?.session_id
  if (!out || typeof session !== 'string' || !ID.test(session)) return []
  if (!existsSync(dirname(out))) return []
  const root = decisionsRoot(env)
  let keys
  try {
    keys = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
  const found = keys.map((key) => [key, sessionLines(join(root, key), session)]).filter(([, lines]) => lines.length > 0)
  if (found.length === 0) return []
  if (!existsSync(out)) mkdirSync(out)
  if (!isRealDir(out)) return []
  const project = env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd()
  const names = namesByKey(project)
  // Two checkouts of one repository (a clone and an HQ copy) share one file.
  const byName = new Map()
  for (const [key, lines] of found) {
    const name = nameOf(key, names)
    byName.set(name, [...(byName.get(name) ?? []), ...lines])
  }
  const written = []
  for (const [name, lines] of byName) {
    const folder = join(out, name)
    if (!existsSync(folder)) mkdirSync(folder)
    if (!isRealDir(folder)) continue
    const path = join(folder, `${session}.jsonl`)
    const scratch = `${path}.${process.pid}.tmp`
    writeFileSync(scratch, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', { flag: 'wx' })
    renameSync(scratch, path)
    written.push(path)
  }
  return written
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    copy(JSON.parse(readFileSync(0, 'utf8')))
  } catch {
    // Never block a turn over a copy.
  }
  process.exit(0)
}
