import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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
  assert.equal(spawnSync(TSX, [SCRIPT], { encoding: 'utf8' }).status, 1)
})

test('an unknown option, a second path, a directory or a period that ends before it starts is refused with usage', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-report-args-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'debug.jsonl')
  writeFileSync(log, LOG)
  const cases = [
    [[log, '--jsno'], /unknown option --jsno/],
    [[log, '-j'], /unknown option -j/],
    [[log, log], /one debug log/],
    [[dir], /is a directory/],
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

test('a file in which no line is a hook call gets a hint that it may be compressed or not a debug log', (t) => {
  const res = report(t, '\u001f\u008b\u0008 binary\n')
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, /no line was a Probity hook call: the file may be compressed or not a Probity debug log/)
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
