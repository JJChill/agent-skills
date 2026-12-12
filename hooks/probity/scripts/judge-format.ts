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
    out.push('', 'By judging task (hours and seconds are judge time):')
    out.push(
      ...table(
        ['task', 'evals', 'skipped', 'not decided', 'judged pass', 'deny no judge', 'deny policy', 'deny infra', 'calls', 'hours', 'p50 s', 'p90 s', 'pass rate'],
        report.tasks.map((t) => [t.task, t.evaluations, t.skipped, t.notDecided, t.judgedPasses, t.unjudgedDenies, t.policyDenies, t.infraDenies, t.judgeCalls, hours(t.judgeMs), seconds(t.p50Ms), seconds(t.p90Ms), percent(t.passRate)]),
      ),
    )
    out.push('  not decided: a pass with no note and no judge call, which was out of scope or decided by a check that leaves no note; the log cannot tell which')
  }
  if (report.otherEvaluations) {
    out.push(`  ${plural(report.otherEvaluations, 'evaluation')} of rules that asked no judge and noted no skip ${report.otherEvaluations === 1 ? 'is' : 'are'} left out`)
  }
  if (report.taggedTogether) out.push('  Some hook calls ran their judges together: calls are counted by the task they name, wherever the log filed them')
  if (report.unreachedCalls) {
    out.push(`  ${plural(report.unreachedCalls, 'judge call')} named a task no rule of its hook call ran under (a rule started early that the engine never reached, or a second question of a project's own rule); counted in that task's calls and hours only`)
  }
  if (report.untaggedTogether) {
    out.push(`  ${plural(report.untaggedTogether, 'hook call')} ran together with calls from a judge that names no task (a log from before this release, or a judge other than kiroJudge and claudeJudge): those calls' time is counted under the rule that waited`)
  }
  if (report.noJudgeDenies.length) {
    out.push('', 'Denies with no judge call, by rule (rules with no judge call or skip in the period read; a task that has one keeps its denies in the task table):')
    out.push(...table(['rule', 'evals', 'denies', 'per 1,000 hook calls'], report.noJudgeDenies.map((d) => [d.rule, d.evaluations, d.denies, d.perThousandHookCalls.toFixed(1)])))
  }
  if (report.notes.length) {
    out.push('', 'Passes by note kind (skipped: no judge call; share: of the writes the rule decided; judged: the judge was asked too):')
    out.push(...table(['note', 'task', 'skipped', 'share', 'judged'], report.notes.map((n) => [n.kind, n.task, n.skipped, percent(n.share), n.judged]), 2))
  }
  if (report.declines.length) {
    out.push('', 'Kotlin fast-path declines (judged writes the single-test fast path turned away):')
    out.push(...table(['reason', 'writes', 'hours'], report.declines.map((d) => [d.reason, d.writes, hours(d.judgeMs)])))
  }
  const { serial, together } = report.multiJudge
  if (serial || together) {
    out.push('', 'Hook calls with two or more judged tasks (summed: one after another; longest: all at once):')
    const rows = [...(serial ? [multiRow('serial', serial)] : []), ...(together ? [multiRow('together', together)] : [])]
    out.push(...table(['run', 'hook calls', 'summed h', 'longest h', 'difference h', 'waited h', 'by judges'], rows))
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
    out.push(...table(['week', 'judge hours', 'judged evals', 'skips', 'denies no judge'], report.weeks.map((w) => [w.week, hours(w.judgeMs), w.judgedEvaluations, w.skips, w.noJudgeDenies])))
  }
  return out
}
