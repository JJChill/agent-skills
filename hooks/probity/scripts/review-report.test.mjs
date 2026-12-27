// Issue #263: probity-review-report reads the review records of a
// first-parent range from git and prints the summary. The aggregation is
// tested in rules/review-report.test.mts; this covers the git walk and
// the command line.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'review-report.ts')
const TSX = join(HERE, '..', 'node_modules', '.bin', 'tsx')

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'README.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  const base = git('rev-parse', 'HEAD')
  const merge = (branch, message) => {
    git('switch', '-q', '-c', branch)
    writeFileSync(join(dir, `${branch}.txt`), `${branch}\n`)
    git('add', '.')
    git('commit', '-q', '-m', `work on ${branch}`)
    git('switch', '-q', 'main')
    git('merge', '-q', '--no-ff', branch, '-m', message)
  }
  return { dir, git, base, merge }
}

function report(dir, args = []) {
  const res = spawnSync(TSX, [SCRIPT, '--root', dir, ...args], { encoding: 'utf8' })
  return { status: res.status, out: res.stdout ?? '', err: res.stderr ?? '' }
}

function history(t) {
  const r = repo(t)
  r.merge('a', 'Merge a\n\nReviewed-by-agent: code-reviewer (ran, 3 findings: 1 required, 2 nit; 1 fixed)\nReview-finding: code-reviewer nit/naming deferred #7\nReview-finding: code-reviewer nit/naming rejected: house style')
  r.merge('b', 'Merge b')
  r.merge('c', 'Merge c\n\nReviewed-by-agent: code-reviewer (ran, lots)')
  r.merge('d', 'Merge d\n\nReviewed-by-agent: agent-skills:code-reviewer (ran, 2 findings, 2 fixed)\nReviewed-by-agent: security-auditor (skipped: no auth paths)')
  return r
}

test('should report the whole first-parent history of HEAD when no range is given', (t) => {
  const { dir } = history(t)
  const { status, out, err } = report(dir)
  assert.equal(status, 0, err)
  assert.match(out, /first-parent line, HEAD/)
  assert.match(out, /4 merges read: 2 with a review record, 1 without one, 1 malformed/)
  assert.match(out, /^code-reviewer\s+2\s+0\s+5\s+3\s+60\.0%\s+0 \(0\.0%\)$/m)
  assert.match(out, /^security-auditor\s+0\s+1\s+/m)
})

test('should report only the merges in --range', (t) => {
  const { dir, git, merge } = history(t)
  const before = git('rev-parse', 'HEAD')
  merge('e', 'Merge e\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)')
  const { status, out, err } = report(dir, ['--range', `${before}..HEAD`])
  assert.equal(status, 0, err)
  assert.match(out, /1 merge read: 1 with a review record, 0 without one, 0 malformed/)
  assert.match(out, /^code-reviewer\s+1\s+0\s+0\s+0\s+-\s+1 \(100\.0%\)$/m)
})

test('should read squashed commits too with --all-first-parent', (t) => {
  const { dir, git, base } = repo(t)
  writeFileSync(join(dir, 'sq.txt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'Squashed\n\nReviewed-by-agent: code-reviewer (ran, 1 finding, 1 fixed)')
  assert.match(report(dir, ['--range', `${base}..HEAD`]).out, /0 merges read/)
  assert.match(report(dir, ['--range', `${base}..HEAD`, '--all-first-parent']).out, /1 commit read: 1 with a review record/)
})

test('should print the documented JSON shape', (t) => {
  const { dir, git } = history(t)
  const { status, out, err } = report(dir, ['--format', 'json', '--min-class-count', '2'])
  assert.equal(status, 0, err)
  const json = JSON.parse(out)
  assert.deepEqual(Object.keys(json), [
    'version', 'range', 'shallow', 'commits', 'firstParentCommits', 'malformedCommits', 'malformedFindingLines', 'reviewers', 'total', 'minClassCount', 'classes', 'recurringClasses', 'padding', 'skipReasons',
  ])
  assert.deepEqual(json.skipReasons, [
    { agent: 'code-reviewer', listedRan: 2, listedSkipped: 0, top: [], otherSkips: 0 },
    { agent: 'security-auditor', listedRan: 0, listedSkipped: 1, top: [{ reason: 'no auth paths', count: 1 }], otherSkips: 0 },
  ])
  assert.equal(json.version, 1)
  assert.equal(json.range, null)
  assert.deepEqual(json.commits, { read: 4, withRecord: 2, withoutRecord: 1, malformed: 1 })
  assert.equal(json.firstParentCommits, null)
  assert.deepEqual(json.malformedCommits, [{ commit: git('rev-parse', 'HEAD~1'), subject: 'Merge c' }])
  assert.deepEqual(json.recurringClasses, ['naming'])
  assert.deepEqual(json.classes[0].deferredTo, ['#7'])
  assert.deepEqual(json.total.notFixed, { total: 2, deferred: 1, rejected: 1, fyi: 0, noDisposition: 0, extraLines: 0 })
  assert.deepEqual(json.total.bySeverity, { critical: 0, required: 1, optional: 0, nit: 2, fyi: 0, unrecorded: 2 })
})

test('should list a class as recurring only at --min-class-count', (t) => {
  const { dir } = history(t)
  assert.match(report(dir, ['--min-class-count', '2']).out, /Finding classes seen 2 or more times/)
  assert.match(report(dir).out, /No finding class was seen 3 or more times/)
})

const usageErrors = [
  ['an unknown argument', ['--since', 'x'], /Unknown argument: --since/],
  ['an unknown format', ['--format', 'csv'], /--format takes text or json/],
  ['a missing range', ['--range'], /--range needs <base>\.\.<head>/],
  ['a class count that is not a positive whole number', ['--min-class-count', '0'], /--min-class-count takes a whole number of 1 or more/],
  ['a range git cannot resolve', ['--range', 'nope..HEAD'], /git could not list the range nope\.\.HEAD/],
]
for (const [name, args, message] of usageErrors) {
  test(`should exit 2 with the usage line for ${name}`, (t) => {
    const { dir } = repo(t)
    const { status, err } = report(dir, args)
    assert.equal(status, 2)
    assert.match(err, message)
    assert.match(err, /Usage: probity-review-report/)
  })
}

// --- review follow-up ------------------------------------------------------------

test('should read commits whose messages hold the control characters a field split might use', (t) => {
  const { dir, merge } = repo(t)
  merge('a', 'Merge a\n\nbody with \x1e and \x1f in it\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)')
  merge('b', 'Merge b \x1f\x1e\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)')
  merge('c', 'Merge c\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)')
  const { status, out, err } = report(dir)
  assert.equal(status, 0, err)
  assert.match(out, /3 merges read: 3 with a review record, 0 without one, 0 malformed/)
})

test('should warn on stderr, in the text and in the JSON when the clone is shallow', (t) => {
  const { dir } = history(t)
  const clone = mkdtempSync(join(tmpdir(), 'review-report-shallow-'))
  t.after(() => rmSync(clone, { recursive: true, force: true }))
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${dir}`, clone])
  const text = report(clone)
  assert.equal(text.status, 0, text.err)
  assert.match(text.err, /shallow clone/)
  assert.match(text.out, /Warning: this is a shallow clone/)
  const shallowJson = JSON.parse(report(clone, ['--format', 'json']).out)
  assert.equal(shallowJson.shallow, true)
  // A depth-1 clone cuts the merge's parents, so it reads no merges; the
  // fix is full history, not --all-first-parent, so no squash-merge hint.
  assert.equal(shallowJson.commits.read, 0)
  assert.equal(shallowJson.firstParentCommits, null)
  assert.doesNotMatch(text.out + text.err, /--all-first-parent/)
  assert.equal(JSON.parse(report(dir, ['--format', 'json']).out).shallow, false)
  const cut = report(clone, ['--range', 'HEAD~3..HEAD'])
  assert.equal(cut.status, 2)
  assert.match(cut.err, /fetch-depth: 0/)
})

test('should pass on git\'s own message, without the fetch-depth hint, for other git errors', (t) => {
  const plain = mkdtempSync(join(tmpdir(), 'review-report-plain-'))
  t.after(() => rmSync(plain, { recursive: true, force: true }))
  const notRepo = report(plain)
  assert.equal(notRepo.status, 2)
  assert.match(notRepo.err, /not a git repository/i)
  execFileSync('git', ['init', '-q', plain])
  const empty = report(plain)
  assert.equal(empty.status, 2)
  assert.match(empty.err, /git could not list the range HEAD: .+/)
  const missing = report(join(plain, 'nowhere'))
  assert.equal(missing.status, 2)
  assert.match(missing.err, /--root .*nowhere does not exist/)
  const { dir } = repo(t)
  const zero = report(dir, ['--range', `${'0'.repeat(40)}..HEAD`])
  assert.equal(zero.status, 2)
  assert.match(zero.err, /git could not list the range 0+\.\.HEAD: .+/)
  for (const res of [notRepo, empty, missing, zero]) assert.doesNotMatch(res.err, /fetch-depth/)
})

test('should refuse a --range that git would read as an option, and a --root with no directory', (t) => {
  const { dir } = repo(t)
  const option = report(dir, ['--range', '-n1'])
  assert.equal(option.status, 2)
  assert.match(option.err, /--range needs <base>\.\.<head>/)
  const res = spawnSync(TSX, [SCRIPT, '--root'], { encoding: 'utf8' })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /--root needs a directory/)
})

// --- squash-merge hint (follow-up to #263) ----------------------------------------

function squashed(t) {
  const r = repo(t)
  for (const name of ['a', 'b']) {
    writeFileSync(join(r.dir, `${name}.txt`), `${name}\n`)
    r.git('add', '.')
    r.git('commit', '-q', '-m', `Squashed ${name}\n\nReviewed-by-agent: code-reviewer (ran, 1 finding, 1 fixed)`)
  }
  return r
}

const HINT = "Read no merge commits, but the branch's history has 2 commits. If pull requests here are squash-merged or rebase-merged, the review records are on those commits: rerun with --all-first-parent."

test('should hint at --all-first-parent, on stderr, in the text and in the JSON, when a squash-merged range has no merges', (t) => {
  const { dir, base } = squashed(t)
  const text = report(dir, ['--range', `${base}..HEAD`])
  assert.equal(text.status, 0, text.err)
  assert.match(text.out, /^0 merges read/m)
  assert.ok(text.out.split('\n').includes(HINT), text.out)
  assert.ok(text.err.split('\n').includes(`warning: ${HINT}`), text.err)
  const jsonRun = report(dir, ['--range', `${base}..HEAD`, '--format', 'json'])
  assert.ok(jsonRun.err.split('\n').includes(`warning: ${HINT}`), jsonRun.err)
  const json = JSON.parse(jsonRun.out)
  assert.equal(json.commits.read, 0)
  assert.equal(json.firstParentCommits, 2)
})

test('should read the squashed records with --all-first-parent, and give no hint', (t) => {
  const { dir, base } = squashed(t)
  const text = report(dir, ['--range', `${base}..HEAD`, '--all-first-parent'])
  assert.equal(text.status, 0, text.err)
  assert.match(text.out, /2 commits read: 2 with a review record/)
  assert.doesNotMatch(text.out + text.err, /Read no merge commits/)
  assert.equal(JSON.parse(report(dir, ['--range', `${base}..HEAD`, '--all-first-parent', '--format', 'json']).out).firstParentCommits, null)
})

test('should give no hint when merges were read or the range is empty', (t) => {
  const { dir } = history(t)
  const merged = report(dir)
  assert.equal(merged.status, 0, merged.err)
  assert.doesNotMatch(merged.out + merged.err, /Read no merge commits/)
  assert.equal(JSON.parse(report(dir, ['--format', 'json']).out).firstParentCommits, null)
  const empty = report(dir, ['--range', 'HEAD..HEAD'])
  assert.equal(empty.status, 0, empty.err)
  assert.match(empty.out, /^0 merges read/m)
  assert.doesNotMatch(empty.out + empty.err, /Read no merge commits/)
  assert.equal(JSON.parse(report(dir, ['--range', 'HEAD..HEAD', '--format', 'json']).out).firstParentCommits, 0)
  assert.equal(JSON.parse(report(dir, ['--range', 'HEAD..HEAD', '--all-first-parent', '--format', 'json']).out).firstParentCommits, null)
})
