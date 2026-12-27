import { createHash } from 'node:crypto'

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

/**
 * One decision line (schema v1, issue #267) from one Probity `--debug`
 * entry and what `probity-claude` knows about the hook call. The entry
 * holds the whole tool input, the prompts and the reasons; the line
 * keeps only names of the forms the judge report prints, note kinds,
 * durations, verdict kinds and judge labels, and the deny reason as a
 * class, a hash and a length. A pure function: the caller passes the
 * id, the time and every other fact, and this reads no file, clock or
 * environment.
 */

/**
 * What the wrapper knows about a hook call; each value is already
 * checked by the caller, except `tree`, `file` and `writes`, which the
 * line checks itself (see `ordered`).
 */
export type LineFacts = {
  id: string
  at: string
  ms: number
  harness: string
  session?: string
  agent?: string
  tree?: string
  trees?: number
  tool: string
  file?: string
  writes?: string[]
  /** The Kiro shim's timings, checked by the line ({@link kiroPart}). */
  kiro?: KiroFacts
}

/** What the Kiro shim passes on: when each of its steps before Probity ended, in whole ms from the hook's start. */
export type KiroFacts = { stages?: Record<string, number> }

/** The most stages a line keeps, and the longest a stage may be from the hook's start. */
export const MAX_KIRO_STAGES = 16
export const MAX_KIRO_STAGE_MS = 3_600_000

/**
 * The longest line, newline included: `LINE_CAP` in
 * `scripts/decision-log.mjs`, which this module does not import so that
 * it stays a pure function in `rules/`.
 */
const LINE_BYTES = 4096

export type Decision = 'allow' | 'deny' | 'timeout' | 'error'
export type DenyClass = 'policy' | 'judge-unavailable' | 'infra' | 'rule-error' | 'config' | 'payload' | 'timeout'

/** An outcome with no trace: one the wrapper decides itself. */
export type Outcome = { decision: Decision; by: string; class: DenyClass; reason?: string }

/** `reasons`: how many characters of the deny reason to keep as text, 0 (the default) to 500. */
export type LineOptions = { reasons?: number }

export type JudgeCall = {
  judge?: string
  model?: string
  effort?: string
  task?: string
  kind: string
  ms: number
  unavailable?: true
  fallback?: number
  deadlineLimited?: true
  together?: true
}
export type RuleLine = { rule: string; kind: 'pass' | 'violation' | 'error'; ms: number; notes?: string[]; callMs?: number; calls?: JudgeCall[] }

export type DecisionLine = LineFacts & {
  v: 1
  decision: Decision
  by?: string
  class?: DenyClass
  reasonHash?: string
  reasonLen?: number
  reason?: string
  missing?: string[]
  rules?: RuleLine[]
  truncated?: true
}

/** The most reason text a line keeps. */
export const MAX_REASON_CHARS = 500

/** The most code points a line keeps of `file` or of one `writes` entry, the mark included. */
export const MAX_PATH_CHARS = 256

/**
 * What ends a cut path: one code point that reads as "cut short" in any
 * viewer and needs no JSON escape. A real path may hold it too, so a
 * line with a cut path also has `truncated: true`.
 */
export const CUT_MARK = '\u2026'

/**
 * `path` cut to at most {@link MAX_PATH_CHARS} code points, its first
 * ones followed by {@link CUT_MARK}, or unchanged when it fits. Counts
 * code points, so a surrogate pair is never split. Under
 * `PROBITY_DECISION_LOG_PATHS=hash` the writer hashes the path as cut,
 * so two long paths that share their first 255 code points hash alike.
 */
export function cutPath(path: string): string {
  let out = ''
  let count = 0
  for (const char of path) {
    if (++count > MAX_PATH_CHARS) return `${firstChars(out, MAX_PATH_CHARS - 1)}${CUT_MARK}`
    out += char
  }
  return path
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const wholeMs = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0)
const named = (value: unknown, form: RegExp) => (typeof value === 'string' && form.test(value) ? value : OTHER)

/** A note kind this package's rules write, or a Kotlin decline note with a known reason; anything else is `(other)`. */
function noteKind(kind: unknown): string {
  if (typeof kind !== 'string') return OTHER
  if (NOTE_KINDS.includes(kind)) return kind
  if (kind.startsWith(KOTLIN_FAST_PATH_DECLINED_NOTE)) {
    const reason = kind.slice(KOTLIN_FAST_PATH_DECLINED_NOTE.length)
    return (KOTLIN_FAST_PATH_DECLINE_REASONS as readonly string[]).includes(reason) ? kind : OTHER
  }
  return OTHER
}

/** One judge call as its label parts, kind and time. A Claude judge from before it named itself reports only `models`. */
function judgeCall(call: Json): JudgeCall {
  const verdict = isObject(call.verdict) ? call.verdict : {}
  const meta = isObject(verdict.meta) ? verdict.meta : {}
  const out: JudgeCall = { kind: verdict.kind === 'pass' || verdict.kind === 'violation' ? verdict.kind : OTHER, ms: wholeMs(call.durationMs) }
  const judge = typeof meta.judge === 'string' ? meta.judge : Array.isArray(meta.models) ? 'claude' : undefined
  const parts = { judge, model: meta.model, effort: meta.effort }
  const labelled: Partial<JudgeCall> = {}
  for (const [key, value] of Object.entries(parts)) if (value !== undefined) labelled[key as 'judge'] = named(value, PART)
  if (meta.task !== undefined) labelled.task = named(meta.task, NAME)
  const flags: Partial<JudgeCall> = {}
  if (verdict.kind === 'violation' && typeof verdict.reason === 'string' && isJudgeUnavailable(verdict.reason)) flags.unavailable = true
  if (Array.isArray(meta.fallbackFrom) && meta.fallbackFrom.length > 0) flags.fallback = meta.fallbackFrom.length
  if (meta.deadlineLimited === true) flags.deadlineLimited = true
  if (meta.concurrent === true) flags.together = true
  return { ...labelled, ...out, ...flags }
}

/**
 * Each rule the trace ran. Probity's collector gives every entry with
 * the same rule name the same calls, so they are kept on the first
 * only, as the judge report counts them.
 */
function ruleLines(steps: Json[]): RuleLine[] {
  const seen = new Set<unknown>()
  return steps.map((step) => {
    const failed = step.kind === 'rule-failed'
    const result = isObject(step.result) ? step.result : {}
    const kind = failed ? 'error' : result.kind === 'violation' ? 'violation' : 'pass'
    const line: RuleLine = { rule: named(step.rule, CHAIN), kind, ms: wholeMs(step.durationMs) }
    const notes = (Array.isArray(result.notes) ? result.notes : []).filter(isObject)
    if (notes.length > 0) line.notes = notes.map((note) => noteKind(note.kind))
    const early = notes.find((note) => note.kind === STARTED_EARLY_NOTE)
    if (early) line.callMs = wholeMs(early.callMs)
    const calls = !seen.has(step.rule) && Array.isArray(step.agentCalls) ? step.agentCalls.filter(isObject) : []
    seen.add(step.rule)
    if (calls.length > 0) line.calls = calls.map(judgeCall)
    return line
  })
}

/** The deny reason in Probity's response text, or null when it is not a deny. */
function denyReason(answer: unknown): string | null {
  let parsed = answer
  if (typeof answer === 'string') {
    try {
      parsed = JSON.parse(answer)
    } catch {
      return null
    }
  }
  const output = isObject(parsed) && isObject(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : null
  if (output?.permissionDecision !== 'deny') return null
  return typeof output.permissionDecisionReason === 'string' ? output.permissionDecisionReason : ''
}

/** The class of a reason that says only why a judge or rule denied: the report's predicates, then policy. */
function reasonClass(reason: string): DenyClass {
  if (isJudgeUnavailable(reason)) return 'judge-unavailable'
  if (isUnjudgedDeny(reason)) return 'infra'
  return 'policy'
}

/** The first `n` code points of `text`, so a surrogate pair is never split. */
function firstChars(text: string, n: number): string {
  let out = ''
  let count = 0
  for (const char of text) {
    if (count++ >= n) break
    out += char
  }
  return out
}

function codePoints(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count
}

/** The reason as a hash and a length, plus its first `options.reasons` characters when asked for. */
function reasonFields(reason: string, options: LineOptions): Pick<DecisionLine, 'reasonHash' | 'reasonLen' | 'reason'> {
  const keep = Math.min(Math.max(Math.floor(options.reasons ?? 0), 0), MAX_REASON_CHARS)
  const fields: Pick<DecisionLine, 'reasonHash' | 'reasonLen' | 'reason'> = {
    reasonHash: createHash('sha256').update(reason).digest('hex').slice(0, 12),
    reasonLen: codePoints(reason),
  }
  if (keep > 0) fields.reason = firstChars(reason, keep)
  return fields
}

/**
 * The `kiro` object as the line keeps it: at most
 * {@link MAX_KIRO_STAGES} stages, each named in the report's `NAME` form
 * with a whole number of milliseconds from 0 to
 * {@link MAX_KIRO_STAGE_MS}; anything else is dropped, since the names
 * are text from outside this process. Undefined when nothing is left.
 */
function kiroPart(kiro: unknown): KiroFacts | undefined {
  if (!isObject(kiro) || !isObject(kiro.stages)) return undefined
  const stages: Record<string, number> = {}
  let kept = 0
  for (const [name, ms] of Object.entries(kiro.stages)) {
    if (kept >= MAX_KIRO_STAGES) break
    if (!NAME.test(name) || typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > MAX_KIRO_STAGE_MS) continue
    stages[name] = ms
    kept++
  }
  return kept > 0 ? { stages } : undefined
}

/**
 * The line in schema order, with every empty key left out. `tree`,
 * `file` and `writes` are text the judged agent can choose (a worktree's
 * folder name, a tool's path), so the tree must pass the report's
 * `NAME` form and each path is cut ({@link cutPath}); a cut sets
 * `truncated`. `kiro` comes last and is the first thing a line over the
 * cap loses: it goes here, before the formatter cuts anything else.
 */
function ordered(facts: LineFacts, rest: Omit<DecisionLine, keyof LineFacts | 'v'>): DecisionLine {
  const { id, at, harness, session, agent, trees, tool, ms } = facts
  const tree = facts.tree === undefined ? undefined : named(facts.tree, NAME)
  const file = facts.file === undefined ? undefined : cutPath(facts.file)
  const writes = facts.writes?.map(cutPath)
  const kiro = kiroPart(facts.kiro)
  const cut = file !== facts.file || writes?.some((path, i) => path !== facts.writes![i])
  const { decision, by, class: kind, reasonHash, reasonLen, reason, missing, rules } = rest
  const line = { v: 1, id, at, harness, session, agent, tree, trees, tool, file, writes, decision, by, class: kind, reasonHash, reasonLen, reason, ms, missing, rules, kiro, truncated: cut ? true : undefined }
  for (const key of Object.keys(line) as (keyof typeof line)[]) {
    const value = line[key]
    if (value === undefined || (Array.isArray(value) && value.length === 0)) delete line[key]
  }
  if (line.kiro !== undefined && Buffer.byteLength(`${JSON.stringify(line)}\n`) > LINE_BYTES) {
    delete line.kiro
    line.truncated = true
  }
  return line as DecisionLine
}

/**
 * The line for a hook call whose answer Probity gave. `entry` is the
 * parsed `--debug` entry of the run that answered (`datetime`,
 * `request`, `response`, `trace`), and `answer` the response text the
 * host got, which the wrapper may have changed (a hint added, a deny
 * lifted for an install command), so the decision and the reason come
 * from it. An entry that is missing or has no trace still gives a line
 * with the answer, marked `missing: ['trace']`.
 */
export function decisionLine(entry: unknown, answer: string, facts: LineFacts, options: LineOptions = {}): DecisionLine {
  const reason = denyReason(answer)
  const decision: Decision = reason === null ? 'allow' : 'deny'
  const trace = isObject(entry) && Array.isArray(entry.trace) ? entry.trace.filter(isObject) : null
  const denied = reason === null ? {} : reasonFields(reason, options)
  if (trace === null) {
    const unprefixed = reason?.replace(/^Probity: /, '')
    return ordered(facts, { decision, ...(unprefixed !== undefined && { class: reasonClass(unprefixed) }), ...denied, missing: ['trace'] })
  }
  const steps = trace.filter((step) => step.kind === 'rule-evaluated' || step.kind === 'rule-failed')
  const rules = ruleLines(steps)
  if (reason === null) return ordered(facts, { decision, rules })
  // The engine stops at the first violation, but a trace of several actions can end on a pass.
  const last = [...steps].reverse().find((step) => step.kind === 'rule-failed' || (isObject(step.result) && step.result.kind === 'violation'))
  const lastResult = isObject(last?.result) ? last.result : {}
  let cause: Pick<DecisionLine, 'by' | 'class'>
  if (trace.some((step) => step.kind === 'parse-failed')) cause = { by: 'probity:payload', class: 'payload' }
  else if (trace.length === 0) cause = { by: 'probity:config', class: 'config' }
  else if (last?.kind === 'rule-failed') cause = { by: named(last.rule, CHAIN), class: 'rule-error' }
  else if (last && lastResult.kind === 'violation') {
    cause = { by: named(last.rule, CHAIN), class: reasonClass(typeof lastResult.reason === 'string' ? lastResult.reason : '') }
  } else cause = { class: reasonClass(reason.replace(/^Probity: /, '')) }
  return ordered(facts, { decision, ...cause, ...denied, rules })
}

/** The line for an outcome the wrapper decided itself, with no trace: a fixed `by` and `class`, and no rules. */
export function outcomeLine(facts: LineFacts, outcome: Outcome, options: LineOptions = {}): DecisionLine {
  const denied = typeof outcome.reason === 'string' ? reasonFields(outcome.reason, options) : {}
  return ordered(facts, { decision: outcome.decision, by: outcome.by, class: outcome.class, ...denied })
}
