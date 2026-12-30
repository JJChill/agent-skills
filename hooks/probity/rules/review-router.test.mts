// Issue #181: deterministic review routing. A diff maps to the review
// agents it warrants by configured greps, with zero model tokens. The
// routes below were ported from a consuming project's shell router.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { reviewConfig, textOutputProblems, validateReviewConfig, type ReviewConfig, type ReviewRoute } from './review-config.ts'
import { collectDiff, formatRouting, routeReview, type DiffInput } from './review-router.ts'

const CONFIG: ReviewConfig = reviewConfig({
  ignore: ['.claude/curator/**'],
  routes: [
    {
      agent: 'dependency-auditor',
      why: 'dependency manifest/lockfile changed',
      paths: ['**/build.gradle', '**/build.gradle.kts', '**/libs.versions.toml', '**/package.json', '**/package-lock.json', '**/go.{mod,sum}', '**/Cargo.{toml,lock}'],
    },
    {
      agent: 'silent-failure-hunter',
      why: 'error-handling constructs added/changed',
      added: /\b(catch|except|runCatching|rescue|recover)\b|\.catch\(|orElse|getOrDefault|getOrNull/,
    },
    {
      agent: 'resilience-reviewer',
      why: 'network/retry/offline code or coroutine scope in diff',
      added: /\b(HttpClient|HttpRequest|socket|grpc|retrofit|okhttp|axios|retry|retries|backoff|timeout|withTimeout|reconnect|offline)\b/i,
    },
    {
      agent: 'resilience-reviewer',
      why: 'network/retry/offline code or coroutine scope in diff',
      added: /\b(GlobalScope|CoroutineScope\(|SupervisorJob|runBlocking|Channel\(|callbackFlow)/,
    },
    {
      agent: 'architecture-conformance-reviewer',
      why: 'test doubles added/changed',
      added: /\b(mockk|Mockito|jest\.mock|sinon|unittest\.mock|MagicMock|spyk)\b/,
      lines: 'code',
    },
    {
      agent: 'architecture-conformance-reviewer',
      why: 'third-party imports added in production source',
      added: /^\s*(import |from .+ import |use |require\()/,
      notAdded: /^\s*import (myapp|kotlin|kotlinx\.(coroutines|serialization|datetime|collections)|java\.(util|time|math|text|lang)|javax\.annotation)\./,
    },
    {
      agent: 'agent-skills:security-auditor',
      why: 'auth/crypto/secret handling in diff',
      added: /(password|secrets?|apiKey|api_key|credentials?|bearer|jwt|oauth|cookies?|(access|refresh|auth|id)Token|sessionId)\b|\b(authenticat|authoriz|crypt)|hash\(/i,
    },
  ],
  fallback: ['code-reviewer', 'silent-failure-hunter'],
})

const ROOT = '/repo'
function diff(added: Record<string, string[]>, extraFiles: string[] = []): DiffInput {
  return { files: [...Object.keys(added), ...extraFiles], added, binary: [] }
}
const agentsOf = (input: DiffInput, config = CONFIG) => routeReview(config, input, ROOT).agents.map((a) => a.agent)

test('should route a manifest change by path alone', () => {
  assert.deepEqual(agentsOf(diff({}, ['services/api/build.gradle.kts'])), ['dependency-auditor'])
})

test('should route error handling added in production code', () => {
  assert.deepEqual(agentsOf(diff({ 'services/api/src/main/A.kt': ['val x = runCatching { f() }'] })), ['silent-failure-hunter'])
})

test('should ignore a content trigger that only appears in a test source set', () => {
  const input = diff({ 'services/api/src/test/ATest.kt': ['try { f() } catch (e: Exception) {}'] })
  assert.deepEqual(agentsOf(input), [])
})

test('should let a lines: "code" route see test sources too', () => {
  const input = diff({ 'services/api/src/test/ATest.kt': ['val repo = mockk<Repo>()'] })
  assert.deepEqual(agentsOf(input), ['architecture-conformance-reviewer'])
})

test('should honour regex flags: case-insensitive and case-sensitive routes', () => {
  assert.deepEqual(agentsOf(diff({ 'a/src/main/A.kt': ['val client = OkHttp()'] })), ['resilience-reviewer'])
  assert.deepEqual(agentsOf(diff({ 'a/src/main/A.kt': ['val s = globalscope'] })), ['code-reviewer', 'silent-failure-hunter'])
  assert.deepEqual(agentsOf(diff({ 'a/src/main/A.kt': ['GlobalScope.launch {}'] })), ['resilience-reviewer'])
})

test('should fire "added and not notAdded" on the same line', () => {
  const own = diff({ 'a/src/main/A.kt': ['import myapp.core.Notes', 'import kotlinx.coroutines.flow.Flow'] })
  assert.deepEqual(agentsOf(own), ['code-reviewer', 'silent-failure-hunter'])
  const thirdParty = diff({ 'a/src/main/A.kt': ['import myapp.core.Notes', 'import io.ktor.client.HttpClient'] })
  assert.deepEqual(agentsOf(thirdParty), ['architecture-conformance-reviewer', 'resilience-reviewer'])
})

test('should list an agent once, gathering every reason, in configured spelling', () => {
  const input = diff({
    'a/src/main/A.kt': ['import io.ktor.Foo'],
    'a/src/test/ATest.kt': ['every { mockk<X>() }'],
  })
  const routing = routeReview(CONFIG, input, ROOT)
  assert.deepEqual(routing.agents, [
    {
      agent: 'architecture-conformance-reviewer',
      why: ['test doubles added/changed', 'third-party imports added in production source'],
    },
  ])
})

test('should keep a plugin-prefixed agent spelling in the output', () => {
  const input = diff({ 'a/src/main/Auth.kt': ['val refreshToken = load()'] })
  assert.deepEqual(agentsOf(input), ['agent-skills:security-auditor'])
})

test('should fall back to the general reviewers when production code changed and nothing fired', () => {
  assert.deepEqual(agentsOf(diff({ 'a/src/main/A.kt': ['val x = 1'] })), ['code-reviewer', 'silent-failure-hunter'])
})

test('should route nothing for a docs- or config-only diff', () => {
  const input = diff({ 'docs/runbook.md': ['retry the secret rotation'], '.github/workflows/ci.yml': ['timeout-minutes: 10'] })
  assert.deepEqual(agentsOf(input), [])
})

// Regression: YAML/Markdown hit code triggers (timeout-minutes fired resilience).
test('should keep non-code files out of content greps', () => {
  const input = diff({ '.github/workflows/ci.yml': ['timeout-minutes: 10'], 'a/src/main/A.kt': ['val x = 1'] })
  assert.deepEqual(agentsOf(input), ['code-reviewer', 'silent-failure-hunter'])
})

// Regression: stray untracked curator reports triggered routes.
test('should drop ignored paths entirely', () => {
  const input = diff({ '.claude/curator/REPORT-1.md': ['oauth'], '.claude/curator/x.kt': ['runCatching {}'] })
  assert.deepEqual(agentsOf(input), [])
})

test('should keep binary files out of greps and out of the fallback', () => {
  const input: DiffInput = { files: ['ui/goldens/notes.populated.390w.jvm.png'], added: {}, binary: ['ui/goldens/notes.populated.390w.jvm.png'] }
  assert.deepEqual(agentsOf(input), [])
})

test('should add always-agents to every diff that has changes', () => {
  const config = reviewConfig({ ...CONFIG, always: ['code-reviewer'] })
  assert.deepEqual(agentsOf(diff({ 'a/src/main/A.kt': ['runCatching {}'] }), config), ['code-reviewer', 'silent-failure-hunter'])
  assert.deepEqual(agentsOf(diff({}), config), [])
})

test('should match route paths relative to the review root', () => {
  const config = reviewConfig({ routes: [{ agent: 'ui-reviewer', why: 'ui', paths: ['ui/**'] }] })
  const input = diff({}, ['app/ui/Screen.kt'])
  assert.deepEqual(routeReview({ ...config, root: 'app' }, input, ROOT).agents.map((a) => a.agent), ['ui-reviewer'])
  assert.deepEqual(routeReview(config, input, ROOT).agents.map((a) => a.agent), [])
})

test('should format text output as agent|why lines', () => {
  const routing = routeReview(CONFIG, diff({ 'a/src/main/A.kt': ['runCatching {}', 'import io.x.Y'] }), ROOT)
  assert.equal(
    formatRouting(routing, 'text'),
    'architecture-conformance-reviewer|third-party imports added in production source\n' +
      'silent-failure-hunter|error-handling constructs added/changed\n',
  )
})

// --- #264: per-route skip policy ---------------------------------------------

const UI_ROUTE = { agent: 'design-conformance-reviewer', why: 'UI sources changed', paths: ['ui/**'] }
const skipConfig = (...routes: ReviewRoute[]) => reviewConfig({ routes })

test('should carry no skip policy or triggers for a route without one, or with skip: reason', () => {
  for (const route of [UI_ROUTE, { ...UI_ROUTE, skip: 'reason' as const }]) {
    const routing = routeReview(skipConfig(route), diff({}, ['ui/Screen.kt']), ROOT)
    assert.deepEqual(routing.agents, [{ agent: 'design-conformance-reviewer', why: ['UI sources changed'] }])
  }
})

test('should carry a route\'s skip policy and the files that fired it', () => {
  const never = routeReview(skipConfig({ ...UI_ROUTE, skip: 'never' }), diff({}, ['ui/Screen.kt', 'src/A.kt']), ROOT)
  assert.deepEqual(never.agents, [
    { agent: 'design-conformance-reviewer', why: ['UI sources changed'], skip: 'never', skipWhy: ['UI sources changed'], triggers: ['ui/Screen.kt'] },
  ])
  const keys = routeReview(skipConfig({ ...UI_ROUTE, skip: ['no-visual-change'] }), diff({}, ['ui/Screen.kt']), ROOT)
  assert.deepEqual(keys.agents[0]?.skip, ['no-visual-change'])
})

test('should name the file, never the line text, that an added line fired a policy route in', () => {
  const route = { agent: 'security-auditor', why: 'secrets', added: /apiKey/, skip: 'never' as const }
  const input = diff({ 'a/src/main/A.kt': ['val x = 1', '  val apiKey = "sk-live-123"'], 'a/src/main/B.kt': ['apiKey()'] })
  const routing = routeReview(skipConfig(route), input, ROOT)
  assert.deepEqual(routing.agents[0]?.triggers, ['a/src/main/A.kt (an added line)', 'a/src/main/B.kt (an added line)'])
  assert.doesNotMatch(JSON.stringify(routing), /sk-live/)
})

test('should keep the reasons of policy routes apart from the reviewer\'s other reasons', () => {
  const config = reviewConfig({
    routes: [
      { agent: 'agent-skills:design-conformance-reviewer', why: 'UI sources changed', paths: ['ui/**'], skip: ['no-visual-change'] },
      { agent: 'design-conformance-reviewer', why: 'theme touched', paths: ['theme/**'] },
    ],
    always: ['design-conformance-reviewer'],
  })
  const obligation = { glob: '!ui/**', id: 'thin-ui', reviewWith: 'design-conformance-reviewer', check: 'renders only', reason: 'r' }
  const routing = routeReview(config, diff({}, ['ui/Screen.kt', 'theme/Colors.kt']), ROOT, [obligation])
  assert.deepEqual(routing.agents, [
    {
      agent: 'agent-skills:design-conformance-reviewer',
      why: ['UI sources changed', 'theme touched', 'obligation thin-ui: renders only', 'runs on every change'],
      skip: ['no-visual-change'],
      skipWhy: ['UI sources changed'],
      triggers: ['ui/Screen.kt'],
    },
  ])
})

test('should combine the policies of every route that selects one reviewer, strictest first', () => {
  const ui = diff({}, ['ui/Screen.kt'])
  const both = (a: ReviewRoute[], b: ReviewRoute[]) =>
    routeReview(skipConfig(...a, ...b), ui, ROOT).agents[0]?.skip
  const list = (skip: string[]) => [{ ...UI_ROUTE, skip }]
  const plain = [{ ...UI_ROUTE, why: 'other' }]
  // never wins over a list and over reason
  assert.equal(both([{ ...UI_ROUTE, skip: 'never' }], list(['no-visual-change'])), 'never')
  assert.equal(both(list(['no-visual-change']), [{ ...UI_ROUTE, skip: 'never' }]), 'never')
  // reason adds no constraint
  assert.deepEqual(both(plain, list(['no-visual-change'])), ['no-visual-change'])
  // two lists: a reason must satisfy both, so only shared keys remain
  assert.deepEqual(both(list(['no-visual-change', 'no-design-source']), list(['no-design-source', 'copy-only'])), ['no-design-source'])
  // two lists sharing no key: nothing is accepted, only a run
  assert.deepEqual(both(list(['no-visual-change']), list(['copy-only'])), [])
})

test('should leave always and fallback agents at the default policy', () => {
  const config = reviewConfig({ routes: [{ ...UI_ROUTE, skip: 'never' }], always: ['code-reviewer'] })
  const routing = routeReview(config, diff({}, ['ui/Screen.kt']), ROOT)
  assert.deepEqual(routing.agents.find((a) => a.agent === 'code-reviewer'), { agent: 'code-reviewer', why: ['runs on every change'] })
})

test('should show a skip policy as a third text field, and only when there is one', () => {
  const routes = [
    { ...UI_ROUTE, skip: ['no-visual-change', 'no-design-source'] },
    { agent: 'code-reviewer', why: 'source', paths: ['ui/**'] },
    { agent: 'security-auditor', why: 'auth', paths: ['ui/**'], skip: 'never' as const },
  ]
  assert.equal(
    formatRouting(routeReview(skipConfig(...routes), diff({}, ['ui/Screen.kt']), ROOT), 'text'),
    'code-reviewer|source\n' +
      'design-conformance-reviewer|UI sources changed|skip: no-visual-change, no-design-source\n' +
      'security-auditor|auth|skip: never\n',
  )
  const clash = skipConfig({ ...UI_ROUTE, skip: ['a-key'] }, { ...UI_ROUTE, why: 'other', skip: ['b-key'] })
  assert.equal(
    formatRouting(routeReview(clash, diff({}, ['ui/Screen.kt']), ROOT), 'text'),
    'design-conformance-reviewer|UI sources changed; other|skip: never (its routes share no skip key)\n',
  )
})

const badSkips: [string, unknown, RegExp][] = [
  ['an unknown word', 'sometimes', /skip must be 'reason', 'never' or a list of kebab-case keys/],
  ['an empty list', [], /an empty list would refuse every skip; write skip: 'never'/],
  ['a key that is not kebab-case', ['No_Visual'], /skip key "No_Visual" is not kebab-case/],
  ['a key that is not a string', [7], /skip key 7 is not kebab-case/],
  ['a list with a key twice', ['no-visual-change', 'copy-only', 'no-visual-change'], /skip key "no-visual-change" is listed twice/],
]
for (const [label, skip, expected] of badSkips) {
  test(`should refuse a route whose skip is ${label}, naming the agent`, () => {
    const config = skipConfig({ ...UI_ROUTE, skip: skip as never })
    assert.throws(() => routeReview(config, diff({}, ['ui/Screen.kt']), ROOT), (error: Error) => {
      assert.match(error.message, /^Invalid review route for design-conformance-reviewer: /)
      assert.match(error.message, expected)
      return true
    })
    assert.throws(() => validateReviewConfig(config), expected)
  })
}

// Issue #287: probity-review-route prints `agent|why`, one line per agent,
// so a `|`, a line break or another control character in a printed field
// would corrupt that output. An agent name with one can never match a
// record, so the config is refused when it loads.
const badAgent: [string, ReviewConfig, RegExp][] = [
  ['a route agent with a |', reviewConfig({ routes: [{ ...UI_ROUTE, agent: 'design|reviewer' }] }),
    /^Error: Invalid review route for "design\|reviewer": agent holds a \|, a line break or another control character/],
  ['an always agent with a newline', reviewConfig({ always: ['code-reviewer\nsecurity-auditor'] }),
    /^Error: Invalid review config: always agent "code-reviewer\\nsecurity-auditor" holds a \|, a line break or another control character/],
  ['a fallback agent with a |', reviewConfig({ fallback: ['code|reviewer'] }),
    /^Error: Invalid review config: fallback agent "code\|reviewer" holds a \|, a line break or another control character/],
  ['an always agent with a tab', reviewConfig({ always: ['code-reviewer\t'] }),
    /^Error: Invalid review config: always agent "code-reviewer\\t" holds a \|, a line break or another control character/],
]
for (const [label, config, expected] of badAgent) {
  test(`should refuse ${label}, since it would break the agent|why text output`, () => {
    assert.throws(() => validateReviewConfig(config), expected)
    assert.throws(() => routeReview(config, diff({}, ['ui/Screen.kt']), ROOT), expected)
  })
}

test("should refuse a requireFindingDispositions value other than true, false or 'unfixed', instead of reading a typo as the full check", () => {
  const typo = { record: { requireFindingDispositions: 'unfix' } } as unknown as ReviewConfig
  assert.throws(() => validateReviewConfig(typo), /^Error: Invalid review config: record\.requireFindingDispositions must be true, false or 'unfixed', not "unfix"/)
  validateReviewConfig(reviewConfig({ record: { requireFindingDispositions: 'unfixed' } }))
})

// A route's why is display text: the config loads and the merge gate
// routes as before; only the commands that print it as text refuse it.
const badWhy: [string, string, RegExp][] = [
  ['a |', 'UI | design', /why "UI \| design" holds a \|/],
  ['a newline', 'UI\nchanged', /why "UI\\nchanged" holds a \|/],
  ['a carriage return', 'UI\rchanged', /why "UI\\rchanged" holds a \|/],
  ['a vertical tab', 'UI\vchanged', /why "UI\\u000bchanged" holds a \|/],
  ['an escape', 'UI\x1b[2Kchanged', /why "UI\\u001b\[2Kchanged" holds a \|/],
  ['a next-line (U+0085)', 'UI\u0085changed', /why "UI\\u0085changed" holds a \|/],
  ['a line separator (U+2028)', 'UI\u2028changed', /why "UI\\u2028changed" holds a \|/],
  ['a paragraph separator (U+2029)', 'UI\u2029changed', /why "UI\\u2029changed" holds a \|/],
]
for (const [label, why, expected] of badWhy) {
  test(`should load and route a why with ${label}, and name it as unprintable`, () => {
    const config = reviewConfig({ routes: [{ ...UI_ROUTE, why }] })
    validateReviewConfig(config)
    assert.deepEqual(routeReview(config, diff({}, ['ui/Screen.kt']), ROOT).agents.map((a) => a.agent), [UI_ROUTE.agent])
    const [problem, ...rest] = textOutputProblems(config)
    assert.deepEqual(rest, [])
    assert.match(problem!, /^Invalid review route for design-conformance-reviewer: /)
    assert.match(problem!, expected)
  })
}

test('should name an obligation whose check cannot be printed, and pass a printable config', () => {
  const obligation = { id: 'thin-rendering', check: 'renders | only' }
  assert.deepEqual(textOutputProblems(reviewConfig({ routes: [UI_ROUTE] }), [obligation]), [
    'Invalid review obligation "thin-rendering": check "renders | only" holds a |, a line break or another control character, ' +
      'which would break the agent|why lines probity-review-route prints',
  ])
  assert.deepEqual(textOutputProblems(reviewConfig({ routes: [UI_ROUTE] }), [{ id: 'ok', check: 'renders only' }]), [])
})

test('should accept a why with ; and : in it, which the text output can carry', () => {
  validateReviewConfig(reviewConfig({ routes: [{ ...UI_ROUTE, why: 'UI changed: check it; then the theme' }] }))
})

// --- collecting the diff from git -------------------------------------------

function repo(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'review-router-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  const write = (file: string, content: string | Buffer) => {
    mkdirSync(join(dir, dirname(file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  write('README.md', 'x\n')
  write('a/src/main/A.kt', 'val keep = 1\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  return { dir, git, write }
}

test('should collect added lines, not diff headers, from committed, staged and unstaged changes', (t) => {
  const { dir, git, write } = repo(t)
  const base = git('rev-parse', 'HEAD')
  write('a/src/main/RetryPolicy.kt', 'val x = 1\n')
  git('add', '.')
  git('commit', '-q', '-m', 'add')
  write('a/src/main/A.kt', 'val keep = 1\nval staged = 2\n')
  git('add', 'a/src/main/A.kt')
  write('a/src/main/A.kt', 'val keep = 1\nval staged = 2\nval unstaged = 3\n')
  const input = collectDiff(dir, { base })
  assert.deepEqual(input.files.sort(), ['a/src/main/A.kt', 'a/src/main/RetryPolicy.kt'])
  assert.deepEqual(input.added['a/src/main/RetryPolicy.kt'], ['val x = 1'])
  assert.ok(input.added['a/src/main/A.kt']!.includes('val unstaged = 3'))
  assert.ok(!Object.values(input.added).flat().some((line) => line.includes('RetryPolicy')), 'header leaked')
})

test('should read untracked text files in full and skip untracked binaries', (t) => {
  const { dir, git, write } = repo(t)
  write('a/src/main/New.kt', 'val a = runCatching { 1 }\n')
  write('ui/goldens/x.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
  write('ignored/out.kt', 'x\n')
  write('.gitignore', 'ignored/\n')
  const input = collectDiff(dir, { base: git('rev-parse', 'HEAD') })
  assert.deepEqual(input.added['a/src/main/New.kt'], ['val a = runCatching { 1 }'])
  assert.ok(input.binary.includes('ui/goldens/x.png'))
  assert.ok(!input.files.includes('ignored/out.kt'))
})

test('should leave untracked files out when includeUntracked is false', (t) => {
  const { dir, git, write } = repo(t)
  write('a/src/main/New.kt', 'x\n')
  assert.deepEqual(collectDiff(dir, { base: git('rev-parse', 'HEAD'), includeUntracked: false }).files, [])
})

test('should mark tracked binary changes as binary', (t) => {
  const { dir, git, write } = repo(t)
  const base = git('rev-parse', 'HEAD')
  write('ui/goldens/y.png', Buffer.from([0x89, 0, 0, 1]))
  git('add', '.')
  git('commit', '-q', '-m', 'golden')
  assert.ok(collectDiff(dir, { base }).binary.includes('ui/goldens/y.png'))
})

test('should collect a committed range only, between two commits', (t) => {
  const { dir, git, write } = repo(t)
  const from = git('rev-parse', 'HEAD')
  write('a/src/main/B.kt', 'val b = getOrNull()\n')
  git('add', '.')
  git('commit', '-q', '-m', 'b')
  const to = git('rev-parse', 'HEAD')
  write('a/src/main/C.kt', 'untracked\n')
  const input = collectDiff(dir, { base: from, head: to })
  assert.deepEqual(input.files, ['a/src/main/B.kt'])
  assert.deepEqual(input.added['a/src/main/B.kt'], ['val b = getOrNull()'])
})

test('should list the changed files a device check covers, by globs relative to root and outside ignore (#262)', () => {
  const config = reviewConfig({ root: 'app', ignore: ['calling/gen/**'], record: { deviceCheck: { paths: ['calling/**', '!calling/**/*.md'] } } })
  const input = diff({}, ['app/calling/Audio.kt', 'app/calling/notes.md', 'app/calling/gen/Api.kt', 'calling/Other.kt'])
  assert.deepEqual(routeReview(config, input, ROOT).deviceCheck, { files: ['app/calling/Audio.kt'] })
  assert.equal(routeReview(config, diff({}, ['app/ui/Screen.kt']), ROOT).deviceCheck, undefined)
})

test('should reject a deviceCheck that could never apply, or whose skip policy is malformed (#262)', () => {
  const validate = (deviceCheck: unknown) => () => validateReviewConfig({ record: { deviceCheck } } as ReviewConfig)
  for (const paths of [undefined, [], 'calling/**', ['calling/**', ''], ['!calling/**']]) {
    assert.throws(validate({ paths }), /Invalid review config: record\.deviceCheck\.paths/, JSON.stringify(paths))
  }
  assert.throws(validate(null), /Invalid review config: record\.deviceCheck\.paths/)
  for (const skip of ['sometimes', [], ['No Device'], ['a', 'a']]) {
    assert.throws(validate({ paths: ['calling/**'], skip }), /Invalid review config: record\.deviceCheck: .*skip/, JSON.stringify(skip))
  }
  for (const skip of [undefined, 'reason', 'never', ['no-device-behaviour']]) {
    assert.doesNotThrow(validate({ paths: ['calling/**', '!calling/**/*.md'], skip }))
  }
})

// --- #181 part 2: obligations a diff incurs ---------------------------------

const THIN = {
  glob: '!ui/web/src/commonMain/**/*Screen.kt',
  id: 'thin-rendering',
  reviewWith: 'agent-skills:code-reviewer',
  check: 'no branching on domain state',
  reason: 'screens are thin rendering; logic is unit-tested in the view model',
}

test('should list an obligation the diff incurs, with its files, and route its reviewer', () => {
  const input = diff({ 'ui/web/src/commonMain/notes/NotesScreen.kt': ['Text(state.title)'] })
  const routing = routeReview(CONFIG, input, ROOT, [THIN])
  assert.deepEqual(routing.obligations, [
    { id: 'thin-rendering', reviewWith: 'agent-skills:code-reviewer', check: 'no branching on domain state', reason: THIN.reason, files: ['ui/web/src/commonMain/notes/NotesScreen.kt'] },
  ])
  assert.deepEqual(
    routing.agents.find((a) => a.agent === 'code-reviewer'),
    { agent: 'code-reviewer', why: ['no specific trigger; default pass for source changes', 'obligation thin-rendering: no branching on domain state'] },
  )
})

test('should not let an obligation suppress the fallback, nor duplicate its reviewer', () => {
  const input = diff({ 'ui/web/src/commonMain/notes/NotesScreen.kt': ['Text(state.title)'] })
  const agents = routeReview(CONFIG, input, ROOT, [THIN]).agents.map((a) => a.agent)
  // fallback code-reviewer and the obligation's agent-skills:code-reviewer are one persona
  assert.deepEqual(agents, ['code-reviewer', 'silent-failure-hunter'])
})

test('should incur nothing when no changed file matches the exemption', () => {
  const routing = routeReview(CONFIG, diff({ 'ui/web/src/commonMain/notes/NotesViewModel.kt': ['val x = 1'] }), ROOT, [THIN])
  assert.deepEqual(routing.obligations, [])
})

test('should print obligations in text output as extra agent lines', () => {
  const routing = routeReview(reviewConfig({}), diff({ 'ui/web/src/commonMain/A/AScreen.kt': ['x'] }), ROOT, [THIN])
  assert.equal(formatRouting(routing, 'text'), 'agent-skills:code-reviewer|obligation thin-rendering: no branching on domain state\n')
})
