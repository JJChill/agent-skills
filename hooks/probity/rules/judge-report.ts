import { SECOND_QUESTION_TASKS } from './gates.js'
import { taskOf } from './judge-task.js'
import {
  CHAIN,
  KOTLIN_FAST_PATH_DECLINE_REASONS,
  KOTLIN_FAST_PATH_DECLINED_NOTE,
  NAME,
  NOTE_KINDS,
  OTHER,
  PART,
  STARTED_EARLY_NOTE,
  isJudgeUnavailable,
  isUnjudgedDeny,
} from './trace-forms.js'

export { NOTE_KINDS }

/**
 * Sums a Probity `--debug` log, or the decision log (#267), into where
 * judge time goes: per judging task, per skip note, per judge and per
 * ISO week, and what running a write's judges together saves
 * (`probity-judge-report`).
 *
 * The debug log holds source code, paths, prompts and judge reasons,
 * and anyone running as the user can append to the decision log, so no
 * string from either is kept for printing unless it is a name of the
 * allowed form: a report built from them can be shared without leaking
 * the project.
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
  /** Judged denies a decision line gives no class for: one that is not the line's denying rule. Always 0 from a debug log. */
  unsplitDenies: number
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
/** Hook calls whose decision came from a line the Kiro shim wrote, by step; `alone` counts those with no wrapper line. */
export type ShimRow = { by: string; decision: string; class: string | null; calls: number; alone: number }
export type JudgeReport = {
  from: string | null
  to: string | null
  hookCalls: number
  skippedLines: number
  kiroShimLines: number
  outsidePeriod: number
  otherNames: number
  /** What was read: files, and lines by kind. A line outside the period or a duplicate still counts here. */
  files: number
  /** Files skipped because they hold notes about lines not written (`errors.jsonl`, `*.errors.jsonl`). */
  errorsFiles: number
  /** Members of a folder that are not regular files (a link, a FIFO, a folder), skipped unopened. */
  notRegularFiles: number
  debugEntries: number
  decisionLines: number
  /** Lines with a schema version other than 1, also counted in `skippedLines`. */
  otherVersionLines: number
  /** Decision lines dropped because a line of the same kind (wrapper or shim) with the same `id` was read first. */
  duplicateLines: number
  /** Hook calls whose decision came from a Kiro shim line: shim lines alone, and shim lines that overrule the wrapper's. */
  shimDecisions: number
  /** Decision lines with no rules because the wrapper had no trace or no line module (`missing`). */
  bareLines: number
  /** Decision lines cut to the cap (`truncated`), which may have lost rules. */
  truncatedLines: number
  /** Judged denies in neither the policy nor the infra column ({@link TaskRow.unsplitDenies}). */
  unsplitDenies: number
  /** Hook calls from decision lines, by `harness`. */
  harnesses: Record<string, number>
  /** Hook calls from decision lines, by final decision. */
  decisions: Record<string, number>
  shimCalls: ShimRow[]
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

/**
 * One hook call as the decision log tells it, after the lines with its
 * `id` are merged: what later figures need (denials per session and
 * file), kept in memory only and never printed. Every value is checked
 * and bounded when read, so a call costs at most a few kilobytes
 * whatever its lines held.
 */
export type DecisionCall = {
  at: number
  harness: string
  decision: string
  /** The rule that denied, when the decision came from a rule. */
  rule?: string
  class?: string
  reasonHash?: string
  session?: string
  tool?: string
  file?: string
  writes?: string[]
  /** Whether the decision came from a line the Kiro shim wrote. */
  fromShim: boolean
}

const UNLABELLED = '(unlabelled)'
const AFTER_FALLBACK = '(after fallback)'
const DECLINE_REASONS: readonly string[] = KOTLIN_FAST_PATH_DECLINE_REASONS

/** The decision log's longest line (`LINE_CAP` in `scripts/decision-log.mjs`): a longer one was not written by Probity. */
const LINE_BYTES = 4096
/** The longest duration a decision line may give; a longer one counts as 0, so a planted figure cannot swamp a total. */
export const MAX_LINE_MS = 3_600_000
const HOOK_ID = /^[0-9a-f]{16}$/
const SESSION = /^[\w.:-]{1,128}$/
const REASON_HASH = /^[0-9a-f]{12}$/
/** A path as a line holds it: at most 256 code points, so at most 512 UTF-16 units. */
const MAX_PATH_UNITS = 512
const MAX_WRITES = 5
const DECISIONS: readonly string[] = ['allow', 'deny', 'timeout', 'error']
const CLASSES: readonly string[] = ['policy', 'judge-unavailable', 'infra', 'rule-error', 'config', 'payload', 'timeout']
const SHIM_PREFIX = 'probity-kiro:'
const SHIM_STEPS: readonly string[] = ['translate', 'edit-missing', 'no-probity', 'timeout', 'error', 'run', 'bare-probity'].map((step) => `${SHIM_PREFIX}${step}`)
/** Shim steps that write after the wrapper may have: the host blocked the call, so the shim's line says what happened. */
const SHIM_WINS: readonly string[] = ['timeout', 'error', 'run'].map((step) => `${SHIM_PREFIX}${step}`)
/** `by` values that name a step of Probity, the wrapper or the shim rather than a rule. */
const STEP_PREFIX = /^probity(?:-claude|-kiro)?:/

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
/** A duration; a negative or non-finite one counts as 0. */
const ms = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
/** A duration from a decision line: as {@link ms}, and also 0 over {@link MAX_LINE_MS}. */
const lineMs = (value: unknown) => (ms(value) <= MAX_LINE_MS ? ms(value) : 0)
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const isPath = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_UNITS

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

/**
 * Whether a judged deny was the judge's verdict (`policy`), no verdict
 * (`infra`), or not known: a decision line keeps the class of its
 * denying rule only.
 */
type Split = 'policy' | 'infra' | null
/** One rule of a hook call, from either log, its names already checked. */
type StepIn = { failed: boolean; task: string; kind: unknown; split: Split; notes: string[]; ms: number }
/** One judge call, filed under the rule at `under`; `task` is the task it names, if any. */
type CallIn = { under: number; task: string | undefined; ms: number; label: string; unavailable: boolean; fallback: boolean; deadlineLimited: boolean; concurrent: boolean }
type HookIn = { steps: StepIn[]; calls: CallIn[] }

/** One rule result of a hook call, as the tables need it. */
type RuleFacts = { task: string; failed: boolean; kind: unknown; split: Split; notes: string[]; judged: boolean; ms: number }
/** One hook call: its rules, the judge time of each task that asked, and of each judged task, a second question counted with its owner. */
type HookFacts = { rules: RuleFacts[]; taskTimes: Map<string, { ms: number; calls: number }>; judgedTimes: number[]; together: boolean; unreached: number; named: boolean; unnamed: boolean }

/** A task and the second questions its rule asks under tasks of their own, such as `extractionUnderGreen` inside the TDD rule. */
const ownedBy = (task: string) => [task, ...Object.keys(SECOND_QUESTION_TASKS).filter((question) => SECOND_QUESTION_TASKS[question] === task)]

const notesOf = (step: Json) => {
  const result = isObject(step.result) ? step.result : {}
  return (Array.isArray(result.notes) ? result.notes : []).filter(isObject)
}
const callTask = (call: Json) => (isObject(call.verdict) && isObject(call.verdict.meta) && typeof call.verdict.meta.task === 'string' ? call.verdict.meta.task : undefined)

/** Judge time and calls per task, with each call given to `taskFor(call)`. */
function timesOf(calls: CallIn[], taskFor: (each: CallIn) => string) {
  const taskTimes = new Map<string, { ms: number; calls: number }>()
  for (const each of calls) {
    const time = taskTimes.get(taskFor(each)) ?? taskTimes.set(taskFor(each), { ms: 0, calls: 0 }).get(taskFor(each))!
    time.ms += each.ms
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
function readCalls({ steps, calls }: HookIn): HookFacts {
  const tasks = steps.map((step) => step.task)
  const taskTimes = timesOf(calls, (each) => each.task ?? tasks[each.under]!)
  const namedTimes = timesOf(calls.filter((each) => each.task !== undefined), (each) => each.task!)
  const claimed = new Map<string, string>()
  const rules = steps.map((step, i) => {
    const task = step.task
    const evaluated = !step.failed
    const unnamed = calls.filter((each) => each.under === i && each.task === undefined)
    const mine = evaluated ? ownedBy(task).filter((owned) => !claimed.has(owned) && namedTimes.has(owned)) : []
    for (const owned of mine) claimed.set(owned, task)
    const judgeMs = sum(unnamed.map((each) => each.ms)) + sum(mine.map((owned) => namedTimes.get(owned)!.ms))
    return { task, failed: step.failed, kind: step.kind, split: step.split, notes: step.notes, judged: evaluated && (unnamed.length > 0 || mine.length > 0), ms: judgeMs }
  })
  const unreached = calls.filter(({ task }) => task !== undefined && !claimed.has(task)).length
  const judgedTimes = new Map<string, number>()
  for (const [task, time] of taskTimes) {
    const owner = claimed.get(task) ?? task
    judgedTimes.set(owner, (judgedTimes.get(owner) ?? 0) + time.ms)
  }
  // kiroJudge and claudeJudge mark a call made inside concurrentJudges; a rule started early carries a note.
  const together = steps.some((step) => step.notes.includes(STARTED_EARLY_NOTE)) || calls.some((call) => call.concurrent)
  return { rules, taskTimes, judgedTimes: [...judgedTimes.values()], together, unreached, named: calls.some(({ task }) => task !== undefined), unnamed: calls.some(({ task }) => task === undefined) }
}

/** What is kept of one decision line for its call's record; see {@link DecisionCall}. */
type LineRecord = Omit<DecisionCall, 'fromShim'> & { by?: string }
/** The lines read for one `id`: the wrapper's and the shim's, the first of each. */
type CallLines = { wrapper?: LineRecord; shim?: LineRecord }

/** The call one `id`'s lines make: the wrapper's facts, with the shim's decision when the shim wrote after the wrapper may have. */
function settle({ wrapper, shim }: CallLines): { line: LineRecord; decision: string; fromShim: boolean; alone: boolean } {
  if (!wrapper) return { line: shim!, decision: shim!.decision, fromShim: true, alone: true }
  const overruled = shim !== undefined && shim.by !== undefined && SHIM_WINS.includes(shim.by)
  return { line: wrapper, decision: overruled ? shim.decision : wrapper.decision, fromShim: overruled, alone: false }
}

export function judgeReport({ since, until }: { since?: number; until?: number } = {}) {
  let from = Infinity
  let to = -Infinity
  const totals = {
    hookCalls: 0, skippedLines: 0, kiroShimLines: 0, outsidePeriod: 0, otherNames: 0,
    files: 0, errorsFiles: 0, notRegularFiles: 0, debugEntries: 0, decisionLines: 0, otherVersionLines: 0, duplicateLines: 0, bareLines: 0, truncatedLines: 0, unsplitDenies: 0,
    judgedHookCalls: 0, judgeCalls: 0, judgeMs: 0, deniedHookCalls: 0, taggedTogether: 0, untaggedTogether: 0, unreachedCalls: 0,
  }
  const tasks = new Map<string, TaskRow & { times: number[] }>()
  const notes = new Map<string, NoteRow>()
  const declines = new Map<string, DeclineRow>()
  const judges = new Map<string, Omit<JudgeRow, 'p50Ms' | 'p90Ms'> & { times: number[] }>()
  const weeks = new Map<string, WeekRow>()
  /** Denies with no judge call, per week and task: the week's column counts only the tasks the summary leaves out of `tasks`. */
  const weekDenies = new Map<string, Map<string, number>>()
  /**
   * The decision lines' hook calls by `id`. Memory grows with the number
   * of ids, a few kilobytes at most each, never with a line's size; a
   * debug entry has no id and adds nothing here.
   */
  const lineCalls = new Map<string, CallLines>()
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
  // A decision line writes a name of no allowed form as `(other)`, which taskOf would read as a task called `other`.
  const lineTaskName = (name: unknown) => taskName(name === OTHER ? '' : name)
  const row = <T>(map: Map<string, T>, key: string, make: () => T) => map.get(key) ?? map.set(key, make()).get(key)!
  const taskRow = (task: string) =>
    row(tasks, task, () => ({ task, evaluations: 0, skipped: 0, notDecided: 0, judgedPasses: 0, unjudgedDenies: 0, policyDenies: 0, infraDenies: 0, unsplitDenies: 0, judgeCalls: 0, judgeMs: 0, p50Ms: null, p90Ms: null, passRate: null, times: [] }))
  const weekRow = (at: number) => row(weeks, isoWeek(at), () => ({ week: isoWeek(at), judgeMs: 0, judgedEvaluations: 0, skips: 0, noJudgeDenies: 0 }))

  /** The judge label of a verdict's meta from the debug log. */
  function judgeLabel(meta: unknown): string {
    if (!isObject(meta)) return UNLABELLED
    if (typeof meta.judge !== 'string') {
      // Probity's Claude judge reports `models` and, before it named itself, nothing else.
      if (Array.isArray(meta.models)) return 'claude'
      return Array.isArray(meta.fallbackFrom) && meta.fallbackFrom.length > 0 ? AFTER_FALLBACK : UNLABELLED
    }
    return labelOf(meta.judge, meta.model, meta.effort)
  }
  function labelOf(judge: string, model: unknown, effort: unknown): string {
    if ([judge, model, effort].some((part) => part !== undefined && (typeof part !== 'string' || !PART.test(part)))) {
      totals.otherNames++
      return OTHER
    }
    return `${judge}${typeof model === 'string' ? `:${model}` : ''}${typeof effort === 'string' ? `(${effort})` : ''}`
  }

  function countCall(call: CallIn, week: WeekRow) {
    const judge = row(judges, call.label, () => ({ label: call.label, calls: 0, judgeMs: 0, unavailable: 0, fallback: 0, deadlineLimited: 0, times: [] }))
    judge.calls++
    judge.judgeMs += call.ms
    judge.times.push(call.ms)
    if (call.unavailable) judge.unavailable++
    if (call.fallback) judge.fallback++
    if (call.deadlineLimited) judge.deadlineLimited++
    totals.judgeCalls++
    totals.judgeMs += call.ms
    week.judgeMs += call.ms
  }

  /** A debug entry's trace as the rules and judge calls the tables read. */
  function fromTrace(trace: unknown[]): HookIn {
    const raw = trace.filter((step): step is Json => isObject(step) && (step.kind === 'rule-evaluated' || step.kind === 'rule-failed'))
    const steps = raw.map((step): StepIn => {
      const result = isObject(step.result) ? step.result : {}
      const reason = typeof result.reason === 'string' ? result.reason : ''
      return {
        failed: step.kind !== 'rule-evaluated',
        task: taskName(step.rule),
        kind: result.kind,
        split: isUnjudgedDeny(reason) ? 'infra' : 'policy',
        notes: notesOf(step).map((note) => note.kind).filter((kind): kind is string => typeof kind === 'string'),
        ms: ms(step.durationMs),
      }
    })
    // Probity's collector gives every entry with the same rule name the same calls, so they count once.
    const seen = new Set<unknown>()
    const calls = raw.flatMap((step, under) => {
      if (seen.has(step.rule)) return []
      seen.add(step.rule)
      return (Array.isArray(step.agentCalls) ? step.agentCalls : []).filter(isObject).map((call): CallIn => {
        const verdict = isObject(call.verdict) ? call.verdict : {}
        const meta = isObject(verdict.meta) ? verdict.meta : undefined
        const task = callTask(call)
        return {
          under,
          task: task === undefined ? undefined : taskName(task),
          ms: ms(call.durationMs),
          label: judgeLabel(meta),
          unavailable: verdict.kind === 'violation' && typeof verdict.reason === 'string' && isJudgeUnavailable(verdict.reason),
          fallback: Array.isArray(meta?.fallbackFrom) && meta.fallbackFrom.length > 0,
          deadlineLimited: meta?.deadlineLimited === true,
          concurrent: meta?.concurrent === true,
        }
      })
    })
    return { steps, calls }
  }

  /**
   * A decision line's `rules` as the same rules and judge calls. The line
   * kept a deny reason's class for its denying rule only (the last
   * violation or error, named by `by`), so another judged deny has no
   * split. Its names were checked when it was written, but the line may
   * not be Probity's, so each is checked again.
   */
  function fromRules(line: Json): HookIn {
    const rules = (Array.isArray(line.rules) ? line.rules : []).filter(isObject)
    let cause = -1
    for (let i = rules.length - 1; i >= 0 && cause < 0; i--) if (rules[i]!.kind === 'violation' || rules[i]!.kind === 'error') cause = i
    const classSplit: Split = line.class === 'policy' ? 'policy' : line.class === 'infra' || line.class === 'judge-unavailable' ? 'infra' : null
    const steps = rules.map((rule, i): StepIn => ({
      failed: rule.kind === 'error',
      task: lineTaskName(rule.rule),
      kind: rule.kind === 'pass' || rule.kind === 'violation' ? rule.kind : undefined,
      split: i === cause && typeof rule.rule === 'string' && rule.rule === line.by ? classSplit : null,
      notes: (Array.isArray(rule.notes) ? rule.notes : []).map((kind) => (typeof kind === 'string' ? kind : OTHER)),
      ms: lineMs(rule.ms),
    }))
    const calls = rules.flatMap((rule, under) =>
      (Array.isArray(rule.calls) ? rule.calls : []).filter(isObject).map((call): CallIn => ({
        under,
        task: call.task === undefined ? undefined : lineTaskName(call.task),
        ms: lineMs(call.ms),
        // A line writes no judge when the verdict named none; a Claude verdict from before Claude named itself is `claude`.
        label: call.judge === undefined ? (call.fallback !== undefined ? AFTER_FALLBACK : UNLABELLED) : typeof call.judge === 'string' ? labelOf(call.judge, call.model, call.effort) : labelOf('', undefined, undefined),
        unavailable: call.unavailable === true,
        fallback: typeof call.fallback === 'number' && call.fallback > 0,
        deadlineLimited: call.deadlineLimited === true,
        concurrent: call.together === true,
      })),
    )
    return { steps, calls }
  }

  /** What a call's record keeps of one decision line, each value checked and bounded. */
  function lineRecord(line: Json, at: number): LineRecord {
    const by = typeof line.by === 'string' && CHAIN.test(line.by) ? line.by : undefined
    const record: LineRecord = {
      at,
      harness: typeof line.harness === 'string' && NAME.test(line.harness) ? line.harness : OTHER,
      decision: DECISIONS.includes(line.decision as string) ? (line.decision as string) : OTHER,
    }
    if (by !== undefined) record.by = by
    if (line.class !== undefined) record.class = CLASSES.includes(line.class as string) ? (line.class as string) : OTHER
    if (by !== undefined && !STEP_PREFIX.test(by)) record.rule = by
    if (typeof line.reasonHash === 'string' && REASON_HASH.test(line.reasonHash)) record.reasonHash = line.reasonHash
    if (typeof line.session === 'string' && SESSION.test(line.session)) record.session = line.session
    if (typeof line.tool === 'string' && NAME.test(line.tool)) record.tool = line.tool
    if (isPath(line.file)) record.file = line.file
    if (Array.isArray(line.writes) && line.writes.length <= MAX_WRITES && line.writes.every(isPath)) record.writes = [...line.writes]
    return record
  }

  /** Fills the tables from one hook call; `denied` is null when the decision is settled later, from its decision line. */
  function addHookCall(at: number, hook: HookIn, denied: boolean | null) {
    totals.hookCalls++
    from = Math.min(from, at)
    to = Math.max(to, at)
    const week = weekRow(at)
    if (denied) totals.deniedHookCalls++

    const facts = readCalls(hook)
    for (const call of hook.calls) countCall(call, week)
    if (hook.calls.length) totals.judgedHookCalls++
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
        } else if (rule.split === 'infra') taskStats.infraDenies++
        else if (rule.split === 'policy') taskStats.policyDenies++
        else {
          taskStats.unsplitDenies++
          totals.unsplitDenies++
        }
      }
    }

    const times = facts.judgedTimes
    if (times.length < 2) return
    const group = facts.together ? (together ??= multi(true)) : (serial ??= multi(false))
    group.hookCalls++
    group.judgeMs += sum(times)
    group.longestMs += Math.max(...times)
    group.byJudges[times.length] = (group.byJudges[times.length] ?? 0) + 1
    if (facts.together) group.waitedMs! += sum(hook.steps.map((step) => step.ms))
  }

  const outside = (at: number) => (since !== undefined && at < since) || (until !== undefined && at >= until)

  /** A decision line: its call's rules go in the tables now, its decision once every line is read. */
  function addLine(line: Json, at: number) {
    totals.decisionLines++
    if (outside(at)) {
      totals.outsidePeriod++
      return
    }
    const shim = typeof line.by === 'string' && line.by.startsWith(SHIM_PREFIX)
    const id = line.id as string
    const lines = lineCalls.get(id) ?? lineCalls.set(id, {}).get(id)!
    if (shim ? lines.shim : lines.wrapper) {
      totals.duplicateLines++
      return
    }
    const bare = Array.isArray(line.missing) && line.missing.some((what) => what === 'trace' || what === 'decision-line')
    if (bare) totals.bareLines++
    if (line.truncated === true) totals.truncatedLines++
    if (shim) {
      lines.shim = lineRecord(line, at)
      return
    }
    lines.wrapper = lineRecord(line, at)
    addHookCall(at, bare ? { steps: [], calls: [] } : fromRules(line), null)
  }

  /** Each decision-log hook call, its lines merged. */
  function* calls(): Generator<DecisionCall> {
    for (const lines of lineCalls.values()) {
      const { line, decision, fromShim } = settle(lines)
      const { by: _by, ...kept } = line
      yield { ...kept, decision, fromShim, ...(fromShim && { class: lines.shim!.class }) }
    }
  }

  return {
    /** Adds one line of a log; a line that isn't a hook call is counted and skipped. */
    add(line: string): void {
      if (!line.trim()) return
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        totals.skippedLines++
        return
      }
      if (isObject(entry) && entry.v === 1 && typeof entry.id === 'string' && HOOK_ID.test(entry.id) && typeof entry.at === 'string' && typeof entry.decision === 'string') {
        const at = Date.parse(entry.at)
        // A line Probity writes is at most LINE_BYTES; a longer one was planted, and is not read.
        if (Number.isFinite(at) && line.length <= LINE_BYTES && Buffer.byteLength(line) <= LINE_BYTES) {
          addLine(entry, at)
          return
        }
      }
      if (isObject(entry) && typeof entry.v === 'number' && entry.v !== 1 && !('trace' in entry)) {
        totals.skippedLines++
        totals.otherVersionLines++
        return
      }
      const at = isObject(entry) && typeof entry.datetime === 'string' ? Date.parse(entry.datetime) : NaN
      if (!isObject(entry) || !Array.isArray(entry.trace) || !Number.isFinite(at)) {
        totals.skippedLines++
        // The Kiro shim's own log: one line per call, with an outcome and no trace.
        if (isObject(entry) && typeof entry.outcome === 'string' && !('trace' in entry)) totals.kiroShimLines++
        return
      }
      totals.debugEntries++
      if (outside(at)) {
        totals.outsidePeriod++
        return
      }
      let response = entry.response
      if (typeof response === 'string') {
        try {
          response = JSON.parse(response)
        } catch {}
      }
      const denied = isObject(response) && isObject(response.hookSpecificOutput) && response.hookSpecificOutput.permissionDecision === 'deny'
      addHookCall(at, fromTrace(entry.trace), denied)
    },

    /** Counts a file read; `skipped` counts one passed over unopened, and why. */
    file(skipped?: 'errors' | 'not-regular'): void {
      if (skipped === 'errors') totals.errorsFiles++
      else if (skipped === 'not-regular') totals.notRegularFiles++
      else totals.files++
    },

    calls,

    summary(): JudgeReport {
      // The decision log's calls are settled here, once every line is read, so the order of lines and files does not matter.
      let otherNames = totals.otherNames
      const show = (name: string, known?: readonly string[]) => {
        if (known ? known.includes(name) : NAME.test(name)) return name
        otherNames++
        return OTHER
      }
      let hookCalls = totals.hookCalls
      let deniedHookCalls = totals.deniedHookCalls
      let shimDecisions = 0
      let first = from
      let last = to
      const allWeeks = new Map(weeks)
      const harnesses: Record<string, number> = {}
      const decisions: Record<string, number> = {}
      const shimRows = new Map<string, ShimRow>()
      for (const lines of lineCalls.values()) {
        const { line, decision, fromShim, alone } = settle(lines)
        if (alone) {
          hookCalls++
          first = Math.min(first, line.at)
          last = Math.max(last, line.at)
          if (!allWeeks.has(isoWeek(line.at))) allWeeks.set(isoWeek(line.at), { week: isoWeek(line.at), judgeMs: 0, judgedEvaluations: 0, skips: 0, noJudgeDenies: 0 })
        }
        if (decision === 'deny') deniedHookCalls++
        const harness = show(line.harness)
        harnesses[harness] = (harnesses[harness] ?? 0) + 1
        const shown = show(decision, DECISIONS)
        decisions[shown] = (decisions[shown] ?? 0) + 1
        if (!fromShim) continue
        shimDecisions++
        const shim = lines.shim!
        const by = show(shim.by ?? '', SHIM_STEPS)
        const kind = shim.class === undefined ? null : show(shim.class, CLASSES)
        const each = row(shimRows, `${by}\n${shown}\n${kind}`, () => ({ by, decision: shown, class: kind, calls: 0, alone: 0 }))
        each.calls++
        if (alone) each.alone++
      }

      const taskRows = [...tasks.values()].sort((a, b) => b.judgeMs - a.judgeMs)
      const judgedOf = (task: TaskRow) => task.judgedPasses + task.policyDenies + task.infraDenies + task.unsplitDenies
      // A rule decided by a second question is judged with no call of its own task.
      const shown = taskRows.filter((task) => task.judgeCalls > 0 || task.skipped > 0 || judgedOf(task) > 0)
      const decided = (task: string) => {
        const each = tasks.get(task)
        return each ? each.skipped + judgedOf(each) : 0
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
        from: hookCalls ? new Date(first).toISOString() : null,
        to: hookCalls ? new Date(last).toISOString() : null,
        ...totals,
        hookCalls,
        deniedHookCalls,
        otherNames,
        shimDecisions,
        harnesses,
        decisions,
        shimCalls: [...shimRows.values()].sort((a, b) => b.calls - a.calls || a.by.localeCompare(b.by)),
        tasks: shown.map(({ times, ...task }) => {
          const judged = judgedOf(task)
          return { ...task, p50Ms: quantile(times, 0.5), p90Ms: quantile(times, 0.9), passRate: judged ? task.judgedPasses / judged : null }
        }),
        otherEvaluations: sum(unshown.filter((task) => !denyingTasks.has(task.task)).map((task) => task.evaluations)),
        noJudgeDenies: denying.map((task) => ({
          rule: task.task,
          evaluations: task.evaluations,
          denies: task.unjudgedDenies,
          perThousandHookCalls: (task.unjudgedDenies / hookCalls) * 1000,
        })),
        notes: [...notes.values()].map((note) => ({ ...note, share: decided(note.task) ? note.skipped / decided(note.task) : 0 })),
        declines: [...declines.values()].sort((a, b) => b.writes - a.writes),
        multiJudge: { serial, together },
        judges: [...judges.values()].sort((a, b) => b.judgeMs - a.judgeMs).map(({ times, ...judge }) => ({ ...judge, p50Ms: quantile(times, 0.5), p90Ms: quantile(times, 0.9) })),
        weeks: [...allWeeks.values()].sort((a, b) => a.week.localeCompare(b.week)).map((week) => ({ ...week, noJudgeDenies: weekNoJudgeDenies(week.week) })),
      }
    },
  }
}
