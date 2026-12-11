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
 * are counted and skipped. When no merges are read but the first-parent
 * line has commits, it says to try `--all-first-parent`, except in a
 * shallow clone, whose own warning applies. --min-class-count (default 3): a finding
 * class seen this often is listed as recurring. In a shallow clone it
 * warns, since the history it reads may be cut short. It needs no config
 * file and makes no model calls.
 *
 * Exit codes: 0 the report printed, 2 usage or git error.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { parseReviewRecord } from '../rules/review-record.js'
import { DEFAULT_MIN_CLASS_COUNT, reviewReportText, squashMergeHint, summarizeReviewRecords } from '../rules/review-report.js'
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
      if (!out.range || out.range.startsWith('-')) usage(`--range needs <base>..<head>, not ${out.range ?? 'nothing'}`)
    } else if (arg === '--format') {
      const format = argv[++i]
      if (format !== 'text' && format !== 'json') usage(`--format takes text or json, not ${format ?? 'nothing'}`)
      out.format = format
    } else if (arg === '--min-class-count') {
      const value = argv[++i] ?? ''
      if (!/^\d+$/.test(value) || Number(value) < 1) usage(`--min-class-count takes a whole number of 1 or more, not ${value || 'nothing'}`)
      out.minClassCount = Number(value)
    } else if (arg === '--all-first-parent') out.allFirstParent = true
    else if (arg === '--root') out.root = resolve(argv[++i] ?? usage('--root needs a directory'))
    else usage(`Unknown argument: ${arg}`)
  }
  return out
}

/** git's own stderr, or the error's message when git never ran. */
function gitError(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr
  const text = stderr ? String(stderr) : error instanceof Error ? error.message : String(error)
  return text.trim().replace(/\s*\n\s*/g, '; ')
}

const args = parseArgs(process.argv.slice(2))
if (!existsSync(args.root)) usage(`--root ${args.root} does not exist`)
const git = gitIn(args.root)
const range = args.range ?? 'HEAD'
let shallow
try {
  shallow = git('rev-parse', '--is-shallow-repository') === 'true'
} catch (error) {
  usage(`git could not read ${args.root}: ${gitError(error)}`)
}
let messages
try {
  messages = firstParentMessages(git, range, args.allFirstParent)
} catch (error) {
  usage(
    `git could not list the range ${range}: ${gitError(error)}` +
      (shallow ? ' (this is a shallow clone; fetch full history, in CI fetch-depth: 0)' : ''),
  )
}
if (shallow) console.error('warning: this is a shallow clone, so the report may miss history; fetch full history (in CI, fetch-depth: 0)')
// A shallow clone cuts merges' parents, so no merges there calls for full
// history, not --all-first-parent; its own warning says so.
let firstParentCount: number | null = null
if (!args.allFirstParent && !shallow && messages.length === 0) {
  try {
    firstParentCount = Number(git('rev-list', '--first-parent', '--count', range))
  } catch (error) {
    usage(`git could not count the commits in ${range}: ${gitError(error)}`)
  }
}
const report = summarizeReviewRecords(
  messages.map(({ commit, subject, message }) => ({ commit, subject, record: parseReviewRecord(message) })),
  { range: args.range, minClassCount: args.minClassCount, shallow, firstParentCommits: firstParentCount },
)
const hint = squashMergeHint(report, { allFirstParent: args.allFirstParent })
if (hint) console.error(`warning: ${hint}`)
process.stdout.write(
  args.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : `${reviewReportText(report, { allFirstParent: args.allFirstParent })}\n`,
)
