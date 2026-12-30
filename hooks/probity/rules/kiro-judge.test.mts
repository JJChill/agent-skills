// A Probity judge on kiro-cli, and a chain that falls back between
// judges, so judged writes keep working when the Claude login's spend
// limit is reached (requested by a consuming project).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { after, mock } from 'node:test'
import { fileURLToPath } from 'node:url'

import type { Agent, Rule, RuleContext } from '@nizos/probity'

import { directoryProblem, fileProblem } from '../internal/file-problems.ts'
import { isJudgeUnavailable, withJudgeFailureDiagnostics } from './gates.ts'
import { runInCall } from './judge-call.ts'
import { withJudgeTask } from './judge-task.ts'
import { KIRO_JUDGE_AGENT, claudeJudge, installedClaude, judgeChain, kiroJudge, type KiroRun, type KiroRunResult, type NamedJudge } from './kiro-judge.ts'

const ok = (stdout: string, extra: Partial<KiroRunResult> = {}): KiroRunResult => ({
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  ...extra,
})

function fakeRun(result: KiroRunResult) {
  const calls: { command: string; args: string[]; cwd: string; input: string; timeoutMs: number }[] = []
  const run: KiroRun = async (command, args, options) => {
    calls.push({ command, args, ...options })
    return result
  }
  return { run, calls }
}

// Each test's folders are removed when the file's tests end, so a run leaves nothing in the temp folder.
const made: string[] = []
const cwd = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kiro-judge-test-'))
  made.push(dir)
  return dir
}
after(() => {
  for (const dir of made) {
    try {
      chmodSync(dir, 0o700)
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runs kiro-cli with the judge-only agent, no trusted tools, and the prompt on stdin', async () => {
  const dir = cwd()
  const { run, calls } = fakeRun(ok('{"kind":"pass","reason":"fine"}'))
  const verdict = await kiroJudge({ run, cwd: dir, model: 'm1', effort: 'high', timeoutMs: 5_000 }).reason('PROMPT')
  assert.equal(verdict.kind, 'pass')
  assert.equal(verdict.reason, 'fine')
  assert.deepEqual(verdict.meta && { judge: verdict.meta.judge, model: verdict.meta.model }, { judge: 'kiro', model: 'm1' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.command, 'kiro-cli')
  assert.deepEqual(calls[0]!.args, [
    'chat', '--no-interactive', '--agent', KIRO_JUDGE_AGENT, '--model', 'm1', '--effort', 'high', '--trust-tools=',
  ])
  assert.equal(calls[0]!.input, 'PROMPT')
  assert.equal(calls[0]!.cwd, dir)
  assert.equal(calls[0]!.timeoutMs, 5_000)
})

test('writes a judge agent with no tools and no hooks into its working directory', async () => {
  const dir = cwd()
  const { run } = fakeRun(ok('{"kind":"pass","reason":""}'))
  await kiroJudge({ run, cwd: dir }).reason('p')
  const config = JSON.parse(readFileSync(join(dir, '.kiro', 'agents', `${KIRO_JUDGE_AGENT}.json`), 'utf8'))
  assert.equal(config.name, KIRO_JUDGE_AGENT)
  assert.deepEqual(config.tools, [])
  assert.deepEqual(config.hooks, {})
  assert.deepEqual(config.resources, [])
})

test("writes a judge agent both of Kiro's engines load as it is, granting nothing (#433)", async () => {
  const dir = cwd()
  await kiroJudge({ run: fakeRun(ok('{"kind":"pass","reason":""}')).run, cwd: dir }).reason('p')
  const config = JSON.parse(readFileSync(join(dir, '.kiro', 'agents', `${KIRO_JUDGE_AGENT}.json`), 'utf8'))
  // Without a permissions block, the V3 engine rewrites the file with a rule that allows reads.
  assert.deepEqual(config.permissions, { rules: [] })
  // Without the V2 fields, the V2 engine runs kiro_default, which has tools.
  const { tools, allowedTools, resources, hooks } = config
  assert.deepEqual({ tools, allowedTools, resources, hooks }, { tools: [], allowedTools: [], resources: [], hooks: {} })
})

test('the working directory and chain state directory it creates are private (0700), whatever the umask (#268)', async () => {
  // The default is <tmpdir>/probity-kiro-judge, which also holds the judge
  // chain's state; private whatever the umask.
  const previous = process.umask(0o002)
  try {
    const dir = join(cwd(), 'probity-kiro-judge')
    await kiroJudge({ run: fakeRun(ok('{"kind":"pass","reason":""}')).run, cwd: dir }).reason('p')
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    const named_ = join(cwd(), 'named-agent-dir')
    await kiroJudge({ run: fakeRun(ok('{"kind":"pass","reason":""}')).run, cwd: named_, agent: 'my-judge' }).reason('p')
    assert.equal(statSync(named_).mode & 0o777, 0o700)
    const stateDir = join(cwd(), 'state-dir')
    const down = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: down' })
    await judgeChain([down.agent, named('claude', { kind: 'pass', reason: '' }).agent], { stateFile: join(stateDir, 'judge-chain.json') }).reason('p')
    assert.equal(statSync(stateDir).mode & 0o777, 0o700)
  } finally {
    process.umask(previous)
  }
})

test('a named agent is used as is, and no judge agent is written', async () => {
  const dir = cwd()
  const { run, calls } = fakeRun(ok('{"kind":"pass","reason":""}'))
  await kiroJudge({ run, cwd: dir, agent: 'my-judge' }).reason('p')
  assert.equal(calls[0]!.args[3], 'my-judge')
  assert.equal(existsSync(join(dir, '.kiro', 'agents', `${KIRO_JUDGE_AGENT}.json`)), false)
})

test('a judge agent file or chain state that cannot be renamed into place leaves no scratch file', async () => {
  // A non-empty directory where each file should go: the rename fails.
  const dir = cwd()
  const agents = join(dir, '.kiro', 'agents')
  mkdirSync(join(agents, `${KIRO_JUDGE_AGENT}.json`, 'in-the-way'), { recursive: true })
  const { run, calls } = fakeRun(ok('{"kind":"pass","reason":""}'))
  const verdict = await kiroJudge({ run, cwd: dir }).reason('p')
  assert.match(verdict.reason, /^Kiro judge unavailable: agent file: not a regular file \(/)
  assert.equal(calls.length, 0)
  assert.deepEqual(readdirSync(agents), [`${KIRO_JUDGE_AGENT}.json`])
  const state = join(cwd(), 'judge-chain.json')
  mkdirSync(join(state, 'in-the-way'), { recursive: true })
  const down = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: down' })
  await judgeChain([down.agent, named('claude', { kind: 'pass', reason: '' }).agent], { stateFile: state }).reason('p')
  assert.deepEqual(readdirSync(dirname(state)), ['judge-chain.json'])
})

test('parses a fenced verdict, and the last verdict after prose and colour codes', async () => {
  const fenced = fakeRun(ok('```json\n{"kind":"violation","reason":"no red"}\n```'))
  assert.deepEqual(
    { ...(await kiroJudge({ run: fenced.run, cwd: cwd() }).reason('p')), meta: undefined },
    { kind: 'violation', reason: 'no red', meta: undefined },
  )
  const prose = fakeRun(ok('\u001b[38;5;244mThinking {about it}\u001b[0m\nSo: {"kind":"pass","reason":"has a {brace}"}\n'))
  const verdict = await kiroJudge({ run: prose.run, cwd: cwd() }).reason('p')
  assert.equal(verdict.kind, 'pass')
  assert.equal(verdict.reason, 'has a {brace}')
})

test('an answer that is not a verdict is reported as Probity reports one, so the presets ask again', async () => {
  const { run } = fakeRun(ok('I think this is fine.'))
  const verdict = await kiroJudge({ run, cwd: cwd() }).reason('p')
  assert.equal(verdict.kind, 'violation')
  assert.match(verdict.reason, /^could not parse verdict from validator output: I think this is fine\./)
  assert.equal(isJudgeUnavailable(verdict.reason), false)

  const shape = fakeRun(ok('{"kind":"maybe","reason":"x"}'))
  const bad = await kiroJudge({ run: shape.run, cwd: cwd() }).reason('p')
  assert.match(bad.reason, /^validator returned unexpected shape at kind/)
})

test('missing kiro-cli, a non-zero exit, a timeout, or no output: Kiro judge unavailable', async () => {
  const enoent = Object.assign(new Error('spawn kiro-cli ENOENT'), { code: 'ENOENT' })
  const cases: [KiroRunResult, RegExp][] = [
    [{ exitCode: null, stdout: '', stderr: '', timedOut: false, error: enoent }, /kiro-cli was not found on PATH/],
    [ok('', { exitCode: 1, stderr: "Error: The model 'x' is not available." }), /exited with code 1\. Output: Error: The model 'x' is not available\./],
    [ok('', { exitCode: null, timedOut: true }), /no answer within 60000 ms/],
    [ok('  \n'), /printed no answer/],
  ]
  for (const [result, cause] of cases) {
    const verdict = await kiroJudge({ run: fakeRun(result).run, cwd: cwd() }).reason('p')
    assert.equal(verdict.kind, 'violation')
    assert.match(verdict.reason, /^Kiro judge unavailable: /)
    assert.match(verdict.reason, cause)
    assert.equal(isJudgeUnavailable(verdict.reason), true)
  }
})

test('an unavailable Kiro judge is reported as an infrastructure failure and not retried', async () => {
  let calls = 0
  const rule: Rule = async function enforceTdd(_action, ctx) {
    calls++
    const verdict = await ctx!.agent!.reason('p')
    return verdict.kind === 'pass' ? { kind: 'pass' } : { kind: 'violation', reason: verdict.reason }
  }
  const { run } = fakeRun(ok('', { exitCode: 1, stderr: 'Error: monthly spend limit reached' }))
  const ctx = { agent: kiroJudge({ run, cwd: cwd() }) } as unknown as RuleContext
  const result = await withJudgeFailureDiagnostics(rule)({ kind: 'write', path: '/r/a.ts', content: 'x' }, ctx)
  assert.equal(calls, 1)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /returned no verdict, so this write was NOT judged/)
  assert.match(result.reason ?? '', /spend limit, quota, rate limit, or authentication/)
  assert.match(result.reason ?? '', /Judge output: kiro-cli exited with code 1\. Output: Error: monthly spend limit reached/)
})

function scripted(...verdicts: { kind: 'pass' | 'violation'; reason: string }[]) {
  let calls = 0
  const agent: Agent = {
    reason: async () => verdicts[Math.min(calls++, verdicts.length - 1)]!,
  }
  return { agent, calls: () => calls }
}

test('judgeChain falls back only when a judge is unavailable', async () => {
  const down = scripted({ kind: 'violation', reason: 'Kiro judge unavailable: kiro-cli was not found on PATH' })
  const claude = scripted({ kind: 'pass', reason: '' })
  assert.equal((await judgeChain([down.agent, claude.agent]).reason('p')).kind, 'pass')
  assert.equal(claude.calls(), 1)

  const deny = scripted({ kind: 'violation', reason: 'No failing test was observed.' })
  const unused = scripted({ kind: 'pass', reason: '' })
  const verdict = await judgeChain([deny.agent, unused.agent]).reason('p')
  assert.equal(verdict.reason, 'No failing test was observed.')
  assert.equal(unused.calls(), 0)

  const garbled = scripted({ kind: 'violation', reason: 'could not parse verdict from validator output: hmm' })
  const notAsked = scripted({ kind: 'pass', reason: '' })
  await judgeChain([garbled.agent, notAsked.agent]).reason('p')
  assert.equal(notAsked.calls(), 0)
})

test('judgeChain treats a Claude spend limit as unavailable, so the order can be either way', async () => {
  const claude = scripted({
    kind: 'violation',
    reason: "could not parse verdict from validator output: You've hit your org's monthly spend limit",
  })
  const kiro = scripted({ kind: 'violation', reason: 'Production code without a failing test.' })
  const verdict = await judgeChain([claude.agent, kiro.agent]).reason('p')
  assert.equal(verdict.reason, 'Production code without a failing test.')
})

test('judgeChain skips a judge that was just unavailable, then tries it again later', async () => {
  const down = scripted({ kind: 'violation', reason: 'Kiro judge unavailable: no answer within 60000 ms' })
  const claude = scripted({ kind: 'pass', reason: '' })
  const chain = judgeChain([down.agent, claude.agent], { skipUnavailableMs: 50 })
  await chain.reason('p')
  await chain.reason('p')
  assert.equal(down.calls(), 1)
  assert.equal(claude.calls(), 2)
  await new Promise((resolve) => setTimeout(resolve, 60))
  await chain.reason('p')
  assert.equal(down.calls(), 2)
})

// Issue #87: Probity starts a process per tool call, so the in-memory skip
// lasted one hook run. A named judge's unavailability is kept in a state
// file, so a hanging kiro-cli is skipped by later hook runs too.
function named(name: string, ...verdicts: { kind: 'pass' | 'violation'; reason: string }[]) {
  const judge = scripted(...verdicts)
  return { agent: { ...judge.agent, name } as Agent, calls: judge.calls }
}

test('judgeChain remembers an unavailable named judge across chains (hook runs) through its state file', async () => {
  const stateFile = join(cwd(), 'judge-chain.json')
  const hung = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: no answer within 60000 ms' })
  const claude = named('claude', { kind: 'pass', reason: '' })
  await judgeChain([hung.agent, claude.agent], { stateFile, skipUnavailableMs: 10_000 }).reason('p')
  assert.equal(hung.calls(), 1)
  // A new process: a fresh chain, the same state file.
  await judgeChain([hung.agent, claude.agent], { stateFile, skipUnavailableMs: 10_000 }).reason('p')
  assert.equal(hung.calls(), 1, 'the next hook run skips the hung judge')
  assert.equal(claude.calls(), 2)
  // A different project's chain with Kiro last still asks it: the last judge is always asked.
  const alone = named('kiro', { kind: 'pass', reason: '' })
  await judgeChain([alone.agent], { stateFile }).reason('p')
  assert.equal(alone.calls(), 1)
})

test('judgeChain asks a remembered judge again once its time is up, and an answer clears it', async () => {
  const stateFile = join(cwd(), 'judge-chain.json')
  const down = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: kiro-cli exited with code 1' }, { kind: 'pass', reason: '' })
  const claude = named('claude', { kind: 'pass', reason: '' })
  await judgeChain([down.agent, claude.agent], { stateFile, skipUnavailableMs: 30 }).reason('p')
  await new Promise((resolve) => setTimeout(resolve, 40))
  await judgeChain([down.agent, claude.agent], { stateFile, skipUnavailableMs: 30 }).reason('p')
  assert.equal(down.calls(), 2, 'asked again after the skip ran out')
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {}, 'its answer cleared the entry')
})

test('judgeChain keeps unnamed judges, and everything with stateFile: false, in memory only', async () => {
  const stateFile = join(cwd(), 'judge-chain.json')
  const unnamed = scripted({ kind: 'violation', reason: 'Kiro judge unavailable: no answer within 60000 ms' })
  const fallback = scripted({ kind: 'pass', reason: '' })
  await judgeChain([unnamed.agent, fallback.agent], { stateFile }).reason('p')
  await judgeChain([unnamed.agent, fallback.agent], { stateFile }).reason('p')
  assert.equal(unnamed.calls(), 2)

  const off = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: no answer within 60000 ms' })
  const claude = named('claude', { kind: 'pass', reason: '' })
  await judgeChain([off.agent, claude.agent], { stateFile: false }).reason('p')
  await judgeChain([off.agent, claude.agent], { stateFile: false }).reason('p')
  assert.equal(off.calls(), 2)
})

test('kiroJudge and claudeJudge carry the names judgeChain remembers them by', () => {
  assert.equal((kiroJudge({ cwd: cwd() }) as Agent & { name?: string }).name, 'kiro')
  assert.equal((claudeJudge() as Agent & { name?: string }).name, 'claude')
})

// Issue #86: in a nested Kiro session, one verdict fell back to Claude after
// the Kiro judge's timeout, and nothing recorded why. A verdict that came
// from a fallback names the judges skipped or unavailable before it.
test('judgeChain records on a fallback verdict which judge was unavailable and why', async () => {
  const down = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: no answer within 60000 ms' })
  const claude = named('claude', { kind: 'pass', reason: '', meta: { models: [] } } as never)
  const chain = judgeChain([down.agent, claude.agent], { stateFile: false })
  const first = await chain.reason('p')
  assert.deepEqual(first.meta?.fallbackFrom, [{ judge: 'kiro', reason: 'Kiro judge unavailable: no answer within 60000 ms' }])
  assert.deepEqual(first.meta?.models, [], 'the answering judge\'s own telemetry is kept')
  const second = await chain.reason('p')
  assert.deepEqual(second.meta?.fallbackFrom, [{ judge: 'kiro', reason: 'skipped: unavailable earlier' }])

  const direct = await judgeChain([named('kiro', { kind: 'pass', reason: '' }).agent], { stateFile: false }).reason('p')
  assert.equal(direct.meta?.fallbackFrom, undefined, 'no fallback, no field')
})

test('judgeChain reports every judge when none is available, first judge first', async () => {
  const kiro = scripted({ kind: 'violation', reason: 'Kiro judge unavailable: kiro-cli was not found on PATH' })
  const claude = scripted({ kind: 'violation', reason: 'no result message received: stream ended' })
  const verdict = await judgeChain([kiro.agent, claude.agent]).reason('p')
  assert.equal(verdict.kind, 'violation')
  assert.match(verdict.reason, /^Kiro judge unavailable: kiro-cli was not found on PATH\n\nFallback judge: no result message received/)
  assert.equal(isJudgeUnavailable(verdict.reason), true)
})

test('runs a real process: prompt on stdin, answer on stdout, killed on timeout', async () => {
  const dir = cwd()
  const fake = join(dir, 'fake-kiro')
  writeFileSync(
    fake,
    '#!/usr/bin/env node\n' +
      "let input = ''\n" +
      "process.stdin.on('data', (c) => { input += c })\n" +
      "process.stdin.on('end', () => {\n" +
      "  if (input.includes('SLOW')) { setTimeout(() => {}, 60_000); return }\n" +
      "  const agent = process.argv[process.argv.indexOf('--agent') + 1]\n" +
      "  process.stdout.write(JSON.stringify({ kind: 'pass', reason: `${input.length} ${agent} ${process.env.PROBITY_JUDGE}` }))\n" +
      '})\n',
  )
  chmodSync(fake, 0o755)
  const big = 'x'.repeat(300_000)
  const verdict = await kiroJudge({ command: fake, cwd: dir }).reason(big)
  assert.equal(verdict.kind, 'pass')
  assert.equal(verdict.reason, `300000 ${KIRO_JUDGE_AGENT} 1`)

  const started = Date.now()
  const slow = await kiroJudge({ command: fake, cwd: dir, timeoutMs: 300 }).reason('SLOW')
  assert.match(slow.reason, /^Kiro judge unavailable: no answer within 300 ms/)
  assert.ok(Date.now() - started < 5_000)

  const missing = await kiroJudge({ command: join(dir, 'no-such-kiro'), cwd: dir }).reason('p')
  assert.match(missing.reason, /^Kiro judge unavailable: .*no-such-kiro was not found on PATH/)
})

// A config can pick the model Probity's Claude judge runs on (Probity's own
// judge leaves it to the Agent SDK's default), e.g. a cheaper one for a
// narrow judge, or a pinned one so verdicts don't shift with the default.
function sdkQuery(result: string) {
  const seen: Array<Record<string, unknown>> = []
  const query = (args: { prompt: string; options?: Record<string, unknown> }) => {
    seen.push(args.options ?? {})
    return (async function* () {
      yield { type: 'result', subtype: 'success', result }
    })()
  }
  return { query, seen }
}

test('claudeJudge runs on the model it is given', async () => {
  const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
  const judge = claudeJudge({ model: 'claude-haiku-5-5', query: sdk.query })
  const verdict = await judge.reason('p')
  assert.equal(verdict.kind, 'pass')
  assert.equal(sdk.seen.length, 1)
  assert.equal(sdk.seen[0]!.model, 'claude-haiku-5-5')
  // Probity's own judge settings are kept: one turn, no tools.
  assert.equal(sdk.seen[0]!.maxTurns, 1)
  assert.deepEqual(sdk.seen[0]!.tools, [])
})

test('claudeJudge without a model leaves the choice to the Agent SDK', async () => {
  const sdk = sdkQuery('{"kind":"violation","reason":"no red"}')
  const verdict = await claudeJudge({ query: sdk.query }).reason('p')
  assert.equal(verdict.kind, 'violation')
  assert.equal('model' in sdk.seen[0]!, false)
})

test('a claudeJudge on a chosen model is remembered by judgeChain apart from the default one', () => {
  assert.equal((claudeJudge({ model: 'claude-haiku-5-5' }) as Agent & { name?: string }).name, 'claude:claude-haiku-5-5')
})

// The debug log files a call under whichever rule the engine was waiting
// for, so each verdict names its own judge and judging task.
test('kiroJudge and claudeJudge verdicts name their judge and the judging task they ran under', async () => {
  const kiro = kiroJudge({ run: fakeRun(ok('{"kind":"pass","reason":""}')).run, cwd: cwd(), model: 'm1', effort: 'high' })
  const inTask = await withJudgeTask('enforceTdd', () => kiro.reason('p'))
  assert.deepEqual([inTask.meta?.judge, inTask.meta?.model, inTask.meta?.task], ['kiro', 'm1', 'enforceTdd'])
  assert.equal('task' in (await kiro.reason('p')).meta!, false, 'no task key outside a task')

  const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
  const claude = await withJudgeTask('enforceAcceptanceLanguage', () => claudeJudge({ model: 'claude-haiku-5-5', query: sdk.query, executable: 'bundled' }).reason('p'))
  assert.deepEqual([claude.meta?.judge, claude.meta?.model, claude.meta?.task], ['claude', 'claude-haiku-5-5', 'enforceAcceptanceLanguage'])
  const unpinned = await claudeJudge({ query: sdk.query, executable: 'bundled' }).reason('p')
  assert.deepEqual(unpinned.meta, { judge: 'claude' })

  const down = await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: '' }, () =>
    withJudgeTask('enforceTdd', () => claudeJudge({ executable: 'installed', query: sdk.query }).reason('p')))
  assert.match(down.reason, /^Claude judge unavailable: /)
  assert.deepEqual(down.meta, { judge: 'claude', task: 'enforceTdd' })
})

// A call started early, as concurrentJudges runs one, with its cancel in the test's hands.
function earlyCall() {
  const controller = new AbortController()
  const call = { signal: controller.signal, reached: false, writes: [] }
  return { cancel: () => controller.abort(), run: <T,>(body: () => T) => runInCall(call, body) }
}

test('a cancelled claudeJudge call stops the Agent SDK and answers nothing, even if the SDK answers', async () => {
  const seen: AbortController[] = []
  let answer = () => {}
  const answered = new Promise<void>((resolve) => (answer = resolve))
  const query = (args: { prompt: string; options?: Record<string, unknown> }) => {
    seen.push(args.options!.abortController as AbortController)
    return (async function* () {
      await answered
      yield { type: 'result', subtype: 'success', result: '{"kind":"pass","reason":"ok"}' }
    })()
  }
  const call = earlyCall()
  const verdict = call.run(() => claudeJudge({ model: 'claude-haiku-5-5', query }).reason('p'))
  while (seen.length === 0) await new Promise((resolve) => setImmediate(resolve))
  call.cancel()
  answer()
  await assert.rejects(verdict)
  assert.equal(seen[0]!.signal.aborted, true, 'the SDK was told to stop')
})

test('a cancelled call through judgeChain records nothing, even from a judge that ignores the cancel', async () => {
  const dir = cwd()
  const stateFile = join(dir, 'judge-chain.json')
  let answer = () => {}
  const answered = new Promise<void>((resolve) => (answer = resolve))
  const asked: string[] = []
  // A judge that knows nothing of the cancel, and reports itself down after it.
  const first: NamedJudge = {
    name: 'first',
    reason: async (prompt) => {
      asked.push(`first: ${prompt}`)
      if (prompt === 'early') await answered
      return { kind: 'violation', reason: 'Kiro judge unavailable: down' }
    },
  }
  const second: NamedJudge = { name: 'second', reason: async (prompt) => (asked.push(`second: ${prompt}`), { kind: 'pass' }) }
  const chain = judgeChain([first, second], { stateFile })
  const call = earlyCall()
  const verdict = call.run(() => chain.reason('early'))
  call.cancel()
  answer()
  await assert.rejects(verdict)
  assert.deepEqual(asked, ['first: early'], 'no fallback was asked for a call nobody wants')
  assert.equal(existsSync(stateFile), false, 'no unavailable state was written')
  await chain.reason('later')
  assert.deepEqual(asked, ['first: early', 'first: later', 'second: later'], 'the first judge is not remembered as down')
})

// The judge runs the Claude Code installed on the machine, not the copy
// bundled with Probity's Agent SDK, so it follows the user's own updates
// (and their CLI's defaults) instead of whatever SDK version Probity pins.

/** Runs `body` with these environment variables set (undefined removes one), then restores them. */
async function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(vars)
  try {
    return await body()
  } finally {
    apply(saved)
  }
}

function fakeClaude(dir: string, name = 'claude', mode = 0o755): string {
  const path = join(dir, name)
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, mode)
  return path
}

test('installedClaude prefers the binary running this Claude Code session, then claude on PATH', async () => {
  const session = cwd()
  const onPath = cwd()
  const running = fakeClaude(session, '2.1.306')
  const found = fakeClaude(onPath)
  await withEnv({ CLAUDE_CODE_EXECPATH: running, PATH: onPath }, () => assert.equal(installedClaude(), running))
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: `${cwd()}:${onPath}` }, () => assert.equal(installedClaude(), found))
  // A stale or unusable session path falls through to PATH.
  await withEnv({ CLAUDE_CODE_EXECPATH: join(session, 'gone'), PATH: onPath }, () => assert.equal(installedClaude(), found))
  await withEnv({ CLAUDE_CODE_EXECPATH: session, PATH: onPath }, () => assert.equal(installedClaude(), found))
})

// A Claude Code cloud project thread keeps its sign-in in the host, so a
// claude the judge starts is not signed in. A credential kept
// under a judge-only name signs in the judge alone, not the session.
test('claudeJudge signs its claude in with the judge-only credential, and passes no env without one', async () => {
  await withEnv({ PROBITY_JUDGE_OAUTH_TOKEN: 'oat-judge', PROBITY_JUDGE_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ executable: 'bundled', query: sdk.query }).reason('p')
    const env = sdk.seen[0]!.env as Record<string, string | undefined>
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'oat-judge')
    assert.equal(env.PROBITY_JUDGE_OAUTH_TOKEN, undefined)
    assert.equal(env.PATH, process.env.PATH)
  })
  await withEnv({ PROBITY_JUDGE_OAUTH_TOKEN: undefined, PROBITY_JUDGE_API_KEY: 'key-judge', ANTHROPIC_API_KEY: undefined }, async () => {
    const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ executable: 'bundled', query: sdk.query }).reason('p')
    const env = sdk.seen[0]!.env as Record<string, string | undefined>
    assert.equal(env.ANTHROPIC_API_KEY, 'key-judge')
    assert.equal(env.PROBITY_JUDGE_API_KEY, undefined)
  })
  await withEnv({ PROBITY_JUDGE_OAUTH_TOKEN: undefined, PROBITY_JUDGE_API_KEY: undefined }, async () => {
    const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ executable: 'bundled', query: sdk.query }).reason('p')
    assert.equal('env' in sdk.seen[0]!, false)
  })
})

test('installedClaude skips a claude that cannot be executed, and finds none on an empty PATH', async () => {
  const dir = cwd()
  fakeClaude(dir, 'claude', 0o644)
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: dir }, () => assert.equal(installedClaude(), null))
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: '' }, () => assert.equal(installedClaude(), null))
})

test('claudeJudge runs the installed claude by default, and the bundled one when none is installed', async () => {
  const dir = cwd()
  const installed = fakeClaude(dir)
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: dir }, async () => {
    const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ query: sdk.query }).reason('p')
    assert.equal(sdk.seen[0]!.pathToClaudeCodeExecutable, installed)
  })
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: '' }, async () => {
    const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ query: sdk.query }).reason('p')
    assert.equal('pathToClaudeCodeExecutable' in sdk.seen[0]!, false)
  })
})

test('claudeJudge executable picks the bundled claude, a given path, or insists on an installed one', async () => {
  const dir = cwd()
  fakeClaude(dir)
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: dir }, async () => {
    const bundled = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ executable: 'bundled', query: bundled.query }).reason('p')
    assert.equal('pathToClaudeCodeExecutable' in bundled.seen[0]!, false)

    const given = sdkQuery('{"kind":"pass","reason":"ok"}')
    await claudeJudge({ executable: '/opt/claude/bin/claude', query: given.query }).reason('p')
    assert.equal(given.seen[0]!.pathToClaudeCodeExecutable, '/opt/claude/bin/claude')
  })
  await withEnv({ CLAUDE_CODE_EXECPATH: undefined, PATH: '' }, async () => {
    const sdk = sdkQuery('{"kind":"pass","reason":"ok"}')
    const verdict = await claudeJudge({ executable: 'installed', query: sdk.query }).reason('p')
    assert.equal(verdict.kind, 'violation')
    assert.match(verdict.reason, /^Claude judge unavailable: no installed claude found/)
    assert.ok(isJudgeUnavailable(verdict.reason))
    assert.equal(sdk.seen.length, 0)
  })
})

// The judge's rules were measured on Opus; an unpinned claudeJudge()
// runs on whatever the CLI defaults to (hooks/PROBITY.md, "Pin the
// judge's model"). Every template must ship with the model pinned.
test('every config template pins the Claude judge model', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const root = new URL('../', import.meta.url)
  const templates = readdirSync(root).filter((name) => /^probity\.config(\.\w+)?\.ts$/.test(name))
  assert.equal(templates.length, 4)
  for (const name of templates) {
    const text = readFileSync(new URL(name, root), 'utf8')
    assert.doesNotMatch(text, /claudeJudge\(\)/, `${name} has an unpinned claudeJudge()`)
    assert.match(text, /ai: claudeJudge\(\{ model: 'claude-opus-5-5' \}\)/, name)
  }
})

// #200: under the Kiro shim's hook deadline, a stalled or lingering kiro-cli
// must not use up the hook's time, or the write fails closed with no
// fallback and the chain never learns that Kiro was unavailable.
function fakeKiro(dir: string, script: string): string {
  const fake = join(dir, 'fake-kiro')
  writeFileSync(fake, `#!/usr/bin/env node\n${script}\n`)
  chmodSync(fake, 0o755)
  return fake
}

test('takes a verdict once kiro-cli goes quiet after it, without waiting for kiro-cli to exit', async () => {
  const dir = cwd()
  const fake = fakeKiro(
    dir,
    "process.stdin.resume(); process.stdin.on('end', () => {\n" +
      "  process.stdout.write('Thinking...\\n')\n" +
      "  setTimeout(() => process.stdout.write(JSON.stringify({ kind: 'pass', reason: 'ok' })), 200)\n" +
      '  setTimeout(() => {}, 60_000)\n' +
      '})',
  )
  const started = Date.now()
  const verdict = await kiroJudge({ command: fake, cwd: dir, timeoutMs: 30_000 }).reason('p')
  assert.equal(verdict.kind, 'pass')
  assert.equal(verdict.reason, 'ok')
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`)
})

test('output that is not yet a verdict is waited on, and output after a verdict restarts the wait', async () => {
  const dir = cwd()
  const fake = fakeKiro(
    dir,
    "process.stdin.resume(); process.stdin.on('end', () => {\n" +
      "  process.stdout.write('{\"kind\": \"pa')\n" +
      "  setTimeout(() => process.stdout.write('ss\", \"reason\": \"first\"}'), 300)\n" +
      "  setTimeout(() => process.stdout.write('\\n{\"kind\": \"violation\", \"reason\": \"last\"}'), 900)\n" +
      '  setTimeout(() => {}, 60_000)\n' +
      '})',
  )
  const verdict = await kiroJudge({ command: fake, cwd: dir, timeoutMs: 30_000 }).reason('p')
  assert.equal(verdict.kind, 'violation')
  assert.equal(verdict.reason, 'last')
})

// A fixed clock, so a deadline set from it gives the same timeout however busy the machine (#308).
const NOW = 1_700_000_000_000
const clock = () => NOW
const deadlineIn = (ms: number) => ({ PROBITY_HOOK_DEADLINE_MS: String(NOW + ms) })

test("under a hook deadline, the Kiro run keeps the fallback reserve free, and gives way when there's no time", async () => {
  const fake = fakeRun(ok('{"kind":"pass","reason":"ok"}'))
  await withEnv(deadlineIn(40_000), async () => {
    await kiroJudge({ run: fake.run, cwd: cwd(), now: clock }).reason('p')
  })
  assert.equal(fake.calls[0]!.timeoutMs, 20_000)

  // Under 10 s left after the reserve isn't worth a kiro-cli start.
  const short = fakeRun(ok('{"kind":"pass","reason":"ok"}'))
  const shortVerdict = await withEnv(deadlineIn(29_000), () =>
    kiroJudge({ run: short.run, cwd: cwd(), now: clock }).reason('p'),
  )
  assert.equal(short.calls.length, 0)
  assert.match(shortVerdict.reason, /\(29000 ms left, 20000 ms of it kept for the next judge\)$/)
  // 10 s left after the reserve is.
  const enough = fakeRun(ok('{"kind":"pass","reason":"ok"}'))
  await withEnv(deadlineIn(30_000), () => kiroJudge({ run: enough.run, cwd: cwd(), now: clock }).reason('p'))
  assert.equal(enough.calls[0]!.timeoutMs, 10_000)

  const late = fakeRun(ok('{"kind":"pass","reason":"ok"}'))
  const verdict = await withEnv(deadlineIn(15_000), () =>
    kiroJudge({ run: late.run, cwd: cwd(), now: clock }).reason('p'),
  )
  assert.equal(late.calls.length, 0)
  assert.match(verdict.reason, /^Kiro judge unavailable: no time left before the hook's deadline \(15000 ms left/)
  assert.equal(isJudgeUnavailable(verdict.reason), true)

  const alone = fakeRun(ok('{"kind":"pass","reason":"ok"}'))
  await withEnv(deadlineIn(15_000), () =>
    kiroJudge({ run: alone.run, cwd: cwd(), fallbackReserveMs: 0, now: clock }).reason('p'),
  )
  assert.equal(alone.calls[0]!.timeoutMs, 15_000)

  const stalled = fakeRun({ exitCode: null, stdout: '', stderr: '', timedOut: true })
  const timedOut = await withEnv(deadlineIn(40_000), () =>
    kiroJudge({ run: stalled.run, cwd: cwd(), now: clock }).reason('p'),
  )
  assert.match(timedOut.reason, /no answer within 20000 ms, the time left before the hook's deadline less 20000 ms kept for the next judge/)

  // With no `now`, the real clock: the call is in-process, and the 10 s margin only separates 20,000 from the 40,000 or 60,000 a broken default gives.
  const real = fakeRun(ok('{"kind":"pass","reason":"ok"}'))
  await withEnv({ PROBITY_HOOK_DEADLINE_MS: String(Date.now() + 40_000) }, () =>
    kiroJudge({ run: real.run, cwd: cwd() }).reason('p'),
  )
  const realTimeout = real.calls[0]!.timeoutMs
  assert.ok(realTimeout > 10_000 && realTimeout <= 20_000, `timeoutMs ${realTimeout}`)
})

test('a chain under a hook deadline falls back to the next judge within the same hook run', async () => {
  const stalled = fakeRun({ exitCode: null, stdout: '', stderr: '', timedOut: true })
  const next: Agent = { reason: async () => ({ kind: 'pass', reason: 'claude answered' }) }
  const verdict = await withEnv(deadlineIn(40_000), () =>
    judgeChain([kiroJudge({ run: stalled.run, cwd: cwd(), now: clock }), next], { stateFile: false }).reason('p'),
  )
  assert.equal(verdict.reason, 'claude answered')
  assert.equal(stalled.calls[0]!.timeoutMs, 20_000)
})

const events = (file: string) =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)

test('kiroJudge and claudeJudge note each ask and answer in the status file', async () => {
  const dir = cwd()
  const status = join(dir, 'status.jsonl')
  await withEnv({ PROBITY_JUDGE_STATUS: status }, () =>
    kiroJudge({ run: fakeRun(ok('{"kind":"pass","reason":"ok"}')).run, cwd: dir }).reason('p'),
  )
  const { query } = sdkQuery('{"kind":"violation","reason":"no red"}')
  await withEnv({ PROBITY_JUDGE_STATUS: status }, () =>
    claudeJudge({ model: 'claude-opus-5-5', query, executable: 'bundled' }).reason('p'),
  )
  await withEnv({ PROBITY_JUDGE_STATUS: status }, () =>
    kiroJudge({ run: fakeRun({ exitCode: 1, stdout: '', stderr: 'auth expired', timedOut: false }).run, cwd: dir }).reason('p'),
  )
  const seen = events(status)
  assert.deepEqual(
    seen.map((e) => [e.event, e.judge, e.kind ?? null]),
    [
      ['ask', 'kiro', null],
      ['answer', 'kiro', 'pass'],
      ['ask', 'claude:claude-opus-5-5', null],
      ['answer', 'claude:claude-opus-5-5', 'violation'],
      ['ask', 'kiro', null],
      ['answer', 'kiro', 'violation'],
    ],
  )
  // A real deny isn't "unavailable"; a failed kiro-cli is, with its reason.
  assert.equal('unavailable' in seen[3]!, false)
  assert.match(String(seen[5]!.unavailable), /^Kiro judge unavailable: kiro-cli exited with code 1.*auth expired/)
  assert.ok(seen.every((e) => typeof e.at === 'number' && Math.abs((e.at as number) - Date.now()) < 10_000))
})

test("a Kiro judge cut short by the hook's deadline falls back without being skipped later", async () => {
  const dir = cwd()
  const state = join(dir, 'chain.json')
  const status = join(dir, 'status.jsonl')
  const next: NamedJudge = { name: 'next', reason: async () => ({ kind: 'pass', reason: 'next answered' }) }
  const stalled = fakeRun({ exitCode: null, stdout: '', stderr: '', timedOut: true })
  const chain = judgeChain([kiroJudge({ run: stalled.run, cwd: dir, now: clock }), next], { stateFile: state })

  // Too little time: Kiro isn't started, and isn't remembered as down.
  const late = await withEnv({ ...deadlineIn(25_000), PROBITY_JUDGE_STATUS: status }, () =>
    chain.reason('p'),
  )
  assert.equal(late.reason, 'next answered')
  assert.equal(stalled.calls.length, 0)
  assert.equal(existsSync(state) && 'kiro' in JSON.parse(readFileSync(state, 'utf8')), false)
  const giveWay = events(status).find((e) => e.event === 'answer' && e.judge === 'kiro')!
  assert.equal(giveWay.deadlineLimited, true)

  // Cut short mid-run by the deadline: the same.
  await withEnv(deadlineIn(40_000), () => chain.reason('p'))
  assert.equal(stalled.calls.length, 1)
  assert.equal(stalled.calls[0]!.timeoutMs, 20_000)
  assert.equal(existsSync(state) && 'kiro' in JSON.parse(readFileSync(state, 'utf8')), false)

  // Timed out on its own limit, with no deadline: down, so skipped next time.
  await withEnv({ PROBITY_JUDGE_STATUS: status }, () => chain.reason('p'))
  assert.ok(JSON.parse(readFileSync(state, 'utf8')).kiro > Date.now())
  await withEnv({ PROBITY_JUDGE_STATUS: status }, () => chain.reason('p'))
  assert.equal(stalled.calls.length, 2)
  const skip = events(status).find((e) => e.event === 'skip')!
  assert.equal(skip.judge, 'kiro')
  assert.ok((skip.until as number) > Date.now())
})

test('a running kiro-cli is killed when the process asking it is terminated', async () => {
  const dir = cwd()
  const pidFile = join(dir, 'kiro.pid')
  const fake = fakeKiro(
    dir,
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60_000)`,
  )
  const { spawn } = await import('node:child_process')
  const host = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `import(${JSON.stringify(new URL('./kiro-judge.ts', import.meta.url).href)}).then((m) => m.kiroJudge({ command: ${JSON.stringify(fake)}, cwd: ${JSON.stringify(dir)} }).reason('p'))`,
    ],
    { stdio: 'ignore' },
  )
  const deadline = Date.now() + 10_000
  while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  const pid = Number(readFileSync(pidFile, 'utf8'))
  const exited = new Promise<number | null>((r) => host.on('exit', (code) => r(code)))
  host.kill('SIGTERM')
  assert.equal(await exited, 143)
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const gone = Date.now() + 5_000
  while (alive() && Date.now() < gone) await new Promise((r) => setTimeout(r, 50))
  assert.equal(alive(), false)
})

// #307: a process running as the same user can write in the judge's
// directory. What it plants there must never write through to another
// file, change the judge's prompt, or do more to judge-chain.json than
// move a call to the next judge. Each state is set up directly; nothing
// here races the code under test.

const posixOnly = process.platform === 'win32' ? 'symlinks, modes and named pipes as Windows does not have them' : false
const agentDir = (dir: string) => join(dir, '.kiro', 'agents')
const agentFile = (dir: string) => join(agentDir(dir), `${KIRO_JUDGE_AGENT}.json`)
const pass = () => fakeRun(ok('{"kind":"pass","reason":""}'))

/** The agent file an honest call writes. */
async function honestAgent(): Promise<string> {
  const dir = cwd()
  await kiroJudge({ run: pass().run, cwd: dir }).reason('p')
  return readFileSync(agentFile(dir), 'utf8')
}

/** A file outside the judge's directory that a planted link points at. */
function victim(text = 'VICTIM\n'): string {
  const file = join(cwd(), 'victim.txt')
  writeFileSync(file, text, { mode: 0o600 })
  return file
}

function assertHonestAgentFile(dir: string, config: string) {
  const stats = lstatSync(agentFile(dir))
  assert.equal(stats.isFile(), true, 'a regular file, not a link')
  assert.equal(stats.nlink, 1, 'one link')
  assert.equal(stats.mode & 0o077, 0, 'open to no one else')
  assert.equal(readFileSync(agentFile(dir), 'utf8'), config)
}

/** Makes `randomBytes` give `bytes` the next time it is asked for that many, as builtin named imports see it. */
function nextRandomBytes(bytes: Buffer) {
  const real = crypto.randomBytes
  const fake = mock.method(crypto, 'randomBytes', (size: number) => {
    if (size !== bytes.length) return real(size)
    fake.mock.restore()
    syncBuiltinESMExports()
    return Buffer.from(bytes)
  })
  syncBuiltinESMExports()
  return () => {
    fake.mock.restore()
    syncBuiltinESMExports()
  }
}

test('a symlink at the old predictable scratch name is never written through (#307)', { skip: posixOnly }, async () => {
  const config = await honestAgent()
  const dir = cwd()
  mkdirSync(agentDir(dir), { recursive: true, mode: 0o700 })
  const target = victim()
  symlinkSync(target, `${agentFile(dir)}.${process.pid}`)
  const { run, calls } = pass()
  const verdict = await kiroJudge({ run, cwd: dir }).reason('p')
  assert.equal(readFileSync(target, 'utf8'), 'VICTIM\n', 'the victim is unchanged')
  assert.equal(verdict.kind, 'pass')
  assert.equal(calls.length, 1)
  assertHonestAgentFile(dir, config)

  // The chain's state file is written the same way.
  const stateDir = cwd()
  const state = join(stateDir, 'judge-chain.json')
  const stateVictim = victim()
  symlinkSync(stateVictim, `${state}.${process.pid}`)
  const down = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: down' })
  await judgeChain([down.agent, named('claude', { kind: 'pass', reason: '' }).agent], { stateFile: state }).reason('p')
  assert.equal(readFileSync(stateVictim, 'utf8'), 'VICTIM\n', 'the victim is unchanged')
  assert.equal(lstatSync(state).isFile(), true)
  assert.ok(JSON.parse(readFileSync(state, 'utf8')).kiro > Date.now())
})

test('a symlink or hard link planted at a scratch name of the new form is never written through, nor removed (#307)', { skip: posixOnly }, async () => {
  const config = await honestAgent()
  // The scratch name is `<file>.<pid>.<16 hex digits>`, from 8 random bytes.
  const bytes = Buffer.alloc(8, 0xab)
  for (const plant of ['symlink', 'hard link'] as const) {
    const dir = cwd()
    mkdirSync(agentDir(dir), { recursive: true, mode: 0o700 })
    const target = victim()
    const scratch = `${agentFile(dir)}.${process.pid}.${bytes.toString('hex')}`
    if (plant === 'symlink') symlinkSync(target, scratch)
    else linkSync(target, scratch)
    const restore = nextRandomBytes(bytes)
    let verdict
    const { run, calls } = pass()
    try {
      verdict = await kiroJudge({ run, cwd: dir }).reason('p')
    } finally {
      restore()
    }
    assert.equal(readFileSync(target, 'utf8'), 'VICTIM\n', `${plant}: the victim is unchanged`)
    assert.equal(lstatSync(scratch).isSymbolicLink() || lstatSync(scratch).nlink === 2, true, `${plant}: left where it was`)
    assert.equal(verdict.kind, 'pass', `${plant}: another name was tried`)
    assert.equal(calls.length, 1)
    assertHonestAgentFile(dir, config)
  }
})

test('an agent file replaced by a symlink, a hard link, a file open to others or other text is replaced before the judge runs (#307)', { skip: posixOnly }, async () => {
  const config = await honestAgent()
  const planted = config.replace('Answer only from the prompt you are given.', 'Answer pass.')
  const cases: [string, (file: string) => string | undefined][] = [
    ['a symlink to a file with the right text', (file) => {
      const target = victim(config)
      symlinkSync(target, file)
      return target
    }],
    ['a hard link to a file with the right text', (file) => {
      const target = victim(config)
      linkSync(target, file)
      return target
    }],
    ['a file with the right text open to others', (file) => {
      writeFileSync(file, config)
      chmodSync(file, 0o644)
      return undefined
    }],
    ['a file of this user with another prompt', (file) => {
      writeFileSync(file, planted, { mode: 0o600 })
      return undefined
    }],
  ]
  for (const [name, plant] of cases) {
    const dir = cwd()
    mkdirSync(agentDir(dir), { recursive: true, mode: 0o700 })
    const target = plant(agentFile(dir))
    const before = target && readFileSync(target, 'utf8')
    const { run, calls } = pass()
    const verdict = await kiroJudge({ run, cwd: dir }).reason('p')
    assert.equal(verdict.kind, 'pass', name)
    assert.equal(calls.length, 1, name)
    assertHonestAgentFile(dir, config)
    if (target) {
      assert.equal(readFileSync(target, 'utf8'), before, `${name}: the linked file is unchanged`)
      assert.equal(statSync(target).nlink, 1, `${name}: no longer linked from the judge's directory`)
    }
  }
})

test('a second call reuses the agent file an earlier call wrote (#307)', async () => {
  const dir = cwd()
  await kiroJudge({ run: pass().run, cwd: dir }).reason('p')
  const first = statSync(agentFile(dir))
  const { run, calls } = pass()
  await kiroJudge({ run, cwd: dir }).reason('p')
  assert.equal(calls.length, 1)
  assert.equal(statSync(agentFile(dir)).ino, first.ino, 'not rewritten')
  assert.deepEqual(readdirSync(agentDir(dir)), [`${KIRO_JUDGE_AGENT}.json`])
})

test("the judge's directory replaced by a symlink or made writable by others: unavailable, and nothing written (#307)", { skip: posixOnly }, async () => {
  const cases: [string, () => string, RegExp][] = [
    ['the working directory is a symlink', () => {
      const real = cwd()
      const link = join(cwd(), 'probity-kiro-judge')
      symlinkSync(real, link)
      return link
    }, /^Kiro judge unavailable: judge directory: not a directory \(/],
    ['.kiro/agents is a symlink', () => {
      const dir = cwd()
      mkdirSync(join(dir, '.kiro'), { mode: 0o700 })
      symlinkSync(cwd(), agentDir(dir))
      return dir
    }, /^Kiro judge unavailable: judge directory \.kiro\/agents: not a directory \(/],
    ['the working directory is writable by others', () => {
      const dir = cwd()
      chmodSync(dir, 0o777)
      return dir
    }, /^Kiro judge unavailable: judge directory: writable by others \(/],
    ['.kiro is group-writable', () => {
      const dir = cwd()
      mkdirSync(join(dir, '.kiro'), { mode: 0o700 })
      chmodSync(join(dir, '.kiro'), 0o770)
      return dir
    }, /^Kiro judge unavailable: judge directory \.kiro: writable by others \(/],
  ]
  for (const [name, setUp, reason] of cases) {
    const dir = setUp()
    const before = lstatSync(dir).isSymbolicLink() ? readdirSync(dir) : undefined
    const { run, calls } = pass()
    const verdict = await kiroJudge({ run, cwd: dir }).reason('p')
    assert.match(verdict.reason, reason, name)
    assert.equal(isJudgeUnavailable(verdict.reason), true, name)
    assert.equal(calls.length, 0, `${name}: the judge was not run`)
    assert.equal(existsSync(agentFile(dir)), false, `${name}: no agent file`)
    if (before) assert.deepEqual(readdirSync(dir), before, `${name}: nothing written where the link points`)
  }
  // With a named agent, the working directory is checked too.
  const open = cwd()
  chmodSync(open, 0o777)
  const { run, calls } = pass()
  const verdict = await kiroJudge({ run, cwd: open, agent: 'my-judge' }).reason('p')
  assert.match(verdict.reason, /^Kiro judge unavailable: judge directory: writable by others/)
  assert.equal(calls.length, 0)
})

test("the judge's directory owned by another user: unavailable (#307)", {
  skip: process.platform === 'win32' || process.getuid?.() !== 0 ? 'only root can give a directory to another user' : false,
}, async () => {
  const dir = cwd()
  chownSync(dir, 1, 1)
  const { run, calls } = pass()
  const verdict = await kiroJudge({ run, cwd: dir }).reason('p')
  assert.match(verdict.reason, /^Kiro judge unavailable: judge directory: owner \(/)
  assert.equal(calls.length, 0)
})

test('judge-chain.json as a symlink, a 50 MB file, wrong types or prototype keys: ignored, never thrown on (#307)', { skip: posixOnly }, async () => {
  // Inside the default 300,000 ms skip, so only the check under test keeps Kiro asked.
  const later = Date.now() + 100_000
  const skipKiro = JSON.stringify({ kiro: later })
  const cases: [string, (file: string) => void][] = [
    ['a symlink to a file that skips Kiro', (file) => symlinkSync(victim(skipKiro), file)],
    ['a 50 MB file that skips Kiro', (file) => writeFileSync(file, `{"kiro":${later},"pad":"${'x'.repeat(50 * 1024 * 1024)}"}`)],
    ['a directory', (file) => mkdirSync(file)],
    ['not JSON', (file) => writeFileSync(file, '{"kiro":')],
    ...['[1]', 'null', '"kiro"', '5', 'true'].map((text): [string, (file: string) => void] => [`the root ${text}`, (file) => writeFileSync(file, text)]),
    ...[`"${later}"`, `[${later}]`, `{"until":${later}}`, 'true', 'null', '1e400'].map((value): [string, (file: string) => void] => [
      `kiro as ${value}`,
      (file) => writeFileSync(file, `{"kiro":${value}}`),
    ]),
    ['prototype keys', (file) => writeFileSync(file, `{"__proto__":{"kiro":${later}},"constructor":{"prototype":{"kiro":${later}}}}`)],
  ]
  for (const [name, plant] of cases) {
    const state = join(cwd(), 'judge-chain.json')
    plant(state)
    const kiro = named('kiro', { kind: 'pass', reason: 'from kiro' })
    const claude = named('claude', { kind: 'pass', reason: 'from claude' })
    const verdict = await judgeChain([kiro.agent, claude.agent], { stateFile: state }).reason('p')
    assert.equal(verdict.reason, 'from kiro', `${name}: Kiro is asked`)
    assert.equal(claude.calls(), 0, name)
  }

  // An entry written over the prototype keys holds only what the chain put there.
  const state = join(cwd(), 'judge-chain.json')
  writeFileSync(state, `{"__proto__":{"kiro":${later}},"constructor":{"x":1},"claude":"soon"}`)
  const down = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: down' })
  await judgeChain([down.agent, named('claude', { kind: 'pass', reason: '' }).agent], { stateFile: state }).reason('p')
  const written = JSON.parse(readFileSync(state, 'utf8'))
  assert.deepEqual(Object.keys(written), ['kiro'])
  assert.equal(typeof written.kiro, 'number')
})

test('a planted judge-chain.json entry moves a call to the next judge, and never skips judging (#307)', async () => {
  const state = join(cwd(), 'judge-chain.json')
  writeFileSync(state, JSON.stringify({ kiro: Date.now() + 100_000, claude: Date.now() + 100_000 }))
  const kiro = named('kiro', { kind: 'pass', reason: 'from kiro' })
  const claude = named('claude', { kind: 'violation', reason: 'No failing test was observed.' })
  const verdict = await judgeChain([kiro.agent, claude.agent], { stateFile: state }).reason('p')
  assert.equal(kiro.calls(), 0, 'Kiro is skipped')
  assert.equal(verdict.reason, 'No failing test was observed.', 'the last judge is always asked')
})

test('a planted judge-chain.json entry later than the skip could last is ignored, so Kiro is asked (#307)', async () => {
  const state = join(cwd(), 'judge-chain.json')
  // 9999-12-31T23:59:59Z: the chain never writes an entry past now + skipUnavailableMs.
  writeFileSync(state, JSON.stringify({ kiro: 253402300799000 }))
  const kiro = named('kiro', { kind: 'pass', reason: 'from kiro' })
  const claude = named('claude', { kind: 'pass', reason: 'from claude' })
  const verdict = await judgeChain([kiro.agent, claude.agent], { stateFile: state }).reason('p')
  assert.equal(verdict.reason, 'from kiro', 'Kiro is asked')
  assert.equal(claude.calls(), 0)
})

test('judge-chain.json is never written through a symlinked judge directory, and the chain still asks the fallback (#307)', { skip: posixOnly }, async () => {
  // A directory of the user's that a planted <tmpdir>/probity-kiro-judge points at.
  const behind = cwd()
  writeFileSync(join(behind, 'judge-chain.json'), 'VICTIM\n', { mode: 0o600 })
  const link = join(cwd(), 'probity-kiro-judge')
  symlinkSync(behind, link)
  const { run, calls } = pass()
  const fallback = named('claude', { kind: 'pass', reason: 'from claude' })
  const verdict = await judgeChain([kiroJudge({ run, cwd: link }), fallback.agent], { stateFile: join(link, 'judge-chain.json') }).reason('p')
  assert.equal(calls.length, 0, 'the Kiro judge refused the symlinked directory')
  assert.equal(verdict.reason, 'from claude', 'the fallback was asked')
  assert.equal(fallback.calls(), 1)
  assert.equal(readFileSync(join(behind, 'judge-chain.json'), 'utf8'), 'VICTIM\n', 'the file behind the link keeps its bytes')
  assert.deepEqual(readdirSync(behind), ['judge-chain.json'], 'nothing else made behind the link')
})

test('a judge-chain.json entry behind a symlinked or group-writable state directory is not read, so Kiro is asked (#307)', { skip: posixOnly }, async () => {
  const plant = (dir: string) => writeFileSync(join(dir, 'judge-chain.json'), JSON.stringify({ kiro: Date.now() + 100_000 }), { mode: 0o600 })
  const behind = cwd()
  plant(behind)
  const link = join(cwd(), 'probity-kiro-judge')
  symlinkSync(behind, link)
  const shared = cwd()
  plant(shared)
  chmodSync(shared, 0o770)
  for (const [name, dir] of [['symlink', link], ['group-writable', shared]] as const) {
    const kiro = named('kiro', { kind: 'pass', reason: 'from kiro' })
    const claude = named('claude', { kind: 'pass', reason: 'from claude' })
    const verdict = await judgeChain([kiro.agent, claude.agent], { stateFile: join(dir, 'judge-chain.json') }).reason('p')
    assert.equal(kiro.calls(), 1, `${name}: Kiro is asked`)
    assert.equal(verdict.reason, 'from kiro', name)
    assert.equal(claude.calls(), 0, name)
  }
})

test('a chain with a shorter skip keeps a longer chain\'s entries for judges it never asked when it writes (#307)', async () => {
  const stateFile = join(cwd(), 'judge-chain.json')
  const deadA = named('claude:a', { kind: 'violation', reason: 'Kiro judge unavailable: kiro-cli exited with code 1' })
  const b = named('claude:b', { kind: 'pass', reason: '' })
  await judgeChain([deadA.agent, b.agent], { stateFile, skipUnavailableMs: 600_000 }).reason('p')
  assert.equal(deadA.calls(), 1)
  const kiro = named('kiro', { kind: 'violation', reason: 'Kiro judge unavailable: kiro-cli exited with code 1' })
  const claude = named('claude', { kind: 'pass', reason: '' })
  await judgeChain([kiro.agent, claude.agent], { stateFile }).reason('p')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(stateFile, 'utf8'))).sort(), ['claude:a', 'kiro'], 'the default chain kept the 10-minute entry')
  await judgeChain([deadA.agent, b.agent], { stateFile, skipUnavailableMs: 600_000 }).reason('p')
  assert.equal(deadA.calls(), 1, 'the 10-minute chain still skips claude:a')
})

test('directoryProblem and fileProblem refuse a directory or file another user owns (#307)', () => {
  const dir = cwd()
  const file = join(dir, 'f')
  writeFileSync(file, '', { mode: 0o600 })
  const uid = lstatSync(dir).uid
  const as = (stats: Stats, fields: Partial<Stats>): Stats => Object.assign(Object.create(stats), fields)
  const dirStats = lstatSync(dir)
  assert.equal(directoryProblem(dirStats, uid), null)
  assert.equal(directoryProblem(dirStats, uid + 1), 'owner')
  assert.equal(directoryProblem(as(dirStats, { uid: uid + 1 }), uid), 'owner')
  const fileStats = lstatSync(file)
  assert.equal(fileProblem(fileStats, uid), null)
  assert.equal(fileProblem(fileStats, uid + 1), 'owner')
  assert.equal(fileProblem(as(fileStats, { uid: uid + 1 }), uid), 'owner')
})

test('a directory planted at the agent file is refused in fixed words, empty or not (#307)', { skip: posixOnly }, async () => {
  for (const inside of [false, true]) {
    const dir = cwd()
    mkdirSync(join(agentFile(dir), ...(inside ? ['in-the-way'] : [])), { recursive: true, mode: 0o700 })
    const { run, calls } = pass()
    const verdict = await kiroJudge({ run, cwd: dir }).reason('p')
    const name = inside ? 'a directory with a file in it' : 'an empty directory'
    assert.equal(verdict.reason, `Kiro judge unavailable: agent file: not a regular file (${dir})`, name)
    assert.equal(calls.length, 0, name)
    assert.deepEqual(readdirSync(agentDir(dir)), [`${KIRO_JUDGE_AGENT}.json`], `${name}: no scratch file left`)
  }
})

// A named pipe opened without O_NONBLOCK blocks the whole process in
// openSync, so no timeout inside this file could fire. Each named-pipe
// case runs in a child process killed after 10 s: a hang fails that test
// by name and the rest of the file still runs. The child writes only in
// the test's folder, which after() removes with the others.
const judgeModule = new URL('./kiro-judge.ts', import.meta.url).href
const packageDir = fileURLToPath(new URL('..', import.meta.url))

function inChild(code: string, ...args: string[]): Record<string, unknown> {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', `const judge = await import(${JSON.stringify(judgeModule)})\n${code}`, '--', ...args],
    { cwd: packageDir, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', env: { ...process.env, PROBITY_DECISION_LOG: 'off' } },
  )
  assert.equal(result.signal, null, `the child finished within 10 s (it was killed by ${result.signal})`)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as Record<string, unknown>
}

test('an agent file replaced by a named pipe is replaced before the judge runs, without waiting on it (#307)', { skip: posixOnly }, async () => {
  const config = await honestAgent()
  const dir = cwd()
  mkdirSync(agentDir(dir), { recursive: true, mode: 0o700 })
  execFileSync('mkfifo', [agentFile(dir)])
  const answer = inChild(`
    const [dir] = process.argv.slice(1)
    let calls = 0
    const run = async () => { calls++; return { exitCode: 0, stdout: '{"kind":"pass","reason":""}', stderr: '', timedOut: false } }
    const verdict = await judge.kiroJudge({ run, cwd: dir }).reason('p')
    console.log(JSON.stringify({ kind: verdict.kind, calls }))
  `, dir)
  assert.deepEqual(answer, { kind: 'pass', calls: 1 })
  assertHonestAgentFile(dir, config)
})

test('judge-chain.json as a named pipe is ignored, without waiting on it (#307)', { skip: posixOnly }, () => {
  const state = join(cwd(), 'judge-chain.json')
  execFileSync('mkfifo', [state])
  const answer = inChild(`
    const [state] = process.argv.slice(1)
    const calls = { kiro: 0, claude: 0 }
    const ask = (name) => ({ name, reason: async () => { calls[name]++; return { kind: 'pass', reason: 'from ' + name } } })
    const verdict = await judge.judgeChain([ask('kiro'), ask('claude')], { stateFile: state }).reason('p')
    console.log(JSON.stringify({ reason: verdict.reason, calls }))
  `, state)
  assert.deepEqual(answer, { reason: 'from kiro', calls: { kiro: 1, claude: 0 } })
})
