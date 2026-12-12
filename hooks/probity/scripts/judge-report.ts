#!/usr/bin/env node
/**
 * Says where a project's judge time goes, from Probity's `--debug` log:
 * per judging task, per skip note, per judge and per ISO week, and what
 * running a write's judges together saved or would save.
 *
 *   npx probity-judge-report .probity/debug.jsonl [--since <date>] [--until <date>] [--json]
 *
 * It prints counts, durations, dates and names of the allowed form only,
 * never source, paths, prompts or judge reasons, so its output can go in
 * an issue.
 */
import { closeSync, createReadStream, openSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'

import { judgeReport } from '../rules/judge-report.js'
import { judgeReportLines } from './judge-format.js'

const USAGE = 'usage: probity-judge-report <debug.jsonl> [--since <date>] [--until <date>] [--json]'

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`)
  process.exit(1)
}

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
let path: string | undefined
let since: number | undefined
let until: number | undefined
let json = false
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!
  if (arg === '--json') json = true
  else if (arg === '--since') since = date(arg, args[++i])
  else if (arg === '--until') until = date(arg, args[++i])
  else if (arg.startsWith('-')) fail(`unknown option ${arg}`)
  else if (path !== undefined) fail('give one debug log only')
  else path = arg
}
if (!path) fail('no debug log given')
if (since !== undefined && until !== undefined && since >= until) fail('--since must be before --until')

try {
  if (statSync(path).isDirectory()) fail(`${path} is a directory`)
  closeSync(openSync(path, 'r'))
} catch (error) {
  fail(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
}

// Line by line: a debug log carries every payload and reaches hundreds of megabytes.
const report = judgeReport({ since, until })
try {
  for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) report.add(line)
} catch (error) {
  process.stderr.write(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}

const summary = report.summary()
if (summary.hookCalls === 0 && summary.outsidePeriod === 0 && summary.skippedLines > 0) {
  process.stderr.write('no line was a Probity hook call: the file may be compressed or not a Probity debug log\n')
}
process.stdout.write(json ? `${JSON.stringify(summary, null, 2)}\n` : `${judgeReportLines(summary).join('\n')}\n`)
