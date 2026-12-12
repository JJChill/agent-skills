import type { JudgeReport, MultiJudgeRow } from '../rules/judge-report.js'

/**
 * The text `probity-judge-report` prints for a summarised debug log.
 * Every string here is a literal or came through the summary's name
 * check, so the output holds no source, path or judge reason.
 */

const hours = (ms: number) => (ms / 3_600_000).toFixed(2)
const seconds = (ms: number | null) => (ms === null ? '-' : (ms / 1000).toFixed(1))
const percent = (value: number | null) => (value === null ? '-' : `${(value * 100).toFixed(1)}%`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Columns two spaces apart, the first `left` left-aligned and the rest right-aligned. */
function table(head: string[], rows: (string | number)[][], left = 1): string[] {
  const cells = [head, ...rows.map((cols) => cols.map(String))]
  const widths = head.map((_, i) => Math.max(...cells.map((cols) => cols[i]!.length)))
  return cells.map((cols) => '  ' + cols.map((cell, i) => (i < left ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join('  ').trimEnd())
}

function multiRow(name: string, group: MultiJudgeRow): (string | number)[] {
  const byJudges = Object.entries(group.byJudges).map(([judges, n]) => `${judges}:${n}`).join(' ')
  return [name, group.hookCalls, hours(group.judgeMs), hours(group.longestMs), hours(group.judgeMs - group.longestMs), group.waitedMs === null ? '-' : hours(group.waitedMs), byJudges]
}

export function judgeReportLines(report: JudgeReport): string[] {
  const out: string[] = ['Probity judge report']
  out.push(report.from ? `Period: ${report.from} to ${report.to}` : 'Period: no hook calls')
  const shim = report.kiroShimLines ? ` (${report.kiroShimLines} from the Kiro shim's own log, which has no rule trace)` : ''
  const outside = report.outsidePeriod ? `; outside the period: ${report.outsidePeriod}` : ''
  out.push(`Hook calls read: ${report.hookCalls}; lines skipped: ${report.skippedLines}${shim}${outside}`)
  out.push(
    `Hook calls that asked a judge: ${report.judgedHookCalls}; judge calls: ${report.judgeCalls}; ` +
      `judge hours: ${hours(report.judgeMs)}; hook calls denied: ${report.deniedHookCalls}`,
  )
  if (report.otherNames) out.push(`${plural(report.otherNames, 'name')} not of the allowed form printed as (other)`)

  if (report.tasks.length) {
    out.push('', 'By judging task (hours and seconds are judge time; denies are of judged writes):')
    out.push(
      ...table(
        ['task', 'evals', 'no-judge pass', 'judged pass', 'deny policy', 'deny infra', 'calls', 'hours', 'p50 s', 'p90 s', 'pass rate'],
        report.tasks.map((t) => [t.task, t.evaluations, t.deterministicPasses, t.judgedPasses, t.policyDenies, t.infraDenies, t.judgeCalls, hours(t.judgeMs), seconds(t.p50Ms), seconds(t.p90Ms), percent(t.passRate)]),
      ),
    )
  }
  if (report.otherEvaluations) {
    out.push(`  ${plural(report.otherEvaluations, 'evaluation')} of rules that asked no judge and noted no skip ${report.otherEvaluations === 1 ? 'is' : 'are'} left out`)
  }
  if (report.notes.length) {
    out.push('', "Passes by note kind (skipped: no judge call; share: of the task's evaluations; judged: the judge was asked too):")
    out.push(...table(['note', 'task', 'skipped', 'share', 'judged'], report.notes.map((n) => [n.kind, n.task, n.deterministic, percent(n.share), n.judged]), 2))
  }
  if (report.declines.length) {
    out.push('', 'Kotlin fast-path declines (judged writes the single-test fast path turned away):')
    out.push(...table(['reason', 'writes', 'hours'], report.declines.map((d) => [d.reason, d.writes, hours(d.judgeMs)])))
  }
  const { serial, together } = report.multiJudge
  if (serial.hookCalls || together) {
    out.push('', 'Hook calls with two or more judged rules (summed: one after another; longest: all at once):')
    const rows = [multiRow('serial', serial), ...(together ? [multiRow('together', together)] : [])]
    out.push(...table(['run', 'hook calls', 'summed h', 'longest h', 'difference h', 'waited h', 'by judges'], rows))
    if (together?.unknownTime) {
      out.push(`  ${plural(together.unknownTime, 'hook call')} that ran together had a deny from a rule started early, whose own time is unknown; its figures count the other rules`)
    }
  }
  if (report.judges.length) {
    out.push('', 'Judges (by the label in each verdict):')
    out.push(
      ...table(
        ['judge', 'calls', 'hours', 'p50 s', 'p90 s', 'unavailable', 'fallback', 'deadline'],
        report.judges.map((j) => [j.label, j.calls, hours(j.judgeMs), seconds(j.p50Ms), seconds(j.p90Ms), j.unavailable, j.fallback, j.deadlineLimited]),
      ),
    )
  }
  if (report.weeks.length) {
    out.push('', 'By ISO week:')
    out.push(...table(['week', 'judge hours', 'judged evals', 'skips'], report.weeks.map((w) => [w.week, hours(w.judgeMs), w.judgedEvaluations, w.skips])))
  }
  return out
}
