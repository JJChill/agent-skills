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
 * sessions or hook ids, so its output can go in an issue.
 */
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

import { judgeReport } from '../rules/judge-report.js'
import { judgeReportLines } from './judge-format.js'

const USAGE =
  'usage: probity-judge-report [<log or folder>...] [--since <date>] [--until <date>] [--json]\n' +
  "  A folder means every *.jsonl in it. With no path, this repository's decision log is read."

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`)
  process.exit(1)
}

/** One line on stderr and exit 1, for a decision log that is not there to read. */
function noLog(message: string): never {
  process.stderr.write(`probity-judge-report: ${message}\n`)
  process.exit(1)
}

type Target = null | { problem: string } | { base: string; levels: string[]; file: string }
type DecisionLog = { decisionLogTarget: (options?: { now?: Date }) => Target; isErrorsFile: (name: string) => boolean }
// The appender's module ships as plain JavaScript beside this script's source, not in `dist`, so it is found from the package root.
const root = dirname(createRequire(import.meta.url).resolve('@jjchill/probity-rules/package.json'))
const { decisionLogTarget, isErrorsFile } = (await import(pathToFileURL(join(root, 'scripts', 'decision-log.mjs')).href)) as DecisionLog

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
  else if (arg.startsWith('-')) fail(`unknown option ${arg}`)
  else paths.push(arg)
}
if (since !== undefined && until !== undefined && since >= until) fail('--since must be before --until')

/**
 * How a log file is opened: read only, never waiting for a FIFO's
 * writer. A folder's members are also opened without following a link.
 */
const READ = constants.O_RDONLY | constants.O_NONBLOCK
const MEMBER = READ | constants.O_NOFOLLOW

/** What to read: a file, or a folder whose `*.jsonl` members are read in name order, not below it. */
type Source = { path: string; folder: boolean; shown: string }

/** This repository's decision log, as the hook would write it now: a named file, a named folder, or the default folder. */
function defaultSource(): Source {
  const target = decisionLogTarget()
  if (target === null) noLog('the decision log is off (PROBITY_DECISION_LOG); give a log to read')
  if ('problem' in target) noLog(`no decision log to read: ${target.problem}`)
  // A folder of monthly files names another file for another month; a named file is the same in every month.
  const other = decisionLogTarget({ now: new Date(0) })
  const named = other !== null && 'file' in other && other.file === target.file
  const path = named ? target.file : dirname(target.file)
  try {
    statSync(path)
  } catch {
    noLog('this repository has no decision log yet; run decision-log-writer.mjs --check to see where it goes')
  }
  return { path, folder: !named, shown: 'the decision log' }
}

function sourceOf(path: string): Source {
  let folder = false
  try {
    folder = statSync(path).isDirectory()
  } catch (error) {
    fail(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { path, folder, shown: path }
}

const sources = paths.length ? paths.map(sourceOf) : [defaultSource()]
const report = judgeReport({ since, until })

/** Opens `path` with `flags` and returns the descriptor of a regular file, or null for anything else, closed. */
function openFile(path: string, flags: number): number | null {
  const fd = openSync(path, flags)
  if (fstatSync(fd).isFile()) return fd
  closeSync(fd)
  return null
}

/**
 * The files to read, in order. A folder's members are looked at with
 * `lstat`, which opens nothing, and each is opened only when its turn
 * comes, so a folder of many months holds one descriptor at a time.
 */
const plan: { path: string; member: boolean; shown: string }[] = []
for (const source of sources) {
  try {
    if (!source.folder) {
      if (isErrorsFile(basename(source.path))) report.file('errors')
      else plan.push({ path: source.path, member: false, shown: source.shown })
      continue
    }
    const names = readdirSync(source.path).filter((name) => name.endsWith('.jsonl')).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const name of names) {
      const member = join(source.path, name)
      if (isErrorsFile(name)) report.file('errors')
      else if (!lstatSync(member).isFile()) report.file('not-regular')
      else plan.push({ path: member, member: true, shown: source.shown })
    }
  } catch (error) {
    fail(`cannot read ${source.shown}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Line by line: a debug log carries every payload and reaches hundreds of megabytes.
for (const { path, member, shown } of plan) {
  let fd: number | null
  try {
    // A member is checked again on its descriptor, since it may have been swapped for a link or a FIFO after the look.
    fd = openFile(path, member ? MEMBER : READ)
  } catch (error) {
    fail(`cannot read ${shown}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (fd === null) {
    if (!member) fail(`cannot read ${shown}: not a regular file`)
    report.file('not-regular')
    continue
  }
  report.file()
  try {
    for await (const line of createInterface({ input: createReadStream('', { fd, encoding: 'utf8' }), crlfDelay: Infinity })) report.add(line)
  } catch (error) {
    process.stderr.write(`cannot read ${shown}: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

const summary = report.summary()
if (summary.hookCalls === 0 && summary.outsidePeriod === 0 && summary.skippedLines > 0) {
  process.stderr.write('no line was a Probity hook call: the file may be compressed or not a Probity debug log or decision log\n')
}
process.stdout.write(json ? `${JSON.stringify(summary, null, 2)}\n` : `${judgeReportLines(summary).join('\n')}\n`)
