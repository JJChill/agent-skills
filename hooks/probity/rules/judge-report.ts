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
/**
 * Hook calls a rule denied in one ISO week, by the denying rule's task,
 * split by the class the call ended with: `noJudge` (the rule asked no
 * judge), `policy` and `infra` (as the task table splits a judged deny),
 * `ruleError` (the rule failed), and `unsplit` (a decision line gave no
 * result for its denying rule, so the split is not known).
 */
export type DenialWeekRow = { week: string; task: string; denies: number; noJudge: number; policy: number; infra: number; ruleError: number; unsplit: number }
/** How a rule's denial is split in {@link DenialWeekRow}. */
export type DenialKind = 'noJudge' | 'policy' | 'infra' | 'ruleError' | 'unsplit'
/** Judged write calls, those a rule or a step denied, and those whose decision came from a Kiro shim line (never counted as denied). */
export type JudgedWriteRow = { judged: number; denied: number; shimDecided: number; rate: number | null }
/** Judged write calls where the task asked a judge, and those among them that this task denied. */
export type JudgedWriteTaskRow = { task: string; judged: number; denied: number; rate: number | null }
/** A task's denials that carry a session and a reason hash, the repeats among them, and the sessions with at least one repeat. */
export type RepeatRow = { task: string; denials: number; repeats: number; sessions: number }
/** What the next write to a file did after a task's denial of it; every denial counts once, in one outcome. */
export type NextWriteRow = { task: string; denials: number; allowedWriteTool: number; allowedShell: number; sameRule: number; otherRule: number; otherDecision: number; none: number }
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
  /** Members of a folder that could not be looked at or opened (gone, refused, or swapped for a link after the look). */
  unreadableFiles: number
  /** Files reached a second time (given twice, or also inside a folder given, or through a link), read once. */
  repeatedFiles: number
  debugEntries: number
  decisionLines: number
  /** Lines with a schema version other than 1, also counted in `skippedLines`. */
  otherVersionLines: number
  /** Decision lines dropped because a line of the same kind (wrapper or shim) with the same `id` was read first. */
  duplicateLines: number
  /** Hook calls whose decision came from a Kiro shim line: shim lines alone, and shim lines that overrule the wrapper's. */
  shimDecisions: number
  /** Shim lines of a step that writes after the wrapper (`timeout`, `error`, `run`) whose decision was neither `timeout` nor `error`, so they did not overrule the wrapper line beside them. */
  ignoredShimLines: number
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
  /** Hook calls from decision lines that ended in `timeout` or `error`: blocked with no rule's verdict, and not in `deniedHookCalls`. */
  blockedHookCalls: number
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
  /** Denials per rule per ISO week, from debug entries and decision lines alike, by week then task. */
  denialWeeks: DenialWeekRow[]
  /** Decision lines only: the denial rate per judged write, by kind of write and per task. */
  judgedWrites: { writeTool: JudgedWriteRow; shellCommand: JudgedWriteRow; total: JudgedWriteRow; tasks: JudgedWriteTaskRow[] }
  /** Decision lines only: repeat denials per session; `unplaced` counts denials with no session or no reason hash. */
  repeatDenials: { tasks: RepeatRow[]; unplaced: number }
  /** Decision lines only: what the next write to a denied file did; `unplaced` counts denials that name no file or have no session. */
  nextWrites: { tasks: NextWriteRow[]; unplaced: number }
}

/**
 * One hook call as the decision log tells it, after the lines with its
 * `id` are merged: what later figures need (denials per session and
 * file), kept in memory only and never printed. Every value is checked
 * and bounded when read, so a call costs at most a few kilobytes
 * whatever its lines held.
 *
 * `rule` is the rule name as the line's `by` has it, a wrapper chain
 * such as `kotlinFastPath(enforceTdd)`, while `judgedTasks` holds task
 * names, so joining the two needs `taskOf(rule)`. `calls()` yields only
 * the calls inside the period, so a figure that looks at the next call
 * after one near the period's end sees none, and it yields nothing for
 * debug entries.
 */
export type DecisionCall = {
  at: number
  harness: string
  decision: string
  /** The rule that denied: set only for a `deny` a rule decided, never for a step's or a shim line's decision. */
  rule?: string
  /** `taskOf(rule)` before the name check, set with `rule`: what "the same rule" compares, so two rules that both print as `(other)` stay apart. Never printed. */
  ruleTask?: string
  /** `taskOf(rule)` as printed (`(other)` when not of the allowed form), set with `rule`. */
  task?: string
  /** How the denial is split by class ({@link DenialKind}), set with `rule`. */
  denial?: DenialKind
  /** The class of the line that decided: the shim line's when its decision won. */
  class?: string
  /** The wrapper's deny reason hash, dropped when a shim line's decision won; a shim line alone keeps its own. */
  reasonHash?: string
  session?: string
  /** The sub-agent id, beside the root `session`. */
  agent?: string
  /** `main` or the worktree's folder name, which `file` and `writes` are relative to. */
  tree?: string
  tool?: string
  file?: string
  writes?: string[]
  /** Whether any rule of the call asked a judge; false for a shim line alone. */
  judged: boolean
  /** The tasks of the rules that asked a judge, each once, as printed names. */
  judgedTasks: string[]
  /** Whether the decision came from a line the Kiro shim wrote. */
  fromShim: boolean
}

const UNLABELLED = '(unlabelled)'
const AFTER_FALLBACK = '(after fallback)'
const DECLINE_REASONS: readonly string[] = KOTLIN_FAST_PATH_DECLINE_REASONS

/**
 * The longest line Probity writes, without its newline: `LINE_CAP` in
 * `scripts/decision-log.mjs` (4,096) counts the newline. A longer line
 * was not written by Probity.
 */
const LINE_BYTES = 4095
/**
 * How every line Probity writes begins: `decision-line.ts` builds the
 * line with `v` as its first key, the Node writer writes it with
 * `JSON.stringify`, and the Kiro shim's Python writer puts `v` first and
 * writes with no spaces. A longer line that begins so is skipped
 * unparsed.
 */
const LINE_START = '{"v":'
/** `toISOString()` as the writers write `at`, years 2000 to 2999. */
const LINE_AT = /^2\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
/** `PROBITY_HARNESS`'s form in `harnessOf`, `scripts/probity-claude.mjs` (not importable from here), copied. */
const HARNESS = /^[a-z][a-z0-9-]{0,31}$/
/** The longest duration a decision line may give; a longer one counts as 0, so a planted figure cannot swamp a total. */
export const MAX_LINE_MS = 3_600_000
const HOOK_ID = /^[0-9a-f]{16}$/
/** `SESSION_ID` in `scripts/probity-claude.mjs`, for `session` and `agent`. */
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
/** The tools whose `file` is a write: Claude Code's, which the Kiro shim's payloads use too. */
const WRITE_TOOLS: readonly string[] = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']
/** The tool whose `writes` lists the files a shell command writes (the shell-write screen's paths). */
const SHELL_TOOL = 'Bash'
/** What the wrapper writes for a path outside every tree: no file to follow. */
const OUTSIDE = '(outside)'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
/** A duration; a negative or non-finite one counts as 0. */
const ms = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
/** A duration from a decision line: as {@link ms}, and also 0 over {@link MAX_LINE_MS}. */
const lineMs = (value: unknown) => (ms(value) <= MAX_LINE_MS ? ms(value) : 0)
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const isPath = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_UNITS
/** Code-unit order, the same on every machine. */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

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
/** `cause`: the index of the step that denied, if the log names one (the last violation or error), else -1. */
type HookIn = { steps: StepIn[]; calls: CallIn[]; cause: number }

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

/** How the task table would count the denying rule: a failed rule, one that asked no judge, or a judged deny by its split. */
const denialKind = (rule: RuleFacts): DenialKind => (rule.failed ? 'ruleError' : !rule.judged ? 'noJudge' : (rule.split ?? 'unsplit'))

function countDenial(rows: Map<string, DenialWeekRow>, week: string, task: string, kind: DenialKind) {
  const key = `${week}\n${task}`
  const each = rows.get(key) ?? rows.set(key, { week, task, denies: 0, noJudge: 0, policy: 0, infra: 0, ruleError: 0, unsplit: 0 }).get(key)!
  each.denies++
  each[kind]++
}

/** What is kept of one decision line for its call's record; see {@link DecisionCall}. */
type LineRecord = Omit<DecisionCall, 'fromShim'> & { by?: string; bare?: true; cut?: true }
/**
 * The lines read for one `id`: the wrapper's and the shim's, the first
 * of each. A wrapper line outside the period leaves only the mark
 * `wrapperOutside`, so its shim line cannot pass for a call alone.
 */
type CallLines = { wrapper?: LineRecord; wrapperOutside?: true; shim?: LineRecord }
type Settled = { outside: true } | { outside: false; call: DecisionCall; alone: boolean; ignored: boolean; by?: string }

/**
 * The call one `id`'s lines make. It belongs to the period by its
 * wrapper line's time when there is one, else by its shim line's. With
 * a wrapper line, it has the wrapper's facts and decision, unless the
 * shim line is one of the steps that write after the wrapper may have
 * (`SHIM_WINS`) and says `timeout` or `error`, the only decisions those
 * steps write: then the host blocked the call, and the shim line's
 * decision and class win, and the wrapper's rule and reason hash go.
 * Such a step with any other decision is `ignored`.
 */
function settle({ wrapper, wrapperOutside, shim }: CallLines, outside: (at: number) => boolean): Settled {
  if (wrapperOutside) return { outside: true }
  const done = (line: LineRecord, fromShim: boolean, alone: boolean, ignored: boolean): Settled => {
    const { by, bare: _bare, cut: _cut, ...call } = line
    if (call.decision !== 'deny') {
      delete call.rule
      delete call.ruleTask
      delete call.task
      delete call.denial
    }
    return { outside: false, call: { ...call, fromShim }, alone, ignored, by: fromShim ? by : undefined }
  }
  if (!wrapper) return outside(shim!.at) ? { outside: true } : done(shim!, true, true, false)
  const late = shim !== undefined && shim.by !== undefined && SHIM_WINS.includes(shim.by)
  if (!late) return done(wrapper, false, false, false)
  if (shim.decision !== 'timeout' && shim.decision !== 'error') return done(wrapper, false, false, true)
  const { rule: _rule, ruleTask: _ruleTask, task: _task, denial: _denial, reasonHash: _hash, class: _class, ...kept } = wrapper
  return done({ ...kept, decision: shim.decision, ...(shim.class !== undefined && { class: shim.class }), by: shim.by }, true, false, false)
}

type WriteKind = 'tool' | 'shell'
type Outcome = Exclude<keyof NextWriteRow, 'task' | 'denials'>

/**
 * Whether a call is a write, and of which kind: a write tool with a
 * `file` (a read tool's `file` is no write), or a shell command whose
 * `writes` the shell-write screen found. A line keeps at most one
 * `file` and five `writes`, each at most 512 UTF-16 units
 * (`lineRecord`), so a call names at most six files.
 */
function writeKind(call: DecisionCall): WriteKind | null {
  if (call.tool === SHELL_TOOL) return call.writes !== undefined && call.writes.length > 0 ? 'shell' : null
  return call.tool !== undefined && WRITE_TOOLS.includes(call.tool) && call.file !== undefined ? 'tool' : null
}
/** The files a write of `kind` writes; a path outside every tree is no file to follow. */
const writtenFiles = (call: DecisionCall, kind: WriteKind) => (kind === 'shell' ? call.writes! : [call.file!]).filter((path) => path !== OUTSIDE)
/** The files a denial names: its `file` and each of its `writes`. */
const deniedFiles = (call: DecisionCall) => [...(call.file === undefined ? [] : [call.file]), ...(call.writes ?? [])].filter((path) => path !== OUTSIDE)

/** What the first later write to a denied file did; "the same rule" is the same task, however wrapped, as the rows are by task. */
function outcomeOf(after: DecisionCall, denial: DecisionCall): Outcome {
  if (after.decision === 'allow') return writeKind(after) === 'shell' ? 'allowedShell' : 'allowedWriteTool'
  // `rule` and `ruleTask` are kept only for a rule's deny.
  if (after.rule !== undefined) return after.ruleTask === denial.ruleTask ? 'sameRule' : 'otherRule'
  return 'otherDecision'
}

const rowOf = <T>(map: Map<string, T>, key: string, make: () => T) => map.get(key) ?? map.set(key, make()).get(key)!
const byCount = <T extends { task: string }>(count: (row: T) => number) => (a: T, b: T) => count(b) - count(a) || compare(a.task, b.task)
const withRate = <T extends { judged: number; denied: number }>(row: T) => ({ ...row, rate: row.judged ? row.denied / row.judged : null })

/**
 * The figures that need each call's session and files, from the
 * decision log's calls in time order (`all`), and the denials per week,
 * which add these calls' denials to `denialRows`, a debug log's. A
 * denial here is a call with a `rule`, which `settle` keeps only for a
 * rule's deny, never for a step's or a shim line's decision. Each map
 * holds at most a few entries per call, so memory follows the number of
 * calls, and the work is one pass each way, whatever the lines hold.
 */
function decisionFigures(all: DecisionCall[], denialRows: Map<string, DenialWeekRow>) {
  const weeks = new Map([...denialRows].map(([key, each]) => [key, { ...each }]))
  const empty = (): JudgedWriteRow => ({ judged: 0, denied: 0, shimDecided: 0, rate: null })
  const writes = { tool: empty(), shell: empty(), total: empty() }
  const writeTasks = new Map<string, JudgedWriteTaskRow>()
  const repeats = new Map<string, RepeatRow & { actors: Set<string> }>()
  const seen = new Set<string>()
  let unplacedRepeats = 0
  for (const call of all) {
    if (call.rule !== undefined) {
      const task = call.task ?? OTHER
      countDenial(weeks, isoWeek(call.at), task, call.denial ?? 'unsplit')
      if (call.session === undefined || call.reasonHash === undefined) unplacedRepeats++
      else {
        // One actor: a missing agent is the root conversation. The rule is its task, however wrapped.
        const actor = `${call.harness}\n${call.session}\n${call.agent ?? ''}`
        const key = `${actor}\n${call.ruleTask}\n${call.reasonHash}`
        const each = rowOf(repeats, task, () => ({ task, denials: 0, repeats: 0, sessions: 0, actors: new Set<string>() }))
        each.denials++
        if (seen.has(key)) {
          each.repeats++
          each.actors.add(actor)
        } else seen.add(key)
      }
    }
    const kind = writeKind(call)
    if (kind === null || !call.judged) continue
    const denied = call.decision === 'deny' && !call.fromShim
    for (const each of [writes[kind], writes.total]) {
      each.judged++
      if (denied) each.denied++
      if (call.fromShim) each.shimDecided++
    }
    for (const task of call.judgedTasks) {
      const each = rowOf(writeTasks, task, () => ({ task, judged: 0, denied: 0, rate: null }))
      each.judged++
      if (denied && call.task === task) each.denied++
    }
  }

  // From the last call back, so each file's entry holds the earliest write after the call being looked at.
  const later = new Map<string, Map<string, number>>()
  const next = new Map<string, NextWriteRow>()
  let unplacedNext = 0
  for (let i = all.length - 1; i >= 0; i--) {
    const call = all[i]!
    // The root session and the tree, any agent: a sub-agent's write follows its root's denial.
    const place = call.session === undefined ? undefined : `${call.harness}\n${call.session}\n${call.tree ?? ''}`
    if (call.rule !== undefined) {
      const files = deniedFiles(call)
      if (place === undefined || files.length === 0) unplacedNext++
      else {
        const known = later.get(place)
        let first = Infinity
        for (const file of files) first = Math.min(first, known?.get(file) ?? Infinity)
        const task = call.task ?? OTHER
        const each = rowOf(next, task, () => ({ task, denials: 0, allowedWriteTool: 0, allowedShell: 0, sameRule: 0, otherRule: 0, otherDecision: 0, none: 0 }))
        each.denials++
        each[first === Infinity ? 'none' : outcomeOf(all[first]!, call)]++
      }
    }
    const kind = writeKind(call)
    if (place === undefined || kind === null) continue
    const files = rowOf(later, place, () => new Map<string, number>())
    for (const file of writtenFiles(call, kind)) files.set(file, i)
  }

  return {
    denialWeeks: [...weeks.values()].sort((a, b) => compare(a.week, b.week) || compare(a.task, b.task)),
    judgedWrites: {
      writeTool: withRate(writes.tool),
      shellCommand: withRate(writes.shell),
      total: withRate(writes.total),
      tasks: [...writeTasks.values()].map(withRate).sort(byCount((each) => each.judged)),
    },
    repeatDenials: { tasks: [...repeats.values()].map(({ actors, ...each }) => ({ ...each, sessions: actors.size })).sort(byCount((each) => each.denials)), unplaced: unplacedRepeats },
    nextWrites: { tasks: [...next.values()].sort(byCount((each) => each.denials)), unplaced: unplacedNext },
  }
}

/**
 * `decisionLogOnly`: every file read is a decision log, which holds no
 * debug entry, so any line over the cap is skipped unparsed, whatever
 * it begins with. Without it, only a long line that begins like a
 * decision line is; a debug entry may be any size.
 */
export function judgeReport({ since, until, decisionLogOnly = false }: { since?: number; until?: number; decisionLogOnly?: boolean } = {}) {
  let from = Infinity
  let to = -Infinity
  const totals = {
    hookCalls: 0, skippedLines: 0, kiroShimLines: 0, outsidePeriod: 0, otherNames: 0,
    files: 0, errorsFiles: 0, notRegularFiles: 0, unreadableFiles: 0, repeatedFiles: 0, debugEntries: 0, decisionLines: 0, otherVersionLines: 0, duplicateLines: 0, bareLines: 0, truncatedLines: 0, unsplitDenies: 0,
    judgedHookCalls: 0, judgeCalls: 0, judgeMs: 0, deniedHookCalls: 0, taggedTogether: 0, untaggedTogether: 0, unreachedCalls: 0,
  }
  const tasks = new Map<string, TaskRow & { times: number[] }>()
  const notes = new Map<string, NoteRow>()
  const declines = new Map<string, DeclineRow>()
  const judges = new Map<string, Omit<JudgeRow, 'p50Ms' | 'p90Ms'> & { times: number[] }>()
  const weeks = new Map<string, WeekRow>()
  /** Denies with no judge call, per week and task: the week's column counts only the tasks the summary leaves out of `tasks`. */
  const weekDenies = new Map<string, Map<string, number>>()
  /** Denials per week and task from debug entries; a decision line's are added when the summary settles its call. */
  const denialRows = new Map<string, DenialWeekRow>()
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
    // As `decision-line.ts` names the rule that denied: the last that failed or found a violation, unless the payload failed to parse.
    let cause = -1
    if (!trace.some((step) => isObject(step) && step.kind === 'parse-failed')) {
      for (let i = steps.length - 1; i >= 0 && cause < 0; i--) if (steps[i]!.failed || steps[i]!.kind === 'violation') cause = i
    }
    return { steps, calls, cause }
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
    // The rule `by` names, when the line still holds its result.
    if (cause >= 0 && !(typeof rules[cause]!.rule === 'string' && rules[cause]!.rule === line.by)) cause = -1
    const classSplit: Split = line.class === 'policy' ? 'policy' : line.class === 'infra' || line.class === 'judge-unavailable' ? 'infra' : null
    const steps = rules.map((rule, i): StepIn => ({
      failed: rule.kind === 'error',
      task: lineTaskName(rule.rule),
      kind: rule.kind === 'pass' || rule.kind === 'violation' ? rule.kind : undefined,
      split: i === cause ? classSplit : null,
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
    return { steps, calls, cause }
  }

  /** What a call's record keeps of one decision line, each value checked and bounded. */
  function lineRecord(line: Json, at: number): LineRecord {
    const by = typeof line.by === 'string' && CHAIN.test(line.by) ? line.by : undefined
    const record: LineRecord = {
      at,
      harness: typeof line.harness === 'string' && HARNESS.test(line.harness) ? line.harness : OTHER,
      decision: DECISIONS.includes(line.decision as string) ? (line.decision as string) : OTHER,
      judged: false,
      judgedTasks: [],
    }
    if (by !== undefined) record.by = by
    if (line.class !== undefined) record.class = CLASSES.includes(line.class as string) ? (line.class as string) : OTHER
    if (by !== undefined && !STEP_PREFIX.test(by)) {
      record.rule = by
      record.ruleTask = taskOf(by)
    }
    if (typeof line.reasonHash === 'string' && REASON_HASH.test(line.reasonHash)) record.reasonHash = line.reasonHash
    if (typeof line.session === 'string' && SESSION.test(line.session)) record.session = line.session
    if (typeof line.agent === 'string' && SESSION.test(line.agent)) record.agent = line.agent
    // `decision-line.ts` writes a tree in the `NAME` form, else `(other)`.
    if (typeof line.tree === 'string' && NAME.test(line.tree)) record.tree = line.tree
    if (typeof line.tool === 'string' && NAME.test(line.tool)) record.tool = line.tool
    if (isPath(line.file)) record.file = line.file
    if (Array.isArray(line.writes) && line.writes.length <= MAX_WRITES && line.writes.every(isPath)) record.writes = [...line.writes]
    if (Array.isArray(line.missing) && line.missing.some((what) => what === 'trace' || what === 'decision-line')) record.bare = true
    if (line.truncated === true) record.cut = true
    return record
  }

  /**
   * Fills the tables from one hook call; `denied` is null when the
   * decision is settled later, from its decision line. Returns the tasks
   * of the rules that asked a judge, and the denying rule's task and
   * split when the log names that rule: a debug entry's denial is
   * counted here, a decision line's once its decision is settled.
   */
  function addHookCall(at: number, hook: HookIn, denied: boolean | null): { judgedTasks: string[]; denial?: { task: string; kind: DenialKind } } {
    totals.hookCalls++
    from = Math.min(from, at)
    to = Math.max(to, at)
    const week = weekRow(at)
    if (denied) totals.deniedHookCalls++

    const facts = readCalls(hook)
    const causeFacts = hook.cause >= 0 ? facts.rules[hook.cause] : undefined
    const denial = causeFacts && { task: causeFacts.task, kind: denialKind(causeFacts) }
    if (denied && denial) countDenial(denialRows, week.week, denial.task, denial.kind)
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
        // Each kind is mapped to what it prints as first, so two unknown kinds on one rule count one `(other)`.
        const printed = new Set<string>()
        for (const kind of new Set(kinds)) {
          printed.add(
            kind.startsWith(KOTLIN_FAST_PATH_DECLINED_NOTE)
              ? `decline\n${printable(kind.slice(KOTLIN_FAST_PATH_DECLINED_NOTE.length), DECLINE_REASONS)}`
              : `note\n${printable(kind, NOTE_KINDS)}`,
          )
        }
        for (const each of printed) {
          const [what, name] = each.split('\n') as [string, string]
          if (what === 'decline') {
            const decline = row(declines, name, () => ({ reason: name, writes: 0, judgeMs: 0 }))
            decline.writes++
            decline.judgeMs += rule.ms
            continue
          }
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

    const judgedTasks = [...new Set(facts.rules.filter((rule) => rule.judged).map((rule) => rule.task))]
    const result = { judgedTasks, ...(denial && { denial }) }
    const times = facts.judgedTimes
    if (times.length < 2) return result
    const group = facts.together ? (together ??= multi(true)) : (serial ??= multi(false))
    group.hookCalls++
    group.judgeMs += sum(times)
    group.longestMs += Math.max(...times)
    group.byJudges[times.length] = (group.byJudges[times.length] ?? 0) + 1
    if (facts.together) group.waitedMs! += sum(hook.steps.map((step) => step.ms))
    return result
  }

  const outside = (at: number) => (since !== undefined && at < since) || (until !== undefined && at >= until)

  /**
   * A decision line. A wrapper line's rules go in the tables now, or,
   * outside the period, leave only a mark on its id. A shim line is kept
   * whatever its time, since its call belongs to the period by its
   * wrapper line's time. Decisions are settled once every line is read.
   */
  function addLine(line: Json, at: number) {
    totals.decisionLines++
    const shim = typeof line.by === 'string' && line.by.startsWith(SHIM_PREFIX)
    const id = line.id as string
    const lines = lineCalls.get(id) ?? lineCalls.set(id, {}).get(id)!
    if (shim ? lines.shim : lines.wrapper || lines.wrapperOutside) {
      totals.duplicateLines++
      return
    }
    if (shim) {
      lines.shim = lineRecord(line, at)
      return
    }
    if (outside(at)) {
      lines.wrapperOutside = true
      return
    }
    const record = lineRecord(line, at)
    if (record.bare) totals.bareLines++
    if (record.cut) totals.truncatedLines++
    lines.wrapper = record
    const { judgedTasks, denial } = addHookCall(at, record.bare ? { steps: [], calls: [], cause: -1 } : fromRules(line), null)
    if (judgedTasks.length) Object.assign(record, { judged: true, judgedTasks })
    // The denying rule's task: from its result in the line, else from `by` alone, whose split is then not known.
    if (record.rule !== undefined && record.decision === 'deny') {
      Object.assign(record, denial ? { task: denial.task, denial: denial.kind } : { task: lineTaskName(record.rule), denial: 'unsplit' })
    }
  }

  /** Each decision-log hook call in the period, its lines merged, in time order and, at one time, by id. */
  function* calls(): Generator<DecisionCall> {
    const settled: { id: string; call: DecisionCall }[] = []
    for (const [id, lines] of lineCalls) {
      const each = settle(lines, outside)
      if (!each.outside) settled.push({ id, call: each.call })
    }
    settled.sort((a, b) => a.call.at - b.call.at || compare(a.id, b.id))
    for (const { call } of settled) yield call
  }

  return {
    /** Adds one line of a log; a line that isn't a hook call is counted and skipped. */
    add(line: string): void {
      if (!line.trim()) return
      // Probity writes no longer line, so a long one that begins like a decision line was planted: it is not even parsed.
      if ((decisionLogOnly || line.startsWith(LINE_START)) && (line.length > LINE_BYTES || Buffer.byteLength(line) > LINE_BYTES)) {
        totals.skippedLines++
        return
      }
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        totals.skippedLines++
        return
      }
      const hookId = isObject(entry) && typeof entry.id === 'string' && HOOK_ID.test(entry.id)
      if (hookId && isObject(entry) && entry.v === 1 && typeof entry.at === 'string' && LINE_AT.test(entry.at) && typeof entry.decision === 'string') {
        const at = Date.parse(entry.at)
        // A line Probity writes is at most LINE_BYTES; the time must read back as written, so 2026-02-30 is refused.
        if (Number.isFinite(at) && new Date(at).toISOString() === entry.at && line.length <= LINE_BYTES && Buffer.byteLength(line) <= LINE_BYTES) {
          addLine(entry, at)
          return
        }
      }
      if (hookId && isObject(entry) && typeof entry.v === 'number' && entry.v !== 1) {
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

    /** Counts a file read; `skipped` counts one passed over, and why. */
    file(skipped?: 'errors' | 'not-regular' | 'unreadable' | 'repeated'): void {
      if (skipped === 'errors') totals.errorsFiles++
      else if (skipped === 'not-regular') totals.notRegularFiles++
      else if (skipped === 'unreadable') totals.unreadableFiles++
      else if (skipped === 'repeated') totals.repeatedFiles++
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
      let blockedHookCalls = 0
      let outsidePeriod = totals.outsidePeriod
      let { bareLines, truncatedLines } = totals
      let shimDecisions = 0
      let ignoredShimLines = 0
      let first = from
      let last = to
      const allWeeks = new Map(weeks)
      // Maps, not plain objects: a name such as `constructor` is a key like any other.
      const harnesses = new Map<string, number>()
      const decisions = new Map<string, number>()
      const shimRows = new Map<string, ShimRow>()
      for (const lines of lineCalls.values()) {
        const settled = settle(lines, outside)
        if (settled.outside) {
          outsidePeriod++
          continue
        }
        const { call, alone, ignored, by: shimBy } = settled
        if (ignored) ignoredShimLines++
        if (lines.shim?.bare) bareLines++
        if (lines.shim?.cut) truncatedLines++
        if (alone) {
          hookCalls++
          first = Math.min(first, call.at)
          last = Math.max(last, call.at)
          if (!allWeeks.has(isoWeek(call.at))) allWeeks.set(isoWeek(call.at), { week: isoWeek(call.at), judgeMs: 0, judgedEvaluations: 0, skips: 0, noJudgeDenies: 0 })
        }
        if (call.decision === 'deny') deniedHookCalls++
        if (call.decision === 'timeout' || call.decision === 'error') blockedHookCalls++
        const harness = show(call.harness, undefined)
        harnesses.set(harness, (harnesses.get(harness) ?? 0) + 1)
        const shown = show(call.decision, DECISIONS)
        decisions.set(shown, (decisions.get(shown) ?? 0) + 1)
        if (!call.fromShim) continue
        shimDecisions++
        const by = show(shimBy ?? '', SHIM_STEPS)
        const kind = call.class === undefined ? null : show(call.class, CLASSES)
        const each = row(shimRows, `${by}\n${shown}\n${kind}`, () => ({ by, decision: shown, class: kind, calls: 0, alone: 0 }))
        each.calls++
        if (alone) each.alone++
      }
      const sorted = (counts: Map<string, number>) => Object.fromEntries([...counts].sort(([a], [b]) => compare(a, b)))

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
        blockedHookCalls,
        outsidePeriod,
        bareLines,
        truncatedLines,
        otherNames,
        shimDecisions,
        ignoredShimLines,
        harnesses: sorted(harnesses),
        decisions: sorted(decisions),
        shimCalls: [...shimRows.values()].sort((a, b) => b.calls - a.calls || compare(a.by, b.by) || compare(a.decision, b.decision) || compare(a.class ?? '', b.class ?? '')),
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
        ...decisionFigures([...calls()], denialRows),
      }
    },
  }
}
