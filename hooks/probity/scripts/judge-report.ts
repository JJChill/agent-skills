#!/usr/bin/env node
/**
 * Says where a project's judge time goes, from Probity's `--debug` log
 * or the decision log (#267): per judging task, per skip note, per
 * judge and per ISO week, and what running a write's judges together
 * saved or would save.
 *
 *   npx probity-judge-report [<log or folder>...] [--since <date>] [--until <date>] [--json]
 *
 * With no path it reads this repository's decision log, where the hook
 * writes it. It prints counts, durations, dates and names of the
 * allowed form only, never source, paths, prompts, judge reasons,
 * sessions or hook ids, so its output can go in an issue. A message on
 * stderr carries an error's code and at most a path the user typed.
 */
import { createReadStream, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

import { judgeReport } from '../rules/judge-report.js'
import { judgeReportLines } from './judge-format.js'
import { SourceError, codeOf, openSources, printablePath, type Source } from './judge-sources.js'

const USAGE =
  'usage: probity-judge-report [<log or folder>...] [--since <date>] [--until <date>] [--json]\n' +
  "  A folder means every *.jsonl in it. With no path, this repository's decision log is read."
/** How the docs name the writer's check, which says where the log goes. */
const CHECK = 'node node_modules/@jjchill/probity-rules/scripts/decision-log-writer.mjs --check'

/** An argument error: the message and the usage. */
function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`)
  process.exit(1)
}

/** One line on stderr and exit 1, with no usage: for a decision log that is not there to read, or a broken install. */
function noLog(message: string): never {
  process.stderr.write(`probity-judge-report: ${message}\n`)
  process.exit(1)
}

type Target = null | { problem: string } | { base: string; levels: string[]; file: string }
type DecisionLog = { decisionLogTarget: (options?: { now?: Date }) => Target; isErrorsFile: (name: string) => boolean }
// The appender's module ships as plain JavaScript beside this script's source, not in `dist`, so it is found from the package root.
let decisionLog: DecisionLog
try {
  const root = dirname(createRequire(import.meta.url).resolve('@jjchill/probity-rules/package.json'))
  decisionLog = (await import(pathToFileURL(join(root, 'scripts', 'decision-log.mjs')).href)) as DecisionLog
} catch (error) {
  noLog(`cannot load scripts/decision-log.mjs from this package: ${codeOf(error)}`)
}
const { decisionLogTarget, isErrorsFile } = decisionLog

const DAY = /^\d{4}-\d{2}-\d{2}$/
// A time without a zone would be read in local time, so one is required.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

/** `YYYY-MM-DD` (midnight UTC) or an ISO date-time with a zone, in epoch milliseconds. */
function date(flag: string, value: string | undefined): number {
  const at = value !== undefined && (DAY.test(value) || DATE_TIME.test(value)) ? Date.parse(value) : NaN
  // Date.parse rolls 2026-02-30 over into March; a real day reads back the same.
  if (!Number.isFinite(at) || (DAY.test(value!) && new Date(at).toISOString().slice(0, 10) !== value)) {
    fail(`${flag} takes a date such as 2026-01-31 (midnight UTC) or a date-time with a zone such as 2026-01-31T09:00Z`)
  }
  return at
}

const args = process.argv.slice(2)
const paths: string[] = []
let since: number | undefined
let until: number | undefined
let json = false
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!
  if (arg === '--json') json = true
  else if (arg === '--since') since = date(arg, args[++i])
  else if (arg === '--until') until = date(arg, args[++i])
  else if (arg.startsWith('-')) fail(`unknown option ${printablePath(arg)}`)
  else paths.push(arg)
}
if (since !== undefined && until !== undefined && since >= until) fail('--since must be before --until')

/** This repository's decision log, as the hook would write it now: a named file, a named folder, or the default folder. No path of it is ever printed. */
function defaultSource(): Source {
  const target = decisionLogTarget()
  if (target === null) noLog('the decision log is off (PROBITY_DECISION_LOG); give a log to read')
  if ('problem' in target) noLog(`no decision log to read: ${target.problem}`)
  // A folder of monthly files names another file for another month; a named file is the same in every month.
  const other = decisionLogTarget({ now: new Date(0) })
  const named = other !== null && 'file' in other && other.file === target.file
  const path = named ? target.file : dirname(target.file)
  let stats
  try {
    stats = statSync(path)
  } catch {
    noLog(`no decision log yet at the configured location; run ${CHECK} to see where it is`)
  }
  if (named ? !stats.isFile() : !stats.isDirectory()) noLog(`cannot read the decision log: ${named ? 'not a regular file' : 'not a folder'}`)
  return { path, folder: !named, shown: 'the decision log' }
}

/** A path the user typed: a folder, or a file that `stat` says is a regular one, so a socket or a FIFO fails before any open. */
function sourceOf(path: string): Source {
  const shown = printablePath(path)
  let stats
  try {
    stats = statSync(path)
  } catch (error) {
    fail(`cannot read ${shown}: ${codeOf(error)}`)
  }
  if (!stats.isDirectory() && !stats.isFile()) fail(`cannot read ${shown}: not a regular file`)
  return { path, folder: stats.isDirectory(), shown }
}

const typed = paths.length > 0
const sources = typed ? paths.map(sourceOf) : [defaultSource()]
// With no path, only this repository's decision log is read, which holds no debug entry.
const report = judgeReport({ since, until, decisionLogOnly: !typed })

// Line by line: a debug log carries every payload and reaches hundreds of megabytes.
try {
  for (const { fd, shown } of openSources(sources, { isErrorsFile, skip: (why) => report.file(why) })) {
    report.file()
    try {
      for await (const line of createInterface({ input: createReadStream('', { fd, encoding: 'utf8' }), crlfDelay: Infinity })) report.add(line)
    } catch (error) {
      throw new SourceError(shown, codeOf(error))
    }
  }
} catch (error) {
  if (!(error instanceof SourceError)) throw error
  if (typed) fail(error.message)
  noLog(error.message)
}

const summary = report.summary()
if (summary.hookCalls === 0 && summary.outsidePeriod === 0 && summary.skippedLines > 0) {
  process.stderr.write('no line was a Probity hook call: the file may be compressed or not a Probity debug log or decision log\n')
}
process.stdout.write(json ? `${JSON.stringify(summary, null, 2)}\n` : `${judgeReportLines(summary).join('\n')}\n`)
