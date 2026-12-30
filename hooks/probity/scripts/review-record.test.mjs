// Issue #178: the CI backstop. Checks the review record on merges that
// the PreToolUse gate never saw (UI merges, squashes, a human at a shell).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'review-record.ts')
const TSX = join(HERE, '..', 'node_modules', '.bin', 'tsx')

const CONFIG = `
export const review = { mainBranch: 'main', record: { enforceForPaths: /^src\\// } }
export default { rules: [] }
`
const RECORD = 'Reviewed-by-agent: code-reviewer (ran, 0 findings)'

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-record-ci-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'probity.config.mjs'), CONFIG)
  writeFileSync(join(dir, 'README.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  const base = git('rev-parse', 'HEAD')
  const merge = (branch, file, message) => {
    git('switch', '-q', '-c', branch)
    mkdirSync(join(dir, dirname(file)), { recursive: true })
    writeFileSync(join(dir, file), `${branch}\n`)
    git('add', '.')
    git('commit', '-q', '-m', `work on ${branch}`)
    git('switch', '-q', 'main')
    git('merge', '-q', '--no-ff', branch, '-m', message)
  }
  return { dir, git, base, merge }
}

function check(dir, range, extra = []) {
  const res = spawnSync(
    TSX,
    [SCRIPT, '--range', range, '--root', dir, '--config', join(dir, 'probity.config.mjs'), ...extra],
    { encoding: 'utf8' },
  )
  return { status: res.status, out: (res.stdout ?? '') + (res.stderr ?? '') }
}

test('should pass when every enforced merge in the range carries a valid record', (t) => {
  const { dir, base, merge } = repo(t)
  merge('a', 'src/a.kt', `Merge a\n\n${RECORD}`)
  const { status, out } = check(dir, `${base}..HEAD`)
  assert.equal(status, 0, out)
})

test('should fail and name the merge that lacks a record', (t) => {
  const { dir, base, merge, git } = repo(t)
  merge('a', 'src/a.kt', `Merge a\n\n${RECORD}`)
  merge('b', 'src/b.kt', 'Merge b')
  const { status, out } = check(dir, `${base}..HEAD`)
  assert.equal(status, 1, out)
  assert.match(out, new RegExp(git('rev-parse', '--short', 'HEAD')))
  assert.match(out, /Merge b/)
  assert.match(out, /no Reviewed-by-agent/)
})

test('should skip merges that touch no enforced path', (t) => {
  const { dir, base, merge } = repo(t)
  merge('docs', 'docs/x.md', 'Merge docs')
  assert.equal(check(dir, `${base}..HEAD`).status, 0)
})

test('should check a merge whose enforced file has a non-ASCII name or moves out of the enforced path (#385)', (t) => {
  const { dir, base, merge, git } = repo(t)
  merge('accent', 'src/évil.kt', 'Merge accent')
  assert.equal(check(dir, `${base}..HEAD`).status, 1)
  const before = git('rev-parse', 'HEAD')
  git('switch', '-q', '-c', 'move')
  git('mv', 'src/évil.kt', 'moved.kt')
  git('commit', '-q', '-m', 'move')
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', 'move', '-m', 'Merge move')
  assert.equal(check(dir, `${before}..HEAD`).status, 1)
})

test('should check a merge whose submodule change git config hides (#385)', (t) => {
  const { dir, base, git } = repo(t)
  git('switch', '-q', '-c', 'bump')
  git('update-index', '--add', '--cacheinfo', `160000,${base},src/sub`)
  git('commit', '-q', '-m', 'bump')
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', 'bump', '-m', 'Merge bump')
  git('config', 'diff.ignoreSubmodules', 'all')
  assert.equal(check(dir, `${base}..HEAD`).status, 1)
})

test('should ignore merges before the range base, so adoption can start clean', (t) => {
  const { dir, merge, git } = repo(t)
  merge('old', 'src/old.kt', 'Merge old without record')
  const adopted = git('rev-parse', 'HEAD')
  merge('new', 'src/new.kt', `Merge new\n\n${RECORD}`)
  assert.equal(check(dir, `${adopted}..HEAD`).status, 0)
})

test('should check direct first-parent commits too with --all-first-parent', (t) => {
  const { dir, base, git } = repo(t)
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/sq.kt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'Squashed feature')
  assert.equal(check(dir, `${base}..HEAD`).status, 0)
  assert.equal(check(dir, `${base}..HEAD`, ['--all-first-parent']).status, 1)
})

test('should exit 2 when the config has no review export', (t) => {
  const { dir, base } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), 'export default { rules: [] }\n')
  const { status, out } = check(dir, `${base}..HEAD`)
  assert.equal(status, 2, out)
  assert.match(out, /export const review/)
})

// --- #181: routed checks on the pushed range only ------------------------------

const ROUTED_CONFIG = `
export const review = {
  record: { enforceForPaths: /^src\\//, requireRoutedAgents: true },
  routes: [{ agent: 'agent-skills:security-auditor', why: 'secrets', added: /password/i }],
}
export default { rules: [] }
`

test('should check routed agents only on --routed-range, presence on --range', (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), ROUTED_CONFIG)
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  merge('old', 'src/old.kt', `Merge old\n\n${RECORD}`) // touches no secret: fine
  const before = git('rev-parse', 'HEAD')
  merge('password-reset', 'src/pw.kt', `Merge password-reset\n\n${RECORD}`) // content routes security-auditor; record omits it
  const routed = check(dir, `${base}..HEAD`, ['--routed-range', `${before}..HEAD`])
  assert.equal(routed.status, 1, routed.out)
  assert.match(routed.out, /security-auditor/)
  assert.match(routed.out, /Merge password-reset/)
  // Without --routed-range, only presence and format are judged.
  assert.equal(check(dir, `${base}..HEAD`).status, 0)
})

test('should skip routed checks for an all-zero before (new branch push)', (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), ROUTED_CONFIG)
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  merge('password-reset', 'src/pw.kt', `Merge password-reset\n\n${RECORD}`)
  const res = check(dir, `${base}..HEAD`, ['--routed-range', `${'0'.repeat(40)}..HEAD`])
  assert.equal(res.status, 0, res.out)
  assert.match(res.out, /skipp/i)
})

// #264: requireRoutedAgents defaults to on for a config that routes anything.
function routedRepo(t, config) {
  const r = repo(t)
  writeFileSync(join(r.dir, 'probity.config.mjs'), config)
  r.git('add', '.')
  r.git('commit', '-q', '--allow-empty', '-m', 'config')
  const before = r.git('rev-parse', 'HEAD')
  r.merge('password-reset', 'src/pw.kt', `Merge password-reset\n\n${RECORD}`) // routes security-auditor; record omits it
  return { ...r, routed: () => check(r.dir, `${r.base}..HEAD`, ['--routed-range', `${before}..HEAD`]) }
}

test('should check routed agents on --routed-range by default when the config has routes', (t) => {
  const { dir, base, routed } = routedRepo(t, ROUTED_CONFIG.replace(', requireRoutedAgents: true', ''))
  const res = routed()
  assert.equal(res.status, 1, res.out)
  assert.match(res.out, /security-auditor/)
  // Without --routed-range, only presence and format are judged, as before.
  assert.equal(check(dir, `${base}..HEAD`).status, 0)
})

test('should skip routed checks on --routed-range when requireRoutedAgents is false, or unset with nothing routed', (t) => {
  const off = routedRepo(t, ROUTED_CONFIG.replace('requireRoutedAgents: true', 'requireRoutedAgents: false')).routed()
  assert.equal(off.status, 0, off.out)
  assert.match(off.out, /routed checks skipped/)
  const unrouted = routedRepo(t, CONFIG).routed()
  assert.equal(unrouted.status, 0, unrouted.out)
  assert.match(unrouted.out, /routed checks skipped/)
})

test('should check routed agents on --routed-range by default for a fallback-only or always-only config', (t) => {
  for (const key of ['fallback', 'always']) {
    const config = `
export const review = { record: { enforceForPaths: /^src\\// }, ${key}: ['agent-skills:security-auditor'] }
export default { rules: [] }
`
    const res = routedRepo(t, config).routed()
    assert.equal(res.status, 1, `${key}: ${res.out}`)
    assert.match(res.out, /security-auditor/, key)
  }
})

test('should check an obligation\'s reviewer as a routed agent when requireRoutedAgents is true and there are no routes', (t) => {
  const config = `
import { reviewedBlock } from '${join(HERE, '..', 'rules', 'review-obligations.ts')}'
export const review = { record: { enforceForPaths: /^src\\//, requireRoutedAgents: true } }
export default { rules: [reviewedBlock({ files: ['src/**', { glob: '!src/pw.kt', id: 'thin-rendering', reviewWith: 'agent-skills:security-auditor', check: 'renders only', reason: 'thin' }], rules: [] })] }
`
  const res = routedRepo(t, config).routed()
  assert.equal(res.status, 1, res.out)
  assert.match(res.out, /security-auditor/)
})

test('should report a commit it cannot route as one readable problem, and fail', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-record-ci-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'probity.config.mjs'), `
export const review = { routes: [{ agent: 'agent-skills:security-auditor', why: 'secrets', added: /password/ }] }
export default { rules: [] }
`)
  git('add', '.')
  git('commit', '-q', '-m', `init\n\n${RECORD}`) // a root commit: it has no parent to diff against
  const res = check(dir, 'HEAD', ['--routed-range', 'HEAD', '--all-first-parent'])
  assert.equal(res.status, 1, res.out)
  assert.match(res.out, /init\n  - could not route this commit, so its record can't be checked \(.+\)/)
  assert.doesNotMatch(res.out, /\n\s+at /)
})

test('should check obligations on --routed-range when requireObligations is on', (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), `
import { reviewedBlock } from '${join(HERE, '..', 'rules', 'review-obligations.ts')}'
export const review = { record: { enforceForPaths: /^src\\//, requireObligations: true } }
export default { rules: [reviewedBlock({ files: ['src/**', { glob: '!src/ui/**', id: 'thin-rendering', reviewWith: 'code-reviewer', check: 'renders only', reason: 'thin' }], rules: [] })] }
`)
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  const before = git('rev-parse', 'HEAD')
  merge('screen', 'src/ui/Screen.kt', `Merge screen\n\n${RECORD}`)
  const missing = check(dir, `${base}..HEAD`, ['--routed-range', `${before}..HEAD`])
  assert.equal(missing.status, 1, missing.out)
  assert.match(missing.out, /thin-rendering/)
  merge('screen2', 'src/ui/Screen2.kt', `Merge screen2\n\n${RECORD}\nReview-obligation: thin-rendering (addressed by code-reviewer)`)
  const last = git('rev-parse', 'HEAD~1')
  assert.equal(check(dir, `${base}..HEAD`, ['--routed-range', `${last}..HEAD`]).status, 0)
})

// --- #264: a route's skip policy, judged on --routed-range only ----------------

const SKIP_CONFIG = `
export const review = {
  record: { enforceForPaths: /^src\\//, requireRoutedAgents: true },
  routes: [{ agent: 'agent-skills:design-conformance-reviewer', why: 'UI sources changed', paths: ['src/ui/**'], skip: ['no-visual-change'] }],
}
export default { rules: [] }
`
const DESIGN_SKIPPED = (reason) => `${RECORD}\nReviewed-by-agent: agent-skills:design-conformance-reviewer (skipped: ${reason})`

test('should refuse a skip its route\'s keys do not accept, inside --routed-range only', (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), SKIP_CONFIG)
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  const before = git('rev-parse', 'HEAD')
  merge('screen', 'src/ui/Screen.kt', `Merge screen\n\n${DESIGN_SKIPPED('looked fine')}`)
  const routed = check(dir, `${base}..HEAD`, ['--routed-range', `${before}..HEAD`])
  assert.equal(routed.status, 1, routed.out)
  assert.match(routed.out, /Merge screen/)
  assert.match(routed.out, /`design-conformance-reviewer` is recorded as \(skipped: looked fine\), but the route with a skip policy that selected it \(UI sources changed\) fired on src\/ui\/Screen\.kt and accepts a skip only as/)
  // Outside --routed-range only presence and format are judged.
  assert.equal(check(dir, `${base}..HEAD`).status, 0)
  merge('copy', 'src/ui/Copy.kt', `Merge copy\n\n${DESIGN_SKIPPED('no-visual-change: strings moved to resources')}`)
  const last = git('rev-parse', 'HEAD~1')
  const keyed = check(dir, `${last}..HEAD`, ['--routed-range', `${last}..HEAD`])
  assert.equal(keyed.status, 0, keyed.out)
})

test('should exit 2 on a malformed skip policy, naming the route', (t) => {
  const { dir, base } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), SKIP_CONFIG.replace("['no-visual-change']", "'sometimes'"))
  const { status, out } = check(dir, `${base}..HEAD`)
  assert.equal(status, 2, out)
  assert.match(out, /Invalid review route for agent-skills:design-conformance-reviewer: skip must be/)
})

// --- #263: dispositions for unfixed findings -----------------------------------

const UNFIXED = 'Reviewed-by-agent: code-reviewer (ran, 2 findings: 1 required, 1 nit; 1 fixed)'
const DISPOSITIONS_CONFIG = `
export const review = { record: { enforceForPaths: /^src\\//, requireFindingDispositions: true } }
export default { rules: [] }
`

test('should accept an unfixed finding with no disposition by default', (t) => {
  const { dir, base, merge } = repo(t)
  merge('a', 'src/a.kt', `Merge a\n\n${UNFIXED}`)
  const { status, out } = check(dir, `${base}..HEAD`)
  assert.equal(status, 0, out)
})

test('should refuse an unfixed finding with no disposition when requireFindingDispositions is on', (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), DISPOSITIONS_CONFIG)
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  merge('a', 'src/a.kt', `Merge a\n\n${UNFIXED}`)
  const missing = check(dir, `${base}..HEAD`)
  assert.equal(missing.status, 1, missing.out)
  assert.match(missing.out, /Merge a/)
  assert.match(missing.out, /`code-reviewer` has 1 unfixed finding .* but 0 deferred or rejected Review-finding lines/)
  merge('b', 'src/b.kt', `Merge b\n\n${UNFIXED}\nReview-finding: code-reviewer nit rejected: house style allows it`)
  const last = git('rev-parse', 'HEAD~1')
  const complete = check(dir, `${last}..HEAD`)
  assert.equal(complete.status, 0, complete.out)
})

test("should check dispositions without asking for tallies when requireFindingDispositions is 'unfixed'", (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), DISPOSITIONS_CONFIG.replace('requireFindingDispositions: true', "requireFindingDispositions: 'unfixed'"))
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  const untallied = 'Reviewed-by-agent: code-reviewer (ran, 2 findings, 1 fixed)'
  merge('a', 'src/a.kt', `Merge a\n\n${untallied}`)
  const missing = check(dir, `${base}..HEAD`)
  assert.equal(missing.status, 1, missing.out)
  assert.match(missing.out, /`code-reviewer` has 1 unfixed finding .* but 0 deferred or rejected Review-finding lines/)
  assert.doesNotMatch(missing.out, /severity tallies/)
  merge('b', 'src/b.kt', `Merge b\n\n${untallied}\nReview-finding: code-reviewer nit deferred #7`)
  const last = git('rev-parse', 'HEAD~1')
  const complete = check(dir, `${last}..HEAD`)
  assert.equal(complete.status, 0, complete.out)
})

test('should require a Device-check line on a newly pushed merge that changes a deviceCheck path (#262)', (t) => {
  const { dir, base, merge, git } = repo(t)
  writeFileSync(join(dir, 'probity.config.mjs'), CONFIG.replace("record: {", "record: { deviceCheck: { paths: ['src/calling/**'] },"))
  git('add', '.')
  git('commit', '-q', '-m', 'config')
  merge('a', 'src/calling/a.kt', `Merge a\n\n${RECORD}`)
  const missing = check(dir, `${base}..HEAD`, ['--routed-range', `${base}..HEAD`])
  assert.equal(missing.status, 1, missing.out)
  assert.match(missing.out, /Merge a[\s\S]*src\/calling\/a\.kt.*no Device-check line/)
  // Merges made before the setting are not in --routed-range, so they still pass.
  const older = check(dir, `${base}..HEAD`)
  assert.equal(older.status, 0, older.out)
  const last = git('rev-parse', 'HEAD')
  merge('b', 'src/calling/b.kt', `Merge b\n\n${RECORD}\nDevice-check: ran (Pixel 8, call both ways)`)
  const recorded = check(dir, `${base}..HEAD`, ['--routed-range', `${last}..HEAD`])
  assert.equal(recorded.status, 0, recorded.out)
})

test('should refuse a --range that git would read as an option, and a --root with no directory', (t) => {
  const { dir } = repo(t)
  const option = check(dir, '-n1')
  assert.equal(option.status, 2, option.out)
  assert.match(option.out, /--range must be <base>\.\.<head>/)
  const res = spawnSync(TSX, [SCRIPT, '--range', 'HEAD~1..HEAD', '--root'], { encoding: 'utf8' })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /--root needs a directory/)
})
