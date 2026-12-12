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
import { NOTE_KINDS, judgeReport } from './judge-report.ts'
import { withJudgeTask, withJudgeTasks } from './judge-task.ts'
import { claudeJudge, judgeChain, kiroJudge, type KiroRun } from './kiro-judge.ts'
import { anchorEntries } from './scoping.ts'
import { judgeReportLines } from '../scripts/judge-format.ts'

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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

/** The trace Probity's `--debug` log holds for one write, from the real engine. */
async function traceOf(specs: Spec[], together: boolean, { tasks = CONCURRENT_JUDGE_TASKS, limit }: { tasks?: readonly string[]; limit?: number } = {}): Promise<Step[]> {
  const collector = createAgentCallCollector(judges)
  const labelled = withJudgeTasks(specs.map((spec) => ({ files: ['src/**'], rules: [asRule(spec)] })))
  const entries = together ? concurrentJudges(labelled, { tasks, root: ROOT, ...(limit && { limit }) }) : labelled
  const out = await evaluate(WRITE, anchorEntries(entries, ROOT), { agent: collector.agent } as RuleContext, collector.hooks)
  return collector.enrichTrace(out.trace) as Step[]
}

function summaryOf(...traces: unknown[][]) {
  const report = judgeReport()
  for (const trace of traces) report.add(JSON.stringify({ datetime: '2026-01-05T10:00:00Z', request: {}, response: {}, trace }))
  return report.summary()
}
const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) < 45, `${what}: ${actual} is not near ${expected}`)
const taskRow = (summary: ReturnType<typeof summaryOf>, task: string) => summary.tasks.find((row) => row.task === task)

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

test('option on, the first rule denies: its own time only, and the others are calls of rules never reached (case B)', async () => {
  const trace = await traceOf([{ task: T, ms: 300, deny: true }, { task: A, ms: 100 }, { task: F, ms: 200 }], true)
  assert.equal(trace.length, 1)
  assert.equal(trace[0]!.agentCalls!.length, 3, 'Probity files all three calls under the rule it waited for')
  const summary = summaryOf(trace)
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.evaluations, tdd.policyDenies, tdd.judgeCalls], [1, 1, 1])
  near(tdd.judgeMs, 300, 'TDD time')
  for (const [task, ms] of [[A, 100], [F, 200]] as const) {
    const row = taskRow(summary, task)!
    assert.deepEqual([row.evaluations, row.judgedPasses, row.judgeCalls], [0, 0, 1], task)
    near(row.judgeMs, ms, task)
  }
  assert.equal(summary.unreachedCalls, 2)
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 3: 1 }])
  near(together.judgeMs, 600, 'summed')
  near(together.longestMs, 300, 'longest')
  near(together.waitedMs!, 300, 'waited')
})

test('option on, a rule started early denies after the first rule: read as together, each with its own time (case C2)', async () => {
  const trace = await traceOf([{ task: T, ms: 100 }, { task: A, ms: 300, deny: true }, { task: F, ms: 400 }], true)
  const summary = summaryOf(trace)
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 2: 1 }])
  near(together.judgeMs, 400, 'summed')
  near(together.longestMs, 300, 'longest')
  near(together.waitedMs!, 300, 'waited')
  near(taskRow(summary, T)!.judgeMs, 100, 'TDD time')
  const acceptance = taskRow(summary, A)!
  assert.deepEqual([acceptance.policyDenies, acceptance.judgeCalls], [1, 1])
  near(acceptance.judgeMs, 300, 'acceptance time')
})

test('option on, rules started early that asked no judge are not judged (case G)', async () => {
  const specs: Spec[] = [{ task: T, ms: 300 }, { task: A }, { task: F }, { task: P }]
  for (const together of [true, false]) {
    const summary = summaryOf(await traceOf(specs, together))
    assert.deepEqual(summary.tasks.map((row) => [row.task, row.judgedPasses, row.judgeCalls]), [[T, 1, 1]], `option ${together ? 'on' : 'off'}`)
    assert.equal(summary.otherEvaluations, 3)
    assert.equal(summary.multiJudge.serial, null)
    assert.equal(summary.multiJudge.together, null)
  }
})

test('option off, a retried judge before a deterministic deny reads as serial (case I)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100, retries: 1 }, { task: A, ms: 50 }, { task: F, deterministicDeny: true }], false))
  assert.equal(summary.multiJudge.together, null)
  const serial = summary.multiJudge.serial!
  assert.deepEqual([serial.hookCalls, serial.byJudges], [1, { 2: 1 }])
  near(serial.judgeMs, 250, 'summed')
  near(serial.longestMs, 200, 'longest')
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.judgedPasses, tdd.judgeCalls], [1, 2])
  near(tdd.judgeMs, 200, 'TDD time')
  near(taskRow(summary, A)!.judgeMs, 50, 'acceptance time')
  const fidelity = taskRow(summary, F)
  assert.equal(fidelity, undefined, 'a deterministic deny of a task that asked no judge is left out of the task table')
  // ...and counted in the table of denies with no judge call instead (#266).
  assert.deepEqual(summary.noJudgeDenies.map(({ rule, evaluations, denies }) => [rule, evaluations, denies]), [[F, 1, 1]])
  assert.equal(summary.otherEvaluations, 0)
})

// A log written before verdicts named their task.
const untagged = (ms: number, verdict = { kind: 'pass', reason: '' }) => ({ durationMs: ms, verdict })
const step = (rule: string, result: object, durationMs: number, agentCalls?: object[]) => ({ kind: 'rule-evaluated', rule, result, durationMs, ...(agentCalls && { agentCalls }) })

test('a hook call logged before verdicts named their task is read where its calls are filed, and one that ran together is counted', () => {
  const summary = summaryOf([
    step(T, { kind: 'pass' }, 300, [untagged(300), untagged(100)]),
    step(A, { kind: 'pass', notes: [{ kind: 'started-early', callMs: 100 }] }, 0),
  ])
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.judgedPasses, tdd.judgeCalls, tdd.judgeMs], [1, 2, 400])
  assert.equal(taskRow(summary, A), undefined, 'no call is filed under it, so it is not judged')
  assert.equal(summary.untaggedTogether, 1)
})

test("a task's columns add up to its evaluations less the rules that failed", () => {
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

test("a note's share is of the writes the rule decided, not of every write in its block", () => {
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

test('a judge is labelled from its meta, and a verdict logged before Claude named itself still reads as Claude', () => {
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

test('note kinds and decline reasons print only when this package defines them', () => {
  const summary = summaryOf([
    step(T, { kind: 'pass', notes: [{ kind: 'fast-path' }, { kind: 'com.example.billing.Ledger' }] }, 0),
    step(A, { kind: 'pass', notes: [{ kind: 'kotlin-fast-path-declined:test-class-disabled' }, { kind: 'kotlin-fast-path-declined:CustomerLedger' }] }, 0),
  ])
  assert.deepEqual(summary.notes.map((note) => note.kind).sort(), ['(other)', 'fast-path'])
  assert.deepEqual(summary.declines.map((decline) => decline.reason).sort(), ['(other)', 'test-class-disabled'])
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

test('a write near midnight UTC on a Sunday falls in its ISO week in UTC, whatever the local zone', () => {
  const at = (datetime: string) => {
    const report = judgeReport()
    report.add(JSON.stringify({ datetime, request: {}, response: {}, trace: [step(T, { kind: 'pass' }, 1, [untagged(1)])] }))
    return report.summary().weeks.map((week) => week.week)
  }
  // Sunday evening UTC, already Monday east of UTC.
  assert.deepEqual(at('2026-01-11T20:00:00Z'), ['2026-W02'])
  assert.deepEqual(at('2026-01-12T00:30:00+02:00'), ['2026-W02'])
  // Monday early UTC, still Sunday west of UTC.
  assert.deepEqual(at('2026-01-12T03:00:00Z'), ['2026-W03'])
})

test('a rule that failed counts as an evaluation', () => {
  const summary = summaryOf([step(T, { kind: 'pass', notes: [{ kind: 'fast-path' }] }, 0), { kind: 'rule-failed', rule: T, durationMs: 1 }])
  assert.equal(taskRow(summary, T)!.evaluations, 2)
})

test('negative and non-finite durations count as 0', () => {
  const summary = summaryOf([step(T, { kind: 'pass' }, -5000, [untagged(-5000), untagged(Number.NaN), { durationMs: 1e400, verdict: { kind: 'pass' } }])])
  assert.equal(summary.judgeMs, 0)
  assert.equal(taskRow(summary, T)!.judgeMs, 0)
})

test('a second question a rule asks under its own task makes the rule judged, and two entries of one rule count their calls once', () => {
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

test('the extraction check passing a TDD write is a judged pass of the TDD task, with the option off and on (cases 4a, 4b)', async () => {
  for (const together of [false, true]) {
    const on = `option ${together ? 'on' : 'off'}`
    const summary = summaryOf(await traceOf([{ task: T, ms: 100, second: EXTRACTION }, { task: A, ms: 50 }], together))
    const tdd = taskRow(summary, T)!
    assert.ok(tdd, on)
    assert.deepEqual([tdd.evaluations, tdd.judgedPasses, tdd.skipped, tdd.judgeCalls], [1, 1, 0, 0], on)
    const extraction = taskRow(summary, EXTRACTION)!
    assert.deepEqual([extraction.evaluations, extraction.judgeCalls], [0, 1], on)
    near(extraction.judgeMs, 100, `extraction time, ${on}`)
    assert.deepEqual(summary.notes.map((note) => [note.kind, note.task, note.skipped, note.judged]), [['extraction-under-green', T, 0, 1]], on)
    assert.deepEqual(summary.weeks.map((week) => [week.skips, week.judgedEvaluations]), [[0, 2]], on)
    assert.equal(summary.unreachedCalls, 0, on)
    assert.ok(!judgeReportLines(summary).some((line) => line.includes('no rule of its hook call')), on)
    assert.equal(summary.taggedTogether, together ? 1 : 0, on)
  }
})

test('the extraction check finding new behaviour is a policy deny of the TDD task, not a deny with no judge', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100, second: EXTRACTION, deny: true }], false))
  const tdd = taskRow(summary, T)!
  assert.ok(tdd)
  assert.deepEqual([tdd.evaluations, tdd.policyDenies, tdd.unjudgedDenies, tdd.judgeCalls], [1, 1, 0, 0])
  assert.equal(summary.unreachedCalls, 0)
})

const NO_TASK_LINE = 'ran together with calls from a judge that names no task (a log from before this release, or a judge other than kiroJudge and claudeJudge)'

test("option on, a judge that names no task: each call read on its own, the unnamed one under the rule it is filed under (case 3a)", async () => {
  const trace = await traceOf([{ task: T, ms: 300 }, { task: A, ms: 100, judge: 'custom' }, { task: F, ms: 200 }], true)
  assert.equal(trace[0]!.agentCalls!.length, 3, 'Probity files all three calls under the rule it waited for')
  const summary = summaryOf(trace)
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.judgedPasses, tdd.judgeCalls], [1, 2])
  near(tdd.judgeMs, 400, 'TDD time: its own 300 ms and the unnamed 100 ms filed under it')
  assert.equal(taskRow(summary, A), undefined, 'no call names it and none is filed under it')
  const fidelity = taskRow(summary, F)!
  assert.deepEqual([fidelity.judgedPasses, fidelity.judgeCalls], [1, 1])
  near(fidelity.judgeMs, 200, 'fidelity time')
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 2: 1 }])
  near(together.judgeMs, 600, 'summed')
  near(together.longestMs, 400, 'longest')
  near(together.waitedMs!, 300, 'waited')
  assert.deepEqual([summary.untaggedTogether, summary.unreachedCalls], [1, 0])
  assert.ok(judgeReportLines(summary).includes(`  1 hook call ${NO_TASK_LINE}: those calls' time is counted under the rule that waited`))
})

test('option on, a judge that names no task and the first rule denies: read as together and counted in the line (case 3b)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 300, deny: true }, { task: A, ms: 100, judge: 'custom' }, { task: F, ms: 200 }], true))
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.policyDenies, tdd.judgeCalls], [1, 2])
  near(tdd.judgeMs, 400, 'TDD time')
  const fidelity = taskRow(summary, F)!
  assert.deepEqual([fidelity.evaluations, fidelity.judgeCalls], [0, 1])
  near(fidelity.judgeMs, 200, 'fidelity time')
  assert.equal(summary.multiJudge.serial, null)
  near(summary.multiJudge.together!.waitedMs!, 300, 'waited')
  assert.deepEqual([summary.untaggedTogether, summary.unreachedCalls], [1, 1])
})

test('option on, Kiro down and a fallback to a judge that names no task: the unnamed call counts where it is filed (case 3d)', async () => {
  // The fallback ends before the first rule, so Probity files it there and the log cannot tell it apart.
  const early = await traceOf([{ task: T, ms: 300 }, { task: A, ms: 100, judge: 'fallbackCustom' }], true)
  const unnamed = early[0]!.agentCalls!.filter((call) => call.verdict.meta?.task === undefined)
  assert.equal(unnamed.length, 1, 'the fallback call is filed under the first rule')
  let summary = summaryOf(early)
  assert.deepEqual([taskRow(summary, T)!.judgedPasses, taskRow(summary, T)!.judgeCalls], [1, 2])
  near(taskRow(summary, T)!.judgeMs, 300 + unnamed[0]!.durationMs, 'TDD time')
  assert.equal(summary.untaggedTogether, 1)
  assert.ok(judgeReportLines(summary).some((line) => line.includes(NO_TASK_LINE)))
  // The fallback ends after the first rule, so it is filed under its own rule and the first keeps its own time.
  summary = summaryOf(await traceOf([{ task: T, ms: 100 }, { task: A, ms: 300, judge: 'fallbackCustom' }], true))
  assert.deepEqual([taskRow(summary, T)!.judgedPasses, taskRow(summary, T)!.judgeCalls], [1, 1])
  near(taskRow(summary, T)!.judgeMs, 100, 'TDD keeps its own time')
  assert.deepEqual([taskRow(summary, A)!.judgedPasses, taskRow(summary, A)!.judgeCalls], [1, 1])
  assert.equal(summary.untaggedTogether, 1)
})

test("option on with a project's own tasks list, the first rule denies: read as together (case 2a)", async () => {
  const [X, Y] = ['enforceProjectRule', 'enforceOtherProjectRule']
  const summary = summaryOf(await traceOf([{ task: X, ms: 300, deny: true }, { task: Y, ms: 100 }], true, { tasks: [X, Y] }))
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.equal(together.hookCalls, 1)
  near(together.judgeMs, 400, 'summed')
  near(together.waitedMs!, 300, 'waited')
  near(taskRow(summary, X)!.judgeMs, 300, 'first rule time')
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

test("option off, a project rule's second question under its own task reads as serial (case 5a)", async () => {
  const summary = summaryOf(await traceOf([{ task: 'enforceProjectRule', ms: 80, second: 'projectSecondQuestion' }, { task: A, ms: 50 }], false))
  assert.equal(summary.multiJudge.together, null)
  assert.equal(summary.taggedTogether, 0)
  const serial = summary.multiJudge.serial!
  assert.deepEqual([serial.hookCalls, serial.byJudges], [1, { 2: 1 }])
  near(serial.judgeMs, 130, 'summed')
  near(serial.longestMs, 80, 'longest')
  assert.equal(summary.unreachedCalls, 1)
  assert.ok(judgeReportLines(summary).some((line) => line.includes('no rule of its hook call ran under') && line.includes("a second question of a project's own rule")))
})

test('option off, a rule asking its judge two questions at once reads as serial (case 1d)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100, parallel: 2 }, { task: A, ms: 50 }], false))
  assert.equal(summary.multiJudge.together, null)
  assert.equal(summary.taggedTogether, 0)
  const serial = summary.multiJudge.serial!
  near(serial.judgeMs, 250, 'summed')
  near(serial.longestMs, 200, 'longest')
})

test('option on with a limit of 1, the middle rule denies: read as together (case 1e)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 100 }, { task: A, ms: 300, deny: true }, { task: F, ms: 200 }], true, { limit: 1 }))
  assert.equal(summary.multiJudge.serial, null)
  const together = summary.multiJudge.together!
  assert.deepEqual([together.hookCalls, together.byJudges], [1, { 2: 1 }])
  near(together.judgeMs, 400, 'summed')
  near(together.longestMs, 300, 'longest')
  near(together.waitedMs!, 400, 'waited')
  assert.deepEqual([summary.taggedTogether, summary.unreachedCalls], [1, 0])
})

test('option on, only judges that set no meta and the first rule denies: neither signal is there, so it reads as serial (the stated limit)', async () => {
  const summary = summaryOf(await traceOf([{ task: T, ms: 300, deny: true, judge: 'custom' }, { task: A, ms: 100, judge: 'custom' }], true))
  assert.deepEqual([summary.taggedTogether, summary.untaggedTogether], [0, 0])
  assert.equal(summary.multiJudge.together, null)
  const tdd = taskRow(summary, T)!
  assert.deepEqual([tdd.policyDenies, tdd.judgeCalls], [1, 2], 'both calls are filed under the rule that waited')
})

test('a TDD rule asking the extraction judge and then the TDD judge is one judged task in the multi-judge figures (cases 4e, 4f)', async () => {
  const tdd: Spec = { task: T, ms: 100, second: EXTRACTION, secondMs: 60 }
  let summary = summaryOf(await traceOf([tdd], false))
  assert.deepEqual([summary.multiJudge.serial, summary.multiJudge.together], [null, null], 'case 4e is not a multi-judge hook call')
  near(taskRow(summary, EXTRACTION)!.judgeMs, 60, 'the extraction row keeps its time')
  near(taskRow(summary, T)!.judgeMs, 100, 'TDD time')
  summary = summaryOf(await traceOf([tdd, { task: A, ms: 50 }], false))
  assert.equal(summary.multiJudge.together, null)
  const serial = summary.multiJudge.serial!
  assert.deepEqual([serial.hookCalls, serial.byJudges], [1, { 2: 1 }])
  near(serial.judgeMs, 210, 'summed')
  near(serial.longestMs, 160, 'longest')
  assert.ok(taskRow(summary, EXTRACTION), 'the task table keeps the extraction row')
})
