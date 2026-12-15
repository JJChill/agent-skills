// probity-judge-report reads the debug log Probity's engine and agent-call
// collector write. These tests build that log with the real engine,
// collector and concurrentJudges wrapper, so a change in where Probity
// files a judge call shows up here, not in a project's figures.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import type { Action, Agent, Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { CONCURRENT_JUDGE_TASKS, STARTED_EARLY_NOTE, concurrentJudges } from './concurrent-judges.ts'
import { EXTRACTION_UNDER_GREEN_TASK } from './gates.ts'
import { decisionLine, type LineFacts } from './decision-line.ts'
import { NOTE_KINDS, judgeReport, type JudgeReport } from './judge-report.ts'
import { withJudgeTask, withJudgeTasks } from './judge-task.ts'
import { claudeJudge, judgeChain, kiroJudge, type KiroRun } from './kiro-judge.ts'
import { anchorEntries } from './scoping.ts'
import { judgeReportLines } from '../scripts/judge-format.ts'
import { formatDecisionLine } from '../scripts/decision-log.mjs'
import { withHashedPaths } from '../scripts/decision-log-writer.mjs'

const base = pathToFileURL(createRequire(import.meta.url).resolve('@nizos/probity'))
type EvaluateHooks = unknown
const { evaluate } = (await import(new URL('./engine.js', base).href)) as {
  evaluate: (action: Action, entries: readonly RuleEntry[], ctx?: RuleContext, hooks?: EvaluateHooks) => Promise<{ trace: unknown[] }>
}
const { createAgentCallCollector } = (await import(new URL('./agent-call-collector.js', base).href)) as {
  createAgentCallCollector: (agent: Agent) => { agent: Agent; hooks: EvaluateHooks; enrichTrace: (trace: unknown[]) => unknown[] }
}

const ROOT = '/repo'
const WRITE: Action = { kind: 'write', path: `${ROOT}/src/Main.kt`, content: 'x' }
const T = 'enforceTdd'
const A = 'enforceAcceptanceLanguage'
const F = 'enforceScenarioFidelity'
const P = 'enforcePortsBoundary'
const EXTRACTION = EXTRACTION_UNDER_GREEN_TASK

// The fake judges wait on a clock of the test's own, and the engine reads
// it as `performance.now` while a trace is made, so every duration in a
// trace is exactly what its case says, however busy the machine (#308).
// The clock moves only once every call that can run is waiting on it: past
// the judges' first use (below), nothing in a trace waits on I/O or a timer.
let clock = 0
const sleepers: { at: number; wake: () => void }[] = []
let moving = false
const sleep = (ms: number) =>
  new Promise<void>((wake) => {
    sleepers.push({ at: clock + ms, wake })
    if (!moving) {
      moving = true
      setImmediate(advance)
    }
  })
function advance() {
  // Stable: calls due at one time wake in the order they began to wait.
  sleepers.sort((a, b) => a.at - b.at)
  const next = sleepers.shift()!
  clock = next.at
  next.wake()
  if (sleepers.length > 0) setImmediate(advance)
  else moving = false
}
async function onTestClock<T>(body: () => Promise<T>): Promise<T> {
  const real = Object.getOwnPropertyDescriptor(performance, 'now')
  performance.now = () => clock
  try {
    return await body()
  } finally {
    if (real) Object.defineProperty(performance, 'now', real)
    else delete (performance as { now?: unknown }).now
  }
}

// Every judge here reads its prompt as `<judge> <ms> <pass|deny>`, waits that long and answers.
const answer = (prompt: string) => {
  const [, ms, kind] = prompt.split(' ')
  return { ms: Number(ms), verdict: kind === 'deny' ? { kind: 'violation', reason: 'Adds two tests.' } : { kind: 'pass', reason: 'ok' } }
}
const kiroRun = (down = false): KiroRun => async (_command, _args, { input }) => {
  const { ms, verdict } = answer(input)
  await sleep(ms)
  return down ? { exitCode: 1, stdout: '', stderr: 'down', timedOut: false } : { exitCode: 0, stdout: JSON.stringify(verdict), stderr: '', timedOut: false }
}
const sdkQuery = ({ prompt }: { prompt: string }) =>
  (async function* () {
    const { ms, verdict } = answer(prompt)
    await sleep(ms)
    yield { type: 'result', subtype: 'success', result: JSON.stringify(verdict), modelUsage: { 'some-model': { inputTokens: 1 } } }
  })()
const dir = mkdtempSync(join(tmpdir(), 'judge-report-trace-'))
const claude = () => claudeJudge({ query: sdkQuery as never, executable: 'bundled' })
// A project's own judge, which sets no meta.
const custom: Agent = {
  reason: async (prompt) => {
    const { ms, verdict } = answer(prompt)
    await sleep(ms)
    return verdict as never
  },
}
const JUDGES: Record<string, Agent> = {
  kiro: kiroJudge({ run: kiroRun(), cwd: dir }),
  claude: claude(),
  fallback: judgeChain([kiroJudge({ run: kiroRun(true), cwd: dir }), claude()], { stateFile: false }),
  unavailable: claudeJudge({ executable: 'installed', query: sdkQuery as never }),
  custom,
  fallbackCustom: judgeChain([kiroJudge({ run: kiroRun(true), cwd: dir }), { name: 'mine', reason: custom.reason }], { stateFile: false }),
}
const judges: Agent = { reason: (prompt) => JUDGES[prompt.split(' ')[0]!]!.reason(prompt) }
// First use loads Probity's Claude judge from disk; done here, so no trace waits on that load.
for (const name of ['claude', 'fallback']) await JUDGES[name]!.reason(`${name} 0 pass`)

/**
 * `second`: the rule first asks that question under its own task, as the extraction check does, and decides on its answer;
 * with `secondMs`, that question takes that long, finds nothing, and the rule goes on to ask its own judge.
 * `parallel`: the rule asks its judge that many times at once.
 */
type Spec = { task: string; judge?: string; ms?: number; deny?: boolean; retries?: number; skip?: string; deterministicDeny?: boolean; second?: string; secondMs?: number; parallel?: number }
function asRule(spec: Spec): Rule {
  const rule: Rule = async (_action, ctx) => {
    if (spec.skip) return { kind: 'pass', notes: [{ kind: spec.skip }] }
    if (spec.deterministicDeny) return { kind: 'violation', reason: 'Adds two tests.' }
    if (spec.ms === undefined) return { kind: 'pass' }
    const ask = () => ctx!.agent!.reason(`${spec.judge ?? 'kiro'} ${spec.ms} ${spec.deny ? 'deny' : 'pass'}`)
    if (spec.second && spec.secondMs !== undefined) {
      await withJudgeTask(spec.second, () => ctx!.agent!.reason(`${spec.judge ?? 'kiro'} ${spec.secondMs} pass`))
    } else if (spec.second) {
      const second = await withJudgeTask(spec.second, ask)
      return (second.kind === 'pass' ? { kind: 'pass', notes: [{ kind: 'extraction-under-green' }] } : { kind: 'violation', reason: second.reason }) as RuleResult
    }
    let verdict
    if (spec.parallel) verdict = (await Promise.all(Array.from({ length: spec.parallel }, ask)))[0]
    else for (let i = 0; i <= (spec.retries ?? 0); i++) verdict = await ask()
    return (verdict!.kind === 'violation' ? { kind: 'violation', reason: verdict!.reason } : { kind: 'pass' }) as RuleResult
  }
  Object.defineProperty(rule, 'name', { value: spec.task })
  return rule
}

type Call = { durationMs: number; verdict: { kind: string; meta?: Record<string, unknown> } }
type Step = { rule: string; result: RuleResult & { notes?: { kind: string }[] }; durationMs: number; agentCalls?: Call[] }

/** The trace Probity's `--debug` log holds for one write, from the real engine; made once per case, so both modes read the same trace. */
const traces = new Map<string, Promise<Step[]>>()
function traceOf(specs: Spec[], together: boolean, options: { tasks?: readonly string[]; limit?: number } = {}): Promise<Step[]> {
  const key = JSON.stringify([specs, together, options])
  return traces.get(key) ?? traces.set(key, engineTrace(specs, together, options)).get(key)!
}
async function engineTrace(specs: Spec[], together: boolean, { tasks = CONCURRENT_JUDGE_TASKS, limit }: { tasks?: readonly string[]; limit?: number } = {}): Promise<Step[]> {
  const collector = createAgentCallCollector(judges)
  const labelled = withJudgeTasks(specs.map((spec) => ({ files: ['src/**'], rules: [asRule(spec)] })))
  const entries = together ? concurrentJudges(labelled, { tasks, root: ROOT, ...(limit && { limit }) }) : labelled
  const out = await onTestClock(() => evaluate(WRITE, anchorEntries(entries, ROOT), { agent: collector.agent } as RuleContext, collector.hooks))
  return collector.enrichTrace(out.trace) as Step[]
}

/**
 * Every case that sums traces runs twice (#267): from the debug entries,
 * and from the decision lines `decision-line.ts` makes of the same
 * entries. A line keeps whole milliseconds, so in the second run the
 * summary must equal the one from the same entries with each duration
 * rounded as the line rounds it, except for the source counts
 * ({@link SOURCE_KEYS}). The cases where a line carries less than its
 * entry are tested on their own below.
 */
type Mode = 'debug' | 'decision'
const MODES: Mode[] = ['debug', 'decision']
type Entry = { datetime: string; request: object; response: unknown; trace: unknown[] }
const DAY = '2026-01-05T10:00:00Z'
let nextId = 0
const lineFacts = (at: string): LineFacts => ({ id: (nextId++).toString(16).padStart(16, '0'), at: new Date(at).toISOString(), ms: 1, harness: 'claude-code', tool: 'Write' })
const entryOf = (trace: unknown[], datetime = DAY, response: unknown = {}): Entry => ({ datetime, request: {}, response, trace })
/** What Probity answers for `trace`: a deny with the reason of its first violation, or an allow. */
function responseFor(trace: unknown[]): unknown {
  const violation = trace.find((step) => (step as { result?: { kind?: string } }).result?.kind === 'violation') as { result: { reason?: string } } | undefined
  if (!violation) return {}
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Probity: ${violation.result.reason ?? ''}` } }
}
/** The decision line the wrapper writes for `entry`, as it would reach the log. */
const lineOf = (entry: Entry, facts = lineFacts(entry.datetime)) =>
  formatDecisionLine(decisionLine(entry, typeof entry.response === 'string' ? entry.response : JSON.stringify(entry.response), facts))!.trimEnd()
const wholeMs = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0)
/** `entry` with every duration rounded as a decision line rounds it. */
function rounded(entry: Entry): Entry {
  const round = (each: unknown) => {
    if (typeof each !== 'object' || each === null || Array.isArray(each)) return each
    const step = { ...(each as Record<string, unknown>) }
    if ('durationMs' in step) step.durationMs = wholeMs(step.durationMs)
    if (Array.isArray(step.agentCalls)) step.agentCalls = step.agentCalls.map(round)
    return step
  }
  return { ...entry, trace: entry.trace.map(round) }
}
/** The counts that say what was read, and the figures only decision lines give, which differ between the two runs by design. */
const SOURCE_KEYS = ['debugEntries', 'decisionLines', 'harnesses', 'decisions', 'judgedWrites', 'repeatDenials', 'nextWrites'] as const
const comparable = (summary: JudgeReport) => {
  const copy: Record<string, unknown> = { ...summary }
  for (const key of SOURCE_KEYS) delete copy[key]
  return copy
}
function summaryIn(mode: Mode, entries: Entry[]) {
  const report = judgeReport()
  for (const entry of entries) report.add(mode === 'debug' ? JSON.stringify(entry) : lineOf(entry))
  return report.summary()
}
type SummaryOf = ((...traces: unknown[][]) => JudgeReport) & {
  /** The summary in this mode with no check against the other: for the cases where a line carries less. */
  entries: (entries: Entry[]) => JudgeReport
}
function summaries(mode: Mode): SummaryOf {
  const entries = (list: Entry[]) => summaryIn(mode, list)
  const of = (...traces: unknown[][]) => {
    const list = traces.map((trace) => entryOf(trace, DAY, responseFor(trace)))
    const summary = entries(list)
    if (mode === 'decision') assert.deepEqual(comparable(summary), comparable(summaryIn('debug', list.map(rounded))), 'the decision lines sum as their rounded debug entries do')
    return summary
  }
  return Object.assign(of, { entries })
}
let summaryOf = summaries('debug')
/** Registers `fn` once per mode, with `summaryOf` reading that mode. */
function both(name: string, fn: (mode: Mode) => unknown) {
  for (const mode of MODES) {
    test(`${name} (from ${mode === 'debug' ? 'debug entries' : 'decision lines'})`, async () => {
      summaryOf = summaries(mode)
      try {
        await fn(mode)
      } finally {
        summaryOf = summaries('debug')
      }
    })
  }
}
const exact = (actual: number, expected: number, what: string) => assert.equal(actual, expected, `${what}: ${actual}, not ${expected}`)
const taskRow = (summary: JudgeReport, task: string) => summary.tasks.find((row) => row.task === task)

test('every verdict in the debug trace names its judge and the task that asked, with the option off and on', async () => {
  const saved = { PATH: process.env.PATH, CLAUDE_CODE_EXECPATH: process.env.CLAUDE_CODE_EXECPATH }
  process.env.PATH = ''
  delete process.env.CLAUDE_CODE_EXECPATH
  try {
    for (const together of [false, true]) {
      // The first rule takes longest, so with the option on the others' calls end while the engine waits for it.
      const trace = await traceOf([
        { task: T, judge: 'kiro', ms: 250 },
        { task: A, judge: 'claude', ms: 50 },
        { task: F, judge: 'fallback', ms: 50 },
        { task: P, judge: 'unavailable', ms: 0 },
      ], together)
      const calls = trace.flatMap((step) => (step.agentCalls ?? []).map((call) => ({ filedUnder: step.rule, meta: call.verdict.meta ?? {} })))
      const byTask = Object.fromEntries(calls.map(({ meta }) => [meta.task, meta]))
      assert.equal(calls.length, 4, `four calls (${together ? 'on' : 'off'})`)
      assert.deepEqual(Object.keys(byTask).sort(), [T, A, F, P].sort())
      assert.equal(byTask[T]!.judge, 'kiro')
      assert.equal(byTask[A]!.judge, 'claude')
      assert.equal(byTask[F]!.judge, 'claude')
      assert.ok(Array.isArray(byTask[F]!.fallbackFrom), 'the fallback verdict keeps fallbackFrom')
      assert.equal(byTask[P]!.judge, 'claude')
      if (together) assert.ok(calls.some(({ filedUnder, meta }) => filedUnder !== meta.task), 'a call is filed under another rule')
      else assert.ok(calls.every(({ filedUnder, meta }) => filedUnder === meta.task))
    }
  } finally {
    process.env.PATH = saved.PATH
    if (saved.CLAUDE_CODE_EXECPATH !== undefined) process.env.CLAUDE_CODE_EXECPATH = saved.CLAUDE_CODE_EXECPATH
  }
})

both('option on, the first rule denies: its own time only, and the others are calls of rules never reached (case B)', async () => {
  const trace = await traceOf([{ task: T, ms: 300, deny: true }, { task: A, ms: 100 }, { task: F, ms: 200 }], true)
  assert.equal(trace.length, 1)
  assert.equal(trace[0]!.agentCalls!.length, 3, 'Probity files all three calls under the rule it waited for')
  const summary = summaryOf(trace)
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.evaluations, tdd.policyDenies, tdd.judgeCalls], [1, 1, 1])
  exact(tdd.judgeMs, 300, 'TDD time')
  for (const [task, ms] of [[A, 100], [F, 200]] as const) {
    const row = taskRow(summary, task)!
    assert.deepEqual([row.evaluations, row.judgedPasses, row.judgeCalls], [0, 0, 1], task)
    exact(row.judgeMs, ms, task)
  }
  assert.equal(summary.unreachedCalls, 2)
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 3: 1 }])
  exact(together.judgeMs, 600, 'summed')
  exact(together.longestMs, 300, 'longest')
  exact(together.waitedMs!, 300, 'waited')
})

both('option on, a rule started early denies after the first rule: read as together, each with its own time (case C2)', async () => {
  const trace = await traceOf([{ task: T, ms: 100 }, { task: A, ms: 300, deny: true }, { task: F, ms: 400 }], true)
  const summary = summaryOf(trace)
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 2: 1 }])
  exact(together.judgeMs, 400, 'summed')
  exact(together.longestMs, 300, 'longest')
  exact(together.waitedMs!, 300, 'waited')
  exact(taskRow(summary, T)!.judgeMs, 100, 'TDD time')
  const acceptance = taskRow(summary, A)!
  assert.deepEqual([acceptance.policyDenies, acceptance.judgeCalls], [1, 1])
  exact(acceptance.judgeMs, 300, 'acceptance time')
})

both('option on, rules started early that asked no judge are not judged (case G)', async () => {
  const specs: Spec[] = [{ task: T, ms: 300 }, { task: A }, { task: F }, { task: P }]
  for (const together of [true, false]) {
    const summary = summaryOf(await traceOf(specs, together))
    assert.deepEqual(summary.tasks.map((row) => [row.task, row.judgedPasses, row.judgeCalls]), [[T, 1, 1]], `option ${together ? 'on' : 'off'}`)
    assert.equal(summary.otherEvaluations, 3)
    assert.equal(summary.multiJudge.serial, null)
    assert.equal(summary.multiJudge.together, null)
  }
})

both('option off, a retried judge before a deterministic deny reads as serial (case I)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100, retries: 1 }, { task: A, ms: 50 }, { task: F, deterministicDeny: true }], false))
  assert.equal(summary.multiJudge.together, null)
  const serial = summary.multiJudge.serial!
  assert.deepEqual([serial.hookCalls, serial.byJudges], [1, { 2: 1 }])
  exact(serial.judgeMs, 250, 'summed')
  exact(serial.longestMs, 200, 'longest')
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.judgedPasses, tdd.judgeCalls], [1, 2])
  exact(tdd.judgeMs, 200, 'TDD time')
  exact(taskRow(summary, A)!.judgeMs, 50, 'acceptance time')
  const fidelity = taskRow(summary, F)
  assert.equal(fidelity, undefined, 'a deterministic deny of a task that asked no judge is left out of the task table')
  // ...and counted in the table of denies with no judge call instead (#266).
  assert.deepEqual(summary.noJudgeDenies.map(({ rule, evaluations, denies }) => [rule, evaluations, denies]), [[F, 1, 1]])
  assert.equal(summary.otherEvaluations, 0)
})

// A log written before verdicts named their task.
const untagged = (ms: number, verdict = { kind: 'pass', reason: '' }) => ({ durationMs: ms, verdict })
const step = (rule: string, result: object, durationMs: number, agentCalls?: object[]) => ({ kind: 'rule-evaluated', rule, result, durationMs, ...(agentCalls && { agentCalls }) })

both('a hook call logged before verdicts named their task is read where its calls are filed, and one that ran together is counted', () => {
  const summary = summaryOf([
    step(T, { kind: 'pass' }, 300, [untagged(300), untagged(100)]),
    step(A, { kind: 'pass', notes: [{ kind: 'started-early', callMs: 100 }] }, 0),
  ])
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.judgedPasses, tdd.judgeCalls, tdd.judgeMs], [1, 2, 400])
  assert.equal(taskRow(summary, A), undefined, 'no call is filed under it, so it is not judged')
  assert.equal(summary.untaggedTogether, 1)
})

both("a task's columns add up to its evaluations less the rules that failed", () => {
  const tagged = (task: string, ms: number, kind = 'pass', reason = 'ok') => ({ durationMs: ms, verdict: { kind, reason, meta: { judge: 'kiro', task } } })
  const summary = summaryOf(
    [step(T, { kind: 'pass', notes: [{ kind: 'fast-path' }] }, 0)],
    [step(T, { kind: 'pass' }, 0)],
    [step(T, { kind: 'pass' }, 10, [tagged(T, 10)])],
    [step(T, { kind: 'violation', reason: 'Adds two tests.' }, 0)],
    [step(T, { kind: 'violation', reason: 'Adds two tests.' }, 10, [tagged(T, 10, 'violation', 'Adds two tests.')])],
    [step(T, { kind: 'violation', reason: 'Kiro judge unavailable: down' }, 10, [tagged(T, 10, 'violation', 'Kiro judge unavailable: down')])],
    [{ kind: 'rule-failed', rule: T, durationMs: 1 }],
  )
  const row = taskRow(summary, T)!
  assert.deepEqual(
    [row.evaluations, row.skipped, row.notDecided, row.judgedPasses, row.unjudgedDenies, row.policyDenies, row.infraDenies],
    [7, 1, 1, 1, 1, 1, 1],
  )
  const failed = 1
  assert.equal(row.skipped + row.notDecided + row.judgedPasses + row.unjudgedDenies + row.policyDenies + row.infraDenies, row.evaluations - failed)
})

both("a note's share is of the writes the rule decided, not of every write in its block", () => {
  const tagged = (ms: number) => ({ durationMs: ms, verdict: { kind: 'pass', reason: '', meta: { judge: 'kiro', task: T } } })
  const traces = [
    ...Array.from({ length: 90 }, () => [step(T, { kind: 'pass' }, 0)]),
    ...Array.from({ length: 2 }, () => [step(T, { kind: 'pass', notes: [{ kind: 'fast-path' }] }, 0)]),
    ...Array.from({ length: 8 }, () => [step(T, { kind: 'pass' }, 10, [tagged(10)])]),
  ]
  const note = summaryOf(...traces).notes.find((row) => row.kind === 'fast-path')!
  assert.equal(note.skipped, 2)
  assert.equal(note.share, 0.2)
})

both('a judge is labelled from its meta, and a verdict logged before Claude named itself still reads as Claude', () => {
  const call = (meta?: object) => ({ durationMs: 1, verdict: { kind: 'pass', reason: '', ...(meta && { meta }) } })
  const summary = summaryOf([step(T, { kind: 'pass' }, 9, [
    call({ judge: 'kiro', model: 'm1', effort: 'high' }),
    call({ judge: 'claude', model: 'claude-opus-5-5' }),
    call({ models: [{ model: 'whatever' }] }),
    call({ models: [], fallbackFrom: [{ judge: 'kiro', reason: 'down' }] }),
    call({ fallbackFrom: [{ judge: 'kiro', reason: 'down' }] }),
    call({}),
    call(),
    call({ judge: 'kiro', model: 'm1', effort: 'not one word' }),
    call({ judge: 'kiro(x)', model: 'm1' }),
  ])])
  assert.deepEqual(Object.fromEntries(summary.judges.map((judge) => [judge.label, judge.calls])), {
    'kiro:m1(high)': 1,
    'claude:claude-opus-5-5': 1,
    claude: 2,
    '(after fallback)': 1,
    '(unlabelled)': 2,
    '(other)': 2,
  })
})

both('note kinds and decline reasons print only when this package defines them', (mode) => {
  const summary = summaryOf.entries([entryOf([
    step(T, { kind: 'pass', notes: [{ kind: 'fast-path' }, { kind: 'com.example.billing.Ledger' }] }, 0),
    step(A, { kind: 'pass', notes: [{ kind: 'kotlin-fast-path-declined:test-class-disabled' }, { kind: 'kotlin-fast-path-declined:CustomerLedger' }] }, 0),
  ])])
  if (mode === 'debug') {
    assert.deepEqual(summary.notes.map((note) => note.kind).sort(), ['(other)', 'fast-path'])
    assert.deepEqual(summary.declines.map((decline) => decline.reason).sort(), ['(other)', 'test-class-disabled'])
  } else {
    // A difference: the line writes a decline note with an unknown reason as a plain `(other)` note kind.
    assert.deepEqual(summary.notes.map((note) => [note.kind, note.task]).sort(), [['(other)', A], ['(other)', T], ['fast-path', T]])
    assert.deepEqual(summary.declines.map((decline) => decline.reason), ['test-class-disabled'])
  }
  assert.equal(summary.otherNames, 2)
})

test('every note kind a shipped rule can emit is on the list the report prints', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const here = new URL('.', import.meta.url)
  const sources = readdirSync(here).filter((file) => file.endsWith('.ts') && !file.includes('.test.'))
  const found = new Set<string>()
  for (const file of sources) {
    const text = readFileSync(new URL(file, here), 'utf8')
    // A notes array literal, allowing one level of brackets inside it (`...(result.notes ?? [])`).
    for (const [notes] of text.matchAll(/notes:\s*\[(?:[^[\]]|\[[^\]]*\])*\]/g)) for (const [, kind] of notes.matchAll(/kind:\s*'([^']+)'/g)) found.add(kind!)
  }
  assert.ok(found.size >= 8, `found ${[...found].join(', ')}`)
  for (const kind of found) assert.ok(NOTE_KINDS.includes(kind), `${kind} is missing from NOTE_KINDS`)
  assert.ok(NOTE_KINDS.includes(STARTED_EARLY_NOTE))
})

both('a write near midnight UTC on a Sunday falls in its ISO week in UTC, whatever the local zone', () => {
  const at = (datetime: string) => summaryOf.entries([entryOf([step(T, { kind: 'pass' }, 1, [untagged(1)])], datetime)]).weeks.map((week) => week.week)
  // Sunday evening UTC, already Monday east of UTC.
  assert.deepEqual(at('2026-01-11T20:00:00Z'), ['2026-W02'])
  assert.deepEqual(at('2026-01-12T00:30:00+02:00'), ['2026-W02'])
  // Monday early UTC, still Sunday west of UTC.
  assert.deepEqual(at('2026-01-12T03:00:00Z'), ['2026-W03'])
})

both('a rule that failed counts as an evaluation', () => {
  const summary = summaryOf([step(T, { kind: 'pass', notes: [{ kind: 'fast-path' }] }, 0), { kind: 'rule-failed', rule: T, durationMs: 1 }])
  assert.equal(taskRow(summary, T)!.evaluations, 2)
})

both('negative and non-finite durations count as 0', () => {
  const summary = summaryOf([step(T, { kind: 'pass' }, -5000, [untagged(-5000), untagged(Number.NaN), { durationMs: 1e400, verdict: { kind: 'pass' } }])])
  assert.equal(summary.judgeMs, 0)
  assert.equal(taskRow(summary, T)!.judgeMs, 0)
})

both('a second question a rule asks under its own task makes the rule judged, and two entries of one rule count their calls once', () => {
  const named = (task: string, durationMs: number) => ({ durationMs, verdict: { kind: 'pass', reason: '', meta: { judge: 'kiro', task } } })
  const summary = summaryOf(
    [step(T, { kind: 'pass', notes: [{ kind: 'extraction-under-green' }] }, 20, [named(EXTRACTION, 20)])],
    [step(A, { kind: 'pass' }, 10, [named(A, 10)]), step(A, { kind: 'pass' }, 10, [named(A, 10)])],
  )
  // A judge decided the TDD write, on the extraction question; its time stays in that question's row.
  assert.deepEqual([taskRow(summary, T)!.judgedPasses, taskRow(summary, T)!.skipped, taskRow(summary, T)!.judgeCalls], [1, 0, 0])
  assert.deepEqual([taskRow(summary, EXTRACTION)!.evaluations, taskRow(summary, EXTRACTION)!.judgeCalls], [0, 1])
  assert.equal(summary.unreachedCalls, 0)
  assert.equal(summary.taggedTogether, 0, 'a second question does not make a hook call look as if it ran together')
  const acceptance = taskRow(summary, A)!
  assert.deepEqual([acceptance.evaluations, acceptance.judgedPasses, acceptance.notDecided, acceptance.judgeCalls], [2, 1, 1, 1])
  assert.equal(summary.judgeCalls, 2)
})

both('the extraction check passing a TDD write is a judged pass of the TDD task, with the option off and on (cases 4a, 4b)', async () => {
  for (const together of [false, true]) {
    const on = `option ${together ? 'on' : 'off'}`
    const summary = summaryOf(await traceOf([{ task: T, ms: 100, second: EXTRACTION }, { task: A, ms: 50 }], together))
    const tdd = taskRow(summary, T)!
    assert.ok(tdd, on)
    assert.deepEqual([tdd.evaluations, tdd.judgedPasses, tdd.skipped, tdd.judgeCalls], [1, 1, 0, 0], on)
    const extraction = taskRow(summary, EXTRACTION)!
    assert.deepEqual([extraction.evaluations, extraction.judgeCalls], [0, 1], on)
    exact(extraction.judgeMs, 100, `extraction time, ${on}`)
    assert.deepEqual(summary.notes.map((note) => [note.kind, note.task, note.skipped, note.judged]), [['extraction-under-green', T, 0, 1]], on)
    assert.deepEqual(summary.weeks.map((week) => [week.skips, week.judgedEvaluations]), [[0, 2]], on)
    assert.equal(summary.unreachedCalls, 0, on)
    assert.ok(!judgeReportLines(summary).some((line) => line.includes('no rule of its hook call')), on)
    assert.equal(summary.taggedTogether, together ? 1 : 0, on)
  }
})

both('the extraction check finding new behaviour is a policy deny of the TDD task, not a deny with no judge', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100, second: EXTRACTION, deny: true }], false))
  const tdd = taskRow(summary, T)!
  assert.ok(tdd)
  assert.deepEqual([tdd.evaluations, tdd.policyDenies, tdd.unjudgedDenies, tdd.judgeCalls], [1, 1, 0, 0])
  assert.equal(summary.unreachedCalls, 0)
})

const NO_TASK_LINE = 'ran together with calls from a judge that names no task (a log from before this release, or a judge other than kiroJudge and claudeJudge)'

both("option on, a judge that names no task: each call read on its own, the unnamed one under the rule it is filed under (case 3a)", async () => {
  const trace = await traceOf([{ task: T, ms: 300 }, { task: A, ms: 100, judge: 'custom' }, { task: F, ms: 200 }], true)
  assert.equal(trace[0]!.agentCalls!.length, 3, 'Probity files all three calls under the rule it waited for')
  const summary = summaryOf(trace)
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.judgedPasses, tdd.judgeCalls], [1, 2])
  exact(tdd.judgeMs, 400, 'TDD time: its own 300 ms and the unnamed 100 ms filed under it')
  assert.equal(taskRow(summary, A), undefined, 'no call names it and none is filed under it')
  const fidelity = taskRow(summary, F)!
  assert.deepEqual([fidelity.judgedPasses, fidelity.judgeCalls], [1, 1])
  exact(fidelity.judgeMs, 200, 'fidelity time')
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 2: 1 }])
  exact(together.judgeMs, 600, 'summed')
  exact(together.longestMs, 400, 'longest')
  exact(together.waitedMs!, 300, 'waited')
  assert.deepEqual([summary.untaggedTogether, summary.unreachedCalls], [1, 0])
  assert.ok(judgeReportLines(summary).includes(`  1 hook call ${NO_TASK_LINE}: those calls' time is counted under the rule that waited`))
})

both('option on, a judge that names no task and the first rule denies: read as together and counted in the line (case 3b)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 300, deny: true }, { task: A, ms: 100, judge: 'custom' }, { task: F, ms: 200 }], true))
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.policyDenies, tdd.judgeCalls], [1, 2])
  exact(tdd.judgeMs, 400, 'TDD time')
  const fidelity = taskRow(summary, F)!
  assert.deepEqual([fidelity.evaluations, fidelity.judgeCalls], [0, 1])
  exact(fidelity.judgeMs, 200, 'fidelity time')
  assert.equal(summary.multiJudge.serial, null)
  exact(summary.multiJudge.together!.waitedMs!, 300, 'waited')
  assert.deepEqual([summary.untaggedTogether, summary.unreachedCalls], [1, 1])
})

both('option on, Kiro down and a fallback to a judge that names no task: the unnamed call counts where it is filed (case 3d)', async () => {
  // The fallback ends before the first rule, so Probity files it there and the log cannot tell it apart.
  const early = await traceOf([{ task: T, ms: 300 }, { task: A, ms: 100, judge: 'fallbackCustom' }], true)
  const unnamed = early[0]!.agentCalls!.filter((call) => call.verdict.meta?.task === undefined)
  assert.equal(unnamed.length, 1, 'the fallback call is filed under the first rule')
  let summary = summaryOf(early)
  assert.deepEqual([taskRow(summary, T)!.judgedPasses, taskRow(summary, T)!.judgeCalls], [1, 2])
  exact(taskRow(summary, T)!.judgeMs, 300 + unnamed[0]!.durationMs, 'TDD time')
  assert.equal(summary.untaggedTogether, 1)
  assert.ok(judgeReportLines(summary).some((line) => line.includes(NO_TASK_LINE)))
  // The fallback ends after the first rule, so it is filed under its own rule and the first keeps its own time.
  summary = summaryOf(await traceOf([{ task: T, ms: 100 }, { task: A, ms: 300, judge: 'fallbackCustom' }], true))
  assert.deepEqual([taskRow(summary, T)!.judgedPasses, taskRow(summary, T)!.judgeCalls], [1, 1])
  exact(taskRow(summary, T)!.judgeMs, 100, 'TDD keeps its own time')
  assert.deepEqual([taskRow(summary, A)!.judgedPasses, taskRow(summary, A)!.judgeCalls], [1, 1])
  assert.equal(summary.untaggedTogether, 1)
})

both("option on with a project's own tasks list, the first rule denies: read as together (case 2a)", async () => {
  const [X, Y] = ['enforceProjectRule', 'enforceOtherProjectRule']
  const summary = summaryOf(await traceOf([{ task: X, ms: 300, deny: true }, { task: Y, ms: 100 }], true, { tasks: [X, Y] }))
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.equal(together.hookCalls, 1)
  exact(together.judgeMs, 400, 'summed')
  exact(together.waitedMs!, 300, 'waited')
  exact(taskRow(summary, X)!.judgeMs, 300, 'first rule time')
  assert.deepEqual([summary.taggedTogether, summary.unreachedCalls], [1, 1])
})

test('a verdict says it ran inside concurrentJudges: the first rule, a rule started early, a fallback answer and a limit of 1, and never with the option off', async () => {
  const specs: Spec[] = [{ task: T, judge: 'kiro', ms: 200 }, { task: A, judge: 'claude', ms: 50 }, { task: F, judge: 'fallback', ms: 50 }]
  for (const [label, together, limit] of [['on', true, undefined], ['limit 1', true, 1], ['off', false, undefined]] as const) {
    const trace = await traceOf(specs, together, { limit })
    const calls = trace.flatMap((step) => step.agentCalls ?? [])
    assert.deepEqual(calls.map((call) => call.verdict.meta?.task).sort(), [T, A, F].sort(), label)
    assert.ok(Array.isArray(calls.find((call) => call.verdict.meta?.task === F)!.verdict.meta!.fallbackFrom), `${label}: the fallback answer`)
    if (together) {
      assert.ok(trace.some((step) => step.result.notes?.some((note) => note.kind === STARTED_EARLY_NOTE)), `${label}: a rule started early`)
      for (const call of calls) assert.equal(call.verdict.meta!.concurrent, true, `${label}: ${call.verdict.meta!.task}`)
    } else {
      for (const call of calls) assert.ok(!('concurrent' in call.verdict.meta!), `${label}: ${call.verdict.meta!.task}`)
    }
  }
})

both("option off, a project rule's second question under its own task reads as serial (case 5a)", async () => {
  const summary = summaryOf(await traceOf([{ task: 'enforceProjectRule', ms: 80, second: 'projectSecondQuestion' }, { task: A, ms: 50 }], false))
  assert.equal(summary.multiJudge.together, null)
  assert.equal(summary.taggedTogether, 0)
  const serial = summary.multiJudge.serial!
  assert.deepEqual([serial.hookCalls, serial.byJudges], [1, { 2: 1 }])
  exact(serial.judgeMs, 130, 'summed')
  exact(serial.longestMs, 80, 'longest')
  assert.equal(summary.unreachedCalls, 1)
  assert.ok(judgeReportLines(summary).some((line) => line.includes('no rule of its hook call ran under') && line.includes("a second question of a project's own rule")))
})

both('option off, a rule asking its judge two questions at once reads as serial (case 1d)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100, parallel: 2 }, { task: A, ms: 50 }], false))
  assert.equal(summary.multiJudge.together, null)
  assert.equal(summary.taggedTogether, 0)
  const serial = summary.multiJudge.serial!
  exact(serial.judgeMs, 250, 'summed')
  exact(serial.longestMs, 200, 'longest')
})

both('option on with a limit of 1, the middle rule denies: read as together (case 1e)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100 }, { task: A, ms: 300, deny: true }, { task: F, ms: 200 }], true, { limit: 1 }))
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 2: 1 }])
  exact(together.judgeMs, 400, 'summed')
  exact(together.longestMs, 300, 'longest')
  exact(together.waitedMs!, 400, 'waited')
  assert.deepEqual([summary.taggedTogether, summary.unreachedCalls], [1, 0])
})

both('option on, only judges that set no meta and the first rule denies: neither signal is there, so it reads as serial (the stated limit)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 300, deny: true, judge: 'custom' }, { task: A, ms: 100, judge: 'custom' }], true))
  assert.deepEqual([summary.taggedTogether, summary.untaggedTogether], [0, 0])
  assert.equal(summary.multiJudge.together, null)
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.policyDenies, tdd.judgeCalls], [1, 2], 'both calls are filed under the rule that waited')
})

both('a TDD rule asking the extraction judge and then the TDD judge is one judged task in the multi-judge figures (cases 4e, 4f)', async () => {
  const tdd: Spec = { task: T, ms: 100, second: EXTRACTION, secondMs: 60 }
  let summary = summaryOf(await traceOf([tdd], false))
  assert.deepEqual([summary.multiJudge.serial, summary.multiJudge.together], [null, null], 'case 4e is not a multi-judge hook call')
  exact(taskRow(summary, EXTRACTION)!.judgeMs, 60, 'the extraction row keeps its time')
  exact(taskRow(summary, T)!.judgeMs, 100, 'TDD time')
  summary = summaryOf(await traceOf([tdd, { task: A, ms: 50 }], false))
  assert.equal(summary.multiJudge.together, null)
  const serial = summary.multiJudge.serial!
  assert.deepEqual([serial.hookCalls, serial.byJudges], [1, { 2: 1 }])
  exact(serial.judgeMs, 210, 'summed')
  exact(serial.longestMs, 160, 'longest')
  assert.ok(taskRow(summary, EXTRACTION), 'the task table keeps the extraction row')
})

// ---- The decision log (#267) ----

const KIRO_META = { judge: 'kiro', model: 'm1', effort: 'high' }
const judged = (task: string, ms: number, kind = 'pass', reason = 'ok') => ({ durationMs: ms, verdict: { kind, reason, meta: { ...KIRO_META, task } } })
const DENY_RESPONSE = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Probity: Adds two tests.' } }
const DENIED_ENTRY = entryOf([step(T, { kind: 'violation', reason: 'Adds two tests.' }, 40, [judged(T, 40, 'violation', 'Adds two tests.')])], DAY, DENY_RESPONSE)
const ID = 'a1b2c3d4e5f60718'
const SESSION = 'sess-zq9'
const kiroFacts = (id = ID, at = DAY): LineFacts => ({ ...lineFacts(at), id, harness: 'kiro', session: SESSION, tool: 'Write', file: 'src/A.kt' })
/** A line the Kiro shim writes itself: no rules, a `probity-kiro:` step. */
const shimLine = (by: string, decision: string, kind?: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, id: ID, at: new Date(DAY).toISOString(), harness: 'kiro', session: SESSION, tool: 'Write', decision, by, ...(kind && { class: kind }), ms: 55_000, ...over })
const reportOf = (...lines: string[]) => {
  const report = judgeReport()
  for (const line of lines) report.add(line)
  return report.summary()
}

test('the same decision line read twice is one hook call, and the second is counted as a duplicate', () => {
  const line = lineOf(DENIED_ENTRY, kiroFacts())
  const summary = reportOf(line, line)
  assert.deepEqual([summary.hookCalls, summary.decisionLines, summary.duplicateLines, summary.judgeCalls, summary.deniedHookCalls], [1, 2, 1, 1, 1])
  assert.deepEqual([taskRow(summary, T)!.evaluations, taskRow(summary, T)!.policyDenies], [1, 1])
  assert.deepEqual(summary.harnesses, { kiro: 1 })
})

for (const [by, decision, kind] of [['probity-kiro:timeout', 'timeout', 'timeout'], ['probity-kiro:error', 'error', 'infra'], ['probity-kiro:run', 'error', 'infra']] as const) {
  test(`a wrapper line and a ${by} line with one id: the shim's decision, the wrapper's rules, in either order`, () => {
    const wrapper = lineOf(DENIED_ENTRY, kiroFacts())
    const shim = shimLine(by, decision, kind)
    for (const lines of [[wrapper, shim], [shim, wrapper]]) {
      const summary = reportOf(...lines)
      assert.deepEqual([summary.hookCalls, summary.duplicateLines, summary.shimDecisions, summary.deniedHookCalls], [1, 0, 1, 0])
      assert.deepEqual(summary.decisions, { [decision]: 1 })
      assert.deepEqual(summary.shimCalls, [{ by, decision, class: kind, calls: 1, alone: 0 }])
      const tdd = taskRow(summary, T)!
      assert.deepEqual([tdd.evaluations, tdd.policyDenies, tdd.judgeCalls, tdd.judgeMs], [1, 1, 1, 40])
      assert.equal(summary.judges[0]!.label, 'kiro:m1(high)')
    }
  })
}

for (const [by, decision, kind] of [['probity-kiro:bare-probity', 'allow', undefined], ['probity-kiro:translate', 'deny', 'payload']] as const) {
  test(`a wrapper line and a ${by} line with one id: the wrapper's line decides`, () => {
    const wrapper = lineOf(DENIED_ENTRY, kiroFacts())
    const shim = shimLine(by, decision, kind)
    for (const lines of [[wrapper, shim], [shim, wrapper]]) {
      const summary = reportOf(...lines)
      assert.deepEqual([summary.hookCalls, summary.duplicateLines, summary.shimDecisions, summary.deniedHookCalls], [1, 0, 0, 1])
      assert.deepEqual(summary.decisions, { deny: 1 })
      assert.deepEqual(summary.shimCalls, [])
      assert.equal(taskRow(summary, T)!.policyDenies, 1)
    }
  })
}

test("a shim line alone is a hook call with a decision and no rules, for each step in the docs' table", () => {
  const table = [
    ['probity-kiro:translate', 'deny', 'payload'],
    ['probity-kiro:translate', 'error', 'infra'],
    ['probity-kiro:edit-missing', 'deny', 'payload'],
    ['probity-kiro:no-probity', 'allow', 'infra'],
    ['probity-kiro:no-probity', 'error', 'infra'],
    ['probity-kiro:timeout', 'timeout', 'timeout'],
    ['probity-kiro:error', 'error', 'infra'],
    ['probity-kiro:run', 'error', 'infra'],
    ['probity-kiro:bare-probity', 'allow', undefined],
    ['probity-kiro:bare-probity', 'deny', undefined],
  ] as const
  for (const [by, decision, kind] of table) {
    const bare = by === 'probity-kiro:bare-probity' ? { missing: ['trace'] } : {}
    const summary = reportOf(shimLine(by, decision, kind, bare))
    const what = `${by} ${decision}`
    assert.deepEqual([summary.hookCalls, summary.shimDecisions, summary.deniedHookCalls, summary.judgeCalls], [1, 1, decision === 'deny' ? 1 : 0, 0], what)
    assert.deepEqual([summary.tasks, summary.noJudgeDenies, summary.otherEvaluations], [[], [], 0], what)
    assert.deepEqual(summary.shimCalls, [{ by, decision, class: kind ?? null, calls: 1, alone: 1 }], what)
    assert.deepEqual(summary.decisions, { [decision]: 1 }, what)
    assert.equal(summary.bareLines, by === 'probity-kiro:bare-probity' ? 1 : 0, what)
    assert.deepEqual([summary.from, summary.weeks.map((week) => week.week)], ['2026-01-05T10:00:00.000Z', ['2026-W02']], what)
  }
})

test('a line with no trace or no line module is a hook call with no rule facts, and a cut line is counted', () => {
  const noTrace = JSON.stringify(decisionLine(null, JSON.stringify(DENY_RESPONSE), lineFacts(DAY)))
  assert.match(noTrace, /"missing":\["trace"\]/)
  const noModule = JSON.stringify({ v: 1, id: 'b'.repeat(16), at: '2026-01-05T10:00:00.000Z', harness: 'claude-code', tool: 'Write', decision: 'allow', ms: 3, missing: ['decision-line'], rules: [{ rule: T, kind: 'pass', ms: 1 }] })
  const many = entryOf(Array.from({ length: 200 }, (_, i) => step(`rule${i}`, { kind: 'pass' }, 1)))
  const cut = lineOf(many)
  assert.match(cut, /"truncated":true/)
  const summary = reportOf(noTrace, noModule, cut)
  assert.deepEqual([summary.hookCalls, summary.bareLines, summary.truncatedLines, summary.deniedHookCalls], [3, 2, 1, 1])
  assert.ok(summary.otherEvaluations > 0 && summary.otherEvaluations < 200, `${summary.otherEvaluations} rules kept of 200`)
  const text = judgeReportLines(summary).join('\n')
  assert.match(text, /2 lines had no rules \(no trace or no line module\) and 1 line was cut: the rule figures are a floor/)
})

test('a decision line of another version is skipped under its own count', () => {
  const summary = reportOf(JSON.stringify({ v: 2, id: ID, at: '2026-01-05T10:00:00.000Z', decision: 'allow' }))
  assert.deepEqual([summary.hookCalls, summary.skippedLines, summary.otherVersionLines, summary.decisionLines], [0, 1, 1, 0])
  assert.match(judgeReportLines(summary).join('\n'), /1 decision line of another version/)
})

test('debug entries and decision lines read together are both counted, with a line saying a call in both is counted twice', () => {
  const summary = reportOf(JSON.stringify(DENIED_ENTRY), lineOf(DENIED_ENTRY))
  assert.deepEqual([summary.hookCalls, summary.debugEntries, summary.decisionLines, summary.deniedHookCalls], [2, 1, 1, 2])
  assert.equal(taskRow(summary, T)!.policyDenies, 2)
  assert.deepEqual(summary.harnesses, { 'claude-code': 1 })
  const text = judgeReportLines(summary)
  assert.ok(text.includes('Read: 1 debug entry, 1 decision line'), text.join('\n'))
  assert.ok(text.some((line) => line.includes('nothing in a debug entry ties it to its decision line, so a hook call in both is counted twice')))
  assert.ok(!judgeReportLines(reportOf(lineOf(DENIED_ENTRY))).some((line) => line.includes('counted twice')))
})

test("--since and --until apply to a decision line's time, on the boundaries", () => {
  const at = (iso: string, id: string) => lineOf(entryOf([step(T, { kind: 'pass' }, 1, [judged(T, 1)])], iso), { ...lineFacts(iso), id })
  const lines = [at('2026-01-05T00:00:00.000Z', '1'.repeat(16)), at('2026-01-06T00:00:00.000Z', '2'.repeat(16)), at('2026-01-06T23:59:59.999Z', '3'.repeat(16))]
  const report = judgeReport({ since: Date.parse('2026-01-05T00:00:00Z'), until: Date.parse('2026-01-06T00:00:00Z') })
  for (const line of lines) report.add(line)
  const summary = report.summary()
  assert.deepEqual([summary.hookCalls, summary.outsidePeriod, summary.from, summary.to], [1, 2, '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z'])
})

test("each call's record keeps what the next figures need, and none of it is printed", () => {
  const report = judgeReport()
  report.add(lineOf(DENIED_ENTRY, { ...kiroFacts(), writes: undefined }))
  report.add(lineOf(entryOf([step('shellWriteScreen', { kind: 'pass' }, 1)]), { ...kiroFacts('c'.repeat(16)), tool: 'Bash', file: undefined, writes: ['src/B.kt', 'src/C.kt'] }))
  const calls = [...report.calls()]
  assert.equal(calls.length, 2)
  const [denied, shell] = calls
  assert.deepEqual(
    { session: denied!.session, tool: denied!.tool, file: denied!.file, rule: denied!.rule, at: denied!.at, decision: denied!.decision },
    { session: SESSION, tool: 'Write', file: 'src/A.kt', rule: T, at: Date.parse(DAY), decision: 'deny' },
  )
  assert.match(denied!.reasonHash!, /^[0-9a-f]{12}$/)
  assert.deepEqual([shell!.tool, shell!.writes, shell!.decision, shell!.rule], ['Bash', ['src/B.kt', 'src/C.kt'], 'allow', undefined])
  const out = JSON.stringify(report.summary()) + judgeReportLines(report.summary()).join('\n')
  for (const value of [SESSION, 'src/A.kt', 'src/B.kt', denied!.reasonHash!, ID]) assert.ok(!out.includes(value), value)
})

// What a decision line cannot carry that its debug entry does: each difference, from the two readers side by side.
const fromBoth = (entry: Entry) => ({ debug: summaryIn('debug', [entry]), line: summaryIn('decision', [entry]) })

test('a line keeps whole milliseconds, so its judge time can differ from the debug entry by up to half a millisecond a figure', () => {
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass' }, 10.4, [judged(T, 10.4), judged(T, 10.4)])]))
  assert.deepEqual([debug.judgeMs, line.judgeMs], [20.8, 20])
})

test('a line drops a decline reason it does not know, so the note counts as an (other) note kind and not as a decline', () => {
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass', notes: [{ kind: 'kotlin-fast-path-declined:Ledger' }] }, 0)]))
  assert.deepEqual([debug.declines.map((d) => d.reason), debug.notes.map((n) => n.kind)], [['(other)'], []])
  assert.deepEqual([line.declines.map((d) => d.reason), line.notes.map((n) => n.kind)], [[], ['(other)']])
})

test('a line writes a note kind that is not a string as (other), which the debug reader drops', () => {
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass', notes: [{ kind: 7 }] }, 0)]))
  assert.deepEqual([debug.otherEvaluations, debug.notes, debug.otherNames], [1, [], 0])
  assert.deepEqual([taskRow(line, T)!.skipped, line.notes.map((n) => n.kind), line.otherNames], [1, ['(other)'], 1])
})

test("a line writes a judge task that is not a string as (other), so the call is named and reaches no rule", () => {
  const call = { durationMs: 5, verdict: { kind: 'pass', reason: '', meta: { ...KIRO_META, task: 7 } } }
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass' }, 5, [call])]))
  assert.deepEqual([taskRow(debug, T)!.judgedPasses, debug.unreachedCalls], [1, 0])
  assert.deepEqual([taskRow(line, T), line.otherEvaluations, line.unreachedCalls, taskRow(line, '(other)')!.judgeCalls], [undefined, 1, 1, 1])
})

test("a line labels a Claude verdict from before Claude named itself with its model, which the debug reader leaves out", () => {
  const call = { durationMs: 5, verdict: { kind: 'pass', reason: '', meta: { models: [{}], model: 'm2' } } }
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass' }, 5, [call])]))
  assert.deepEqual([debug.judges.map((j) => j.label), line.judges.map((j) => j.label)], [['claude'], ['claude:m2']])
})

test('a line keeps the class of the denying rule only, so an earlier judged deny in the same hook call is in neither deny column', () => {
  const entry = entryOf([
    step(T, { kind: 'violation', reason: 'Adds two tests.' }, 5, [judged(T, 5, 'violation', 'Adds two tests.')]),
    step(A, { kind: 'violation', reason: 'Kiro judge unavailable: down' }, 5, [judged(A, 5, 'violation', 'Kiro judge unavailable: down')]),
  ], DAY, DENY_RESPONSE)
  const { debug, line } = fromBoth(entry)
  assert.deepEqual([taskRow(debug, T)!.policyDenies, taskRow(debug, A)!.infraDenies, debug.unsplitDenies], [1, 1, 0])
  assert.deepEqual([taskRow(line, T)!.policyDenies, taskRow(line, T)!.unsplitDenies, taskRow(line, A)!.infraDenies, line.unsplitDenies], [0, 1, 1, 1])
  assert.equal(taskRow(line, T)!.passRate, 0, 'an unsplit deny still counts as judged')
  assert.ok(judgeReportLines(line).some((text) => text.includes('1 judged deny is in neither deny column')))
})

test("a line writes a rule result of no known kind as a pass, which the debug reader counts only as an evaluation", () => {
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'odd' }, 0)]))
  assert.equal(debug.otherEvaluations, 1)
  assert.equal(line.otherEvaluations, 1)
  // Neither reader prints the rule, but the line's reads as a pass with no note, the entry's as no outcome at all.
  assert.deepEqual([debug.tasks, line.tasks], [[], []])
})

test('a duration over an hour in a decision line counts as 0; the debug reader keeps any finite one', () => {
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass' }, 5_000_000, [judged(T, 5_000_000)])]))
  assert.deepEqual([debug.judgeMs, line.judgeMs], [5_000_000, 0])
})

// Anyone running as the user can append to the log, the judged agent included. A planted value is outside every name form.
const CANARY = 'CANARY "x"'
test('a hostile decision line cannot throw, print its text, or move a total by more than its own figures', () => {
  const good = lineOf(DENIED_ENTRY, kiroFacts())
  const hostile = [
    // Names outside every form.
    JSON.stringify({ v: 1, id: 'd'.repeat(16), at: '2026-01-05T11:00:00.000Z', harness: `${CANARY} harness`, session: `${CANARY}session`, tool: `${CANARY} tool`, file: `/${CANARY}/a`, decision: `${CANARY}decision`, by: `${CANARY} by`, class: `${CANARY}class`, reasonHash: CANARY, reason: CANARY, ms: 1, rules: [{ rule: `${CANARY} rule {`, kind: 'violation', ms: 1, notes: [`${CANARY}note`, 7], calls: [{ judge: `${CANARY}judge`, model: CANARY, effort: CANARY, task: `${CANARY} task`, kind: CANARY, ms: 1 }, { judge: 'kiro', model: CANARY, ms: 1 }] }] }),
    // A shim line with names outside the forms.
    JSON.stringify({ v: 1, id: 'e'.repeat(16), at: '2026-01-05T11:00:00.000Z', harness: `kiro${CANARY}`, decision: 'deny', by: `probity-kiro:${CANARY} step`, class: CANARY, ms: 1 }),
    // Wrong types at every depth.
    JSON.stringify({ v: 1, id: 'f'.repeat(16), at: '2026-01-05T11:00:00.000Z', decision: 'allow', harness: 5, session: {}, tool: [], file: 5, writes: 'x', missing: 'trace', truncated: 'yes', rules: { rule: CANARY } }),
    JSON.stringify({ v: 1, id: '0'.repeat(16), at: '2026-01-05T11:00:00.000Z', decision: 'allow', rules: [null, 5, 'x', [], { rule: 5, kind: {}, ms: 'x', notes: 'fast-path', calls: { judge: 'kiro' } }, { rule: T, kind: 'pass', ms: 1, calls: [null, 5, { judge: 5, model: {}, task: [], ms: {}, kind: 5 }] }] }),
    // Numbers that are negative, not finite or enormous.
    JSON.stringify({ v: 1, id: '9'.repeat(16), at: '2026-01-05T11:00:00.000Z', decision: 'allow', ms: -1, rules: [{ rule: T, kind: 'pass', ms: -5, calls: [{ judge: 'kiro', task: T, kind: 'pass', ms: -5 }, { judge: 'kiro', task: T, kind: 'pass', ms: 1e308 }, { judge: 'kiro', task: T, kind: 'pass', ms: 'NaN' }] }] }).replace('"ms":"NaN"', '"ms":1e400'),
    // An id, a time or a version of the wrong form, and a line past the cap.
    JSON.stringify({ v: 1, id: `${CANARY}`, at: '2026-01-05T11:00:00.000Z', decision: 'allow' }),
    JSON.stringify({ v: 1, id: '8'.repeat(16), at: `${CANARY}`, decision: 'allow' }),
    JSON.stringify({ v: '1', id: '7'.repeat(16), at: '2026-01-05T11:00:00.000Z', decision: 'allow' }),
    JSON.stringify({ v: 1, id: '6'.repeat(16), at: '2026-01-05T11:00:00.000Z', decision: 'allow', rules: Array.from({ length: 100_000 }, () => ({ rule: T, kind: 'pass', ms: 1 })) }),
    JSON.stringify({ v: 1, id: '5'.repeat(16), at: '2026-01-05T11:00:00.000Z', decision: 'allow', harness: CANARY.repeat(2_000_000) }),
  ]
  const started = Date.now()
  const summary = reportOf(good, ...hostile)
  assert.ok(Date.now() - started < 2_000, 'read in under 2 s')
  const alone = reportOf(good)
  // The good line's figures are all still there; the hostile ones add at most their own.
  assert.equal(taskRow(summary, T)!.policyDenies, taskRow(alone, T)!.policyDenies)
  assert.ok(Number.isFinite(summary.judgeMs) && summary.judgeMs >= alone.judgeMs && summary.judgeMs <= alone.judgeMs + 2, `judge ms ${summary.judgeMs}`)
  assert.deepEqual([summary.decisionLines, summary.skippedLines], [6, 5])
  assert.ok(summary.otherNames >= 10, `${summary.otherNames} names printed as (other)`)
  const out = JSON.stringify(summary) + '\n' + judgeReportLines(summary).join('\n')
  assert.doesNotMatch(out, /CANARY/i)
})

// ---- Fix round (pr4-review.md) ----

const hexId = (n: number) => n.toString(16).padStart(16, '0')
const AT = '2026-01-05T10:00:00.000Z'
const bareLine = (id: string, over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, id, at: AT, harness: 'kiro', tool: 'Write', decision: 'allow', ms: 1, ...over })

test('names that are Object.prototype keys count like any other, in every field that becomes a key or a row (finding 1)', () => {
  const PROTO = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', '__proto__']
  const lines = PROTO.flatMap((name, i) => [
    JSON.stringify({ v: 1, id: hexId(0x100 + i), at: AT, harness: name, tool: name, decision: 'deny', by: name, class: 'policy', ms: 1, rules: [{ rule: name, kind: 'violation', ms: 1, calls: [{ judge: name, model: name, effort: name, task: name, kind: 'violation', ms: 1 }] }] }),
    JSON.stringify({ v: 1, id: hexId(0x200 + i), at: AT, harness: name, tool: name, decision: 'allow', ms: 1, rules: [{ rule: name, kind: 'pass', ms: 1, notes: [name, `kotlin-fast-path-declined:${name}`] }] }),
    JSON.stringify({ v: 1, id: hexId(0x300 + i), at: AT, harness: 'kiro', decision: name, by: `probity-kiro:${name}`, class: name, ms: 1 }),
  ])
  const summary = reportOf(...lines)
  const json = JSON.parse(JSON.stringify(summary))
  for (const record of [json.harnesses, json.decisions]) for (const [key, n] of Object.entries(record)) assert.equal(typeof n, 'number', key)
  assert.deepEqual(json.harnesses, { '(other)': 10, constructor: 2, kiro: 6 })
  assert.deepEqual(json.decisions, { '(other)': 6, allow: 6, deny: 6 })
  assert.deepEqual([taskRow(summary, 'constructor')!.policyDenies, taskRow(summary, 'toString')!.policyDenies, taskRow(summary, 'valueOf')!.judgeCalls], [1, 1, 1])
  assert.equal(summary.judges.find((judge) => judge.label === 'constructor:constructor(constructor)')!.calls, 1)
  assert.deepEqual(summary.shimCalls, [{ by: '(other)', decision: '(other)', class: '(other)', calls: 6, alone: 6 }])
  const text = judgeReportLines(summary).join('\n')
  assert.doesNotMatch(text + JSON.stringify(summary), /native code|function/)
  assert.match(text, /by harness: \(other\) 10, kiro 6, constructor 2;/)
})

test("a decision line's harness is kept only in the writer's form (finding 11)", () => {
  const harnesses = ['claude-code', 'my-host2', 'Kiro', 'kiro.x', 'kiro:x', 'k(x)', 'a'.repeat(33), '9kiro']
  const summary = reportOf(...harnesses.map((harness, i) => bareLine(hexId(i + 1), { harness })))
  assert.deepEqual(summary.harnesses, { '(other)': 6, 'claude-code': 1, 'my-host2': 1 })
})

test('a shim step other than the three late ones never overrules, even when it says error, in either order (mutant: every probity-kiro: step wins)', () => {
  for (const [by, decision, kind] of [['probity-kiro:translate', 'error', 'infra'], ['probity-kiro:no-probity', 'error', 'infra'], ['probity-kiro:edit-missing', 'error', 'payload']] as const) {
    const wrapper = lineOf(DENIED_ENTRY, kiroFacts())
    const shim = shimLine(by, decision, kind)
    for (const lines of [[wrapper, shim], [shim, wrapper]]) {
      const summary = reportOf(...lines)
      assert.deepEqual([summary.decisions, summary.deniedHookCalls, summary.blockedHookCalls, summary.shimDecisions, summary.ignoredShimLines], [{ deny: 1 }, 1, 0, 0, 0], by)
    }
  }
})

test('a shim line of the three late steps overrules only with a timeout or an error, in either order (finding 4)', () => {
  for (const [by, decision] of [['probity-kiro:timeout', 'allow'], ['probity-kiro:error', 'deny'], ['probity-kiro:run', 'allow']] as const) {
    const wrapper = lineOf(DENIED_ENTRY, kiroFacts())
    const shim = shimLine(by, decision, 'infra')
    for (const lines of [[wrapper, shim], [shim, wrapper]]) {
      const summary = reportOf(...lines)
      const what = `${by} ${decision}`
      assert.deepEqual([summary.hookCalls, summary.deniedHookCalls, summary.shimDecisions, summary.ignoredShimLines], [1, 1, 0, 1], what)
      assert.deepEqual([summary.decisions, summary.shimCalls], [{ deny: 1 }, []], what)
      assert.ok(judgeReportLines(summary).some((line) => line.includes('1 Kiro shim line could not overrule its wrapper line')), what)
    }
  }
  assert.ok(!judgeReportLines(reportOf(lineOf(DENIED_ENTRY, kiroFacts()))).some((line) => line.includes('could not overrule')))
})

test('a hook call belongs to a period by its wrapper line, so a pair across a boundary counts once over two periods (finding 5)', () => {
  const wrapper = lineOf(DENIED_ENTRY, kiroFacts(ID, '2026-01-05T10:00:00.000Z'))
  const shim = shimLine('probity-kiro:timeout', 'timeout', 'timeout', { at: '2026-01-05T10:01:00.000Z' })
  const boundary = Date.parse('2026-01-05T10:00:30.000Z')
  for (const lines of [[wrapper, shim], [shim, wrapper]]) {
    const read = (period: { since?: number; until?: number }) => {
      const report = judgeReport(period)
      for (const line of lines) report.add(line)
      return report.summary()
    }
    const first = read({ until: boundary })
    const second = read({ since: boundary })
    assert.deepEqual([first.hookCalls, first.outsidePeriod, first.decisions, first.shimDecisions], [1, 0, { timeout: 1 }, 1])
    assert.deepEqual([second.hookCalls, second.outsidePeriod, second.decisions, second.tasks], [0, 1, {}, []])
    assert.equal(first.hookCalls + second.hookCalls, 1)
  }
  // A shim line alone belongs to the period of its own time, and a duplicate outside the period is still one call.
  const alone = judgeReport({ since: boundary })
  alone.add(shimLine('probity-kiro:timeout', 'timeout', 'timeout', { at: '2026-01-05T10:00:00.000Z' }))
  alone.add(wrapper.replace(ID, hexId(7)))
  alone.add(wrapper.replace(ID, hexId(7)))
  assert.deepEqual([alone.summary().hookCalls, alone.summary().outsidePeriod, alone.summary().duplicateLines], [0, 2, 1])
})

test('two unknown note kinds on one rule count one (other) skip, from either log (finding 6)', () => {
  const { debug, line } = fromBoth(entryOf([step(T, { kind: 'pass', notes: [{ kind: 'unknown-a' }, { kind: 'unknown-b' }, { kind: 'kotlin-fast-path-declined:x' }, { kind: 'kotlin-fast-path-declined:y' }] }, 0)]))
  for (const [mode, summary] of [['debug', debug], ['line', line]] as const) {
    const other = summary.notes.find((note) => note.kind === '(other)' && note.task === T)!
    assert.deepEqual([other.skipped, other.share], [1, 1], mode)
  }
  assert.deepEqual(debug.declines.map((d) => [d.reason, d.writes]), [['(other)', 1]])
  // A difference: the line has merged the unknown names already, so fewer of them are counted as printed (other).
  assert.deepEqual([debug.otherNames, line.otherNames], [4, 1])
})

test('the same lines in another order give the same bytes, as text and as JSON (finding 7)', () => {
  const lines = [
    bareLine(hexId(1), { harness: 'zz-host' }),
    bareLine(hexId(2), { harness: 'claude-code', decision: 'deny', by: 'probity:config', class: 'config' }),
    bareLine(hexId(3), { harness: 'kiro', decision: 'error', by: 'probity-claude:error', class: 'infra' }),
    shimLine('probity-kiro:translate', 'deny', 'payload', { id: hexId(4) }),
    shimLine('probity-kiro:translate', 'error', 'infra', { id: hexId(5) }),
    shimLine('probity-kiro:no-probity', 'allow', 'infra', { id: hexId(6) }),
    shimLine('probity-kiro:no-probity', 'error', 'infra', { id: hexId(7) }),
    shimLine('probity-kiro:bare-probity', 'deny', undefined, { id: hexId(8), missing: ['trace'] }),
    shimLine('probity-kiro:bare-probity', 'allow', undefined, { id: hexId(9), missing: ['trace'] }),
  ]
  const one = reportOf(...lines)
  const other = reportOf(...[...lines].reverse())
  assert.equal(JSON.stringify(other), JSON.stringify(one))
  assert.equal(judgeReportLines(other).join('\n'), judgeReportLines(one).join('\n'))
  assert.deepEqual(Object.keys(one.harnesses), ['claude-code', 'kiro', 'zz-host'])
  assert.deepEqual(one.shimCalls.map((row) => [row.by, row.decision]).slice(0, 2), [['probity-kiro:bare-probity', 'allow'], ['probity-kiro:bare-probity', 'deny']])
})

test("a decision line's time is read only in the writer's form (finding 8)", () => {
  const ats = ['2026', '1', 'Jan 6 2026', '2026-01-05 10:00', '2026-01-05T10:00:00Z', '2026-01-05T10:00:00.000+00:00', '0001-01-01T00:00:00.000Z', '1999-12-31T23:59:59.999Z', '3000-01-01T00:00:00.000Z', '-271821-04-20T00:00:00.000Z', '2026-02-30T00:00:00.000Z', '2026-01-05T25:00:00.000Z']
  const summary = reportOf(...ats.map((at, i) => bareLine(hexId(i + 1), { at })), bareLine(hexId(99), { at: '2999-12-31T23:59:59.999Z' }), bareLine(hexId(98), { at: '2000-01-01T00:00:00.000Z' }))
  assert.deepEqual([summary.decisionLines, summary.hookCalls, summary.skippedLines], [2, 2, ats.length])
  assert.deepEqual([summary.from, summary.to], ['2000-01-01T00:00:00.000Z', '2999-12-31T23:59:59.999Z'])
})

test("a line of 4,095 bytes is read and one of 4,096 is not, and a long line that starts like a decision line is never parsed (findings 9, 12)", () => {
  const padded = (bytes: number, id: string) => {
    const base = JSON.stringify({ v: 1, id, at: AT, decision: 'allow', pad: '' })
    return JSON.stringify({ v: 1, id, at: AT, decision: 'allow', pad: 'x'.repeat(bytes - Buffer.byteLength(base)) })
  }
  assert.equal(Buffer.byteLength(padded(4095, hexId(1))), 4095)
  assert.deepEqual([reportOf(padded(4095, hexId(1))).hookCalls, reportOf(padded(4096, hexId(2))).hookCalls, reportOf(padded(4096, hexId(2))).skippedLines], [1, 0, 1])
  const parse = JSON.parse
  let longParsed = 0
  JSON.parse = ((text: string, ...rest: never[]) => {
    if (text.length > 4095) longParsed++
    return parse(text, ...rest)
  }) as typeof JSON.parse
  try {
    const summary = reportOf(`{"v":1,"id":"${hexId(3)}","pad":"${'['.repeat(1_000_000)}"}`)
    assert.deepEqual([summary.skippedLines, longParsed], [1, 0])
  } finally {
    JSON.parse = parse
  }
})

test('with decisionLogOnly, every line over the cap is skipped unparsed, whatever it begins with; without it, only one that begins like a decision line (finding 26)', () => {
  const line = ` [${'1,'.repeat(5_000)}1]`
  assert.ok(line.length > 4095)
  const parse = JSON.parse
  let longParsed = 0
  JSON.parse = ((text: string, ...rest: never[]) => {
    if (text.length > 4095) longParsed++
    return parse(text, ...rest)
  }) as typeof JSON.parse
  try {
    const only = judgeReport({ decisionLogOnly: true })
    only.add(line)
    assert.deepEqual([only.summary().skippedLines, longParsed], [1, 0])
    const any = judgeReport()
    any.add(line)
    assert.deepEqual([any.summary().skippedLines, longParsed], [1, 1])
  } finally {
    JSON.parse = parse
  }
})

test('another version needs a numeric v other than 1 and a hook id; a debug entry with a v is still a debug entry (findings 13, 22)', () => {
  const summary = reportOf(
    JSON.stringify({ v: 2, x: 1 }),
    JSON.stringify({ v: 2, id: 'not-an-id' }),
    JSON.stringify({ v: 2, id: hexId(1) }),
    JSON.stringify({ v: 3, datetime: '2026-01-05T10:00:00Z', request: {}, response: {}, trace: [step(T, { kind: 'pass' }, 1, [judged(T, 1)])] }),
  )
  assert.deepEqual([summary.otherVersionLines, summary.skippedLines, summary.debugEntries, summary.hookCalls], [1, 3, 1, 1])
})

test("the split goes only to the rule the line's by names, so a cut-off denying rule leaves the remaining deny unsplit (finding 22)", () => {
  const line = JSON.stringify({ v: 1, id: hexId(1), at: AT, decision: 'deny', by: F, class: 'policy', ms: 1, truncated: true, rules: [{ rule: T, kind: 'violation', ms: 1, calls: [{ judge: 'kiro', task: T, kind: 'violation', ms: 1 }] }] })
  const tdd = taskRow(reportOf(line), T)!
  assert.deepEqual([tdd.policyDenies, tdd.infraDenies, tdd.unsplitDenies], [0, 0, 1])
  // A deny Probity's payload step decided, beside a judged violation: the violation stays unsplit.
  const entry = entryOf([step(T, { kind: 'violation', reason: 'Adds two tests.' }, 5, [judged(T, 5, 'violation', 'Adds two tests.')]), { kind: 'parse-failed' }], DAY, DENY_RESPONSE)
  assert.match(lineOf(entry), /"by":"probity:payload"/)
  assert.equal(taskRow(summaryIn('decision', [entry]), T)!.unsplitDenies, 1)
})

test('hook calls blocked by a timeout or an error are counted beside the denies (finding 21)', () => {
  const summary = reportOf(
    lineOf(DENIED_ENTRY, kiroFacts(hexId(1))),
    lineOf(DENIED_ENTRY, kiroFacts(hexId(2))),
    shimLine('probity-kiro:timeout', 'timeout', 'timeout', { id: hexId(2) }),
    shimLine('probity-kiro:error', 'error', 'infra', { id: hexId(3) }),
    bareLine(hexId(4)),
  )
  assert.deepEqual([summary.deniedHookCalls, summary.blockedHookCalls], [1, 2])
  assert.ok(judgeReportLines(summary).some((line) => line.endsWith('hook calls denied: 1 (2 more were blocked by a timeout or an error)')))
  assert.ok(judgeReportLines(reportOf(lineOf(DENIED_ENTRY, kiroFacts()))).some((line) => line.endsWith('hook calls denied: 1')))
})

test('calls() yields each call in time order with what the next figures need, the wrapper facts dropped when the shim decides (findings 18 to 20)', () => {
  const at = (iso: string) => new Date(iso).toISOString()
  const byRule = lineOf(DENIED_ENTRY, { ...kiroFacts(hexId(0xa1), '2026-01-05T09:00:00.000Z'), tree: 'wt-one', agent: 'agent-7' })
  const payloadEntry = entryOf([{ kind: 'parse-failed' }], DAY, DENY_RESPONSE)
  const byStep = lineOf(payloadEntry, kiroFacts(hexId(0xa2), '2026-01-05T09:30:00.000Z'))
  const allowed = lineOf(entryOf([step('shellWriteScreen', { kind: 'pass' }, 1)]), kiroFacts(hexId(0xa3), '2026-01-05T10:05:00.000Z'))
  const overruled = lineOf(DENIED_ENTRY, kiroFacts(hexId(0xc1), '2026-01-05T10:00:00.000Z'))
  const late = shimLine('probity-kiro:timeout', 'timeout', 'timeout', { id: hexId(0xc1), at: at('2026-01-05T10:00:59.000Z') })
  const alone = shimLine('probity-kiro:translate', 'deny', 'payload', { id: hexId(0xb1), at: at('2026-01-05T10:00:00.000Z'), reasonHash: 'abcdefabcdef' })
  for (const lines of [[allowed, late, byRule, alone, overruled, byStep], [byStep, overruled, alone, byRule, late, allowed]]) {
    const report = judgeReport()
    for (const line of lines) report.add(line)
    const calls = [...report.calls()]
    assert.deepEqual(calls.map((call) => call.at), ['09:00', '09:30', '10:00', '10:00', '10:05'].map((time) => Date.parse(`2026-01-05T${time}:00.000Z`)))
    const [rule, stepped, shim, over, allow] = calls
    assert.deepEqual([rule!.decision, rule!.rule, rule!.class, rule!.tree, rule!.agent, rule!.judged, rule!.judgedTasks, rule!.fromShim], ['deny', T, 'policy', 'wt-one', 'agent-7', true, [T], false])
    assert.match(rule!.reasonHash!, /^[0-9a-f]{12}$/)
    assert.deepEqual([stepped!.decision, stepped!.rule, stepped!.class, stepped!.judged], ['deny', undefined, 'payload', false])
    // Two calls at 10:00: the shim line alone (id …b1) before the overruled one (id …c1).
    assert.deepEqual([shim!.decision, shim!.rule, shim!.class, shim!.judged, shim!.judgedTasks, shim!.fromShim, shim!.reasonHash], ['deny', undefined, 'payload', false, [], true, 'abcdefabcdef'])
    assert.deepEqual([over!.decision, over!.rule, over!.reasonHash, over!.class, over!.judged, over!.fromShim, over!.session], ['timeout', undefined, undefined, 'timeout', true, true, SESSION])
    assert.deepEqual([allow!.decision, allow!.rule, allow!.judged, allow!.tree, allow!.agent], ['allow', undefined, false, undefined, undefined])
  }
})

test("calls() keeps tree and agent only in the forms the wrapper writes", () => {
  const report = judgeReport()
  report.add(bareLine(hexId(1), { tree: 'ok-tree', agent: 'sub.agent:1' }))
  report.add(bareLine(hexId(2), { tree: 'bad tree', agent: 'bad agent' }))
  assert.deepEqual([...report.calls()].map((call) => [call.tree, call.agent]), [['ok-tree', 'sub.agent:1'], [undefined, undefined]])
})

// ---- The new figures (#267, fifth slice) ----

const S = 'shellWriteScreen'
const HASH = 'aaaaaaaaaaaa'
const minute = (n: number) => new Date(Date.parse(AT) + n * 60_000).toISOString()
/** A wrapper line for the figures: a write to src/A.kt in session s1 of the main tree, allowed, at AT plus `n` minutes, unless `over` says otherwise. */
const figure = (n: number, over: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, id: hexId(0x1000 + n), at: minute(n), harness: 'claude-code', session: 's1', tree: 'main', tool: 'Write', file: 'src/A.kt', decision: 'allow', ms: 1, ...over })
const judgedRule = (rule: string, kind: 'pass' | 'violation' = 'pass') => ({ rule, kind, ms: 1, calls: [{ judge: 'kiro', task: rule, kind, ms: 1 }] })
/** What a line says when `rule` denied: judged unless `judge` is false, with a class and a reason hash. */
const deniedBy = (rule: string, { hash = HASH, kind = 'policy', judge = true }: { hash?: string; kind?: string; judge?: boolean } = {}) => ({
  decision: 'deny',
  by: rule,
  class: kind,
  reasonHash: hash,
  reasonLen: 5,
  rules: [judge ? judgedRule(rule, 'violation') : { rule, kind: kind === 'rule-error' ? 'error' : 'violation', ms: 1 }],
})
const allowedJudged = (...rules: string[]) => ({ rules: rules.map((rule) => judgedRule(rule)) })
const weekRow = (week: string, task: string, counts: { denies: number; noJudge?: number; policy?: number; infra?: number; ruleError?: number; unsplit?: number }) =>
  ({ week, task, noJudge: 0, policy: 0, infra: 0, ruleError: 0, unsplit: 0, ...counts })

test('denials per rule per ISO week: one row per week and task, split by the class the call ended with, the week turning on Monday 00:00 UTC', () => {
  const lines = [
    figure(0, { at: '2026-01-11T23:59:59.999Z', ...deniedBy(T) }),
    figure(1, { at: '2026-01-05T10:00:00.000Z', ...deniedBy(`kotlinFastPath(${T})`, { kind: 'judge-unavailable' }) }),
    figure(2, { at: '2026-01-12T00:00:00.000Z', ...deniedBy(T, { kind: 'infra' }) }),
    figure(3, { at: '2026-01-12T01:00:00.000Z', ...deniedBy(F, { judge: false }) }),
    figure(4, { at: '2026-01-12T02:00:00.000Z', ...deniedBy(F, { kind: 'rule-error', judge: false }) }),
    figure(5, { at: '2026-01-12T03:00:00.000Z', ...allowedJudged(T) }),
  ]
  const expected = [
    weekRow('2026-W02', T, { denies: 2, policy: 1, infra: 1 }),
    weekRow('2026-W03', F, { denies: 2, noJudge: 1, ruleError: 1 }),
    weekRow('2026-W03', T, { denies: 1, infra: 1 }),
  ]
  assert.deepEqual(reportOf(...lines).denialWeeks, expected)
  assert.deepEqual(reportOf(...[...lines].reverse()).denialWeeks, expected)
  // A call the shim's timeout overruled and a deny by Probity's payload step are no rule's denial.
  const none = reportOf(figure(0, deniedBy(T)), shimLine('probity-kiro:timeout', 'timeout', 'timeout', { id: hexId(0x1000), at: minute(0) }), figure(1, { decision: 'deny', by: 'probity:payload', class: 'payload' }))
  assert.deepEqual(none.denialWeeks, [])
  // A denying rule the cut line lost from its rules has no class column.
  assert.deepEqual(reportOf(figure(0, { ...deniedBy(T), rules: [], truncated: true })).denialWeeks, [weekRow('2026-W02', T, { denies: 1, unsplit: 1 })])
})

test('denials per rule per ISO week are the same from debug entries as from their decision lines', () => {
  const unjudged = "Probity's AI judge (enforceTdd) returned no verdict, so this write was NOT judged."
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Probity: ${reason}` } })
  const judgedDeny = (reason: string) => step(T, { kind: 'violation', reason }, 5, [judged(T, 5, 'violation', reason)])
  const entries = [
    entryOf([judgedDeny('Adds two tests.')], '2026-01-11T23:59:59.999Z', deny('Adds two tests.')),
    entryOf([judgedDeny(unjudged)], '2026-01-12T00:00:00.000Z', deny(unjudged)),
    entryOf([step(S, { kind: 'pass' }, 0), step(F, { kind: 'violation', reason: 'Drifts.' }, 0)], '2026-01-12T01:00:00.000Z', deny('Drifts.')),
    entryOf([{ kind: 'rule-failed', rule: F, reason: 'boom', durationMs: 1 }], '2026-01-12T02:00:00.000Z', deny('boom')),
    // Probity's payload step denied: no rule's denial, in either log.
    entryOf([judgedDeny('Adds two tests.'), { kind: 'parse-failed' }], '2026-01-12T03:00:00.000Z', DENY_RESPONSE),
    // An allow is no denial, whatever the trace holds.
    entryOf([judgedDeny('Adds two tests.')], '2026-01-12T04:00:00.000Z', {}),
  ]
  const expected = [
    weekRow('2026-W02', T, { denies: 1, policy: 1 }),
    weekRow('2026-W03', F, { denies: 2, noJudge: 1, ruleError: 1 }),
    weekRow('2026-W03', T, { denies: 1, infra: 1 }),
  ]
  assert.deepEqual(summaryIn('debug', entries).denialWeeks, expected)
  assert.deepEqual(summaryIn('decision', entries).denialWeeks, expected)
})

const writeRow = (judged: number, denied: number, shimDecided = 0) => ({ judged, denied, shimDecided, rate: judged ? denied / judged : null })

test('the denial rate per judged write: write tools and shell commands apart, per task, a shim-decided call counted and not denied, other calls left out', () => {
  const lines = [
    figure(1, allowedJudged(T)),
    figure(2, deniedBy(T)),
    figure(3, { tool: 'Bash', file: undefined, writes: ['src/B.kt'], ...allowedJudged(T) }),
    // A write no judge saw.
    figure(4, { rules: [{ rule: T, kind: 'pass', ms: 1 }] }),
    // Two tasks judged it and the second denied.
    figure(5, { ...deniedBy(F), rules: [judgedRule(T), judgedRule(F, 'violation')] }),
    // The shim's timeout decided it.
    figure(6, allowedJudged(T)),
    shimLine('probity-kiro:timeout', 'timeout', 'timeout', { id: hexId(0x1006), at: minute(6) }),
    // Judged, but not writes: a read, and a command that writes nothing.
    figure(7, { tool: 'Read', ...allowedJudged(T) }),
    figure(8, { tool: 'Bash', file: undefined, ...deniedBy(T) }),
  ]
  const expected = {
    writeTool: writeRow(4, 2, 1),
    shellCommand: writeRow(1, 0),
    total: writeRow(5, 2, 1),
    tasks: [{ task: T, judged: 5, denied: 1, rate: 0.2 }, { task: F, judged: 1, denied: 1, rate: 1 }],
  }
  assert.deepEqual(reportOf(...lines).judgedWrites, expected)
  assert.deepEqual(reportOf(...[...lines].reverse()).judgedWrites, expected)
})

const repeatRow = (denials: number, repeats: number, sessions: number, task = T) => ({ task, denials, repeats, sessions })

test('repeat denials: the same rule and reason hash again for one harness, session and agent', () => {
  const repeatsOf = (...lines: string[]) => reportOf(...lines).repeatDenials
  const placed = (...rows: ReturnType<typeof repeatRow>[]) => ({ tasks: rows, unplaced: 0 })
  assert.deepEqual(repeatsOf(figure(1, deniedBy(T)), figure(2, deniedBy(T))), placed(repeatRow(2, 1, 1)))
  const thrice = [figure(1, deniedBy(T)), figure(2, deniedBy(T)), figure(3, deniedBy(T))]
  assert.deepEqual(repeatsOf(...thrice), placed(repeatRow(3, 2, 1)))
  assert.deepEqual(repeatsOf(...[...thrice].reverse()), placed(repeatRow(3, 2, 1)))
  assert.deepEqual(repeatsOf(figure(1, deniedBy(T)), figure(2, { ...deniedBy(T), session: 's2' })), placed(repeatRow(2, 0, 0)), 'two sessions')
  assert.deepEqual(repeatsOf(figure(1, deniedBy(T)), figure(2, deniedBy(T, { hash: 'bbbbbbbbbbbb' }))), placed(repeatRow(2, 0, 0)), 'another hash')
  assert.deepEqual(repeatsOf(figure(1, deniedBy(T)), figure(2, { ...deniedBy(T), harness: 'kiro' })), placed(repeatRow(2, 0, 0)), 'two harnesses')
  assert.deepEqual(repeatsOf(figure(1, deniedBy(T)), figure(2, { ...deniedBy(T), agent: 'a1' })), placed(repeatRow(2, 0, 0)), 'a sub-agent and its root')
  assert.deepEqual(repeatsOf(figure(1, deniedBy(T)), figure(2, deniedBy(F))), placed(repeatRow(1, 0, 0, F), repeatRow(1, 0, 0)), 'another rule, same hash')
  const twoSessions = [figure(1, deniedBy(T)), figure(2, deniedBy(T)), figure(3, { ...deniedBy(T), session: 's2' }), figure(4, { ...deniedBy(T), session: 's2' })]
  assert.deepEqual(repeatsOf(...twoSessions), placed(repeatRow(4, 2, 2)))
  // Not placed: no session, no hash.
  assert.deepEqual(repeatsOf(figure(1, { ...deniedBy(T), session: undefined }), figure(2, { ...deniedBy(T), reasonHash: undefined }), figure(3, deniedBy(T))), { tasks: [repeatRow(1, 0, 0)], unplaced: 2 })
})

const nextRow = (counts: { denials: number; allowedWriteTool?: number; allowedShell?: number; sameRule?: number; otherRule?: number; otherDecision?: number; none?: number }, task = T) =>
  ({ task, allowedWriteTool: 0, allowedShell: 0, sameRule: 0, otherRule: 0, otherDecision: 0, none: 0, ...counts })

test('the next write to the same file after a denial: each outcome', () => {
  const nextOf = (...lines: string[]) => reportOf(...lines).nextWrites
  const only = (...rows: ReturnType<typeof nextRow>[]) => ({ tasks: rows, unplaced: 0 })
  const deny = figure(1, deniedBy(T))
  assert.deepEqual(nextOf(deny, figure(2)), only(nextRow({ denials: 1, allowedWriteTool: 1 })), 'allowed by a write tool')
  assert.deepEqual(nextOf(deny, figure(2, deniedBy(T))), only(nextRow({ denials: 2, sameRule: 1, none: 1 })), 'the same deny')
  assert.deepEqual(nextOf(deny, figure(2, deniedBy(F))), only(nextRow({ denials: 1, none: 1 }, F), nextRow({ denials: 1, otherRule: 1 })), "another rule's deny")
  assert.deepEqual(nextOf(deny, figure(2, { tool: 'Bash', file: undefined, writes: ['src/A.kt'] })), only(nextRow({ denials: 1, allowedShell: 1 })), 'allowed by a shell command')
  const shellDeny = figure(1, { tool: 'Bash', file: undefined, writes: ['src/A.kt', 'src/B.kt'], ...deniedBy(S, { judge: false }) })
  assert.deepEqual(nextOf(shellDeny, figure(2, { file: 'src/B.kt' })), only(nextRow({ denials: 1, allowedWriteTool: 1 }, S)), 'a shell deny of two files, then the second written')
  assert.deepEqual(nextOf(deny, figure(2, { decision: 'timeout', by: 'probity-claude:timeout', class: 'timeout' })), only(nextRow({ denials: 1, otherDecision: 1 })), 'a timeout')
  assert.deepEqual(nextOf(deny), only(nextRow({ denials: 1, none: 1 })), 'no later write')
  assert.deepEqual(nextOf(deny, figure(2, { session: 's2' })), only(nextRow({ denials: 1, none: 1 })), 'two sessions')
  assert.deepEqual(nextOf(deny, figure(2, { harness: 'kiro' })), only(nextRow({ denials: 1, none: 1 })), 'two harnesses')
  assert.deepEqual(nextOf(deny, figure(2, { tree: 'wt-x' })), only(nextRow({ denials: 1, none: 1 })), 'two trees')
  assert.deepEqual(nextOf(deny, figure(2, { agent: 'a1' })), only(nextRow({ denials: 1, allowedWriteTool: 1 })), 'a sub-agent of the same root session')
  assert.deepEqual(nextOf(deny, figure(2, { file: 'src/B.kt' })), only(nextRow({ denials: 1, none: 1 })), 'another file')
  // The earliest later write, and only a write: a read of the file is passed over.
  assert.deepEqual(nextOf(deny, figure(2), figure(3, deniedBy(T))), only(nextRow({ denials: 2, allowedWriteTool: 1, none: 1 })), 'the earliest')
  assert.deepEqual(nextOf(deny, figure(2, { tool: 'Read' }), figure(3, deniedBy(T))), only(nextRow({ denials: 2, sameRule: 1, none: 1 })), 'a read passed over')
})

test('"the same rule" is the same task, in repeats and next writes alike, however the rule is wrapped (findings 4 and 10)', () => {
  const placed = (...rows: ReturnType<typeof repeatRow>[]) => ({ tasks: rows, unplaced: 0 })
  const only = (...rows: ReturnType<typeof nextRow>[]) => ({ tasks: rows, unplaced: 0 })
  // One file, one hash: denied by the task, then by a wrapper of it, then by the task again.
  const wrapped = reportOf(figure(1, deniedBy(T)), figure(2, deniedBy(`kotlinFastPath(${T})`)), figure(3, deniedBy(T)))
  assert.deepEqual(wrapped.repeatDenials, placed(repeatRow(3, 2, 1)))
  assert.deepEqual(wrapped.nextWrites, only(nextRow({ denials: 3, sameRule: 2, none: 1 })))
  // Two rules whose names print as (other) are still two rules.
  const other = '(other)'
  const unprinted = reportOf(figure(1, deniedBy('_firstProjectRule')), figure(2, deniedBy('_secondProjectRule')))
  assert.deepEqual(unprinted.repeatDenials, placed(repeatRow(2, 0, 0, other)))
  assert.deepEqual(unprinted.nextWrites, only(nextRow({ denials: 2, otherRule: 1, none: 1 }, other)))
  // The same such rule twice is one rule.
  const again = reportOf(figure(1, deniedBy('_firstProjectRule')), figure(2, deniedBy('_firstProjectRule')))
  assert.deepEqual(again.repeatDenials, placed(repeatRow(2, 1, 1, other)))
  assert.deepEqual(again.nextWrites, only(nextRow({ denials: 2, sameRule: 1, none: 1 }, other)))
})

// PR 5, second review, finding 15 (case P): the writer hashed the marker
// `(outside)` too, so every path outside every tree read as one file.
test('with hashed paths, a denial and a later write that name only (outside) give the same next writes as plain paths (finding 15)', () => {
  const key = Buffer.alloc(32, 7)
  const calls = [
    { tool: 'Bash', file: undefined, writes: ['(outside)'], ...deniedBy(S, { judge: false }) },
    { tool: 'Bash', file: undefined, writes: ['(outside)'], ...allowedJudged(T) },
    deniedBy(T),
    allowedJudged(T),
  ]
  const plain = calls.map((over, n) => figure(n + 1, over))
  const hashed = plain.map((line) => JSON.stringify(withHashedPaths(JSON.parse(line), key)))
  assert.notEqual(JSON.parse(hashed[2]!).file, 'src/A.kt')
  const expected = { tasks: [nextRow({ denials: 1, allowedWriteTool: 1 })], unplaced: 1 }
  assert.deepEqual(reportOf(...plain).nextWrites, expected)
  assert.deepEqual(reportOf(...hashed).nextWrites, expected)
})

test('NotebookEdit and MultiEdit are write tools, and a missing tree is a tree of its own, apart from main (finding 6)', () => {
  const tools = reportOf(figure(1, { tool: 'NotebookEdit', ...deniedBy(T) }), figure(2, { tool: 'MultiEdit', ...allowedJudged(T) }))
  assert.deepEqual([tools.judgedWrites.writeTool, tools.judgedWrites.shellCommand], [writeRow(2, 1), writeRow(0, 0)])
  assert.deepEqual(tools.nextWrites, { tasks: [nextRow({ denials: 1, allowedWriteTool: 1 })], unplaced: 0 })
  const nextOf = (...lines: string[]) => reportOf(...lines).nextWrites.tasks
  assert.deepEqual(nextOf(figure(1, { tree: undefined, ...deniedBy(T) }), figure(2)), [nextRow({ denials: 1, none: 1 })], 'no tree, then main')
  assert.deepEqual(nextOf(figure(1, deniedBy(T)), figure(2, { tree: undefined })), [nextRow({ denials: 1, none: 1 })], 'main, then no tree')
  assert.deepEqual(nextOf(figure(1, { tree: undefined, ...deniedBy(T) }), figure(2, { tree: undefined })), [nextRow({ denials: 1, allowedWriteTool: 1 })], 'no tree twice')
})

test('a debug trace with two violations: the last is the denying rule (finding 6)', () => {
  const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Probity: Drifts.' } }
  const entry = entryOf([step(T, { kind: 'violation', reason: 'Adds two tests.' }, 5, [judged(T, 5, 'violation', 'Adds two tests.')]), step(F, { kind: 'violation', reason: 'Drifts.' }, 0)], AT, deny)
  assert.deepEqual(summaryIn('debug', [entry]).denialWeeks, [weekRow('2026-W02', F, { denies: 1, noJudge: 1 })])
})

test('the class footnote is true for one denial and for many, and for a denying rule whose line has a result but no usable class (finding 9)', () => {
  const cut = (n: number) => figure(n, { ...deniedBy(T), rules: [], truncated: true })
  const config = figure(3, deniedBy(T, { kind: 'config' }))
  assert.deepEqual(reportOf(config).denialWeeks, [weekRow('2026-W02', T, { denies: 1, unsplit: 1 })])
  assert.ok(judgeReportLines(reportOf(config)).includes('  1 denial is in no class column: its line gives no class for the denying rule'))
  assert.ok(judgeReportLines(reportOf(cut(1), cut(2), config)).includes('  3 denials are in no class column: their lines give no class for the denying rule'))
})

test('repeat denials and next writes with only unplaced denials print their heading and footnote and no table (finding 6)', () => {
  const text = judgeReportLines(reportOf(figure(1, { session: undefined, ...deniedBy(T) })))
  const after = (heading: string) => text[text.indexOf(heading) + 1]
  assert.equal(after(NEW_HEADINGS[2]!), '  1 denial had no session or no reason hash and is not counted here')
  assert.equal(after(NEW_HEADINGS[3]!), '  1 denial named no file or had no session and is not counted here')
  for (const legend of NEXT_LEGEND) assert.ok(!text.includes(legend), legend)
})

test('the next write: the same result in any order of lines or files, calls at one time ordered by id, and denials that cannot be placed counted', () => {
  const lines = [
    figure(1, deniedBy(T)),
    figure(2, { id: hexId(0x21) }),
    figure(2, { id: hexId(0x20), ...deniedBy(T) }),
    figure(3, { session: 's2', ...deniedBy(F) }),
    figure(4, { session: 's2', tool: 'Bash', file: undefined, writes: ['src/A.kt'] }),
    figure(5, { file: undefined, ...deniedBy(T) }),
    figure(6, { session: undefined, ...deniedBy(T) }),
    figure(7, { file: '(outside)', ...deniedBy(T) }),
  ]
  // At 10:02 the deny (…20) comes before the allow (…21): the first deny meets the same rule, the second the allow.
  const expected = { tasks: [nextRow({ denials: 2, sameRule: 1, allowedWriteTool: 1 }), nextRow({ denials: 1, allowedShell: 1 }, F)], unplaced: 3 }
  const read = (order: string[][]) => {
    const report = judgeReport()
    for (const file of order) for (const line of file) report.add(line)
    return report.summary().nextWrites
  }
  assert.deepEqual(read([lines]), expected)
  assert.deepEqual(read([[...lines].reverse()]), expected)
  assert.deepEqual(read([lines.slice(4), lines.slice(0, 4)]), expected)
  assert.deepEqual(read([lines.filter((_, i) => i % 2), lines.filter((_, i) => !(i % 2)).reverse()]), expected)
})

test('the next write is looked for inside the period only: a denial whose next write falls after --until shows none', () => {
  const report = judgeReport({ until: Date.parse(minute(2)) })
  for (const line of [figure(1, deniedBy(T)), figure(2)]) report.add(line)
  assert.deepEqual(report.summary().nextWrites, { tasks: [nextRow({ denials: 1, none: 1 })], unplaced: 0 })
})

test('planted sessions, files, hashes and rule names reach no output, a rule name outside the form prints (other), and a call names at most six files', () => {
  const rule = 'x(9CANARYrule)'
  const planted = [
    figure(1, { session: 'CANARY-session', file: 'CANARY/file.kt', ...deniedBy(rule, { hash: 'cafe0123cafe' }) }),
    figure(2, { session: 'CANARY-session', tool: 'Bash', file: undefined, writes: ['CANARY/file.kt', 'CANARY/2', 'CANARY/3', 'CANARY/4', 'CANARY/5'], ...deniedBy(rule, { hash: 'cafe0123cafe' }) }),
    figure(3, { session: 'CANARY-session', agent: 'CANARY-agent', file: 'CANARY/5' }),
    figure(4, { session: 'CANARY-session', tree: 'CANARYtree', file: 'CANARY/file.kt' }),
    // Six writes is more than a line holds: the call names no file.
    figure(5, { tool: 'Bash', file: undefined, writes: Array.from({ length: 6 }, (_, i) => `CANARY/${i}`), ...deniedBy(T) }),
    // A rule name outside the chain form is no rule.
    figure(6, deniedBy(`${CANARY} rule`)),
  ]
  const summary = reportOf(...planted)
  const other = '(other)'
  assert.deepEqual(summary.denialWeeks, [weekRow('2026-W02', other, { denies: 2, policy: 2 }), weekRow('2026-W02', T, { denies: 1, policy: 1 })])
  assert.deepEqual(summary.repeatDenials, { tasks: [repeatRow(2, 1, 1, other), repeatRow(1, 0, 0)], unplaced: 0 })
  assert.deepEqual(summary.nextWrites, { tasks: [nextRow({ denials: 2, sameRule: 1, allowedWriteTool: 1 }, other)], unplaced: 1 })
  assert.ok(summary.otherNames > 0)
  const out = JSON.stringify(summary) + '\n' + judgeReportLines(summary).join('\n')
  assert.doesNotMatch(out, /CANARY|cafe0123cafe/i)
})

test('100,000 denials of one file in one session, each naming five files, are read in a few seconds', () => {
  const report = judgeReport()
  const started = Date.now()
  const writes = ['src/A.kt', 'src/B.kt', 'src/C.kt', 'src/D.kt', 'src/E.kt']
  for (let i = 0; i < 100_000; i++) report.add(figure(0, { id: hexId(0x100000 + i), tool: 'Bash', file: undefined, writes, ...deniedBy(T) }))
  const summary = report.summary()
  const elapsed = Date.now() - started
  assert.ok(elapsed < 15_000, `${elapsed} ms`)
  assert.deepEqual(summary.repeatDenials.tasks, [repeatRow(100_000, 99_999, 1)])
  assert.deepEqual(summary.nextWrites.tasks, [nextRow({ denials: 100_000, sameRule: 99_999, none: 1 })])
  assert.deepEqual(summary.denialWeeks, [weekRow('2026-W02', T, { denies: 100_000, policy: 100_000 })])
})

const DECISION_LINES_ONLY = 'Judged writes, repeat denials and next writes come from decision lines only, not from debug entries'
const NEW_HEADINGS = [
  'Judged writes (write calls that asked a judge; denied: by a rule or a step, not a Kiro shim line):',
  'Judged writes by task (writes the task asked a judge about; denied: by that task):',
  'Repeat denials (the same rule and reason hash again, for one harness, session and agent):',
  'The next write to a denied file (same harness, session and tree, any agent; by time, then id):',
]
const WEEK_HEADING = 'Denials by rule and ISO week (hook calls each rule denied, by the class the call ended with):'

test('a debug log alone: the three decision-line figures are empty and their sections absent, with one line saying why', () => {
  const summary = summaryIn('debug', [DENIED_ENTRY])
  assert.deepEqual(summary.judgedWrites, { writeTool: writeRow(0, 0), shellCommand: writeRow(0, 0), total: writeRow(0, 0), tasks: [] })
  assert.deepEqual(summary.repeatDenials, { tasks: [], unplaced: 0 })
  assert.deepEqual(summary.nextWrites, { tasks: [], unplaced: 0 })
  assert.deepEqual(summary.denialWeeks, [weekRow('2026-W02', T, { denies: 1, policy: 1 })])
  const text = judgeReportLines(summary)
  assert.ok(text.includes(DECISION_LINES_ONLY), text.join('\n'))
  assert.ok(text.includes(WEEK_HEADING))
  for (const heading of NEW_HEADINGS) assert.ok(!text.includes(heading), heading)
  const lines = judgeReportLines(reportOf(lineOf(DENIED_ENTRY, kiroFacts())))
  assert.ok(!lines.includes(DECISION_LINES_ONLY))
})

/** A task name as long as a real project's longest: every new table must still fit 100 columns with it (finding 1). */
const LONG = 'withAThirtyTwoCharacterTaskNames'
const NEXT_LEGEND = [
  '  tool, shell: an allowed write, made by a write tool or by a shell command',
  '  same rule: denied by the same task, however wrapped; other rule: denied by another',
  '  other: another decision; none: no later write in the period',
]

test('the four sections print in the text report under 100 columns, with a 32-character task in every table, and each is left out when it has nothing to show', () => {
  assert.equal(LONG.length, 32)
  const lines = [
    figure(1, deniedBy(T)),
    figure(2, deniedBy(T)),
    figure(3, { tool: 'Bash', file: undefined, writes: ['src/A.kt'], ...allowedJudged(T) }),
    figure(4, { file: undefined, session: undefined, ...deniedBy(T, { hash: 'bbbbbbbbbbbb' }) }),
    figure(5, { ...deniedBy(T), rules: [], truncated: true, file: 'src/B.kt' }),
    figure(6, { file: 'src/L.kt', ...deniedBy(LONG) }),
  ]
  const text = judgeReportLines(reportOf(...lines))
  const at = (heading: string) => text.indexOf(heading)
  for (const heading of [WEEK_HEADING, ...NEW_HEADINGS]) assert.ok(at(heading) > 0, heading)
  assert.ok(at('By ISO week:') < at(WEEK_HEADING), 'after the existing sections')
  const table = (heading: string, rows = 2) => text.slice(at(heading) + 1, at(heading) + 1 + rows).map((line) => line.trim().split(/\s{2,}/))
  assert.deepEqual(table(WEEK_HEADING, 3), [['week', 'task', 'denies', 'no judge', 'policy', 'infra', 'rule error'], ['2026-W02', T, '4', '0', '3', '0', '0'], ['2026-W02', LONG, '1', '0', '1', '0', '0']])
  assert.deepEqual(table(NEW_HEADINGS[0]!), [['writes', 'judged', 'denied', 'deny rate', 'shim decided'], ['write tool', '3', '3', '100.0%', '0']])
  assert.deepEqual(table(NEW_HEADINGS[1]!, 3), [['task', 'judged', 'denied', 'deny rate'], [T, '3', '2', '66.7%'], [LONG, '1', '1', '100.0%']])
  assert.deepEqual(table(NEW_HEADINGS[2]!, 3), [['task', 'denials', 'repeats', 'sessions with a repeat'], [T, '3', '2', '1'], [LONG, '1', '0', '0']])
  assert.deepEqual(table(NEW_HEADINGS[3]!, 3), [['task', 'denials', 'tool', 'shell', 'same rule', 'other rule', 'other', 'none'], [T, '3', '0', '1', '1', '0', '0', '1'], [LONG, '1', '0', '0', '0', '0', '0', '1']])
  for (const line of [
    '  1 denial is in no class column: its line gives no class for the denying rule',
    '  1 denial had no session or no reason hash and is not counted here',
    ...NEXT_LEGEND,
    '  1 denial named no file or had no session and is not counted here',
  ]) assert.ok(text.includes(line), line)
  // The new sections, at least; the task table was wider before them.
  for (const line of text.slice(at(WEEK_HEADING))) assert.ok(line.length <= 100, `${line.length}: ${line}`)
  const quiet = judgeReportLines(reportOf(figure(1, { rules: [{ rule: S, kind: 'pass', ms: 1 }] })))
  for (const heading of [WEEK_HEADING, ...NEW_HEADINGS]) assert.ok(!quiet.includes(heading), heading)
})
