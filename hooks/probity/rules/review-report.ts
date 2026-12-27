import { findingLine, hasNoRecord, SEVERITIES, type ReviewRecord, type Severity } from './review-record.js'

/**
 * A report over review records (#263): findings by severity, how many
 * were fixed, what happened to the rest, and which finding classes recur.
 * Pure: `probity-review-report` reads the commits from git and passes
 * their parsed records here.
 */

/** A reviewer with at least this many runs and none clean is named in the report. */
export const PADDING_MIN_RUNS = 20
export const DEFAULT_MIN_CLASS_COUNT = 3

export type ReportCommit = { commit: string; subject: string; record: ReviewRecord }

export type ReviewerStats = {
  agent: string
  runs: number
  skips: number
  findings: number
  fixed: number
  /** fixed / (findings − tallied FYI notes, which are never fixed); null when that is zero. */
  fixRate: number | null
  /** Runs that reported zero findings. */
  cleanRuns: number
  /** cleanRuns / runs; null with no runs. */
  cleanRunShare: number | null
  /** From the tallies; `unrecorded` counts findings on lines without tallies. */
  bySeverity: Record<Severity | 'unrecorded', number>
  /**
   * Findings not fixed (findings − fixed), by what the record says
   * happened. deferred + rejected + fyi + noDisposition = total: in each
   * run, deferred and rejected lines are counted up to the findings left
   * after FYI notes, deferred first, and `extraLines` counts the lines
   * beyond that (possible only without requireFindingDispositions).
   */
  notFixed: { total: number; deferred: number; rejected: number; fyi: number; noDisposition: number; extraLines: number }
}

export type ClassStats = {
  class: string
  findings: number
  fixed: number
  notFixed: number
  byReviewer: Record<string, { fixed: number; notFixed: number }>
  /** Issue references of the deferred findings, first seen first. */
  deferredTo: string[]
}

export type ReviewReport = {
  version: 1
  range: string | null
  /** True when read from a shallow clone, whose history may be cut short. */
  shallow: boolean
  commits: { read: number; withRecord: number; withoutRecord: number; malformed: number }
  /**
   * Set only when merge commits alone were read and there were none: the
   * commits on the range's first-parent line. More than zero suggests a
   * squash- or rebase-merge history. `null` when not counted.
   */
  firstParentCommits: number | null
  malformedCommits: { commit: string; subject: string }[]
  /** Malformed `Review-finding:` lines in otherwise valid records; their findings count as no disposition recorded. */
  malformedFindingLines: number
  reviewers: ReviewerStats[]
  total: ReviewerStats
  minClassCount: number
  classes: ClassStats[]
  recurringClasses: string[]
  padding: { agent: string; runs: number }[]
  /**
   * Per reviewer, in the order of `reviewers`: how often the records list
   * it as ran and as skipped, and its commonest skip reasons (#287). A
   * record does not say whether a reviewer was routed for its merge, so
   * these are listings, not routed counts.
   */
  skipReasons: ReviewerSkips[]
}

export type ReviewerSkips = {
  agent: string
  listedRan: number
  listedSkipped: number
  /** At most {@link TOP_SKIP_REASONS}, grouped by trimmed, lower-cased text, most frequent first. */
  top: { reason: string; count: number }[]
  /** Skips whose reason is not in `top`. */
  otherSkips: number
}

/** Skip reasons listed per reviewer. */
export const TOP_SKIP_REASONS = 3
/** A skip reason longer than this is cut, with an ellipsis, in the text table. */
export const SKIP_REASON_MAX_CHARS = 40

const emptyStats = (agent: string): ReviewerStats => ({
  agent,
  runs: 0,
  skips: 0,
  findings: 0,
  fixed: 0,
  fixRate: null,
  cleanRuns: 0,
  cleanRunShare: null,
  bySeverity: { critical: 0, required: 0, optional: 0, nit: 0, fyi: 0, unrecorded: 0 },
  notFixed: { total: 0, deferred: 0, rejected: 0, fyi: 0, noDisposition: 0, extraLines: 0 },
})

function addStats(into: ReviewerStats, from: ReviewerStats): void {
  into.runs += from.runs
  into.skips += from.skips
  into.findings += from.findings
  into.fixed += from.fixed
  into.cleanRuns += from.cleanRuns
  for (const key of Object.keys(into.bySeverity) as (keyof ReviewerStats['bySeverity'])[]) into.bySeverity[key] += from.bySeverity[key]
  for (const key of Object.keys(into.notFixed) as (keyof ReviewerStats['notFixed'])[]) into.notFixed[key] += from.notFixed[key]
}

function withRates(stats: ReviewerStats): ReviewerStats {
  const fixable = stats.findings - stats.bySeverity.fyi
  stats.fixRate = fixable <= 0 ? null : stats.fixed / fixable
  stats.cleanRunShare = stats.runs === 0 ? null : stats.cleanRuns / stats.runs
  return stats
}

export function summarizeReviewRecords(
  commits: readonly ReportCommit[],
  options: { range?: string; minClassCount?: number; shallow?: boolean; firstParentCommits?: number | null } = {},
): ReviewReport {
  const minClassCount = options.minClassCount ?? DEFAULT_MIN_CLASS_COUNT
  const report: ReviewReport = {
    version: 1,
    range: options.range ?? null,
    shallow: options.shallow ?? false,
    commits: { read: commits.length, withRecord: 0, withoutRecord: 0, malformed: 0 },
    firstParentCommits: options.firstParentCommits ?? null,
    malformedCommits: [],
    malformedFindingLines: 0,
    reviewers: [],
    total: emptyStats('total'),
    minClassCount,
    classes: [],
    recurringClasses: [],
    padding: [],
    skipReasons: [],
  }
  const reviewers = new Map<string, ReviewerStats>()
  // Skip reasons per reviewer, by trimmed, lower-cased text.
  const skipReasons = new Map<string, Map<string, number>>()
  // Maps, not plain objects: an agent may be named `constructor`.
  const classes = new Map<string, Omit<ClassStats, 'byReviewer'> & { byReviewer: Map<string, { fixed: number; notFixed: number }> }>()
  for (const { commit, subject, record } of commits) {
    if (hasNoRecord(record)) {
      report.commits.withoutRecord++
      continue
    }
    if (record.errors.length > 0) {
      report.commits.malformed++
      report.malformedCommits.push({ commit, subject })
      continue
    }
    report.commits.withRecord++
    report.malformedFindingLines += record.findingErrors.length
    for (const entry of record.agents) {
      const stats = reviewers.get(entry.agent) ?? emptyStats(entry.agent)
      reviewers.set(entry.agent, stats)
      if (entry.status === 'skipped') {
        stats.skips++
        const reasons = skipReasons.get(entry.agent) ?? new Map<string, number>()
        skipReasons.set(entry.agent, reasons)
        const reason = entry.reason.trim().replace(/\s+/g, ' ').toLowerCase()
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
        continue
      }
      const fixed = entry.fixed ?? 0
      stats.runs++
      stats.findings += entry.findings
      stats.fixed += fixed
      if (entry.findings === 0) stats.cleanRuns++
      if (entry.severities) for (const severity of SEVERITIES) stats.bySeverity[severity] += entry.severities[severity] ?? 0
      else stats.bySeverity.unrecorded += entry.findings
      const lines = record.findings.filter((finding) => finding.agent === entry.agent && finding.severity !== 'fyi')
      const total = Math.max(0, entry.findings - fixed)
      const fyi = Math.min(total, entry.severities?.fyi ?? 0)
      const deferredLines = lines.filter((finding) => finding.disposition === 'deferred').length
      const rejectedLines = lines.filter((finding) => finding.disposition === 'rejected').length
      const open = total - fyi
      const deferred = Math.min(deferredLines, open)
      const rejected = Math.min(rejectedLines, open - deferred)
      stats.notFixed.total += total
      stats.notFixed.fyi += fyi
      stats.notFixed.deferred += deferred
      stats.notFixed.rejected += rejected
      stats.notFixed.noDisposition += open - deferred - rejected
      stats.notFixed.extraLines += deferredLines + rejectedLines - deferred - rejected
    }
    // Only lines the reviewer table counts: an agent that ran in this record, not FYI notes.
    const ran = new Set(record.agents.filter((entry) => entry.status === 'ran').map((entry) => entry.agent))
    for (const finding of record.findings) {
      if (finding.class === undefined || finding.severity === 'fyi' || !ran.has(finding.agent)) continue
      const stats = classes.get(finding.class) ?? { class: finding.class, findings: 0, fixed: 0, notFixed: 0, byReviewer: new Map(), deferredTo: [] as string[] }
      classes.set(finding.class, stats)
      const byReviewer = stats.byReviewer.get(finding.agent) ?? { fixed: 0, notFixed: 0 }
      stats.byReviewer.set(finding.agent, byReviewer)
      stats.findings++
      if (finding.disposition === 'fixed') {
        stats.fixed++
        byReviewer.fixed++
      } else {
        stats.notFixed++
        byReviewer.notFixed++
      }
      if (finding.disposition === 'deferred' && !stats.deferredTo.includes(finding.issue)) stats.deferredTo.push(finding.issue)
    }
  }
  report.reviewers = [...reviewers.values()]
    .map(withRates)
    .sort((a, b) => b.runs + b.skips - (a.runs + a.skips) || a.agent.localeCompare(b.agent))
  for (const stats of report.reviewers) addStats(report.total, stats)
  withRates(report.total)
  report.classes = [...classes.values()]
    .map((stats) => ({ ...stats, byReviewer: Object.fromEntries(stats.byReviewer) }))
    .sort((a, b) => b.findings - a.findings || a.class.localeCompare(b.class))
  report.recurringClasses = report.classes.filter((stats) => stats.findings >= minClassCount).map((stats) => stats.class)
  report.padding = report.reviewers
    .filter((stats) => stats.runs >= PADDING_MIN_RUNS && stats.cleanRuns === 0)
    .map(({ agent, runs }) => ({ agent, runs }))
  report.skipReasons = report.reviewers.map(({ agent, runs, skips }) => {
    const top = [...(skipReasons.get(agent) ?? new Map<string, number>())]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
      .slice(0, TOP_SKIP_REASONS)
    return { agent, listedRan: runs, listedSkipped: skips, top, otherSkips: skips - top.reduce((sum, { count }) => sum + count, 0) }
  })
  return report
}

// --- text ----------------------------------------------------------------------

const MALFORMED_LISTED = 10
const count = (n: number) => n.toLocaleString('en-US')
const percent = (value: number | null) => (value === null ? '-' : `${(value * 100).toFixed(1)}%`)
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`

/** Rows padded to aligned columns: numbers right-aligned, the columns in `text` (and the first) left-aligned. */
function table(rows: string[][], text: number[] = []): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  const left = new Set([0, ...text])
  return rows.map((row) =>
    row
      .map((cell, column) => (left.has(column) ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)))
      .join('  ')
      .trimEnd(),
  )
}

const statsRows = (report: ReviewReport, cells: (stats: ReviewerStats) => string[]) =>
  [...report.reviewers, report.total].map((stats) => [stats.agent, ...cells(stats)])

/**
 * The sentence for a merge-only walk that read no merges while the
 * first-parent line has commits, or null when it does not apply.
 */
export function squashMergeHint(report: ReviewReport, options: { allFirstParent?: boolean } = {}): string | null {
  const commits = report.firstParentCommits
  if (options.allFirstParent || report.commits.read > 0 || commits === null || commits === 0) return null
  return (
    `Read no merge commits, but the branch's history has ${plural(commits, 'commit', 'commits')}. ` +
    'If pull requests here are squash-merged or rebase-merged, the review records are on ' +
    `${commits === 1 ? 'that commit' : 'those commits'}: rerun with --all-first-parent.`
  )
}

export function reviewReportText(report: ReviewReport, options: { allFirstParent?: boolean } = {}): string {
  const { commits, total } = report
  const walked = options.allFirstParent ? 'commits' : 'merges'
  const hint = squashMergeHint(report, options)
  const lines = [
    `Review records on the first-parent line, ${report.range ?? 'HEAD'} (${options.allFirstParent ? 'every commit' : 'merge commits only'})`,
    `${plural(commits.read, walked.slice(0, -1), walked)} read: ${count(commits.withRecord)} with a review record, ` +
      `${count(commits.withoutRecord)} without one, ${count(commits.malformed)} malformed and skipped` +
      (commits.malformed > 0 ? ' (probity-review-record names the problems):' : ''),
    ...report.malformedCommits.slice(0, MALFORMED_LISTED).map(({ commit, subject }) => `  ${commit.slice(0, 10)} ${subject}`),
    ...(commits.malformed > MALFORMED_LISTED ? [`  and ${count(commits.malformed - MALFORMED_LISTED)} more`] : []),
    ...(hint ? [hint] : []),
    ...(report.shallow
      ? ['Warning: this is a shallow clone, so history may be cut short; fetch full history (git fetch --unshallow) for a full report.']
      : []),
    '',
    ...table([
      ['Reviewer', 'runs', 'skipped', 'findings', 'fixed', 'fix rate', 'runs with no findings'],
      ...statsRows(report, (s) => [count(s.runs), count(s.skips), count(s.findings), count(s.fixed), percent(s.fixRate), `${count(s.cleanRuns)} (${percent(s.cleanRunShare)})`]),
    ]),
    'fix rate: fixed out of findings other than FYI notes, which are never fixed.',
    '',
    'Findings by severity',
    ...table([
      ['Reviewer', ...SEVERITIES, 'no severity recorded'],
      ...statsRows(report, (s) => [...SEVERITIES.map((severity) => count(s.bySeverity[severity])), count(s.bySeverity.unrecorded)]),
    ]),
    '',
    'Findings not fixed',
    ...table([
      ['Reviewer', 'not fixed', 'deferred', 'rejected', 'fyi', 'no disposition recorded'],
      ...statsRows(report, (s) => [s.notFixed.total, s.notFixed.deferred, s.notFixed.rejected, s.notFixed.fyi, s.notFixed.noDisposition].map(count)),
    ]),
    `${count(total.notFixed.noDisposition)} of the ${plural(total.notFixed.total, 'finding', 'findings')} not fixed ` +
      `(${percent(total.notFixed.total === 0 ? null : total.notFixed.noDisposition / total.notFixed.total)}) have no recorded disposition.`,
  ]
  if (total.notFixed.extraLines > 0) {
    lines.push(
      `${plural(total.notFixed.extraLines, 'deferred or rejected Review-finding line went', 'deferred or rejected Review-finding lines went')} ` +
        'beyond the findings left unfixed and are not counted above.',
    )
  }
  if (report.malformedFindingLines > 0) {
    lines.push(
      `${plural(report.malformedFindingLines, 'Review-finding line was', 'Review-finding lines were')} malformed; ` +
        'their findings count as no disposition recorded.',
    )
  }
  lines.push('', ...skipLines(report), '', ...classLines(report))
  for (const { agent, runs } of report.padding) {
    lines.push('', `${agent} ran ${count(runs)} times and reported at least one finding every time: no run recorded a clean change.`)
  }
  return lines.join('\n')
}

/** Stands in for a control character in a printed skip reason. */
const CONTROL_PLACEHOLDER = '\uFFFD'

/** `reason` with each C0 or C1 control character (and DEL) shown as
 *  {@link CONTROL_PLACEHOLDER}, so a terminal escape taken from a commit
 *  message prints as text (#287), then cut to
 *  {@link SKIP_REASON_MAX_CHARS} code points with an ellipsis. */
function shortReason(reason: string): string {
  const chars = Array.from(reason.replace(/\p{Cc}/gu, CONTROL_PLACEHOLDER))
  return chars.length <= SKIP_REASON_MAX_CHARS ? chars.join('') : `${chars.slice(0, SKIP_REASON_MAX_CHARS - 1).join('').trimEnd()}\u2026`
}

function skipLines(report: ReviewReport): string[] {
  if (report.skipReasons.length === 0) return []
  return [
    'Skips by reviewer, as listed in the records',
    ...table(
      [
        ['Reviewer', 'listed as ran', 'listed as skipped', `commonest skip reasons (top ${TOP_SKIP_REASONS})`],
        ...report.skipReasons.map(({ agent, listedRan, listedSkipped, top, otherSkips }) => [
          agent,
          count(listedRan),
          count(listedSkipped),
          [
            ...top.map(({ reason, count: n }) => `${shortReason(reason)} (${count(n)})`),
            ...(otherSkips > 0 ? [`${count(otherSkips)} other`] : []),
          ].join('; ') || '-',
        ]),
      ],
      [3],
    ),
    'Reasons are grouped by their text, trimmed and in lower case. These count listings: whether a reviewer was routed ' +
      'for a merge is not in its record. Routed counts would need each merge\'s diff routed with probity-review-route ' +
      'against the review config in force at that merge.',
  ]
}

function classLines(report: ReviewReport): string[] {
  if (report.classes.length === 0) {
    return [
      'No finding classes recorded. To record one, put it after the severity: ' +
        `\`${findingLine({ agent: 'code-reviewer', severity: 'optional', class: 'error-handling', disposition: 'deferred', issue: '#412' })}\`.`,
    ]
  }
  const rows = (list: ClassStats[]) =>
    table([
      ['Class', 'findings', 'fixed', 'not fixed', 'by reviewer', 'deferred to'],
      ...list.map((stats) => [
        stats.class,
        count(stats.findings),
        count(stats.fixed),
        count(stats.notFixed),
        Object.entries(stats.byReviewer)
          .map(([agent, n]) => `${agent} ${count(n.fixed + n.notFixed)}`)
          .join(', '),
        stats.deferredTo.join(', ') || '-',
      ]),
    ], [4, 5])
  const recurring = report.classes.filter((stats) => report.recurringClasses.includes(stats.class))
  const rest = report.classes.filter((stats) => !report.recurringClasses.includes(stats.class))
  const out: string[] = []
  if (recurring.length > 0) {
    out.push(`Finding classes seen ${report.minClassCount} or more times (each may deserve a rule)`, ...rows(recurring))
  } else {
    out.push(`No finding class was seen ${report.minClassCount} or more times.`)
  }
  if (rest.length > 0) out.push('', 'Other finding classes', ...rows(rest))
  return out
}
