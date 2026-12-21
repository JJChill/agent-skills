import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { repositoryKey } from './decision-log.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'judge-report.ts')
const TSX = join(HERE, '..', 'node_modules', '.bin', 'tsx')

// One unit is 0.01 hours, so every figure below reads as a round number.
const U = 36_000
const KIRO = { judge: 'kiro', model: 'claude-sonnet-4.5', effort: 'high' }
const TASK = (task) => ({ ...KIRO, task })
// A call made inside concurrentJudges, as kiroJudge and claudeJudge log it.
const TOGETHER = (task) => ({ ...TASK(task), concurrent: true })
const DENY = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Probity: no' } }
const REQUEST = { tool_name: 'Edit', session_id: 's1', tool_input: { file_path: '/repo/src/A.kt', old_string: 'a', new_string: 'b' } }

const call = (units, verdict = { kind: 'pass', reason: 'ok' }, meta = KIRO) => ({
  durationMs: units * U,
  verdict: { ...verdict, ...(meta && { meta }) },
})
const rule = (name, result, units, agentCalls) => ({
  kind: 'rule-evaluated',
  rule: name,
  result,
  durationMs: units * U,
  ...(agentCalls && { agentCalls }),
})
const hook = (datetime, trace, { response = {}, request = REQUEST } = {}) => JSON.stringify({ datetime, request, response, trace })
const PASS = { kind: 'pass', reason: 'fine' }
const early = (units, ...notes) => ({ kind: 'pass', notes: [...notes, { kind: 'started-early', callMs: units * U }] })
const UNJUDGED = "Probity's AI judge (enforceTdd) returned no verdict, so this write was NOT judged."

const LOG = [
  // Serial, two judges.
  hook('2026-01-05T10:00:00.000Z', [
    rule('shellWriteScreen', PASS, 0),
    rule('characterizationTest(mutationProbe(enforceTdd))', PASS, 20, [call(20)]),
    rule('enforceAcceptanceLanguage', PASS, 10, [call(10)]),
  ]),
  hook('2026-01-06T10:00:00.000Z', [rule('enforceTdd', { kind: 'pass', notes: [{ kind: 'fast-path' }] }, 0)], { request: JSON.stringify(REQUEST) }),
  hook('2026-01-07T10:00:00.000Z', [
    rule('kotlinFastPath(enforceTdd)', { kind: 'pass', notes: [{ kind: 'kotlin-fast-path-declined:test-class-disabled' }] }, 30, [
      call(30, PASS, { ...KIRO, fallbackFrom: [{ judge: 'claude', reason: 'spend limit' }] }),
    ]),
  ]),
  'not json',
  JSON.stringify({ foo: 1 }),
  JSON.stringify({ at: '2026-01-07T10:00:00Z', outcome: 'allow', judges: [] }),
  hook('yesterday', []),
  hook('2026-01-12T10:00:00.000Z', [rule('enforceTdd', { kind: 'violation', reason: 'Adds two tests.' }, 40, [call(40, { kind: 'violation', reason: 'Adds two tests.' })])], { response: DENY }),
  hook('2026-01-12T11:00:00.000Z', [
    rule('enforceTdd', { kind: 'violation', reason: UNJUDGED }, 5, [
      call(5, { kind: 'violation', reason: 'Kiro judge unavailable: no answer within 5 s' }, { ...KIRO, deadlineLimited: true }),
    ]),
  ], { response: DENY }),
  // Started together: each call names its task, wherever the log filed it.
  hook('2026-01-13T10:00:00.000Z', [
    rule('enforceTdd', PASS, 25, [call(25, PASS, TOGETHER('enforceTdd')), call(12, PASS, TOGETHER('enforceAcceptanceLanguage'))]),
    rule('enforceAcceptanceLanguage', early(12), 0),
    rule('mechanicalEditFastPath(enforcePortsBoundary)', early(0, { kind: 'mechanical-edit' }), 0),
  ]),
  hook('2026-01-13T11:00:00.000Z', [
    rule('enforceTdd', PASS, 8, [call(8, PASS, TOGETHER('enforceTdd')), call(6, { kind: 'violation', reason: 'drift' }, TOGETHER('enforceAcceptanceLanguage'))]),
    rule('enforceAcceptanceLanguage', { kind: 'violation', reason: 'Wording drifts.' }, 0),
  ], { response: DENY }),
  // Serial, three judges, no judge label.
  hook('2026-01-14T10:00:00.000Z', [
    rule('enforceTdd', PASS, 1, [call(1, PASS, null)]),
    rule('enforceAcceptanceLanguage', PASS, 2, [call(2, PASS, null)]),
    rule('enforceScenarioFidelity', PASS, 3, [call(3, PASS, null)]),
  ]),
  // Started together, logged before verdicts named their task.
  hook('2026-01-14T11:00:00.000Z', [
    rule('enforceTdd', PASS, 10, [call(10), call(4)]),
    rule('enforceAcceptanceLanguage', early(4), 0),
  ]),
].join('\n') + '\n'

function report(t, content, args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'judge-report-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'debug.jsonl')
  writeFileSync(log, content)
  return spawnSync(TSX, [SCRIPT, log, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 })
}

const row = (stdout, first) => stdout.split('\n').find((line) => line.trim().startsWith(`${first} `))?.trim().split(/\s{2,}/)

test('totals count hook calls, skipped lines, judge calls, judge hours and denies', (t) => {
  const res = report(t, LOG)
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /^Period: 2026-01-05T10:00:00\.000Z to 2026-01-14T11:00:00\.000Z$/m)
  assert.match(res.stdout, /^Hook calls read: 9; lines skipped: 4 \(1 from the Kiro shim's own log, which has no rule trace\)$/m)
  assert.match(res.stdout, /^Hook calls that asked a judge: 8; judge calls: 14; judge hours: 1\.76; hook calls denied: 3$/m)
})

test('the task table reduces wrapper chains to their task and splits every evaluation into one column', (t) => {
  const res = report(t, LOG)
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /^ {2}task +evals +skipped +not decided +judged pass +deny no judge +deny policy +deny infra +calls +hours +p50 s +p90 s +pass rate$/m)
  assert.deepEqual(row(res.stdout, 'enforceTdd'), ['enforceTdd', '9', '1', '0', '6', '0', '1', '1', '9', '1.43', '504.0', '1440.0', '75.0%'])
  assert.deepEqual(row(res.stdout, 'enforceAcceptanceLanguage'), ['enforceAcceptanceLanguage', '5', '0', '1', '3', '0', '1', '0', '4', '0.30', '216.0', '432.0', '75.0%'])
  assert.deepEqual(row(res.stdout, 'enforcePortsBoundary'), ['enforcePortsBoundary', '1', '1', '0', '0', '0', '0', '0', '0', '0.00', '-', '-', '-'])
  assert.deepEqual(row(res.stdout, 'enforceScenarioFidelity'), ['enforceScenarioFidelity', '1', '0', '0', '1', '0', '0', '0', '1', '0.03', '108.0', '108.0', '100.0%'])
  assert.doesNotMatch(res.stdout, /mutationProbe|characterizationTest|shellWriteScreen/)
  assert.match(res.stdout, /1 evaluation of rules that asked no judge and noted no skip is left out/)
  assert.match(res.stdout, /not decided: a pass with no note and no judge call, which was out of scope or decided by a check that leaves no note/)
  assert.match(res.stdout, /calls are counted by the task they name/)
  assert.match(res.stdout, /1 hook call ran together with calls from a judge that names no task \(a log from before this release, or a judge other than kiroJudge and claudeJudge\): those calls' time is counted under the rule that waited/)
})

test('passes are counted by note kind with their share of the writes the rule decided', (t) => {
  const res = report(t, LOG)
  assert.match(res.stdout, /share: of the writes the rule decided/)
  assert.deepEqual(row(res.stdout, 'fast-path'), ['fast-path', 'enforceTdd', '1', '11.1%', '0'])
  assert.deepEqual(row(res.stdout, 'mechanical-edit'), ['mechanical-edit', 'enforcePortsBoundary', '1', '100.0%', '0'])
})

test('fast-path declines are counted with the judge hours of those writes', (t) => {
  const res = report(t, LOG)
  assert.deepEqual(row(res.stdout, 'test-class-disabled'), ['test-class-disabled', '1', '0.30'])
})

test('hook calls with several judges give the serial wait and the wait if run together', (t) => {
  const res = report(t, LOG)
  assert.deepEqual(row(res.stdout, 'serial'), ['serial', '2', '0.36', '0.23', '0.13', '-', '2:1 3:1'])
  assert.deepEqual(row(res.stdout, 'together'), ['together', '2', '0.51', '0.33', '0.18', '0.33', '2:2'])
})

test('a log without started-early notes has no together row', (t) => {
  const serialOnly = LOG.split('\n').filter((line) => !line.includes('started-early') && !line.includes('2026-01-13T11')).join('\n')
  const res = report(t, serialOnly)
  assert.equal(res.status, 0, res.stderr)
  assert.ok(row(res.stdout, 'serial'))
  assert.equal(row(res.stdout, 'together'), undefined)
  assert.doesNotMatch(res.stdout, /calls are counted by the task they name|ran together/)
})

test('a log where only hook calls that ran together had several judges prints no serial row', (t) => {
  const togetherOnly = LOG.split('\n').filter((line) => line.includes('2026-01-13T')).join('\n')
  const res = report(t, togetherOnly)
  assert.equal(res.status, 0, res.stderr)
  assert.ok(row(res.stdout, 'together'))
  assert.equal(row(res.stdout, 'serial'), undefined)
})

test('the judges table labels each judge by its verdict meta', (t) => {
  const res = report(t, LOG)
  assert.deepEqual(row(res.stdout, 'kiro:claude-sonnet-4.5(high)'), ['kiro:claude-sonnet-4.5(high)', '11', '1.70', '360.0', '1080.0', '1', '1', '1'])
  assert.deepEqual(row(res.stdout, '(unlabelled)'), ['(unlabelled)', '3', '0.06', '72.0', '108.0', '0', '0', '0'])
})

test('weeks are ISO weeks', (t) => {
  const res = report(t, LOG)
  assert.deepEqual(row(res.stdout, '2026-W02'), ['2026-W02', '0.60', '3', '1', '0'])
  assert.deepEqual(row(res.stdout, '2026-W03'), ['2026-W03', '1.16', '10', '1', '0'])
})

// #266: rules that ask no judge, such as the shell-write screen, deny
// without any judge time, so the task table leaves them out.
const VIOLATION = { kind: 'violation', reason: 'This shell command writes src/a.ts' }
const NO_JUDGE_LOG = [
  hook('2026-01-05T10:00:00.000Z', [rule('shellWriteScreen', VIOLATION, 0)], { response: DENY }),
  hook('2026-01-06T10:00:00.000Z', [rule('shellWriteScreen', PASS, 0), rule('enforceTdd', PASS, 1, [call(1)])]),
  hook('2026-01-12T10:00:00.000Z', [rule('shellWriteScreen', VIOLATION, 0)], { response: DENY }),
  hook('2026-01-12T11:00:00.000Z', [rule('forbidEnvEdits', VIOLATION, 0)], { response: DENY }),
  // A judging task's deny with no call stays in the task table.
  hook('2026-01-13T10:00:00.000Z', [rule('enforceTdd', VIOLATION, 0)], { response: DENY }),
].join('\n') + '\n'

test('denies by rules outside the task table get a table of their own, per 1,000 hook calls', (t) => {
  const res = report(t, NO_JUDGE_LOG)
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /^Denies with no judge call, by rule \(rules with no judge call or skip in the period read; a task that has one keeps its denies in the task table\):$/m)
  assert.match(res.stdout, /^ {2}rule +evals +denies +per 1,000 hook calls$/m)
  assert.deepEqual(row(res.stdout, 'shellWriteScreen'), ['shellWriteScreen', '3', '2', '400.0'])
  assert.deepEqual(row(res.stdout, 'forbidEnvEdits'), ['forbidEnvEdits', '1', '1', '200.0'])
  assert.deepEqual(row(res.stdout, 'enforceTdd'), ['enforceTdd', '2', '0', '0', '1', '1', '0', '0', '1', '0.01', '36.0', '36.0', '100.0%'])
  assert.doesNotMatch(res.stdout, /left out/)
  assert.deepEqual(row(res.stdout, '2026-W02'), ['2026-W02', '0.01', '1', '0', '1'])
  assert.deepEqual(row(res.stdout, '2026-W03'), ['2026-W03', '0.00', '0', '0', '2'])
  const json = JSON.parse(report(t, NO_JUDGE_LOG, ['--json']).stdout)
  assert.deepEqual(json.noJudgeDenies, [
    { rule: 'shellWriteScreen', evaluations: 3, denies: 2, perThousandHookCalls: 400 },
    { rule: 'forbidEnvEdits', evaluations: 1, denies: 1, perThousandHookCalls: 200 },
  ])
  assert.deepEqual(json.weeks.map((week) => week.noJudgeDenies), [1, 2])
  assert.equal(json.otherEvaluations, 0)
})

// The rule that evaluated more often denied less: rows sort by denies.
const SORT_LOG = [
  hook('2026-01-05T10:00:00.000Z', [rule('forbidEnvEdits', PASS, 0), rule('shellWriteScreen', VIOLATION, 0)], { response: DENY }),
  hook('2026-01-05T11:00:00.000Z', [rule('forbidEnvEdits', PASS, 0), rule('shellWriteScreen', VIOLATION, 0)], { response: DENY }),
  hook('2026-01-05T12:00:00.000Z', [rule('forbidEnvEdits', PASS, 0)]),
  hook('2026-01-05T13:00:00.000Z', [rule('forbidEnvEdits', VIOLATION, 0)], { response: DENY }),
].join('\n') + '\n'

test('the no-judge deny table lists the rule with the most denies first, not the most evaluations', (t) => {
  const res = report(t, SORT_LOG)
  assert.equal(res.status, 0, res.stderr)
  const rows = res.stdout.split('\n').filter((line) => /^ {2}(shellWriteScreen|forbidEnvEdits) /.test(line))
  assert.deepEqual(rows.map((line) => line.trim().split(/\s+/)), [
    ['shellWriteScreen', '2', '2', '500.0'],
    ['forbidEnvEdits', '4', '1', '250.0'],
  ])
  const json = JSON.parse(report(t, SORT_LOG, ['--json']).stdout)
  assert.deepEqual(json.noJudgeDenies.map(({ rule }) => rule), ['shellWriteScreen', 'forbidEnvEdits'])
})

test('a log with no deny outside the task table prints no such table', (t) => {
  const res = report(t, LOG)
  assert.doesNotMatch(res.stdout, /Denies with no judge call/)
  assert.deepEqual(JSON.parse(report(t, LOG, ['--json']).stdout).noJudgeDenies, [])
})

test('--since and --until keep the hook calls in that period', (t) => {
  const since = report(t, LOG, ['--since', '2026-01-12'])
  assert.equal(since.status, 0, since.stderr)
  assert.match(since.stdout, /Hook calls read: 6; lines skipped: 4 .*; outside the period: 3$/m)
  const until = report(t, LOG, ['--until', '2026-01-12'])
  assert.match(until.stdout, /Hook calls read: 3; lines skipped: 4 .*; outside the period: 6$/m)
  assert.equal(report(t, LOG, ['--since', 'soon']).status, 1)
  // At the boundary: --since keeps a hook call at that instant, --until drops it.
  assert.match(report(t, LOG, ['--since', '2026-01-12T10:00:00Z']).stdout, /Hook calls read: 6; .*; outside the period: 3$/m)
  assert.match(report(t, LOG, ['--until', '2026-01-12T10:00:00Z']).stdout, /Hook calls read: 3; .*; outside the period: 6$/m)
})

test('a task name over 80 characters prints as (other)', (t) => {
  const long = `kotlinFastPath(enforce${'X'.repeat(80)})`
  const res = report(t, hook('2026-01-05T10:00:00.000Z', [rule(long, PASS, 1, [call(1)])]) + '\n')
  assert.equal(res.status, 0, res.stderr)
  assert.ok(row(res.stdout, '(other)'), res.stdout)
  assert.doesNotMatch(res.stdout, /XXXX/)
})

test('--json prints the same figures as the text', (t) => {
  const text = report(t, LOG).stdout
  const res = report(t, LOG, ['--json'])
  assert.equal(res.status, 0, res.stderr)
  const json = JSON.parse(res.stdout)
  const hours = (ms) => (ms / 3_600_000).toFixed(2)
  assert.match(text, new RegExp(`judge calls: ${json.judgeCalls}; judge hours: ${hours(json.judgeMs)}; hook calls denied: ${json.deniedHookCalls}`))
  const tdd = json.tasks.find((each) => each.task === 'enforceTdd')
  assert.deepEqual(row(text, 'enforceTdd').slice(1, 10), [tdd.evaluations, tdd.skipped, tdd.notDecided, tdd.judgedPasses, tdd.unjudgedDenies, tdd.policyDenies, tdd.infraDenies, tdd.judgeCalls, hours(tdd.judgeMs)].map(String))
  assert.deepEqual([json.taggedTogether, json.untaggedTogether, json.unreachedCalls], [2, 1, 0])
  assert.deepEqual(json.weeks.map((week) => week.week), ['2026-W02', '2026-W03'])
})

test('an empty log reports nothing found', (t) => {
  const res = report(t, '')
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /Hook calls read: 0; lines skipped: 0/)
})

test('a missing log is an error with usage', () => {
  const res = spawnSync(TSX, [SCRIPT, join(tmpdir(), 'no-such-debug.jsonl')], { encoding: 'utf8' })
  assert.equal(res.status, 1)
  assert.match(res.stderr, /cannot read/)
  assert.match(res.stderr, /usage: probity-judge-report/)
})

test('an unknown option or a period that ends before it starts is refused with usage', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-report-args-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'debug.jsonl')
  writeFileSync(log, LOG)
  const cases = [
    [[log, '--jsno'], /unknown option --jsno/],
    [[log, '-j'], /unknown option -j/],
    [[log, '--since', '2026-02-01', '--until', '2026-01-01'], /--since must be before --until/],
    [[log, '--since', '2026-01-01', '--until', '2026-01-01'], /--since must be before --until/],
    [[log, '--since'], /--since takes/],
    [[log, '--since', '5'], /--since takes/],
    [[log, '--since', '2026-01-05T20:00'], /--since takes/],
    [[log, '--until', '2026-02-30'], /--until takes/],
  ]
  for (const [args, message] of cases) {
    const res = spawnSync(TSX, [SCRIPT, ...args], { encoding: 'utf8' })
    assert.equal(res.status, 1, args.join(' '))
    assert.match(res.stderr, message, args.join(' '))
    assert.match(res.stderr, /usage: probity-judge-report/)
    assert.doesNotMatch(res.stderr, /\n\s+at /, 'no stack trace')
    assert.equal(res.stdout, '')
  }
  const zoned = spawnSync(TSX, [SCRIPT, log, '--since', '2026-01-12T10:30:00+00:00', '--until', '2026-01-14T10:00Z'], { encoding: 'utf8' })
  assert.equal(zoned.status, 0, zoned.stderr)
  assert.match(zoned.stdout, /Hook calls read: 3;/)
})

test('a file in which no line is a hook call gets a hint that it may be compressed or not a Probity log', (t) => {
  const res = report(t, '\u001f\u008b\u0008 binary\n')
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, /no line was a Probity hook call: the file may be compressed or not a Probity debug log or decision log/)
  assert.equal(report(t, '').stderr, '', 'an empty file gets no hint')
})

test('a line of several megabytes is read', (t) => {
  const big = { ...REQUEST, tool_input: { file_path: '/repo/A.kt', content: 'x'.repeat(6_000_000) } }
  const res = report(t, hook('2026-01-05T10:00:00.000Z', [rule('enforceTdd', PASS, 1, [call(1)])], { request: big }) + '\n')
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /Hook calls read: 1; lines skipped: 0/)
})

test('nothing from the log but counts, durations, dates and allowed names reaches the output', (t) => {
  const canary = (field) => `CANARY ${field} "x"`
  const request = {
    tool_name: 'Write',
    session_id: 'CANARYSESSION',
    prompt: canary('prompt'),
    cwd: '/CANARYCWD/repo',
    tool_input: { file_path: '/repo/CANARYPATH.kt', old_string: canary('old'), new_string: canary('new'), content: canary('content') },
  }
  const meta = { judge: canary('judge'), model: 'm', fallbackFrom: [{ judge: canary('fallback judge'), reason: canary('fallback') }] }
  const trace = [
    rule(`fun leak() { "CANARYRULE" }`, { kind: 'pass', reason: canary('pass reason'), notes: [{ kind: `val s = "CANARYNOTE"` }] }, 1, [call(1, { kind: 'pass', reason: canary('verdict') }, meta)]),
    rule('enforceTdd', { kind: 'pass', notes: [{ kind: 'kotlin-fast-path-declined:has "CANARYDECLINE" in it' }] }, 1, [call(1, PASS, null)]),
    rule('enforceTdd', { kind: 'violation', reason: canary('deny reason') }, 1, [call(1, { kind: 'violation', reason: canary('deny verdict') })]),
    { kind: 'rule-failed', rule: 'enforceTdd', reason: canary('failure'), durationMs: 1 },
    // A rule that asks no judge and denies (#266): its name and reason are free text.
    rule(`deny() { "CANARYNOJUDGERULE" }`, { kind: 'violation', reason: canary('no-judge deny reason') }, 0),
    rule('enforceTdd(screen', { kind: 'violation', reason: canary('no-judge deny reason 2') }, 0),
  ]
  const response = { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: canary('response') } }
  const meta2 = [{ judge: 'kiro', model: canary('model only'), concurrent: canary('concurrent') }, { judge: 'kiro', effort: canary('effort only') }, { judge: 'kiro', model: 'm', effort: 'e', deadlineLimited: canary('deadline') }]
  const wider = [
    { ...rule('enforceTdd', { kind: 'pass', notes: [{ kind: 'started-early', callMs: canary('callMs') }, { kind: 'CANARYNOTE_shaped_like_a_name' }, { kind: 'kotlin-fast-path-declined:CANARYDECLINE_shaped' }] }, 1, [call(1, PASS, meta2[0])]), durationMs: canary('durationMs') },
    rule('enforceTdd', { kind: canary('result kind'), reason: canary('r') }, 1, [call(1, { kind: canary('verdict kind'), reason: canary('v') }, meta2[1])]),
    rule('enforceTdd', { kind: 'violation', reason: canary('deny2') }, 1, [call(1, { kind: 'violation', reason: canary('dv') }, meta2[2]), call(1, PASS, { task: canary('task'), judge: 'kiro' })]),
    { kind: canary('trace kind'), rule: canary('rule2') },
    { kind: 'rule-failed', rule: 'enforceTdd', result: { kind: 'violation', reason: canary('fr'), notes: [{ kind: canary('failed note') }] }, durationMs: 1, agentCalls: [call(1, PASS, { judge: canary('failed judge') })] },
  ]
  // Free text in meta.task: alone, beside a rule whose own calls name it, in a fully named hook call and a mixed one.
  const freeTask = (where) => call(1, PASS, { ...KIRO, task: canary(`task ${where}`) })
  const tasked = [
    [rule('enforceTdd', PASS, 1, [freeTask('alone, named')])],
    [rule('enforceTdd', PASS, 2, [call(1, PASS, TASK('enforceTdd')), freeTask('beside, named')])],
    [rule('enforceTdd', PASS, 2, [freeTask('alone, mixed'), call(1, PASS, null)])],
    [rule('enforceTdd', early(1), 3, [call(1, PASS, TASK('enforceTdd')), freeTask('beside, mixed'), call(1, PASS, null)])],
  ]
  const log = [
    hook('2026-01-05T10:00:00.000Z', trace, { request, response }),
    hook('2026-01-06T10:00:00.000Z', trace, { request: JSON.stringify(request) }),
    JSON.stringify({ datetime: '2026-01-07T10:00:00.000Z', request, response: JSON.stringify(response), trace: wider, [canary('extra key')]: canary('extra') }),
    JSON.stringify({ datetime: `2026-01-08 ${canary('date')}`, request, response: {}, trace: wider }),
    ...tasked.map((each) => hook('2026-01-09T10:00:00.000Z', each, { request })),
    JSON.stringify({ at: canary('at'), outcome: canary('outcome'), file: canary('shim file') }),
    canary('not json line'),
  ].join('\n') + '\n'
  for (const args of [[], ['--json']]) {
    const res = report(t, log, args)
    assert.equal(res.status, 0, res.stderr)
    assert.doesNotMatch(res.stdout, /CANARY/i, `canary in ${args.join(' ') || 'text'} output`)
    assert.match(res.stdout, /\(other\)/)
  }
})

// ---- The decision log (#267) ----

const ids = (n) => String(n).repeat(16).slice(0, 16)
const TDD_CALL = (kind) => ({ judge: 'kiro', model: 'm1', effort: 'high', task: 'enforceTdd', kind, ms: 10 * U })
/** A wrapper line: one judged rule, allowed. */
const allowLine = (at, id, over = {}) =>
  JSON.stringify({ v: 1, id, at, harness: 'kiro', session: 'sess-q7', tool: 'Write', file: 'src/A.kt', decision: 'allow', ms: 12, rules: [{ rule: 'enforceTdd', kind: 'pass', ms: 10, calls: [TDD_CALL('pass')] }], ...over })
/** A wrapper line: the judge denied. */
const denyLine = (at, id) =>
  allowLine(at, id, { decision: 'deny', by: 'enforceTdd', class: 'policy', reasonHash: 'abcdefabcdef', reasonLen: 9, rules: [{ rule: 'enforceTdd', kind: 'violation', ms: 10, calls: [TDD_CALL('violation')] }] })
const shimLine = (at, id, by, decision, kind) => JSON.stringify({ v: 1, id, at, harness: 'kiro', session: 'sess-q7', tool: 'Write', decision, by, ...(kind && { class: kind }), ms: 55_000 })

function temp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
/** Runs the report with `env` over the test's own, a key set to undefined removed. */
function run(args, { env = {}, cwd } = {}) {
  const merged = { ...process.env, ...env }
  for (const [key, value] of Object.entries(merged)) if (value === undefined) delete merged[key]
  return spawnSync(TSX, [SCRIPT, ...args], { encoding: 'utf8', env: merged, cwd, timeout: 30_000, maxBuffer: 1 << 26 })
}
const json = (res) => {
  assert.equal(res.status, 0, res.stderr)
  return JSON.parse(res.stdout)
}

test('a folder is read: its *.jsonl files in name order, not below it, with errors files and entries that are not regular files skipped unopened', (t) => {
  const dir = temp(t, 'judge-report-folder-')
  writeFileSync(join(dir, '2026-01.jsonl'), `${allowLine('2026-01-30T10:00:00.000Z', ids(1))}\n`)
  writeFileSync(join(dir, '2026-02.jsonl'), `${denyLine('2026-02-02T10:00:00.000Z', ids(2))}\n`)
  writeFileSync(join(dir, 'errors.jsonl'), `${allowLine('2026-02-03T10:00:00.000Z', ids(3))}\n`)
  writeFileSync(join(dir, '2026-02.errors.jsonl'), `${allowLine('2026-02-03T10:00:00.000Z', ids(4))}\n`)
  writeFileSync(join(dir, 'notes.txt'), `${allowLine('2026-02-03T10:00:00.000Z', ids(5))}\n`)
  mkdirSync(join(dir, 'sub.jsonl'))
  writeFileSync(join(dir, 'sub.jsonl', '2026-03.jsonl'), `${allowLine('2026-03-03T10:00:00.000Z', ids(6))}\n`)
  mkdirSync(join(dir, 'nested'))
  writeFileSync(join(dir, 'nested', '2026-03.jsonl'), `${allowLine('2026-03-03T10:00:00.000Z', ids(7))}\n`)
  symlinkSync(join(dir, '2026-01.jsonl'), join(dir, 'link.jsonl'))
  assert.equal(spawnSync('mkfifo', [join(dir, 'pipe.jsonl')]).status, 0, 'mkfifo')
  const res = run([dir])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /^Read: 0 debug entries, 2 decision lines from 2 files; skipped unread: 2 errors files, 3 entries that are not a regular file$/m)
  assert.match(res.stdout, /^Hook calls read: 2; lines skipped: 0$/m)
  assert.match(res.stdout, /^Hook calls from decision lines by harness: kiro 2; by decision: allow 1, deny 1$/m)
  const summary = json(run([dir, '--json']))
  assert.deepEqual([summary.files, summary.errorsFiles, summary.notRegularFiles, summary.decisionLines, summary.hookCalls, summary.deniedHookCalls], [2, 2, 3, 2, 2, 1])
  assert.deepEqual(summary.weeks.map((week) => week.week), ['2026-W05', '2026-W06'])
  assert.doesNotMatch(res.stdout + res.stderr, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('a file reached twice is read once: given twice, given and inside a folder given, or through a link, for decision lines and debug entries alike', (t) => {
  const dir = temp(t, 'judge-report-twice-')
  const log = join(dir, '2026-01.jsonl')
  writeFileSync(log, `${denyLine('2026-01-05T10:00:00.000Z', ids(1))}\n${allowLine('2026-01-05T11:00:00.000Z', ids(2))}\n`)
  const summary = json(run([log, log, dir, '--json']))
  assert.deepEqual([summary.files, summary.repeatedFiles, summary.decisionLines, summary.duplicateLines, summary.hookCalls, summary.judgeCalls, summary.deniedHookCalls], [1, 2, 2, 0, 2, 2, 1])
  assert.match(run([log, log]).stdout, /^Read: 0 debug entries, 2 decision lines from 1 file; skipped unread: 1 file already read$/m)
  const debug = join(dir, 'debug.log')
  writeFileSync(debug, LOG)
  const other = temp(t, 'judge-report-link2-')
  symlinkSync(debug, join(other, 'via-link.log'))
  const twice = json(run([debug, debug, join(other, 'via-link.log'), '--json']))
  assert.deepEqual([twice.files, twice.repeatedFiles, twice.debugEntries, twice.hookCalls], [1, 2, 9, 9])
})

for (const [by, decision, kind, shimWins] of [
  ['probity-kiro:timeout', 'timeout', 'timeout', true],
  ['probity-kiro:error', 'error', 'infra', true],
  ['probity-kiro:run', 'error', 'infra', true],
  ['probity-kiro:bare-probity', 'allow', undefined, false],
  ['probity-kiro:translate', 'deny', 'payload', false],
]) {
  test(`a wrapper line and a ${by} line with one id in two files, in either order`, (t) => {
    const dir = temp(t, 'judge-report-pair-')
    const wrapper = join(dir, '2026-01.jsonl')
    const shim = join(dir, '2026-02.jsonl')
    writeFileSync(wrapper, `${denyLine('2026-01-31T23:59:59.000Z', ids(1))}\n`)
    writeFileSync(shim, `${shimLine('2026-02-02T00:00:01.000Z', ids(1), by, decision, kind)}\n`)
    for (const order of [[wrapper, shim], [shim, wrapper], [dir]]) {
      const summary = json(run([...order, '--json']))
      const what = `${by}, ${order.length === 1 ? 'the folder' : order[0] === wrapper ? 'wrapper first' : 'shim first'}`
      assert.deepEqual([summary.hookCalls, summary.duplicateLines, summary.shimDecisions, summary.deniedHookCalls], [1, 0, shimWins ? 1 : 0, shimWins ? 0 : 1], what)
      assert.deepEqual(summary.decisions, { [shimWins ? decision : 'deny']: 1 }, what)
      assert.deepEqual(summary.tasks.map((task) => [task.task, task.policyDenies, task.judgeCalls]), [['enforceTdd', 1, 1]], what)
      assert.deepEqual(summary.weeks.map((week) => week.week), ['2026-W05'], `${what}: the call's week is the wrapper line's`)
    }
  })
}

test('with no path, it reads this repository\'s decision log where the hook writes it, or says why it cannot in one line', (t) => {
  const home = temp(t, 'judge-report-home-')
  const project = join(home, 'project')
  mkdirSync(project)
  const key = repositoryKey(project)
  const write = (folder, files) => {
    mkdirSync(folder, { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text)
  }
  write(join(home, '.local', 'state', 'probity', 'decisions', key), {
    '2026-01.jsonl': `${allowLine('2026-01-05T10:00:00.000Z', ids(1))}\n`,
    '2026-02.jsonl': `${allowLine('2026-02-05T10:00:00.000Z', ids(2))}\n`,
    'errors.jsonl': '{"at":"2026-02-05T10:00:00.000Z","problem":"log file: links"}\n',
  })
  write(join(home, 'state', 'probity', 'decisions', key), { '2026-03.jsonl': `${allowLine('2026-03-05T10:00:00.000Z', ids(3))}\n` })
  write(join(home, 'named'), { '2026-01.jsonl': `${allowLine('2026-01-05T10:00:00.000Z', ids(4))}\n`, '2026-02.jsonl': `${allowLine('2026-02-05T10:00:00.000Z', ids(5))}\n`, '2026-03.jsonl': `${allowLine('2026-03-05T10:00:00.000Z', ids(6))}\n` })
  write(home, { 'mine.jsonl': `${allowLine('2026-01-05T10:00:00.000Z', ids(7))}\n` })
  const base = { HOME: home, XDG_STATE_HOME: undefined, PROBITY_DECISION_LOG: undefined }
  const read = (env) => json(run(['--json'], { env: { ...base, ...env }, cwd: project }))
  let summary = read({})
  assert.deepEqual([summary.files, summary.errorsFiles, summary.hookCalls], [2, 1, 2], 'the default folder')
  assert.deepEqual([read({ XDG_STATE_HOME: join(home, 'state') }).hookCalls], [1], 'under XDG_STATE_HOME')
  summary = read({ PROBITY_DECISION_LOG: join(home, 'named') })
  assert.deepEqual([summary.files, summary.hookCalls], [3, 3], 'a named folder: every month')
  summary = read({ PROBITY_DECISION_LOG: '~/mine.jsonl' })
  assert.deepEqual([summary.files, summary.hookCalls], [1, 1], 'a named file')
  const text = run([], { env: base, cwd: project })
  assert.equal(text.status, 0, text.stderr)
  assert.ok(!text.stdout.includes(key) && !text.stdout.includes(home), 'no path or key is printed')

  const CHECK = 'node node_modules/@jjchill/probity-rules/scripts/decision-log-writer\\.mjs --check'
  write(join(home, 'folder.jsonl'), {})
  for (const [env, message] of [
    [{ PROBITY_DECISION_LOG: 'off' }, /^probity-judge-report: the decision log is off \(PROBITY_DECISION_LOG\); give a log to read$/],
    [{ PROBITY_DECISION_LOG: 'relative/x.jsonl' }, /^probity-judge-report: no decision log to read: PROBITY_DECISION_LOG: not an absolute path$/],
    [{ HOME: join(home, 'empty') }, new RegExp(`^probity-judge-report: no decision log yet at the configured location; run ${CHECK} to see where it is$`)],
    [{ PROBITY_DECISION_LOG: join(home, 'none.jsonl') }, new RegExp(`^probity-judge-report: no decision log yet at the configured location; run ${CHECK} to see where it is$`)],
    [{ PROBITY_DECISION_LOG: join(home, 'folder.jsonl') }, /^probity-judge-report: cannot read the decision log: not a regular file$/],
  ]) {
    const res = run([], { env: { ...base, ...env }, cwd: project })
    assert.equal(res.status, 1, JSON.stringify(env))
    assert.equal(res.stdout, '')
    assert.equal(res.stderr.trimEnd().split('\n').length, 1, `one line: ${res.stderr}`)
    assert.match(res.stderr.trimEnd(), message)
  }
  assert.ok(!existsSync(join(home, 'empty')), 'reading creates nothing')
})

test('--since and --until apply to the decision lines of every file, on the boundaries', (t) => {
  const dir = temp(t, 'judge-report-period-')
  writeFileSync(join(dir, '2026-01.jsonl'), `${allowLine('2026-01-31T23:59:59.999Z', ids(1))}\n${allowLine('2026-02-01T00:00:00.000Z', ids(2))}\n`)
  writeFileSync(join(dir, '2026-02.jsonl'), `${allowLine('2026-02-28T23:59:59.999Z', ids(3))}\n${allowLine('2026-03-01T00:00:00.000Z', ids(4))}\n`)
  const summary = json(run([join(dir, '2026-01.jsonl'), join(dir, '2026-02.jsonl'), '--since', '2026-02-01', '--until', '2026-03-01', '--json']))
  assert.deepEqual([summary.hookCalls, summary.outsidePeriod, summary.from, summary.to], [2, 2, '2026-02-01T00:00:00.000Z', '2026-02-28T23:59:59.999Z'])
})

test('debug entries and decision lines in one run are both read, with a line saying a call in both is counted twice', (t) => {
  const dir = temp(t, 'judge-report-mixed-')
  writeFileSync(join(dir, 'debug.jsonl'), LOG)
  writeFileSync(join(dir, '2026-01.jsonl'), `${denyLine('2026-01-05T10:00:00.000Z', ids(1))}\n`)
  const res = run([join(dir, 'debug.jsonl'), join(dir, '2026-01.jsonl')])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /^Read: 9 debug entries, 1 decision line from 2 files$/m)
  assert.match(res.stdout, /^Hook calls read: 10; /m)
  assert.match(res.stdout, /^Debug entries and decision lines were both read: nothing in a debug entry ties it to its decision line, so a hook call in both is counted twice$/m)
})

test('a line of the decision log reaches the output only as counts and names of the allowed form, and never stderr', (t) => {
  const dir = join(temp(t, 'judge-report-hostile-'), 'CANARYfolder')
  mkdirSync(dir)
  const C = 'CANARY "x"'
  const lines = [
    JSON.stringify({ v: 1, id: ids(1), at: '2026-01-05T10:00:00.000Z', harness: C, session: C, tool: C, file: C, writes: [C], decision: C, by: C, class: C, reasonHash: C, reason: C, ms: 1, missing: [C], rules: [{ rule: C, kind: 'violation', ms: 1, notes: [C], calls: [{ judge: C, model: C, effort: C, task: C, kind: C, ms: 1 }] }], kiro: { stages: { [C]: 1 } } }),
    JSON.stringify({ v: 1, id: ids(2), at: '2026-01-05T10:00:00.000Z', harness: 'kiro', decision: 'deny', by: `probity-kiro:${C}`, class: C, ms: 1 }),
    JSON.stringify({ v: 1, id: ids(3), at: '2026-01-05T10:00:00.000Z', decision: 'allow', harness: C.repeat(5_000) }),
    JSON.stringify({ v: 1, id: C, at: C, decision: C }),
    JSON.stringify({ v: 7, id: ids(4), at: C, decision: C, by: C }),
    `{"v":1,"id":"${ids(5)}","at":"2026-01-05T10:00:00.000Z","decision":"allow","rules":[{"rule":"enforceTdd","kind":"pass","ms":1e400,"calls":[{"judge":"kiro","ms":-1},{"judge":"kiro","ms":1e300}]}]}`,
  ]
  writeFileSync(join(dir, 'CANARYname.jsonl'), `${lines.join('\n')}\n`)
  for (const args of [[dir], [dir, '--json'], [join(dir, 'CANARYname.jsonl')]]) {
    const res = run(args)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stderr, '')
    assert.doesNotMatch(res.stdout, /CANARY/i, args.join(' '))
    assert.match(res.stdout, /\(other\)/)
  }
  const summary = json(run([dir, '--json']))
  assert.deepEqual([summary.decisionLines, summary.otherVersionLines, summary.skippedLines, summary.judgeMs], [3, 1, 3, 1])
})

test('a path that cannot be read, or is not a file or folder, fails with one line and exit 1, without waiting on a FIFO', (t) => {
  const dir = temp(t, 'judge-report-unreadable-')
  const fifo = join(dir, 'pipe.jsonl')
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0, 'mkfifo')
  const cases = [[fifo, /^cannot read .*pipe\.jsonl: not a regular file$/m]]
  if (process.getuid?.() !== 0) {
    const locked = join(dir, 'locked.jsonl')
    writeFileSync(locked, `${allowLine('2026-01-05T10:00:00.000Z', ids(1))}\n`)
    chmodSync(locked, 0o000)
    cases.push([locked, /^cannot read .*locked\.jsonl: EACCES/m])
  }
  for (const [path, message] of cases) {
    const res = run([path])
    assert.equal(res.status, 1, `${path}: ${res.stderr}`)
    assert.match(res.stderr, message)
    assert.match(res.stderr, /usage: probity-judge-report/)
    assert.equal(res.stdout, '')
  }
})

// ---- Fix round (pr4-review.md) ----

const CONTROL = /[\x00-\x1f\x7f]/
const stderrLines = (res) => res.stderr.split('\n').filter(Boolean)

test('a folder member that cannot be opened is skipped and counted, and its name never reaches the output (findings 2, 3)', (t) => {
  if (process.getuid?.() === 0) return t.skip('mode 000 does not refuse root')
  const dir = temp(t, 'judge-report-locked-')
  const name = 'zz-ZQX\x1b]0;pwned\x07x.jsonl'
  writeFileSync(join(dir, '2026-01.jsonl'), `${allowLine('2026-01-05T10:00:00.000Z', ids(1))}\n`)
  writeFileSync(join(dir, name), `${allowLine('2026-01-06T10:00:00.000Z', ids(2))}\n`)
  chmodSync(join(dir, name), 0o000)
  const res = run([dir])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /^Read: 0 debug entries, 1 decision line from 1 file; skipped unread: 1 file that could not be opened$/m)
  assert.equal(res.stderr, '')
  assert.ok(!CONTROL.test(res.stdout.replaceAll('\n', '')) && !res.stdout.includes('ZQX'), 'no member name')
  assert.equal(json(run([dir, '--json'])).unreadableFiles, 1)
  // The same with no path, in the default folder.
  const home = temp(t, 'judge-report-locked-home-')
  const project = join(home, 'p')
  mkdirSync(project)
  const folder = join(home, '.local', 'state', 'probity', 'decisions', repositoryKey(project))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, name), 'x\n')
  chmodSync(join(folder, name), 0o000)
  const quiet = run([], { env: { HOME: home, XDG_STATE_HOME: undefined, PROBITY_DECISION_LOG: undefined }, cwd: project })
  assert.equal(quiet.status, 0, quiet.stderr)
  assert.equal(quiet.stderr, '')
  assert.ok(!quiet.stdout.includes(home) && !quiet.stdout.includes('ZQX'))
})

test('a folder that cannot be listed, a socket given directly, and a typed path with escapes each fail with one line, a code and the path made printable (finding 2, 15)', (t) => {
  const dir = temp(t, 'judge-report-direct-')
  const socket = join(dir, 's.jsonl')
  assert.equal(spawnSync('python3', ['-c', 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', socket]).status, 0, 'a socket')
  const cases = [
    [socket, /^cannot read .*s\.jsonl: not a regular file$/],
    [join(dir, 'x\x1b]0;pwned\x07.jsonl'), /^cannot read .*x\?\]0;pwned\?\.jsonl: ENOENT$/],
  ]
  let shut
  if (process.getuid?.() !== 0) {
    shut = join(dir, 'shut')
    mkdirSync(shut)
    chmodSync(shut, 0o000)
    cases.push([shut, /^cannot read .*shut: EACCES$/])
  }
  try {
    for (const [path, message] of cases) {
      const res = run([path])
      assert.equal(res.status, 1, res.stderr)
      const [first, ...usage] = stderrLines(res)
      assert.match(first, message)
      assert.match(usage[0], /^usage: probity-judge-report/)
      assert.ok(!CONTROL.test(res.stderr.replaceAll('\n', '')), 'no control character')
      assert.doesNotMatch(res.stderr, /Unknown system error|open '/)
    }
  } finally {
    // Restored before the folder is removed.
    if (shut) chmodSync(shut, 0o700)
  }
})

test('an errors file named directly, or of any letter case in a folder, is skipped and counted (findings 16, 22)', (t) => {
  const dir = temp(t, 'judge-report-errors-')
  // Names that differ in more than case, since a case-insensitive volume would make two of them one file.
  for (const name of ['Errors.jsonl', 'a.ERRORS.jsonl', '2026-01.Errors.jsonl']) writeFileSync(join(dir, name), `${allowLine('2026-01-05T10:00:00.000Z', ids(1))}\n`)
  writeFileSync(join(dir, '2026-01.jsonl'), `${allowLine('2026-01-05T10:00:00.000Z', ids(2))}\n`)
  const folder = json(run([dir, '--json']))
  assert.deepEqual([folder.files, folder.errorsFiles, folder.hookCalls], [1, 3, 1])
  const direct = json(run([join(dir, 'Errors.jsonl'), '--json']))
  assert.deepEqual([direct.files, direct.errorsFiles, direct.hookCalls], [0, 1, 0])
})

test('a wrapper line and its shim line across a period boundary in two files count as one call over the two periods (finding 5)', (t) => {
  const dir = temp(t, 'judge-report-straddle-')
  const wrapper = join(dir, '2026-01.jsonl')
  const shim = join(dir, '2026-02.jsonl')
  writeFileSync(wrapper, `${denyLine('2026-01-31T23:59:30.000Z', ids(1))}\n`)
  writeFileSync(shim, `${shimLine('2026-02-01T00:00:25.000Z', ids(1), 'probity-kiro:timeout', 'timeout', 'timeout')}\n`)
  for (const order of [[wrapper, shim], [shim, wrapper]]) {
    const first = json(run([...order, '--until', '2026-02-01', '--json']))
    const second = json(run([...order, '--since', '2026-02-01', '--json']))
    assert.deepEqual([first.hookCalls, first.decisions, second.hookCalls, second.outsidePeriod], [1, { timeout: 1 }, 0, 1])
  }
})

test('the reading of files is checked again on each descriptor: a member gone after the listing or swapped for a link after the look counts as unreadable (finding 3)', async (t) => {
  const { openSources } = await import('./judge-sources.ts')
  const dir = temp(t, 'judge-report-swap-')
  writeFileSync(join(dir, '2026-01.jsonl'), 'x\n')
  writeFileSync(join(dir, 'real.jsonl'), 'x\n')
  symlinkSync(join(dir, 'real.jsonl'), join(dir, 'swapped.jsonl'))
  const fs = await import('node:fs')
  const skips = []
  // The look says every member is a regular file, as it was before the swap; the listing names one that is gone.
  const lying = {
    readdir: () => ['2026-01.jsonl', 'gone.jsonl', 'swapped.jsonl'],
    lstat: (path) => (path.endsWith('gone.jsonl') ? fs.lstatSync(path) : { isFile: () => true }),
    open: fs.openSync,
    fstat: fs.fstatSync,
    close: fs.closeSync,
  }
  const read = []
  for (const { fd } of openSources([{ path: dir, folder: true, shown: dir }], { isErrorsFile: () => false, fs: lying, skip: (why) => skips.push(why) })) {
    read.push(fd)
    fs.closeSync(fd)
  }
  assert.equal(read.length, 1)
  assert.deepEqual(skips.sort(), ['unreadable', 'unreadable'], 'gone (ENOENT) and swapped for a link (ELOOP) are both unreadable')
})

test('should read every member of a folder whose inode numbers are above 2^53, as on a network mount, instead of counting them as repeated', async (t) => {
  const { openSources } = await import('./judge-sources.ts')
  const dir = temp(t, 'judge-report-big-inode-')
  for (const name of ['a.jsonl', 'b.jsonl', 'c.jsonl']) writeFileSync(join(dir, name), 'x\n')
  const fs = await import('node:fs')
  // Inodes as a mount reports them: 2^63 + n. As a Number they all round to the same value, as fstatSync gives them without { bigint: true }.
  // Keyed by descriptor, set on each open: a closed descriptor's number is reused for the next file.
  const inodes = new Map()
  let opened = 0
  const mount = {
    readdir: fs.readdirSync,
    lstat: fs.lstatSync,
    open: (path, flags) => {
      const fd = fs.openSync(path, flags)
      inodes.set(fd, 9223372036854775808n + BigInt(52 + opened++))
      return fd
    },
    fstat: (fd, options) => {
      const ino = inodes.get(fd)
      return options?.bigint ? { isFile: () => true, dev: 54n, ino } : { isFile: () => true, dev: 54, ino: Number(ino) }
    },
    close: fs.closeSync,
  }
  const skips = []
  let read = 0
  for (const { fd } of openSources([{ path: dir, folder: true, shown: dir }], { isErrorsFile: () => false, fs: mount, skip: (why) => skips.push(why) })) {
    read++
    fs.closeSync(fd)
  }
  assert.deepEqual([read, skips], [3, []])
})

test('the script fails with one line when the appender module is missing from the package (finding 23)', (t) => {
  const root = temp(t, 'judge-report-broken-')
  const pkg = join(root, 'pkg')
  mkdirSync(pkg)
  for (const part of ['rules', 'scripts']) spawnSync('cp', ['-R', join(HERE, '..', part), join(pkg, part)])
  spawnSync('cp', [join(HERE, '..', 'package.json'), join(pkg, 'package.json')])
  symlinkSync(join(HERE, '..', 'node_modules'), join(pkg, 'node_modules'))
  rmSync(join(pkg, 'scripts', 'decision-log.mjs'))
  const res = spawnSync(TSX, [join(pkg, 'scripts', 'judge-report.ts'), join(pkg, 'package.json')], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(res.status, 1)
  assert.deepEqual(stderrLines(res), ['probity-judge-report: cannot load scripts/decision-log.mjs from this package: ERR_MODULE_NOT_FOUND'])
})

test('with no path, a line over the cap that does not begin like a decision line is counted as skipped (finding 26)', (t) => {
  const home = temp(t, 'judge-report-long-')
  const project = join(home, 'p')
  mkdirSync(project)
  const folder = join(home, '.local', 'state', 'probity', 'decisions', repositoryKey(project))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '2026-01.jsonl'), `${allowLine('2026-01-05T10:00:00.000Z', ids(1))}\n [${'1,'.repeat(5_000)}1]\n`)
  const summary = json(run(['--json'], { env: { HOME: home, XDG_STATE_HOME: undefined, PROBITY_DECISION_LOG: undefined }, cwd: project }))
  assert.deepEqual([summary.hookCalls, summary.skippedLines, summary.decisionLines], [1, 1, 1])
})

// ---- The new figures (#267, fifth slice) ----

const NEW_HEADINGS = [
  'Judged writes (write calls that asked a judge; denied: by a rule or a step, not a Kiro shim line):',
  'Judged writes by task (writes the task asked a judge about; denied: by that task):',
  'Repeat denials (the same rule and reason hash again, for one harness, session and agent):',
  'The next write to a denied file (same harness, session and tree, any agent; by time, then id):',
]
const WEEK_HEADING = 'Denials by rule and ISO week (hook calls each rule denied, by the class the call ended with):'
const DECISION_LINES_ONLY = 'Judged writes, repeat denials and next writes come from decision lines only, not from debug entries'

test('the four new figures print from decision lines in two files, the same in either order, as text and JSON', (t) => {
  const dir = temp(t, 'judge-report-figures-')
  const one = join(dir, '2026-01.jsonl')
  const two = join(dir, '2026-02.jsonl')
  writeFileSync(one, `${denyLine('2026-01-05T10:01:00.000Z', ids(2))}\n${denyLine('2026-01-12T10:00:00.000Z', ids(4))}\n`)
  writeFileSync(two, `${allowLine('2026-01-05T10:02:00.000Z', ids(3), { tool: 'Bash', file: undefined, writes: ['src/A.kt'] })}\n${denyLine('2026-01-05T10:00:00.000Z', ids(1))}\n`)
  const res = run([one, two])
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stderr, '')
  assert.equal(run([two, one]).stdout, res.stdout, 'the order of files changes no byte')
  assert.equal(run([dir]).stdout, res.stdout)
  const text = res.stdout.split('\n')
  for (const heading of [WEEK_HEADING, ...NEW_HEADINGS]) assert.ok(text.includes(heading), heading)
  assert.ok(!text.includes(DECISION_LINES_ONLY))
  const rows = (heading, n) => text.slice(text.indexOf(heading) + 2, text.indexOf(heading) + 2 + n).map((line) => line.trim().split(/\s{2,}/))
  assert.deepEqual(rows(WEEK_HEADING, 2), [['2026-W02', 'enforceTdd', '2', '0', '2', '0', '0'], ['2026-W03', 'enforceTdd', '1', '0', '1', '0', '0']])
  assert.deepEqual(rows(NEW_HEADINGS[0], 3), [['write tool', '3', '3', '100.0%', '0'], ['shell command', '1', '0', '0.0%', '0'], ['total', '4', '3', '75.0%', '0']])
  assert.deepEqual(rows(NEW_HEADINGS[1], 1), [['enforceTdd', '4', '3', '75.0%']])
  assert.deepEqual(rows(NEW_HEADINGS[2], 1), [['enforceTdd', '3', '2', '1']])
  assert.deepEqual(rows(NEW_HEADINGS[3], 1), [['enforceTdd', '3', '0', '1', '1', '0', '0', '1']])
  for (const line of text.slice(text.indexOf(WEEK_HEADING))) assert.ok(line.length <= 100, line)
  const summary = json(run([two, one, '--json']))
  assert.deepEqual(summary.denialWeeks.map((w) => [w.week, w.task, w.denies, w.policy]), [['2026-W02', 'enforceTdd', 2, 2], ['2026-W03', 'enforceTdd', 1, 1]])
  assert.deepEqual(summary.judgedWrites.total, { judged: 4, denied: 3, shimDecided: 0, rate: 0.75 })
  assert.deepEqual(summary.repeatDenials, { tasks: [{ task: 'enforceTdd', denials: 3, repeats: 2, sessions: 1 }], unplaced: 0 })
  assert.deepEqual(summary.nextWrites, { tasks: [{ task: 'enforceTdd', denials: 3, allowedWriteTool: 0, allowedShell: 1, sameRule: 1, otherRule: 0, otherDecision: 0, none: 1 }], unplaced: 0 })
  assert.doesNotMatch(res.stdout + JSON.stringify(summary), /sess-q7|src\/A\.kt|abcdefabcdef|1111111111111111/)
})

test('a debug log alone: the decision-line sections are absent, one line says why, and the JSON keys are empty', (t) => {
  const res = report(t, LOG)
  assert.equal(res.status, 0, res.stderr)
  const text = res.stdout.split('\n')
  assert.ok(text.includes(DECISION_LINES_ONLY))
  assert.ok(text.includes(WEEK_HEADING), 'denials per week come from debug entries too')
  for (const heading of NEW_HEADINGS) assert.ok(!text.includes(heading), heading)
  const summary = JSON.parse(report(t, LOG, ['--json']).stdout)
  const zero = { judged: 0, denied: 0, shimDecided: 0, rate: null }
  assert.deepEqual(summary.judgedWrites, { writeTool: zero, shellCommand: zero, total: zero, tasks: [] })
  assert.deepEqual([summary.repeatDenials, summary.nextWrites], [{ tasks: [], unplaced: 0 }, { tasks: [], unplaced: 0 }])
  assert.deepEqual(summary.denialWeeks.map((w) => [w.week, w.task, w.denies]), [['2026-W03', 'enforceAcceptanceLanguage', 1], ['2026-W03', 'enforceTdd', 2]])
})

test('planted sessions, files, hashes and rule names in the decision log reach neither stdout nor stderr', (t) => {
  const dir = temp(t, 'judge-report-planted-')
  const planted = (id, at, over) => allowLine(at, id, { session: 'CANARY-s', file: 'CANARY/f.kt', ...over })
  const denied = { decision: 'deny', by: 'x(9CANARYrule)', class: 'policy', reasonHash: 'cafe0123cafe', rules: [{ rule: 'x(9CANARYrule)', kind: 'violation', ms: 1 }] }
  writeFileSync(join(dir, '2026-01.jsonl'), [
    planted(ids(1), '2026-01-05T10:00:00.000Z', denied),
    planted(ids(2), '2026-01-05T10:01:00.000Z', denied),
    planted(ids(3), '2026-01-05T10:02:00.000Z', { agent: 'CANARY-agent', tree: 'CANARYtree', tool: 'Bash', file: undefined, writes: ['CANARY/f.kt', 'CANARY/2'] }),
  ].join('\n') + '\n')
  for (const args of [[dir], [dir, '--json']]) {
    const res = run(args)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stderr, '')
    assert.doesNotMatch(res.stdout, /CANARY|cafe0123cafe/i)
    assert.match(res.stdout, /\(other\)/)
  }
})
