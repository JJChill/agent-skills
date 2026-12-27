// Issue #263: a report over review records. The aggregation is a pure
// function over parsed records; the git walk is tested in
// scripts/review-report.test.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'

import { parseReviewRecord } from './review-record.js'
import { PADDING_MIN_RUNS, reviewReportText, summarizeReviewRecords, type ReportCommit } from './review-report.js'

let next = 0
const commit = (...lines: string[]): ReportCommit => {
  next++
  const message = lines.length === 0 ? `Merge ${next}` : `Merge ${next}\n\n${lines.join('\n')}`
  return { commit: `c${next}`, subject: `Merge ${next}`, record: parseReviewRecord(message) }
}

const HISTORY = [
  // tallies, a class on a fixed and a deferred finding, a plugin-prefixed name
  commit(
    'Reviewed-by-agent: agent-skills:code-reviewer (ran, 5 findings: 1 required, 3 optional, 1 nit; 3 fixed)',
    'Reviewed-by-agent: security-auditor (ran, 0 findings)',
    'Review-finding: code-reviewer required/missing-test fixed',
    'Review-finding: agent-skills:code-reviewer optional/error-handling deferred #412',
    'Review-finding: code-reviewer nit rejected: house style',
  ),
  // no tallies: severity and disposition not recorded
  commit('Reviewed-by-agent: code-reviewer (ran, 4 findings, 1 fixed)', 'Reviewed-by-agent: security-auditor (skipped: no auth paths)'),
  // FYI notes need no disposition
  commit('Reviewed-by-agent: code-reviewer (ran, 3 findings: 1 optional, 2 fyi)', 'Review-finding: code-reviewer optional/error-handling rejected: out of scope'),
  // no record at all
  commit(),
  // a malformed record
  commit('Reviewed-by-agent: code-reviewer (ran, lots of findings)'),
  // a malformed Review-finding line in a valid record
  commit('Reviewed-by-agent: code-reviewer (ran, 1 finding: 1 required)', 'Review-finding: code-reviewer required/Error deferred #9'),
]

test('should count commits with a record, without one, and malformed', () => {
  const report = summarizeReviewRecords(HISTORY)
  assert.deepEqual(report.commits, { read: 6, withRecord: 4, withoutRecord: 1, malformed: 1 })
  assert.deepEqual(report.malformedCommits, [{ commit: HISTORY[4]!.commit, subject: HISTORY[4]!.subject }])
  assert.equal(report.malformedFindingLines, 1)
})

test('should give runs, skips, findings, fix rate and clean runs per reviewer and in total', () => {
  const report = summarizeReviewRecords(HISTORY)
  const [codeReviewer, securityAuditor] = report.reviewers
  assert.equal(codeReviewer!.agent, 'code-reviewer')
  assert.deepEqual(
    [codeReviewer!.runs, codeReviewer!.skips, codeReviewer!.findings, codeReviewer!.fixed, codeReviewer!.cleanRuns],
    [4, 0, 13, 4, 0],
  )
  // 13 findings, 2 of them FYI notes, which are never fixed
  assert.equal(codeReviewer!.fixRate, 4 / 11)
  assert.equal(codeReviewer!.cleanRunShare, 0)
  assert.deepEqual(
    [securityAuditor!.agent, securityAuditor!.runs, securityAuditor!.skips, securityAuditor!.cleanRuns, securityAuditor!.fixRate],
    ['security-auditor', 1, 1, 1, null],
  )
  assert.equal(securityAuditor!.cleanRunShare, 1)
  assert.deepEqual([report.total.runs, report.total.skips, report.total.findings, report.total.fixed, report.total.cleanRuns], [5, 1, 13, 4, 1])
})

test('should count findings by severity, with a bucket for lines without tallies', () => {
  const { bySeverity } = summarizeReviewRecords(HISTORY).reviewers[0]!
  assert.deepEqual(bySeverity, { critical: 0, required: 2, optional: 4, nit: 1, fyi: 2, unrecorded: 4 })
})

test('should account for every finding not fixed, leaving the remainder as no disposition recorded', () => {
  const { notFixed } = summarizeReviewRecords(HISTORY).reviewers[0]!
  // 13 found, 4 fixed: 1 deferred, 2 rejected, 2 fyi; 3 + 1 (malformed line) left
  assert.deepEqual(notFixed, { total: 9, deferred: 1, rejected: 2, fyi: 2, noDisposition: 4, extraLines: 0 })
  assert.deepEqual(summarizeReviewRecords(HISTORY).total.notFixed, notFixed)
})

test('should count classes by reviewer, split by fixed and not fixed, most frequent first', () => {
  const { classes } = summarizeReviewRecords(HISTORY)
  assert.deepEqual(classes, [
    { class: 'error-handling', findings: 2, fixed: 0, notFixed: 2, byReviewer: { 'code-reviewer': { fixed: 0, notFixed: 2 } }, deferredTo: ['#412'] },
    { class: 'missing-test', findings: 1, fixed: 1, notFixed: 0, byReviewer: { 'code-reviewer': { fixed: 1, notFixed: 0 } }, deferredTo: [] },
  ])
})

test('should list as recurring only the classes at or above the threshold', () => {
  assert.deepEqual(summarizeReviewRecords(HISTORY, { minClassCount: 2 }).recurringClasses, ['error-handling'])
  assert.deepEqual(summarizeReviewRecords(HISTORY, { minClassCount: 3 }).recurringClasses, [])
  assert.deepEqual(summarizeReviewRecords(HISTORY, { minClassCount: 1 }).recurringClasses, ['error-handling', 'missing-test'])
})

const runs = (count: number, line: string) => Array.from({ length: count }, () => commit(line))

test(`should flag a reviewer with ${PADDING_MIN_RUNS} runs and none clean, and not one with fewer`, () => {
  const busy = summarizeReviewRecords(runs(PADDING_MIN_RUNS, 'Reviewed-by-agent: code-reviewer (ran, 1 finding, 1 fixed)'))
  assert.deepEqual(busy.padding, [{ agent: 'code-reviewer', runs: PADDING_MIN_RUNS }])
  const fewer = summarizeReviewRecords(runs(PADDING_MIN_RUNS - 1, 'Reviewed-by-agent: code-reviewer (ran, 1 finding, 1 fixed)'))
  assert.deepEqual(fewer.padding, [])
  const oneClean = summarizeReviewRecords([
    ...runs(PADDING_MIN_RUNS, 'Reviewed-by-agent: code-reviewer (ran, 1 finding, 1 fixed)'),
    commit('Reviewed-by-agent: code-reviewer (ran, 0 findings)'),
  ])
  assert.deepEqual(oneClean.padding, [])
})

test('should report an empty history with zeros and no rates', () => {
  const report = summarizeReviewRecords([])
  assert.deepEqual(report.commits, { read: 0, withRecord: 0, withoutRecord: 0, malformed: 0 })
  assert.equal(report.total.fixRate, null)
  assert.equal(report.total.cleanRunShare, null)
  assert.deepEqual(report.reviewers, [])
})

test('should carry the range, threshold and a format version for JSON readers', () => {
  const report = summarizeReviewRecords(HISTORY, { range: 'a..b', minClassCount: 5 })
  assert.equal(report.version, 1)
  assert.equal(report.range, 'a..b')
  assert.equal(report.minClassCount, 5)
  assert.equal(report.shallow, false)
  assert.equal(summarizeReviewRecords(HISTORY, { shallow: true }).shallow, true)
  assert.equal(summarizeReviewRecords(HISTORY).range, null)
  assert.equal(summarizeReviewRecords(HISTORY).minClassCount, 3)
})

// --- text ---------------------------------------------------------------------

test('should print the reviewer table aligned, with a total row', () => {
  const text = reviewReportText(summarizeReviewRecords(HISTORY, { range: 'a..b' }))
  assert.match(text, /first-parent line, a\.\.b/)
  assert.match(text, /4 with a review record, 1 without one, 1 malformed/)
  const header = text.split('\n').find((line) => line.startsWith('Reviewer'))!
  const row = text.split('\n').find((line) => line.startsWith('code-reviewer'))!
  const total = text.split('\n').find((line) => line.startsWith('total'))!
  assert.equal(row.length, header.length)
  assert.equal(total.length, header.length)
  assert.match(row, /\b4\s+0\s+13\s+4\s+36\.4%\s+0 \(0\.0%\)$/)
})

test('should make the findings with no disposition recorded obvious', () => {
  const text = reviewReportText(summarizeReviewRecords(HISTORY))
  assert.match(text, /4 of the 9 findings not fixed \(44\.4%\) have no recorded disposition/)
  assert.match(text, /1 Review-finding line was malformed/)
})

test('should head the recurring classes as candidates for a rule, and list the rest apart', () => {
  const text = reviewReportText(summarizeReviewRecords(HISTORY, { minClassCount: 2 }))
  assert.match(text, /Finding classes seen 2 or more times \(each may deserve a rule\)/)
  assert.match(text, /error-handling\s+2\s+0\s+2\s+code-reviewer 2\s+#412/)
  assert.match(text, /Other finding classes/)
  assert.match(text, /missing-test\s+1\s+1\s+0/)
})

test('should say how to record a class when none is recorded', () => {
  const text = reviewReportText(summarizeReviewRecords([commit('Reviewed-by-agent: code-reviewer (ran, 0 findings)')]))
  assert.match(text, /No finding classes recorded/)
})

test('should state the numbers for a reviewer with no clean run in one sentence', () => {
  const text = reviewReportText(summarizeReviewRecords(runs(PADDING_MIN_RUNS, 'Reviewed-by-agent: code-reviewer (ran, 2 findings, 1 fixed)')))
  assert.match(text, new RegExp(`code-reviewer ran ${PADDING_MIN_RUNS} times and reported at least one finding every time: no run recorded a clean change\\.`))
})

// --- skip reasons (#287) ---------------------------------------------------------

const SKIPS = [
  commit('Reviewed-by-agent: design-conformance-reviewer (skipped: no-visual-change)', 'Reviewed-by-agent: code-reviewer (ran, 0 findings)'),
  commit('Reviewed-by-agent: design-conformance-reviewer (skipped: No-Visual-Change )'),
  commit('Reviewed-by-agent: design-conformance-reviewer (skipped: no-design-source)'),
  commit('Reviewed-by-agent: design-conformance-reviewer (skipped: copy only)'),
  commit('Reviewed-by-agent: design-conformance-reviewer (skipped: docs only)'),
  commit('Reviewed-by-agent: design-conformance-reviewer (skipped: docs only)'),
  commit('Reviewed-by-agent: design-conformance-reviewer (ran, 1 finding, 1 fixed)'),
  commit(`Reviewed-by-agent: security-auditor (skipped: ${'a very long reason '.repeat(6).trim()})`),
]

test('should count each reviewer as listed ran and listed skipped, with its top three skip reasons grouped by trimmed lower-case text', () => {
  const { skipReasons } = summarizeReviewRecords(SKIPS)
  assert.deepEqual(skipReasons.map(({ agent, listedRan, listedSkipped }) => [agent, listedRan, listedSkipped]), [
    ['design-conformance-reviewer', 1, 6],
    ['code-reviewer', 1, 0],
    ['security-auditor', 0, 1],
  ])
  assert.deepEqual(skipReasons[0]!.top, [
    { reason: 'docs only', count: 2 },
    { reason: 'no-visual-change', count: 2 },
    { reason: 'copy only', count: 1 },
  ])
  assert.equal(skipReasons[0]!.otherSkips, 1)
  assert.deepEqual(skipReasons[1]!.top, [])
})

test('should print the skip reasons per reviewer, each cut to fit the table, and say what routed counts would need', () => {
  const text = reviewReportText(summarizeReviewRecords(SKIPS))
  assert.match(text, /Skips by reviewer, as listed in the records/)
  assert.match(text, /^design-conformance-reviewer\s+1\s+6\s+docs only \(2\); no-visual-change \(2\); copy only \(1\); 1 other$/m)
  const auditor = text.split('\n').find((line) => line.startsWith('security-auditor') && line.includes('a very long'))!
  assert.match(auditor, /a very long reason a very long reason a\u2026 \(1\)$/)
  assert.match(text, /^code-reviewer\s+1\s+0\s+-$/m)
  assert.match(text, /whether a reviewer was routed for a merge is not in its record/)
  assert.match(text, /probity-review-route/)
})

test('should keep the full skip reason in JSON, and give none for a history with no records', () => {
  const [reason] = summarizeReviewRecords(SKIPS).skipReasons[2]!.top
  assert.equal(reason!.reason, 'a very long reason '.repeat(6).trim())
  assert.deepEqual(summarizeReviewRecords([]).skipReasons, [])
})

test('should group skip reasons that differ only in runs of whitespace', () => {
  const { skipReasons } = summarizeReviewRecords([
    commit('Reviewed-by-agent: r-space (skipped: no visual change)'),
    commit('Reviewed-by-agent: r-space (skipped: no  visual \t change)'),
  ])
  assert.deepEqual(skipReasons[0]!.top, [{ reason: 'no visual change', count: 2 }])
})

// Issue #287: skip reasons come from commit messages, so a terminal escape
// in one must not reach the terminal through the text table.
test('should print control characters in a skip reason as a visible placeholder, and keep them raw in JSON', () => {
  const colour = '\x1b[31mred\x1b[0m'
  const link = '\x1b]8;;http://example.test\x07link\x1b]8;;\x07 \u009b2k'
  const report = summarizeReviewRecords([
    commit(`Reviewed-by-agent: r-esc (skipped: ${colour})`),
    commit(`Reviewed-by-agent: r-link (skipped: ${link})`),
  ])
  const text = reviewReportText(report)
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/)
  assert.match(text, /^r-esc\s+0\s+1\s+\uFFFD\[31mred\uFFFD\[0m \(1\)$/m)
  assert.match(text, /^r-link\s+0\s+1\s+\uFFFD\]8;;http:\/\/example\.test\uFFFDlink\uFFFD\]8;;\uFFFD \uFFFD2k \(1\)$/m)
  assert.deepEqual(report.skipReasons.map(({ top }) => top[0]!.reason), [colour, link])
})

// --- review follow-up ------------------------------------------------------------

const notFixedOf = (...lines: string[]) => summarizeReviewRecords([commit(...lines)]).reviewers[0]!.notFixed

test('should cap deferred and rejected lines at the findings left unfixed, and count the rest as extra lines', () => {
  const lines = [
    'Reviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit)',
    'Review-finding: code-reviewer nit/a deferred #1',
    'Review-finding: code-reviewer nit/a deferred #2',
    'Review-finding: code-reviewer nit/a rejected: x',
  ]
  assert.deepEqual(notFixedOf(...lines), { total: 1, deferred: 1, rejected: 0, fyi: 0, noDisposition: 0, extraLines: 2 })
  const text = reviewReportText(summarizeReviewRecords([commit(...lines)]))
  assert.match(text, /2 deferred or rejected Review-finding lines went beyond the findings left unfixed and are not counted above/)
  assert.doesNotMatch(reviewReportText(summarizeReviewRecords(HISTORY)), /went beyond/)
})

test('should take deferred lines before rejected ones when capping', () => {
  assert.deepEqual(
    notFixedOf('Reviewed-by-agent: code-reviewer (ran, 2 findings: 2 nit)', 'Review-finding: code-reviewer nit rejected: x', 'Review-finding: code-reviewer nit deferred #1', 'Review-finding: code-reviewer nit deferred #2'),
    { total: 2, deferred: 2, rejected: 0, fyi: 0, noDisposition: 0, extraLines: 1 },
  )
})

test('should count no more FYI notes than findings left unfixed', () => {
  // valid without the option: 2 fixed of 3, though 2 are FYI
  assert.deepEqual(notFixedOf('Reviewed-by-agent: code-reviewer (ran, 3 findings: 1 nit, 2 fyi; 2 fixed)'), {
    total: 1, deferred: 0, rejected: 0, fyi: 1, noDisposition: 0, extraLines: 0,
  })
})

test('should not count a line for an agent with no reviewer line, a skipped reviewer, or an FYI note', () => {
  const report = summarizeReviewRecords([
    commit(
      'Reviewed-by-agent: code-reviewer (ran, 1 finding: 1 nit)',
      'Reviewed-by-agent: security-auditor (skipped: no auth paths)',
      'Review-finding: test-engineer nit/orphan deferred #3',
      'Review-finding: security-auditor nit/skipped deferred #4',
      'Review-finding: code-reviewer fyi/context rejected: context only',
    ),
  ])
  assert.deepEqual(report.reviewers.map((stats) => stats.agent), ['code-reviewer', 'security-auditor'])
  assert.deepEqual(report.reviewers[0]!.notFixed, { total: 1, deferred: 0, rejected: 0, fyi: 0, noDisposition: 1, extraLines: 0 })
  assert.deepEqual(report.classes, [])
})

test('should keep class counts for an agent named like an Object property', () => {
  const report = summarizeReviewRecords([
    commit('Reviewed-by-agent: constructor (ran, 1 finding: 1 nit; 1 fixed)', 'Review-finding: constructor nit/naming fixed'),
  ])
  assert.deepEqual(report.classes[0]!.byReviewer, { constructor: { fixed: 1, notFixed: 0 } })
  assert.equal(JSON.parse(JSON.stringify(report)).classes[0].byReviewer.constructor.fixed, 1)
})

test('should leave FYI notes out of the fix rate, and give none when every finding is FYI', () => {
  assert.equal(summarizeReviewRecords([commit('Reviewed-by-agent: code-reviewer (ran, 3 findings: 1 optional, 2 fyi; 1 fixed)')]).total.fixRate, 1)
  assert.equal(summarizeReviewRecords([commit('Reviewed-by-agent: code-reviewer (ran, 2 findings: 2 fyi)')]).total.fixRate, null)
  assert.match(reviewReportText(summarizeReviewRecords(HISTORY)), /fix rate: fixed out of findings other than FYI notes/)
})

test('should name malformed commits under the summary, up to ten', () => {
  const malformed = Array.from({ length: 12 }, () => commit('Reviewed-by-agent: code-reviewer (ran, lots)'))
  const text = reviewReportText(summarizeReviewRecords(malformed))
  assert.match(text, new RegExp(`^  ${malformed[0]!.commit} ${malformed[0]!.subject}$`, 'm'))
  assert.equal(text.split('\n').filter((line) => /^  c\d+ Merge \d+$/.test(line)).length, 10)
  assert.match(text, /^  and 2 more$/m)
})

test('should warn in the text when the history is a shallow clone', () => {
  assert.match(reviewReportText(summarizeReviewRecords([], { shallow: true })), /shallow clone/)
  assert.doesNotMatch(reviewReportText(summarizeReviewRecords([])), /shallow/)
})

// --- squash-merge hint (follow-up to #263) ----------------------------------------

const SQUASH_HINT = /^Read no merge commits, but the branch's history has 5 commits\. If pull requests here are squash-merged or rebase-merged, the review records are on those commits: rerun with --all-first-parent\.$/

test('should say to rerun with --all-first-parent when no merges were read but the first-parent line has commits', () => {
  const report = summarizeReviewRecords([], { firstParentCommits: 5 })
  assert.equal(report.firstParentCommits, 5)
  const lines = reviewReportText(report).split('\n')
  assert.match(lines[1]!, /^0 merges read/)
  assert.match(lines[2]!, SQUASH_HINT)
  assert.match(reviewReportText(summarizeReviewRecords([], { firstParentCommits: 1 })), /history has 1 commit\. If pull requests here are squash-merged or rebase-merged, the review records are on that commit: rerun/)
})

test('should give no squash-merge hint without first-parent commits, after reading merges, or when every commit was read', () => {
  assert.equal(summarizeReviewRecords([]).firstParentCommits, null)
  assert.doesNotMatch(reviewReportText(summarizeReviewRecords([])), /--all-first-parent/)
  assert.doesNotMatch(reviewReportText(summarizeReviewRecords([], { firstParentCommits: 0 })), /--all-first-parent/)
  assert.doesNotMatch(reviewReportText(summarizeReviewRecords(HISTORY, { firstParentCommits: 5 })), /--all-first-parent/)
  assert.doesNotMatch(reviewReportText(summarizeReviewRecords([], { firstParentCommits: 5 }), { allFirstParent: true }), /--all-first-parent/)
})
