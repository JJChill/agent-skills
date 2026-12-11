#!/usr/bin/env node
/**
 * Reports on the review records in a branch's history (issue #263):
 * findings by severity, the fix rate, what happened to findings not
 * fixed, and finding classes that recur and may deserve a rule.
 *
 * Usage (from anywhere inside the repository):
 *
 *   npx probity-review-report [--range <base>..<head>] [--format text|json]
 *                             [--min-class-count <n>] [--all-first-parent] [--root .]
 *
 * --range: the merge commits on the first-parent line, the same walk as
 * probity-review-record; without it, the whole first-parent history of
 * HEAD. `--all-first-parent` reads every first-parent commit, for
 * squash-merge workflows. Commits with no record, or a malformed one,
 * are counted and skipped. --min-class-count (default 3): a finding
 * class seen this often is listed as recurring. It needs no config file
 * and makes no model calls.
 *
 * Exit codes: 0 the report printed, 2 usage or git error.
 */
import { resolve } from 'node:path'

import { parseReviewRecord } from '../rules/review-record.js'
import { DEFAULT_MIN_CLASS_COUNT, reviewReportText, summarizeReviewRecords } from '../rules/review-report.js'
import { firstParentMessages, gitIn } from './first-parent.js'

type Args = { range?: string; format: 'text' | 'json'; minClassCount: number; allFirstParent: boolean; root: string }

function usage(message: string): never {
  console.error(
    `${message}\nUsage: probity-review-report [--range <base>..<head>] [--format text|json] ` +
      '[--min-class-count <n>] [--all-first-parent] [--root <dir>]',
  )
  process.exit(2)
}

function parseArgs(argv: string[]): Args {
  const out: Args = { format: 'text', minClassCount: DEFAULT_MIN_CLASS_COUNT, allFirstParent: false, root: process.cwd() }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--range') {
      out.range = argv[++i]
      if (!out.range || out.range.startsWith('--')) usage('--range needs <base>..<head>')
    } else if (arg === '--format') {
      const format = argv[++i]
      if (format !== 'text' && format !== 'json') usage(`--format takes text or json, not ${format ?? 'nothing'}`)
      out.format = format
    } else if (arg === '--min-class-count') {
      const value = argv[++i] ?? ''
      if (!/^\d+$/.test(value) || Number(value) < 1) usage(`--min-class-count takes a whole number of 1 or more, not ${value || 'nothing'}`)
      out.minClassCount = Number(value)
    } else if (arg === '--all-first-parent') out.allFirstParent = true
    else if (arg === '--root') out.root = resolve(argv[++i] ?? '.')
    else usage(`Unknown argument: ${arg}`)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const range = args.range ?? 'HEAD'
let messages
try {
  messages = firstParentMessages(gitIn(args.root), range, args.allFirstParent)
} catch {
  usage(`git could not list the range ${range} (in CI, check out full history: fetch-depth: 0)`)
}
const report = summarizeReviewRecords(
  messages.map(({ commit, subject, message }) => ({ commit, subject, record: parseReviewRecord(message) })),
  { range: args.range, minClassCount: args.minClassCount },
)
process.stdout.write(
  args.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : `${reviewReportText(report, { allFirstParent: args.allFirstParent })}\n`,
)
