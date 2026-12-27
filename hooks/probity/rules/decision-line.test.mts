// The decision line is made from Probity's `--debug` entry. These tests
// build that entry with Probity's real `run` (engine, collector and
// response), as `probity-claude` gets it, so a change in the trace's
// shape shows up here and not in a project's log.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { after } from 'node:test'

import type { Agent, Rule, RuleEntry, RuleResult } from '@nizos/probity'

import { CONCURRENT_JUDGE_TASKS, concurrentJudges } from './concurrent-judges.ts'
import { CUT_MARK, MAX_PATH_CHARS, cutPath, decisionLine, outcomeLine, type LineFacts } from './decision-line.ts'
import { withJudgeTasks } from './judge-task.ts'
import { claudeJudge, judgeChain, kiroJudge, type KiroRun } from './kiro-judge.ts'
import { anchorEntries } from './scoping.ts'
import { LINE_CAP, formatDecisionLine } from '../scripts/decision-log.mjs'

const base = pathToFileURL(createRequire(import.meta.url).resolve('@nizos/probity'))
const { run, failClosedResponse } = (await import(new URL('./cli.js', base).href)) as {
  run: (payload: string, options: { vendor: string; loadConfig: () => Promise<{ rules: readonly RuleEntry[]; ai?: Agent }> }) => Promise<{ response: string; trace: unknown[] }>
  failClosedResponse: (vendor: string, error: unknown) => string
}

const ROOT = '/repo'
// Text that must never reach a line: tool input, command, reason and prompt.
const INPUT_CANARY = 'CANARY-INPUT-7f3a'
const COMMAND_CANARY = 'CANARY-COMMAND-91be'
const REASON_CANARY = 'CANARY-REASON-c0d2'
const PROMPT_CANARY = 'CANARY-PROMPT-55e1'
const CANARIES = [INPUT_CANARY, COMMAND_CANARY, REASON_CANARY, PROMPT_CANARY]

const WRITE = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: ROOT, tool_name: 'Write', tool_input: { file_path: `${ROOT}/src/Main.kt`, content: `val x = "${INPUT_CANARY}"` } }
const BASH = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: ROOT, tool_name: 'Bash', tool_input: { command: `echo ${COMMAND_CANARY} > src/A.kt` } }
const FACTS: LineFacts = { id: '0123456789abcdef', at: '2026-01-05T10:00:00.000Z', ms: 42, harness: 'claude-code', session: 's1', tree: 'main', tool: 'Write', file: 'src/Main.kt' }

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
// Every judge reads its prompt as `<judge> <ms> <pass|deny> <canary>`, waits that long and answers.
const answer = (prompt: string) => {
  const [, ms, kind] = prompt.split(' ')
  return { ms: Number(ms), verdict: kind === 'deny' ? { kind: 'violation', reason: `Adds two tests. ${REASON_CANARY}` } : { kind: 'pass', reason: 'ok' } }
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
const cwd = mkdtempSync(join(tmpdir(), 'decision-line-'))
after(() => rmSync(cwd, { recursive: true, force: true }))
const claude = () => claudeJudge({ query: sdkQuery as never, executable: 'bundled' })
const JUDGES: Record<string, Agent> = {
  kiro: kiroJudge({ run: kiroRun(), cwd }),
  fallback: judgeChain([kiroJudge({ run: kiroRun(true), cwd }), claude()], { stateFile: false }),
  unavailable: claudeJudge({ executable: 'installed', query: sdkQuery as never }),
}
const judges: Agent = { reason: (prompt) => JUDGES[prompt.split(' ')[0]!]!.reason(prompt) }

type Spec = { task: string; judge?: string; ms?: number; deny?: boolean; throws?: boolean; notes?: string[] }
function asRule(spec: Spec): Rule {
  const rule: Rule = async (_action, ctx) => {
    if (spec.throws) throw new Error(`broke on ${REASON_CANARY}`)
    if (spec.ms === undefined) return { kind: spec.deny ? 'violation' : 'pass', reason: `Denied: ${REASON_CANARY}`, ...(spec.notes && { notes: spec.notes.map((kind) => ({ kind })) }) } as RuleResult
    const verdict = await ctx!.agent!.reason(`${spec.judge ?? 'kiro'} ${spec.ms} ${spec.deny ? 'deny' : 'pass'} ${PROMPT_CANARY}`)
    return (verdict.kind === 'violation' ? { kind: 'violation', reason: verdict.reason } : { kind: 'pass' }) as RuleResult
  }
  Object.defineProperty(rule, 'name', { value: spec.task })
  return rule
}

/** Probity's `--debug` entry for `payload` under rules made from `specs`, as `logExchange` writes it. */
async function entryOf(specs: Spec[], { payload = WRITE as object, together = false }: { payload?: object; together?: boolean } = {}) {
  const labelled = withJudgeTasks(specs.map((spec) => ({ files: ['src/**'], rules: [asRule(spec)] })))
  const rules = anchorEntries(together ? concurrentJudges(labelled, { tasks: CONCURRENT_JUDGE_TASKS, root: ROOT }) : labelled, ROOT)
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const { response, trace } = await run(raw, { vendor: 'claude-code', loadConfig: async () => ({ rules, ai: judges }) })
  // logExchange keeps a response that is not JSON (an allow is empty) as its text.
  let logged: unknown = response
  try {
    logged = JSON.parse(response)
  } catch {}
  return { entry: { datetime: new Date().toISOString(), request: payload, response: logged, trace }, answer: response }
}

/** The line as the log gets it, checked against the cap and the canaries. */
function written(line: object) {
  const text = formatDecisionLine(line)
  assert.ok(text, 'the line formats')
  assert.ok(Buffer.byteLength(text) <= LINE_CAP, `${Buffer.byteLength(text)} bytes`)
  for (const canary of CANARIES) assert.ok(!text.includes(canary), `${canary} in ${text}`)
  return JSON.parse(text)
}

test('a pass: the facts, allow, and each rule with its kind and duration, nothing else', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd' }, { task: 'enforcePortsBoundary', ms: 5 }])
  const line = written(decisionLine(entry, answer, FACTS))
  assert.deepEqual(Object.keys(line), ['v', 'id', 'at', 'harness', 'session', 'tree', 'tool', 'file', 'decision', 'ms', 'rules'])
  assert.equal(line.v, 1)
  assert.equal(line.decision, 'allow')
  assert.deepEqual(line.rules.map((rule: { rule: string; kind: string }) => [rule.rule, rule.kind]), [['enforceTdd', 'pass'], ['enforcePortsBoundary', 'pass']])
  for (const rule of line.rules) assert.ok(Number.isInteger(rule.ms), 'ms is whole')
  assert.deepEqual(line.rules[1].calls.map((call: Record<string, unknown>) => [call.judge, call.task, call.kind]), [['kiro', 'enforcePortsBoundary', 'pass']])
})

test('a deny: the rule, the class, the reason as a hash and a length, and no reason text', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd', ms: 5, deny: true }])
  const line = written(decisionLine(entry, answer, FACTS))
  const reason = JSON.parse(answer).hookSpecificOutput.permissionDecisionReason as string
  assert.deepEqual([line.decision, line.by, line.class], ['deny', 'enforceTdd', 'policy'])
  assert.match(line.reasonHash, /^[0-9a-f]{12}$/)
  assert.equal(line.reasonLen, [...reason].length)
  assert.equal('reason' in line, false)
  assert.equal(line.rules[0].kind, 'violation')
})

test('with reasons kept, only the first n characters of the reason are, cut on a code point', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd', deny: true }])
  const reason = JSON.parse(answer).hookSpecificOutput.permissionDecisionReason as string
  const line = JSON.parse(formatDecisionLine(decisionLine(entry, answer, FACTS, { reasons: 20 }))!)
  assert.equal(line.reason, reason.slice(0, 20))
  assert.ok(!JSON.stringify(line).includes(REASON_CANARY))
  // An astral character across the cut is kept whole or not at all.
  const astral = answer.replace('Probity: ', 'Probity: \u{1F600}')
  const cut = decisionLine(entry, astral, FACTS, { reasons: 10 })
  assert.equal(cut.reason, 'Probity: \u{1F600}')
  assert.equal(decisionLine(entry, astral, FACTS, { reasons: 0 }).reason, undefined)
})

test('a rule that throws: kind error, the rule as by, and class rule-error', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd' }, { task: 'enforceAcceptanceLanguage', throws: true }])
  const line = written(decisionLine(entry, answer, FACTS))
  assert.deepEqual([line.decision, line.by, line.class], ['deny', 'enforceAcceptanceLanguage', 'rule-error'])
  assert.deepEqual(line.rules.map((rule: { kind: string }) => rule.kind), ['pass', 'error'])
})

test('a payload Probity cannot parse: by probity:payload, class payload, no rules', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd' }], { payload: { tool_name: 'Write' } })
  const line = written(decisionLine(entry, answer, FACTS))
  assert.deepEqual([line.decision, line.by, line.class, line.rules], ['deny', 'probity:payload', 'payload', undefined])
})

test('a config that fails to load (an empty trace): by probity:config, class config', () => {
  const response = failClosedResponse('claude-code', new Error(`cannot load ${REASON_CANARY}`))
  const entry = { datetime: '2026-01-05T10:00:00Z', request: '', response: JSON.parse(response), trace: [] }
  const line = written(decisionLine(entry, response, FACTS))
  assert.deepEqual([line.decision, line.by, line.class, line.rules], ['deny', 'probity:config', 'config', undefined])
})

test('judges run together: the early rule keeps started-early with its call time, and calls are marked together', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd', ms: 150 }, { task: 'enforceAcceptanceLanguage', ms: 20 }], { together: true })
  const line = written(decisionLine(entry, answer, FACTS))
  const early = line.rules.find((rule: { rule: string }) => rule.rule === 'enforceAcceptanceLanguage')
  assert.deepEqual(early.notes, ['started-early'])
  assert.ok(Number.isInteger(early.callMs) && early.callMs >= 0, JSON.stringify(early))
  const calls = line.rules.flatMap((rule: { calls?: unknown[] }) => rule.calls ?? [])
  assert.equal(calls.length, 2)
  assert.ok(calls.every((call: { together?: boolean }) => call.together === true), JSON.stringify(calls))
})

test('a fallback chain: the judge that answered, with the fallback count', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd', judge: 'fallback', ms: 5 }])
  const [call] = written(decisionLine(entry, answer, FACTS)).rules[0].calls
  assert.deepEqual([call.judge, call.fallback, call.kind], ['claude', 1, 'pass'])
})

test('an unavailable judge: class judge-unavailable, and the call marked unavailable', async () => {
  const saved = process.env.PATH
  const savedExec = process.env.CLAUDE_CODE_EXECPATH
  process.env.PATH = ''
  delete process.env.CLAUDE_CODE_EXECPATH
  try {
    const { entry, answer } = await entryOf([{ task: 'enforceTdd', judge: 'unavailable', ms: 0 }])
    const line = written(decisionLine(entry, answer, FACTS))
    assert.deepEqual([line.decision, line.class], ['deny', 'judge-unavailable'])
    assert.equal(line.rules[0].calls[0].unavailable, true)
  } finally {
    process.env.PATH = saved
    if (savedExec !== undefined) process.env.CLAUDE_CODE_EXECPATH = savedExec
  }
})

test('a rule name, note kind or task outside the allowed forms becomes (other)', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd', notes: ['fast-path', 'my-secret-note'] }])
  const step = (entry.trace as Record<string, unknown>[])[0]!
  step.rule = `rule with ${INPUT_CANARY} in its name`
  const line = written(decisionLine(entry, answer, FACTS))
  assert.equal(line.rules[0].rule, '(other)')
  assert.deepEqual(line.rules[0].notes, ['fast-path', '(other)'])
})

test('a Bash call keeps the writes it was given and never the command', async () => {
  const { entry, answer } = await entryOf([{ task: 'forbidShellWritesToScopedFiles' }], { payload: BASH })
  const facts: LineFacts = { ...FACTS, tool: 'Bash', file: undefined, writes: ['src/A.kt'], trees: 2 }
  const line = written(decisionLine(entry, answer, facts))
  assert.deepEqual([line.tool, line.writes, line.trees, 'file' in line], ['Bash', ['src/A.kt'], 2, false])
})

test('a missing entry still gives a true line: the answer, and the trace marked missing', () => {
  const response = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Probity: ${REASON_CANARY}` } })
  for (const entry of [null, undefined, 'not json', { trace: 'no' }]) {
    const line = written(decisionLine(entry, response, FACTS))
    assert.deepEqual([line.decision, line.missing, line.rules, line.by], ['deny', ['trace'], undefined, undefined])
    assert.match(line.reasonHash, /^[0-9a-f]{12}$/)
  }
  assert.equal(written(decisionLine(null, '', FACTS)).decision, 'allow')
})

test('an outcome the wrapper decides: its fixed by and class, no rules', () => {
  const line = written(outcomeLine(FACTS, { decision: 'timeout', by: 'probity-claude:timeout', class: 'timeout', reason: `Probity: took too long ${REASON_CANARY}` }))
  assert.deepEqual([line.decision, line.by, line.class, line.rules], ['timeout', 'probity-claude:timeout', 'timeout', undefined])
  assert.match(line.reasonHash, /^[0-9a-f]{12}$/)
  assert.equal(outcomeLine(FACTS, { decision: 'allow', by: 'probity-claude:config-broken', class: 'config' }).reasonHash, undefined)
})

test('a line with many rules is cut to the cap and stays valid', async () => {
  const { entry, answer } = await entryOf(Array.from({ length: 80 }, (_, i) => ({ task: `rule${i}WithALongishName` })))
  const text = formatDecisionLine(decisionLine(entry, answer, FACTS))!
  assert.ok(Buffer.byteLength(text) <= LINE_CAP)
  const line = JSON.parse(text)
  assert.equal(line.truncated, true)
  assert.equal(line.decision, 'allow', 'the cut takes rules first')
})

// Issue #267, review R1: the judged agent chooses the paths, so each is
// cut before it can crowd the decision out of the line.
test('file and each writes entry are cut to 256 code points, the cut marked, and the line says it was cut', () => {
  const long = `src/${'\u{1F600}'.repeat(400)}`
  const line = written(outcomeLine({ ...FACTS, file: long, writes: ['src/A.kt', long] }, { decision: 'deny', by: 'probity-claude:config-guard', class: 'config' }))
  for (const path of [line.file, line.writes[1]]) {
    assert.equal([...path].length, MAX_PATH_CHARS)
    assert.ok(path.endsWith(CUT_MARK), path)
    assert.equal(path, `src/${'\u{1F600}'.repeat(MAX_PATH_CHARS - 5)}${CUT_MARK}`, 'no surrogate pair is split')
  }
  assert.equal(line.writes[0], 'src/A.kt')
  assert.equal(line.truncated, true)
  assert.deepEqual([line.decision, line.by, line.class], ['deny', 'probity-claude:config-guard', 'config'])
  const exact = 'p'.repeat(MAX_PATH_CHARS)
  assert.equal(cutPath(exact), exact)
  assert.equal(written(decisionLine(null, '', { ...FACTS, file: exact })).truncated, undefined)
})

test('a 4,000-character file keeps decision, by and class on a rule deny', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd', deny: true }])
  const line = written(decisionLine(entry, answer, { ...FACTS, file: `src/${'a'.repeat(4000)}` }))
  assert.deepEqual([line.decision, line.by, line.class, line.truncated], ['deny', 'enforceTdd', 'policy', true])
  assert.equal([...line.file].length, MAX_PATH_CHARS)
})

test('a tree name outside the report\'s NAME form becomes (other)', () => {
  assert.equal(written(decisionLine(null, '', { ...FACTS, tree: `wt\n${INPUT_CANARY}` })).tree, '(other)')
  assert.equal(written(decisionLine(null, '', { ...FACTS, tree: 'w'.repeat(255) })).tree, '(other)')
  assert.equal(written(decisionLine(null, '', { ...FACTS, tree: 'project-wt' })).tree, 'project-wt')
})

// Review F1: the engine stops at the first violation, but a trace that
// covers more than one action can end on a pass.
test('by comes from the last violation in the trace, not from the last step', () => {
  const response = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Probity: denied' } })
  const trace = [
    { kind: 'rule-evaluated', rule: 'enforceTdd', durationMs: 2, result: { kind: 'violation', reason: 'denied' } },
    { kind: 'rule-evaluated', rule: 'enforcePortsBoundary', durationMs: 1, result: { kind: 'pass' } },
  ]
  const line = written(decisionLine({ trace }, response, FACTS))
  assert.deepEqual([line.decision, line.by, line.class], ['deny', 'enforceTdd', 'policy'])
})

// Issue #267, PR 3: the Kiro shim's stage timings ride on the wrapper's
// line under `kiro`, last, so a cut line loses them first, and only names
// of the NAME form with whole milliseconds are kept.
test('kiro goes last, after rules, and keeps only stage names of the NAME form with whole milliseconds', async () => {
  const { entry, answer } = await entryOf([{ task: 'enforceTdd' }])
  const stages = { worktree: 12, input: 15, 'bad name': 3, [`x\n${INPUT_CANARY}`]: 4, half: 2.5, negative: -1, huge: 3_600_001, text: 'five', ['n'.repeat(81)]: 1 }
  const line = written(decisionLine(entry, answer, { ...FACTS, kiro: { stages } as never }))
  assert.deepEqual(Object.keys(line).slice(-2), ['rules', 'kiro'])
  assert.deepEqual(line.kiro, { stages: { worktree: 12, input: 15 } })
  const outcome = written(outcomeLine({ ...FACTS, kiro: { stages: { deadline: 30 } } }, { decision: 'timeout', by: 'probity-claude:timeout', class: 'timeout' }))
  assert.deepEqual([Object.keys(outcome).at(-1), outcome.kiro], ['kiro', { stages: { deadline: 30 } }])
})

test('a kiro object with nothing usable is left out, and more than 16 stages keep the first 16', () => {
  assert.equal('kiro' in written(decisionLine(null, '', { ...FACTS, kiro: { stages: { 'bad name': 1 } } })), false)
  assert.equal('kiro' in written(decisionLine(null, '', { ...FACTS, kiro: 'stages' as never })), false)
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`s${i}`, i]))
  assert.deepEqual(Object.keys(written(decisionLine(null, '', { ...FACTS, kiro: { stages: many } })).kiro.stages), Object.keys(many).slice(0, 16))
})

test('a line over the cap loses kiro before anything else', () => {
  const writes = Array.from({ length: 20 }, (_, i) => `src/${i}/${'w'.repeat(200)}`)
  const facts = { ...FACTS, tool: 'Bash', file: undefined, writes, kiro: { stages: { worktree: 12, input: 15 } } }
  const line = written(outcomeLine(facts, { decision: 'deny', by: 'probity-claude:config-guard', class: 'config' }))
  assert.equal('kiro' in line, false)
  assert.equal(line.truncated, true)
  assert.deepEqual([line.decision, line.by, line.class], ['deny', 'probity-claude:config-guard', 'config'])
  const fits = written(outcomeLine({ ...facts, writes: writes.slice(0, 2) }, { decision: 'deny', by: 'probity-claude:config-guard', class: 'config' }))
  assert.deepEqual([fits.kiro, fits.truncated, fits.writes.length], [{ stages: { worktree: 12, input: 15 } }, undefined, 2])
})
