import { CONCURRENT_JUDGE_TASKS, STARTED_EARLY_NOTE } from './concurrent-judges.js'
import { isJudgeUnavailable, isUnjudgedDeny } from './gates.js'
import { taskOf } from './judge-task.js'
import { KOTLIN_FAST_PATH_DECLINED_NOTE } from './kotlin.js'

/**
 * Sums a Probity `--debug` log into where judge time goes: per judging
 * task, per skip note, per judge and per ISO week, and what running a
 * write's judges together saves (`probity-judge-report`).
 *
 * The log holds source code, paths, prompts and judge reasons, so no
 * string from it is kept unless it is a name of the allowed form: a
 * report built from it can be shared without leaking the project.
 */

/** A task name, note kind or judge label as printed; anything else becomes `(other)`. */
const NAME = /^[A-Za-z][\w.:()-]{0,79}$/
/** A rule name that is a wrapper chain, such as `characterizationTest(mutationProbe(enforceTdd))`. */
const CHAIN = /^[\w().:-]{1,400}$/
const OTHER = '(other)'
const UNLABELLED = '(unlabelled)'
// Notes on a pass that still asked the judge, so they don't mark a skip.
const JUDGED_NOTE = /^(?:kotlin-fast-path-unavailable$|extraction-under-green$|kotlin-fast-path-declined:)/
const EARLY_TASKS = new Set(CONCURRENT_JUDGE_TASKS)

export type TaskRow = {
  task: string
  evaluations: number
  deterministicPasses: number
  judgedPasses: number
  policyDenies: number
  infraDenies: number
  judgeCalls: number
  judgeMs: number
  p50Ms: number | null
  p90Ms: number | null
  passRate: number | null
}
export type NoteRow = { kind: string; task: string; deterministic: number; judged: number; share: number }
export type DeclineRow = { reason: string; writes: number; judgeMs: number }
export type MultiJudgeRow = {
  hookCalls: number
  /** Judge time summed over the judged rules: the wait when they run one after another. */
  judgeMs: number
  /** The longest judged rule of each hook call, summed: the wait when they run together. */
  longestMs: number
  /** Hook calls that ran together: what the engine waited, the sum of their rules' `durationMs`. */
  waitedMs: number | null
  /** Hook calls by how many judged rules they had. */
  byJudges: Record<string, number>
  /** Hook calls that ran together with a deny from a rule started early, whose time is unknown. */
  unknownTime: number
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
export type WeekRow = { week: string; judgeMs: number; judgedEvaluations: number; skips: number }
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
  tasks: TaskRow[]
  /** Evaluations of rules that asked no judge and noted no skip, left out of `tasks`. */
  otherEvaluations: number
  notes: NoteRow[]
  declines: DeclineRow[]
  multiJudge: { serial: MultiJudgeRow; together: MultiJudgeRow | null }
  judges: JudgeRow[]
  weeks: WeekRow[]
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/** The `p` quantile by nearest rank. */
function quantile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
}

/** `2026-W03`: the ISO week, Monday to Sunday, in UTC. */
export function isoWeek(ms: number): string {
  const day = new Date(ms)
  const weekday = (day.getUTCDay() + 6) % 7
  const thursday = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - weekday + 3)
  const year = new Date(thursday).getUTCFullYear()
  const week = 1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / 604_800_000)
  return `${year}-W${String(week).padStart(2, '0')}`
}

type Judged = { judged: boolean; ms: number | null; calls: number }

export function judgeReport({ since, until }: { since?: number; until?: number } = {}) {
  let from = Infinity
  let to = -Infinity
  const totals = { hookCalls: 0, skippedLines: 0, kiroShimLines: 0, outsidePeriod: 0, otherNames: 0, judgedHookCalls: 0, judgeCalls: 0, judgeMs: 0, deniedHookCalls: 0 }
  const tasks = new Map<string, TaskRow & { times: number[] }>()
  const notes = new Map<string, NoteRow>()
  const declines = new Map<string, DeclineRow>()
  const judges = new Map<string, Omit<JudgeRow, 'p50Ms' | 'p90Ms'> & { times: number[] }>()
  const weeks = new Map<string, WeekRow>()
  const multi = (): MultiJudgeRow => ({ hookCalls: 0, judgeMs: 0, longestMs: 0, waitedMs: null, byJudges: {}, unknownTime: 0 })
  const serial = multi()
  let together: MultiJudgeRow | null = null

  const printable = (name: string) => {
    if (NAME.test(name)) return name
    totals.otherNames++
    return OTHER
  }
  const taskName = (rule: unknown, count = true) => {
    const task = typeof rule === 'string' && CHAIN.test(rule) ? taskOf(rule) : ''
    if (!count) return task
    return printable(task)
  }
  const row = <T>(map: Map<string, T>, key: string, make: () => T) => map.get(key) ?? map.set(key, make()).get(key)!

  function judgeLabel(meta: unknown): string {
    if (!isObject(meta) || typeof meta.judge !== 'string') return UNLABELLED
    const model = typeof meta.model === 'string' ? `:${meta.model}` : ''
    const effort = typeof meta.effort === 'string' ? `(${meta.effort})` : ''
    return printable(`${meta.judge}${model}${effort}`)
  }

  function countCall(call: Json, week: WeekRow) {
    const ms = num(call.durationMs)
    const verdict = isObject(call.verdict) ? call.verdict : {}
    const meta = isObject(verdict.meta) ? verdict.meta : undefined
    const label = judgeLabel(meta)
    const judge = row(judges, label, () => ({ label, calls: 0, judgeMs: 0, unavailable: 0, fallback: 0, deadlineLimited: 0, times: [] }))
    judge.calls++
    judge.judgeMs += ms
    judge.times.push(ms)
    if (verdict.kind === 'violation' && typeof verdict.reason === 'string' && isJudgeUnavailable(verdict.reason)) judge.unavailable++
    if (Array.isArray(meta?.fallbackFrom) && meta.fallbackFrom.length > 0) judge.fallback++
    if (meta?.deadlineLimited === true) judge.deadlineLimited++
    totals.judgeCalls++
    totals.judgeMs += ms
    week.judgeMs += ms
  }

  function addHookCall(entry: Json, at: number) {
    totals.hookCalls++
    from = Math.min(from, at)
    to = Math.max(to, at)
    const week = row(weeks, isoWeek(at), () => ({ week: isoWeek(at), judgeMs: 0, judgedEvaluations: 0, skips: 0 }))
    let response = entry.response
    if (typeof response === 'string') {
      try {
        response = JSON.parse(response)
      } catch {}
    }
    if (isObject(response) && isObject(response.hookSpecificOutput) && response.hookSpecificOutput.permissionDecision === 'deny') {
      totals.deniedHookCalls++
    }

    const rules = (entry.trace as unknown[]).filter(
      (step): step is Json => isObject(step) && (step.kind === 'rule-evaluated' || step.kind === 'rule-failed'),
    )
    const kindsOf = (step: Json) => {
      const result = isObject(step.result) ? step.result : {}
      return (Array.isArray(result.notes) ? result.notes : []).filter(isObject)
    }
    // With concurrentJudges on, agentCalls are filed under whichever rule the
    // engine was waiting for, so per-rule time comes from the notes instead.
    // A deny carries no note, so a hook call whose only early rule denied is
    // known by its shape: a judged task denying with no call of its own after
    // a rule that lists more than one call.
    const ranTogether = rules.some((step) => kindsOf(step).some((note) => note.kind === STARTED_EARLY_NOTE)) ||
      rules.some((step, i) =>
        isObject(step.result) && step.result.kind === 'violation' && EARLY_TASKS.has(taskName(step.rule, false)) &&
        !(Array.isArray(step.agentCalls) && step.agentCalls.length) &&
        rules.slice(0, i).some((before) => Array.isArray(before.agentCalls) && before.agentCalls.length > 1))
    let firstJudged = false
    const times: number[] = []
    let judgedRules = 0
    let unknown = false
    let calls = 0
    let waited = 0

    for (const step of rules) {
      const task = taskName(step.rule)
      const taskRow = row(tasks, task, () => ({ task, evaluations: 0, deterministicPasses: 0, judgedPasses: 0, policyDenies: 0, infraDenies: 0, judgeCalls: 0, judgeMs: 0, p50Ms: null, p90Ms: null, passRate: null, times: [] }))
      taskRow.evaluations++
      waited += num(step.durationMs)
      const agentCalls = (Array.isArray(step.agentCalls) ? step.agentCalls : []).filter(isObject)
      for (const call of agentCalls) countCall(call, week)
      calls += agentCalls.length
      if (step.kind !== 'rule-evaluated') continue

      const result = isObject(step.result) ? step.result : {}
      const stepNotes = kindsOf(step).map((note) => note.kind).filter((kind): kind is string => typeof kind === 'string')
      const earlyNote = kindsOf(step).find((note) => note.kind === STARTED_EARLY_NOTE)
      const skipNotes = stepNotes.filter((kind) => kind !== STARTED_EARLY_NOTE && !JUDGED_NOTE.test(kind))
      const skipped = result.kind === 'pass' && skipNotes.length > 0
      let judged: Judged
      if (!ranTogether) {
        judged = { judged: agentCalls.length > 0, ms: agentCalls.reduce((sum, call) => sum + num(call.durationMs), 0), calls: agentCalls.length }
      } else if (earlyNote) {
        judged = { judged: !skipped, ms: num(earlyNote.callMs), calls: 1 }
      } else if (EARLY_TASKS.has(task) && !firstJudged && !skipped && (agentCalls.length > 0 || result.kind === 'violation')) {
        firstJudged = true
        judged = { judged: true, ms: num(step.durationMs), calls: 1 }
      } else if (EARLY_TASKS.has(task) && firstJudged && result.kind === 'violation') {
        // Probity's violation has no notes, so its own call time is lost.
        judged = { judged: true, ms: null, calls: 1 }
      } else {
        judged = { judged: false, ms: null, calls: 0 }
      }

      if (judged.judged) {
        judgedRules++
        week.judgedEvaluations++
        taskRow.judgeCalls += judged.calls
        if (judged.ms === null) unknown = true
        else {
          taskRow.judgeMs += judged.ms
          taskRow.times.push(judged.ms)
          times.push(judged.ms)
        }
      }
      if (result.kind === 'pass') {
        if (judged.judged) taskRow.judgedPasses++
        else taskRow.deterministicPasses++
        if (skipped && !judged.judged) week.skips++
        for (const kind of new Set(stepNotes)) {
          if (kind === STARTED_EARLY_NOTE) continue
          if (kind.startsWith(KOTLIN_FAST_PATH_DECLINED_NOTE)) {
            const reason = printable(kind.slice(KOTLIN_FAST_PATH_DECLINED_NOTE.length))
            const decline = row(declines, reason, () => ({ reason, writes: 0, judgeMs: 0 }))
            decline.writes++
            decline.judgeMs += judged.ms ?? 0
            continue
          }
          const name = printable(kind)
          const note = row(notes, `${name}\n${task}`, () => ({ kind: name, task, deterministic: 0, judged: 0, share: 0 }))
          if (judged.judged) note.judged++
          else note.deterministic++
        }
      } else if (result.kind === 'violation' && judged.judged) {
        if (isUnjudgedDeny(typeof result.reason === 'string' ? result.reason : '')) taskRow.infraDenies++
        else taskRow.policyDenies++
      }
    }

    if (calls > 0) totals.judgedHookCalls++
    if (judgedRules < 2) return
    const group = ranTogether ? (together ??= { ...multi(), waitedMs: 0 }) : serial
    group.hookCalls++
    group.judgeMs += times.reduce((sum, ms) => sum + ms, 0)
    group.longestMs += times.length ? Math.max(...times) : 0
    group.byJudges[judgedRules] = (group.byJudges[judgedRules] ?? 0) + 1
    if (ranTogether) group.waitedMs! += waited
    if (unknown) group.unknownTime++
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
      const shown = taskRows.filter((task) => task.judgeCalls > 0 || [...notes.values()].some((note) => note.task === task.task && note.deterministic > 0))
      const evaluations = (task: string) => tasks.get(task)?.evaluations ?? 0
      return {
        from: totals.hookCalls ? new Date(from).toISOString() : null,
        to: totals.hookCalls ? new Date(to).toISOString() : null,
        ...totals,
        tasks: shown.map(({ times, ...task }) => {
          const judged = task.judgedPasses + task.policyDenies + task.infraDenies
          return { ...task, p50Ms: quantile(times, 0.5), p90Ms: quantile(times, 0.9), passRate: judged ? task.judgedPasses / judged : null }
        }),
        otherEvaluations: taskRows.filter((task) => !shown.includes(task)).reduce((sum, task) => sum + task.evaluations, 0),
        notes: [...notes.values()].map((note) => ({ ...note, share: note.deterministic / evaluations(note.task) })),
        declines: [...declines.values()].sort((a, b) => b.writes - a.writes),
        multiJudge: { serial, together },
        judges: [...judges.values()].sort((a, b) => b.judgeMs - a.judgeMs).map(({ times, ...judge }) => ({ ...judge, p50Ms: quantile(times, 0.5), p90Ms: quantile(times, 0.9) })),
        weeks: [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)),
      }
    },
  }
}
