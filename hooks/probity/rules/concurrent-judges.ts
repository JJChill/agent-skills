import type { Action, Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { runInCall, type Call } from './judge-call.js'
import { taskOf, withJudgeTask } from './judge-task.js'
import { actionMatchesFilesScope, anchorGlob, isRuleBlock } from './scoping.js'
import { STARTED_EARLY_NOTE } from './trace-forms.js'

/**
 * Runs the judges of one write at the same time instead of one after
 * another.
 *
 * Why (issue #265): Probity's engine awaits each rule in turn, so a
 * write that several judges look at waits for the sum of their calls.
 * When the engine reaches the first managed rule for a write, this
 * starts every managed rule whose block matches the write, and each
 * one, when the engine reaches it, waits for its own call. The engine
 * still awaits the rules in order, so it reports the same violation
 * as before. As soon as a result means the engine will stop (a
 * violation, an error, a result off the contract), the calls for
 * rules after it are cancelled: `kiroJudge` kills its process group,
 * and a judge chain writes no state for them. Commands run as before.
 */

/** The trace note on the pass of a rule started before the engine reached it (defined in trace-forms.ts, which the hook loads alone). */
export { STARTED_EARLY_NOTE }

/**
 * The judging tasks the Kotlin and KMP presets start early: every
 * judged rule. None writes state of its own or reads what another
 * rule did; their judges' state goes through `whenReached` (`rules/judge-call`).
 */
export const CONCURRENT_JUDGE_TASKS: readonly string[] = [
  'enforceThinDrivingAdapter',
  'enforceForwardingOnlyAdapter',
  'enforceTdd',
  'enforcePortsBoundary',
  'enforceAdapterObservability',
  'enforceAcceptanceLanguage',
  'enforceTestIsolation',
  'enforceScenarioFidelity',
]

export type ConcurrentJudgesOptions = {
  /** Judging tasks (`taskOf` a rule's name) that may start early. Every other rule runs when the engine reaches it. */
  tasks: readonly string[]
  /**
   * The config's directory. Relative globs are anchored at it, as
   * Probity's `loadConfig` anchors them, so the blocks started match
   * the blocks the engine runs.
   */
  root?: string
  /** The most managed rules running at once. Default: every one that matches. */
  limit?: number
  /** The clock a call's time is read from, in milliseconds. Default `performance.now`; tests pass their own. */
  now?: () => number
}

/**
 * The note on the pass of a rule started early. `callMs` is its own
 * call's time, from when it began (not when it was queued) to when it
 * ended: Probity files a judge call under the rule the engine was
 * waiting for when the call ended, so its `agentCalls` can't give it.
 */
export type StartedEarlyNote = { kind: typeof STARTED_EARLY_NOTE; callMs: number }

/** The preset option: `true`, or `{ limit }`. Off unless set. */
export type ConcurrentJudgesOption = boolean | { limit?: number }

const ROLE = Symbol('concurrentJudgeRole')
type Role = 'managed' | 'watched'

/** How {@link concurrentJudges} wrapped `rule`: started early, watched for a stop, or neither. */
export function concurrentRole(rule: Rule): Role | undefined {
  return (rule as Rule & { [ROLE]?: Role })[ROLE]
}

// Calls still running, cancelled at exit so no judge outlives the hook.
// Nothing queued starts once the process is exiting.
const live = new Set<AbortController>()
let exitHooked = false
let exiting = false
function track(controller: AbortController): void {
  if (!exitHooked) {
    process.on('exit', () => {
      exiting = true
      live.forEach((c) => c.abort())
    })
  }
  exitHooked = true
  live.add(controller)
}

// Probity's isRuleResult, which it does not export.
function isRuleResult(value: unknown): value is RuleResult {
  if (typeof value !== 'object' || value === null) return false
  const { kind, reason } = value as { kind?: unknown; reason?: unknown }
  return kind === 'pass' || (kind === 'violation' && typeof reason === 'string')
}

const stops = (value: unknown) => !isRuleResult(value) || value.kind === 'violation'

type Settled = { value: unknown; callMs: number } | { error: unknown } | { cancelled: true }
type Slot = { call: Call; controller: AbortController; begin: () => void; result: Promise<Settled>; early: boolean }
type Run = { ctx: RuleContext | undefined; slots: Map<number, Slot>; queue: Slot[]; running: number }

function named(rule: Rule, role: Role, body: Rule): Rule {
  // Probity names a rule in its trace and deny text by `name`; the
  // other wrappers' markers are kept so they don't wrap it twice.
  Object.defineProperty(body, 'name', { value: rule.name })
  for (const key of Object.getOwnPropertySymbols(rule)) Object.defineProperty(body, key, Object.getOwnPropertyDescriptor(rule, key)!)
  Object.defineProperty(body, ROLE, { value: role })
  return body
}

/**
 * `entries` with the rules of `options.tasks` started together for a
 * write, and the rules after the first of them watched, so a stop
 * cancels the calls no longer wanted. Apply it last, to the final
 * entry list.
 */
export function concurrentJudges(entries: readonly RuleEntry[], options: ConcurrentJudgesOptions): RuleEntry[] {
  const limit = options.limit ?? Infinity
  const now = options.now ?? (() => performance.now())
  if (limit !== Infinity && !(Number.isInteger(limit) && limit >= 1)) {
    throw new Error(`concurrentJudges: limit must be a whole number of at least 1, got ${limit}`)
  }
  const tasks = new Set(options.tasks)
  const root = options.root
  const flat = entries.flatMap((entry) =>
    isRuleBlock(entry)
      ? entry.rules.map((rule) => ({ rule, files: root && entry.files ? entry.files.map((glob) => anchorGlob(glob, root)) : entry.files }))
      : [{ rule: entry, files: undefined }],
  )
  const managed = flat.map(({ rule }) => tasks.has(taskOf(rule.name)))
  const first = managed.indexOf(true)
  if (first < 0 || flat.some(({ rule }) => concurrentRole(rule))) return [...entries]
  const runs = new WeakMap<Action, Run>()

  const pump = (run: Run) => {
    while (run.running < limit && run.queue.length) run.queue.shift()!.begin()
  }
  // Calls about to be cancelled leave the queue first, so a place an
  // abort frees is never given to one of them.
  const drop = (run: Run, doomed: Slot[]) => {
    run.queue = run.queue.filter((slot) => !doomed.includes(slot))
    for (const slot of doomed) slot.controller.abort()
  }
  const cancel = (action: Action, run: Run, after = -1) => {
    if (after < 0) {
      forget(action, run)
      run.queue.length = 0
    }
    drop(run, [...run.slots].filter(([index]) => index > after).map(([, slot]) => slot))
  }
  // Another evaluation may have replaced this run with its own.
  const forget = (action: Action, run: Run) => {
    if (runs.get(action) === run) runs.delete(action)
  }
  // The action's run, unless it was started for another evaluation of
  // the same action object: those calls were made with another context.
  const current = (action: Action, ctx: RuleContext | undefined): Run | undefined => {
    const run = runs.get(action)
    if (!run || run.ctx === ctx) return run
    cancel(action, run)
    return undefined
  }
  // Calls before `index` that the engine went past: their block did not match after all.
  const passedBy = (run: Run, index: number) => {
    const doomed: Slot[] = []
    for (const [i, slot] of run.slots) {
      if (i >= index) break
      doomed.push(slot)
      run.slots.delete(i)
    }
    drop(run, doomed)
  }

  const start = (action: Action, ctx: RuleContext | undefined, from: number): Run => {
    const run: Run = { ctx, slots: new Map(), queue: [], running: 0 }
    for (let i = from; i < flat.length; i++) {
      const { rule, files } = flat[i]!
      if (!managed[i] || (files && !actionMatchesFilesScope(files, action))) continue
      const controller = new AbortController()
      const call: Call = { signal: controller.signal, reached: false, writes: [] }
      let begin = () => {}
      const result = new Promise<Settled>((resolve) => {
        controller.signal.addEventListener(
          'abort',
          () => {
            // State from a call no longer wanted, even if its rule is reached and judged again.
            call.writes.length = 0
            resolve({ cancelled: true })
          },
          { once: true },
        )
        begin = () => {
          if (controller.signal.aborted || exiting) return
          let holding = true
          const free = () => {
            if (holding) run.running--
            holding = false
          }
          run.running++
          // A cancelled call that runs on must not hold up the calls queued behind it.
          controller.signal.addEventListener('abort', () => (free(), pump(run)), { once: true })
          track(controller)
          const began = now()
          // The presets label every rule already; this labels an early
          // call in an entry list that `withJudgeTasks` did not wrap.
          runInCall(call, () => withJudgeTask(taskOf(rule.name), async () => rule(action, ctx)))
            .then((value): Settled => ({ value, callMs: now() - began }), (error): Settled => ({ error }))
            .then((settled) => {
              live.delete(controller)
              // Cancelled: the engine went past it or stopped, so its result changes nothing.
              if (controller.signal.aborted) return
              free()
              // The engine stops here or earlier, so no later call is wanted.
              if (!('value' in settled) || stops(settled.value)) cancel(action, run, i)
              resolve(settled)
              pump(run)
            })
        }
      })
      const slot: Slot = { call, controller, begin, result, early: i !== from }
      run.slots.set(i, slot)
      run.queue.push(slot)
    }
    pump(run)
    return run
  }

  // A rule that stops the engine cancels every call still wanted.
  const watch = async (action: Action, run: Run, body: () => unknown) => {
    try {
      const value = await body()
      if (stops(value)) cancel(action, run)
      return value as RuleResult
    } catch (error) {
      cancel(action, run)
      throw error
    }
  }

  const managedRule = (i: number, rule: Rule): Rule =>
    named(rule, 'managed', async (action, ctx) => {
      if (action.kind !== 'write') return rule(action, ctx)
      let run = current(action, ctx)
      if (!run) runs.set(action, (run = start(action, ctx, i)))
      passedBy(run, i)
      const slot = run.slots.get(i)
      if (!slot) return watch(action, run, () => rule(action, ctx))
      run.slots.delete(i)
      if (run.slots.size === 0) forget(action, run)
      slot.call.reached = true
      slot.call.writes.splice(0).forEach((write) => write())
      const settled = await slot.result
      if ('cancelled' in settled) return watch(action, run, () => rule(action, ctx))
      return watch(action, run, () => {
        if ('error' in settled) throw settled.error
        const value = settled.value
        if (!slot.early || !isRuleResult(value) || value.kind !== 'pass') return value
        const note: StartedEarlyNote = { kind: STARTED_EARLY_NOTE, callMs: settled.callMs }
        return { ...value, notes: [...(value.notes ?? []), note] }
      })
    })

  const watchedRule = (i: number, rule: Rule): Rule =>
    named(rule, 'watched', async (action, ctx) => {
      const run = current(action, ctx)
      if (!run) return rule(action, ctx)
      passedBy(run, i)
      return watch(action, run, () => rule(action, ctx))
    })

  let index = 0
  const wrap = (rule: Rule): Rule => {
    const i = index++
    if (i < first) return rule
    return managed[i] ? managedRule(i, rule) : watchedRule(i, rule)
  }
  return entries.map((entry) => {
    if (!isRuleBlock(entry)) return wrap(entry)
    const rules = entry.rules.map(wrap)
    return rules.every((rule, k) => rule === entry.rules[k]) ? entry : { ...entry, rules }
  })
}

/** The presets' entries with {@link CONCURRENT_JUDGE_TASKS} started together when `option` is set. */
export function concurrentJudgePreset(entries: RuleEntry[], root: string, option: ConcurrentJudgesOption | undefined): RuleEntry[] {
  if (!option) return entries
  return concurrentJudges(entries, { tasks: CONCURRENT_JUDGE_TASKS, root, ...(option !== true && option) })
}
