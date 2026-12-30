#!/usr/bin/env node
/**
 * CI backstop for the review record (issue #178). The PreToolUse gate
 * (`requireReviewRecord`) only sees merges an agent runs; this checks
 * history, so it also covers merges made in a web UI, by a human, as a
 * squash, or hidden inside a script.
 *
 * Usage (from the project root, next to probity.config.ts):
 *
 *   npx probity-review-record --range <base>..<head>
 *                             [--routed-range <before>..<head>]
 *                             [--config probity.config.ts] [--root .]
 *                             [--all-first-parent]
 *
 * --range: every merge commit on the first-parent line (the merges INTO
 * the branch) whose own diff (first parent → merge) touches
 * `review.record.enforceForPaths` must carry a valid record. Start it at
 * adoption: earlier merges are not judged. `--all-first-parent` also
 * checks non-merge first-parent commits, for squash-merge workflows.
 *
 * --routed-range (issue #181): with `record.requireRoutedAgents` (on by
 * default when the config has routes, a fallback or always agents; issue
 * #264), the commits in this range must also list every agent the
 * CURRENT routes select for their diff. Give it only the newly pushed commits
 * (`${{ github.event.before }}..HEAD`): re-routing old merges with
 * today's routes would fail every merge made before a route was added.
 * An all-zero start (a new branch or force push) skips these checks.
 * They include each route's `skip` policy (issue #264): a routed agent
 * recorded as skipped against it fails the commit. `record.deviceCheck`
 * (issue #262) is judged in this range too.
 *
 * `record.requireFindingDispositions` (issue #263) is judged on every
 * commit in --range, since it reads only the record, not today's routes:
 * start the range where the option was turned on.
 *
 * Exit codes: 0 all records valid, 1 a record is missing, malformed or
 * incomplete, 2 usage or config error.
 */
import { resolve } from 'node:path'

import { obligationsOf } from '../rules/review-obligations.js'
import { deviceCheckProblems, findingDispositionProblems, missingObligations, parseReviewRecord, routedAgentProblems } from '../rules/review-record.js'
import { routedAgentsRequired } from '../rules/review-config.js'
import { collectDiff, rootWarning, routeReview } from '../rules/review-router.js'
import { firstParentCommits as listFirstParent, gitIn } from './first-parent.js'
import { loadReview } from './load-review.js'

type Args = { range?: string; routedRange?: string; config?: string; root: string; allFirstParent: boolean }

function usage(message: string): never {
  console.error(
    `${message}\nUsage: probity-review-record --range <base>..<head> [--routed-range <before>..<head>] ` +
      '[--config <path>] [--root <dir>] [--all-first-parent]',
  )
  process.exit(2)
}

function parseArgs(argv: string[]): Args {
  const out: Args = { root: process.cwd(), allFirstParent: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--range') out.range = argv[++i]
    else if (argv[i] === '--routed-range') out.routedRange = argv[++i]
    else if (argv[i] === '--config') out.config = argv[++i]
    else if (argv[i] === '--root') out.root = resolve(argv[++i] ?? usage('--root needs a directory'))
    else if (argv[i] === '--all-first-parent') out.allFirstParent = true
    else usage(`Unknown argument: ${argv[i]}`)
  }
  if (!out.range) usage('--range is required')
  if (out.range.startsWith('-')) usage(`--range must be <base>..<head>, not ${out.range}`)
  return out
}

const args = parseArgs(process.argv.slice(2))
let loaded
try {
  loaded = await loadReview(args.root, args.config)
} catch (error) {
  usage(error instanceof Error ? error.message : String(error))
}
const { review } = loaded
const obligations = obligationsOf(loaded.config?.rules ?? [])
const requireRouted = routedAgentsRequired(review)
const routedChecks = Boolean(requireRouted || review.record?.requireObligations || review.record?.deviceCheck)
const enforce = review.record?.enforceForPaths

const git = gitIn(args.root)

function firstParentCommits(range: string): string[] {
  try {
    return listFirstParent(git, range, args.allFirstParent)
  } catch {
    usage(`git could not list the range ${range} (in CI, check out full history: fetch-depth: 0)`)
  }
}

const touchesEnforced = (commit: string): boolean => {
  if (!enforce) return true
  // The same listing as the gate's mergeFiles: names unquoted, a moved file under both paths (#385).
  const files = git('diff', '-z', '--name-only', '--no-renames', '--no-relative', '--ignore-submodules=none', `${commit}^1`, commit)
  return files.split('\0').filter(Boolean).some((file) => enforce.test(file))
}

let routed: Set<string> = new Set()
const notes: string[] = []
if (args.routedRange) {
  if (!routedChecks) {
    notes.push(
      '--routed-range given but neither requireRoutedAgents (false, or unset with no routes, fallback or always) ' +
        'nor requireObligations is on, and deviceCheck is not set: routed checks skipped.',
    )
  } else if (/^0+\.\./.test(args.routedRange)) {
    notes.push(`--routed-range ${args.routedRange} starts at the all-zero commit (new branch or force push): routed checks skipped.`)
  } else {
    routed = new Set(firstParentCommits(args.routedRange))
  }
}

const top = git('rev-parse', '--show-toplevel')
const warning = routed.size > 0 ? rootWarning(review, top) : undefined
if (warning) notes.push(`warning: ${warning}`)
let checked = 0
const failures: string[] = []
for (const commit of firstParentCommits(args.range!)) {
  if (!touchesEnforced(commit)) continue
  checked++
  const record = parseReviewRecord(git('log', '-1', '--format=%B', commit))
  const problems = [...record.errors]
  const dispositions = review.record?.requireFindingDispositions
  if (problems.length === 0 && dispositions) problems.push(...findingDispositionProblems(record, { tallies: dispositions !== 'unfixed' }))
  if (problems.length === 0 && routed.has(commit)) {
    try {
      const input = collectDiff(top, { base: `${commit}^1`, head: commit })
      const routing = routeReview(review, input, top, obligations)
      if (requireRouted) problems.push(...routedAgentProblems(record, routing))
      if (review.record?.requireObligations) problems.push(...missingObligations(record, routing))
      problems.push(...deviceCheckProblems(record, routing))
    } catch (error) {
      // Fail closed, on one line: a commit with no parent, say, can't be diffed.
      const cause = (error instanceof Error ? error.message : String(error)).split('\n')[0]
      problems.push(`could not route this commit, so its record can't be checked (${cause})`)
    }
  }
  if (problems.length > 0) {
    const subject = git('log', '-1', '--format=%h %s', commit)
    failures.push(`${subject}\n  - ${problems.join('\n  - ')}`)
  }
}

for (const note of notes) console.log(note)
if (failures.length > 0) {
  console.log(`Review record missing, malformed or incomplete on ${failures.length} of ${checked} checked commit(s):\n`)
  console.log(failures.join('\n\n'))
  process.exit(1)
}
console.log(`Review record valid on all ${checked} checked commit(s) in ${args.range}.`)
