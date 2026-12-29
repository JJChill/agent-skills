#!/usr/bin/env node
/**
 * Claude Code hook entry point for Probity that sees sub-agent work.
 *
 * When a Claude Code sub-agent (the Agent/Task tool, including
 * `isolation: "worktree"` agents) calls a tool, the PreToolUse payload
 * carries the PARENT session's `transcript_path` plus an `agent_id`.
 * The sub-agent's own tool calls and their output are recorded only in
 * `<session>/subagents/agent-<agent_id>.jsonl` next to the parent
 * transcript. Probity reads `transcript_path`, so every history-based
 * rule judged a sub-agent's writes and commits against the parent's
 * history: the TDD judge never saw the sub-agent's red runs, and the
 * characterization marker could never be released (issue #40).
 *
 * This wrapper points `transcript_path` at the sub-agent's transcript
 * when the payload names an agent and that file exists, then runs the
 * project's Probity unchanged. Anything else passes through verbatim.
 *
 * It also keeps long sessions working (issue #54). Probity refuses to
 * read a transcript over 100 MiB, and every history-based rule then
 * fails closed until the session is restarted. When the transcript is
 * over that limit, the wrapper copies its most recent part (whole lines
 * only) to a private temp file, points `transcript_path` there, and
 * deletes the copy when Probity exits. The gates only need recent
 * events: the last test run, the red before a green.
 *
 * It also drops Claude Code's `api-request-blob` entries (issue #138).
 * Each re-records a tool_use after its result, so Probity saw every call
 * twice, the second time with no output, and the commit gate judged that
 * empty copy as the last test run. When the transcript has any, Probity
 * gets a private copy without them.
 *
 * And it runs Probity in the right tree (issue #66). The hook `cd`s to
 * $CLAUDE_PROJECT_DIR, which still names the main checkout after a
 * session moves into a worktree (EnterWorktree, or an `isolation:
 * "worktree"` sub-agent). Probity finds its config by searching upward
 * from its working directory, so every rule judged the main checkout's
 * specs and files. When the edited file (or, for a command, the
 * session's cwd) is inside a git worktree nested in the project that
 * has its own probity.config.*, the wrapper starts Probity there. That
 * config's imports still resolve from the project's node_modules, one
 * directory level up the tree.
 *
 * The same goes for a worktree beside the project (`git worktree add
 * ../<name>`, issue #90), found through `git worktree list`. Its config
 * can't reach the project's node_modules by walking upward, so the
 * wrapper adds that directory to NODE_PATH, which Node consults only
 * after the worktree's own node_modules. When the packages resolve
 * nowhere, Probity's deny says to run `npm ci` in that tree.
 *
 * A Bash call keeps the session's cwd, so it reaches another worktree by
 * path (issue #92): `sed -i … ../<name>/src/A.kt` from the main checkout.
 * The wrapper reads the files a command writes with the shell-write
 * screen's own parser and also runs Probity in each other tree they lie
 * in, so the config that covers a file judges its write; the first deny
 * stands. It passes the session's cwd as PROBITY_SESSION_CWD, so the
 * screen resolves a command's relative paths from where it runs.
 *
 * Finally, it keeps a broken config fixable (issue #81). Probity loads
 * probity.config.* on every call and blocks everything when that load
 * throws, including the edit that would fix it. So for an Edit or Write
 * to the config Probity would load, the wrapper loads the after-state
 * first (in a scratch copy beside the config) and blocks an edit that
 * would leave it unloadable. And if the config already fails to load,
 * edits to it pass through to the normal permission flow while every
 * other call stays blocked, with a deny that says how to recover.
 *
 * Claude Code lets a call through when its hook exits with a status
 * other than 0 or 2, or runs past its timeout (issue #289). So a Probity
 * run that ends without a verdict (a signal, or another exit without a
 * deny) blocks the call, in any tree, and so does the wrapper itself
 * failing: an error, an exit before it gave a verdict (13 for a config
 * that never finishes loading, 1 for an error thrown from a callback),
 * or still running 3 seconds past the deadline. A child that answered
 * and exited keeps its verdict even when a process it started holds its
 * pipe; the processes in its process group are stopped. A deny a rule's
 * stdout output surrounds, which the host could not parse, goes to
 * stdout alone and the rest to stderr; the last deny wins. The runs get
 * a deadline PROBITY_CLAUDE_TIMEOUT_S seconds (a plain number; default
 * 540, below Claude Code's 600) after the wrapper started, or an earlier
 * PROBITY_HOOK_DEADLINE_MS from the host (a plain integer later than the
 * wrapper's start); past it the wrapper stops each run's process group
 * and blocks the call. A signal to the wrapper stops every process group
 * still running before it ends with that signal, with nothing written
 * to stdout. The runs themselves are supervised in
 * probity-claude-runs.mjs.
 *
 * It also writes one decision line per hook call (issue #267). It takes
 * `--debug` over: each run writes a private file in a `0700` temp
 * directory, the user's own debug log (the first `--debug`, else
 * PROBITY_DEBUG) gets each entry copied on, and the line is made from
 * the run that answered (rules/decision-line.ts) and handed to a
 * detached child (decision-log-writer.mjs) that the hook does not wait
 * for. With PROBITY_DECISION_LOG off and no debug log asked for, no
 * `--debug` is passed and no child starts.
 *
 * Use it in place of the probity bin in `.claude/settings.json`:
 *
 *   "command": "cd \"$CLAUDE_PROJECT_DIR\" && ./node_modules/.bin/probity-claude"
 *
 * Extra arguments are forwarded; `--agent claude-code` is added unless
 * one is given. Probity is resolved from the working
 * directory's node_modules, exactly as the direct bin would be.
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import Module, { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { OUTSIDE, decisionLogOff, formatDecisionLine } from './decision-log.mjs'
import { forwardedSignal, runDeadline, runUntil, startProbity, timeoutWarning, timerDelay } from './probity-claude-runs.mjs'

/** The sub-agent transcript for a payload, or null to keep the original. */
export function subagentTranscript(payload) {
  const { agent_id: agentId, transcript_path: transcript } = payload ?? {}
  if (typeof agentId !== 'string' || !/^[\w-]+$/.test(agentId)) return null
  if (typeof transcript !== 'string' || !transcript.endsWith('.jsonl')) return null
  const candidate = join(
    dirname(transcript),
    basename(transcript, '.jsonl'),
    'subagents',
    `agent-${agentId}.jsonl`,
  )
  return existsSync(candidate) ? candidate : null
}

/** Probity refuses transcripts larger than this (`DEFAULT_MAX_BYTES` in its read-jsonl). */
export const PROBITY_MAX_TRANSCRIPT_BYTES = 100 * 1024 * 1024

/**
 * How much of an oversized transcript Probity is given: the newest
 * events. Large enough for hundreds of tool calls with their output,
 * small enough to stay well under the limit as the session grows.
 */
export const TRANSCRIPT_TAIL_BYTES = 32 * 1024 * 1024

/**
 * A private copy of the newest whole lines of `path` when it is larger
 * than `maxBytes`, or null to keep the original. A symlink or anything
 * that is not a regular file is left for Probity, which refuses it.
 */
export function transcriptTail(
  path,
  { maxBytes = PROBITY_MAX_TRANSCRIPT_BYTES, tailBytes = TRANSCRIPT_TAIL_BYTES } = {},
) {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size <= maxBytes) return null
  const length = Math.min(tailBytes, stat.size)
  const buffer = Buffer.alloc(length)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, buffer, 0, length, stat.size - length)
  } finally {
    closeSync(fd)
  }
  // The read almost always starts mid-line: drop that partial line.
  const start = buffer.indexOf(0x0a) + 1
  const dir = mkdtempSync(join(tmpdir(), 'probity-claude-'))
  const tail = join(dir, basename(path))
  writeFileSync(tail, buffer.subarray(start), { mode: 0o600 })
  return tail
}

// Claude Code re-records each assistant message in an entry of this type,
// written after the call's tool_result (issue #138).
const REQUEST_BLOB = '"type":"api-request-blob"'

/**
 * A private copy of `path` without its `api-request-blob` entries, or
 * null when it has none. Each blob repeats a tool_use (same id, the input
 * as sent), and Probity emits every tool_use it reads, so each call
 * appeared twice in history: the real one, then a copy with empty output
 * that the commit gate took for the last test run.
 */
export function withoutRequestBlobs(path) {
  let content
  try {
    if (!lstatSync(path).isFile()) return null
    content = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  if (!content.includes(REQUEST_BLOB)) return null
  const isBlob = (line) => {
    if (!line.includes(REQUEST_BLOB)) return false
    try {
      return JSON.parse(line)?.type === 'api-request-blob'
    } catch {
      return false
    }
  }
  const lines = content.split('\n')
  const kept = lines.filter((line) => !isBlob(line))
  if (kept.length === lines.length) return null
  const dir = mkdtempSync(join(tmpdir(), 'probity-claude-'))
  const copy = join(dir, basename(path))
  writeFileSync(copy, kept.join('\n'), { mode: 0o600 })
  return copy
}

const RECORD_ID = /^[\w-]{1,128}$/

/**
 * The session record the agent-skills plugin's `probity-session-record`
 * hook writes for a payload's session (and sub-agent), or null when its
 * ids are unusable (issue #338). A claude.ai cloud project thread keeps
 * the transcript in the host, so `transcript_path` names a file that is
 * never in the container; the hook writes the calls' tool_use and
 * tool_result lines here instead, in the transcript's format. Keep this
 * in step with `sessionRecordPath` in hooks/probity-session-record.mjs
 * (a test checks they agree): $PROBITY_SESSION_RECORD_DIR, else
 * <$CLAUDE_CONFIG_DIR or ~/.claude>/probity/session-record, holding
 * `<session_id>.jsonl` and `<session_id>.agent-<agent_id>.jsonl`.
 */
export function sessionRecordPath(payload, env = process.env) {
  const { session_id: session, agent_id: agent } = payload ?? {}
  if (typeof session !== 'string' || !RECORD_ID.test(session)) return null
  if (agent !== undefined && (typeof agent !== 'string' || !RECORD_ID.test(agent))) return null
  const own = env.PROBITY_SESSION_RECORD_DIR
  const config = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(homedir(), '.claude')
  const dir = own && isAbsolute(own) ? own : join(config, 'probity', 'session-record')
  return join(dir, agent === undefined ? `${session}.jsonl` : `${session}.agent-${agent}.jsonl`)
}

/**
 * The session record to read in place of a missing transcript, or null.
 * The judged agent can write that file (issue #342), so it counts only in
 * a cloud session, where Claude Code sets `CLAUDE_CODE_REMOTE` to `true`
 * and the transcript can be out of reach. Elsewhere a missing transcript
 * is an empty history. Under Kiro it never counts: the shim leaves
 * `transcript_path` out when it can't translate Kiro's own session.
 */
function recordForMissingTranscript(payload, transcript, env) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return null
  if (fromKiroShim(env) || harnessOf(env, payload) === 'kiro') return null
  if (typeof transcript === 'string' && transcript !== '' && existsSync(transcript)) return null
  const path = sessionRecordPath(payload, env)
  return path && asRecorderLeavesIt(path) ? path : null
}

/** Whether `path` is a file as the recorder leaves it: regular, `0600`, one link, owned by this user. */
function asRecorderLeavesIt(path) {
  try {
    const found = lstatSync(path)
    return found.isFile() && (found.mode & 0o777) === 0o600 && found.nlink === 1 && found.uid === process.getuid?.()
  } catch {
    return false
  }
}

/**
 * The stdin to hand Probity — the payload with its transcript repointed
 * at a sub-agent's transcript, or at the session record when the
 * transcript is missing, and/or at the tail of an oversized one,
 * without request blobs — plus a cleanup that deletes any temp copy.
 * Unparseable input passes through unchanged.
 */
export function preparePayload(raw, limits = {}, env = process.env) {
  const unchanged = { input: raw, cleanup: () => {} }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    return unchanged
  }
  const original = payload?.transcript_path
  const found = subagentTranscript(payload) ?? original
  const transcript = recordForMissingTranscript(payload, found, env) ?? found
  if (typeof transcript !== 'string') return unchanged
  const tail = transcriptTail(transcript, limits)
  const filtered = withoutRequestBlobs(tail ?? transcript)
  const chosen = filtered ?? tail ?? transcript
  if (chosen === original) return unchanged
  return {
    input: JSON.stringify({ ...payload, transcript_path: chosen }),
    cleanup: () => {
      for (const copy of [tail, filtered]) {
        if (copy) rmSync(dirname(copy), { recursive: true, force: true })
      }
    },
  }
}

const CONFIG_NAMES = ['ts', 'mts', 'js', 'mjs'].map((ext) => `probity.config.${ext}`)

/** Where the symlink at `path` points, or null when it isn't one. */
function linkTarget(path) {
  try {
    return resolve(realpathSync(dirname(path)), readlinkSync(path))
  } catch {
    return null
  }
}

function canonical(path, depth = 0) {
  // Resolve symlinks on the longest existing prefix (a file being
  // created does not exist yet), so paths compare like the project dir.
  // A link whose target does not exist yet is followed too (#324).
  let head = resolve(path)
  const tail = []
  while (!existsSync(head) && dirname(head) !== head) {
    const target = depth < 40 ? linkTarget(head) : null
    if (target !== null) return join(canonical(target, depth + 1), ...tail)
    tail.unshift(basename(head))
    head = dirname(head)
  }
  try {
    head = realpathSync(head)
  } catch {
    // keep the resolved path
  }
  return join(head, ...tail)
}

function isBelow(parent, child) {
  const path = relative(parent, child)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

// The directory a command explicitly acts in: `git -C <dir>`, else a
// leading `cd <dir> &&`; null when it names none. A command that commits
// is placed by commitDirectories (rules/commit-target.ts) instead, which
// follows every step (#419).
function commandDirectory(command) {
  const unquote = (value) => value.replace(/^(['"])(.*)\1$/, '$2')
  const gitDashC = command.match(/\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/)
  const cd = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/)
  const target = gitDashC?.[1] ?? cd?.[1]
  return target ? unquote(target) : null
}

const worktreeCache = new Map()

/** The roots of every worktree of the repository at `dir`, or [] when git can't say. */
function worktreeRoots(dir) {
  if (!worktreeCache.has(dir)) worktreeCache.set(dir, listWorktrees(dir))
  return worktreeCache.get(dir)
}

function listWorktrees(dir) {
  try {
    const listing = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
    return listing
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => canonical(line.slice('worktree '.length)))
  } catch {
    return []
  }
}

/**
 * The git worktree to run Probity in for this payload, or null to stay
 * in `projectDir`: the nearest directory holding `.git` above the edited
 * file (for a command, the session's cwd), when it lies below
 * `projectDir` and has its own Probity config. Outside `projectDir`, the
 * worktree of the project's repository that holds that path (a sibling
 * made with `git worktree add ../<name>`), when it has its own config.
 * Else, for a path written below one of those trees that a symlink takes
 * outside them, the repository it lands in, when it has its own config that
 * no other user can have written (#324). A file goes by where it lands. A
 * command's directory is its `git -C <dir>` or leading `cd <dir> &&`,
 * else the session's cwd.
 */
export function probityDirectory(payload, projectDir) {
  const input = payload?.tool_input ?? {}
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : null
  const file = [input.file_path, input.notebook_path].find((value) => typeof value === 'string')
  const base = cwd ?? projectDir
  let start
  if (file) start = dirname(isAbsolute(file) ? file : resolve(base, file))
  else if (typeof input.command === 'string') start = resolve(base, commandDirectory(input.command) ?? '.')
  else if (cwd) start = cwd
  else return null
  const project = canonical(projectDir)
  const folder = canonical(start)
  // A file that is itself a link lands elsewhere than its folder (#324).
  // Where it lands decides, unless no config there can be used.
  const landing = file ? dirname(canonical(join(start, basename(file)))) : folder
  const tree = coveringTree(landing, start, project) ?? (landing === folder ? null : coveringTree(folder, start, project))
  return tree === project ? null : tree
}

/** The tree whose config covers the folder `target` (canonical), reached by
 *  `start` as written: `project` for its own files, null when none does. */
function coveringTree(target, start, project) {
  const hasConfig = (dir) => CONFIG_NAMES.some((name) => existsSync(join(dir, name)))
  for (let dir = target; isBelow(project, dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return hasConfig(dir) ? dir : null
  }
  if (target === project || isBelow(project, target)) return project
  const sibling = worktreeRoots(project)
    .filter((root) => root !== project && (root === target || isBelow(root, target)))
    .sort((a, b) => b.length - a.length)[0]
  if (sibling) return hasConfig(sibling) ? sibling : null
  if (!isWrittenBelow([project, ...worktreeRoots(project)], start)) return null
  let linked = target
  while (!existsSync(join(linked, '.git')) && dirname(linked) !== linked) linked = dirname(linked)
  const config = CONFIG_NAMES.map((name) => join(linked, name)).find((path) => existsSync(path))
  return config && isOurs(linked) && isOurs(config) ? linked : null
}

/** Whether `path` as written, links not followed, is one of `roots` (canonical) or below it. */
function isWrittenBelow(roots, path) {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    if (roots.includes(canonical(dir))) return true
    if (dirname(dir) === dir) return false
  }
}

/** Whether only this user, its group or root can have written `path`: a
 *  link can lead to a shared folder, and a config there is code (#324). */
function isOurs(path) {
  if (typeof process.getuid !== 'function') return true
  const { uid, mode } = statSync(path)
  return (uid === process.getuid() || uid === 0) && (mode & 0o002) === 0
}

/**
 * A module of the package's rules: the TypeScript source when it is
 * there (this repository, loaded through jiti, as Probity loads
 * configs), else the built module an installed package ships. Null when
 * neither loads.
 */
async function loadRulesModule(name) {
  const source = fileURLToPath(new URL(`../rules/${name}.ts`, import.meta.url))
  const built = new URL(`../dist/rules/${name}.js`, import.meta.url)
  try {
    if (existsSync(source)) {
      const { createJiti } = await import('jiti')
      return await createJiti(import.meta.url).import(source)
    }
    if (existsSync(fileURLToPath(built))) return await import(built.href)
  } catch {
    // Without it, Probity still runs as before.
  }
  return null
}

/** `shellWritePaths` from the package's shell-write screen, or null. */
async function loadShellWritePaths() {
  return (await loadRulesModule('shell-writes'))?.shellWritePaths ?? null
}

const HIDDEN_COMMIT_REASON =
  "Probity: can't tell which worktree this commits in, so it can't check the commit against that worktree's files. " +
  'The command sets the directory in a way this check does not read, such as a variable set elsewhere, a command ' +
  'substitution, a glob, `--git-dir` or `GIT_DIR`. Write the path out: `cd <path> && git commit …` or `git -C <path> commit …`.'

/** Each directory a Bash command may commit in, null for one its text
 *  doesn't show; [] when it commits nowhere (#419). */
async function commitPlaces(payload, projectDir) {
  const command = payload?.tool_input?.command
  if (payload?.tool_name !== 'Bash' || typeof command !== 'string' || !/\bcommit\b/.test(command)) return []
  const cwd = typeof payload.cwd === 'string' ? resolve(projectDir, payload.cwd) : projectDir
  return (await loadRulesModule('commit-target'))?.commitDirectories(command, cwd) ?? []
}

/** The trees whose configs cover commits made in `places`: the project for one no other covers. */
function committedTrees(projectDir, places) {
  const project = canonical(projectDir)
  const trees = places.filter((dir) => dir !== null).map((dir) => coveringTree(canonical(dir), dir, project) ?? project)
  return [...new Set(trees)].map((tree) => (tree === project ? projectDir : tree))
}

/**
 * The stdin to hand Probity with a tool write's `file_path` (or
 * `notebook_path`) replaced by where the write really lands, when that
 * is inside `root` (issue #221). Probity matches the path against the
 * `files` globs as written, so a symlink at an excluded path stood in
 * for the in-scope file it points at. A landing outside `root`, a path
 * that lands where it says, and input that isn't a JSON payload pass
 * through unchanged. `landedWithin` is rules/landing.ts's.
 */
export function landedInput(input, root, landedWithin) {
  let payload
  try {
    payload = JSON.parse(input)
  } catch {
    return input
  }
  const toolInput = payload?.tool_input
  if (!toolInput || typeof toolInput !== 'object') return input
  const base = typeof payload.cwd === 'string' && isAbsolute(payload.cwd) ? payload.cwd : root
  let changed = false
  const next = { ...toolInput }
  for (const key of ['file_path', 'notebook_path']) {
    const file = toolInput[key]
    if (typeof file !== 'string' || file === '') continue
    const absolute = isAbsolute(file) ? file : resolve(base, file)
    const landed = landedWithin(root, absolute)
    if (landed === absolute) continue
    next[key] = landed
    changed = true
  }
  return changed ? JSON.stringify({ ...payload, tool_input: next }) : input
}

/**
 * The other trees a Bash command writes into (issue #92): for each path
 * the shell-write screen reads from the command, the worktree whose
 * config covers it (a nested or sibling worktree with its own config,
 * else the project), leaving out `workDir`, where Probity runs anyway.
 * A session's commands keep its cwd, so a write into a sibling worktree
 * arrives as an absolute or `../` path from the main checkout.
 */
export function writtenTrees(payload, projectDir, workDir, shellWritePaths) {
  const skip = canonical(workDir)
  const trees = new Set()
  const project = canonical(projectDir)
  for (const { file, tree } of writeTargets(payload, projectDir, shellWritePaths)) {
    // `mv` and `ln -sf` replace a link itself, so the tree that holds it counts too (#324).
    const folder = canonical(dirname(file))
    const holder = dirname(canonical(file)) === folder ? null : coveringTree(folder, dirname(file), project)
    for (const each of [tree, holder]) if (each && each !== skip) trees.add(each)
  }
  return [...trees]
}

/**
 * Each path the shell-write screen reads from a Bash command, with the
 * canonical tree whose config covers it, or null outside every tree.
 * [] for any other call, or when the screen can't read the command.
 */
export function writeTargets(payload, projectDir, shellWritePaths) {
  const command = payload?.tool_input?.command
  if (payload?.tool_name !== 'Bash' || typeof command !== 'string' || !shellWritePaths) return []
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : projectDir
  let paths
  try {
    paths = shellWritePaths(command, cwd)
  } catch {
    return []
  }
  const project = canonical(projectDir)
  return paths.map((file) => {
    const tree =
      probityDirectory({ cwd, tool_name: 'Edit', tool_input: { file_path: file } }, projectDir) ??
      (isBelow(project, canonical(file)) ? project : null)
    return { file, tree: tree ? canonical(tree) : null }
  })
}

/** Whether `response` (Probity's stdout) is a deny. */
function isDeny(response) {
  try {
    return JSON.parse(response)?.hookSpecificOutput?.permissionDecision === 'deny'
  } catch {
    return false
  }
}

/** The end (exclusive) of the JSON object that opens at `from`, before `limit`, or -1. */
function objectEnd(text, from, limit) {
  let depth = 0
  let inString = false
  for (let i = from; i < limit; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return -1
}

const RESPONSE_START = '{"hookSpecificOutput"'

/**
 * A run's stdout read as its verdict. Empty output, and output that
 * parses as JSON as a whole, stay exactly as they are. Otherwise
 * something else wrote to stdout (a rule's `console.log`, say) around
 * Probity's response, which the host could not parse: a deny is found
 * inside it, the last one winning, and the rest becomes `noise`.
 * Output with no deny in it stays as it is, even when it holds another
 * response: read out of noise, an allow would skip the host's
 * permission prompt. A response that parsed as a whole is never
 * re-read.
 *
 * Probity writes its response as one `JSON.stringify` line starting
 * with `{"hookSpecificOutput"`, and no such text can occur inside it
 * (its quotes in strings are escaped). So each candidate is scanned
 * only up to the end of its line or the next candidate, and the whole
 * read stays linear in the output's length.
 */
export function hookVerdict(stdout) {
  const unchanged = { stdout, noise: '' }
  if (stdout.trim() === '') return unchanged
  try {
    JSON.parse(stdout)
    return unchanged
  } catch {
    // Not one response: look inside it.
  }
  const starts = []
  for (let at = stdout.indexOf(RESPONSE_START); at !== -1; at = stdout.indexOf(RESPONSE_START, at + RESPONSE_START.length)) {
    starts.push(at)
  }
  let chosen = null
  let lineEnd = -1
  starts.forEach((at, index) => {
    if (lineEnd < at) {
      lineEnd = stdout.indexOf('\n', at)
      if (lineEnd === -1) lineEnd = stdout.length
    }
    const end = objectEnd(stdout, at, Math.min(lineEnd, starts[index + 1] ?? stdout.length))
    // Only a deny is read out of noise; any other response stays in it.
    if (end !== -1 && isDeny(stdout.slice(at, end))) chosen = { at, end }
  })
  if (!chosen) return unchanged
  return { stdout: stdout.slice(chosen.at, chosen.end), noise: stdout.slice(0, chosen.at) + stdout.slice(chosen.end) }
}

/**
 * Whether a run ended without an answer the host can act on. Probity
 * itself always exits 0 with a response on stdout (empty for allow,
 * a deny when a rule blocks, when a rule throws, when the config fails
 * to load, or when the payload is bad), or 2 with a reason on stderr
 * for a bad command line, which Claude Code blocks on. Anything else is
 * a crash: a signal, a start that failed and a timeout all settle with
 * status 1, and Claude Code would let any other status without a deny
 * through.
 */
function hasNoAnswer(run) {
  return run.status !== 0 && run.status !== 2 && !isDeny(run.stdout)
}

/**
 * Which of the runs answers the call. The first deny that arrived in
 * time stands (`run`), then a bad-command-line exit 2, which Claude
 * Code blocks on. Otherwise the call is blocked when any tree timed out
 * (`late`, every such run) or ended without an answer (`failed`, the
 * first), since Claude Code would let it through. Else the first run's
 * answer stands.
 */
export function pickAnswer(runs) {
  const answer = runs.find((run) => isDeny(run.stdout) && !run.timedOut) ?? runs.find((run) => run.status === 2)
  if (answer) return { run: answer }
  const late = runs.filter((run) => run.timedOut)
  if (late.length > 0) return { late }
  const failed = runs.find(hasNoAnswer)
  if (failed) return { failed }
  return { run: runs[0] }
}

/** The deny reason for a run that ended without an answer (see {@link hasNoAnswer}). */
export function noAnswerReason(run, command) {
  const how = run.error
    ? `could not start (${run.error})`
    : run.signal
      ? `was killed by ${run.signal}`
      : `exited with status ${run.status}`
  const tail = run.stderr.trim().slice(-500)
  return (
    `Probity: Probity in ${run.dir} ${how} without a verdict, so no rule judged this call and it is ` +
    `blocked; to see the failure, run ${command} in ${run.dir} with the hook payload on stdin.` +
    (tail ? ` Its stderr ended with: ${tail}` : '')
  )
}

/**
 * The deny reason for runs still going at the deadline. When the
 * deadline had already passed before the runs could start (`passed`),
 * it says so instead of a duration; when `seconds` rounds to nothing
 * positive (a host deadline moments after the wrapper's start), it says
 * the deadline passed while Probity ran. It never gives zero or
 * negative seconds.
 */
export function timeoutReason(dirs, seconds, fromHost, passed = false) {
  const where = dirs.join(', ')
  const deadline = fromHost ? "the host's hook deadline" : 'the hook deadline'
  const rounded = Math.round(seconds * 10) / 10
  if (passed) {
    return `Probity: ${deadline} had already passed before Probity could run in ${where}, so probity-claude blocks this call. Retry the call.`
  }
  const lets = fromHost ? 'the host lets a call through when its hook deadline passes' : 'Claude Code lets a call through when its hook times out'
  if (!(rounded > 0)) {
    return `Probity: Probity was still running in ${where} when ${deadline} passed, and ${lets}, so probity-claude blocks it. Retry the call.`
  }
  return (
    `Probity: Probity took longer than ${rounded} second${rounded === 1 ? '' : 's'} in ${where}, and ${lets}, ` +
    'so probity-claude blocks it. Retry the call.'
  )
}

/**
 * `env` with `projectDir`'s node_modules appended to NODE_PATH, so a
 * config in a worktree without its own packages loads the project's.
 * Node consults NODE_PATH only after the node_modules directories above
 * the importing file, so a worktree's own install still wins.
 */
export function withPackageFallback(env, projectDir) {
  const fallback = join(projectDir, 'node_modules')
  const paths = (env.NODE_PATH ?? '').split(delimiter).filter(Boolean)
  return paths.includes(fallback) ? env : { ...env, NODE_PATH: [...paths, fallback].join(delimiter) }
}

const MISSING_PACKAGE = /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/

const INSTALL_COMMAND =
  /^\s*(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|yarn(?:\s+install)?|bun\s+install)(?:\s+-[\w-]+(?:=\S+)?)*\s*$/

/**
 * Whether `command` only installs packages, with nothing chained to it.
 * When a config's packages resolve nowhere, every call is denied but
 * this one, so the session can install them. Mirrors the Kiro shim's
 * `install` check (kiro/probity-kiro-translate.py).
 */
export function isInstallCommand(command) {
  return typeof command === 'string' && INSTALL_COMMAND.test(command)
}

/**
 * `args` without any `--debug <path>` pair, and the user's debug log:
 * the first `--debug` path, else `env.PROBITY_DEBUG`, anchored to
 * `projectDir` when relative; null when neither is given. As on
 * origin/main, the word after a `--debug` is its path whatever it
 * starts with, so `--debug --agent claude-code` names a log called
 * `--agent` and leaves `claude-code` behind, which Probity ignores.
 * Probity reads only the first `--debug`, so one left behind would
 * replace the wrapper's private file. An empty first path, like an
 * empty `PROBITY_DEBUG`, is no log, as Probity treats it, and
 * PROBITY_DEBUG then applies. A `--debug` is bare only as the last
 * word: then it stays when it is the first, so Probity still rejects
 * the command line as before, and after a pair it is dropped, since
 * Probity, reading only the first, never reached it.
 */
export function splitDebugArgs(args, projectDir, env = {}) {
  const forwarded = []
  let paired = false
  let userLog = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--debug') {
      if (i + 1 < args.length) {
        const value = args[i + 1]
        if (!paired && value !== '') userLog = isAbsolute(value) ? value : join(projectDir, value)
        paired = true
        i++
        continue
      }
      if (paired) continue
    }
    forwarded.push(args[i])
  }
  const fromEnv = typeof env.PROBITY_DEBUG === 'string' ? env.PROBITY_DEBUG.trim() : ''
  if (userLog === null && fromEnv) userLog = isAbsolute(fromEnv) ? fromEnv : join(projectDir, fromEnv)
  return { args: forwarded, userLog }
}

const flag = (name) => (typeof constants[name] === 'number' ? constants[name] : 0)
/** How the user's debug log is opened: append, created `0600`, never through a symlink or waiting on a FIFO. */
const DEBUG_LOG_FLAGS = flag('O_WRONLY') | flag('O_APPEND') | flag('O_CREAT') | flag('O_NOFOLLOW') | flag('O_NONBLOCK')

/**
 * Appends each of `entries` (Buffers) to the user's debug log at `path`,
 * in order: null when written, else a fixed reason. It must be a
 * regular file of this user's with one link; its mode bits are left as
 * they are, so a log Probity made `0644` keeps working. A missing
 * directory is not made, as Probity's own `appendFile` does not. Never
 * throws.
 */
export function appendDebugEntries(path, entries) {
  if (entries.length === 0) return null
  let fd
  try {
    fd = openSync(path, DEBUG_LOG_FLAGS, 0o600)
    const stats = fstatSync(fd)
    const uid = process.getuid?.()
    if (!stats.isFile()) return 'not a regular file'
    if (uid !== undefined && stats.uid !== uid) return 'owner'
    if (stats.nlink !== 1) return 'links'
    for (const entry of entries) {
      for (let at = 0; at < entry.length; ) at += writeSync(fd, entry, at, entry.length - at)
    }
    return null
  } catch (error) {
    return typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) ? `open failed: ${error.code}` : 'error'
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/** The program the decision line is handed to. */
const WRITER = fileURLToPath(new URL('./decision-log-writer.mjs', import.meta.url))

/** The only variables the writer gets: where the log goes, and what Node needs on Windows. */
const WRITER_ENV = ['HOME', 'XDG_STATE_HOME', 'PROBITY_DECISION_LOG', 'PROBITY_DECISION_LOG_PATHS', 'SystemRoot']

/**
 * Hands one formatted decision line to `writer` in a detached child and
 * returns at once: the line goes on its standard input (a command line
 * shows in `ps`), the child shares no stdout or stderr with the hook,
 * and nothing waits for it, so a stalled file system holds up only the
 * child. A line fits in a pipe's buffer, so the write completes before
 * this returns, even when the process exits right after. `start` is the
 * spawn, for tests. Never throws.
 */
export function handOff(text, projectDir, env, writer = WRITER, start = spawn) {
  try {
    const childEnv = {}
    for (const name of WRITER_ENV) if (typeof env[name] === 'string') childEnv[name] = env[name]
    // windowsHide: a detached child on Windows gets a console of its own, which would show as a window.
    const child = start(process.execPath, [writer, projectDir], { cwd: resolve('/'), detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: childEnv })
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    child.stdin.end(text)
    child.unref()
  } catch {
    // The line is lost; the verdict is not.
  }
}

/** `PROBITY_HOOK_ID` when it is 16 lowercase hex digits (the Kiro shim sets it), else a random id. */
export function hookId(env) {
  const given = env.PROBITY_HOOK_ID
  return typeof given === 'string' && /^[0-9a-f]{16}$/.test(given) ? given : randomBytes(8).toString('hex')
}

/** What the Kiro shim exports as `PROBITY_KIRO_HOOK_STARTED`: its start in epoch seconds (`date +%s`), whole or with a fraction. */
const KIRO_STARTED = /^[1-9]\d{0,11}(?:\.\d{1,9})?$/

/** Whether the call came through the Kiro shim: its start-time marker is in the environment and well formed. */
function fromKiroShim(env) {
  return typeof env.PROBITY_KIRO_HOOK_STARTED === 'string' && KIRO_STARTED.test(env.PROBITY_KIRO_HOOK_STARTED)
}

/** The most of `PROBITY_KIRO_STAGES` read, and the most stages taken from it. */
const KIRO_STAGES_CHARS = 4096
const KIRO_STAGES_KEPT = 16
const KIRO_STAGE_MAX_MS = 3_600_000
/** The judge report's `NAME` form (`rules/trace-forms.ts`), which `rules/decision-line` keeps a stage name to. */
const STAGE_NAME = /^[A-Za-z][\w.:()-]{0,79}$/

/**
 * The Kiro shim's timings for the line's `kiro` object: each stage of
 * `PROBITY_KIRO_STAGES` (`name=epoch-seconds ...`, a comma allowed as the
 * decimal mark, as some locales give `EPOCHREALTIME`) as whole
 * milliseconds from `PROBITY_KIRO_HOOK_STARTED`. A stage that is not a
 * number, or falls before the start or an hour after it, is dropped;
 * `rules/decision-line` keeps only names of the report's `NAME` form.
 * Undefined outside the shim or with no stage left.
 */
export function kiroFacts(env) {
  if (!fromKiroShim(env) || typeof env.PROBITY_KIRO_STAGES !== 'string') return undefined
  const started = Number(env.PROBITY_KIRO_HOOK_STARTED)
  const stages = {}
  let kept = 0
  for (const item of env.PROBITY_KIRO_STAGES.slice(0, KIRO_STAGES_CHARS).split(/\s+/)) {
    if (kept >= KIRO_STAGES_KEPT) break
    const at = item.indexOf('=')
    if (at <= 0 || !/^\d{1,12}(?:[.,]\d{1,9})?$/.test(item.slice(at + 1))) continue
    const name = item.slice(0, at)
    // Checked before it is counted, so names the line would drop cannot crowd out good ones.
    if (!STAGE_NAME.test(name)) continue
    const ms = Math.round((Number(item.slice(at + 1).replace(',', '.')) - started) * 1000)
    if (!(ms >= 0 && ms <= KIRO_STAGE_MAX_MS)) continue
    if (!Object.hasOwn(stages, name)) kept++
    stages[name] = ms
  }
  return kept > 0 ? { stages } : undefined
}

/**
 * `PROBITY_HARNESS` when well formed; else `kiro` when the Kiro shim's
 * own marker, a well-formed `PROBITY_KIRO_HOOK_STARTED`, is in the
 * environment (the shim exports it and its run step passes it on); else
 * `claude-code` when the payload has `hook_event_name`, which the Kiro
 * translation never sets; else `unknown`.
 */
export function harnessOf(env, payload) {
  const given = env.PROBITY_HARNESS
  if (typeof given === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(given)) return given
  if (fromKiroShim(env)) return 'kiro'
  return payload && typeof payload === 'object' && 'hook_event_name' in payload ? 'claude-code' : 'unknown'
}

/** How many characters of a deny reason the line keeps: `PROBITY_DECISION_LOG_REASONS` (at most 500), else 500 under Kiro and 0 elsewhere. */
export function reasonChars(env, harness) {
  const raw = typeof env.PROBITY_DECISION_LOG_REASONS === 'string' ? env.PROBITY_DECISION_LOG_REASONS.trim() : ''
  if (/^\d+$/.test(raw)) return Math.min(Number(raw), 500)
  return harness === 'kiro' ? 500 : 0
}

const SESSION_ID = /^[\w.:-]{1,128}$/
const TOOL_NAME = /^[A-Za-z][\w.:-]{0,63}$/

/** `path` relative to `tree`, or {@link OUTSIDE} when it is not inside it. A name such as `..foo` is inside. */
function inTree(tree, path) {
  const rel = relative(canonical(tree), canonical(path))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : OUTSIDE
}

/** Whether `dir` is a linked worktree's root: its `.git` is a file naming a
 *  gitdir that holds a `commondir`, which a submodule's doesn't. The size
 *  and type are checked first, so nothing else put at that name is read or
 *  waited on. */
function isLinkedWorktree(dir) {
  try {
    const dotGit = join(dir, '.git')
    const info = lstatSync(dotGit)
    if (!info.isFile() || info.size >= 4096) return false
    const gitdir = /^gitdir: (.+?)\s*$/.exec(readFileSync(dotGit, 'utf8'))?.[1]
    return gitdir !== undefined && existsSync(join(resolve(dir, gitdir), 'commondir'))
  } catch {
    return false
  }
}

/** `main` for the project, else the tree directory's name. Kiro's hook runs
 *  from the worktree itself, which is then the project here (#344). */
function treeLabel(tree, projectDir) {
  return canonical(tree) === canonical(projectDir) && !isLinkedWorktree(tree) ? 'main' : basename(canonical(tree))
}

/**
 * The facts of the hook call the decision line starts from, as far as
 * they are known yet: before the payload is read only the id and the
 * harness. Filled in by {@link main}, read by every ending.
 */
const hook = {
  logOn: false,
  started: Date.now(),
  projectDir: null,
  facts: null,
  reasons: 0,
  /** `rules/decision-line`, once loaded; null when it would not load. */
  lines: undefined,
  written: false,
  /** The private `--debug` directory while it exists. */
  privateDir: null,
  /** Whether a verdict has gone to stdout, and the status it goes with, so no later ending writes a second. */
  answered: false,
  answeredStatus: 0,
  /** Seams {@link runAsHook} sets: whether the host has user ids, how the line module loads, and the hand-off. */
  userIds: true,
  loadLines: () => loadRulesModule('decision-line'),
  handOff,
  /** Whether the wait for the line module gave up, so the hook ends without waiting for the load. */
  lineGaveUp: false,
}

/**
 * The longest the hook waits for `rules/decision-line` once it has its
 * answer. A cold jiti compile of the module measured 74 ms in review
 * and 72 to 76 ms here, and a warm one 6 ms, so this leaves room for a slow
 * disk without the line holding up the hook.
 */
export const LINE_MODULE_WAIT_MS = 250

/**
 * Resolves once `lineModule` settles or {@link LINE_MODULE_WAIT_MS}
 * passes, whichever is first; then the line is made with what is
 * there. The timer is cleared once the race is decided, so it holds
 * the process only while the wait lasts.
 */
function lineModuleWithin(lineModule) {
  let timer
  const bound = new Promise((done) => {
    timer = setTimeout(() => {
      hook.lineGaveUp = hook.lines === undefined
      done()
    }, LINE_MODULE_WAIT_MS)
  })
  return Promise.race([lineModule, bound]).finally(() => clearTimeout(timer))
}

/**
 * Writes a verdict to stdout and notes that one is out, with the status
 * it goes with, so the `exit` listener, the backstop and the error path
 * write no second one.
 */
export function writeVerdict(text, status = 0) {
  hook.answered = true
  hook.answeredStatus = status
  process.stdout.write(text)
}

/**
 * The facts from the payload for a call judged in `tree`. Under the Kiro
 * shim, `KIRO_SESSION_ID` is the root conversation (kiro-cli 3.x) and the
 * payload's `session_id` the event's own session, which the shim copies
 * from the event: when both are well formed and differ, the root is
 * `session` and the event's session `agent`, a sub-agent's.
 */
function payloadFacts(payload, tree, projectDir, env = process.env) {
  const facts = {}
  for (const [key, from] of [['session', 'session_id'], ['agent', 'agent_id']]) {
    const value = payload?.[from]
    if (typeof value === 'string' && SESSION_ID.test(value)) facts[key] = value
  }
  const root = env.KIRO_SESSION_ID
  if (fromKiroShim(env) && typeof root === 'string' && SESSION_ID.test(root)) {
    if (facts.session !== undefined && facts.session !== root && facts.agent === undefined) facts.agent = facts.session
    facts.session = root
  }
  facts.tree = treeLabel(tree, projectDir)
  const name = payload?.tool_name
  facts.tool = typeof name === 'string' && TOOL_NAME.test(name) ? name : '(other)'
  const input = payload?.tool_input ?? {}
  const file = [input.file_path, input.notebook_path].find((value) => typeof value === 'string' && value !== '')
  if (file) {
    const base = typeof payload.cwd === 'string' && isAbsolute(payload.cwd) ? payload.cwd : tree
    facts.file = inTree(tree, isAbsolute(file) ? file : resolve(base, file))
  }
  const kiro = kiroFacts(env)
  if (kiro) facts.kiro = kiro
  return facts
}

/** Removes the private `--debug` directory, if there is one. */
function removePrivateDir() {
  if (hook.privateDir === null) return
  try {
    rmSync(hook.privateDir, { recursive: true, force: true })
  } catch {}
  hook.privateDir = null
}

/**
 * Makes the line with `make(lines, facts, options)` and hands it off,
 * once per hook call and only while the log is on. `lines` is the
 * decision-line module, or null when it did not load, and `make` then
 * gives the line it can. Never throws, so the verdict stands whatever
 * happens here.
 */
function writeLine(make, extra = {}) {
  if (!hook.logOn || hook.written) return
  hook.written = true
  try {
    const facts = { id: hook.id, at: new Date().toISOString(), ms: Math.max(0, Math.round(Date.now() - hook.started)), harness: hook.harness, tool: '(other)', ...hook.facts, ...extra }
    const line = make(hook.lines ?? null, facts, { reasons: hook.reasons })
    const text = formatDecisionLine(line)
    if (text) hook.handOff(text, hook.projectDir ?? safeCwd(), process.env)
  } catch {
    // No line, and nothing else changes.
  }
}

function safeCwd() {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

/**
 * The line when `rules/decision-line` did not load in time: only what
 * is known, marked as such. The tree name and the paths are text the
 * judged agent chose, which only that module checks and cuts
 * (`cutPath`, the `NAME` form), so they are left out unless the tree
 * is `main`. So are the Kiro shim's stage names (`kiro`).
 */
function bareLine(facts, decision, fixed = {}) {
  const { ms, tree, file, writes, kiro, ...rest } = facts
  return { v: 1, ...rest, ...(tree === 'main' && { tree }), decision, ...fixed, ms, missing: ['decision-line'] }
}

/** Writes the line for an outcome the wrapper decided itself (`rules/decision-line`'s `outcomeLine`). */
function writeOutcome(outcome, extra) {
  writeLine((lines, facts, options) =>
    lines ? lines.outcomeLine(facts, outcome, options) : bareLine(facts, outcome.decision, { by: outcome.by, class: outcome.class }),
  extra)
}

/** The parsed `--debug` entry Probity wrote, or null when it is missing, empty or not JSON. */
function parsedEntry(buffer) {
  if (!buffer || buffer.length === 0) return null
  try {
    const text = buffer.toString('utf8')
    const end = text.indexOf('\n')
    return JSON.parse(end === -1 ? text : text.slice(0, end))
  } catch {
    return null
  }
}

/** Each run's private `--debug` file, read whole; null for one that is missing. */
function readEntries(files) {
  return files.map((file) => {
    try {
      return file ? readFileSync(file) : null
    } catch {
      return null
    }
  })
}

/**
 * The config Probity will load when run in `dir` with `args`: its
 * `--config` (resolved against `dir`, as Probity does), else the
 * nearest probity.config.* searching upward. Null when there is none.
 */
export function activeConfig(dir, args = []) {
  const flag = args.indexOf('--config')
  if (flag !== -1 && typeof args[flag + 1] === 'string') return resolve(dir, args[flag + 1])
  for (let current = resolve(dir); ; current = dirname(current)) {
    const name = CONFIG_NAMES.find((candidate) => existsSync(join(current, candidate)))
    if (name) return join(current, name)
    if (dirname(current) === current) return null
  }
}

/** Whether the payload is an Edit or Write of `config`. */
export function targetsConfig(payload, config) {
  if (!config || !['Edit', 'Write'].includes(payload?.tool_name)) return false
  const file = payload.tool_input?.file_path
  if (typeof file !== 'string') return false
  const base = typeof payload.cwd === 'string' ? payload.cwd : process.cwd()
  return canonical(isAbsolute(file) ? file : resolve(base, file)) === canonical(config)
}

/**
 * The content an Edit or Write leaves `path` with, or null when Claude
 * Code would reject the call anyway (old_string missing, or ambiguous
 * without replace_all). Matches in LF space, like Probity's applyEdit.
 */
export function afterState(payload, path) {
  const input = payload?.tool_input ?? {}
  if (payload?.tool_name === 'Write') return typeof input.content === 'string' ? input.content : null
  if (typeof input.old_string !== 'string' || typeof input.new_string !== 'string') return null
  let current
  try {
    current = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  } catch {
    return null
  }
  const oldString = input.old_string.replace(/\r\n/g, '\n')
  const newString = input.new_string.replace(/\r\n/g, '\n')
  if (oldString === '' || !current.includes(oldString)) return null
  if (!input.replace_all && current.indexOf(oldString) !== current.lastIndexOf(oldString)) return null
  return input.replace_all
    ? current.replaceAll(oldString, () => newString)
    : current.replace(oldString, () => newString)
}

/**
 * The config check's scratch copy while it exists, so that the ways the
 * wrapper ends on its own (exit 13 from a config that never loads, the
 * backstop) can remove it from the user's working tree.
 */
let checkCopy = null

/** Removes the config check's scratch copy, if there is one. */
function removeCheckCopy() {
  if (checkCopy === null) return
  rmSync(checkCopy, { force: true })
  checkCopy = null
}

/** Whether process `pid` is gone (any answer but "no such process" counts as running). */
function processGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

/**
 * Removes the scratch copies beside `config` that an earlier wrapper,
 * killed or signalled during its check, left behind: exactly
 * `.probity-config-check-<pid><the config's extension>`, for a pid
 * that is not this process and no longer running. An entry it cannot
 * remove (a directory of that name, say) is left: a throw here would
 * keep every later check from running. The check installs no signal
 * listener of its own, since one would keep a config that loops
 * synchronously from being ended by a signal.
 */
function removeStaleCopies(config) {
  const ext = extname(config).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^\\.probity-config-check-([1-9]\\d*)${ext}$`)
  const dir = dirname(config)
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const pid = pattern.exec(name)?.[1]
    if (pid === undefined || Number(pid) === process.pid || !processGone(Number(pid))) continue
    try {
      rmSync(join(dir, name), { force: true })
    } catch {
      // Not removable: leave it and go on to the check.
    }
  }
}

/**
 * Loads `config` with Probity's own loader and returns the error
 * message, or null when it loads. With `content`, loads that text
 * instead, from a scratch file beside the config so its relative and
 * node_modules imports resolve the same way; the scratch file's name
 * is not one Probity would ever pick up, an existing file of that name
 * is never overwritten, and the copy is always removed.
 * Throws only when the check itself cannot run (no loader, no scratch).
 */
export async function configLoadError(probityRoot, config, content) {
  // loadConfig is not on the package's exports map; import it by path.
  const { loadConfig } = await import(pathToFileURL(join(probityRoot, 'dist', 'config.js')).href)
  let target = config
  try {
    if (content !== undefined) {
      removeStaleCopies(config)
      const copy = join(dirname(config), `.probity-config-check-${process.pid}${extname(config)}`)
      const fd = openSync(copy, 'wx')
      checkCopy = copy
      try {
        writeFileSync(fd, content)
      } finally {
        closeSync(fd)
      }
      target = copy
    }
    try {
      await loadConfig(target)
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  } finally {
    removeCheckCopy()
  }
}

/** A Claude Code PreToolUse deny with `reason`. */
function denyResponse(reason) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  })
}

/** The deny for an edit whose after-state would not load. */
export function brokenEditReason(config, error) {
  return (
    `Probity: this edit would leave ${basename(config)} unable to load (${error}), and a config ` +
    'that fails to load blocks every tool call, including the edit that would fix it. Make every ' +
    'intermediate state load (add an import before its first use), or rewrite the file in one Write.'
  )
}

/** `response` (Probity's stdout) with the self-repair hint appended to its deny reason. */
export function withLockoutHint(response, config) {
  let parsed
  try {
    parsed = JSON.parse(response)
  } catch {
    return response
  }
  const output = parsed?.hookSpecificOutput
  if (output?.permissionDecision !== 'deny') return response
  output.permissionDecisionReason +=
    `\n${config} failed to load, so Probity blocks every tool call until it does. ` +
    `Edit or Write ${config} to fix it: those calls are not blocked while it is broken.`
  return JSON.stringify(parsed)
}

/** `response` (Probity's stdout) with an install hint appended to a deny caused by a package that doesn't resolve. */
export function withInstallHint(response, dir) {
  let parsed
  try {
    parsed = JSON.parse(response)
  } catch {
    return response
  }
  const output = parsed?.hookSpecificOutput
  if (output?.permissionDecision !== 'deny' || !MISSING_PACKAGE.test(output.permissionDecisionReason)) return response
  output.permissionDecisionReason +=
    `\nProbity's config in ${dir} imports a package that isn't installed, so every tool call is ` +
    `blocked. Run npm ci in ${dir}.`
  return JSON.stringify(parsed)
}

function probityRoot() {
  // @nizos/probity doesn't export its package.json, so resolve the main
  // entry and walk up to the package root.
  const require = createRequire(join(process.cwd(), 'noop.js'))
  let dir = dirname(require.resolve('@nizos/probity'))
  while (dir !== dirname(dir)) {
    const manifestPath = join(dir, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.name === '@nizos/probity') {
        const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.probity
        return { root: dir, bin: join(dir, bin) }
      }
    }
    dir = dirname(dir)
  }
  throw new Error('package root not found')
}

/** The hook itself; `timing` is the runs' deadline from {@link runAsHook}. Exported so tests can run it with seams. */
export async function main(timing) {
  // Loaded while stdin is read; only the line needs it, and the hook waits for it only so long.
  const lineModule = hook.logOn
    ? Promise.resolve()
        .then(hook.loadLines)
        .then(
          (lines) => {
            hook.lines = lines ?? null
          },
          () => {
            hook.lines = null
          },
        )
    : Promise.resolve()
  const lineReady = () => lineModuleWithin(lineModule)
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  const { input, cleanup } = preparePayload(raw)
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    payload = null
  }
  const projectDir = process.cwd()
  hook.projectDir = projectDir
  hook.harness = harnessOf(process.env, payload)
  hook.reasons = reasonChars(process.env, hook.harness)
  hook.facts = payloadFacts(payload, projectDir, projectDir)
  const places = await commitPlaces(payload, projectDir)
  const commits = committedTrees(projectDir, places)
  const workDir = commits[0] ?? probityDirectory(payload, projectDir) ?? projectDir
  // A tool write is judged, config guard included, where it lands (#221).
  const toolFile = [payload?.tool_input?.file_path, payload?.tool_input?.notebook_path].some((value) => typeof value === 'string')
  const landedWithin = toolFile ? (await loadRulesModule('landing'))?.landedWithin : undefined
  const judgedInput = landedWithin ? landedInput(input, workDir, landedWithin) : input
  const judged = judgedInput === input ? payload : JSON.parse(judgedInput)
  hook.facts = payloadFacts(judged, workDir, projectDir)

  // With one tree there is nothing to mistake the commit's for.
  if (places.includes(null) && worktreeRoots(canonical(projectDir)).length > 1) {
    cleanup()
    writeVerdict(denyResponse(HIDDEN_COMMIT_REASON))
    await lineReady()
    writeOutcome({ decision: 'deny', by: 'probity-claude:commit-tree', class: 'policy', reason: HIDDEN_COMMIT_REASON })
    return
  }

  // In-process config checks load the worktree's config too.
  const env = withPackageFallback(process.env, projectDir)
  if (env !== process.env) {
    process.env.NODE_PATH = env.NODE_PATH
    Module._initPaths()
  }

  // The wrapper takes --debug over: each run writes a private file, from
  // which the decision line is made and the user's log gets its entry.
  // A host with no user ids gets no decision log, so nothing is taken over.
  const { args, userLog } = splitDebugArgs(process.argv.slice(2), projectDir, process.env)
  if (!args.includes('--agent')) args.unshift('--agent', 'claude-code')
  let takeOver = hook.userIds && (hook.logOn || userLog !== null)

  let probity
  try {
    probity = probityRoot()
  } catch (error) {
    console.error(`probity-claude: cannot find @nizos/probity from ${process.cwd()}: ${error.message}`)
    cleanup()
    await lineReady()
    writeOutcome({ decision: 'error', by: 'probity-claude:no-probity', class: 'infra' })
    process.exit(2)
  }

  // When the check itself cannot run, leave the edit to Probity instead
  // of blocking it here.
  const config = activeConfig(workDir, args)
  if (targetsConfig(judged, config)) {
    try {
      if (await configLoadError(probity.root, config)) {
        // Broken already: let the fix through to the normal permission flow.
        console.error(`probity-claude: ${config} fails to load; not blocking this edit to it`)
        cleanup()
        writeVerdict('')
        await lineReady()
        writeOutcome({ decision: 'allow', by: 'probity-claude:config-broken', class: 'config' })
        process.exit(0)
      }
      const after = afterState(judged, config)
      const error = after === null ? null : await configLoadError(probity.root, config, after)
      if (error) {
        const reason = brokenEditReason(config, error)
        writeVerdict(denyResponse(reason))
        cleanup()
        await lineReady()
        writeOutcome({ decision: 'deny', by: 'probity-claude:config-guard', class: 'config', reason })
        process.exit(0)
      }
    } catch (error) {
      console.error(`probity-claude: cannot check the edit to ${config}: ${error.message}`)
    }
  }

  // The shell-write screen resolves a command's relative paths from here.
  // The green gate reads where each recorded call started from the
  // transcript itself, since Probity's history leaves it out (#421).
  const runEnv = {
    ...env,
    ...(typeof payload?.cwd === 'string' && isAbsolute(payload.cwd) && { PROBITY_SESSION_CWD: payload.cwd }),
    PROBITY_SESSION_TRANSCRIPT: payload ? (JSON.parse(input).transcript_path ?? '') : '',
  }
  // Probity runs in workDir, and in every other tree the command writes
  // into, so each write is judged by the config that covers it. The
  // first deny stands; otherwise workDir's answer does.
  const shellWritePaths = payload?.tool_name === 'Bash' ? await loadShellWritePaths() : null
  const targets = writeTargets(payload, projectDir, shellWritePaths)
  const dirs = [...new Set([workDir, ...commits, ...writtenTrees(payload, projectDir, workDir, shellWritePaths)])]
  const shared = {
    ...(dirs.length > 1 && { trees: dirs.length }),
    ...(targets.length > 0 && { writes: targets.slice(0, 5).map(({ file, tree }) => (tree ? inTree(tree, file) : OUTSIDE)) }),
  }
  const { deadline, started, fromHost } = timing
  if (Date.now() >= deadline) {
    // Spent before the runs could start (on the config check, say).
    cleanup()
    const reason = timeoutReason(dirs, (deadline - started) / 1000, fromHost, true)
    writeVerdict(denyResponse(reason))
    await lineReady()
    writeOutcome({ decision: 'timeout', by: 'probity-claude:deadline', class: 'timeout', reason }, shared)
    return
  }
  const childEnv = fromHost ? runEnv : { ...runEnv, PROBITY_HOOK_DEADLINE_MS: String(deadline) }
  if (takeOver) {
    try {
      hook.privateDir = mkdtempSync(join(tmpdir(), 'probity-claude-debug-'))
    } catch {
      // No private directory (an unwritable or full temp folder): run as
      // before the take-over, the user's log passed to Probity as it is.
      takeOver = false
    }
  }
  const debugFiles = dirs.map((_, i) => (takeOver ? join(hook.privateDir, `run-${i}.jsonl`) : null))
  const passed = !takeOver && userLog !== null ? ['--debug', userLog] : []
  const handles = dirs.map((dir, i) =>
    startProbity(probity.bin, debugFiles[i] ? [...args, '--debug', debugFiles[i]] : [...args, ...passed], dir, childEnv, judgedInput),
  )
  const runs = (await runUntil(handles, deadline)).map((run) => ({ ...run, ...hookVerdict(run.stdout) }))
  const entries = readEntries(debugFiles)
  removePrivateDir()
  cleanup()
  if (takeOver && userLog !== null) {
    const problem = appendDebugEntries(userLog, entries.filter((entry) => entry && entry.length > 0))
    if (problem) process.stderr.write(`probity-claude: the debug log ${userLog} was not written: ${problem}\n`)
  }
  // The wrapper is about to end by a forwarded signal: the host ignores
  // its output, and a deny would blame Probity for the host's signal.
  if (forwardedSignal()) return
  const { run, late, failed } = pickAnswer(runs)
  if (late) {
    const reason = timeoutReason(late.map((candidate) => candidate.dir), (deadline - started) / 1000, fromHost)
    writeVerdict(denyResponse(reason))
    await lineReady()
    writeOutcome({ decision: 'timeout', by: 'probity-claude:timeout', class: 'timeout', reason }, shared)
    return
  }
  if (failed) {
    const reason = noAnswerReason(failed, `node ${probity.bin} ${args.join(' ')}`)
    writeVerdict(denyResponse(reason))
    await lineReady()
    writeOutcome({ decision: 'error', by: 'probity-claude:no-answer', class: 'infra', reason }, { ...shared, tree: treeLabel(failed.dir, projectDir) })
    return
  }
  let stdout = run.stdout
  const runConfig = run.dir === workDir ? config : activeConfig(run.dir, args)
  // Probity writes `Probity: <reason>` to stderr only when it fails
  // closed outside the rules; confirm it was the config before saying so.
  try {
    const hinted = withInstallHint(stdout, run.dir)
    if (hinted !== stdout) stdout = isInstallCommand(payload?.tool_input?.command) ? '' : hinted
    else if (runConfig && run.stderr.startsWith('Probity: ') && (await configLoadError(probity.root, runConfig))) {
      stdout = withLockoutHint(stdout, runConfig)
    }
  } catch {
    // Forward Probity's deny as it is.
  }
  // A deny counts only with exit 0; exit 2 blocks on its own.
  process.exitCode = run.status === 2 ? 2 : 0
  writeVerdict(stdout, process.exitCode)
  // What else the run wrote to stdout, kept where the host won't parse it.
  process.stderr.write(run.noise + run.stderr)
  await lineReady()
  const extra = { ...shared, tree: treeLabel(run.dir, projectDir), ...(run.dir !== workDir && { file: undefined }) }
  if (run.status === 2) {
    writeOutcome({ decision: 'error', by: 'probity:usage', class: 'config' }, extra)
    return
  }
  const entry = parsedEntry(entries[runs.indexOf(run)])
  writeLine((lines, facts, options) => (lines ? lines.decisionLine(entry, stdout, facts, options) : bareLine(facts, isDeny(stdout) ? 'deny' : 'allow')), extra)
}

/** The deny reason when the wrapper itself fails before any rule ran. */
export function wrapperFailureReason(error) {
  const message = error instanceof Error ? error.message : String(error)
  return `Probity: probity-claude failed before any rule judged this call, so it is blocked: ${message}`
}

/** How long after the runs' deadline the backstop ends a wrapper that is still running. */
const BACKSTOP_MS = 3000

/** Writes `response` to stdout at once: the process may end right after. */
function writeNow(response) {
  try {
    writeSync(1, response)
  } catch {
    // Nowhere left to write.
  }
}

/**
 * Runs `entry` as the hook, with the runs' deadline ({@link runDeadline},
 * computed once here). Every way the wrapper could end without a
 * verdict, which Claude Code treats as "proceed", becomes a deny:
 * - an error `entry` throws;
 * - the process ending before `entry` finishes with a status other
 *   than 0 or 2 (the deliberate exits): 13 for a top-level await that
 *   never settles, such as a config that never finishes loading, or 1
 *   for an error thrown from an event callback or a rejection nobody
 *   handles;
 * - `entry` still running {@link BACKSTOP_MS} after the deadline, an
 *   asynchronous hang outside the runs. A synchronous loop holds the
 *   event loop, so no timer can end it.
 * Once a verdict is out ({@link writeVerdict}), none of these writes a
 * second one: the process keeps the verdict's status. `options` are
 * seams for tests: `userIds` (whether the host has them; without them
 * the decision log is off and `--debug` is not taken over),
 * `loadLines` (how `rules/decision-line` loads) and `handOff`.
 */
export async function runAsHook(entry, { userIds = typeof process.getuid === 'function', loadLines, handOff: hand } = {}) {
  const timing = runDeadline(process.env)
  hook.started = timing.started
  hook.userIds = userIds
  hook.logOn = userIds && !decisionLogOff(process.env)
  if (loadLines) hook.loadLines = loadLines
  if (hand) hook.handOff = hand
  hook.id = hookId(process.env)
  hook.harness = harnessOf(process.env, null)
  const warning = timeoutWarning(process.env)
  if (warning) process.stderr.write(warning)
  const onExit = (code) => {
    // Whatever the ending, the config check's copy leaves with the wrapper.
    removeCheckCopy()
    removePrivateDir()
    if (code === 0 || code === 2) return
    if (hook.answered) {
      process.exitCode = hook.answeredStatus
      return
    }
    const cause = code === 13 ? ' (a top-level await never settled: a config that never finishes loading, for example)' : ''
    const reason = wrapperFailureReason(`it ended with status ${code} before giving a verdict${cause}`)
    writeNow(denyResponse(reason))
    process.exitCode = 0
    // A spawn and a pipe write still complete here: both are synchronous system calls.
    writeOutcome({ decision: 'error', by: 'probity-claude:exit', class: 'infra', reason })
  }
  process.on('exit', onExit)
  const backstop = setTimeout(() => {
    if (hook.answered) process.exit(hook.answeredStatus)
    let dir = 'this project'
    try {
      dir = process.cwd()
    } catch {
      // The working directory is gone.
    }
    const reason = timeoutReason([dir], (timing.deadline - timing.started) / 1000, timing.fromHost)
    writeNow(denyResponse(reason))
    writeOutcome({ decision: 'timeout', by: 'probity-claude:backstop', class: 'timeout', reason })
    process.exit(0)
  }, timerDelay(timing.deadline + BACKSTOP_MS - Date.now()))
  backstop.unref()
  try {
    await entry(timing)
  } catch (error) {
    if (!hook.answered) {
      const reason = wrapperFailureReason(error)
      writeVerdict(denyResponse(reason))
      writeOutcome({ decision: 'error', by: 'probity-claude:error', class: 'infra', reason })
    }
    process.exitCode = hook.answeredStatus
  } finally {
    clearTimeout(backstop)
    process.off('exit', onExit)
    removePrivateDir()
  }
  // A line module still loading (a slow disk, say) must not hold the
  // exit: its line has been made without it, and the verdict is out.
  if (hook.lineGaveUp) process.exit()
}

// Run only as a program (npm links bins through node_modules/.bin, so
// compare real paths), not when imported by tests.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await runAsHook(main)
}
