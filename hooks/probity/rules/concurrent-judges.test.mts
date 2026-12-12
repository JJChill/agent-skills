// The judges of one write, run at the same time instead of one after
// another (issue #265), with the engine's verdict unchanged.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import type { Action, Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import {
  CONCURRENT_JUDGE_TASKS,
  STARTED_EARLY_NOTE,
  concurrentJudges,
  concurrentRole,
} from './concurrent-judges.ts'
import { judgeCancelSignal, whenReached } from './judge-call.ts'
import { taskOf } from './judge-task.ts'
import { judgeChain, kiroJudge } from './kiro-judge.ts'
import { anchorEntries, anchorGlob } from './scoping.ts'

// Probity's own engine, which the package does not export.
type Outcome = {
  decision: { kind: 'allow' } | { kind: 'block'; reason: string }
  trace: { kind: string; rule: string; result?: RuleResult; reason?: string }[]
}
const engineUrl = new URL('./engine.js', pathToFileURL(createRequire(import.meta.url).resolve('@nizos/probity')))
const { evaluate: engineEvaluate } = (await import(engineUrl.href)) as {
  evaluate: (action: Action, entries: readonly RuleEntry[], ctx?: RuleContext) => Promise<Outcome>
}
// As Probity loads a config: block globs anchored at the config's directory.
const evaluate = (action: Action, entries: readonly RuleEntry[], ctx?: RuleContext) =>
  engineEvaluate(action, anchorEntries(entries, ROOT), ctx)

const ROOT = '/repo'
const write = (path = `${ROOT}/src/Main.kt`): Action => ({ kind: 'write', path, content: 'x' })

// A clock the test advances: a rule that "takes 30 ms" resolves when
// the clock reaches 30, so timings are exact and no test sleeps.
function virtualClock() {
  let now = 0
  const timers: { at: number; fire: () => void }[] = []
  return {
    now: () => now,
    sleep: (ms: number) => new Promise<void>((fire) => timers.push({ at: now + ms, fire })),
    async run<T>(work: Promise<T>): Promise<T> {
      let done = false
      work.then(() => (done = true), () => (done = true))
      for (let idle = 0; !done; ) {
        await new Promise((resolve) => setImmediate(resolve))
        if (done) break
        timers.sort((a, b) => a.at - b.at)
        const next = timers.shift()
        if (next) {
          now = next.at
          next.fire()
          idle = 0
        } else if (++idle > 50) throw new Error('nothing left to run, but the work has not finished')
      }
      return work
    },
  }
}

type Log = { started: string[]; finished: string[]; aborted: string[]; running: number; most: number }
const newLog = (): Log => ({ started: [], finished: [], aborted: [], running: 0, most: 0 })

// A judged rule named after a task the wrapper manages.
function judged(
  name: string,
  ms: number,
  clock: ReturnType<typeof virtualClock>,
  log: Log,
  outcome: RuleResult | 'throw' | 'off-contract' = { kind: 'pass' },
  // Reject on a cancel, as kiroJudge does, instead of running on.
  { honourAbort = false } = {},
): Rule {
  const rule = async () => {
    log.started.push(name)
    log.running++
    log.most = Math.max(log.most, log.running)
    const signal = judgeCancelSignal()
    signal?.addEventListener('abort', () => log.aborted.push(name))
    try {
      if (honourAbort && signal) {
        await Promise.race([
          clock.sleep(ms),
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
        ])
      } else await clock.sleep(ms)
    } finally {
      log.running--
      log.finished.push(name)
    }
    if (outcome === 'throw') throw new Error(`${name} broke`)
    if (outcome === 'off-contract') return { kind: 'maybe' } as unknown as RuleResult
    return outcome
  }
  Object.defineProperty(rule, 'name', { value: name })
  return rule
}

function screen(name: string, log: Log, outcome: RuleResult = { kind: 'pass' }): Rule {
  const rule = () => {
    log.started.push(name)
    return outcome
  }
  Object.defineProperty(rule, 'name', { value: name })
  return rule
}

const deny = (reason: string): RuleResult => ({ kind: 'violation', reason })
const TASKS = ['judgeA', 'judgeB', 'judgeC']

// The engine's outcome with the wrapper off and on, and how long each waited.
async function bothWays(build: (clock: ReturnType<typeof virtualClock>, log: Log) => RuleEntry[], limit?: number) {
  const offClock = virtualClock()
  const offLog = newLog()
  const off = await offClock.run(evaluate(write(), build(offClock, offLog)))
  const onClock = virtualClock()
  const onLog = newLog()
  const entries = concurrentJudges(build(onClock, onLog), { tasks: TASKS, root: ROOT, limit })
  const on = await onClock.run(evaluate(write(), entries))
  return { off, on, offMs: offClock.now(), onMs: onClock.now(), offLog, onLog }
}

// The trace without the started-early note, which is the one thing the option adds.
const withoutNote = (outcome: Outcome) =>
  outcome.trace.map((entry) => {
    if (entry.result?.kind !== 'pass') return entry
    const notes = (entry.result.notes ?? []).filter((note) => note.kind !== STARTED_EARLY_NOTE)
    const { notes: _, ...rest } = entry.result
    return { ...entry, result: notes.length ? { ...rest, notes } : rest, durationMs: 0 }
  })
const comparable = (outcome: Outcome) => ({
  decision: outcome.decision,
  trace: withoutNote(outcome).map((entry) => ({ ...entry, durationMs: 0 })),
})

test('three slow judges: the engine waits about as long as the slowest, and all start before the first ends', async () => {
  const { off, on, offMs, onMs, onLog } = await bothWays((clock, log) => [
    { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
    { files: ['src/**'], rules: [judged('judgeB', 50, clock, log)] },
    { files: ['src/**'], rules: [judged('judgeC', 40, clock, log)] },
  ])
  assert.equal(offMs, 120)
  assert.equal(onMs, 50)
  assert.deepEqual(onLog.started, ['judgeA', 'judgeB', 'judgeC'])
  assert.equal(onLog.most, 3, 'all three were running at once')
  assert.deepEqual(comparable(on), comparable(off))
  assert.deepEqual(
    on.trace.map((entry) => entry.result?.kind === 'pass' && entry.result.notes?.map((note) => note.kind)),
    [undefined, [STARTED_EARLY_NOTE], [STARTED_EARLY_NOTE]],
    'only the rules started before the engine reached them carry the note',
  )
})

test('the note on a rule started early gives its own call time, from its start to its end', async () => {
  for (const limit of [undefined, 1]) {
    const clock = virtualClock()
    const log = newLog()
    const entries = concurrentJudges(
      [
        { files: ['src/**'], rules: [judged('judgeA', 300, clock, log)] },
        { files: ['src/**'], rules: [judged('judgeB', 100, clock, log)] },
        { files: ['src/**'], rules: [judged('judgeC', 200, clock, log)] },
      ],
      { tasks: TASKS, root: ROOT, limit, now: clock.now },
    )
    const outcome = await clock.run(evaluate(write(), entries))
    assert.equal(clock.now(), limit === 1 ? 600 : 300)
    // Under a limit, the time waiting in the queue is not the call's.
    assert.deepEqual(
      outcome.trace.map((entry) => entry.result?.kind === 'pass' && entry.result.notes),
      [undefined, [{ kind: STARTED_EARLY_NOTE, callMs: 100 }], [{ kind: STARTED_EARLY_NOTE, callMs: 200 }]],
      `limit ${limit}`,
    )
  }
})

const scenarios: [string, (RuleResult | 'throw' | 'off-contract')[]][] = [
  ['all pass', [{ kind: 'pass' }, { kind: 'pass' }, { kind: 'pass' }]],
  ['the first denies', [deny('A says no'), { kind: 'pass' }, { kind: 'pass' }]],
  // The later judge finishes first: the engine must still report the middle one.
  ['the middle denies while a later one would also deny', [{ kind: 'pass' }, deny('B says no'), deny('C says no')]],
  ['the last denies', [{ kind: 'pass' }, { kind: 'pass' }, deny('C says no')]],
  ['a rule throws', [{ kind: 'pass' }, 'throw', { kind: 'pass' }]],
  ['a rule returns something off the contract', [{ kind: 'pass' }, 'off-contract', deny('C says no')]],
]
for (const [title, outcomes] of scenarios) {
  test(`same decision, reason, violator and trace order with the option on and off: ${title}`, async () => {
    const { off, on } = await bothWays((clock, log) => [
      { files: ['src/**'], rules: [judged('judgeA', 30, clock, log, outcomes[0])] },
      { files: ['src/**'], rules: [judged('judgeB', 50, clock, log, outcomes[1])] },
      { files: ['src/**'], rules: [judged('judgeC', 10, clock, log, outcomes[2])] },
    ])
    assert.deepEqual(comparable(on), comparable(off))
  })
}

test('a deterministic rule before the first managed rule denies: no managed rule is started', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(
    [
      { files: ['src/**'], rules: [screen('wall', log, deny('wall says no'))] },
      { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
      { files: ['src/**'], rules: [judged('judgeB', 30, clock, log)] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  const outcome = await clock.run(evaluate(write(), entries))
  assert.deepEqual(outcome.decision, { kind: 'block', reason: 'wall says no' })
  assert.deepEqual(log.started, ['wall'])
})

test('a deterministic rule between two managed rules denies: its violation is reported and the later early call is cancelled', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(
    [
      { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
      { files: ['src/**'], rules: [screen('between', log, deny('between says no'))] },
      { files: ['src/**'], rules: [judged('judgeB', 100, clock, log, deny('B says no'))] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  const outcome = await clock.run(evaluate(write(), entries))
  assert.deepEqual(outcome.decision, { kind: 'block', reason: 'between says no' })
  assert.equal(outcome.trace.at(-1)?.rule, 'between')
  assert.deepEqual(log.aborted, ['judgeB'])
})

test('a rule whose block does not match the write is not started', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(
    [
      { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
      { files: ['docs/**'], rules: [judged('judgeB', 30, clock, log)] },
      { files: ['src/**', '!src/Main.kt'], rules: [judged('judgeC', 30, clock, log)] },
      // Anchored at the root, as Probity's loadConfig anchors it: it matches.
      { files: ['src/*.kt'], rules: [judged('judgeC', 30, clock, log)] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  await clock.run(evaluate(write(), entries))
  assert.deepEqual(log.started, ['judgeA', 'judgeC'])
})

test('an early call that rejects, for a rule the engine never reaches, is no unhandled rejection', async () => {
  const unhandled: unknown[] = []
  const listener = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', listener)
  try {
    const clock = virtualClock()
    const log = newLog()
    const entries = concurrentJudges(
      [
        { files: ['src/**'], rules: [judged('judgeA', 30, clock, log, deny('A says no'))] },
        { files: ['src/**'], rules: [judged('judgeB', 5, clock, log, 'throw')] },
      ],
      { tasks: TASKS, root: ROOT },
    )
    const outcome = await clock.run(evaluate(write(), entries))
    assert.deepEqual(outcome.decision, { kind: 'block', reason: 'A says no' })
    assert.deepEqual(log.finished, ['judgeB', 'judgeA'], 'the rejection happened before the deny')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', listener)
  }
})

test('after a deny, every early call still running is cancelled', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(
    [
      { files: ['src/**'], rules: [judged('judgeA', 10, clock, log, deny('A says no'))] },
      { files: ['src/**'], rules: [judged('judgeB', 100, clock, log)] },
      { files: ['src/**'], rules: [judged('judgeC', 100, clock, log)] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  await clock.run(evaluate(write(), entries))
  assert.deepEqual(log.aborted, ['judgeB', 'judgeC'])
})

// The engine anchors relative globs at another directory than the
// wrapper's root, so a `src/**` block is predicted to match the write
// and the engine skips it. `**` globs match either way.
const OTHER_ROOT = '/other'
const evaluateMispredicted = (action: Action, entries: readonly RuleEntry[], ctx?: RuleContext) =>
  engineEvaluate(action, anchorEntries(entries, OTHER_ROOT), ctx)

const mispredictedMiddle = (clock: ReturnType<typeof virtualClock>, log: Log, msB: number, honourAbort: boolean): RuleEntry[] => [
  { files: ['**/*.kt'], rules: [judged('judgeA', 10, clock, log, { kind: 'pass' }, { honourAbort })] },
  { files: ['src/**'], rules: [judged('judgeB', msB, clock, log, { kind: 'pass' }, { honourAbort })] },
  { files: ['**/*.kt'], rules: [judged('judgeC', 50, clock, log, { kind: 'pass' }, { honourAbort })] },
  { files: ['**/*.kt'], rules: [judged('judgeD', 50, clock, log, { kind: 'pass' }, { honourAbort })] },
]
const FOUR = [...TASKS, 'judgeD']

test('a call the engine went past is cancelled when it reaches a later rule', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(mispredictedMiddle(clock, log, 100, false), { tasks: FOUR, root: ROOT })
  const outcome = await clock.run(evaluateMispredicted(write(), entries))
  assert.deepEqual(outcome.decision, { kind: 'allow' })
  assert.deepEqual(log.aborted, ['judgeB'])
})

test('a call the engine went past, cancelled, does not cancel the calls for later rules', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(mispredictedMiddle(clock, log, 100, true), { tasks: FOUR, root: ROOT })
  const outcome = await clock.run(evaluateMispredicted(write(), entries))
  assert.deepEqual(outcome.decision, { kind: 'allow' })
  assert.deepEqual(outcome.trace.map((entry) => entry.rule), ['judgeA', 'judgeC', 'judgeD'])
  assert.deepEqual(log.started, ['judgeA', 'judgeB', 'judgeC', 'judgeD'], 'each judge started once')
  assert.equal(clock.now(), 50, 'as long as the slowest call, as when no call is cancelled')
})

test('under a limit, a call the engine went past frees its place even if it runs on', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(mispredictedMiddle(clock, log, 1_000, false), { tasks: FOUR, root: ROOT, limit: 1 })
  const outcome = await clock.run(evaluateMispredicted(write(), entries))
  assert.deepEqual(outcome.decision, { kind: 'allow' })
  assert.equal(clock.now(), 110, 'the serial time: the write does not wait for the 1,000 ms call')
})

test('the same action evaluated again with another context starts its calls again', async () => {
  const clock = virtualClock()
  const log = newLog()
  const action = write()
  // Answers with the context it was given, so the result shows which evaluation's call it is.
  const fromContext: Rule = async function judgeC(_action, ctx) {
    log.started.push('judgeC')
    await clock.sleep(100)
    const verdict = await ctx!.agent!.reason('PROMPT')
    return { kind: 'violation', reason: verdict.reason }
  }
  const answering = (reason: string): RuleContext => ({ agent: { reason: async () => ({ kind: 'violation', reason }) } })
  const entries = concurrentJudges(
    [
      { files: ['**/*.kt'], rules: [judged('judgeA', 30, clock, log)] },
      { files: ['src/**'], rules: [fromContext] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  // The trailing block is predicted to match and the engine skips it, so its call is left running.
  const first = await clock.run(evaluateMispredicted(action, entries, answering('first')))
  assert.deepEqual(first.decision, { kind: 'allow' })
  const second = await clock.run(evaluate(action, entries, answering('second')))
  assert.deepEqual(second.decision, { kind: 'block', reason: 'second' })
  assert.deepEqual(log.started, ['judgeA', 'judgeC', 'judgeA', 'judgeC'])
})

test('a state write queued by a call that is then cancelled never lands', async () => {
  const run = async (concurrent: boolean) => {
    const clock = virtualClock()
    const log = newLog()
    const writes: string[] = []
    // Queues its state early, then waits on a slower judge, as judgeChain does when its first judge is down.
    const chainLike: Rule = async function judgeD() {
      await clock.sleep(2)
      whenReached(() => writes.push('judgeD'))
      await clock.sleep(50)
      return { kind: 'pass' }
    }
    const raw: RuleEntry[] = [
      { files: ['**/*.kt'], rules: [judged('judgeA', 10, clock, log)] },
      // Predicted to match, skipped by the engine: its deny at 5 ms cancels the calls after it.
      { files: ['src/**'], rules: [judged('judgeB', 5, clock, log, deny('B says no'))] },
      { files: ['**/*.kt'], rules: [judged('judgeC', 20, clock, log)] },
      { files: ['**/*.kt'], rules: [chainLike] },
    ]
    const entries = concurrent ? concurrentJudges(raw, { tasks: FOUR, root: ROOT }) : raw
    const outcome = await clock.run(evaluateMispredicted(write(), entries))
    return { decision: outcome.decision, writes }
  }
  const off = await run(false)
  const on = await run(true)
  assert.deepEqual(on, off)
  assert.deepEqual(on.writes, ['judgeD'])
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
// Polls, so a slow start on a loaded machine has time, and a fast one costs nothing.
async function waitUntil(done: () => boolean, ms = 30_000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await pause(10)
}

// A stand-in for kiro-cli that starts a grandchild, records both pids
// in a file of its own (renamed into place, so it is never read half
// written), and answers late. `ignoreTerm` makes both ignore SIGTERM.
function standIn(dir: string, ignoreTerm = false): string {
  const fake = join(dir, 'fake-judge')
  const trap = ignoreTerm ? "trap '' TERM\n" : ''
  writeFileSync(fake, `#!/bin/sh\n${trap}sleep 30 &\necho "$$ $!" > '${dir}/tmp-'$$\nmv '${dir}/tmp-'$$ '${dir}/pids-'$$\nwait\n`)
  chmodSync(fake, 0o755)
  return fake
}
const recordedPids = (dir: string) =>
  readdirSync(dir)
    .filter((file) => file.startsWith('pids-'))
    .flatMap((file) => readFileSync(join(dir, file), 'utf8').trim().split(' ').map(Number))

test('a cancelled kiro-cli run leaves no live process and no judge state', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'concurrent-judges-'))
  const fake = standIn(dir)
  const stateFile = join(dir, 'judge-chain.json')
  const status = join(dir, 'status.jsonl')
  const savedDeadline = process.env.PROBITY_HOOK_DEADLINE_MS
  const savedStatus = process.env.PROBITY_JUDGE_STATUS
  delete process.env.PROBITY_HOOK_DEADLINE_MS
  process.env.PROBITY_JUDGE_STATUS = status
  try {
    const agent = judgeChain([kiroJudge({ command: fake, cwd: join(dir, 'cwd'), timeoutMs: 60_000 })], { stateFile })
    const askJudge: Rule = async function judgeB(_action, ctx) {
      const verdict = await ctx!.agent!.reason('PROMPT')
      return verdict.kind === 'pass' ? { kind: 'pass' } : { kind: 'violation', reason: verdict.reason }
    }
    const denyOnceStarted: Rule = async function judgeA() {
      await waitUntil(() => recordedPids(dir).length > 0)
      return deny('A says no')
    }
    const entries = concurrentJudges(
      [
        { files: ['src/**'], rules: [denyOnceStarted] },
        { files: ['src/**'], rules: [askJudge] },
      ],
      { tasks: TASKS, root: ROOT },
    )
    const outcome = await evaluate(write(), entries, { agent })
    assert.deepEqual(outcome.decision, { kind: 'block', reason: 'A says no' })
    const [shell, sleeper] = recordedPids(dir)
    await waitUntil(() => !alive(shell!) && !alive(sleeper!), 5_000)
    assert.equal(alive(shell!), false, 'the stand-in is gone')
    assert.equal(alive(sleeper!), false, 'the process it started is gone')
    await pause(50)
    assert.equal(existsSync(stateFile), false, 'no judge-unavailable state was written')
    assert.doesNotMatch(readFileSync(status, 'utf8'), /"event":"answer"/, 'no answer was recorded')
  } finally {
    for (const pid of recordedPids(dir)) if (alive(pid)) process.kill(pid, 'SIGKILL')
    if (savedDeadline === undefined) delete process.env.PROBITY_HOOK_DEADLINE_MS
    else process.env.PROBITY_HOOK_DEADLINE_MS = savedDeadline
    if (savedStatus === undefined) delete process.env.PROBITY_JUDGE_STATUS
    else process.env.PROBITY_JUDGE_STATUS = savedStatus
  }
})

// In a child process that exits as soon as `evaluate` resolves, as
// Probity's bin does, with a judge call still running: the engine
// skipped its block, which the wrapper predicted to match. With
// `queued`, two more calls wait behind it under `limit: 1`. A rule
// before them waits until the running call's stand-in has started.
function exitChild(dir: string, fake: string, queued: boolean): string {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  return `(async () => {
    const { concurrentJudges } = await import(${url('./concurrent-judges.ts')})
    const { judgeChain, kiroJudge } = await import(${url('./kiro-judge.ts')})
    const { anchorEntries } = await import(${url('./scoping.ts')})
    const { evaluate } = await import(${JSON.stringify(engineUrl.href)})
    const fs = await import('node:fs')
    const dir = ${JSON.stringify(dir)}
    const agent = judgeChain([kiroJudge({ command: ${JSON.stringify(fake)}, cwd: dir + '/cwd', timeoutMs: 60000 })], { stateFile: dir + '/judge-chain.json' })
    const named = (name, body) => Object.defineProperty(body, 'name', { value: name })
    const ask = (name) => named(name, async (_action, ctx) => {
      const verdict = await ctx.agent.reason('PROMPT')
      return verdict.kind === 'pass' ? { kind: 'pass' } : { kind: 'violation', reason: verdict.reason }
    })
    const started = () => fs.readdirSync(dir).some((file) => file.startsWith('pids-'))
    const entries = [
      { files: ['**/*.kt'], rules: [named('judgeA', async () => ({ kind: 'pass' }))] },
      { files: ['**/*.kt'], rules: [named('waitForJudge', async () => {
        for (let i = 0; i < 3000 && !started(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
        return { kind: 'pass' }
      })] },
      ...['judgeB', 'judgeC', 'judgeD'].slice(0, ${queued ? 3 : 1}).map((name) => ({ files: ['src/**'], rules: [ask(name)] })),
    ]
    const wrapped = concurrentJudges(entries, { tasks: ['judgeA', 'judgeB', 'judgeC', 'judgeD'], root: '/repo'${queued ? ', limit: 1' : ''} })
    const outcome = await evaluate({ kind: 'write', path: '/repo/src/Main.kt', content: 'x' }, anchorEntries(wrapped, '/other'), { agent })
    fs.writeFileSync(dir + '/outcome.json', JSON.stringify(outcome.decision))
    process.exit(0)
  })()`
}

for (const queued of [false, true]) {
  for (const ignoreTerm of [false, true]) {
    const title = `${queued ? 'one judge call running and two queued' : 'a judge call left running'}${ignoreTerm ? ', with a judge that ignores SIGTERM' : ''}`
    test(`at exit, ${title}: no process is left`, { skip: process.platform === 'win32' }, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'concurrent-judges-exit-'))
      const fake = standIn(dir, ignoreTerm)
      const env = { ...process.env, PROBITY_JUDGE_STATUS: join(dir, 'status.jsonl') }
      delete env.PROBITY_HOOK_DEADLINE_MS
      try {
        const child = spawn(process.execPath, ['--import', 'tsx', '-e', exitChild(dir, fake, queued)], { env, stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
        const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
        assert.equal(code, 0, stderr)
        assert.deepEqual(JSON.parse(readFileSync(join(dir, 'outcome.json'), 'utf8')), { kind: 'allow' })
        const pids = recordedPids(dir)
        assert.equal(pids.length, 2, 'one stand-in started, and the queued calls did not')
        await waitUntil(() => pids.every((pid) => !alive(pid)), 5_000)
        assert.deepEqual(pids.filter(alive), [], 'the stand-in and the process it started are gone')
        assert.equal(existsSync(join(dir, 'judge-chain.json')), false, 'no judge-unavailable state was written')
        const asks = readFileSync(join(dir, 'status.jsonl'), 'utf8').match(/"event":"ask"/g) ?? []
        assert.equal(asks.length, 1, 'nothing queued was started while the process exited')
      } finally {
        for (const pid of recordedPids(dir)) if (alive(pid)) process.kill(pid, 'SIGKILL')
      }
    })
  }
}

test('a state write in an early call waits until the engine reaches the rule, and is dropped if it never does', async () => {
  const clock = virtualClock()
  const writes: string[] = []
  const recording = (name: string, ms: number, outcome: RuleResult): Rule => {
    const rule = async () => {
      await clock.sleep(ms)
      whenReached(() => writes.push(name))
      return outcome
    }
    Object.defineProperty(rule, 'name', { value: name })
    return rule
  }
  const entries = (outcomeA: RuleResult) =>
    concurrentJudges(
      [
        { files: ['src/**'], rules: [recording('judgeA', 30, outcomeA)] },
        { files: ['src/**'], rules: [recording('judgeB', 10, { kind: 'pass' })] },
      ],
      { tasks: TASKS, root: ROOT },
    )
  await clock.run(evaluate(write(), entries({ kind: 'pass' })))
  assert.deepEqual(writes, ['judgeA', 'judgeB'], 'in preset order, as serially')
  writes.length = 0
  await clock.run(evaluate(write(), entries(deny('A says no'))))
  assert.deepEqual(writes, ['judgeA'])
})

test('with a limit of 1 the calls run one at a time and the results are the same', async () => {
  const build = (clock: ReturnType<typeof virtualClock>, log: Log): RuleEntry[] => [
    { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
    { files: ['src/**'], rules: [judged('judgeB', 50, clock, log, deny('B says no'))] },
    { files: ['src/**'], rules: [judged('judgeC', 40, clock, log)] },
  ]
  const { off, on, onLog } = await bothWays(build, 1)
  assert.equal(onLog.most, 1)
  assert.deepEqual(onLog.started, ['judgeA', 'judgeB'], 'judgeC was queued, then dropped by the deny')
  assert.deepEqual(comparable(on), comparable(off))
  const two = await bothWays(build, 2)
  assert.equal(two.onLog.most, 2)
})

test('a rule outside the managed tasks is never started early', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(
    [
      { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
      { files: ['src/**'], rules: [judged('serialJudge', 10, clock, log)] },
      { files: ['src/**'], rules: [judged('judgeB', 10, clock, log)] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  await clock.run(evaluate(write(), entries))
  assert.deepEqual(log.started, ['judgeA', 'judgeB', 'serialJudge'])
})

test('commands run every rule as before', async () => {
  const clock = virtualClock()
  const log = newLog()
  const entries = concurrentJudges(
    [
      { files: ['src/**'], rules: [judged('judgeA', 30, clock, log)] },
      { files: ['src/**'], rules: [judged('judgeB', 30, clock, log)] },
    ],
    { tasks: TASKS, root: ROOT },
  )
  await clock.run(evaluate({ kind: 'command', command: 'ls' }, entries))
  assert.equal(log.most, 1)
})

const OPT_INS = {
  drivingAdapterGlobs: ['**/ui/**'],
  vendorAdapterGlobs: ['**/adapter/Vendor*.kt'],
  dslIsolationGlobs: ['**/acceptance/**/*Dsl.kt'],
}

function shape(entries: readonly RuleEntry[]) {
  return entries.map((entry) =>
    typeof entry === 'function' ? entry.name : { files: entry.files, rules: entry.rules.map((rule) => rule.name) },
  )
}
const roles = (entries: readonly RuleEntry[]) =>
  entries.flatMap((entry) => (typeof entry === 'function' ? [entry] : entry.rules)).map((rule) => [taskOf(rule.name), concurrentRole(rule)])

for (const [preset, build] of [
  ['kmp', kmpRuleEntries],
  ['kotlin', kotlinRuleEntries],
] as const) {
  test(`${preset} preset: off by default, and off leaves every rule as it was`, () => {
    for (const entries of [build(ROOT, OPT_INS), build(ROOT, { ...OPT_INS, concurrentJudges: false })]) {
      assert.deepEqual(roles(entries).filter(([, role]) => role !== undefined), [])
    }
    assert.deepEqual(shape(build(ROOT, { ...OPT_INS, concurrentJudges: true })), shape(build(ROOT, OPT_INS)))
  })

  test(`${preset} preset: with the option on, the judged rules start early and the screens stay serial`, () => {
    const all = roles(build(ROOT, { ...OPT_INS, concurrentJudges: true }))
    const early = all.filter(([, role]) => role === 'managed').map(([task]) => task)
    assert.ok(early.length > 0)
    assert.ok(early.every((task) => CONCURRENT_JUDGE_TASKS.includes(task!)))
    const firstJudged = all.findIndex(([, role]) => role === 'managed')
    assert.deepEqual(all.slice(0, firstJudged).map(([, role]) => role), all.slice(0, firstJudged).map(() => undefined),
      'the screens before the first judge are the preset\'s own rules')
  })

  // Each rule is given one write its block matches, with a judge that
  // records being asked: the rules that ask are the ones started early.
  test(`${preset} preset: every rule that asks a judge is started early, and no other`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'concurrent-judges-preset-'))
    mkdirSync(join(root, 'docs/specs'), { recursive: true })
    writeFileSync(join(root, 'docs/specs/s.feature.md'), '# S\n\n## Scenario: Placing an order\nGiven a basket\nWhen it is ordered\nThen it is confirmed\n')
    const content = 'package a\n\nimport kotlin.test.Test\n\nclass XSpec {\n    // Covers: s.feature.md :: Scenario: Placing an order\n    @Test\n    fun placing() { basket.order(); check(basket.confirmed) }\n}\n'
    // A path the first glob of a block matches.
    const pathFor = (glob: string) => {
      const path = anchorGlob(glob, root)
        .replace(/\{([^,}]*)[^}]*\}/g, '$1')
        .replace(/\*\*\//g, 'a/')
        .replace(/\*\*/g, 'a/X.kt')
        .replace(/\*/g, 'X')
      return path.startsWith('/') ? path : join(root, path)
    }
    const flat = (entries: readonly RuleEntry[]) =>
      entries.flatMap((entry) => (typeof entry === 'function' ? [{ rule: entry, files: ['**/X.kt'] }] : entry.rules.map((rule) => ({ rule, files: entry.files ?? ['**/X.kt'] }))))
    const asking: string[] = []
    for (const { rule, files } of flat(build(root, OPT_INS))) {
      let asked = false
      const agent = { reason: async () => ((asked = true), { kind: 'pass' as const, reason: '' }) }
      const ctx = { agent, history: async () => [], readFile: async () => ({ kind: 'absent' }) } as unknown as RuleContext
      const path = pathFor(files.find((glob) => !glob.startsWith('!'))!)
      try {
        await rule({ kind: 'write', path, content }, ctx)
      } catch {
        // A rule that throws here asked no judge.
      }
      if (asked) asking.push(taskOf(rule.name))
    }
    const managed = flat(build(root, { ...OPT_INS, concurrentJudges: true }))
      .filter(({ rule }) => concurrentRole(rule) === 'managed')
      .map(({ rule }) => taskOf(rule.name))
    assert.ok(asking.length >= 7, `asked: ${asking.join(', ')}`)
    assert.deepEqual(managed, asking)
  })
}

test('the limit must be a whole number of at least 1', () => {
  assert.throws(() => concurrentJudges([], { tasks: TASKS, limit: 0 }), /limit/)
  assert.throws(() => concurrentJudges([], { tasks: TASKS, limit: 1.5 }), /limit/)
})
