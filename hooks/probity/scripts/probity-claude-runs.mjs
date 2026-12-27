/**
 * How `probity-claude` runs Probity: the runs' deadline, and the Probity
 * children under it (issue #289). Each child leads a process group of
 * its own on POSIX, so the whole tree it starts can be stopped at the
 * deadline, after it answered and exited while something it started
 * still holds its pipe, or when the wrapper is signalled.
 */
import { spawn, spawnSync } from 'node:child_process'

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
export function timerDelay(ms) {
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

// On POSIX each Probity child leads a process group of its own, so the
// whole tree it starts can be stopped; Windows has no process groups.
export const POSIX = process.platform !== 'win32'
export const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP']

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
export function startProbity(bin, args, dir, env, input) {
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

/** The signal being forwarded, once one arrived during {@link runUntil}; the wrapper is about to end by it. */
let forwarding = null

/**
 * The signal the wrapper is about to end by, or null. Once there is
 * one, the wrapper writes nothing more to stdout: a deny then would
 * blame Probity for the host's own signal.
 */
export function forwardedSignal() {
  return forwarding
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
export async function runUntil(handles, deadline) {
  let lateStop = Promise.resolve()
  let signalled = false
  const onSignal = async (signal) => {
    if (signalled) return
    signalled = true
    forwarding = signal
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
