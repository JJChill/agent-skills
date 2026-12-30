// Issue #178: a merge into a protected branch carries a machine-readable
// record of which review agents ran, so "reviewed and clean" and "never
// reviewed" no longer look the same in history.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  mergeMessage,
  patchFiles,
  parseReviewRecord,
  requireReviewRecord,
  type ReviewRecordGit,
} from './review-record.ts'
import { reviewConfig, routedAgentsRequired, type ReviewConfig } from './review-config.ts'
import { routeReview, type Routing } from './review-router.ts'

const RECORD = [
  'Merge feat/x: add widget',
  '',
  'Longer body explaining the change.',
  '',
  'Reviewed-by-agent: code-reviewer (ran, 3 findings, 3 fixed)',
  'Reviewed-by-agent: security-auditor (ran, 0 findings)',
  'Reviewed-by-agent: design-conformance-reviewer (skipped: no UI: paths in diff)',
  'Review-obligation: thin-rendering (addressed by code-reviewer)',
  'Visual-check: ran (390w webkit, 1280w chromium; states: loading, empty)',
].join('\n')

test('should parse every reviewer line, ran or skipped, from the final paragraph', () => {
  const record = parseReviewRecord(RECORD)
  assert.deepEqual(record.errors, [])
  assert.deepEqual(record.agents, [
    { agent: 'code-reviewer', status: 'ran', findings: 3, fixed: 3 },
    { agent: 'security-auditor', status: 'ran', findings: 0 },
    { agent: 'design-conformance-reviewer', status: 'skipped', reason: 'no UI: paths in diff' },
  ])
  assert.deepEqual(record.obligations, [{ id: 'thin-rendering', addressedBy: 'code-reviewer' }])
  assert.deepEqual(record.visualChecks, ['ran (390w webkit, 1280w chromium; states: loading, empty)'])
})

test('should read Device-check lines, keeping a malformed one out of the record errors (#262)', () => {
  const record = parseReviewRecord(
    `${RECORD}\nDevice-check: ran (Pixel 8, call both ways)\nDevice-check: skipped: no-device-behaviour: log text only\nDevice-check: looked fine\nDevice-check: ran ( )`,
  )
  assert.deepEqual(record.errors, [])
  assert.deepEqual(record.deviceChecks, [
    { status: 'ran', what: 'Pixel 8, call both ways' },
    { status: 'skipped', reason: 'no-device-behaviour: log text only' },
  ])
  assert.deepEqual(record.malformedDeviceChecks, ['Device-check: looked fine', 'Device-check: ran ( )'])
})

test('should report a missing record when no reviewer line is present', () => {
  const record = parseReviewRecord('Merge feat/x\n\nNo trailers here.')
  assert.equal(record.agents.length, 0)
  assert.match(record.errors.join('\n'), /no Reviewed-by-agent/)
})

test('should ignore reviewer lines outside the final paragraph', () => {
  const record = parseReviewRecord(
    'Merge\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\n\nTrailing prose paragraph.',
  )
  assert.equal(record.agents.length, 0)
})

const malformed: [string, string][] = [
  ['ran without a count', 'Reviewed-by-agent: code-reviewer (ran)'],
  ['skipped without a reason', 'Reviewed-by-agent: code-reviewer (skipped: )'],
  ['uppercase agent name', 'Reviewed-by-agent: Code-Reviewer (ran, 1 finding)'],
  ['obligation without an agent', 'Review-obligation: thin-rendering (addressed)'],
  ['visual check with neither form', 'Visual-check: yes'],
  ['fixed after a semicolon with no tallies', 'Reviewed-by-agent: code-reviewer (ran, 3 findings; 1 fixed)'],
]
for (const [name, line] of malformed) {
  test(`should reject a malformed record line: ${name}`, () => {
    const record = parseReviewRecord(`Merge\n\nReviewed-by-agent: test-engineer (ran, 0 findings)\n${line}`)
    assert.ok(record.errors.some((error) => error.includes(line.trim())), record.errors.join('\n'))
  })
}

test('should reject the same agent listed twice', () => {
  const record = parseReviewRecord(
    'Merge\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nReviewed-by-agent: code-reviewer (skipped: dup)',
  )
  assert.match(record.errors.join('\n'), /code-reviewer.*more than once/)
})

test('should join repeated -m values as paragraphs, like git', () => {
  assert.equal(mergeMessage(['merge', '--no-ff', 'b', '-m', 'Subject', '-m', 'Body'], '/'), 'Subject\n\nBody')
  assert.equal(mergeMessage(['merge', 'b', '--message=Subject'], '/'), 'Subject')
})

test('should read the message out of a quoted heredoc substitution', () => {
  const word = "$(cat <<'EOF'\nMerge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nEOF\n)"
  assert.equal(
    mergeMessage(['merge', '--no-ff', 'b', '-m', word], '/'),
    'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)',
  )
})

test('should read the message from -F relative to the merge directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-record-'))
  writeFileSync(join(dir, 'msg.txt'), 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\n')
  assert.match(mergeMessage(['merge', 'b', '-F', 'msg.txt'], dir) ?? '', /Reviewed-by-agent/)
})

// --- the gate -------------------------------------------------------------

function fakeGit(overrides: Partial<ReviewRecordGit> = {}): ReviewRecordGit {
  return {
    currentBranch: () => 'main',
    mergeFiles: () => ['src/app.kt'],
    wouldFastForward: () => false,
    prFiles: () => ['src/app.kt'],
    prBase: () => 'main',
    ...overrides,
  }
}

const VALID = '"Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)"'
const action = (command: string) => ({ kind: 'command', command }) as never

async function judge(command: string, git = fakeGit(), extra: { enforceForPaths?: RegExp } = {}) {
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\//, ...extra } }, { git })
  return rule(action(command))
}

test('should deny a no-ff merge into main that carries no review record', async () => {
  const result = await judge('git merge --no-ff b -m "Merge b"')
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /Reviewed-by-agent: <agent> \(ran, <N> findings\)/)
})

test('should pass a no-ff merge into main whose message carries a valid record', async () => {
  assert.equal((await judge(`git merge --no-ff b -m ${VALID}`)).kind, 'pass')
})

test('should deny a merge whose record has a malformed line, naming it', async () => {
  const result = await judge('git merge --no-ff b -m "Merge b\n\nReviewed-by-agent: code-reviewer (ran)"')
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /code-reviewer \(ran\)/)
})

test('should pass a merge into a branch that is not protected', async () => {
  const result = await judge('git merge --no-ff b -m "Merge b"', fakeGit({ currentBranch: () => 'feature' }))
  assert.equal(result.kind, 'pass')
})

// Issue #287: a why that probity-review-route cannot print as text does not
// stop the config from loading, so the merge gate keeps working.
test('should build the merge gate and judge with a route whose why holds a | and a line break', async () => {
  const review = reviewConfig({
    routes: [{ agent: 'security-auditor', why: 'auth | session\nchanged', paths: ['src/**'] }],
    record: { enforceForPaths: /^src\// },
  })
  const rule = requireReviewRecord(review, { git: fakeGit(), routeMerge: () => routeReview(review, { files: ['src/app.kt'], added: {}, binary: [] }, '/repo') })
  const missing = await rule(action(`git merge --no-ff b -m ${VALID}`))
  assert.equal(missing.kind, 'violation')
  assert.match(missing.reason ?? '', /security-auditor/)
  const ran = '"Merge b\n\nReviewed-by-agent: security-auditor (ran, 0 findings)"'
  assert.equal((await rule(action(`git merge --no-ff b -m ${ran}`))).kind, 'pass')
})

test('should pass a merge that touches no enforced path', async () => {
  const result = await judge('git merge --no-ff b -m "Merge b"', fakeGit({ mergeFiles: () => ['README.md'] }))
  assert.equal(result.kind, 'pass')
})

test('should enforce when the merged files cannot be listed (fail safe)', async () => {
  const git = fakeGit({
    mergeFiles: () => {
      throw new Error('no git')
    },
  })
  assert.equal((await judge('git merge --no-ff b -m "Merge b"', git)).kind, 'violation')
})

test('should deny a merge that would fast-forward, since no commit would hold the record', async () => {
  const result = await judge(`git merge b -m ${VALID}`, fakeGit({ wouldFastForward: () => true }))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /--no-ff/)
})

test('should deny --ff-only into a protected branch', async () => {
  const result = await judge('git merge --ff-only b')
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /--no-ff/)
})

test('should find the merge after a cd and through git -C', async () => {
  const seen: string[] = []
  const git = fakeGit({
    currentBranch: (dir) => {
      seen.push(dir)
      return 'main'
    },
  })
  await judge('cd /repo && git merge --no-ff b -m "Merge b"', git)
  await judge('git -C /other merge --no-ff b -m "Merge b"', git)
  assert.deepEqual(seen, ['/repo', '/other'])
})

const notGated: [string, string][] = [
  ['not a merge', 'git commit -m x'],
  ['merge-base plumbing', 'git merge-base HEAD main'],
  ['git merge help', 'git merge --help'],
  ['abort', 'git merge --abort'],
  ['continue', 'git merge --continue'],
  ['words as data', 'echo "then git merge b into main"'],
  ['squash (left to the CI checker)', 'git merge --squash b'],
]
for (const [name, command] of notGated) {
  test(`should not gate: ${name}`, async () => {
    assert.equal((await judge(command)).kind, 'pass')
  })
}

test('should gate gh pr merge into main on its --body text', async () => {
  assert.equal((await judge('gh pr merge 12 --merge --body "Merge"')).kind, 'violation')
  assert.equal((await judge(`gh pr merge 12 --squash --body ${VALID}`)).kind, 'pass')
})

test('should read a gh pr merge body that holds only the record, since GitHub puts a subject above it (#341)', async () => {
  const record = 'Reviewed-by-agent: code-reviewer (ran, 1 findings, 1 fixed)\nCo-Authored-By: x <x@y>'
  const result = await judge(`gh pr merge 12 --merge --body "${record}"`)
  assert.equal(result.kind, 'pass', result.kind === 'violation' ? result.reason : '')
  // git and GitLab take the message as it is, so there the record would be the subject.
  assert.equal((await judge(`git merge --no-ff b -m "${record}"`)).kind, 'violation')
  assert.equal((await judge(`gh pr merge 12 --merge --body "${record}\n\nMore text"`)).kind, 'violation')
})

test('should read a body with Windows line ends as the same paragraphs, and refuse a typed \\n as a line end (#341)', async () => {
  const record = 'Reviewed-by-agent: code-reviewer (ran, 0 findings)'
  assert.equal((await judge(`gh pr merge 12 --merge --body "${record}\r\n\r\nMore text"`)).kind, 'violation')
  assert.equal((await judge(`gh pr merge 12 --merge --body "Merge\r\n\r\n${record}\r\n"`)).kind, 'pass')
  for (const next of ['Reviewed-by-agent: b (skipped: y)', ' Reviewed-by-agent: b (skipped: y)', 'Review-obligation: q (addressed by a)', 'Visual-check: ran (y)', 'Signed-off-by: x <x@y>']) {
    const typed = await judge(`gh pr merge 12 --merge --body "Reviewed-by-agent: a (skipped: x)\\n${next}"`)
    assert.match(typed.kind === 'violation' ? typed.reason : 'passed', /typed `\\n`.*line break/, next)
  }
})

test('should pass gh pr merge into a branch that is not protected', async () => {
  const result = await judge('gh pr merge 12 --merge', fakeGit({ prBase: () => 'release' }))
  assert.equal(result.kind, 'pass')
})

test('should honour configured protected branches', async () => {
  const rule = requireReviewRecord(
    { record: { protectedBranches: ['trunk'] } },
    { git: fakeGit({ currentBranch: () => 'main' }) },
  )
  assert.equal((await rule(action('git merge --no-ff b -m "Merge b"'))).kind, 'pass')
})

// --- found in review before handoff ------------------------------------------

test('should deny a record cut off by a later Co-Authored-By paragraph, naming the fix', async () => {
  const msg = '"Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\n\nCo-Authored-By: X <x@example.com>"'
  const result = await judge(`git merge --no-ff b -m ${msg}`)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /Co-Authored-By/)
})

test('should pass a record that shares its final paragraph with Co-Authored-By', async () => {
  const msg = '"Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nCo-Authored-By: X <x@example.com>"'
  assert.equal((await judge(`git merge --no-ff b -m ${msg}`)).kind, 'pass')
})

// git merge has no stdin form: `-F -` fails with "could not read file '-'".
test('should deny git merge -F - and say git cannot read it', async () => {
  const command = "git merge --no-ff b -F - <<'EOF'\nMerge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nEOF"
  const result = await judge(command)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /cannot read -F -/)
})

test('should accept a plugin-prefixed agent name and record it by its bare persona name', () => {
  const record = parseReviewRecord(
    'Merge\n\nReviewed-by-agent: agent-skills:code-reviewer (ran, 0 findings)\nReview-obligation: thin-rendering (addressed by agent-skills:code-reviewer)',
  )
  assert.deepEqual(record.errors, [])
  assert.deepEqual(record.agents, [{ agent: 'code-reviewer', status: 'ran', findings: 0 }])
  assert.deepEqual(record.obligations, [{ id: 'thin-rendering', addressedBy: 'code-reviewer' }])
})

test('should treat a prefixed and a bare name for the same persona as a duplicate', () => {
  const record = parseReviewRecord(
    'Merge\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nReviewed-by-agent: agent-skills:code-reviewer (ran, 1 finding)',
  )
  assert.match(record.errors.join('\n'), /code-reviewer.*more than once/)
})

test('should report only the malformed line, not also a missing record', () => {
  const record = parseReviewRecord('Merge\n\nReviewed-by-agent: code-reviewer (ran)')
  assert.equal(record.errors.length, 1, record.errors.join('\n'))
  assert.match(record.errors[0]!, /malformed reviewer line/)
})

test('should read a gh --body-file - body from a heredoc on stdin', async () => {
  const command = "gh pr merge 3 --merge --body-file - <<'EOF'\nMerge\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nEOF"
  assert.equal((await judge(command)).kind, 'pass')
})

test('should enforce when the current branch cannot be read (fail safe)', async () => {
  const git = fakeGit({
    currentBranch: () => {
      throw new Error('no git')
    },
  })
  assert.equal((await judge('git merge --no-ff b -m "Merge b"', git)).kind, 'violation')
})

test('should drive the real git adapter: branch, merge files, fast-forward', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync } = await import('node:fs')
  const { defaultReviewRecordGit: real } = await import('./review-record.ts')
  const dir = mkdtempSync(join(tmpdir(), 'review-record-git-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'README.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('switch', '-q', '-c', 'b')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/a.kt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'work')
  git('switch', '-q', 'main')

  assert.equal(real.currentBranch(dir), 'main')
  assert.deepEqual(real.mergeFiles(dir, ['b']), ['src/a.kt'])
  assert.equal(real.wouldFastForward(dir, ['b']), true)
  git('config', 'merge.ff', 'false')
  assert.equal(real.wouldFastForward(dir, ['b']), false)
})

// --- #181: the record must cover the agents the router selects ----------------

test('should deny a merge whose record omits an agent the router selected', async () => {
  const rule = requireReviewRecord(
    { record: { requireRoutedAgents: true } },
    {
      git: fakeGit(),
      routeMerge: () => ({ agents: [{ agent: 'agent-skills:security-auditor', why: ['auth/crypto in diff'] }] }),
    },
  )
  const result = await rule(action(`git merge --no-ff b -m ${VALID}`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /security-auditor.*auth\/crypto in diff/)
})

test('should pass when every routed agent is listed, ran or skipped, prefixed or bare', async () => {
  const rule = requireReviewRecord(
    { record: { requireRoutedAgents: true } },
    {
      git: fakeGit(),
      routeMerge: () => ({
        agents: [
          { agent: 'agent-skills:security-auditor', why: ['x'] },
          { agent: 'code-reviewer', why: ['y'] },
        ],
      }),
    },
  )
  const msg = '"Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nReviewed-by-agent: security-auditor (skipped: only renames)"'
  assert.equal((await rule(action(`git merge --no-ff b -m ${msg}`))).kind, 'pass')
})

test('should deny (fail safe) when the merge cannot be routed', async () => {
  const rule = requireReviewRecord(
    { record: { requireRoutedAgents: true } },
    {
      git: fakeGit(),
      routeMerge: () => {
        throw new Error('bad ref')
      },
    },
  )
  const result = await rule(action(`git merge --no-ff b -m ${VALID}`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /could not route/)
})

// #262: a merge that changes the configured files says whether it was tried on a device.
function judgeDevice(line: string, files = ['calling/Audio.kt'], deviceCheck: Record<string, unknown> = {}) {
  const review = { record: { deviceCheck: { paths: ['calling/**'], ...deviceCheck } } } as ReviewConfig
  const rule = requireReviewRecord(review, { git: fakeGit(), routeMerge: () => routeReview(review, { files, added: {}, binary: [] }, '/repo') })
  return rule(action(`git merge --no-ff b -m "Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\n${line}"`))
}

test('should require a Device-check line when the merge changes a file deviceCheck covers (#262)', async () => {
  const missing = await judgeDevice('')
  assert.match(missing.kind === 'violation' ? missing.reason : 'passed', /calling\/Audio\.kt.*no Device-check line.*Device-check: ran \(<what and where>\).*Device-check: skipped: <reason>/)
  assert.equal((await judgeDevice('Device-check: ran (Pixel 8, call both ways)')).kind, 'pass')
  assert.equal((await judgeDevice('Device-check: skipped: only a log text changed')).kind, 'pass')
  assert.equal((await judgeDevice('', ['ui/Screen.kt'])).kind, 'pass')
})

test('should refuse a malformed Device-check line only where a device check is needed (#262)', async () => {
  const malformed = await judgeDevice('Device-check: ran (Pixel 8)\nDevice-check: skipped (no device)')
  assert.match(malformed.kind === 'violation' ? malformed.reason : 'passed', /malformed device-check line: `Device-check: skipped \(no device\)`.*Device-check: skipped: <reason>/)
  assert.equal((await judgeDevice('Device-check: skipped (no device)', ['ui/Screen.kt'])).kind, 'pass')
})

test('should refuse a typed \\n before Device-check only where a device check is needed (#262)', async () => {
  for (const line of ['Reviewed-by-agent: b (skipped: x)\\nDevice-check: ran (y)', 'Device-check: ran (x)\\nDevice-check: ran (y)']) {
    const typed = await judgeDevice(line)
    assert.match(typed.kind === 'violation' ? typed.reason : 'passed', /typed `\\n`.*line break/, line)
    assert.equal((await judgeDevice(line, ['ui/Screen.kt'])).kind, 'pass', line)
  }
})

test('should report a malformed Device-check line that holds a typed \\n once (#262)', () => {
  const line = 'Device-check: yes\\nDevice-check: ran (x)'
  assert.deepEqual(parseReviewRecord(`${RECORD}\n${line}`).malformedDeviceChecks, [line])
})

test('should deny a merge it cannot route for a device check, offering no opt-out that would not help (#262)', async () => {
  for (const requireRoutedAgents of [true, false]) {
    const rule = requireReviewRecord(
      { record: { requireRoutedAgents, deviceCheck: { paths: ['calling/**'] } } },
      { git: fakeGit(), routeMerge: () => { throw new Error('bad ref') } },
    )
    const result = await rule(action('git merge --no-ff b -m "Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)"'))
    const reason = result.kind === 'violation' ? result.reason : 'passed'
    assert.match(reason, /could not route the merge to check its reviewers and device check \(bad ref\)/)
    assert.doesNotMatch(reason, /requireRoutedAgents: false/)
  }
})

test("should hold a skipped device check to deviceCheck's skip policy, unless another line says it ran (#262)", async () => {
  const keys = { skip: ['no-device-behaviour', 'covered-by-live-test'] }
  const judged = async (line: string, options: Record<string, unknown>) => {
    const result = await judgeDevice(line, undefined, options)
    return result.kind === 'violation' ? result.reason : 'passed'
  }
  assert.equal(await judged('Device-check: skipped: no-device-behaviour: log text only', keys), 'passed')
  assert.match(await judged('Device-check: skipped: no time', keys), /skipped: no time.*calling\/Audio\.kt.*no-device-behaviour, covered-by-live-test/)
  assert.match(await judged('Device-check: skipped: no time', { skip: 'never' }), /calling\/Audio\.kt.*must run.*skipped: no time/)
  // The deny for a missing line offers only what the policy accepts.
  assert.match(await judged('', keys), /<key> one of: no-device-behaviour, covered-by-live-test/)
  assert.doesNotMatch(await judged('', { skip: 'never' }), /Device-check: skipped/)
  for (const options of [keys, { skip: 'never' }]) {
    assert.equal(await judged('Device-check: ran (Pixel 8)\nDevice-check: skipped: no iPhone at hand', options), 'passed')
  }
  assert.equal(await judged('Device-check: skipped: no time', { skip: 'reason' }), 'passed')
})

// #264: requireRoutedAgents defaults to on for a config that routes anything.
function countingRule(config: ReviewConfig, routing: () => Routing = () => ({ agents: [] })) {
  const calls = { n: 0 }
  const rule = requireReviewRecord(config, {
    git: fakeGit(),
    routeMerge: () => {
      calls.n++
      return routing()
    },
  })
  return { calls, judge: async (message = VALID) => rule(action(`git merge --no-ff b -m ${message}`)) }
}
const SECURITY_ROUTED = () => ({ agents: [{ agent: 'agent-skills:security-auditor', why: ['secrets'] }] })
const SECURITY_ROUTE = { agent: 'agent-skills:security-auditor', why: 'secrets', added: /password/ }

test('should not route a config with no routes, fallback or always when requireRoutedAgents is unset', async () => {
  const { calls, judge } = countingRule({ record: {} }, SECURITY_ROUTED)
  assert.equal((await judge()).kind, 'pass')
  assert.equal(calls.n, 0)
})

test('should require the routed agents by default when the config has routes', async () => {
  const { calls, judge } = countingRule({ routes: [SECURITY_ROUTE], record: {} }, SECURITY_ROUTED)
  const result = await judge()
  assert.equal(calls.n, 1)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /security-auditor.*secrets/)
})

test('should require the routed agents by default when the config has only a fallback or always', async () => {
  for (const config of [{ fallback: ['code-reviewer'] }, { always: ['code-reviewer'] }] satisfies ReviewConfig[]) {
    const { judge } = countingRule(config, SECURITY_ROUTED)
    assert.equal((await judge()).kind, 'violation', JSON.stringify(config))
  }
})

test('should not route a config with routes when requireRoutedAgents is false', async () => {
  const { calls, judge } = countingRule({ routes: [SECURITY_ROUTE], record: { requireRoutedAgents: false } }, SECURITY_ROUTED)
  assert.equal((await judge()).kind, 'pass')
  assert.equal(calls.n, 0)
})

test('should deny (fail safe) a routing error by default only when the config routes something', async () => {
  const failing = () => {
    throw new Error('bad ref')
  }
  const routed = await countingRule({ routes: [SECURITY_ROUTE] }, failing).judge()
  assert.equal(routed.kind, 'violation')
  assert.match(routed.reason ?? '', /could not route/)
  assert.equal((await countingRule({ record: { enforceForPaths: /^src\// } }, failing).judge()).kind, 'pass')
})

test('should name the cause and the remedies when a merge cannot be routed', async () => {
  const failing = () => {
    throw new Error('bad ref')
  }
  const routed = await countingRule({ routes: [SECURITY_ROUTE] }, failing).judge()
  assert.match(
    routed.reason ?? '',
    /could not route the merge to check its reviewers \(bad ref\)\. If this is a shallow clone, fetch full history \(`git fetch --unshallow`\); or set `review\.record\.requireRoutedAgents: false` to stop checking routed reviewers\./,
  )
})

test('should route a gh pr diff larger than 1 MiB', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-record-big-diff-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  const bin = mkdtempSync(join(tmpdir(), 'review-record-gh-'))
  const patch = join(bin, 'patch')
  const big = Array.from({ length: 40_000 }, (_, i) => `+val line${i} = "${'x'.repeat(30)}"`).join('\n')
  writeFileSync(patch, `diff --git a/src/app.kt b/src/app.kt\n--- a/src/app.kt\n+++ b/src/app.kt\n@@ -0,0 +1,40000 @@\n${big}\n`)
  assert.ok(readFileSync(patch).length > 1024 * 1024)
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncat '${patch}'\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  t.after(() => {
    process.env.PATH = path
  })
  const rule = requireReviewRecord({ routes: [{ agent: 'agent-skills:security-auditor', why: 'big', added: /line39999/ }] }, { git: fakeGit() })
  const result = await rule(action(`cd ${dir} && gh pr merge 7 --merge --body ${VALID}`))
  assert.equal(result.kind, 'violation')
  assert.doesNotMatch(result.reason ?? '', /could not route/)
  assert.match(result.reason ?? '', /security-auditor/)
})

test('should resolve requireRoutedAgents from the option, else from whether the config routes anything', () => {
  const cases: [ReviewConfig, boolean][] = [
    [{}, false],
    [{ record: {} }, false],
    [{ routes: [], fallback: [], always: [] }, false],
    [{ routes: [SECURITY_ROUTE] }, true],
    [{ fallback: ['code-reviewer'] }, true],
    [{ always: ['code-reviewer'] }, true],
    [{ routes: [SECURITY_ROUTE], record: { requireRoutedAgents: false } }, false],
    [{ record: { requireRoutedAgents: true } }, true],
  ]
  for (const [config, expected] of cases) assert.equal(routedAgentsRequired(config), expected, JSON.stringify(config, (_k, v) => (v instanceof RegExp ? String(v) : v)))
})

// --- #264: a route's skip policy --------------------------------------------

const DESIGN = 'design-conformance-reviewer'
const skipMessage = (...lines: string[]) => `"Merge b\n\n${lines.join('\n')}"`
const routedDesign = (skip?: 'never' | string[], why = ['UI sources changed']) => ({
  agents: [{ agent: `agent-skills:${DESIGN}`, why, ...(skip !== undefined && { skip, skipWhy: why, triggers: ['ui/Screen.kt', 'ui/List.kt'] }) }],
})
async function judgeSkip(designLine: string, skip?: 'never' | string[], record: Record<string, unknown> = { requireRoutedAgents: true }, why?: string[]) {
  const rule = requireReviewRecord({ record }, { git: fakeGit(), routeMerge: () => routedDesign(skip, why) })
  return rule(action(`git merge --no-ff b -m ${skipMessage('Reviewed-by-agent: code-reviewer (ran, 0 findings)', designLine)}`))
}
const skipped = (reason: string) => `Reviewed-by-agent: ${DESIGN} (skipped: ${reason})`
const RAN = `Reviewed-by-agent: agent-skills:${DESIGN} (ran, 0 findings)`
const KEYS = ['no-visual-change', 'no-design-source']

test('should accept a routed skip with any reason when the route has no policy', async () => {
  assert.equal((await judgeSkip(skipped('only strings moved'))).kind, 'pass')
})

test('should refuse a skip when the route says never, naming the reviewer, policy and files', async () => {
  const result = await judgeSkip(skipped('only strings moved'), 'never')
  assert.equal(result.kind, 'violation')
  assert.match(
    result.reason ?? '',
    /`design-conformance-reviewer` must run: the route with a skip policy that selected it \(UI sources changed\) allows no skip \(skip: never\) and fired on ui\/Screen\.kt, ui\/List\.kt; the record has \(skipped: only strings moved\)/,
  )
  assert.equal((await judgeSkip(RAN, 'never')).kind, 'pass')
})

const keyedSkips: [string, string, boolean][] = [
  ['a bare key', 'no-visual-change', true],
  ['a key and an explanation', 'no-design-source: strings moved to resources', true],
  ['an unknown key', 'no-ui-change: strings only', false],
  ['a key that only prefixes a longer word', 'no-visual-changes', false],
  ['a key in the wrong case', 'No-visual-change', false],
  ['a key with an empty explanation', 'no-visual-change:', false],
  ['a key with no space before its explanation', 'no-visual-change:strings', false],
  ['free text that merely starts with a key', 'no-visual-change because strings', false],
  ['a bare key with trailing spaces', 'no-visual-change   ', true],
  ['a key and an explanation with trailing spaces', 'no-visual-change: copy  ', true],
  ['a key with only spaces after its colon', 'no-visual-change:   ', false],
  ['a key with two spaces before its explanation', 'no-visual-change:  copy', false],
  ['a key with a tab before its explanation', 'no-visual-change:\tcopy', false],
]
for (const [label, reason, accepted] of keyedSkips) {
  test(`should ${accepted ? 'accept' : 'refuse'} ${label} under a key list`, async () => {
    const result = await judgeSkip(skipped(reason), KEYS)
    assert.equal(result.kind, accepted ? 'pass' : 'violation', result.reason)
    if (!accepted) {
      assert.match(
        result.reason ?? '',
        new RegExp(
          `\`design-conformance-reviewer\` is recorded as \\(skipped: ${reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\), but the route with a skip policy that selected it ` +
            '\\(UI sources changed\\) fired on ui/Screen\\.kt, ui/List\\.kt and accepts a skip only as \\(skipped: <key>\\) or ' +
            '\\(skipped: <key>: <explanation>\\), with one space after the colon and <key> one of: no-visual-change, no-design-source; ' +
            'run it, or start the reason with one of those keys',
        ),
      )
    }
  })
}

test('should refuse every skip when two routes\' key lists share none, and say only a run passes', async () => {
  const result = await judgeSkip(skipped('no-visual-change'), [], undefined, ['UI sources changed', 'copy changed'])
  assert.equal(result.kind, 'violation')
  assert.match(
    result.reason ?? '',
    /`design-conformance-reviewer` must run: the routes with a skip policy that selected it \(UI sources changed; copy changed\) accept different skip keys with none in common, so no skip reason satisfies them all; they fired on ui\/Screen\.kt, ui\/List\.kt; the record has \(skipped: no-visual-change\)/,
  )
  assert.equal((await judgeSkip(RAN, [])).kind, 'pass')
})

test('should ignore the skip policy when requireRoutedAgents is off', async () => {
  assert.equal((await judgeSkip(skipped('whatever'), 'never', { requireRoutedAgents: false })).kind, 'pass')
  assert.equal((await judgeSkip(skipped('whatever'), KEYS, { requireRoutedAgents: false, requireFindingDispositions: true })).kind, 'pass')
})

test('should tell an agent the policy when the record omits a reviewer that has one', async () => {
  const never = await judgeSkip('Reviewed-by-agent: security-auditor (ran, 0 findings)', 'never')
  assert.match(never.reason ?? '', /does not list it; run it: the route with a skip policy that selected it \(UI sources changed\) allows no skip/)
  const keyed = await judgeSkip('Reviewed-by-agent: security-auditor (ran, 0 findings)', KEYS)
  assert.match(
    keyed.reason ?? '',
    /does not list it; run it, or list it as \(skipped: <key>\) or \(skipped: <key>: <explanation>\) with <key> one of: no-visual-change, no-design-source, as the route with a skip policy that selected it \(UI sources changed\) requires/,
  )
  const clash = await judgeSkip('Reviewed-by-agent: security-auditor (ran, 0 findings)', [], undefined, ['UI sources changed', 'copy changed'])
  assert.match(
    clash.reason ?? '',
    /does not list it; run it: the routes with a skip policy that selected it \(UI sources changed; copy changed\) accept different skip keys with none in common/,
  )
})

// Real routing, so the combinations come from routeReview, not a hand-built Routing.
const MIXED = reviewConfig({
  routes: [
    { agent: `agent-skills:${DESIGN}`, why: 'UI sources changed', paths: ['ui/**'], skip: 'never' },
    { agent: DESIGN, why: 'theme touched', paths: ['theme/**'] },
  ],
  always: [DESIGN],
  record: { requireRoutedAgents: true },
})
const MIXED_ROUTING = () => routeReview(MIXED, { files: ['ui/Screen.kt', 'theme/Colors.kt'], added: {}, binary: [] }, '/repo')

test('should name only the policy routes\' reasons when other routes and always also select the reviewer', async () => {
  const rule = requireReviewRecord(MIXED, { git: fakeGit(), routeMerge: MIXED_ROUTING })
  const refused = await rule(action(`git merge --no-ff b -m ${skipMessage(skipped('only colours'))}`))
  assert.match(
    refused.reason ?? '',
    /`design-conformance-reviewer` must run: the route with a skip policy that selected it \(UI sources changed\) allows no skip \(skip: never\) and fired on ui\/Screen\.kt;/,
  )
  const missing = await rule(action(`git merge --no-ff b -m ${skipMessage('Reviewed-by-agent: code-reviewer (ran, 0 findings)')}`))
  assert.match(
    missing.reason ?? '',
    /the router selected `agent-skills:design-conformance-reviewer` \(UI sources changed; theme touched; runs on every change\) but the record does not list it; run it: the route with a skip policy that selected it \(UI sources changed\) allows no skip/,
  )
  assert.equal((await rule(action(`git merge --no-ff b -m ${skipMessage(RAN)}`))).kind, 'pass')
})

test('should refuse a skip once each when an obligation and a policy route both name the reviewer', async () => {
  const obligation = { glob: '!ui/**', id: 'thin-ui', reviewWith: DESIGN, check: 'renders only', reason: 'r' }
  const routeMerge = () =>
    routeReview(MIXED, { files: ['ui/Screen.kt'], added: {}, binary: [] }, '/repo', [obligation])
  const rule = requireReviewRecord(
    { ...MIXED, record: { requireRoutedAgents: true, requireObligations: true } },
    { git: fakeGit(), routeMerge, obligationsFrom: [] },
  )
  const result = await rule(
    action(`git merge --no-ff b -m ${skipMessage(skipped('only colours'), `Review-obligation: thin-ui (addressed by ${DESIGN})`)}`),
  )
  const reason = result.reason ?? ''
  assert.match(reason, /`design-conformance-reviewer` must run: the route with a skip policy that selected it \(UI sources changed\) allows no skip/)
  assert.match(reason, /obligation thin-ui needs design-conformance-reviewer to run/)
})

test('should judge a plugin-prefixed reviewer line against the policy by its bare name', async () => {
  assert.equal((await judgeSkip(`Reviewed-by-agent: agent-skills:${DESIGN} (skipped: no-visual-change: copy)`, KEYS)).kind, 'pass')
  assert.equal((await judgeSkip(`Reviewed-by-agent: agent-skills:${DESIGN} (skipped: copy)`, KEYS)).kind, 'violation')
})

test('should shorten a long trigger list in the refusal', async () => {
  const rule = requireReviewRecord(
    { record: { requireRoutedAgents: true } },
    {
      git: fakeGit(),
      routeMerge: () => ({ agents: [{ agent: DESIGN, why: ['ui'], skip: 'never', triggers: ['a', 'b', 'c', 'd', 'e'] }] }),
    },
  )
  const result = await rule(action(`git merge --no-ff b -m ${skipMessage(skipped('x'))}`))
  assert.match(result.reason ?? '', /fired on a, b, c and 2 more;/)
})

test('should refuse a skip policy that is malformed when the rule is built', () => {
  assert.throws(
    () => requireReviewRecord({ routes: [{ agent: DESIGN, why: 'ui', paths: ['ui/**'], skip: ['Bad Key'] }] }),
    /Invalid review route for design-conformance-reviewer: skip key "Bad Key" is not kebab-case/,
  )
})

// --- #181 part 2: obligations must be addressed in the record -----------------

const INCURRED = {
  agents: [{ agent: 'code-reviewer', why: ['obligation thin-rendering: no branching'] }],
  obligations: [{ id: 'thin-rendering', reviewWith: 'agent-skills:code-reviewer', check: 'no branching', reason: 'r', files: ['ui/AScreen.kt'] }],
}
function obligationRule(route = () => INCURRED) {
  return requireReviewRecord(
    { record: { requireObligations: true } },
    { git: fakeGit(), routeMerge: route, obligationsFrom: [] },
  )
}
const withLines = (...lines: string[]) => `"Merge b\n\n${lines.join('\n')}"`

test('should deny a merge that incurs an obligation the record does not address', async () => {
  const result = await obligationRule()(action(`git merge --no-ff b -m ${withLines('Reviewed-by-agent: code-reviewer (ran, 0 findings)')}`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /thin-rendering.*ui\/AScreen\.kt.*no branching/)
  assert.match(result.reason ?? '', /Review-obligation: thin-rendering \(addressed by code-reviewer\)/)
})

test('should pass an obligation addressed by its reviewer, who ran', async () => {
  const msg = withLines('Reviewed-by-agent: code-reviewer (ran, 0 findings)', 'Review-obligation: thin-rendering (addressed by agent-skills:code-reviewer)')
  assert.equal((await obligationRule()(action(`git merge --no-ff b -m ${msg}`))).kind, 'pass')
})

test('should deny an obligation addressed by the wrong agent', async () => {
  const msg = withLines('Reviewed-by-agent: code-reviewer (ran, 0 findings)', 'Review-obligation: thin-rendering (addressed by security-auditor)')
  const result = await obligationRule()(action(`git merge --no-ff b -m ${msg}`))
  assert.match(result.reason ?? '', /thin-rendering must be addressed by code-reviewer, not security-auditor/)
})

test('should deny an obligation whose reviewer was skipped', async () => {
  const msg = withLines('Reviewed-by-agent: code-reviewer (skipped: busy)', 'Review-obligation: thin-rendering (addressed by code-reviewer)')
  const result = await obligationRule()(action(`git merge --no-ff b -m ${msg}`))
  assert.match(result.reason ?? '', /code-reviewer is recorded as skipped/)
})

test('should deny (config error) when requireObligations has no obligationsFrom', async () => {
  const rule = requireReviewRecord({ record: { requireObligations: true } }, { git: fakeGit(), routeMerge: () => INCURRED })
  const result = await rule(action(`git merge --no-ff b -m ${VALID}`))
  assert.match(result.reason ?? '', /obligationsFrom/)
})

// --- glab mr merge (#193) ----------------------------------------------------
// GitLab projects merge with `glab mr merge`; its -m/--message is the merge
// commit message, so that is where the record goes.

function fakeGlab(overrides: Partial<ReviewRecordGit> = {}): ReviewRecordGit {
  return fakeGit({
    mrBase: () => 'main',
    mrFiles: () => ['src/app.kt'],
    mrMergeMethod: () => 'rebase_merge',
    ...overrides,
  })
}

test('should gate glab mr merge into main on its --message text', async () => {
  const git = fakeGlab()
  assert.equal((await judge('glab mr merge 42 -y --message "Merge"', git)).kind, 'violation')
  assert.equal((await judge(`glab mr merge 42 -y --message ${VALID}`, git)).kind, 'pass')
  assert.equal((await judge(`glab mr merge 42 -m ${VALID}`, git)).kind, 'pass')
  assert.equal((await judge(`glab mr merge 42 --message=${VALID}`, git)).kind, 'pass')
})

test('should gate the glab mr accept alias and --auto-merge merges', async () => {
  const git = fakeGlab()
  assert.equal((await judge('glab mr accept 42 -y', git)).kind, 'violation')
  assert.equal((await judge('glab mr merge 42 --auto-merge -y -m "Merge"', git)).kind, 'violation')
  assert.equal((await judge(`glab mr merge 42 --auto-merge=false -y -m ${VALID}`, git)).kind, 'pass')
})

test('should pass glab mr merge that only asks for help (#380)', async () => {
  const git = fakeGlab()
  for (const command of ['x=$(glab mr merge --help 2>&1); echo "$x"', 'glab -R group/repo mr merge --help', 'gh pr -R group/repo merge --help', 'glab mr merge --help', 'glab mr merge -h', 'glab mr accept --help', 'glab mr merge 42 --help', 'glab mr merge --help 2>&1 | head -60', "cd /tmp/repo && glab mr merge --help | grep -i 'auto-merge'"]) {
    assert.equal((await judge(command, git)).kind, 'pass', command)
  }
})

test('should pass gh pr merge that only asks for help (#380)', async () => {
  for (const command of ['gh pr merge --help', 'gh pr merge -h', 'gh pr merge 12 --help']) {
    assert.equal((await judge(command)).kind, 'pass', command)
  }
})

test('should still gate a merge whose help flag does not make it a help call (#380)', async () => {
  const git = fakeGlab()
  for (const command of [
    'glab mr merge 42 -y -m --help',
    'glab mr merge 42 --sha -h',
    'glab mr merge --help --help=false 42 -y',
    'glab mr merge $FLAG --help',
    'glab mr merge "$(printf %s -m)" --help',
    'glab mr merge --help; glab mr merge 42 -y',
    'gh pr merge 12 --merge --body --help',
    'gh pr merge 12 --merge -t -h',
    'glab mr merge 42 43 --help',
    // The parser drops what follows these, so the words alone look like help.
    'glab mr merge 42 --help (N) --help=false -y',
    'gh pr merge 12 --help (x|y)(N) --help=false --merge',
    'glab mr merge --help <1-2> --help=false',
    'glab mr merge --help > "$(glab mr merge 42 -y >&2; echo o)"',
    'glab mr merge --help > "`glab mr merge 42 -y`"',
    'X=$(glab mr merge 42 -y >&2) glab mr merge --help',
    'glab mr merge --help <<< "$(glab mr merge 42 -y >&2)"',
    // zsh reads each of these as one redirect, so --help=false still counts.
    'glab mr merge 42 --help >&| f --help=false -y',
    'glab mr merge 42 --help >>| f --help=false -y',
    'glab mr merge 42 --help &>| f --help=false -y',
    'glab mr merge 42 --help >>& f --help=false -y',
    'glab mr merge 42 --help 2>&1 >&| f --help=false -y',
    "glab mr merge --help | less '+!glab mr merge 42 -y'", // less runs it
    'glab mr merge --help | head -5; glab mr merge 42 -y',
    'glab mr merge --help\nglab mr merge 42 -y',
  ]) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
  }
})

test('should gate glab mr merge with a flag before the subcommand, in the repository it names (#382)', async () => {
  const git = fakeGlab({ mrBase: (mr, repo) => (mr === '42' && repo === 'group/repo' ? 'main' : 'release') })
  for (const command of ['glab -R group/repo mr merge 42 -y', 'glab mr --repo group/repo merge 42 -y', 'glab --repo=group/repo mr accept 42 -y']) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
    assert.equal((await judge(`${command} -m ${VALID}`, git)).kind, 'pass', command)
  }
})

test('should look a pull request up in the repository -R names, wherever the flag is (#382)', async () => {
  const git = fakeGit({ prBase: (pr, _dir, repo) => (pr === '12' && repo === 'group/repo' ? 'main' : 'release') })
  for (const command of ['gh pr merge 12 --merge -R group/repo', 'gh -R group/repo pr merge 12 --merge', 'gh pr --repo=group/repo merge 12 --merge']) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
    assert.equal((await judge(`${command} --body ${VALID}`, git)).kind, 'pass', command)
  }
})

test('should route a pull request from the repository -R names (#382)', async () => {
  const routed: unknown[] = []
  const rule = requireReviewRecord({ record: { requireRoutedAgents: true } }, {
    git: fakeGit(),
    routePr: (pr, _dir, repo) => {
      routed.push([pr, repo])
      return routedDesign()
    },
  })
  await rule(action(`gh pr merge 12 --merge -R group/repo --body ${VALID}`))
  assert.deepEqual(routed, [['12', 'group/repo']])
})

test('should read a repository written against its -R flag (#382)', async () => {
  const git = fakeGlab({
    mrBase: (_mr, repo) => (repo === 'group/repo' ? 'main' : 'release'),
    prBase: (_pr, _dir, repo) => (repo === 'group/repo' ? 'main' : 'release'),
  })
  for (const command of ['glab mr merge 42 -y -Rgroup/repo', 'glab -R=group/repo mr merge 42 -y', 'gh pr merge 12 --merge -Rgroup/repo']) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
  }
})

test('should judge a merge inside a command substitution (#382)', async () => {
  const git = fakeGlab()
  for (const command of [
    'out=$(glab mr merge 42 -y 2>&1); echo "$out"',
    'echo "$(gh pr merge 12 --merge)"',
    'echo `glab mr merge 42 -y`',
    'cat <<EOF\n$(git merge --no-ff b -m "Merge b")\nEOF',
    'echo "$(echo "$(glab mr merge 42 -y)")"',
  ]) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
  }
  for (const command of [`out=$(glab mr merge 42 -y -m ${VALID})`, "glab mr note 42 -m 'then run $(glab mr merge 42)'"]) {
    assert.equal((await judge(command, git)).kind, 'pass', command)
  }
})

test('should deny a merge run through xargs, whose arguments the gate cannot see (#382)', async () => {
  const git = fakeGlab({ mrBase: () => 'release', prBase: () => 'release' }) // of the current branch, not the one piped in
  for (const command of [
    `echo 42 | xargs glab mr merge -y -m ${VALID}`,
    'echo 42 | xargs -n 1 -I {} glab mr merge {} -y',
    'echo 42 | xargs -0n 1 glab mr merge -y',
    'echo 12 | xargs -r gh pr merge --merge',
    'echo b | xargs git merge --no-ff -m "Merge b"',
    'echo "--no-squash b" | xargs git merge --squash',
  ]) {
    const result = await judge(command, git)
    assert.equal(result.kind, 'violation', command)
    assert.match(result.reason ?? '', /xargs/, command)
  }
  for (const command of ['echo merge | xargs grep', 'git ls-files | xargs grep -n "git merge"', 'echo 42 | xargs glab mr view']) {
    assert.equal((await judge(command, git)).kind, 'pass', command)
  }
})

test('should pass a quoted message that mentions a merge in backticks after an unbalanced bracket (#382)', async () => {
  const body = "\"$(cat <<'EOF'\nfix: two gaps\n\n1) a flag first\n2) `glab mr merge 42` in xargs\nEOF\n)\""
  for (const command of [`git commit -m ${body}`, `gh pr create --title x --body ${body}`]) {
    const result = await judge(command, fakeGlab())
    assert.equal(result.kind, 'pass', `${command}: ${result.reason}`)
  }
})

test('should pass a heredoc that mentions a merge in escaped backticks (#382)', async () => {
  for (const command of [
    'gh issue comment 1 --body-file - <<EOF\nBefore \\`gh pr merge 12\\`, check $X.\nEOF',
    'git commit -F - <<EOF\nrun \\$(git merge b) for $X\nEOF',
  ]) {
    const result = await judge(command, fakeGlab())
    assert.equal(result.kind, 'pass', `${command}: ${result.reason}`)
  }
})

test('should read short flags written together, as gh and glab do (#382)', async () => {
  const git = fakeGlab({
    mrBase: (mr, repo) => (mr === '42' && repo === 'o/r' ? 'main' : 'release'),
    prBase: (pr, _dir, repo) => (pr === '42' && repo === 'o/r' ? 'main' : 'release'),
  })
  for (const command of ['gh pr merge -R o/r -d=t 42', 'glab mr merge 42 -yR o/r','glab mr merge -ydRo/r 42', 'gh pr merge 42 -mR o/r', 'gh pr merge -mdR=o/r 42']) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
  }
  for (const command of [`glab mr merge 42 -R o/r -ym ${VALID}`, `gh pr merge 42 -R o/r -mb ${VALID}`]) {
    assert.equal((await judge(command, git)).kind, 'pass', command)
  }
})

test('should judge the body gh pr merge would use (#382)', async () => {
  for (const command of [
    `gh pr merge 42 -m --body ${VALID} --body ""`,
    `gh pr merge 42 -b ${VALID} -mb x`,
    `gh pr merge 42 -m -t --body=${VALID}`, // the subject: -t takes the next word
  ]) {
    assert.equal((await judge(command)).kind, 'violation', command)
  }
})

test('should pass a merge on a feature branch after xargs restores files (#382)', async () => {
  const git = fakeGit({ currentBranch: () => 'topic' })
  assert.equal((await judge('git diff --name-only | xargs git checkout -- ; git merge main', git)).kind, 'pass')
})

test('should not take a switch or cd that xargs runs for one the shell ran (#382)', async () => {
  const git = fakeGit({ currentBranch: (dir) => (dir === process.cwd() ? 'main' : 'topic') })
  for (const command of [
    'echo main | xargs -I{} git switch {} && git merge --no-ff b -m x',
    'ls | xargs -I{} git checkout {}; git merge --no-ff b -m x',
    'echo x | xargs cd /other; git merge --no-ff b -m x',
    'ls | xargs git checkout topic -- ; git merge --no-ff b -m x', // files from topic
  ]) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
  }
  const named = 'echo main | xargs -I{} git checkout {} -- && git merge --no-ff b -m x' // a branch, in place of the {}
  assert.equal((await judge(named, onFeature())).kind, 'violation')
  assert.equal((await judge('ls | xargs -I{} git checkout -- {} && git merge --no-ff b -m x', onFeature())).kind, 'pass')
})

test('should deny glab mr merge with no message, naming -m', async () => {
  const result = await judge('glab mr merge 42 -y', fakeGlab())
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /no -m\/--message given/)
})

test('should pass glab mr merge into a branch that is not protected', async () => {
  assert.equal((await judge('glab mr merge 42 -y', fakeGlab({ mrBase: () => 'release' }))).kind, 'pass')
})

test('should pass glab mr merge that touches no enforced path', async () => {
  assert.equal((await judge('glab mr merge 42 -y', fakeGlab({ mrFiles: () => ['README.md'] }))).kind, 'pass')
})

test('should enforce glab mr merge when the target branch cannot be read (fail safe)', async () => {
  const git = fakeGlab({
    mrBase: () => {
      throw new Error('glab: not logged in')
    },
  })
  assert.equal((await judge('glab mr merge 42 -y', git)).kind, 'violation')
})

test('should deny glab mr merge when the project merges fast-forward, naming the merge method fix', async () => {
  const result = await judge(`glab mr merge 42 -y -m ${VALID}`, fakeGlab({ mrMergeMethod: () => 'ff' }))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /fast-forward/)
  assert.match(result.reason ?? '', /semi-linear/)
})

test('should not deny on the merge method alone when it cannot be read', async () => {
  const git = fakeGlab({
    mrMergeMethod: () => {
      throw new Error('403')
    },
  })
  assert.equal((await judge(`glab mr merge 42 -y -m ${VALID}`, git)).kind, 'pass')
})

test('should look up the MR named on the command line, in the -R repo', async () => {
  const seen: [string | undefined, string | undefined][] = []
  const git = fakeGlab({
    mrBase: (mr, repo) => {
      seen.push([mr, repo])
      return 'main'
    },
  })
  await judge(`glab mr merge -R group/sub/proj --sha abc123 -m ${VALID} 42`, git)
  await judge(`glab mr merge --repo=group/proj -m ${VALID}`, git)
  assert.deepEqual(seen, [
    ['42', 'group/sub/proj'],
    [undefined, 'group/proj'],
  ])
})

test('should deny a glab merge whose record omits an agent the router selected', async () => {
  const rule = requireReviewRecord(
    { record: { requireRoutedAgents: true } },
    {
      git: fakeGlab(),
      routeMr: () => ({ agents: [{ agent: 'security-auditor', why: ['auth/crypto in diff'] }] }),
    },
  )
  const result = await rule(action(`glab mr merge 42 -y -m ${VALID}`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /security-auditor/)
})

test('should not gate glab commands that are not a merge', async () => {
  assert.equal((await judge('glab mr view 42 -F json', fakeGlab())).kind, 'pass')
  assert.equal((await judge('glab mr create --title merge', fakeGlab())).kind, 'pass')
})

test('should read changed files from a raw MR patch, deletions and renames included', () => {
  const patch = [
    'diff --git a/src/old.kt b/src/new.kt',
    'similarity index 90%',
    'rename from src/old.kt',
    'rename to src/new.kt',
    'diff --git a/src/gone.kt b/src/gone.kt',
    'deleted file mode 100644',
    '--- a/src/gone.kt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1 +1 @@',
    '+y',
    '',
  ].join('\n')
  assert.deepEqual(patchFiles(patch), ['src/new.kt', 'src/gone.kt', 'README.md'])
})

test('should call glab with the documented argv in the default adapter', { skip: process.platform === 'win32' }, async () => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-glab-'))
  const log = join(bin, 'calls')
  writeFileSync(
    join(bin, 'glab'),
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'case "$1 $2" in',
      '  "mr view") echo \'{"target_branch":"main","target_project_id":7}\' ;;',
      '  "mr diff") printf "diff --git a/src/a.kt b/src/a.kt\\n--- a/src/a.kt\\n+++ b/src/a.kt\\n@@ -1 +1 @@\\n+x\\n" ;;',
      '  "api projects/7") echo \'{"merge_method":"ff"}\' ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  )
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  try {
    const { defaultGlab } = await import('./review-record.ts')
    assert.equal(defaultGlab.mrBase('42', 'group/proj', bin), 'main')
    assert.deepEqual(defaultGlab.mrFiles('42', 'group/proj', bin), ['src/a.kt'])
    assert.equal(defaultGlab.mrMergeMethod(undefined, undefined, bin), 'ff')
  } finally {
    process.env.PATH = path
  }
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    'mr view 42 -R group/proj -F json',
    'mr diff 42 -R group/proj --raw',
    'mr view -F json',
    'api projects/7',
  ])
})

// --- #195: a branch switch earlier in the same command -------------------------
// PreToolUse runs before the whole command, so `git switch main && git merge b`
// is judged while HEAD is still the feature branch. The gate must judge the
// merge against the branch the command switches to.

function onFeature(overrides: Partial<ReviewRecordGit> = {}) {
  return fakeGit({ currentBranch: () => 'feature', ...overrides })
}

const switchThenMerge: [string, string][] = [
  ['git switch', 'git switch -q main && git merge --no-ff b -m "Merge b"'],
  ['git checkout', 'git checkout main && git merge --no-ff b -m "Merge b"'],
  ['git -C', 'git -C repo switch main; git -C repo merge --no-ff b -m "Merge b"'],
  ['a cd before both', 'cd repo && git switch main && git merge --no-ff b -m "Merge b"'],
  ['switch to the previous branch (unknown: fail safe)', 'git switch - && git merge --no-ff b -m "Merge b"'],
]
for (const [name, command] of switchThenMerge) {
  test(`should judge a merge after a branch switch in the same command: ${name}`, async () => {
    assert.equal((await judge(command, onFeature())).kind, 'violation')
  })
}

test('should pass a valid record after switching to main in the same command', async () => {
  assert.equal((await judge(`git switch main && git merge --no-ff b -m ${VALID}`, onFeature())).kind, 'pass')
})

const switchAway: [string, string][] = [
  ['to an unprotected branch', 'git switch release && git merge --no-ff b -m "Merge b"'],
  ['to a new branch', 'git switch -c topic && git merge --no-ff b -m "Merge b"'],
  ['with checkout -b', 'git checkout -b topic main && git merge --no-ff b -m "Merge b"'],
]
for (const [name, command] of switchAway) {
  test(`should pass a merge after switching away from main: ${name}`, async () => {
    assert.equal((await judge(command, fakeGit())).kind, 'pass')
  })
}

test('should not treat a path checkout as a branch switch', async () => {
  assert.equal((await judge('git checkout -- main && git merge --no-ff b -m "Merge b"', onFeature())).kind, 'pass')
  assert.equal((await judge('git checkout main -- src/a.kt && git merge --no-ff b -m "Merge b"', onFeature())).kind, 'pass')
})

test('should judge a merge after a file checkout against the current branch (#388)', async () => {
  const git = fakeGit({ checkoutKind: (_dir, name) => (name === 'README.md' ? 'files' : 'branch') })
  assert.equal((await judge('git checkout README.md && git merge --no-ff b -m "Merge b"', git)).kind, 'violation')
  assert.equal((await judge('git checkout topic && git merge --no-ff b -m "Merge b"', git)).kind, 'pass')
})

test('should tell a file checkout from a branch switch in a real repository (#388)', async () => {
  const { dir, git, verdict } = await behindUpstream()
  writeFileSync(join(dir, 'topic'), 'x\n')
  writeFileSync(join(dir, 'notes.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'files')
  git('branch', 'topic')
  rmSync(join(dir, 'notes.md'))
  assert.equal(await verdict('git checkout notes.md && git merge --no-ff feature -m x'), 'violation', 'a deleted file')
  assert.equal(await verdict("git checkout '*.md' && git merge --no-ff feature -m x"), 'violation', 'a pattern')
  assert.equal(await verdict('git checkout topic && git merge --no-ff feature -m x'), 'pass', 'git prefers the branch')
})

test('should refuse to judge a merge of what a fetch in the same command brings (#388)', async () => {
  // The refs the gate can read are the ones from before the fetch.
  const git = fakeGit({ mergeFiles: () => [], fullRefName: (_dir, rev) => (rev === 'origin/b' ? 'refs/remotes/origin/b' : `refs/heads/${rev}`) })
  const alone = /run the fetch in a command of its own/
  const refused = async (command: string) => (await judge(command, git)).reason ?? 'pass'
  assert.match(await refused(`git fetch origin b && git merge --no-ff FETCH_HEAD -m ${VALID}`), alone)
  assert.equal(await refused(`git merge --no-ff FETCH_HEAD -m ${VALID}`), 'pass')
  assert.match(await refused(`git fetch origin && git merge --no-ff origin/b -m ${VALID}`), alone, 'a remote-tracking branch')
  assert.equal(await refused(`git fetch origin && git merge --no-ff b -m ${VALID}`), 'pass', 'a local branch')
  assert.match(await refused(`git pull -q && git merge --no-ff origin/b -m ${VALID}`), alone, 'git pull fetches too')
  assert.equal(await refused(`git fetch origin '+refs/heads/*:refs/remotes/origin/*' && git merge --no-ff b -m ${VALID}`), 'pass')
  assert.match(await refused(`git remote update && git merge --no-ff origin/b -m ${VALID}`), alone, 'and git remote update')
  assert.match(await refused(`git remote -v update && git merge --no-ff origin/b -m ${VALID}`), alone, 'with an option')
  assert.equal(await refused(`git remote -v && git merge --no-ff origin/b -m ${VALID}`), 'pass')
})

test('should not take a checkout name git knows nothing about for a branch (#388)', async () => {
  const { dir, git, verdict } = await behindUpstream()
  const merge = 'git merge --no-ff feature -m x'
  for (const command of [`git checkout nosuch; ${merge}`, `git checkout "$F" && ${merge}`, `git checkout {README,b}.md && ${merge}`]) {
    assert.equal(await verdict(command), 'violation', command)
  }
  // Still a switch: a branch only the remote has, and one made on the way.
  git('update-ref', 'refs/remotes/origin/theirs', 'HEAD')
  assert.equal(await verdict(`git checkout theirs && ${merge}`), 'pass')
  assert.equal(await verdict(`git branch made && git checkout made && ${merge}`), 'pass')
  assert.equal(await verdict(`git switch -c made && git switch main && git checkout made && ${merge}`), 'pass')
  assert.equal(await verdict(`git branch --no-track made main && git checkout made && ${merge}`), 'pass')
  assert.equal(await verdict(`git branch -m feature renamed && git checkout renamed && ${merge}`), 'pass')
  assert.equal(await verdict(`git fetch origin late:late && git checkout late && ${merge}`), 'pass')
  // `git branch` that lists or deletes makes no branch.
  for (const option of ['-d', '-D', '--delete', '-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at']) {
    assert.equal(await verdict(`git branch ${option} README.md; git checkout README.md && ${merge}`), 'violation', option)
  }
  // A file only main has, read while another branch is checked out.
  writeFileSync(join(dir, 'onlymain.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'only main')
  git('switch', '-q', '-c', 'topic', 'HEAD~1')
  assert.equal(await verdict(`git switch main && git checkout onlymain.md && ${merge}`), 'violation')
})

test('should say that it cannot tell where a checkout of an unknown name leads (#388)', async () => {
  const { dir, rule } = await behindUpstream()
  const result = await rule(action(`cd ${dir} && git fetch origin && git checkout late && git merge --no-ff feature -m x`))
  assert.match(result.reason ?? '', /can't tell what `git checkout late` moves to; .*in a command of its own/)
})

test('should not take a switch that fails for a move to another branch (#388)', async () => {
  const { git, verdict } = await behindUpstream()
  const merge = 'git merge --no-ff feature -m x'
  git('update-ref', 'refs/remotes/origin/theirs', 'HEAD')
  git('branch', 'topic')
  // git switch takes a branch only: not a file, a remote's name for one or a commit.
  for (const name of ['nosuch', '"$B"', 'README.md', 'origin/theirs', 'HEAD~0']) {
    assert.equal(await verdict(`git switch ${name}; ${merge}`), 'violation', name)
  }
  assert.equal(await verdict(`git switch topic && ${merge}`), 'pass')
  assert.equal(await verdict(`git switch theirs && ${merge}`), 'pass', 'a branch only the remote has')
  assert.equal(await verdict(`git branch made && git switch made && ${merge}`), 'pass')
  assert.equal(await verdict(`git switch --detach feature && ${merge}`), 'pass')
})

test('should judge a merge that runs even if the switch before it fails on both branches (#388)', async () => {
  const merge = 'git merge --no-ff b -m "Merge b"'
  for (const command of [
    `git switch topic; ${merge}`, // say, topic is checked out in another worktree
    `git switch topic\n${merge}`,
    `git checkout topic; ${merge}`,
    `git switch -c topic; ${merge}`,
    `git switch topic 2>&1 | tail -1 && ${merge}`, // the status is tail's
    `git switch topic && ls; ${merge}`,
    `git switch topic && git switch other; ${merge}`,
    `git switch main || git switch topic && ${merge}`,
    `echo "$(git switch topic; ${merge})"`,
    `! git switch topic && ${merge}`,
  ]) {
    const result = await judge(command)
    assert.equal(result.kind, 'violation', command)
  }
  assert.match((await judge(`git switch topic; ${merge}`)).reason ?? '', /if the `git switch` or `git checkout` before it fails[^]*join them with `&&`/i)
  for (const command of [
    `git switch topic && ${merge}`,
    `git switch topic && npm test && ${merge}`,
    `git switch topic || git switch -c topic && ${merge}`,
    `git switch topic && git merge --no-ff b -m "$(cat <<'EOF'\nMerge b\nEOF\n)"`,
    `ls; git switch topic && ${merge}`,
    `git switch topic && npm test 2>&1 | tail -5 && ${merge}`,
    `git switch topic && (ls 2>&1 | tail -5) && ${merge}`,
  ]) {
    assert.equal((await judge(command)).kind, 'pass', command)
  }
})

test('should name the git switch it cannot follow (#388)', async () => {
  const { dir, rule } = await behindUpstream()
  const result = await rule(action(`cd ${dir} && git switch "$B" && git merge --no-ff feature -m x`))
  assert.match(result.reason ?? '', /can't tell what `git switch \$B` moves to; .*run the switch, /)
})

test('should see a switch to a protected branch however it is written (#388)', async () => {
  for (const before of [
    "git switch '@{-1}'",
    "git checkout '@{-1}'",
    'git switch -- main',
    'echo main | xargs git switch --',
    'git switch -t origin/main',
    'git checkout --track=direct refs/remotes/origin/main',
    'git switch -C "$B"',
    'git checkout -b "$B" x',
    'git checkout -Bmain x',
    'git checkout -qB main x',
    'git switch -qCmain x',
    'git switch --force-create=main x',
    'git switch --force-c main x',
  ]) {
    assert.equal((await judge(`${before} && git merge --no-ff b -m "Merge b"`, onFeature())).kind, 'violation', before)
  }
})

test('should follow each git switch that git would carry out (#388)', async () => {
  const { git, verdict } = await behindUpstream()
  const merge = 'git merge --no-ff feature -m x'
  git('update-ref', 'refs/remotes/origin/theirs', 'HEAD')
  git('branch', 'both')
  git('tag', 'both')
  git('tag', 'old')
  for (const before of [
    'git switch -t origin/theirs',
    'git switch --track origin/theirs',
    'git checkout -t origin/theirs',
    'git switch both', // a branch, and a tag of the same name
    'git branch old && git switch old',
    'git branch README.md && git switch README.md',
  ]) {
    assert.equal(await verdict(`${before} && ${merge}`), 'pass', before)
  }
})

test('should take a checkout with nothing after its -- for a switch (#388)', async () => {
  const merge = 'git merge --no-ff b -m "Merge b"'
  assert.equal((await judge(`git checkout main -- && ${merge}`, onFeature())).kind, 'violation')
  assert.equal((await judge(`git checkout main -- a.md && ${merge}`, onFeature())).kind, 'pass', 'files from main')
  assert.equal((await judge(`git checkout -- && ${merge}`, onFeature())).kind, 'pass')
})

test('should not carry a cd out of the subshell it ran in (#388)', async () => {
  const git = fakeGit({ currentBranch: (dir) => (dir === process.cwd() ? 'main' : 'topic') })
  const merge = 'git merge --no-ff b -m "Merge b"'
  for (const command of [
    `(cd /other); ${merge}`,
    `(cd /other && npm test) && ${merge}`,
    `(cd /other; (cd /third; ls); ls); ${merge}`,
    `(cd /other); (${merge})`, // a new subshell starts where the shell is
    `{ (cd /other); }; ${merge}`,
    `for d in /other; do (cd /other && ls); done; ${merge}`,
    `if true; then (cd /other && ls); fi; ${merge}`,
    `if (cd /other && ls); then ${merge}; fi`,
    `! (cd /other && false) && ${merge}`,
    `time (cd /other && ls); ${merge}`,
  ]) {
    assert.equal((await judge(command, git)).kind, 'violation', command)
  }
  assert.equal((await judge(`(cd /other && ${merge})`, git)).kind, 'pass', 'inside it, the cd holds')
  assert.equal((await judge(`(cd /other && (ls) && ${merge})`, git)).kind, 'pass', 'after an inner one')
})

test('should not take a checkout of HEAD for a switch (#388)', async () => {
  for (const name of ['HEAD', '@']) {
    assert.equal((await judge(`git checkout ${name} && git merge --no-ff b -m "Merge b"`)).kind, 'violation', name)
  }
  assert.equal((await judge('git checkout --detach && git merge --no-ff b -m "Merge b"')).kind, 'pass')
})

test('should name the form that is allowed when a fetch comes before the upstream fast-forward (#388)', async () => {
  const { dir, rule } = await behindUpstream()
  const result = await rule(action(`cd ${dir} && git fetch origin && git merge --ff-only origin/main`))
  assert.match(result.reason ?? '', /run `git fetch` separately, then `git -C <dir> merge --ff-only origin\/main`/)
})

test('should see through a revision suffix on a ref the fetch moves (#388)', async () => {
  const { dir, git, rule } = await behindUpstream()
  git('push', '-q', '-u', 'origin', 'feature')
  git('fetch', '-q', 'origin')
  for (const name of ["'feature@{u}'", "'feature@{push}'", 'origin/feature~0', "'origin/feature^{commit}'", "'origin/feature@{0}'", 'FETCH_HEAD~0']) {
    const result = await rule(action(`cd ${dir} && git fetch origin && git merge --no-ff ${name} -m ${VALID}`))
    assert.match(result.reason ?? '', /run the fetch in a command of its own/, name)
  }
})

test('should refuse to merge a local branch the command itself updates from a remote (#388)', async () => {
  const git = fakeGit({ mergeFiles: () => [], fullRefName: (_dir, rev) => (rev.startsWith('origin/') ? 'refs/remotes/' : 'refs/heads/') + rev })
  for (const before of [
    'git fetch origin b:b',
    'git fetch origin +refs/heads/b:refs/heads/b',
    'git switch b && git pull -q && git switch main',
    'git fetch origin b:heads/b',
    "git fetch origin '+refs/heads/*:refs/heads/*'",
  ]) {
    assert.match((await judge(`${before} && git merge --no-ff b -m ${VALID}`, git)).reason ?? '', /run the fetch in a command of its own/, before)
  }
  assert.equal((await judge(`git switch other && git pull -q && git switch main && git merge --no-ff b -m ${VALID}`, git)).kind, 'pass')
  const onB = { ...git, currentBranch: () => 'b' }
  assert.equal((await judge(`git pull -q && git switch main && git merge --no-ff b -m ${VALID}`, onB)).kind, 'violation', 'the branch checked out')
  assert.equal((await judge(`git -C w switch b && git -C w pull && git merge --no-ff b -m ${VALID}`, git)).kind, 'violation', 'another worktree')
})

test('should refuse to merge a local branch the command itself points elsewhere (#388)', async () => {
  // The gate reads `b` as it was before the command: here, with nothing to merge.
  const git = fakeGit({ mergeFiles: () => [], fullRefName: (_dir, rev) => `refs/heads/${rev}` })
  for (const before of [
    'git fetch origin && git checkout -B b origin/b && git checkout main',
    'git switch -C b other && git switch main',
    'git switch --force-create b other && git switch main',
    'git branch -f b other',
    'git branch --force b other',
    'git branch -M other b',
    'git branch -C other b',
    'git checkout -Bb other && git checkout main',
    'git switch --force-create=b other && git switch main',
    'git branch -qf b other',
    'git branch --forc b other',
    'git branch -m -f other b',
    'git branch --copy --force other b',
    'git branch -D b && git branch b other',
    'git branch -m b old && git branch b other',
    'git checkout -B "$B" other && git checkout main',
    'git branch -f "$B" other',
  ]) {
    const reason = (await judge(`${before} && git merge --no-ff b -m ${VALID}`, git)).reason ?? ''
    assert.match(reason, /earlier in the command moves `b`.*in a command of its own/, before)
  }
  for (const before of ['git switch -c b other && git switch main', 'git branch b other', 'git branch -f other x', 'git checkout -B other x && git checkout main']) {
    assert.equal((await judge(`${before} && git merge --no-ff b -m ${VALID}`, git)).kind, 'pass', before)
  }
  const last = `git merge --no-ff '@{-1}' -m ${VALID}`
  assert.match((await judge(`git switch b && git switch main && ${last}`, git)).reason ?? '', /earlier in the command moves `@\{-1\}`/)
  assert.equal((await judge(last, git)).kind, 'pass')
})

test('should not carry a switch in one repository over to a merge in another', async () => {
  assert.equal((await judge('git -C other switch main && git merge --no-ff b -m "Merge b"', onFeature())).kind, 'pass')
})

test('should list merge files and fast-forward from the switched-to branch, not HEAD', async () => {
  const heads: string[] = []
  const git = onFeature({
    mergeFiles: (_dir, _branches, head) => {
      heads.push(`files:${head}`)
      return ['src/app.kt']
    },
    wouldFastForward: (_dir, _branches, head) => {
      heads.push(`ff:${head}`)
      return false
    },
  })
  await judge('git switch main && git merge --no-ff b -m "Merge b"', git)
  await judge('git switch main && git merge b -m "Merge b"', git)
  assert.deepEqual(heads, ['files:main', 'files:main', 'ff:main'])
})

test('should deny the exact reported command against a real repository (#195)', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'review-record-switch-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'README.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('switch', '-q', '-c', 'feature')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/a.kt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'work')
  // HEAD stays on feature, as it was when the hook ran.
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\// } })
  const merge = (message: string) =>
    rule(action(`cd ${dir} && git switch -q main && git merge --no-ff feature -m ${message}`))
  assert.equal((await merge('"Merge feature\n\nFixes #70"')).kind, 'violation')
  assert.equal((await merge(VALID)).kind, 'pass')
  const ff = await rule(action(`cd ${dir} && git switch -q main && git merge feature -m ${VALID}`))
  assert.equal(ff.kind, 'violation')
  assert.match(ff.reason ?? '', /fast-forward/)
})

// --- message sources the gate cannot read (#191) --------------------------

test('should decode a $\'…\' gh --body so its \\n escapes break paragraphs', async () => {
  const command = "gh pr merge 3 --merge --body $'Merge\\n\\nReviewed-by-agent: code-reviewer (ran, 0 findings)\\nCo-Authored-By: x <x@y>'"
  assert.equal((await judge(command)).kind, 'pass')
})

test('should decode a $\'…\' git merge -m message', async () => {
  const command = "git merge --no-ff b -m $'Merge b\\n\\nReviewed-by-agent: code-reviewer (ran, 0 findings)'"
  assert.equal((await judge(command)).kind, 'pass')
})

const unreadableFiles: [string, string, RegExp][] = [
  ['gh --body-file naming a missing file', 'gh pr merge 3 --merge --body-file /nonexistent/merge-body.txt', /could not read --body-file `\/nonexistent\/merge-body.txt`.*before the command runs/],
  ['gh --body-file=<missing>', 'gh pr merge 3 --merge --body-file=/nonexistent/b.txt', /could not read --body-file `\/nonexistent\/b.txt`/],
  ['gh -F with a shell variable path', 'B=/tmp/b.txt && printf x > "$B" && gh pr merge 3 --merge -F "$B"', /-F `\$B` .*shell expansion/],
  ['git merge -F naming a missing file', 'git merge --no-ff b -F /nonexistent/msg.txt', /could not read -F `\/nonexistent\/msg.txt`.*before the command runs/],
  ['git merge --file=~/msg', 'git merge --no-ff b --file=~/msg.txt', /--file `~\/msg.txt` .*shell expansion/],
]
for (const [name, command, reason] of unreadableFiles) {
  test(`should name the unreadable message file, not claim none was given: ${name}`, async () => {
    const result = await judge(command)
    assert.equal(result.kind, 'violation')
    assert.match(result.reason ?? '', reason)
    assert.doesNotMatch(result.reason ?? '', /no --body|no -m or -F/)
  })
}

test('should say gh -F - reads only a heredoc on stdin when it is piped', async () => {
  const result = await judge('printf x | gh pr merge 3 --merge -F -')
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /-F - .*heredoc/)
  assert.doesNotMatch(result.reason ?? '', /resolved to/)
})

test('should call a $(…) message-file path a shell expansion', async () => {
  const result = await judge('gh pr merge 3 --merge -F "$(mktemp)"')
  assert.match(result.reason ?? '', /shell expansion/)
})

// --- #385: merges the gate misread -----------------------------------------

test('should still gate a merge into main when a tag is named main or HEAD (#385)', async () => {
  for (const tag of ['main', 'HEAD']) {
    const { git, verdict } = await behindUpstream()
    git('update-ref', `refs/tags/${tag}`, 'feature')
    assert.equal(await verdict('git merge --no-ff feature -m "Merge feature"'), 'violation', tag)
  }
})

test('should see every enforced file a merge brings in, whatever its name, a move or git config (#385)', async () => {
  const cases: [string, (repo: Awaited<ReturnType<typeof behindUpstream>>) => string][] = [
    ['non-ASCII name', ({ dir, git }) => {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src/évil.kt'), 'x\n')
      git('add', '.')
      return dir
    }],
    ['moved out of the enforced path', ({ dir, git }) => {
      git('mv', 'src/a.kt', 'a.kt')
      return dir
    }],
    ['diff.relative in a subdirectory', ({ dir, git }) => {
      git('config', 'diff.relative', 'true')
      mkdirSync(join(dir, 'docs'))
      writeFileSync(join(dir, 'src/b.kt'), 'x\n')
      git('add', '.')
      return join(dir, 'docs')
    }],
  ]
  for (const [name, change] of cases) {
    const repo = await behindUpstream()
    repo.git('merge', '-q', '--ff-only', 'origin/main')
    repo.git('switch', '-q', '-c', 'next')
    const from = change(repo)
    repo.git('commit', '-q', '-m', 'next')
    repo.git('switch', '-q', 'main')
    mkdirSync(from, { recursive: true })
    const result = await repo.rule(action(`git -C ${from} merge --no-ff next -m "Merge next"`))
    assert.equal(result.kind, 'violation', name)
  }
})

/** main level with its upstream, so a merge that seems to name no branch
 *  seems to bring in nothing. `next` holds unreviewed work under src/. */
async function levelWithUpstream() {
  const repo = await behindUpstream()
  const { dir, git } = repo
  git('merge', '-q', '--ff-only', 'origin/main')
  git('switch', '-q', '-c', 'next')
  writeFileSync(join(dir, 'src/next.kt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'next')
  git('switch', '-q', 'main')
  return repo
}

test('should deny a merge whose options could hide a branch from the gate, with main level with its upstream (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  assert.equal(await verdict('git merge'), 'pass')
  for (const command of [
    'git merge -',
    'git merge --ff-only -qm -m next',
    'git merge --ff-only --mess -m next',
    'git merge next -m --abort',
    'git merge next -m --squash',
    `git merge next -m --no-ff -m ${VALID}`,
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
})

test('should deny a merge whose words the shell could expand into a branch, and only those (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  for (const command of [
    'git merge -m {x,next}',
    'git merge --ff-only -m {x,next}',
    'git merge -m *',
    'git merge -m $UNSET -m next',
    'git merge -m "${words[@]}"',
    'git merge -m "$@"',
    'git merge -q${IFS}next',
    'git merge <1-2>',
    'git merge 12>log',
    'git merge >&-next',
    'git merge (next)', // a zsh pattern, when a file is named next
    'git merge -m "${=X}"', // zsh splits these even in quotes
    'git merge -m "$=X"',
    'git merge -m "$~=X"',
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
  for (const command of [
    'git merge -m "sync {x,next} * $NOTE"',
    "git merge -m 'cost: $@ [a-z]?'",
    'git merge -m "$(cat <<\'EOF\'\nsync {x,next} *\nEOF\n)"',
    'git merge @{u}',
    'git merge origin/main~0 2>&1',
    'git merge > /dev/null 2>&1',
  ]) {
    assert.equal(await verdict(command), 'pass', command)
  }
})

test('should leave --no-commit to the CI checker only with --no-ff in effect and plain branch names (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  assert.equal(await verdict('git merge --no-commit --no-ff next'), 'pass')
  for (const command of [
    'git merge --no-commit next', // a fast-forward moves main all the same
    'git merge --no-commit next next', // git drops the duplicate, then fast-forwards
    'git merge --no-commit --no-ff --ff next',
    'git merge --no-commit --commit --no-ff next',
    'X=--commit; git merge --no-ff --no-commit "$X" next',
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
})

test('should let the last of two opposite merge options win, as git does (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  assert.equal(await verdict(`git merge --ff --no-ff -m ${VALID} next`), 'pass')
  for (const command of [
    'git merge --squash --no-squash next',
    'git merge --abort --no-abort next',
    `git merge --no-ff --ff -m ${VALID} next`,
    'git merge --squash {--no-squash,next}',
    'git merge -- --abort',
    // A quoted expansion or an escaped newline can hold the opposite option.
    'X=--no-squash; git merge --squash "$X" next',
    'git merge --squash "\\\n--no-squash" next',
    'git merge --no-commit --no-ff "\\\n--commit" next',
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
})

test('should find the branch after a message whose text looks like shell syntax (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  const message = (body: string) => `git merge --no-ff -m "$(cat <<'EOF'\n${body}\nEOF\n)" next`
  assert.equal(await verdict(message('Merge next\n\n1) run "a; b" first')), 'violation')
  assert.equal(await verdict(message('Merge next\n\n1) it\'s first\n2) second\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)')), 'pass')
  for (const command of [
    // Each hides `next` from one of the two readings.
    'git merge -m "$(echo \\$\'a\')" next; echo \')\'',
    'git merge -m "$(cat <<\'EOF\'\n1) " next; echo "\nEOF\n)"',
    'git merge -m "$(echo ")" )" next',
    'git merge -m "$(echo a # it\'s\n)" next',
    'git merge -m "$(case x in x) echo ";" ;; esac)" next',
    'git merge -m "`echo \\`echo ";"\\``" next',
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
})

test('should not take an attached option value for one when it could expand to nothing (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  assert.equal(await verdict(`git merge --no-ff next -m${VALID}`), 'pass')
  // git then reads the next word, here `-m`, as the value and `next` as a branch.
  for (const command of ['git merge -m"$EMPTY" -m next', 'git merge "-m$(true)" -m next', 'git merge "-m\\\n" -m next', "git merge $'-m\\0'x -m next", 'git merge -m"$(cat <<\'EOF\'\n\nEOF\n)" -m next', 'git merge -m"$(cat <<EOF\n$EMPTY\nEOF\n)" -m next']) {
    assert.equal(await verdict(command), 'violation', command)
  }
})

test('should deny a merge with a redirect zsh or bash reads otherwise (#385)', async () => {
  const { git, verdict } = await levelWithUpstream()
  git('branch', '1', 'next')
  for (const command of [
    'git merge --ff-only >&| log next',
    'git merge --ff-only >>| log next',
    'git merge -m >! a -m next',
    'git merge --ff-only >>& log next',
    'git merge --ff-only \\1>log',
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
})

test('should still pass a recorded merge in a group, after an assignment, of a peeled ref or with a default value in the message (#385)', async () => {
  const { verdict } = await levelWithUpstream()
  for (const command of [
    `{ git merge --no-ff next -m ${VALID}; }`,
    `f() { git merge --no-ff next -m ${VALID}; }; f`,
    `GIT_AUTHOR_DATE=$D git merge --no-ff next -m ${VALID}`,
    `git merge --no-ff next^{commit} -m ${VALID}`,
    `git merge --no-ff next -m "\${NAME:-a@b.c} \${X:-(none)}" -m ${VALID}`,
  ]) {
    assert.equal(await verdict(command), 'pass', command)
  }
})

test('should see a submodule change that git config hides (#385)', async () => {
  const { git, verdict } = await levelWithUpstream()
  git('switch', '-q', '-c', 'bump')
  git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},src/sub`)
  git('commit', '-q', '-m', 'bump')
  git('switch', '-q', 'main')
  git('config', 'diff.ignoreSubmodules', 'all')
  assert.equal(await verdict('git merge --no-ff bump -m "Merge bump"'), 'violation')
})

test('should judge git -C through a symlink and .. in the repository git uses (#385)', async () => {
  const { dir, root, rule } = await levelWithUpstream()
  // As text, <root>/x/link/.. is <root>/x; git follows the link to the clone.
  mkdirSync(join(root, 'x'))
  execFileSync('git', ['init', '-q', '-b', 'other', join(root, 'x')])
  symlinkSync(join(dir, 'src'), join(root, 'x/link'))
  const result = await rule(action(`cd ${root} && git -C x/link/.. merge --no-ff next -m "Merge next"`))
  assert.equal(result.kind, 'violation')
})

// --- #227:fast-forwarding a protected branch to its own upstream -----------
// Several sessions share one main checkout that nobody pulls. Fast-forwarding
// it to origin/main brings in only commits that already landed upstream
// through recorded merges, so the gate lets it through after checking that.

const REVIEWED = 'Merge feature\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)'

/** A clone whose main is one recorded merge behind origin/main; HEAD on main. */
async function behindUpstream() {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'review-record-ff-'))
  const origin = join(root, 'origin.git')
  const dir = join(root, 'clone')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  git('config', 'commit.gpgsign', 'false')
  git('checkout', '-q', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('push', '-q', '-u', 'origin', 'main')
  git('switch', '-q', '-c', 'feature')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/a.kt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'work')
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', 'feature', '-m', REVIEWED)
  git('push', '-q', 'origin', 'main')
  git('reset', '-q', '--hard', 'HEAD~1')
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\// } })
  const verdict = async (command: string) => (await rule(action(`cd ${dir} && ${command}`))).kind
  return { dir, git, root, rule, verdict }
}

test('should let a protected branch fast-forward to its own upstream when the incoming merges carry records (#227)', async () => {
  const { verdict } = await behindUpstream()
  assert.equal(await verdict('git merge --ff-only origin/main'), 'pass')
  assert.equal(await verdict('git merge --ff-only refs/remotes/origin/main'), 'pass')
  assert.equal(await verdict('git merge --ff-only origin/main 2>&1 | tail -3'), 'pass')
})

test('should let the fast-forward through git -C and in a worktree (#227)', async () => {
  const { dir, git, root, rule } = await behindUpstream()
  assert.equal((await rule(action(`git -C ${dir} merge --ff-only origin/main`))).kind, 'pass')
  git('switch', '-q', 'feature')
  const wt = join(root, 'wt')
  git('worktree', 'add', '-q', wt, 'main')
  assert.equal((await rule(action(`cd ${wt} && git merge --ff-only origin/main`))).kind, 'pass')
})

test('should deny the fast-forward in any shape but the plain one, which could merge something else (#229 review)', async () => {
  const { dir, rule, verdict } = await behindUpstream()
  for (const command of [
    // git or the shell reads a branch here that the parsed words don't show.
    'git merge --ff-only -',
    'git merge --ff-only -m {x,feature}',
    'git merge --ff-only -m *',
    'git merge --ff-only -m $UNSET -m feature',
    'git merge --ff-only -qm -m feature',
    'git merge --ff-only --mess -m feature',
    'git merge --ff-only <1-2>',
    'git merge --ff-only 12>log',
    'git merge --ff-only >&-feature',
    'git merge --ff-only -q${IFS}feature',
    // These name the upstream, but only by way of config or a switch.
    'git merge --ff-only',
    "git merge --ff-only '@{u}'",
    "git merge --ff-only 'main@{u}'",
    'git switch main && git merge --ff-only origin/main',
    'git switch main && git merge --ff-only -',
    'git merge --ff-only origin/main feature',
    'git merge --ff-only origin/main\ngit merge --ff-only feature',
  ]) {
    assert.equal(await verdict(command), 'violation', command)
  }
  // A path git and the gate could resolve differently.
  assert.equal((await rule(action(`git -C ${dir}/src/.. merge --ff-only origin/main`))).kind, 'violation')
  assert.equal((await rule(action(`env cd ${dir} && git merge --ff-only origin/main`))).kind, 'violation')
})

test("should still deny --ff-only of anything other than the branch's own remote-tracking upstream (#227)", async () => {
  const { git, verdict } = await behindUpstream()
  // feature is a plain branch, even though main could fast-forward to it.
  assert.equal(await verdict('git merge --ff-only feature'), 'violation')
  // An upstream that is a local branch (remote ".") is not a remote's history.
  git('config', 'branch.main.remote', '.')
  git('config', 'branch.main.merge', 'refs/heads/feature')
  assert.equal(await verdict("git merge --ff-only '@{u}'"), 'violation')
  assert.equal(await verdict('git merge --ff-only'), 'violation')
})

test('should deny the fast-forward when the same command can move refs first (#227)', async () => {
  const { verdict } = await behindUpstream()
  assert.equal(await verdict('git update-ref refs/remotes/origin/main feature && git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git fetch . feature:refs/remotes/origin/main && git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git fetch origin && git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git switch -C tmp feature && git switch main && git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git -c merge.ff=true merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('GIT_DIR=/tmp/other.git git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git merge --ff-only origin/main | cat'), 'violation')
})

test('should deny the fast-forward after more than one switch, which could create a branch shadowing the upstream name (#227)', async () => {
  const { git, verdict } = await behindUpstream()
  // A remote branch literally named origin/main: `git switch origin/main`
  // would create refs/heads/origin/main, which `origin/main` then resolves to.
  git('push', '-q', 'origin', 'feature:refs/heads/origin/main')
  git('fetch', '-q', 'origin')
  assert.equal(await verdict('git switch origin/main && git switch main && git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git merge --ff-only origin/main'), 'pass')
  // Made in an earlier call, the shadowing branch is what origin/main names.
  git('branch', 'origin/main', 'feature')
  assert.equal(await verdict('git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git merge --ff-only refs/remotes/origin/main'), 'pass')
})

test('should deny the fast-forward when a command substitution hides in the merge argument (#227)', async () => {
  const { verdict } = await behindUpstream()
  assert.equal(
    await verdict('git merge --ff-only "$(git update-ref refs/remotes/origin/main feature; echo origin/main)"'),
    'violation',
  )
})

test('should deny the fast-forward when a substitution anywhere in the merge can move the upstream first (#229 review)', async () => {
  const { verdict } = await behindUpstream()
  const move = 'git update-ref refs/remotes/origin/main feature'
  assert.equal(await verdict(`git merge --ff-only -m "sync$(${move})" origin/main`), 'violation')
  assert.equal(await verdict(`git merge --ff-only -m "\`${move}\`" origin/main`), 'violation')
  assert.equal(await verdict(`git merge --ff-only --into-name "$(${move})" origin/main`), 'violation')
  assert.equal(await verdict(`git merge --ff-only origin/main > "$(${move})/dev/null"`), 'violation')
  assert.equal(await verdict(`git merge --ff-only origin/main <<EOF\n$(${move})\nEOF`), 'violation')
  assert.equal(await verdict(`git merge --ff-only origin/main < "$(${move})/dev/null"`), 'violation')
  assert.equal(await verdict(`git merge --ff-only origin/main <\`${move}\`/dev/null`), 'violation')
  assert.equal(await verdict(`git merge --ff-only origin/main 0<"$(${move})/dev/null"`), 'violation')
  assert.equal(await verdict('cd /tmp && (cd /) && git merge --ff-only origin/main'), 'violation')
})

test('should deny the fast-forward when a step before it may fail and leave the merge running elsewhere (#229 review)', async () => {
  const { git, verdict } = await behindUpstream()
  git('switch', '-q', 'feature')
  assert.equal(await verdict('git switch main; git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git switch main || git merge --ff-only origin/main'), 'violation')
  assert.equal(await verdict('git switch main\ngit merge --ff-only origin/main'), 'violation')
})

test('should deny the fast-forward when an incoming commit on the upstream carries no record (#227)', async () => {
  const { git, rule, dir } = await behindUpstream()
  // origin/main moved, in an earlier call, to a commit no recorded merge brought in.
  git('update-ref', 'refs/remotes/origin/main', 'feature')
  const result = await rule(action(`cd ${dir} && git merge --ff-only origin/main`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /on origin\/main carries no valid review record/)
})

test('should pass the upstream fast-forward when its unrecorded commits touch no enforced path (#227)', async () => {
  const { git, dir, rule } = await behindUpstream()
  // origin/main: the recorded src/ merge, then a docs commit pushed directly.
  git('switch', '-q', '-c', 'docs', 'origin/main')
  writeFileSync(join(dir, 'README.md'), 'docs\n')
  git('commit', '-q', '-am', 'docs only, pushed directly')
  git('push', '-q', 'origin', 'docs:main')
  git('fetch', '-q', 'origin')
  git('switch', '-q', 'main')
  assert.equal((await rule(action(`cd ${dir} && git merge --ff-only origin/main`))).kind, 'pass')
  // The same direct commit touching src/ is refused.
  git('switch', '-q', 'docs')
  writeFileSync(join(dir, 'src/a.kt'), 'y\n')
  git('commit', '-q', '-am', 'src change, pushed directly')
  git('push', '-q', 'origin', 'docs:main')
  git('fetch', '-q', 'origin')
  git('switch', '-q', 'main')
  assert.equal((await rule(action(`cd ${dir} && git merge --ff-only origin/main`))).kind, 'violation')
})

test('should name running git fetch on its own when a fetch shares the command (#227)', async () => {
  const { verdict, rule, dir } = await behindUpstream()
  assert.equal(await verdict('git fetch origin && git merge --ff-only origin/main'), 'violation')
  const result = await rule(action(`cd ${dir} && git update-ref refs/remotes/origin/main feature && git merge --ff-only origin/main`))
  assert.match(result.reason ?? '', /command of its own.*git fetch/)
})

// Review of #229: bypasses of the upstream exemption.

/** Pushes a plain, unrecorded commit of `file` to origin/main, on top of its recorded merge. */
function pushUnreviewed({ dir, git }: { dir: string; git: (...args: string[]) => string }, file: string, message: string) {
  git('switch', '-q', '-C', 'unreviewed', 'origin/main')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, file), 'unreviewed\n')
  git('add', '.')
  git('commit', '-q', '-m', message)
  git('push', '-q', 'origin', 'unreviewed:main')
  git('switch', '-q', 'main')
}

test('should see an unreviewed upstream commit whose message or file name could disguise it (#229 review)', async () => {
  for (const [file, message] of [
    ['src/evil.kt', 'sneaky \x1f'],
    ['src/evil.kt', 'x\x1e\x1f\x1f\x1f'],
    ['src/évil.kt', 'accented name'],
  ] as const) {
    const repo = await behindUpstream()
    pushUnreviewed(repo, file, message)
    assert.equal(await repo.verdict('git merge --ff-only origin/main'), 'violation', JSON.stringify([file, message]))
  }
})

test('should read the upstream commits themselves, not what git replace shows in their place (#229 review)', async () => {
  const repo = await behindUpstream()
  const recorded = repo.git('rev-parse', 'origin/main')
  pushUnreviewed(repo, 'src/evil.kt', 'unreviewed')
  repo.git('replace', repo.git('rev-parse', 'origin/main'), recorded)
  assert.equal(await repo.verdict('git merge --ff-only origin/main'), 'violation')
})

test('should let the fast-forward through only when it names its directory: the hook may run in another one than the shell (#229 review)', async (t) => {
  const { dir, rule } = await behindUpstream()
  const before = process.cwd()
  t.after(() => process.chdir(before))
  process.chdir(dir)
  const result = await rule(action('git merge --ff-only origin/main'))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /git -C \S+ merge --ff-only origin\/main/)
})

test('should list an upstream commit that a grafts file hides (#229 review)', async () => {
  const repo = await behindUpstream()
  const { dir, git } = repo
  const base = git('rev-parse', 'main')
  pushUnreviewed(repo, 'src/evil.kt', 'unreviewed')
  // A recorded merge on top of the unreviewed commit, grafted onto main itself.
  git('fetch', '-q', 'origin')
  const [tree, evil] = ['origin/main^{tree}', 'origin/main'].map((rev) => git('rev-parse', rev))
  const top = git('commit-tree', tree!, '-p', evil!, '-p', git('rev-parse', 'feature'), '-m', REVIEWED)
  git('update-ref', 'refs/remotes/origin/main', top)
  mkdirSync(join(dir, '.git/info'), { recursive: true })
  writeFileSync(join(dir, '.git/info/grafts'), `${top} ${base} ${git('rev-parse', 'feature')}\n`)
  assert.equal(await repo.verdict('git merge --ff-only origin/main'), 'violation')
})

test('should hold the upstream merges to requireFindingDispositions (#229 review)', async () => {
  const { dir, git } = await behindUpstream()
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\//, requireFindingDispositions: 'unfixed' } })
  const command = action(`cd ${dir} && git merge --ff-only origin/main`)
  assert.equal((await rule(command)).kind, 'pass')
  const unfixed = 'Merge feature\n\nReviewed-by-agent: code-reviewer (ran, 2 findings, 0 fixed)'
  const [tree, first, second] = ['^{tree}', '^1', '^2'].map((part) => git('rev-parse', `origin/main${part}`))
  git('update-ref', 'refs/remotes/origin/main', git('commit-tree', tree!, '-p', first!, '-p', second!, '-m', unfixed))
  assert.equal((await rule(command)).kind, 'violation')
})

test("should resolve a branch-prefixed @{u} through git, not by its name: MAIN@{u} is another branch's upstream (#227)", async () => {
  const { dir, git, verdict } = await behindUpstream()
  // Earlier calls: an unrecorded src commit on a remote branch, and config
  // for a branch named MAIN whose upstream is that branch.
  git('switch', '-q', '-c', 'evil', 'main')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src/evil.kt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'unreviewed')
  git('push', '-q', 'origin', 'evil')
  git('switch', '-q', 'main')
  git('config', 'branch.MAIN.remote', 'origin')
  git('config', 'branch.MAIN.merge', 'refs/heads/evil')
  assert.equal(await verdict("git merge --ff-only 'MAIN@{u}'"), 'violation')
})

test("should deny an upstream whose first-parent chain doesn't reach HEAD, which could reinstate unreviewed work (#227)", async () => {
  const { dir, git, rule } = await behindUpstream()
  git('merge', '-q', '--ff-only', 'origin/main') // main == origin/main == the recorded merge
  // Earlier call: a commit with an unreviewed WIP state's tree and that
  // state as its first parent, HEAD as its second, set as origin/main.
  git('switch', '-q', 'feature')
  writeFileSync(join(dir, 'src/a.kt'), 'BACKDOOR\n')
  git('commit', '-q', '-am', 'wip')
  const wip = git('rev-parse', 'HEAD')
  git('switch', '-q', 'main')
  const sync = git('commit-tree', `${wip}^{tree}`, '-p', wip, '-p', 'HEAD', '-m', REVIEWED)
  git('update-ref', 'refs/remotes/origin/main', sync)
  const result = await rule(action(`cd ${dir} && git merge --ff-only origin/main`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /first-parent/)
})

test('should not count a record on a plain commit, only on a merge (#227)', async () => {
  const { dir, git, rule } = await behindUpstream()
  git('switch', '-q', '-c', 'forged', 'origin/main')
  writeFileSync(join(dir, 'src/a.kt'), 'evil\n')
  git('commit', '-q', '-am', `evil\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)`)
  git('push', '-q', 'origin', 'forged:main')
  git('fetch', '-q', 'origin')
  git('switch', '-q', 'main')
  const result = await rule(action(`cd ${dir} && git merge --ff-only origin/main`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /not a merge/)
})

test('should still require a record for a merge of the upstream that is not fast-forward-only (#227)', async () => {
  const { verdict } = await behindUpstream()
  assert.equal(await verdict('git merge origin/main'), 'violation')
  assert.equal(await verdict('git merge --no-ff origin/main -m "Merge origin/main"'), 'violation')
  assert.equal(await verdict('git merge --ff-only --no-ff origin/main'), 'violation')
})

// --- #263:severity per finding, disposition per unfixed finding ----------

const CLEAN = 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)\nReviewed-by-agent: security-auditor (skipped: no auth paths)'
const COMPLETE = [
  'Merge b',
  '',
  'Reviewed-by-agent: code-reviewer (ran, 5 findings: 1 required, 3 optional, 1 nit; 3 fixed)',
  'Reviewed-by-agent: security-auditor (ran, 0 findings)',
  'Review-finding: code-reviewer optional deferred #412',
  'Review-finding: code-reviewer nit rejected: matches the formatter the project already runs',
  'Co-Authored-By: x <x@example.com>',
].join('\n')

test('should parse severity tallies and record the fixed count after them', () => {
  const record = parseReviewRecord(COMPLETE)
  assert.deepEqual(record.errors, [])
  assert.deepEqual(record.agents[0], {
    agent: 'code-reviewer',
    status: 'ran',
    findings: 5,
    fixed: 3,
    severities: { required: 1, optional: 3, nit: 1 },
  })
})

test('should parse each Review-finding line by its bare agent name', () => {
  const record = parseReviewRecord(COMPLETE.replace('Review-finding: code-reviewer optional', 'Review-finding: agent-skills:code-reviewer optional'))
  assert.deepEqual(record.findings, [
    { agent: 'code-reviewer', severity: 'optional', disposition: 'deferred', issue: '#412' },
    { agent: 'code-reviewer', severity: 'nit', disposition: 'rejected', reason: 'matches the formatter the project already runs' },
  ])
})

const badTallies: [string, string, RegExp][] = [
  ['tallies that do not sum to the finding count', 'Reviewed-by-agent: code-reviewer (ran, 4 findings: 1 required, 1 nit)', /code-reviewer.*sum to 2.*4 findings/],
  ['a tally with an unknown severity', 'Reviewed-by-agent: code-reviewer (ran, 2 findings: 1 major, 1 nit)', /unknown severity `major`/],
  ['a severity tallied twice', 'Reviewed-by-agent: code-reviewer (ran, 3 findings: 1 nit, 2 nit)', /severity `nit` is tallied twice for `code-reviewer`/],
  ['a malformed tally', 'Reviewed-by-agent: code-reviewer (ran, 2 findings: 1 nit,1 fyi)', /malformed severity tally `1 nit,1 fyi`/],
  ['a fixed count after a comma instead of a semicolon',
    'Reviewed-by-agent: code-reviewer (ran, 3 findings: 3 nit, 1 fixed)',
    /with severity tallies the fixed count follows `; `.*`\(ran, 3 findings: 3 nit; 1 fixed\)`/],
]
for (const [name, line, error] of badTallies) {
  test(`should reject ${name}, with or without the opt-in`, () => {
    assert.match(parseReviewRecord(`Merge\n\n${line}`).errors.join('\n'), error)
  })
}

test('should keep every record shape that was valid before tallies, including unknown trailers', async () => {
  const old = 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 3 findings, 1 fixed)\nReview-finding: whatever this says'
  assert.deepEqual(parseReviewRecord(old).errors, [])
  assert.equal((await judgeMessage(old)).kind, 'pass')
})

function judgeMessage(message: string, record: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'review-finding-'))
  writeFileSync(join(dir, 'msg.txt'), message)
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\//, ...record } }, { git: fakeGit() })
  return rule(action(`git merge --no-ff b -F ${join(dir, 'msg.txt')}`))
}
const judgeStrict = (message: string) => judgeMessage(message, { requireFindingDispositions: true })

test('should pass a complete record and a clean record with requireFindingDispositions on', async () => {
  assert.equal((await judgeStrict(COMPLETE)).kind, 'pass')
  assert.equal((await judgeStrict(CLEAN)).kind, 'pass')
})

test('should match plugin-prefixed names on both lines as the bare persona', async () => {
  const prefixed = COMPLETE.replace('Reviewed-by-agent: code-reviewer', 'Reviewed-by-agent: agent-skills:code-reviewer')
    .replace('Review-finding: code-reviewer optional', 'Review-finding: agent-skills:code-reviewer optional')
  assert.equal((await judgeStrict(prefixed)).kind, 'pass')
})

// [name, message, refusal, also refused by default]
const refused: [string, string, RegExp, boolean][] = [
  ['a missing disposition, naming the reviewer and the count',
    COMPLETE.replace(/\nReview-finding: code-reviewer nit[^\n]*/, ''),
    /`code-reviewer` has 2 unfixed findings \(5 found, 3 fixed\) but 1 deferred or rejected Review-finding line/, false],
  ['a deferred finding with no issue reference',
    COMPLETE.replace('deferred #412', 'deferred later'),
    /Review-finding: code-reviewer optional deferred later`.*deferred finding must name an issue/, false],
  ['a rejected finding with no reason',
    COMPLETE.replace(/rejected: [^\n]*/, 'rejected:'),
    /Review-finding: code-reviewer nit rejected:`.*rejected finding must give a reason/, false],
  ['a disposition with an unknown severity',
    COMPLETE.replace('code-reviewer nit rejected', 'code-reviewer minor rejected'),
    /unknown severity `minor`/, false],
  ['a malformed disposition, counted as malformed',
    COMPLETE.replace('code-reviewer nit rejected:', 'code-reviewer nit ignored:'),
    /`deferred <issue>` or `rejected: <reason>`[\s\S]*1 deferred or rejected Review-finding line, 1 malformed/, false],
  ['tallies that do not sum',
    COMPLETE.replace('3 optional', '2 optional'),
    /sum to 4/, true],
  ['a disposition for an agent with no reviewer line',
    `${COMPLETE}\nReview-finding: test-engineer required deferred #9`,
    /`test-engineer`.*no Reviewed-by-agent line/, false],
  ['a disposition for a skipped agent',
    `${CLEAN}\nReview-finding: security-auditor required deferred #9`,
    /`security-auditor`.*recorded as skipped/, false],
  ['a disposition for a reviewer with no unfixed findings',
    `${CLEAN}\nReview-finding: code-reviewer nit rejected: style`,
    /`code-reviewer` has 0 unfixed findings \(0 found, 0 fixed\) but 1 deferred or rejected Review-finding line/, false],
  ['findings with no severity tallies',
    'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding, 1 fixed)',
    /`code-reviewer` ran with 1 finding but gives no severity tallies/, false],
  ['more fixed than found',
    'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit; 2 fixed)',
    /`code-reviewer` records 2 fixed of 1 finding/, false],
  ['more unfixed findings of a severity than its tally',
    COMPLETE.replace('code-reviewer optional deferred', 'code-reviewer required deferred').replace('code-reviewer nit rejected', 'code-reviewer required rejected'),
    /`code-reviewer` has 2 unfixed `required` findings but its tallies count 1/, false],
]
for (const [name, message, reason, refusedByDefault] of refused) {
  test(`should refuse, with requireFindingDispositions on, ${name}`, async () => {
    const result = await judgeStrict(message)
    assert.equal(result.kind, 'violation', name)
    assert.match(result.reason ?? '', reason)
  })
  test(`should ${refusedByDefault ? 'also refuse' : 'still pass'} by default: ${name}`, async () => {
    assert.equal((await judgeMessage(message)).kind, refusedByDefault ? 'violation' : 'pass', name)
  })
}

// requireFindingDispositions: 'unfixed' asks for a line per unfixed finding, without severity tallies on the reviewer line.
const judgeUnfixed = (message: string) => judgeMessage(message, { requireFindingDispositions: 'unfixed' })
const UNTALLIED = 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 3 findings, 1 fixed)'

test("should pass, with requireFindingDispositions 'unfixed', untallied findings whose unfixed ones each have a line", async () => {
  const message = `${UNTALLIED}\nReview-finding: code-reviewer optional deferred #12\nReview-finding: code-reviewer nit rejected: house style`
  assert.equal((await judgeUnfixed(message)).kind, 'pass')
})

test("should still check, with requireFindingDispositions 'unfixed', tallies a line gives and a deferred critical", async () => {
  const overTally = await judgeUnfixed('Merge b\n\nReviewed-by-agent: code-reviewer (ran, 2 findings: 1 nit, 1 optional)\nReview-finding: code-reviewer nit rejected: style\nReview-finding: code-reviewer nit deferred #3')
  assert.match(overTally.reason ?? '', /`code-reviewer` has 2 unfixed `nit` findings but its tallies count 1/)
  const critical = await judgeUnfixed('Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding)\nReview-finding: code-reviewer critical deferred #3')
  assert.match(critical.reason ?? '', /a critical finding blocks the merge/)
})

test("should say, when an untallied 'unfixed' count is short, how to leave FYI notes out", async () => {
  const result = await judgeUnfixed('Merge b\n\nReviewed-by-agent: code-reviewer (ran, 2 findings, 1 fixed)')
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /`code-reviewer` has 1 unfixed finding .*; with no tallies every finding counts, so leave FYI notes out of the count or tally them \(`\(ran, 2 findings: <count> fyi, …; 1 fixed\)`\)/)
})

test("should show the Review-finding lines but no tally template when 'unfixed' refuses", async () => {
  const result = await judgeUnfixed(`${UNTALLIED}\nReview-finding: code-reviewer optional deferred #12`)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /`code-reviewer` has 2 unfixed findings \(3 found, 1 fixed\) but 1 deferred or rejected Review-finding line/)
  assert.match(result.reason ?? '', /Review-finding: <agent> <severity>\[\/<class>\] rejected: <reason>/)
  assert.doesNotMatch(result.reason ?? '', /severity tallies|<count> <severity>/)
})

test('should show the disposition template when the opt-in refuses', async () => {
  const result = await judgeStrict('Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit)')
  assert.match(result.reason ?? '', /Review-finding: <agent> <severity>\[\/<class>\] deferred <#123, group\/repo#123, group\/repo!123, PROJ-123 or a URL>/)
  assert.match(result.reason ?? '', /Review-finding: <agent> <severity>\[\/<class>\] rejected: <reason>/)
})

test('should be read as trailers by git interpret-trailers', () => {
  const out = execFileSync('git', ['interpret-trailers', '--parse'], { input: COMPLETE, encoding: 'utf8' })
  assert.deepEqual(out.trim().split('\n').map((line) => line.split(':')[0]), [
    'Reviewed-by-agent', 'Reviewed-by-agent', 'Review-finding', 'Review-finding', 'Co-Authored-By',
  ])
  assert.match(out, /^Review-finding: code-reviewer nit rejected: matches/m)
})

// --- #263 review follow-up ------------------------------------------------------

const UNFIXED_NIT = 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit)'

test('should report missing dispositions alongside the routed-agent checks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-finding-'))
  writeFileSync(join(dir, 'msg.txt'), UNFIXED_NIT)
  const rule = requireReviewRecord(
    { record: { requireFindingDispositions: true, requireRoutedAgents: true } },
    { git: fakeGit(), routeMerge: () => ({ agents: [{ agent: 'code-reviewer', why: ['always'] }] }) },
  )
  const result = await rule(action(`git merge --no-ff b -F ${join(dir, 'msg.txt')}`))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /`code-reviewer` has 1 unfixed finding/)
})

test('should report missing dispositions alongside the obligationsFrom config error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-finding-'))
  writeFileSync(join(dir, 'msg.txt'), UNFIXED_NIT)
  const rule = requireReviewRecord(
    { record: { requireFindingDispositions: true, requireObligations: true } },
    { git: fakeGit(), routeMerge: () => INCURRED },
  )
  const result = await rule(action(`git merge --no-ff b -F ${join(dir, 'msg.txt')}`))
  assert.match(result.reason ?? '', /obligationsFrom/)
  assert.match(result.reason ?? '', /`code-reviewer` has 1 unfixed finding/)
})

const finding = (rest: string) => parseReviewRecord(`Merge\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit)\nReview-finding: code-reviewer nit ${rest}`)

for (const issue of ['#12', 'org/repo#12', 'group/sub/repo#12', 'group/repo!12', 'PROJ-123', 'A1-7', 'https://tracker.example/i/12']) {
  test(`should accept a deferral to ${issue}`, () => {
    const record = finding(`deferred ${issue}`)
    assert.deepEqual(record.findingErrors, [])
    assert.deepEqual(record.findings, [{ agent: 'code-reviewer', severity: 'nit', disposition: 'deferred', issue }])
  })
}

for (const issue of ['proj-123', 'PROJ-', '!12', 'repo#', '#12 later', 'PROJ-123 (retry policy)']) {
  test(`should refuse a deferral to \`${issue}\``, () => {
    assert.match(finding(`deferred ${issue}`).findingErrors.map((e) => e.error).join('\n'), /must name an issue \(#123, group\/repo#123, group\/repo!123, PROJ-123 or a URL\)/)
  })
}

test('should treat rejected: with no space before the reason as malformed', () => {
  const record = finding('rejected:nospace')
  assert.deepEqual(record.findings, [])
  assert.match(record.findingErrors[0]?.error ?? '', /malformed finding line.*`rejected: <reason>`/)
})

const FYI = 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 4 findings: 1 required, 1 nit, 2 fyi; 1 fixed)\nReview-finding: code-reviewer nit rejected: house style'

test('should need no disposition for FYI notes', async () => {
  assert.equal((await judgeStrict(FYI)).kind, 'pass')
})

const settled: [string, string, RegExp][] = [
  ['a disposition for an FYI note', `${FYI}\nReview-finding: code-reviewer fyi rejected: context only`, /`Review-finding: code-reviewer fyi rejected: context only`: FYI notes need no disposition/],
  ['an unfixed finding counted without its FYI notes', FYI.replace(/\nReview-finding[^\n]*/, ''), /`code-reviewer` has 1 unfixed finding \(4 found, 2 fyi, 1 fixed\) but 0 deferred or rejected Review-finding lines/],
  ['more fixed than findings that are not FYI', 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 2 findings: 1 nit, 1 fyi; 2 fixed)', /`code-reviewer` records 2 fixed of 2 findings, 1 of them FYI; FYI notes are not fixed/],
  ['a deferred critical finding',
    'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 critical)\nReview-finding: code-reviewer critical deferred #7',
    /`Review-finding: code-reviewer critical deferred #7`: a critical finding blocks the merge; fix it, or reject it with a reason if the reviewer was wrong/],
]
for (const [name, message, reason] of settled) {
  test(`should refuse, with requireFindingDispositions on, ${name}`, async () => {
    const result = await judgeStrict(message)
    assert.equal(result.kind, 'violation')
    assert.match(result.reason ?? '', reason)
  })
  test(`should still pass by default: ${name}`, async () => {
    assert.equal((await judgeMessage(message)).kind, 'pass')
  })
}

test('should accept a rejected critical finding', async () => {
  const message = 'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 critical)\nReview-finding: code-reviewer critical rejected: the caller already holds the lock'
  assert.equal((await judgeStrict(message)).kind, 'pass')
})

// --- #263: a class per finding, and classed lines for fixed findings ------------

const CLASSED = [
  'Merge b',
  '',
  'Reviewed-by-agent: code-reviewer (ran, 5 findings: 1 required, 3 optional, 1 nit; 3 fixed)',
  'Review-finding: code-reviewer required/missing-test fixed',
  'Review-finding: code-reviewer optional/error-handling fixed',
  'Review-finding: code-reviewer optional/error-handling deferred #412',
  'Review-finding: code-reviewer nit/naming rejected: matches the formatter the project already runs',
].join('\n')

test('should parse a class after the severity and a fixed line that names one', () => {
  const record = parseReviewRecord(CLASSED)
  assert.deepEqual(record.findingErrors, [])
  assert.deepEqual(record.findings, [
    { agent: 'code-reviewer', severity: 'required', class: 'missing-test', disposition: 'fixed' },
    { agent: 'code-reviewer', severity: 'optional', class: 'error-handling', disposition: 'fixed' },
    { agent: 'code-reviewer', severity: 'optional', class: 'error-handling', disposition: 'deferred', issue: '#412' },
    { agent: 'code-reviewer', severity: 'nit', class: 'naming', disposition: 'rejected', reason: 'matches the formatter the project already runs' },
  ])
})

test('should read a line without a class exactly as before, with no class key', () => {
  assert.deepEqual(parseReviewRecord(COMPLETE).findings[0], { agent: 'code-reviewer', severity: 'optional', disposition: 'deferred', issue: '#412' })
})

const badClassedLines: [string, string, RegExp][] = [
  ['an uppercase class', 'optional/Error-handling deferred #4', /finding class `Error-handling`/],
  ['an empty class', 'optional/ deferred #4', /finding class ``/],
  ['a class with a trailing slash', 'optional/error-handling/ deferred #4', /finding class `error-handling\/`/],
  ['a class with two slashes', 'optional//error-handling deferred #4', /finding class `\/error-handling`/],
  ['two classes', 'optional/a/b deferred #4', /finding class `a\/b`/],
  ['a fixed line without a class', 'required fixed', /a fixed line must name a class/],
  ['text after fixed', 'required/missing-test fixed in 3f2a1c', /nothing follows `fixed`/],
]
for (const [name, rest, error] of badClassedLines) {
  test(`should treat ${name} as a malformed finding line`, () => {
    const record = parseReviewRecord(`Merge\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 required)\nReview-finding: code-reviewer ${rest}`)
    assert.deepEqual(record.findings, [])
    assert.deepEqual(record.errors, [])
    assert.match(record.findingErrors.map((e) => e.error).join('\n'), error)
  })
}

test('should pass classed and fixed lines with requireFindingDispositions on', async () => {
  assert.equal((await judgeStrict(CLASSED)).kind, 'pass')
  // fixed lines are optional: the same record without them still passes
  assert.equal((await judgeStrict(CLASSED.replace(/\nReview-finding: [^\n]* fixed/g, ''))).kind, 'pass')
})

const classedRefusals: [string, string, RegExp][] = [
  ['more fixed lines than the fixed count',
    `${CLASSED}\nReview-finding: code-reviewer optional/naming fixed\nReview-finding: code-reviewer nit/naming fixed`,
    /`code-reviewer` has 4 fixed Review-finding lines but records 3 fixed/],
  ['fixed and unfixed lines of a severity beyond its tally',
    CLASSED.replace('nit/naming rejected', 'required/naming rejected'),
    /`code-reviewer` has 2 `required` Review-finding lines \(1 fixed, 1 unfixed\) but its tallies count 1/],
  ['a fixed line for an FYI note',
    'Merge b\n\nReviewed-by-agent: code-reviewer (ran, 2 findings: 1 nit, 1 fyi; 1 fixed)\nReview-finding: code-reviewer fyi/context fixed',
    /`Review-finding: code-reviewer fyi\/context fixed`: FYI notes need no disposition/],
  ['a fixed line that does not stand in for an unfixed one',
    CLASSED.replace(/\nReview-finding: code-reviewer nit\/naming rejected[^\n]*/, '\nReview-finding: code-reviewer nit/naming fixed'),
    /`code-reviewer` has 2 unfixed findings \(5 found, 3 fixed\) but 1 deferred or rejected Review-finding line/],
  ['a malformed class',
    CLASSED.replace('optional/error-handling deferred', 'optional/Error deferred'),
    /finding class `Error`/],
]
for (const [name, message, reason] of classedRefusals) {
  test(`should refuse, with requireFindingDispositions on, ${name}`, async () => {
    const result = await judgeStrict(message)
    assert.equal(result.kind, 'violation')
    assert.match(result.reason ?? '', reason)
  })
  test(`should still pass by default: ${name}`, async () => {
    assert.equal((await judgeMessage(message)).kind, 'pass')
  })
}

test('should show the class and the fixed line in the disposition template', async () => {
  const result = await judgeStrict('Merge b\n\nReviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit)')
  assert.match(result.reason ?? '', /Review-finding: <agent> <severity>\/<class> fixed\n/)
})

test('should read classed lines as trailers in git interpret-trailers', () => {
  const out = execFileSync('git', ['interpret-trailers', '--parse'], { input: CLASSED, encoding: 'utf8' })
  assert.equal(out.trim().split('\n').filter((line) => line.startsWith('Review-finding: ')).length, 4)
})
