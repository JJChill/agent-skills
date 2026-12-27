import type { JudgeReport, MultiJudgeRow } from '../rules/judge-report.js'

/**
 * The text `probity-judge-report` prints for a summarised debug or
 * decision log. Every string here is a literal or came through the
 * summary's name check, so the output holds no source, path, judge
 * reason, session or hook id.
 */

const hours = (ms: number) => (ms / 3_600_000).toFixed(2)
const seconds = (ms: number | null) => (ms === null ? '-' : (ms / 1000).toFixed(1))
const percent = (value: number | null) => (value === null ? '-' : `${(value * 100).toFixed(1)}%`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const sumOf = (values: number[]) => values.reduce((total, value) => total + value, 0)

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
  const files = report.files ? ` from ${plural(report.files, 'file')}` : ''
  const skippedFiles = [
    ...(report.errorsFiles ? [plural(report.errorsFiles, 'errors file')] : []),
    ...(report.notRegularFiles ? [`${plural(report.notRegularFiles, 'entry', 'entries')} that ${report.notRegularFiles === 1 ? 'is' : 'are'} not a regular file`] : []),
    ...(report.unreadableFiles ? [`${plural(report.unreadableFiles, 'file')} that could not be opened`] : []),
    ...(report.repeatedFiles ? [`${plural(report.repeatedFiles, 'file')} already read`] : []),
  ]
  out.push(`Read: ${plural(report.debugEntries, 'debug entry', 'debug entries')}, ${plural(report.decisionLines, 'decision line')}${files}${skippedFiles.length ? `; skipped unread: ${skippedFiles.join(', ')}` : ''}`)
  const shim = report.kiroShimLines ? ` (${report.kiroShimLines} from the Kiro shim's own log, which has no rule trace)` : ''
  const version = report.otherVersionLines ? `; ${plural(report.otherVersionLines, 'decision line')} of another version` : ''
  const outside = report.outsidePeriod ? `; outside the period: ${report.outsidePeriod}` : ''
  out.push(`Hook calls read: ${report.hookCalls}; lines skipped: ${report.skippedLines}${shim}${version}${outside}`)
  // Ties are broken in code-unit order, so the same files always print the same bytes.
  const counts = (record: Record<string, number>) =>
    Object.entries(record)
      .sort(([a, m], [b, n]) => n - m || (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, n]) => `${name} ${n}`)
      .join(', ')
  if (report.decisionLines) {
    out.push(`Hook calls from decision lines by harness: ${counts(report.harnesses) || 'none'}; by decision: ${counts(report.decisions) || 'none'}`)
    const ignored = report.ignoredShimLines
      ? `; ${plural(report.ignoredShimLines, 'Kiro shim line')} could not overrule ${report.ignoredShimLines === 1 ? 'its wrapper line' : 'their wrapper lines'} (a late step that says neither timeout nor error)`
      : ''
    out.push(`Duplicate decision lines dropped: ${report.duplicateLines}; hook calls decided by a Kiro shim line: ${report.shimDecisions}${ignored}`)
  }
  const floor = [
    ...(report.bareLines ? [`${plural(report.bareLines, 'line')} had no rules (no trace or no line module)`] : []),
    ...(report.truncatedLines ? [`${plural(report.truncatedLines, 'line')} ${report.truncatedLines === 1 ? 'was' : 'were'} cut`] : []),
  ]
  if (floor.length) out.push(`${floor.join(' and ')}: the rule figures are a floor`)
  if (report.debugEntries && report.decisionLines) {
    out.push('Debug entries and decision lines were both read: nothing in a debug entry ties it to its decision line, so a hook call in both is counted twice')
  }
  if (report.debugEntries) out.push('Judged writes, repeat denials and next writes come from decision lines only, not from debug entries')
  const blocked = report.blockedHookCalls ? ` (${report.blockedHookCalls} more ${report.blockedHookCalls === 1 ? 'was' : 'were'} blocked by a timeout or an error)` : ''
  out.push(
    `Hook calls that asked a judge: ${report.judgedHookCalls}; judge calls: ${report.judgeCalls}; ` +
      `judge hours: ${hours(report.judgeMs)}; hook calls denied: ${report.deniedHookCalls}${blocked}`,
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
  if (report.unsplitDenies) {
    out.push(`  ${plural(report.unsplitDenies, 'judged deny', 'judged denies')} ${report.unsplitDenies === 1 ? 'is' : 'are'} in neither deny column: a decision line keeps the class of its denying rule only`)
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
  if (report.shimCalls.length) {
    out.push('', 'Hook calls decided by a line the Kiro shim wrote (alone: no wrapper line for the call):')
    out.push(...table(['step', 'decision', 'class', 'calls', 'alone'], report.shimCalls.map((s) => [s.by, s.decision, s.class ?? '-', s.calls, s.alone]), 3))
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
  out.push(...figureLines(report))
  return out
}

/** The issue's figures (#267): denials per rule per week, then the three that only decision lines give. Each section is left out when it has nothing to show. */
function figureLines(report: JudgeReport): string[] {
  const out: string[] = []
  const are = (n: number) => (n === 1 ? 'is' : 'are')
  if (report.denialWeeks.length) {
    out.push('', 'Denials by rule and ISO week (hook calls each rule denied, by the class the call ended with):')
    out.push(...table(['week', 'task', 'denies', 'no judge', 'policy', 'infra', 'rule error'], report.denialWeeks.map((w) => [w.week, w.task, w.denies, w.noJudge, w.policy, w.infra, w.ruleError]), 2))
    const unsplit = sumOf(report.denialWeeks.map((w) => w.unsplit))
    if (unsplit) out.push(`  ${plural(unsplit, 'denial')} ${are(unsplit)} in no class column: ${unsplit === 1 ? 'its line gives' : 'their lines give'} no class for the denying rule`)
  }
  const { writeTool, shellCommand, total, tasks } = report.judgedWrites
  if (total.judged) {
    out.push('', 'Judged writes (write calls that asked a judge; denied: by a rule or a step, not a Kiro shim line):')
    const rows = [['write tool', writeTool] as const, ['shell command', shellCommand] as const, ['total', total] as const]
    out.push(...table(['writes', 'judged', 'denied', 'deny rate', 'shim decided'], rows.map(([name, w]) => [name, w.judged, w.denied, percent(w.rate), w.shimDecided])))
    out.push('', 'Judged writes by task (writes the task asked a judge about; denied: by that task):')
    out.push(...table(['task', 'judged', 'denied', 'deny rate'], tasks.map((t) => [t.task, t.judged, t.denied, percent(t.rate)])))
  }
  const repeats = report.repeatDenials
  if (repeats.tasks.length || repeats.unplaced) {
    out.push('', 'Repeat denials (the same rule and reason hash again, for one harness, session and agent):')
    if (repeats.tasks.length) out.push(...table(['task', 'denials', 'repeats', 'sessions with a repeat'], repeats.tasks.map((r) => [r.task, r.denials, r.repeats, r.sessions])))
    if (repeats.unplaced) out.push(`  ${plural(repeats.unplaced, 'denial')} had no session or no reason hash and ${are(repeats.unplaced)} not counted here`)
  }
  const next = report.nextWrites
  if (next.tasks.length || next.unplaced) {
    out.push('', 'The next write to a denied file (same harness, session and tree, any agent; by time, then id):')
    if (next.tasks.length) {
      // Short headings, so a row fits 100 columns with a 32-character task name; the legend says what each means.
      out.push(
        ...table(
          ['task', 'denials', 'tool', 'shell', 'same rule', 'other rule', 'other', 'none'],
          next.tasks.map((n) => [n.task, n.denials, n.allowedWriteTool, n.allowedShell, n.sameRule, n.otherRule, n.otherDecision, n.none]),
        ),
      )
      out.push('  tool, shell: an allowed write, made by a write tool or by a shell command')
      out.push('  same rule: denied by the same task, however wrapped; other rule: denied by another')
      out.push('  other: another decision; none: no later write in the period')
    }
    if (next.unplaced) out.push(`  ${plural(next.unplaced, 'denial')} named no file or had no session and ${are(next.unplaced)} not counted here`)
  }
  return out
}
