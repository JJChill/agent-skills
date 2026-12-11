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
 * pipe; that process is stopped. Output a rule wrote to stdout around
 * Probity's deny, which the host could not parse, goes to stderr, and
 * the deny alone to stdout. The runs get a deadline, PROBITY_CLAUDE_TIMEOUT_S
 * seconds after the wrapper started (default 540, below Claude Code's
 * 600), or an earlier PROBITY_HOOK_DEADLINE_MS from the host; past it
 * the wrapper stops each run's process tree and blocks the call.
 *
 * Use it in place of the probity bin in `.claude/settings.json`:
 *
 *   "command": "cd \"$CLAUDE_PROJECT_DIR\" && ./node_modules/.bin/probity-claude"
 *
 * Extra arguments are forwarded; `--agent claude-code` is added unless
 * one is given. Probity is resolved from the working
 * directory's node_modules, exactly as the direct bin would be.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import Module, { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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

/**
 * The stdin to hand Probity — the payload with its transcript repointed
 * at a sub-agent's transcript and/or at the tail of an oversized one,
 * without request blobs — plus a cleanup that deletes any temp copy.
 * Unparseable input passes through unchanged.
 */
export function preparePayload(raw, limits = {}) {
  const unchanged = { input: raw, cleanup: () => {} }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    return unchanged
  }
  const original = payload?.transcript_path
  const transcript = subagentTranscript(payload) ?? original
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

function canonical(path) {
  // Resolve symlinks on the longest existing prefix (a file being
  // created does not exist yet), so paths compare like the project dir.
  let head = resolve(path)
  const tail = []
  while (!existsSync(head) && dirname(head) !== head) {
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
// leading `cd <dir> &&`; null when it names none. Mirrors the commit
// gates' commitDirectory (rules/commit-target.ts), so a worktree session
// that commits in the main checkout is judged there.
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
 * made with `git worktree add ../<name>`), when it has its own config. A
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
  const hasConfig = (dir) => CONFIG_NAMES.some((name) => existsSync(join(dir, name)))
  const target = canonical(start)
  for (let dir = target; isBelow(project, dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return hasConfig(dir) ? dir : null
  }
  if (target === project || isBelow(project, target)) return null
  const sibling = worktreeRoots(project)
    .filter((root) => root !== project && (root === target || isBelow(root, target)))
    .sort((a, b) => b.length - a.length)[0]
  return sibling && hasConfig(sibling) ? sibling : null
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
  const skip = canonical(workDir)
  const trees = new Set()
  for (const file of paths) {
    const tree =
      probityDirectory({ cwd, tool_name: 'Edit', tool_input: { file_path: file } }, projectDir) ??
      (isBelow(project, canonical(file)) ? project : null)
    if (tree && canonical(tree) !== skip) trees.add(canonical(tree))
  }
  return [...trees]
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

/** The runs' default deadline: below Claude Code's 600-second hook timeout. */
export const DEFAULT_TIMEOUT_S = 540

/** The largest timeout: a timer can wait at most 2^31-1 ms. */
const MAX_TIMEOUT_S = 2_147_483

/**
 * Above this, the runs can only be stopped in time under a hook
 * `timeout` raised to at least 5 seconds more: up to a second to stop
 * the trees, and the 3-second backstop.
 */
const WARN_ABOVE_S = 595

/** `ms` as a timer delay: Node runs a delay over 2^31-1 ms at once. */
function timerDelay(ms) {
  return Math.min(Math.max(0, ms), 2 ** 31 - 1)
}

/**
 * `PROBITY_CLAUDE_TIMEOUT_S` as seconds: a plain decimal number from 1
 * to {@link MAX_TIMEOUT_S}, else {@link DEFAULT_TIMEOUT_S}. Hex,
 * exponents and signs are not taken, so a typo can't block every call.
 */
export function timeoutSeconds(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!/^\d+(\.\d+)?$/.test(text)) return DEFAULT_TIMEOUT_S
  const seconds = Number(text)
  return seconds >= 1 && seconds <= MAX_TIMEOUT_S ? seconds : DEFAULT_TIMEOUT_S
}

/** The stderr line for a timeout too long for Claude Code's default hook timeout, or null. */
export function timeoutWarning(env) {
  const seconds = timeoutSeconds(env.PROBITY_CLAUDE_TIMEOUT_S)
  if (seconds <= WARN_ABOVE_S) return null
  return (
    `probity-claude: PROBITY_CLAUDE_TIMEOUT_S is ${seconds} seconds, so a run that hangs is only blocked in time ` +
    "if the hook's timeout is at least 5 seconds above it (Claude Code's default is 600).\n"
  )
}

/**
 * The runs' deadline (epoch ms) and the environment for them. The
 * wrapper's own deadline counts from when its process started, as the
 * host's hook timeout does; the children see it as
 * PROBITY_HOOK_DEADLINE_MS, so a judge chain can leave time for a
 * fallback. An earlier PROBITY_HOOK_DEADLINE_MS already set (the Kiro
 * shim sets its own) wins and is left as it is. It counts only as a
 * plain integer later than the wrapper's start; anything else is
 * ignored, and the children get the wrapper's own deadline instead.
 */
export function runDeadline(env, now = Date.now(), uptimeSeconds = process.uptime()) {
  const started = now - uptimeSeconds * 1000
  const own = Math.floor(started + timeoutSeconds(env.PROBITY_CLAUDE_TIMEOUT_S) * 1000)
  const raw = typeof env.PROBITY_HOOK_DEADLINE_MS === 'string' ? env.PROBITY_HOOK_DEADLINE_MS.trim() : ''
  const host = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (host > started && host <= own) return { deadline: host, started, fromHost: true, env }
  return { deadline: own, started, fromHost: false, env: { ...env, PROBITY_HOOK_DEADLINE_MS: String(own) } }
}

/**
 * The deny reason for runs still going at the deadline. When the
 * deadline had already passed before the runs could start (`passed`),
 * or `seconds` is not positive, it says so instead of a duration.
 */
export function timeoutReason(dirs, seconds, fromHost, passed = false) {
  const where = dirs.join(', ')
  const rounded = Math.round(seconds * 10) / 10
  if (passed || !(rounded > 0)) {
    return (
      `Probity: ${fromHost ? "the host's hook deadline" : 'the hook deadline'} had already passed before Probity could run in ${where}, ` +
      'so probity-claude blocks this call. Retry the call.'
    )
  }
  return (
    `Probity: Probity took longer than ${rounded} second${rounded === 1 ? '' : 's'} in ${where}, and ` +
    `${fromHost ? 'the host lets a call through when its hook deadline passes' : 'Claude Code lets a call through when its hook times out'}, ` +
    'so probity-claude blocks it. Retry the call.'
  )
}

// On POSIX each Probity child leads a process group of its own, so the
// whole tree it starts can be stopped; Windows has no process groups.
const POSIX = process.platform !== 'win32'
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP']

/** Sends `signal` to the child's process group (on Windows, ends its process tree). */
function signalTree(child, signal) {
  try {
    if (POSIX) process.kill(-child.pid, signal)
    else spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    // Already gone, or never started.
  }
}

/**
 * How long a run's pipes may stay open after the child itself exited:
 * a process it started can hold them, and its verdict is in by then.
 */
const DRAIN_MS = 1000

/** Whether the child has exited and nothing is left in its process group. */
function treeGone(child) {
  if (child.pid === undefined) return true
  if (child.exitCode === null && child.signalCode === null) return false
  if (!POSIX) return true
  try {
    process.kill(-child.pid, 0)
    return false
  } catch (error) {
    return error.code !== 'EPERM'
  }
}

/**
 * Starts Probity in `dir` on `input`. `done` resolves with its output
 * and exit once its pipes close, or with what `settle` is given first.
 * When the child has exited but something it started still holds a
 * pipe, the run settles with its exit after {@link DRAIN_MS}, and its
 * tree is stopped (`stopping`).
 */
function startProbity(bin, args, dir, env, input) {
  const child = spawn(process.execPath, [bin, ...args], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'], detached: POSIX })
  const out = []
  const err = []
  let settled = false
  let resolveDone
  const done = new Promise((resolveRun) => {
    resolveDone = resolveRun
  })
  const settle = (fields) => {
    if (settled) return
    settled = true
    resolveDone({ dir, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), ...fields })
  }
  const handle = { child, done, settle, isSettled: () => settled, exit: null, stopping: Promise.resolve() }
  let drain
  child.on('exit', (code, signal) => {
    handle.exit = { status: signal ? 1 : (code ?? 1), signal }
    drain = setTimeout(() => {
      if (settled) return
      settle(handle.exit)
      handle.stopping = stopTrees([handle], 1000)
    }, DRAIN_MS)
  })
  child.stdout.on('data', (chunk) => out.push(chunk))
  child.stderr.on('data', (chunk) => err.push(chunk))
  // A child that dies before reading its input closes the pipe.
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  child.on('error', (error) => settle({ status: 1, signal: null, error: error.message }))
  child.on('close', (code, signal) => {
    clearTimeout(drain)
    settle({ status: signal ? 1 : (code ?? 1), signal })
  })
  return handle
}

/**
 * Stops each run's process tree: `first` (SIGTERM unless forwarding
 * another signal), up to `graceMs` for the child and its group to end,
 * then SIGKILL. Its pipes are let go, so a process that escaped the
 * group and still holds one cannot keep the wrapper waiting.
 */
async function stopTrees(handles, graceMs, first = 'SIGTERM') {
  if (handles.length === 0) return
  for (const handle of handles) signalTree(handle.child, first)
  for (const end = Date.now() + graceMs; Date.now() < end && !handles.every((handle) => treeGone(handle.child)); ) {
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25))
  }
  for (const handle of handles) {
    signalTree(handle.child, 'SIGKILL')
    for (const stream of [handle.child.stdin, handle.child.stdout, handle.child.stderr]) stream?.destroy()
    handle.child.unref()
  }
}

/**
 * Runs every handle to its end or to `deadline`. Runs still going then
 * are stopped and settle as timed out, except that a child which has
 * exited keeps its verdict. While they run, a SIGTERM, SIGINT or SIGHUP
 * to the wrapper (the Kiro shim signals the wrapper's group, which no
 * longer holds the children) stops every tree not yet gone, settled or
 * already being stopped, waits for the stops already under way, and
 * then ends the wrapper with that signal. A further signal meanwhile
 * changes nothing.
 */
async function runUntil(handles, deadline) {
  let lateStop = Promise.resolve()
  let signalled = false
  const onSignal = async (signal) => {
    if (signalled) return
    signalled = true
    await stopTrees(handles.filter((handle) => !treeGone(handle.child)), 500, signal)
    await Promise.all([lateStop, ...handles.map((handle) => handle.stopping)])
    for (const name of FORWARDED_SIGNALS) process.off(name, onSignal)
    process.kill(process.pid, signal)
  }
  if (POSIX) for (const name of FORWARDED_SIGNALS) process.on(name, onSignal)
  let timer
  const late = await Promise.race([
    Promise.all(handles.map((handle) => handle.done)).then(() => false),
    new Promise((resolveLate) => {
      timer = setTimeout(() => resolveLate(true), timerDelay(deadline - Date.now()))
    }),
  ])
  clearTimeout(timer)
  if (late) {
    const running = handles.filter((handle) => !handle.isSettled())
    for (const handle of running) handle.settle(handle.exit ?? { status: 1, signal: null, timedOut: true })
    lateStop = stopTrees(running, 1000)
    await lateStop
  }
  await Promise.all(handles.map((handle) => handle.stopping))
  // A signal being handled keeps its listener until the wrapper ends.
  if (!signalled) for (const name of FORWARDED_SIGNALS) process.off(name, onSignal)
  return Promise.all(handles.map((handle) => handle.done))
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

/** `args` with a relative `--debug <path>` anchored to `projectDir`, so the log stays put when Probity runs elsewhere. */
export function debugArgs(args, projectDir) {
  return args.map((arg, i) =>
    args[i - 1] === '--debug' && !isAbsolute(arg) ? join(projectDir, arg) : arg,
  )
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
 * The config check's scratch copy while it exists, so that every way
 * the wrapper ends (exit 13 from a config that never loads, the
 * backstop, a signal) can remove it from the user's working tree.
 */
let checkCopy = null

/** Removes the config check's scratch copy, if there is one. */
function removeCheckCopy() {
  if (checkCopy === null) return
  rmSync(checkCopy, { force: true })
  checkCopy = null
}

/** While the copy exists, a signal removes it, then ends the wrapper with that signal. */
function onSignalDuringCheck(signal) {
  removeCheckCopy()
  for (const name of FORWARDED_SIGNALS) process.off(name, onSignalDuringCheck)
  process.kill(process.pid, signal)
}

/**
 * Loads `config` with Probity's own loader and returns the error
 * message, or null when it loads. With `content`, loads that text
 * instead, from a scratch file beside the config so its relative and
 * node_modules imports resolve the same way; the scratch file's name
 * is not one Probity would ever pick up, and it is always removed.
 * Throws only when the check itself cannot run (no loader, no scratch).
 */
export async function configLoadError(probityRoot, config, content) {
  // loadConfig is not on the package's exports map; import it by path.
  const { loadConfig } = await import(pathToFileURL(join(probityRoot, 'dist', 'config.js')).href)
  let target = config
  if (content !== undefined) {
    target = join(dirname(config), `.probity-config-check-${process.pid}${extname(config)}`)
    checkCopy = target
    if (POSIX) for (const name of FORWARDED_SIGNALS) process.on(name, onSignalDuringCheck)
    writeFileSync(target, content)
  }
  try {
    await loadConfig(target)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    if (target !== config) {
      for (const name of FORWARDED_SIGNALS) process.off(name, onSignalDuringCheck)
      removeCheckCopy()
    }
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

/** The hook itself; `timing` is the runs' deadline from {@link runAsHook}. */
async function main(timing) {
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
  const workDir = probityDirectory(payload, projectDir) ?? projectDir
  // A tool write is judged, config guard included, where it lands (#221).
  const toolFile = [payload?.tool_input?.file_path, payload?.tool_input?.notebook_path].some((value) => typeof value === 'string')
  const landedWithin = toolFile ? (await loadRulesModule('landing'))?.landedWithin : undefined
  const judgedInput = landedWithin ? landedInput(input, workDir, landedWithin) : input
  const judged = judgedInput === input ? payload : JSON.parse(judgedInput)

  // In-process config checks load the worktree's config too.
  const env = withPackageFallback(process.env, projectDir)
  if (env !== process.env) {
    process.env.NODE_PATH = env.NODE_PATH
    Module._initPaths()
  }

  const args = debugArgs(process.argv.slice(2), projectDir)
  if (!args.includes('--agent')) args.unshift('--agent', 'claude-code')

  let probity
  try {
    probity = probityRoot()
  } catch (error) {
    console.error(`probity-claude: cannot find @nizos/probity from ${process.cwd()}: ${error.message}`)
    cleanup()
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
        process.exit(0)
      }
      const after = afterState(judged, config)
      const error = after === null ? null : await configLoadError(probity.root, config, after)
      if (error) {
        process.stdout.write(denyResponse(brokenEditReason(config, error)))
        cleanup()
        process.exit(0)
      }
    } catch (error) {
      console.error(`probity-claude: cannot check the edit to ${config}: ${error.message}`)
    }
  }

  // The shell-write screen resolves a command's relative paths from here.
  const runEnv =
    typeof payload?.cwd === 'string' && isAbsolute(payload.cwd) ? { ...env, PROBITY_SESSION_CWD: payload.cwd } : env
  // Probity runs in workDir, and in every other tree the command writes
  // into, so each write is judged by the config that covers it. The
  // first deny stands; otherwise workDir's answer does.
  const shellWritePaths = payload?.tool_name === 'Bash' ? await loadShellWritePaths() : null
  const dirs = [workDir, ...writtenTrees(payload, projectDir, workDir, shellWritePaths)]
  const { deadline, started, fromHost } = timing
  if (Date.now() >= deadline) {
    // Spent before the runs could start (on the config check, say).
    cleanup()
    process.stdout.write(denyResponse(timeoutReason(dirs, (deadline - started) / 1000, fromHost, true)))
    return
  }
  const childEnv = fromHost ? runEnv : { ...runEnv, PROBITY_HOOK_DEADLINE_MS: String(deadline) }
  const handles = dirs.map((dir) => startProbity(probity.bin, args, dir, childEnv, judgedInput))
  const runs = (await runUntil(handles, deadline)).map((run) => ({ ...run, ...hookVerdict(run.stdout) }))
  cleanup()
  const { run, late, failed } = pickAnswer(runs)
  if (late) {
    process.stdout.write(denyResponse(timeoutReason(late.map((candidate) => candidate.dir), (deadline - started) / 1000, fromHost)))
    return
  }
  if (failed) {
    process.stdout.write(denyResponse(noAnswerReason(failed, `node ${probity.bin} ${args.join(' ')}`)))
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
  process.stdout.write(stdout)
  // What else the run wrote to stdout, kept where the host won't parse it.
  process.stderr.write(run.noise + run.stderr)
  // A deny counts only with exit 0; exit 2 blocks on its own.
  process.exitCode = run.status === 2 ? 2 : 0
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
 */
export async function runAsHook(entry) {
  const timing = runDeadline(process.env)
  const warning = timeoutWarning(process.env)
  if (warning) process.stderr.write(warning)
  const onExit = (code) => {
    // Whatever the ending, the config check's copy leaves with the wrapper.
    removeCheckCopy()
    if (code === 0 || code === 2) return
    const cause = code === 13 ? ' (a top-level await never settled: a config that never finishes loading, for example)' : ''
    writeNow(denyResponse(wrapperFailureReason(`it ended with status ${code} before giving a verdict${cause}`)))
    process.exitCode = 0
  }
  process.on('exit', onExit)
  const backstop = setTimeout(() => {
    let dir = 'this project'
    try {
      dir = process.cwd()
    } catch {
      // The working directory is gone.
    }
    writeNow(denyResponse(timeoutReason([dir], (timing.deadline - timing.started) / 1000, timing.fromHost)))
    process.exit(0)
  }, timerDelay(timing.deadline + BACKSTOP_MS - Date.now()))
  backstop.unref()
  try {
    await entry(timing)
  } catch (error) {
    process.stdout.write(denyResponse(wrapperFailureReason(error)))
    process.exitCode = 0
  } finally {
    clearTimeout(backstop)
    process.off('exit', onExit)
  }
}

// Run only as a program (npm links bins through node_modules/.bin, so
// compare real paths), not when imported by tests.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await runAsHook(main)
}
