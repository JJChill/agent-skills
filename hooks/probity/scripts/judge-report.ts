#!/usr/bin/env node
/**
 * Says where a project's judge time goes, from Probity's `--debug` log:
 * per judging task, per skip note, per judge and per ISO week, and what
 * running a write's judges together saved or would save.
 *
 *   npx probity-judge-report .probity/debug.jsonl [--since <ISO date>] [--until <ISO date>] [--json]
 *
 * It prints counts, durations, dates and names of the allowed form only,
 * never source, paths, prompts or judge reasons, so its output can go in
 * an issue.
 */
import { closeSync, createReadStream, openSync } from 'node:fs'
import { createInterface } from 'node:readline'

import { judgeReport } from '../rules/judge-report.js'
import { judgeReportLines } from './judge-format.js'

const USAGE = 'usage: probity-judge-report <debug.jsonl> [--since <ISO date>] [--until <ISO date>] [--json]'

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`)
  process.exit(1)
}

const args = process.argv.slice(2)
function date(flag: string): number | undefined {
  const at = args.indexOf(flag)
  if (at === -1) return undefined
  const value = Date.parse(args[at + 1] ?? '')
  if (!Number.isFinite(value)) fail(`${flag} takes an ISO date such as 2026-01-31`)
  return value
}
const since = date('--since')
const until = date('--until')
const valued = new Set(['--since', '--until'].map((flag) => args.indexOf(flag) + 1).filter((i) => i > 0))
const path = args.find((arg, i) => !arg.startsWith('--') && !valued.has(i))
if (!path) fail('no debug log given')

try {
  closeSync(openSync(path, 'r'))
} catch (error) {
  fail(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
}

// Line by line: a debug log carries every payload and reaches hundreds of megabytes.
const report = judgeReport({ since, until })
for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) report.add(line)

const summary = report.summary()
process.stdout.write(args.includes('--json') ? `${JSON.stringify(summary, null, 2)}\n` : `${judgeReportLines(summary).join('\n')}\n`)
