import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync, type Stats } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Agent, Verdict } from '@nizos/probity'

import { directoryProblem, fileProblem } from '../internal/file-problems.js'
import { inConcurrentJudges, judgeCancelSignal, whenReached } from './judge-call.js'
import { judgeTask } from './judge-task.js'
import { isJudgeUnavailable } from './gates.js'

/**
 * AI judges other than Probity's default, and a chain that falls back
 * between them.
 *
 * Why: Probity's judged rules (enforceTdd and the rest) call
 * `ctx.agent.reason(prompt)`. Unless `probity.config.ts` sets `ai`,
 * that agent is the Claude Agent SDK on the user's Claude login. When
 * the login's spend limit is reached, every judged write fails closed.
 * `kiroJudge` runs the same prompt on kiro-cli instead; `judgeChain`
 * tries judges in order and moves on when one is unavailable, so a
 * committed config also works on a checkout without kiro-cli:
 *
 *   export default defineConfig({
 *     rules: kmpRuleEntries(root),
 *     ai: judgeChain([kiroJudge(), claudeJudge()]),
 *   })
 */

/** The judge-only Kiro agent `kiroJudge` runs by default. */
export const KIRO_JUDGE_AGENT = 'probity-judge'

// No tools, so the judge cannot read or write files, run commands, or
// trigger a preToolUse hook (Probity's own Kiro shim included). No
// hooks or resources, so a global default agent's userPromptSubmit
// hook never adds to the prompt. `--trust-tools=` alone is not enough:
// kiro_default still auto-allows reads under its working directory.
//
// The fields of both agent formats, since either engine may run it
// (#433, checked on kiro-cli 3.14.0). The V3 engine rewrites the older
// fields when there is no `permissions` block beside them, adding a rule
// that allows reads; it leaves this file alone. The V2 engine passes over a file with only the V3 fields and
// runs kiro_default, which has tools.
const KIRO_JUDGE_AGENT_CONFIG = `${JSON.stringify(
  {
    name: KIRO_JUDGE_AGENT,
    description:
      'Probity AI judge (written by @jjchill/probity-rules): answers one verdict prompt with JSON. No tools, hooks or resources.',
    prompt: 'You are a code-policy validator. Answer only from the prompt you are given.',
    tools: [],
    allowedTools: [],
    resources: [],
    hooks: {},
    permissions: { rules: [] },
  },
  null,
  2,
)}\n`

/** What one kiro-cli run produced. `error` is set when it never started. */
export type KiroRunResult = {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /**
   * kiro-cli printed a complete verdict and then went quiet without
   * exiting, so the run was stopped and the verdict taken (#200).
   */
  answered?: boolean
  error?: NodeJS.ErrnoException
}

/**
 * When the hook running Probity must finish, in epoch milliseconds. The
 * Kiro shim sets it on kiro-cli 3.x, which lets a call through once its
 * hook has run 60 s; `kiroJudge` keeps its run inside it (#200).
 */
export const HOOK_DEADLINE_ENV = 'PROBITY_HOOK_DEADLINE_MS'

/**
 * A JSONL file `kiroJudge`, `claudeJudge` and `judgeChain` append their
 * events to: each judge asked and answered, and each judge skipped. The
 * Kiro shim reads it to say which judge a timed-out call was waiting on,
 * and copies it into its log, since Kiro keeps no hook output (#200).
 */
export const JUDGE_STATUS_ENV = 'PROBITY_JUDGE_STATUS'

/** One line of the {@link JUDGE_STATUS_ENV} file. */
export type JudgeEvent =
  | { event: 'ask'; judge: string; at: number }
  | {
      event: 'answer'
      judge: string
      at: number
      kind: Verdict['kind']
      durationMs: number
      /** Why the judge was unavailable, clipped. */
      unavailable?: string
      /** Unavailable only because the hook's deadline left too little time. */
      deadlineLimited?: boolean
    }
  | { event: 'skip'; judge: string; at: number; until: number }

const EVENT_REASON_LIMIT = 500

function noteJudge(event: JudgeEvent): void {
  const file = process.env[JUDGE_STATUS_ENV]
  if (!file) return
  try {
    appendFileSync(file, `${JSON.stringify(event)}\n`)
  } catch {
    // Only the shim's message and log lose detail.
  }
}

/** Runs `judge`, noting when it was asked and what it answered. */
async function noted(name: string, judge: () => Promise<Verdict>): Promise<Verdict> {
  const at = Date.now()
  noteJudge({ event: 'ask', judge: name, at })
  const verdict = await judge()
  const unavailable = verdict.kind === 'violation' && isJudgeUnavailable(verdict.reason)
  noteJudge({
    event: 'answer',
    judge: name,
    at: Date.now(),
    kind: verdict.kind,
    durationMs: Date.now() - at,
    ...(unavailable && { unavailable: verdict.reason.slice(0, EVENT_REASON_LIMIT) }),
    ...(isDeadlineLimited(verdict) && { deadlineLimited: true }),
  })
  return verdict
}

/**
 * A judge that was unavailable only because the hook's deadline left it
 * too little time. `judgeChain` falls back from it but doesn't skip it
 * later: the judge itself may be fine (#200).
 */
function isDeadlineLimited(verdict: Verdict): boolean {
  return verdict.meta?.deadlineLimited === true
}

/** Runs kiro-cli; injectable so tests never start a real process. */
export type KiroRun = (
  command: string,
  args: string[],
  options: { cwd: string; input: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<KiroRunResult>

export type KiroJudgeOptions = {
  /** kiro-cli model id. Default `claude-opus-5.5`. */
  model?: string
  /**
   * kiro-cli effort level. Default `high`: on a replica of real
   * sessions, `medium` let a production write with no failing test
   * through 7 times in 25, against 0 in 15 at `high`.
   */
  effort?: string
  /**
   * Kiro agent to run. Default {@link KIRO_JUDGE_AGENT}, which
   * `kiroJudge` writes into its own working directory. Name another
   * agent only if it has no tools and no hooks.
   */
  agent?: string
  /** Kill the run and report the judge unavailable after this long. Default 60,000 ms. */
  timeoutMs?: number
  /**
   * Under a hook deadline (`PROBITY_HOOK_DEADLINE_MS`, set by the Kiro
   * shim on kiro-cli 3.x), the run also stops this long before the
   * deadline, so the next judge in a `judgeChain` still has time to
   * answer. Default 20,000 ms. Set 0 when `kiroJudge` is the only judge.
   */
  fallbackReserveMs?: number
  /** The kiro-cli executable. Default `kiro-cli`, found on PATH. */
  command?: string
  /**
   * Working directory for kiro-cli. Kiro stores a chat session per run
   * under its working directory, so the default is a directory of its
   * own (`<tmpdir>/probity-kiro-judge`), away from the project's
   * session list.
   */
  cwd?: string
  /** Replaces the process runner (tests). */
  run?: KiroRun
  /**
   * The clock the time left before the hook's deadline is read from, in
   * epoch ms. Default `Date.now` (tests).
   */
  now?: () => number
}

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_FALLBACK_RESERVE_MS = 20_000
// Directories this module creates are private whatever the umask: the
// default, <tmpdir>/probity-kiro-judge, holds the judge chain's state.
const PRIVATE_DIR = 0o700
// Less time than this left before the deadline is not worth a kiro-cli
// start: a typical verdict takes 5–12 s.
const MIN_RUN_MS = 10_000
// How long kiro-cli may stay quiet after printing a complete verdict
// before the run is stopped and the verdict taken.
const ANSWER_SETTLE_MS = 1_000
const OUTPUT_LIMIT = 1_000_000
const OUTPUT_EXCERPT = 2_000

/**
 * A Probity AI judge (`Agent`) that answers on kiro-cli.
 *
 * Each verdict is one `kiro-cli chat --no-interactive` run, with the
 * prompt on stdin (judge prompts can exceed Linux's 128 KB limit on a
 * single argument) and a judge-only agent that has no tools or hooks.
 * The answer is parsed as strictly as Probity's own judge: a JSON
 * verdict, bare, fenced, or last in the output.
 *
 * It fails closed. When kiro-cli is missing, exits non-zero, times
 * out, or prints nothing, the verdict is a violation whose reason
 * starts "Kiro judge unavailable:", which `withJudgeFailureDiagnostics`
 * reports as an infrastructure failure and `judgeChain` treats as the
 * cue to try the next judge. An answer that is not a valid verdict is
 * reported the way Probity reports one ("could not parse verdict from
 * validator output: …"), so the presets ask once more.
 */
export function kiroJudge(options: KiroJudgeOptions = {}): NamedJudge {
  const model = options.model ?? 'claude-opus-5.5'
  const effort = options.effort ?? 'high'
  const agent = options.agent ?? KIRO_JUDGE_AGENT
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const reserveMs = options.fallbackReserveMs ?? DEFAULT_FALLBACK_RESERVE_MS
  const command = options.command ?? 'kiro-cli'
  const cwd = options.cwd ?? join(tmpdir(), 'probity-kiro-judge')
  const run = options.run ?? spawnKiro
  const now = options.now ?? Date.now
  const args = [
    'chat',
    '--no-interactive',
    '--agent',
    agent,
    '--model',
    model,
    '--effort',
    effort,
    '--trust-tools=',
  ]
  return {
    name: 'kiro',
    reason: (prompt) => noted('kiro', async () => {
      const started = Date.now()
      // The debug log files a call under the rule the engine waited for, so the call names its own task,
      // and whether it ran inside concurrentJudges.
      const task = judgeTask()
      const concurrent = inConcurrentJudges()
      const meta = (extra: { deadlineLimited?: true } = {}) => ({ judge: 'kiro', model, effort, durationMs: Date.now() - started, ...(task && { task }), ...(concurrent && { concurrent }), ...extra })
      try {
        const problem = agent === KIRO_JUDGE_AGENT ? prepareJudgeAgent(cwd) : checkedDirectory(cwd, [])
        if (problem) return unavailable(`${problem} (${cwd})`, meta())
      } catch (error) {
        return unavailable(`cannot prepare its working directory ${cwd}: ${message(error)}`, meta())
      }
      const deadline = Number(process.env[HOOK_DEADLINE_ENV])
      const budget = Number.isFinite(deadline) && deadline > 0 ? deadline - now() - reserveMs : Infinity
      const limit = Math.min(timeoutMs, budget)
      const capped = budget < timeoutMs
      if (capped && limit < MIN_RUN_MS) {
        return unavailable(
          `no time left before the hook's deadline (${Math.max(0, Math.round(deadline - now()))} ms left, ${reserveMs} ms of it kept for the next judge)`,
          meta({ deadlineLimited: true }),
        )
      }
      const signal = judgeCancelSignal()
      const result = await run(command, args, { cwd, input: prompt, timeoutMs: limit, ...(signal && { signal }) })
      // A cancelled call answers nothing, so nothing records it as unavailable.
      if (signal?.aborted) throw signal.reason
      if (result.error) {
        const cause =
          result.error.code === 'ENOENT'
            ? `${command} was not found on PATH`
            : `${command} could not be started: ${result.error.message}`
        return unavailable(cause, meta())
      }
      if (result.timedOut) {
        const within = capped
          ? `${limit} ms, the time left before the hook's deadline less ${reserveMs} ms kept for the next judge`
          : `${limit} ms`
        return unavailable(`no answer within ${within}${outputTail(result)}`, meta(capped ? { deadlineLimited: true } : {}))
      }
      if (result.exitCode !== 0 && !result.answered) {
        return unavailable(`${command} exited with code ${result.exitCode}${outputTail(result)}`, meta())
      }
      const text = stripAnsi(result.stdout).trim()
      if (!text) return unavailable(`${command} printed no answer${outputTail(result)}`, meta())
      return { ...parseVerdict(text), meta: meta() }
    }),
  }
}

// #307: a process running as this user (a background job an agent with
// a free-form shell started) can write in the judge's directory. Nothing
// it plants there may be written through, become the judge's prompt, or
// make a call wait. The directory and file checks are in
// `internal/file-problems.ts`.

/** Flags from their names; a name the platform lacks (`O_NOFOLLOW` and `O_NONBLOCK` on Windows) adds nothing. */
function openFlags(names: string[]): number {
  const known = constants as unknown as Record<string, number | undefined>
  return names.reduce((flags, name) => flags | (known[name] ?? 0), 0)
}

/** A scratch file: created here or not at all, never through a symlink. */
const CREATE_FLAGS = openFlags(['O_WRONLY', 'O_CREAT', 'O_EXCL', 'O_NOFOLLOW'])
/** A read: never through a final symlink, and never waiting for a named pipe's writer. */
const READ_FLAGS = openFlags(['O_RDONLY', 'O_NOFOLLOW', 'O_NONBLOCK'])
/** The longest `judge-chain.json` that is read; a longer one is ignored. */
const JUDGE_CHAIN_STATE_LIMIT = 64 * 1024
const SCRATCH_TRIES = 3

/**
 * Makes `cwd` and each of `levels` below it where missing (mode 0700),
 * and checks each as the decision log checks its own directory: a real
 * directory (not a symlink) of this user's that no one else can write.
 * Returns why one fails, in fixed words, or null. Throws on a file
 * system error. On a host with no user ids (Windows) the directories
 * are only made, as before #307.
 */
function checkedDirectory(cwd: string, levels: string[]): string | null {
  mkdirSync(cwd, { recursive: true, mode: PRIVATE_DIR })
  const uid = process.getuid?.()
  if (uid === undefined) {
    if (levels.length) mkdirSync(join(cwd, ...levels), { recursive: true, mode: PRIVATE_DIR })
    return null
  }
  let path = cwd
  let problem = directoryProblem(lstatSync(path), uid)
  if (problem) return `judge directory: ${problem}`
  for (const [index, level] of levels.entries()) {
    path = join(path, level)
    try {
      mkdirSync(path, { mode: PRIVATE_DIR })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    problem = directoryProblem(lstatSync(path), uid)
    if (problem) return `judge directory ${levels.slice(0, index + 1).join('/')}: ${problem}`
  }
  return null
}

/**
 * Leaves the judge agent file in place for kiro-cli, or says why it
 * can't: the directories are checked, a file that passes
 * {@link agentFileProblem} is used as it is, and anything else at its
 * name is replaced, then checked again.
 */
function prepareJudgeAgent(cwd: string): string | null {
  const directory = checkedDirectory(cwd, ['.kiro', 'agents'])
  if (directory) return directory
  const file = join(cwd, '.kiro', 'agents', `${KIRO_JUDGE_AGENT}.json`)
  if (agentFileProblem(file) === null) return null
  // Renamed into place, so a kiro-cli another process starts never reads it half written.
  try {
    writeRenamed(file, KIRO_JUDGE_AGENT_CONFIG)
  } catch (error) {
    // A directory planted at its name: the fixed words, not the rename's message.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EISDIR' || code === 'ENOTEMPTY') return 'agent file: not a regular file'
    throw error
  }
  const problem = agentFileProblem(file)
  return problem && `agent file: ${problem}`
}

/**
 * Why the agent file at `file` is not the one kiro-cli should read, or
 * null: it must be a regular file of this user's with one link, open to
 * no one else, holding exactly the judge agent's text. The type, owner,
 * links and mode come from `fstat` on the descriptor the text is then
 * read through, so nothing can swap in between. kiro-cli opens the file
 * again by name; a process of this user's can still change it after
 * this check, which nothing here can stop.
 */
function agentFileProblem(file: string): string | null {
  const read = readChecked(file, process.getuid?.(), Buffer.byteLength(KIRO_JUDGE_AGENT_CONFIG))
  if ('problem' in read) return read.problem
  return read.text === KIRO_JUDGE_AGENT_CONFIG ? null : 'content differs'
}

/**
 * The text of `file`, opened with {@link READ_FLAGS}, when it is at most
 * `limit` bytes and passes {@link fileProblem} for `uid` (with `uid`
 * undefined, only that it is a regular file); otherwise why not, in
 * fixed words that never hold its text. Never throws.
 */
function readChecked(file: string, uid: number | undefined, limit: number): { text: string } | { problem: string } {
  let fd: number | undefined
  try {
    fd = openSync(file, READ_FLAGS)
    const stats = fstatSync(fd)
    const problem = uid === undefined ? (stats.isFile() ? null : 'not a regular file') : fileProblem(stats, uid)
    if (problem) return { problem }
    if (stats.size > limit) return { problem: 'too large' }
    // One byte more than the limit, so a file that grew since fstat is still caught.
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    for (let n; length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0; ) length += n
    if (length > limit) return { problem: 'too large' }
    return { text: buffer.toString('utf8', 0, length) }
  } catch (error) {
    return { problem: failure(error) }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/** A thrown error as a fixed string: the call and the error code, never the message, which names the path. */
function failure(error: unknown): string {
  const { syscall, code } = (error ?? {}) as { syscall?: unknown; code?: unknown }
  const call = typeof syscall === 'string' && /^[a-z]+$/.test(syscall) ? syscall : 'call'
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? `${call} failed: ${code}` : 'error'
}

/**
 * Writes `file` through a scratch file renamed over it. The scratch file
 * has a name no other process can guess (`<file>.<pid>.<16 hex digits>`)
 * and is created by this call or not at all, never through a symlink, so
 * nothing planted there is written to; a name already taken is passed
 * over for another. On failure the scratch file is removed, and only if
 * it is still the one this call created.
 */
function writeRenamed(file: string, content: string): void {
  for (let tries = 1; ; tries++) {
    const scratch = `${file}.${process.pid}.${randomBytes(8).toString('hex')}`
    let fd: number | undefined
    try {
      fd = openSync(scratch, CREATE_FLAGS, 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && tries < SCRATCH_TRIES) continue
      throw error
    }
    let created: Stats | undefined
    try {
      created = fstatSync(fd)
      const buffer = Buffer.from(content)
      for (let at = 0; at < buffer.length; ) at += writeSync(fd, buffer, at, buffer.length - at)
      closeSync(fd)
      fd = undefined
      renameSync(scratch, file)
      return
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
      removeIfCreated(scratch, created)
      throw error
    }
  }
}

function removeIfCreated(path: string, created: Stats | undefined): void {
  try {
    const now = lstatSync(path)
    if (created && now.dev === created.dev && now.ino === created.ino) unlinkSync(path)
  } catch {
    // Gone already.
  }
}

// kiro-cli runs in their own process groups. If the process running
// Probity is told to stop (the Kiro shim's deadline), they are killed
// too, rather than left to finish a verdict nobody will read (#200).
const liveRuns = new Set<ChildProcess>()

function killRun(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    // Already gone.
  }
}

function onTerminate(): void {
  for (const child of liveRuns) killRun(child, 'SIGKILL')
  process.exit(143)
}

function track(child: ChildProcess): void {
  if (liveRuns.size === 0) process.on('SIGTERM', onTerminate)
  liveRuns.add(child)
}

function untrack(child: ChildProcess): void {
  if (!liveRuns.delete(child)) return
  if (liveRuns.size === 0) process.off('SIGTERM', onTerminate)
}

function isCompleteVerdict(stdout: string): boolean {
  const text = stripAnsi(stdout).trim()
  return text !== '' && !/^(could not parse verdict|validator returned unexpected shape)/.test(parseVerdict(text).reason)
}

const spawnKiro: KiroRun = (command, args, { cwd, input, timeoutMs, signal }) =>
  new Promise((resolve) => {
    // Its own process group, so a timeout can stop kiro-cli and the
    // processes it starts, which otherwise hold the output pipes open.
    const child = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PROBITY_JUDGE: '1' },
      detached: process.platform !== 'win32',
    })
    track(child)
    let stdout = ''
    let stderr = ''
    let settled = false
    let settle: NodeJS.Timeout | undefined
    const finish = (result: KiroRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(settle)
      signal?.removeEventListener('abort', cancel)
      untrack(child)
      resolve(result)
    }
    // Stop the run and answer now: waiting for the pipes to close can
    // take as long as the run itself.
    const stop = (result: Omit<KiroRunResult, 'stdout' | 'stderr'>, kill: NodeJS.Signals = 'SIGTERM') => {
      killRun(child, kill)
      if (kill !== 'SIGKILL') setTimeout(() => killRun(child, 'SIGKILL'), 2_000).unref()
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.unref()
      finish({ ...result, stdout, stderr })
    }
    // A cancel can come at process exit, when no later timer would run.
    function cancel() {
      stop({ exitCode: null, timedOut: false }, 'SIGKILL')
    }
    const timer = setTimeout(() => stop({ exitCode: null, timedOut: true }), timeoutMs)
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString('utf8')
      // kiro-cli can keep running for many seconds after it has answered
      // (#200), so a complete verdict followed by a quiet second is taken
      // without waiting for it to exit.
      clearTimeout(settle)
      if (isCompleteVerdict(stdout)) {
        settle = setTimeout(() => stop({ exitCode: null, timedOut: false, answered: true }), ANSWER_SETTLE_MS)
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk.toString('utf8')
    })
    child.on('error', (error: NodeJS.ErrnoException) =>
      finish({ exitCode: null, stdout, stderr, timedOut: false, error }),
    )
    child.on('close', (code) => finish({ exitCode: code, stdout, stderr, timedOut: false }))
    // A judge that exits before reading all of stdin is reported by its
    // exit code, not by the broken pipe.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })

function unavailable(cause: string, meta: Verdict['meta']): Verdict {
  return { kind: 'violation', reason: `Kiro judge unavailable: ${cause}`, meta }
}

function outputTail(result: KiroRunResult): string {
  const text = [stripAnsi(result.stderr).trim(), stripAnsi(result.stdout).trim()]
    .filter(Boolean)
    .join('\n')
  if (!text) return ''
  return `. Output: ${text.length > OUTPUT_EXCERPT ? `…${text.slice(-OUTPUT_EXCERPT)}` : text}`
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Mirrors Probity's own verdict parsing (vendors/to-verdict.js), which
// is not exported: the whole text, then the text without a ```json
// fence, then the last JSON object embedded after prose.
function parseVerdict(text: string): Verdict {
  const parsed = safeParse(text) ?? safeParse(stripFence(text)) ?? lastEmbeddedObject(text)
  if (parsed === undefined) {
    return {
      kind: 'violation',
      reason: `could not parse verdict from validator output: ${text.slice(0, 4000)}`,
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'violation', reason: 'validator returned unexpected shape at <root>: expected object' }
  }
  const { kind, reason } = parsed as Record<string, unknown>
  if (kind !== 'pass' && kind !== 'violation') {
    return {
      kind: 'violation',
      reason: "validator returned unexpected shape at kind: expected 'pass' | 'violation'",
    }
  }
  if (typeof reason !== 'string') {
    return { kind: 'violation', reason: 'validator returned unexpected shape at reason: expected string' }
  }
  return { kind, reason }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function stripFence(text: string): string {
  return text
    .replace(/^```(?:json)?\s*/, '')
    .replace(/\s*```$/, '')
    .trim()
}

function lastEmbeddedObject(text: string): unknown {
  for (let start = text.lastIndexOf('{'); start >= 0; start = text.lastIndexOf('{', start - 1)) {
    const end = balancedEnd(text, start)
    const parsed = end === undefined ? undefined : safeParse(text.slice(start, end + 1))
    if (parsed !== undefined) return parsed
    if (start === 0) break
  }
  return undefined
}

function balancedEnd(text: string, start: number): number | undefined {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (char === '\\') i++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return i
  }
  return undefined
}

/** The Claude Agent SDK's `query`, as Probity's Claude judge calls it. */
export type ClaudeQuery = (args: { prompt: string; options?: Record<string, unknown> }) => AsyncIterable<unknown>

export type ClaudeJudgeOptions = {
  /**
   * Claude model id the judge runs on, e.g. `claude-haiku-5-5`. Default:
   * none, so the Agent SDK picks, as with Probity's own judge.
   */
  model?: string
  /**
   * Which Claude Code binary runs the judge:
   * - default: the installed one ({@link installedClaude}), else the one
   *   bundled with Probity's Agent SDK;
   * - `'installed'`: the installed one, or "Claude judge unavailable" when
   *   there is none, so a chain moves on;
   * - `'bundled'`: the SDK's own, as Probity's judge runs it;
   * - a path: that binary.
   */
  executable?: 'installed' | 'bundled' | (string & {})
  /** Replaces the Agent SDK's `query` (tests). */
  query?: ClaudeQuery
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The Claude Code installed on this machine: the binary running the
 * current Claude Code session (`CLAUDE_CODE_EXECPATH`, which hooks
 * inherit), else the first `claude` on PATH. Null when there is none.
 */
export function installedClaude(): string | null {
  const session = process.env.CLAUDE_CODE_EXECPATH
  if (session && isExecutableFile(session)) return session
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude'
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && isExecutableFile(join(dir, name))) return join(dir, name)
  }
  return null
}

class NoInstalledClaude extends Error {}

/** The binary path for `executable`, undefined for the SDK's bundled one. */
function claudeExecutable(executable: ClaudeJudgeOptions['executable']): string | undefined {
  if (executable === 'bundled') return undefined
  if (executable !== undefined && executable !== 'installed') return executable
  const found = installedClaude()
  if (found) return found
  if (executable === 'installed') {
    throw new NoInstalledClaude('no installed claude found (CLAUDE_CODE_EXECPATH or claude on PATH)')
  }
  return undefined
}

/**
 * Probity's default judge (the Claude Agent SDK on the user's Claude
 * login), for use inside {@link judgeChain} or as `ai` on its own. Probity
 * does not export it, so it is loaded from the installed `@nizos/probity`
 * on first use. If that fails (a Probity release that moved it), the
 * verdict says "Claude judge unavailable", so a chain moves on.
 *
 * It runs the installed Claude Code when there is one (see `executable`),
 * so verdicts follow the user's own CLI rather than the SDK's bundled copy.
 *
 * With `model`, each verdict runs on that model, and Probity's own judge
 * settings (one turn, no tools, no thinking) are kept. The judge is then
 * named `claude:<model>`, so `judgeChain` skips it apart from the default.
 */
export function claudeJudge(options: ClaudeJudgeOptions = {}): NamedJudge {
  let loading: Promise<Agent> | undefined
  return {
    name: options.model ? `claude:${options.model}` : 'claude',
    reason: (prompt) => noted(options.model ? `claude:${options.model}` : 'claude', async () => {
      // Probity's own meta (`models`) names no judge; the debug log needs it, the task and whether it ran together, as kiroJudge gives.
      const task = judgeTask()
      const concurrent = inConcurrentJudges()
      const named = (verdict: Verdict): Verdict => ({
        ...verdict,
        meta: { ...verdict.meta, judge: 'claude', ...(options.model && { model: options.model }), ...(task && { task }), ...(concurrent && { concurrent }) },
      })
      let agent: Agent
      try {
        loading ??= loadClaudeCodeAgent(options)
        agent = await loading
      } catch (error) {
        loading = undefined
        return named({
          kind: 'violation',
          reason: error instanceof NoInstalledClaude
            ? `Claude judge unavailable: ${error.message}`
            : `Claude judge unavailable: cannot load Probity's Claude Code judge (${message(error)})`,
        })
      }
      const verdict = await agent.reason(prompt)
      const signal = judgeCancelSignal()
      if (signal?.aborted) throw signal.reason
      return named(verdict)
    }),
  }
}

/**
 * Judge-only credentials, and the variable each one signs Claude Code in
 * with. A Claude Code cloud project thread keeps its sign-in in the host,
 * so a claude the judge starts there is not signed in. A
 * credential stored under one of these names signs in the judge's claude
 * alone; the session and other commands never read it under the name
 * Claude Code uses.
 */
const JUDGE_CREDENTIALS = [
  ['PROBITY_JUDGE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  ['PROBITY_JUDGE_API_KEY', 'ANTHROPIC_API_KEY'],
] as const

/** The judge's environment when a judge-only credential is set, else undefined (the SDK passes process.env). */
function judgeEnv(): Record<string, string | undefined> | undefined {
  const set = JUDGE_CREDENTIALS.filter(([from]) => process.env[from])
  if (set.length === 0) return undefined
  const env: Record<string, string | undefined> = { ...process.env }
  for (const [from, to] of set) {
    env[to] = process.env[from]
    delete env[from]
  }
  return env
}

async function loadClaudeCodeAgent({ model, query, executable }: ClaudeJudgeOptions): Promise<Agent> {
  const binary = claudeExecutable(executable)
  const index = createRequire(import.meta.url).resolve('@nizos/probity')
  const url = new URL('./vendors/claude-code/agent.js', pathToFileURL(index))
  const module = (await import(url.href)) as { claudeCode?: (deps?: { queryFn?: ClaudeQuery }) => Agent }
  if (typeof module.claudeCode !== 'function') {
    throw new Error(`${url.pathname} has no claudeCode export`)
  }
  if (!model && !query && !binary && !judgeEnv()) return module.claudeCode()
  // The SDK Probity itself depends on, resolved from Probity's install.
  const sdkQuery =
    query ??
    ((await import(pathToFileURL(createRequire(index).resolve('@anthropic-ai/claude-agent-sdk')).href)) as { query: ClaudeQuery }).query
  return module.claudeCode({
    queryFn: (args) => {
      const env = judgeEnv()
      // The SDK stops its Claude Code process when a call started early is cancelled.
      const signal = judgeCancelSignal()
      const abortController = signal && new AbortController()
      if (signal?.aborted) abortController!.abort()
      else signal?.addEventListener('abort', () => abortController!.abort(), { once: true })
      return sdkQuery({
        ...args,
        options: {
          ...args.options,
          ...(model && { model }),
          ...(binary && { pathToClaudeCodeExecutable: binary }),
          ...(env && { env }),
          ...(abortController && { abortController }),
        },
      })
    },
  })
}

/** A judge with a name `judgeChain` can remember it by across hook runs. */
export type NamedJudge = Agent & { name?: string }

export type JudgeChainOptions = {
  /**
   * After a judge is unavailable, skip it for this long. A hook run can
   * ask for up to four verdicts (contradiction retry, malformed-answer
   * retry, extraction check), and waiting for a dead judge each time
   * would overrun the hook timeout. Default 300,000 ms.
   */
  skipUnavailableMs?: number
  /**
   * Where a named judge's skip is kept, so it outlasts the hook run
   * (issue #87): Probity starts a new process per tool call, and a
   * hanging kiro-cli would otherwise cost every write the full
   * `timeoutMs`. Default `<tmpdir>/probity-kiro-judge/judge-chain.json`.
   * `false` keeps it in memory, for one hook run. Unnamed judges are
   * always kept in memory only.
   */
  stateFile?: string | false
}

type UnavailableUntil = Record<string, number>

/**
 * The skips in `file`. The file is advisory (#307): a process of this
 * user's that rewrites it can make the chain skip a judge, which moves a
 * call to the next judge and never skips judging, since the last judge
 * is always asked. So it is read only when it is a regular file, not
 * through a symlink, without waiting on a named pipe, and at most
 * {@link JUDGE_CHAIN_STATE_LIMIT} bytes, and only from a directory that
 * passes the judge directory's check; anything else, any entry that is
 * not a finite number, and any entry later than `latest` (the chain
 * never writes one past now plus `skipUnavailableMs`) is ignored. Never
 * throws.
 */
function readUnavailable(file: string, latest: number): UnavailableUntil {
  const state = Object.create(null) as UnavailableUntil
  if (!existingDirectoryFine(dirname(file))) return state
  const read = readChecked(file, undefined, JUDGE_CHAIN_STATE_LIMIT)
  if (!('text' in read)) return state
  let parsed: unknown
  try {
    parsed = JSON.parse(read.text)
  } catch {
    return state
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return state
  for (const [name, until] of Object.entries(parsed)) {
    if (typeof until === 'number' && Number.isFinite(until) && until <= latest) state[name] = until
  }
  return state
}

/**
 * Whether `dir` passes {@link checkedDirectory}'s check, without making
 * it: a missing directory holds no state. On a host with no user ids
 * (Windows), whether it is a directory, following a symlink or junction
 * as the write there does. Never throws.
 */
function existingDirectoryFine(dir: string): boolean {
  try {
    const uid = process.getuid?.()
    return uid === undefined ? statSync(dir).isDirectory() : directoryProblem(lstatSync(dir), uid) === null
  } catch {
    return false
  }
}

/**
 * Records or clears `name`. The file is read with no upper bound, so an
 * entry of a chain with a longer `skipUnavailableMs` that shares the file
 * is kept; only the read that decides applies the bound. A state file
 * that can't be written, or whose directory fails the judge directory's
 * check, only loses the memory.
 */
function writeUnavailable(file: string, name: string, until: number | undefined): void {
  try {
    const state = readUnavailable(file, Infinity)
    if (until === undefined) {
      if (!(name in state)) return
      delete state[name]
    } else {
      state[name] = until
    }
    // Made where missing, and never written through a symlink or a directory others can write.
    if (checkedDirectory(dirname(file), [])) return
    writeRenamed(file, JSON.stringify(state))
  } catch {
    // Fall back to this run's memory.
  }
}

/**
 * A judge that asks each judge in turn and returns the first verdict
 * from a judge that was available. The order is the fallback order:
 * `judgeChain([kiroJudge(), claudeJudge()])` prefers Kiro,
 * `judgeChain([claudeJudge(), kiroJudge()])` prefers Claude.
 *
 * Only unavailability moves on (see `isJudgeUnavailable`): a judge
 * that could not start, timed out, answered nothing, or reported a
 * spend limit, quota, rate limit or authentication failure. A real
 * verdict, deny included, stands, and so does an answer that was not
 * valid JSON, which `withJudgeFailureDiagnostics` asks about again.
 * When every judge is unavailable, the verdict is the first judge's,
 * with each fallback's reason appended.
 */
export function judgeChain(judges: readonly NamedJudge[], options: JudgeChainOptions = {}): Agent {
  if (judges.length === 0) throw new Error('judgeChain needs at least one judge')
  const skipMs = options.skipUnavailableMs ?? 300_000
  const stateFile = options.stateFile === false ? undefined : (options.stateFile ?? join(tmpdir(), 'probity-kiro-judge', 'judge-chain.json'))
  const unavailableUntil = new Map<number, number>()
  const persisted = (judge: NamedJudge) => (stateFile && judge.name ? judge.name : undefined)
  return {
    reason: async (prompt) => {
      const failures: Verdict[] = []
      // Why each earlier judge didn't answer (issue #86), for the trace.
      const fallbackFrom: { judge: string; reason: string }[] = []
      const remembered = stateFile ? readUnavailable(stateFile, Date.now() + skipMs) : {}
      for (const [index, judge] of judges.entries()) {
        const last = index === judges.length - 1
        const name = persisted(judge)
        const label = judge.name ?? `judge ${index + 1}`
        const until = Math.max(unavailableUntil.get(index) ?? 0, name ? (remembered[name] ?? 0) : 0)
        if (!last && until > Date.now()) {
          fallbackFrom.push({ judge: label, reason: 'skipped: unavailable earlier' })
          noteJudge({ event: 'skip', judge: label, at: Date.now(), until })
          continue
        }
        const verdict = await judge.reason(prompt)
        const signal = judgeCancelSignal()
        if (signal?.aborted) throw signal.reason
        if (verdict.kind === 'pass' || !isJudgeUnavailable(verdict.reason)) {
          unavailableUntil.delete(index)
          if (name) whenReached(() => writeUnavailable(stateFile!, name, undefined))
          return fallbackFrom.length ? { ...verdict, meta: { ...verdict.meta, fallbackFrom } } : verdict
        }
        fallbackFrom.push({ judge: label, reason: verdict.reason })
        // A judge cut short by the hook's deadline isn't known to be down,
        // so later verdicts still ask it.
        if (!isDeadlineLimited(verdict)) {
          const until = Date.now() + skipMs
          unavailableUntil.set(index, until)
          // Kept back until the engine reaches the rule, so a call it never wanted leaves no state.
          if (name) whenReached(() => writeUnavailable(stateFile!, name, until))
        }
        failures.push(verdict)
      }
      const [first, ...rest] = failures
      if (!first) return { kind: 'violation', reason: 'Kiro judge unavailable: no judge was asked' }
      return {
        ...first,
        reason: [first.reason, ...rest.map((f) => `Fallback judge: ${f.reason}`)].join('\n\n'),
      }
    },
  }
}
