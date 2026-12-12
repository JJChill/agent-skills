import { STARTED_EARLY_NOTE } from './concurrent-judges.js'
import { SECOND_QUESTION_TASKS, isJudgeUnavailable, isUnjudgedDeny } from './gates.js'
import { taskOf } from './judge-task.js'
import { KOTLIN_FAST_PATH_DECLINE_REASONS, KOTLIN_FAST_PATH_DECLINED_NOTE } from './kotlin.js'

/**
 * Sums a Probity `--debug` log into where judge time goes: per judging
 * task, per skip note, per judge and per ISO week, and what running a
 * write's judges together saves (`probity-judge-report`).
 *
 * The log holds source code, paths, prompts and judge reasons, so no
 * string from it is kept unless it is a name of the allowed form: a
 * report built from it can be shared without leaking the project.
 */

export type TaskRow = {
  task: string
  evaluations: number
  /** Passes with a skip note and no judge call. */
  skipped: number
  /** Passes with no note and no judge call: out of scope, or decided by a check that leaves no note. */
  notDecided: number
  judgedPasses: number
  /** Denies with no judge call. */
  unjudgedDenies: number
  policyDenies: number
  infraDenies: number
  judgeCalls: number
  judgeMs: number
  p50Ms: number | null
  p90Ms: number | null
  passRate: number | null
}
export type NoteRow = { kind: string; task: string; skipped: number; judged: number; share: number }
export type DeclineRow = { reason: string; writes: number; judgeMs: number }
export type MultiJudgeRow = {
  hookCalls: number
  /** Judge time summed over the judged tasks: the wait when they run one after another. */
  judgeMs: number
  /** The longest judged task of each hook call, summed: the wait when they run together. */
  longestMs: number
  /** Hook calls that ran together: what the engine waited, the sum of their rules' `durationMs`. */
  waitedMs: number | null
  /** Hook calls by how many tasks asked a judge. */
  byJudges: Record<string, number>
}
export type JudgeRow = {
  label: string
  calls: number
  judgeMs: number
  p50Ms: number | null
  p90Ms: number | null
  unavailable: number
  fallback: number
  deadlineLimited: number
}
export type WeekRow = {
  week: string
  judgeMs: number
  judgedEvaluations: number
  skips: number
  /** Denies by the rules in `noJudgeDenies` (#266). */
  noJudgeDenies: number
}
/** A rule outside `tasks` that denied: it asked no judge and noted no skip (#266). */
export type NoJudgeDenyRow = { rule: string; evaluations: number; denies: number; perThousandHookCalls: number }
export type JudgeReport = {
  from: string | null
  to: string | null
  hookCalls: number
  skippedLines: number
  kiroShimLines: number
  outsidePeriod: number
  otherNames: number
  judgedHookCalls: number
  judgeCalls: number
  judgeMs: number
  deniedHookCalls: number
  /** Hook calls that ran together with at least one call naming its task. */
  taggedTogether: number
  /** Hook calls that ran together with at least one call naming no task: those calls' time sits under the rule that waited. */
  untaggedTogether: number
  /** Calls naming a task no rule of their hook call ran under. */
  unreachedCalls: number
  tasks: TaskRow[]
  /** Evaluations of rules that asked no judge, noted no skip and never denied, left out of `tasks` and `noJudgeDenies`. */
  otherEvaluations: number
  /** Rules outside `tasks` that denied at least once; a judging task's deny with no call stays in `tasks`. */
  noJudgeDenies: NoJudgeDenyRow[]
  notes: NoteRow[]
  declines: DeclineRow[]
  multiJudge: { serial: MultiJudgeRow | null; together: MultiJudgeRow | null }
  judges: JudgeRow[]
  weeks: WeekRow[]
}

/** A task name, note kind or judge label as printed; anything else becomes `(other)`. */
const NAME = /^[A-Za-z][\w.:()-]{0,79}$/
/** A rule name that is a wrapper chain, such as `characterizationTest(mutationProbe(enforceTdd))`. */
const CHAIN = /^[\w().:-]{1,400}$/
const OTHER = '(other)'
const UNLABELLED = '(unlabelled)'
const AFTER_FALLBACK = '(after fallback)'
/** One part of a judge label (`judge`, `model`, `effort`), checked before they are joined. */
const PART = /^[A-Za-z][\w.-]{0,79}$/
/**
 * The note kinds this package's rules write. Only these print, since a
 * kind from a project's own rule could name its code; the decline
 * reasons are closed the same way.
 */
export const NOTE_KINDS: readonly string[] = [
  'fast-path', 'mechanical-edit', 'no-wording-change', 'mutation-probe', 'characterization', 'characterization-resolved',
  'extraction-under-green', 'kotlin-fast-path-unavailable', STARTED_EARLY_NOTE,
]
const DECLINE_REASONS: readonly string[] = KOTLIN_FAST_PATH_DECLINE_REASONS

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
/** A duration; a negative or non-finite one counts as 0. */
const ms = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

/** The `p` quantile by nearest rank. */
function quantile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
}

/** `2026-W03`: the ISO week, Monday to Sunday, in UTC. */
export function isoWeek(at: number): string {
  const day = new Date(at)
  const weekday = (day.getUTCDay() + 6) % 7
  const thursday = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - weekday + 3)
  const year = new Date(thursday).getUTCFullYear()
  const week = 1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / 604_800_000)
  return `${year}-W${String(week).padStart(2, '0')}`
}

/** One rule result of a hook call, as the tables need it. */
type RuleFacts = { task: string; failed: boolean; kind: unknown; reason: string; notes: string[]; judged: boolean; ms: number }
/** One hook call: its rules, the judge time of each task that asked, and of each judged task, a second question counted with its owner. */
type HookFacts = { rules: RuleFacts[]; taskTimes: Map<string, { ms: number; calls: number }>; judgedTimes: number[]; together: boolean; unreached: number; named: boolean; unnamed: boolean }
type Filed = { call: Json; under: number; task: string | undefined }

/** A task and the second questions its rule asks under tasks of their own, such as `extractionUnderGreen` inside the TDD rule. */
const ownedBy = (task: string) => [task, ...Object.keys(SECOND_QUESTION_TASKS).filter((question) => SECOND_QUESTION_TASKS[question] === task)]

const notesOf = (step: Json) => {
  const result = isObject(step.result) ? step.result : {}
  return (Array.isArray(result.notes) ? result.notes : []).filter(isObject)
}
const callTask = (call: Json) => (isObject(call.verdict) && isObject(call.verdict.meta) && typeof call.verdict.meta.task === 'string' ? call.verdict.meta.task : undefined)

function ruleFacts(step: Json, task: string, judged: boolean, judgeMs: number): RuleFacts {
  const result = isObject(step.result) ? step.result : {}
  const notes = notesOf(step).map((note) => note.kind).filter((kind): kind is string => typeof kind === 'string')
  return { task, failed: step.kind !== 'rule-evaluated', kind: result.kind, reason: typeof result.reason === 'string' ? result.reason : '', notes, judged, ms: judgeMs }
}

/** Judge time and calls per task, with each call given to `taskFor(call)`. */
function timesOf(filed: Filed[], taskFor: (each: Filed) => string) {
  const taskTimes = new Map<string, { ms: number; calls: number }>()
  for (const each of filed) {
    const time = taskTimes.get(taskFor(each)) ?? taskTimes.set(taskFor(each), { ms: 0, calls: 0 }).get(taskFor(each))!
    time.ms += ms(each.call.durationMs)
    time.calls++
  }
  return taskTimes
}

/**
 * Reads a hook call one judge call at a time. A call naming a task is
 * that task's, wherever Probity filed it, and the first rule of that task
 * takes it, with the second questions the task asks; with
 * concurrentJudges on, Probity files a call under the rule the engine was
 * waiting for when it ended. A call naming no task (a log from before
 * verdicts named their task, or a judge other than kiroJudge and
 * claudeJudge) belongs to the rule it is filed under. The multi-judge
 * figures count a second question's time with its owner's task, since
 * one rule asks them one after the other.
 */
function readCalls(steps: Json[], tasks: string[], filed: Filed[]): HookFacts {
  const taskTimes = timesOf(filed, (each) => each.task ?? tasks[each.under]!)
  const namedTimes = timesOf(filed.filter((each) => each.task !== undefined), (each) => each.task!)
  const claimed = new Map<string, string>()
  const rules = steps.map((step, i) => {
    const task = tasks[i]!
    const evaluated = step.kind === 'rule-evaluated'
    const unnamed = filed.filter((each) => each.under === i && each.task === undefined)
    const mine = evaluated ? ownedBy(task).filter((owned) => !claimed.has(owned) && namedTimes.has(owned)) : []
    for (const owned of mine) claimed.set(owned, task)
    const judgeMs = sum(unnamed.map((each) => ms(each.call.durationMs))) + sum(mine.map((owned) => namedTimes.get(owned)!.ms))
    return ruleFacts(step, task, evaluated && (unnamed.length > 0 || mine.length > 0), judgeMs)
  })
  const unreached = filed.filter(({ task }) => task !== undefined && !claimed.has(task)).length
  const judgedTimes = new Map<string, number>()
  for (const [task, time] of taskTimes) {
    const owner = claimed.get(task) ?? task
    judgedTimes.set(owner, (judgedTimes.get(owner) ?? 0) + time.ms)
  }
  // kiroJudge and claudeJudge mark a call made inside concurrentJudges; a rule started early carries a note.
  const together =
    steps.some((step) => notesOf(step).some((note) => note.kind === STARTED_EARLY_NOTE)) ||
    filed.some(({ call }) => isObject(call.verdict) && isObject(call.verdict.meta) && call.verdict.meta.concurrent === true)
  return { rules, taskTimes, judgedTimes: [...judgedTimes.values()], together, unreached, named: filed.some(({ task }) => task !== undefined), unnamed: filed.some(({ task }) => task === undefined) }
}

export function judgeReport({ since, until }: { since?: number; until?: number } = {}) {
  let from = Infinity
  let to = -Infinity
  const totals = { hookCalls: 0, skippedLines: 0, kiroShimLines: 0, outsidePeriod: 0, otherNames: 0, judgedHookCalls: 0, judgeCalls: 0, judgeMs: 0, deniedHookCalls: 0, taggedTogether: 0, untaggedTogether: 0, unreachedCalls: 0 }
  const tasks = new Map<string, TaskRow & { times: number[] }>()
  const notes = new Map<string, NoteRow>()
  const declines = new Map<string, DeclineRow>()
  const judges = new Map<string, Omit<JudgeRow, 'p50Ms' | 'p90Ms'> & { times: number[] }>()
  const weeks = new Map<string, WeekRow>()
  /** Denies with no judge call, per week and task: the week's column counts only the tasks the summary leaves out of `tasks`. */
  const weekDenies = new Map<string, Map<string, number>>()
  const multi = (waited: boolean): MultiJudgeRow => ({ hookCalls: 0, judgeMs: 0, longestMs: 0, waitedMs: waited ? 0 : null, byJudges: {} })
  let serial: MultiJudgeRow | null = null
  let together: MultiJudgeRow | null = null

  const printable = (name: string, known?: readonly string[]) => {
    if (known ? known.includes(name) : NAME.test(name)) return name
    totals.otherNames++
    return OTHER
  }
  // Only a name shaped like a wrapper chain is reduced, so source text never reaches taskOf.
  const taskName = (rule: unknown) => printable(typeof rule === 'string' && CHAIN.test(rule) ? taskOf(rule) : '')
  const row = <T>(map: Map<string, T>, key: string, make: () => T) => map.get(key) ?? map.set(key, make()).get(key)!
  const taskRow = (task: string) =>
    row(tasks, task, () => ({ task, evaluations: 0, skipped: 0, notDecided: 0, judgedPasses: 0, unjudgedDenies: 0, policyDenies: 0, infraDenies: 0, judgeCalls: 0, judgeMs: 0, p50Ms: null, p90Ms: null, passRate: null, times: [] }))

  function judgeLabel(meta: unknown): string {
    if (!isObject(meta)) return UNLABELLED
    if (typeof meta.judge !== 'string') {
      // Probity's Claude judge reports `models` and, before it named itself, nothing else.
      if (Array.isArray(meta.models)) return 'claude'
      return Array.isArray(meta.fallbackFrom) && meta.fallbackFrom.length > 0 ? AFTER_FALLBACK : UNLABELLED
    }
    const parts = [meta.judge, meta.model, meta.effort]
    if (parts.some((part) => part !== undefined && (typeof part !== 'string' || !PART.test(part)))) {
      totals.otherNames++
      return OTHER
    }
    const model = typeof meta.model === 'string' ? `:${meta.model}` : ''
    const effort = typeof meta.effort === 'string' ? `(${meta.effort})` : ''
    return `${meta.judge}${model}${effort}`
  }

  function countCall(call: Json, week: WeekRow) {
    const duration = ms(call.durationMs)
    const verdict = isObject(call.verdict) ? call.verdict : {}
    const meta = isObject(verdict.meta) ? verdict.meta : undefined
    const label = judgeLabel(meta)
    const judge = row(judges, label, () => ({ label, calls: 0, judgeMs: 0, unavailable: 0, fallback: 0, deadlineLimited: 0, times: [] }))
    judge.calls++
    judge.judgeMs += duration
    judge.times.push(duration)
    if (verdict.kind === 'violation' && typeof verdict.reason === 'string' && isJudgeUnavailable(verdict.reason)) judge.unavailable++
    if (Array.isArray(meta?.fallbackFrom) && meta.fallbackFrom.length > 0) judge.fallback++
    if (meta?.deadlineLimited === true) judge.deadlineLimited++
    totals.judgeCalls++
    totals.judgeMs += duration
    week.judgeMs += duration
  }

  /** Reads one hook call's rules into per-rule facts. */
  function readHookCall(trace: unknown[]): { facts: HookFacts & { waited: number }; filed: Filed[] } {
    const steps = trace.filter((step): step is Json => isObject(step) && (step.kind === 'rule-evaluated' || step.kind === 'rule-failed'))
    const ruleTasks = steps.map((step) => taskName(step.rule))
    // Probity's collector gives every entry with the same rule name the same calls, so they count once.
    const seen = new Set<unknown>()
    const filed = steps.flatMap((step, under) => {
      if (seen.has(step.rule)) return []
      seen.add(step.rule)
      return (Array.isArray(step.agentCalls) ? step.agentCalls : []).filter(isObject).map((call) => ({ call, under, task: callTask(call) }))
    })
    for (const each of filed) if (each.task !== undefined) each.task = taskName(each.task)
    return { facts: { ...readCalls(steps, ruleTasks, filed), waited: sum(steps.map((step) => ms(step.durationMs))) }, filed }
  }

  /** Fills the tables from one hook call's facts. */
  function addHookCall(entry: Json, at: number) {
    totals.hookCalls++
    from = Math.min(from, at)
    to = Math.max(to, at)
    const week = row(weeks, isoWeek(at), () => ({ week: isoWeek(at), judgeMs: 0, judgedEvaluations: 0, skips: 0, noJudgeDenies: 0 }))
    let response = entry.response
    if (typeof response === 'string') {
      try {
        response = JSON.parse(response)
      } catch {}
    }
    if (isObject(response) && isObject(response.hookSpecificOutput) && response.hookSpecificOutput.permissionDecision === 'deny') {
      totals.deniedHookCalls++
    }

    const { facts, filed } = readHookCall(entry.trace as unknown[])
    for (const { call } of filed) countCall(call, week)
    if (filed.length) totals.judgedHookCalls++
    if (facts.together && facts.named) totals.taggedTogether++
    if (facts.together && facts.unnamed) totals.untaggedTogether++
    totals.unreachedCalls += facts.unreached

    for (const [task, time] of facts.taskTimes) {
      const taskStats = taskRow(task)
      taskStats.judgeCalls += time.calls
      taskStats.judgeMs += time.ms
      taskStats.times.push(time.ms)
    }
    for (const rule of facts.rules) {
      const taskStats = taskRow(rule.task)
      taskStats.evaluations++
      if (rule.failed) continue
      const kinds = rule.notes.filter((kind) => kind !== STARTED_EARLY_NOTE)
      const skipped = rule.kind === 'pass' && !rule.judged && kinds.length > 0
      if (rule.judged) week.judgedEvaluations++
      if (skipped) week.skips++
      if (rule.kind === 'pass') {
        if (rule.judged) taskStats.judgedPasses++
        else if (skipped) taskStats.skipped++
        else taskStats.notDecided++
        for (const kind of new Set(kinds)) {
          if (kind.startsWith(KOTLIN_FAST_PATH_DECLINED_NOTE)) {
            const reason = printable(kind.slice(KOTLIN_FAST_PATH_DECLINED_NOTE.length), DECLINE_REASONS)
            const decline = row(declines, reason, () => ({ reason, writes: 0, judgeMs: 0 }))
            decline.writes++
            decline.judgeMs += rule.ms
            continue
          }
          const name = printable(kind, NOTE_KINDS)
          const note = row(notes, `${name}\n${rule.task}`, () => ({ kind: name, task: rule.task, skipped: 0, judged: 0, share: 0 }))
          if (rule.judged) note.judged++
          else note.skipped++
        }
      } else if (rule.kind === 'violation') {
        if (!rule.judged) {
          taskStats.unjudgedDenies++
          const denies = row(weekDenies, week.week, () => new Map<string, number>())
          denies.set(rule.task, (denies.get(rule.task) ?? 0) + 1)
        } else if (isUnjudgedDeny(rule.reason)) taskStats.infraDenies++
        else taskStats.policyDenies++
      }
    }

    const times = facts.judgedTimes
    if (times.length < 2) return
    const group = facts.together ? (together ??= multi(true)) : (serial ??= multi(false))
    group.hookCalls++
    group.judgeMs += sum(times)
    group.longestMs += Math.max(...times)
    group.byJudges[times.length] = (group.byJudges[times.length] ?? 0) + 1
    if (facts.together) group.waitedMs! += facts.waited
  }

  return {
    /** Adds one line of the log; a line that isn't a hook call is counted and skipped. */
    add(line: string): void {
      if (!line.trim()) return
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        totals.skippedLines++
        return
      }
      const at = isObject(entry) && typeof entry.datetime === 'string' ? Date.parse(entry.datetime) : NaN
      if (!isObject(entry) || !Array.isArray(entry.trace) || !Number.isFinite(at)) {
        totals.skippedLines++
        // The Kiro shim's own log: one line per call, with an outcome and no trace.
        if (isObject(entry) && typeof entry.outcome === 'string' && !('trace' in entry)) totals.kiroShimLines++
        return
      }
      if ((since !== undefined && at < since) || (until !== undefined && at >= until)) {
        totals.outsidePeriod++
        return
      }
      addHookCall(entry, at)
    },

    summary(): JudgeReport {
      const taskRows = [...tasks.values()].sort((a, b) => b.judgeMs - a.judgeMs)
      // A rule decided by a second question is judged with no call of its own task.
      const shown = taskRows.filter((task) => task.judgeCalls > 0 || task.skipped > 0 || task.judgedPasses + task.policyDenies + task.infraDenies > 0)
      const decided = (task: string) => {
        const each = tasks.get(task)
        return each ? each.skipped + each.judgedPasses + each.policyDenies + each.infraDenies : 0
      }
      const unshown = taskRows.filter((task) => !shown.includes(task))
      // Outside the task table, every deny is one with no judge call (#266).
      const denying = unshown
        .filter((task) => task.unjudgedDenies > 0)
        .sort((a, b) => b.unjudgedDenies - a.unjudgedDenies || a.task.localeCompare(b.task))
      const denyingTasks = new Set(denying.map((task) => task.task))
      const weekNoJudgeDenies = (week: string) =>
        sum([...(weekDenies.get(week) ?? new Map<string, number>())].filter(([task]) => denyingTasks.has(task)).map(([, n]) => n))
      return {
        from: totals.hookCalls ? new Date(from).toISOString() : null,
        to: totals.hookCalls ? new Date(to).toISOString() : null,
        ...totals,
        tasks: shown.map(({ times, ...task }) => {
          const judged = task.judgedPasses + task.policyDenies + task.infraDenies
          return { ...task, p50Ms: quantile(times, 0.5), p90Ms: quantile(times, 0.9), passRate: judged ? task.judgedPasses / judged : null }
        }),
        otherEvaluations: sum(unshown.filter((task) => !denyingTasks.has(task.task)).map((task) => task.evaluations)),
        noJudgeDenies: denying.map((task) => ({
          rule: task.task,
          evaluations: task.evaluations,
          denies: task.unjudgedDenies,
          perThousandHookCalls: (task.unjudgedDenies / totals.hookCalls) * 1000,
        })),
        notes: [...notes.values()].map((note) => ({ ...note, share: decided(note.task) ? note.skipped / decided(note.task) : 0 })),
        declines: [...declines.values()].sort((a, b) => b.writes - a.writes),
        multiJudge: { serial, together },
        judges: [...judges.values()].sort((a, b) => b.judgeMs - a.judgeMs).map(({ times, ...judge }) => ({ ...judge, p50Ms: quantile(times, 0.5), p90Ms: quantile(times, 0.9) })),
        weeks: [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)).map((week) => ({ ...week, noJudgeDenies: weekNoJudgeDenies(week.week) })),
      }
    },
  }
}
