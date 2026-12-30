import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'

import type { Rule, RuleEntry, RuleResult } from '@nizos/probity'

import { gitSubcommand } from './commit-target.js'
import { DEFAULT_PROTECTED_BRANCHES, type PairedSpecs, type ReviewConfig, routedAgentsRequired, validateReviewConfig } from './review-config.js'
import { obligationsOf, type ReviewedExemption } from './review-obligations.js'
import { bareAgent, collectDiff, gitTop, parsePatch, routeReview, type DiffInput, type RoutedAgent, type Routing } from './review-router.js'
import { COMMAND_PREFIXES, parseShell, substitutionsIn, type SimpleCommand } from './shell-writes.js'

/**
 * Review record (issue #178): a merge into a protected branch carries git
 * trailers naming every review agent considered, so a merge that was
 * reviewed and found clean no longer looks the same as one never
 * reviewed. Grammar, one line per agent, in the message's last paragraph:
 *
 *   Reviewed-by-agent: <agent> (ran, <N> findings[, <M> fixed])
 *   Reviewed-by-agent: <agent> (ran, <N> findings: <tallies>[; <M> fixed])
 *   Reviewed-by-agent: <agent> (skipped: <reason>)
 *   Review-finding: <agent> <severity>[/<class>] deferred <#12 | group/repo#12 | group/repo!12 | PROJ-12 | URL>
 *   Review-finding: <agent> <severity>[/<class>] rejected: <reason>
 *   Review-finding: <agent> <severity>/<class> fixed
 *   Review-obligation: <id> (addressed by <agent>)
 *   Visual-check: ran (<what was captured>)
 *   Visual-check: skipped: <reason>
 *   Device-check: ran (<what and where>)
 *   Device-check: skipped: <reason>
 *
 * <tallies> is `<count> <severity>` joined by `, `, summing to N, with
 * severities from code-review-and-quality Step 4. `Review-finding:` lines
 * (#263) give what happened to each finding not fixed, other than FYI
 * notes; a critical finding can be rejected but not deferred. A class
 * (`optional/error-handling`) names the kind of finding, so a report can
 * find classes that recur; a `fixed` line exists only to carry one. They
 * are judged only with `record.requireFindingDispositions` (see
 * findingDispositionProblems).
 *
 * The same parser backs the PreToolUse gate below and the CI checker
 * (scripts/review-record.ts), so both read a record identically.
 */

export const SEVERITIES = ['critical', 'required', 'optional', 'nit', 'fyi'] as const
export type Severity = (typeof SEVERITIES)[number]

export type AgentEntry =
  | { agent: string; status: 'ran'; findings: number; fixed?: number; severities?: Partial<Record<Severity, number>> }
  | { agent: string; status: 'skipped'; reason: string }

/** `class` is present only when the line names one. */
export type FindingDisposition = { agent: string; severity: Severity; class?: string } & (
  | { disposition: 'deferred'; issue: string }
  | { disposition: 'rejected'; reason: string }
  | { disposition: 'fixed' }
)

export type DeviceCheck = { status: 'ran'; what: string } | { status: 'skipped'; reason: string }

export type ReviewRecord = {
  agents: AgentEntry[]
  obligations: { id: string; addressedBy: string }[]
  visualChecks: string[]
  /** Well-formed `Device-check:` lines (#262). */
  deviceChecks: DeviceCheck[]
  /** `Device-check:` lines in neither form, as written. Kept out of
   *  `errors`: before #262 these lines were ignored, so they count only
   *  when `record.deviceCheck` applies to the merge. */
  malformedDeviceChecks: string[]
  /** Well-formed `Review-finding:` lines. */
  findings: FindingDisposition[]
  /** Malformed `Review-finding:` lines, by bare agent when it could be
   *  read. Kept out of `errors`: before #263 these lines were ignored,
   *  so they count only with `requireFindingDispositions`. */
  findingErrors: { agent?: string; error: string }[]
  /** Every problem found; empty means the record is valid. */
  errors: string[]
}

const AGENT_KEY = 'reviewed-by-agent'
const FINDING_KEY = 'review-finding'
const OBLIGATION_KEY = 'review-obligation'
const VISUAL_KEY = 'visual-check'
const DEVICE_KEY = 'device-check'
const NAME = '[a-z0-9][a-z0-9-]*'
// A persona as launched: bare (`code-reviewer`) or with its plugin
// prefix (`agent-skills:code-reviewer`). Recorded by the bare name, so
// the record and the router compare one canonical form.
const AGENT = `(?:${NAME}:)?(${NAME})`
const NAMED_AGENT = `(?:${NAME}:)?(?<agent>${NAME})`
// `separator` is `, ` before the fixed count without tallies and `; ` with them.
const AGENT_VALUE = new RegExp(
  `^${NAMED_AGENT} \\((?:ran, (?<findings>\\d+) findings?(?:: (?<tallies>[^;()]+?))?(?:(?<separator>, |; )(?<fixed>\\d+) fixed)?` +
    `|skipped: (?<reason>\\S.*))\\)$`,
)
const FINDING_VALUE = new RegExp(`^${NAMED_AGENT} (?<severity>[^\\s/]+)(?:/(?<class>\\S*))?(?: (?<rest>.*))?$`)
const FINDING_CLASS = new RegExp(`^${NAME}$`)
// #12, group/sub/repo#12, group/repo!12 (a merge request), PROJ-123, or a URL.
const ISSUE_REFERENCE = /^(?:#\d+|[\w.-]+(?:\/[\w.-]+)+[#!]\d+|[A-Z][A-Z0-9]+-\d+|https?:\/\/\S+)$/
const ISSUE_FORMS = '#123, group/repo#123, group/repo!123, PROJ-123 or a URL'
const OBLIGATION_VALUE = new RegExp(`^(${NAME}) \\(addressed by ${AGENT}\\)$`)
const VISUAL_VALUE = /^(?:ran \(.+\)|skipped: \S.*)$/
const DEVICE_VALUE = /^(?:ran \((?<what>.*\S.*)\)|skipped: (?<reason>\S.*))$/

export const RECORD_TEMPLATE = [
  'Reviewed-by-agent: <agent> (ran, <N> findings)',
  'Reviewed-by-agent: <agent> (ran, <N> findings, <M> fixed)',
  'Reviewed-by-agent: <agent> (skipped: <reason>)',
].join('\n')

const TALLY_TEMPLATE = 'Reviewed-by-agent: <agent> (ran, <N> findings: <count> <severity>, …; <M> fixed)'

/** The `Review-finding:` lines alone, which `requireFindingDispositions: 'unfixed'` asks for. */
const FINDING_TEMPLATE = [
  `Review-finding: <agent> <severity>[/<class>] deferred <${ISSUE_FORMS}>`,
  'Review-finding: <agent> <severity>[/<class>] rejected: <reason>',
  'Review-finding: <agent> <severity>/<class> fixed',
  `(severity: ${SEVERITIES.join(', ')}; one Review-finding line per finding not fixed, except fyi; a critical one cannot be deferred; ` +
    'an optional kebab-case class may follow any severity, `optional/error-handling`; a fixed line is optional and needs a class)',
].join('\n')

export const DISPOSITION_TEMPLATE = `${TALLY_TEMPLATE}\n${FINDING_TEMPLATE}`

/** The only error of a message with no review trailers at all. */
export const NO_RECORD = 'no Reviewed-by-agent trailer in the last paragraph of the message'

/** True when the message carries no review record, as opposed to a malformed one. */
export function hasNoRecord(record: ReviewRecord): boolean {
  return record.agents.length === 0 && record.errors.length === 1 && record.errors[0] === NO_RECORD
}

const isSeverity = (word: string): word is Severity => (SEVERITIES as readonly string[]).includes(word)

/** `1 required, 3 optional` as counts by severity, or the problem with it. */
function parseTallies(text: string, findings: number, agent: string): Partial<Record<Severity, number>> | string {
  const tallies: Partial<Record<Severity, number>> = {}
  let sum = 0
  for (const part of text.split(', ')) {
    if (/^\d+ fixed$/.test(part)) return fixedAfterComma(agent)
    const tally = part.match(/^(\d+) (\S+)$/)
    if (!tally) return `malformed severity tally \`${part}\` for \`${agent}\`; write \`<count> <severity>\``
    const [, count, severity] = tally
    if (!isSeverity(severity!)) return `unknown severity \`${severity}\` for \`${agent}\`; use ${SEVERITIES.join(', ')}`
    if (tallies[severity] !== undefined) return `severity \`${severity}\` is tallied twice for \`${agent}\``
    tallies[severity] = Number(count)
    sum += Number(count)
  }
  if (sum !== findings) return `the severity tallies for \`${agent}\` sum to ${sum}, not its ${findings} findings`
  return tallies
}

function fixedAfterComma(agent: string, example?: string): string {
  return (
    `with severity tallies the fixed count follows \`; \`, not \`, \`, for \`${agent}\`` +
    (example ? `: write \`${example}\`` : ': write `(ran, <N> findings: <tallies>; <M> fixed)`')
  )
}

/** A `Review-finding:` value, or the problem with it. Severity rules that
 *  apply only with `requireFindingDispositions` (FYI, critical) are left
 *  to findingDispositionProblems. */
function parseDisposition(value: string): FindingDisposition | { agent?: string; error: string } {
  const line = `Review-finding: ${value}`
  const match = value.match(FINDING_VALUE)
  if (!match) return { error: `malformed finding line: \`${line}\`` }
  const agent = match.groups!.agent!
  const severity = match.groups!.severity!
  const findingClass = match.groups!.class
  const rest = match.groups!.rest ?? ''
  if (!isSeverity(severity)) return { agent, error: `unknown severity \`${severity}\` in \`${line}\`; use ${SEVERITIES.join(', ')}` }
  if (findingClass !== undefined && !FINDING_CLASS.test(findingClass)) {
    return { agent, error: `\`${line}\`: malformed finding class \`${findingClass}\`; write one kebab-case word after the severity, \`${severity}/error-handling\`` }
  }
  const head = { agent, severity, ...(findingClass !== undefined && { class: findingClass }) }
  if (/^fixed(?:\s|$)/.test(rest)) {
    if (rest !== 'fixed') return { agent, error: `\`${line}\`: nothing follows \`fixed\`` }
    return findingClass === undefined
      ? { agent, error: `\`${line}\`: a fixed line must name a class (\`${severity}/<class> fixed\`); without one the fixed count already says it` }
      : { ...head, disposition: 'fixed' }
  }
  const deferred = rest.match(/^deferred(?: (.*))?$/)
  if (deferred) {
    const issue = (deferred[1] ?? '').trim()
    return ISSUE_REFERENCE.test(issue)
      ? { ...head, disposition: 'deferred', issue }
      : { agent, error: `\`${line}\`: a deferred finding must name an issue (${ISSUE_FORMS})` }
  }
  if (/^rejected:\s*$/.test(rest)) return { agent, error: `\`${line}\`: a rejected finding must give a reason` }
  const rejected = rest.match(/^rejected: (?<reason>\S.*)$/)
  if (rejected) return { ...head, disposition: 'rejected', reason: rejected.groups!.reason!.trim() }
  return { agent, error: `malformed finding line: \`${line}\`; after the severity write \`deferred <issue>\` or \`rejected: <reason>\`, or \`fixed\` after a class` }
}

const TYPED_BREAK = 'holds a typed `\\n`, which is no line break; pass the message with real line breaks, or in a file'
/** Apart from the other trailers' check, since a Device-check line counts only where one is needed (#262). */
const TYPED_DEVICE_BREAK = /\\n\s*Device-check:/i

/** Parses the review trailers in a commit message's last paragraph. */
export function parseReviewRecord(message: string): ReviewRecord {
  const record: ReviewRecord = { agents: [], obligations: [], visualChecks: [], deviceChecks: [], malformedDeviceChecks: [], findings: [], findingErrors: [], errors: [] }
  const paragraphs = message.replaceAll('\r\n', '\n').trim().split(/\n[ \t]*\n/)
  const last = paragraphs.length > 1 ? paragraphs[paragraphs.length - 1]! : ''
  for (const raw of last.split('\n')) {
    const line = raw.trim()
    if (/\\n\s*(?:Reviewed-by-agent|Review-finding|Review-obligation|Visual-check|Co-Authored-By|Signed-off-by):/i.test(line)) {
      record.errors.push(`\`${line}\` ${TYPED_BREAK}`)
      continue
    }
    if (TYPED_DEVICE_BREAK.test(line)) record.malformedDeviceChecks.push(line)
    const match = line.match(/^([A-Za-z0-9-]+):\s*(.*)$/)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    const value = match[2]!.trim()
    if (key === AGENT_KEY) {
      const parsed = value.match(AGENT_VALUE)
      if (!parsed) {
        record.errors.push(`malformed reviewer line: \`${line}\``)
        continue
      }
      const { agent, findings, tallies, separator, fixed, reason } = parsed.groups as Record<string, string | undefined>
      if (record.agents.some((entry) => entry.agent === agent)) {
        record.errors.push(`\`${agent}\` is listed more than once`)
      } else if (reason !== undefined) {
        record.agents.push({ agent: agent!, status: 'skipped', reason })
      } else if (separator === '; ' && tallies === undefined) {
        record.errors.push(`malformed reviewer line: \`${line}\``)
      } else {
        const entry: AgentEntry = { agent: agent!, status: 'ran', findings: Number(findings) }
        if (fixed !== undefined) entry.fixed = Number(fixed)
        const counted =
          tallies === undefined
            ? undefined
            : separator === ', '
              ? fixedAfterComma(agent!, `(ran, ${findings} findings: ${tallies}; ${fixed} fixed)`)
              : parseTallies(tallies, entry.findings, entry.agent)
        if (typeof counted === 'string') record.errors.push(counted)
        else if (counted) entry.severities = counted
        record.agents.push(entry)
      }
    } else if (key === FINDING_KEY) {
      const parsed = parseDisposition(value)
      if ('error' in parsed) record.findingErrors.push(parsed)
      else record.findings.push(parsed)
    } else if (key === OBLIGATION_KEY) {
      const parsed = value.match(OBLIGATION_VALUE)
      if (parsed) record.obligations.push({ id: parsed[1]!, addressedBy: parsed[2]! })
      else record.errors.push(`malformed obligation line: \`${line}\``)
    } else if (key === VISUAL_KEY) {
      if (VISUAL_VALUE.test(value)) record.visualChecks.push(value)
      else record.errors.push(`malformed visual-check line: \`${line}\``)
    } else if (key === DEVICE_KEY) {
      const { what, reason } = value.match(DEVICE_VALUE)?.groups ?? {}
      if (what !== undefined) record.deviceChecks.push({ status: 'ran', what })
      else if (reason !== undefined) record.deviceChecks.push({ status: 'skipped', reason })
      else if (!TYPED_DEVICE_BREAK.test(line)) record.malformedDeviceChecks.push(line)
    }
  }
  const malformedAgent = record.errors.some((error) => error.startsWith('malformed reviewer line'))
  if (record.agents.length === 0 && !malformedAgent) {
    const earlier = paragraphs.slice(0, -1).some((paragraph) => /^\s*reviewed-by-agent:/im.test(paragraph))
    record.errors.unshift(
      earlier
        ? 'the Reviewed-by-agent trailers are not in the last paragraph; put them in one final block with ' +
            'any other trailers (Co-Authored-By, Signed-off-by), with no blank line between'
        : NO_RECORD,
    )
  }
  return record
}

// `$(cat <<'EOF' … EOF)`: the usual way an agent passes a multi-line -m.
const HEREDOC_SUBSTITUTION = /^\$\(\s*cat\s+<<-?\s*(['"]?)(\w+)\1\n([\s\S]*?)\n\2\s*\)$/

function unwrap(value: string): string {
  return value.match(HEREDOC_SUBSTITUTION)?.[3] ?? value
}

/**
 * The message a `merge` (args from the subcommand on) records: repeated
 * `-m` values joined as paragraphs, as git does, or the `-F` file read
 * relative to `dir`. Undefined when neither is given.
 */
export function mergeMessage(args: string[], dir: string): string | undefined {
  const { messages, file } = mergeMessageArgs(args)
  if (messages.length > 0) return messages.join('\n\n')
  if (file?.path === '-') return undefined // git merge has no stdin form; the gate names this
  return file === undefined ? undefined : readMessageFile(file.path, dir, [])
}

type MessageFile = { flag: string; path: string }

function mergeMessageArgs(args: string[]): { messages: string[]; file?: MessageFile } {
  const messages: string[] = []
  let file: MessageFile | undefined
  for (let k = 1; k < args.length; k++) {
    const arg = args[k]!
    if (arg === '-m' || arg === '--message') messages.push(unwrap(args[++k] ?? ''))
    else if (arg.startsWith('--message=')) messages.push(unwrap(arg.slice('--message='.length)))
    else if (/^-m./.test(arg)) messages.push(unwrap(arg.slice(2)))
    else if ((arg === '-F' || arg === '--file') && args[k + 1] !== undefined) file = { flag: arg, path: args[++k]! }
    else if (arg.startsWith('--file=')) file = { flag: '--file', path: arg.slice('--file='.length) }
  }
  return { messages, file }
}

/**
 * Why a named message file gave no message (#191). The gate runs before
 * the command, so a file the same command writes is not there yet, and a
 * `$VAR` or `~` path is never expanded.
 */
function unreadableFile({ flag, path }: MessageFile, dir: string): string {
  if (path === '-') {
    return `${flag} - reads stdin, and the gate can read stdin only from a heredoc (\`${flag} - <<'EOF' … EOF\`), not a pipe`
  }
  if (path.includes('$') || path.startsWith('~')) {
    return (
      `${flag} \`${path}\` names its file through a shell expansion ($VAR, $(…) or ~), which the gate cannot expand before ` +
      'the command runs; pass a literal path to a file written in an earlier command, or pass the message inline'
    )
  }
  const resolved = isAbsolute(path) ? path : resolve(dir, path)
  return (
    `could not read ${flag} \`${path}\`${resolved === path ? '' : ` (resolved to \`${resolved}\`)`}; ` +
    'the gate reads it before the command runs, so write the file in an earlier command, not the same one'
  )
}

/** A message file, or the heredoc on stdin for `-`. Undefined if unreadable. */
function readMessageFile(file: string, dir: string, stdin: string[]): string | undefined {
  if (file === '-') return stdin[0] // gh reads stdin; git merge never reaches here (see mergeMessage)
  try {
    return readFileSync(isAbsolute(file) ? file : resolve(dir, file), 'utf8')
  } catch {
    return undefined
  }
}

// Options of `git merge` that take the next word as their value.
const MERGE_VALUE_OPTIONS = new Set([
  '-m', '--message', '-F', '--file', '-s', '--strategy', '-X', '--strategy-option', '--cleanup', '--into-name',
])

// The other options of `git merge` the gate knows, with any value attached.
const MERGE_FLAG = new RegExp(
  // An attached value that starts with an expansion could be empty, and git
  // would then take the next word for it.
  '^(?:-[envq]|-S.*|-[mFsX][^$`\\\\\\0].*|--(?:help|abort|continue|quit|ff-only|quiet|verbose|compact-summary|gpg-sign=.*|log=.*' +
    '|(?:message|file|strategy|strategy-option|cleanup|into-name)=.*' +
    '|(?:no-)?(?:commit|edit|ff|gpg-sign|log|signoff|stat|summary|squash|verify|progress|autostash' +
    '|allow-unrelated-histories|rerere-autoupdate|overwrite-ignore|verify-signatures)))$',
  's',
)

/**
 * The branches a `merge` names and the flags it sets, apart from option
 * values. `unread` is the first argument git could take a branch or a value
 * from in a way the gate doesn't follow (#385): `-` (the previous branch),
 * grouped short options (`-qm`), or an unknown or abbreviated option.
 */
function readMergeArgs(args: string[]): { branches: string[]; flags: Set<string>; unread?: string } {
  const branches: string[] = []
  const flags = new Set<string>()
  let unread: string | undefined
  for (let k = 1; k < args.length; k++) {
    const arg = args[k]!
    if (MERGE_VALUE_OPTIONS.has(arg)) k++
    else if (!arg.startsWith('-')) branches.push(arg)
    else if (MERGE_FLAG.test(arg) || (arg.startsWith('-m') && /^\s*[^\s$`\\]/.test(unwrap(arg.slice(2))))) {
      flags.delete(arg) // keep them in the order git last read them
      flags.add(arg)
    } else unread ??= arg
  }
  return { branches, flags, unread }
}

/** Which of `names` git goes by: the last one given. */
function lastFlag(flags: Set<string>, ...names: string[]): string | undefined {
  return [...flags].filter((flag) => names.includes(flag)).at(-1)
}

/** Git and GitHub lookups the gate makes; injectable for tests. */
export type ReviewRecordGit = {
  currentBranch(dir: string): string
  /** Repo-relative files the merge would bring in. `head` is the branch the
   *  merge lands on: `HEAD`, or the branch a `git switch` earlier in the same
   *  command moves to (#195). */
  mergeFiles(dir: string, branches: string[], head?: string): string[]
  wouldFastForward(dir: string, branches: string[], head?: string): boolean
  /** #388: what `git checkout <name>` does: move to a branch or commit, or
   *  restore files and stay on the branch; undefined when git knows no such
   *  name. Optional: without it, `name` is taken for a branch. */
  checkoutKind?(dir: string, name: string): 'branch' | 'files' | undefined
  /** `repo` is the one `gh pr merge -R` names, if any (#382). */
  prFiles(pr: string | undefined, dir: string, repo?: string): string[]
  prBase(pr: string | undefined, dir: string, repo?: string): string
  /** glab (#193): the MR's target branch, files, and the target project's
   *  merge method ('merge' | 'rebase_merge' | 'ff'). Optional so existing
   *  custom adapters still type-check; missing ones use the glab defaults. */
  mrBase?(mr: string | undefined, repo: string | undefined, dir: string): string
  mrFiles?(mr: string | undefined, repo: string | undefined, dir: string): string[]
  mrMergeMethod?(mr: string | undefined, repo: string | undefined, dir: string): string
  /** #380: whether the MR has a pipeline; without one, glab merges at once. */
  mrHasPipeline?(mr: string | undefined, repo: string | undefined, dir: string): boolean
  /** #390: the MR's project (full path), head commit and squash setting. */
  mrHead?(mr: string | undefined, repo: string | undefined, dir: string): MrHead
  /** #390: the commit `project`'s submodule at `path` points at on `ref`. */
  submoduleCommit?(project: string, path: string, ref: string, dir: string): string
  /** #390: whether `commit` in `project` is, or descends from, `inside`. */
  containsCommit?(project: string, commit: string, inside: string, dir: string): boolean
  /** #227: the full ref `<branch>@{upstream}` names (`refs/remotes/origin/main`). */
  upstreamRef?(dir: string, branch: string): string
  /** #227: the full ref a merge argument names (`git rev-parse --symbolic-full-name`). */
  fullRefName?(dir: string, rev: string): string
  /** #227: the first-parent commits in `range`, newest first, each with its
   *  parents and message. Optional: an adapter without these five never
   *  exempts a fast-forward. */
  firstParentCommits?(dir: string, range: string): FirstParentCommit[]
  /** #227: the repo-relative files `commit` changes against its first parent. */
  commitFiles?(dir: string, commit: string): string[]
  /** #227: the commit id a revision names (`git rev-parse --verify <rev>^{commit}`). */
  resolveCommit?(dir: string, rev: string): string
}

export type FirstParentCommit = { commit: string; parents: string[]; message: string }

function run(command: string, args: string[], cwd: string): string {
  // A PR or MR diff can pass the 1 MiB default and fail with ENOBUFS; collectDiff allows the same.
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 }).trim()
}
/** git reading commits as they are stored: `git replace` and a grafts file can show others in their place. */
function runStored(args: string[], cwd: string): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_GRAFT_FILE: devNull },
  }).trim()
}
const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean)

export const defaultReviewRecordGit: ReviewRecordGit = {
  // Not `rev-parse --abbrev-ref`, which a tag named main or HEAD changes (#385).
  currentBranch(dir) {
    try {
      return run('git', ['symbolic-ref', 'HEAD'], dir).replace(/^refs\/heads\//, '')
    } catch {
      return run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], dir) // detached: `HEAD`
    }
  },
  // -z: git quotes a non-ASCII name otherwise. --no-renames lists a moved
  // file's old path too. The last two override `diff.relative` and
  // `diff.ignoreSubmodules` (#385).
  mergeFiles(dir, branches, head = 'HEAD') {
    const options = ['-z', '--name-only', '--no-renames', '--no-relative', '--ignore-submodules=none']
    const files = branches.flatMap((branch) => run('git', ['diff', ...options, `${head}...${branch}`], dir).split('\0'))
    return [...new Set(files.filter(Boolean))]
  },
  wouldFastForward(dir, branches, head = 'HEAD') {
    if (branches.length !== 1) return false
    try {
      if (run('git', ['config', '--get', 'merge.ff'], dir) === 'false') return false
    } catch {
      // unset: git's default allows fast-forward
    }
    try {
      run('git', ['merge-base', '--is-ancestor', head, branches[0]!], dir)
      return true
    } catch {
      return false
    }
  },
  // git takes a name for a commit first, then for the files it tracks, then
  // for a remote's branch to make a local one from.
  checkoutKind(dir, name) {
    try {
      run('git', ['rev-parse', '--verify', '--quiet', `${name}^{commit}`], dir)
      return 'branch'
    } catch {
      try {
        if (run('git', ['ls-files', '--', name], dir) !== '') return 'files'
        const remote = lines(run('git', ['for-each-ref', '--format=%(refname)', 'refs/remotes'], dir))
        return remote.some((ref) => ref.replace(/^refs\/remotes\/[^/]+\//, '') === name) ? 'branch' : undefined
      } catch {
        return undefined
      }
    }
  },
  prFiles: (pr, dir, repo) => lines(run('gh', ghArgs('diff', pr, repo, ['--name-only']), dir)),
  prBase: (pr, dir, repo) => run('gh', ghArgs('view', pr, repo, ['--json', 'baseRefName', '-q', '.baseRefName']), dir),
  upstreamRef: (dir, branch) => run('git', ['rev-parse', '--symbolic-full-name', `${branch}@{upstream}`], dir),
  fullRefName: (dir, rev) => run('git', ['rev-parse', '--symbolic-full-name', rev], dir),
  firstParentCommits(dir, range) {
    // NUL is the one byte a commit message can't hold, so a message can't
    // pass for another field. Each field ends with one.
    const fields = runStored(['log','-z', '--first-parent', '--format=%H%x00%P%x00%B', range], dir).split('\0')
    const commits: FirstParentCommit[] = []
    for (let k = 0; k + 2 < fields.length; k += 3) {
      const [commit, parents, message] = fields.slice(k, k + 3) as [string, string, string]
      if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error('unexpected git log output')
      commits.push({ commit, parents: parents.split(' ').filter(Boolean), message: message.trim() })
    }
    return commits
  },
  commitFiles: (dir, commit) =>
    runStored(['diff-tree','-r', '-z', '--name-only', `${commit}^1`, commit], dir).split('\0').filter(Boolean),
  resolveCommit: (dir, rev) => run('git', ['rev-parse', '--verify', `${rev}^{commit}`], dir),
}

/** `<group> <sub> [<id>] [-R <repo>] <extra>` as an argv, for gh (`pr`) and glab (`mr`). */
const forgeArgs = (group: 'pr' | 'mr') => (sub: string, id: string | undefined, repo: string | undefined, extra: string[]) => [
  group,
  sub,
  ...(id ? [id] : []),
  ...(repo ? ['-R', repo] : []),
  ...extra,
]
const ghArgs = forgeArgs('pr')
const glabArgs = forgeArgs('mr')
const mrView = (mr: string | undefined, repo: string | undefined, dir: string) =>
  JSON.parse(run('glab', glabArgs('view', mr, repo, ['-F', 'json']), dir)) as Record<string, unknown>

export const defaultGlab = {
  mrBase: (mr: string | undefined, repo: string | undefined, dir: string) => String(mrView(mr, repo, dir).target_branch),
  mrFiles: (mr: string | undefined, repo: string | undefined, dir: string) =>
    patchFiles(run('glab', glabArgs('diff', mr, repo, ['--raw']), dir)),
  mrMergeMethod(mr: string | undefined, repo: string | undefined, dir: string) {
    const project = mrView(mr, repo, dir).target_project_id
    const info = JSON.parse(run('glab', ['api', `projects/${String(project)}`], dir)) as { merge_method?: string }
    return String(info.merge_method)
  },
  // `pipeline`, not `head_pipeline`: the field `glab mr merge` reads.
  mrHasPipeline: (mr: string | undefined, repo: string | undefined, dir: string) => Boolean(mrView(mr, repo, dir).pipeline),
  mrHead(mr: string | undefined, repo: string | undefined, dir: string): MrHead {
    const view = mrView(mr, repo, dir) as { sha: string; squash?: boolean; squash_on_merge?: boolean; references: { full: string } }
    return { project: view.references.full.split('!')[0]!, commit: view.sha, squash: Boolean(view.squash || view.squash_on_merge) }
  },
  // GitLab's files API doesn't serve submodules; the tree lists each with its commit.
  submoduleCommit(project: string, path: string, ref: string, dir: string): string {
    const parent = path.split('/').slice(0, -1).join('/')
    for (let page = 1; ; page++) {
      const query = `path=${encodeURIComponent(parent)}&ref=${encodeURIComponent(ref)}&per_page=100&page=${page}`
      const entries = glabGet(`projects/${encodeURIComponent(project)}/repository/tree?${query}`, dir) as { type: string; path: string; id: string }[]
      const found = entries.find((entry) => entry.type === 'commit' && entry.path === path)
      if (found) return found.id
      if (entries.length < 100) throw new Error(`${project} has no submodule at ${path} on ${ref}`)
    }
  },
  containsCommit(project: string, commit: string, inside: string, dir: string): boolean {
    const refs = [commit, inside].map((ref) => `refs%5B%5D=${encodeURIComponent(ref)}`).join('&')
    return (glabGet(`projects/${encodeURIComponent(project)}/repository/merge_base?${refs}`, dir) as { id: string }).id === inside
  },
}

const glabGet = (endpoint: string, dir: string): unknown => JSON.parse(run('glab', ['api', endpoint], dir))

/**
 * Repo-relative files a raw git patch (`glab mr diff --raw`) touches, in
 * order: a deletion by its old path, a rename by its new one.
 */
export function patchFiles(patch: string): string[] {
  const files: string[] = []
  let header: string | undefined
  let from: string | undefined
  let to: string | undefined
  const flush = () => {
    if (header === undefined) return
    const fromHeader = / b\/(.*)$/.exec(header)?.[1]
    const file = to ?? from ?? fromHeader
    if (file && !files.includes(file)) files.push(file)
    header = from = to = undefined
  }
  for (const raw of patch.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('diff --git ')) {
      flush()
      header = line
    } else if (header !== undefined) {
      if (line.startsWith('rename to ')) to = unquotePath(line.slice('rename to '.length))
      else if (line.startsWith('--- a/') || line.startsWith('--- "a/')) from = unquotePath(line.slice(4)).replace(/^a\//, '')
      else if (line.startsWith('+++ ')) {
        const target = unquotePath(line.slice(4))
        if (target !== '/dev/null') to = target.replace(/^b\//, '')
      } else if (line.startsWith('@@')) flush()
    }
  }
  flush()
  return files
}

const unquotePath = (path: string) => (path.startsWith('"') ? (JSON.parse(path) as string) : path)

type Merge = {
  kind: 'git' | 'gh' | 'glab' | 'glab-api'
  dir: string
  args: string[]
  stdin: string[]
  /** git merges after a `git switch`/`git checkout` in the same command:
   *  the branch switched to (`null` when unknown, e.g. `git switch -`) and
   *  the ref to diff from. */
  switched?: Switch
  /** #388: `switched` is where it lands if a switch before it fails. */
  ifSwitchFails?: boolean
  /** #385: text in a git merge the shell could turn into another branch. */
  expands?: string
  /** #227: the whole command is this merge, in the one shape that can be exempt. */
  plainFastForward?: boolean
  /** #382: `xargs` runs it, and adds arguments from its input. */
  xargs?: boolean
  /** #388: set when a fetch earlier in the command moves refs after the gate
   *  has read them, to the local branches it moves with the remote ones. */
  fetched?: string[]
  /** #388: the local branches the command points elsewhere before this. */
  moved?: string[]
  /** #403: the project `GITLAB_REPO` names in the command. glab uses it
   *  without `-R`, and the gate's own glab doesn't see it. */
  gitlabRepo?: string
}

const THROUGH_XARGS =
  "`xargs` adds arguments the gate can't see, so it can't tell what this merges; run the merge on its own, naming the pull request, merge request or branch"

/** `unknown`: the command and the name given to it, when git would find no
 *  branch to move to by that name (#388). */
type Switch = { branch: string | null; head: string; unknown?: { sub: string; name: string } }

/** #388: what a checkout is on in the middle of a command; undefined for the
 *  branch it was on before. `now` is where it is if each switch worked,
 *  `maybe` where it may be as well, and `failed` where a failed switch left
 *  it, which nothing sees while `&&` joins the steps. */
type Place = { now?: Switch; maybe: (Switch | undefined)[]; failed: (Switch | undefined)[] }

/** The place after a step that runs even if the switches after the first `sure` failed. */
const mayHaveFailed = (place: Place, sure = 0): Place => ({ ...place, maybe: [...place.maybe, ...place.failed.slice(sure)], failed: place.failed.slice(0, sure) })

/** What a command does before a merge in it: to refs, the branches it makes
 *  `Merge.fetched` and `Merge.moved` (#388), and to the shell's `GITLAB_REPO` (#403). */
type RefChanges = { created: string[]; fetched?: string[]; moved?: string[]; gitlabRepo?: ShellVariable }

/** glab sees the value only when it is exported. */
type ShellVariable = { value: string | undefined; exported: boolean }

/** A `git branch` option that lists or deletes. */
const MAKES_NO_BRANCH = /^(?:-[dDl]|--(?:delete|list|(?:no-)?contains|(?:no-)?merged|points-at))$/

/**
 * The branch a `git switch` / `git checkout` argv (from the subcommand on)
 * moves to, or undefined when it doesn't switch branches (a path checkout).
 */
function branchSwitch(typed: string[]): Switch | undefined {
  const args = createOptionsApart(typed)
  const sub = args[0]
  if (sub === 'checkout' && args.slice(0, -1).includes('--')) return undefined // checkout [<tree>] -- <paths>; with no path it switches
  const CREATE = sub === 'switch' ? ['-c', '-C', '--orphan'] : ['-b', '-B', '--orphan']
  const VALUE = new Set(['--conflict', '--pathspec-from-file'])
  const positional: string[] = []
  let created: string | undefined
  for (let k = 1; k < args.length; k++) {
    const arg = args[k]!
    if (CREATE.includes(arg)) created = args[++k]
    else if (VALUE.has(arg)) k++
    else if (arg === '-d' || arg === '--detach') return { branch: 'HEAD', head: 'HEAD' }
    else if (arg === '-' || !arg.startsWith('-')) positional.push(arg)
  }
  if (created !== undefined) return { branch: /[$`]/.test(created) ? null : created, head: positional[0] ?? 'HEAD' }
  if (positional.length !== 1) return undefined // checkout <tree> <paths>, or nothing to switch to
  const target = positional[0]!
  if (target === 'HEAD' || target === '@') return undefined // stays on the branch
  if (target === '-') return { branch: null, head: '@{-1}' }
  if (target.startsWith('@{-')) return { branch: null, head: target }
  // `-t origin/x` makes and moves to a local `x`.
  const tracks = args.some((arg) => /^(?:-[a-z]*t[a-z]*|--track(?:=.*)?)$/.test(arg))
  return { branch: tracks ? target.replace(/^(?:refs\/)?(?:remotes\/)?[^/]+\//, '') : target, head: target }
}

/** #388: where `move` leaves a checkout: undefined when it only restores files,
 *  and an `unknown` branch when the name it gives doesn't say. */
function movesTo(move: Switch, sub: string, git: ReviewRecordGit, dir: string, created: string[], head = 'HEAD'): Switch | undefined {
  const name = move.branch
  if (name === null || name !== move.head) return move
  const unknown = { branch: null, head, unknown: { sub, name } }
  // `git switch` restores no files: it moves to the branch or fails.
  if (sub === 'switch') return /[$`]/.test(name) ? unknown : move
  if (!git.checkoutKind || created.includes(name)) return move
  const kind = git.checkoutKind(dir, name)
  if (kind === undefined) return unknown
  return kind === 'branch' ? move : undefined
}

/** #388: a `git switch` or `git checkout` argv with the option that names a
 *  new branch on its own, in its short form: `-qBx`, `--force-create=x`. */
function createOptionsApart(args: string[]): string[] {
  const [short, long] = args[0] === 'switch' ? [/^-[a-z]*?([cC])(.*)$/, /^--(force-c|cr|or)[a-z-]*(?:=(.*))?$/] : [/^-[a-z]*?([bB])(.*)$/, /^--(or)[a-z]*(?:=(.*))?$/]
  const LONG: Record<string, string> = { 'force-c': '-C', cr: '-c', or: '--orphan' }
  return args.flatMap((arg) => {
    const match = short.exec(arg) ?? long.exec(arg)
    if (!match) return [arg]
    const [, option, value] = match
    return [LONG[option!] ?? `-${option}`, ...(value ? [value] : [])]
  })
}

/** The directory `git -C <target>` runs in. git follows a symlink before a
 *  `..`, and `resolve` drops the pair as text (#385). */
function dashCDir(dir: string, target: string): string {
  if (isAbsolute(target)) return target
  const text = resolve(dir, target)
  if (!target.includes('..')) return text
  try {
    const physical = realpathSync.native(`${dir}/${target}`)
    return physical === realpathSync.native(text) ? text : physical
  } catch {
    return text
  }
}

/** The last value `words` assign to the variable `name`. */
function assigned(name: string, words: string[]): string | undefined {
  return words.filter((word) => word.startsWith(`${name}=`)).at(-1)?.slice(name.length + 1)
}

/** `GITLAB_REPO` after a step of `words` that only sets, exports or unsets variables. */
function afterShellStep(before: ShellVariable | undefined, builtin: string, words: string[]): ShellVariable | undefined {
  const value = assigned('GITLAB_REPO', words)
  if (value === undefined && !words.includes('GITLAB_REPO')) return before
  if (builtin === 'unset') return undefined
  const exports = builtin === 'export' || (builtin !== '' && words.some((word) => /^-\w*x/.test(word)))
  return { value: value ?? before?.value, exported: exports || (before?.exported ?? false) }
}

function checkedOut(git: ReviewRecordGit, dir: string): string | undefined {
  try {
    return git.currentBranch(dir)
  } catch {
    return undefined
  }
}

/** The ref a revision starts from. git names none for `origin/x~1`,
 *  `origin/x^{commit}` or `origin/x@{0}`. */
const refOf = (rev: string) => rev.replace(/(?:[~^]|@\{(?!(?:u|upstream|push)\})).*$/i, '')

/** The short name of the local branch a revision starts from, if it is one. */
const localName = (rev: string) => refOf(rev).replace(/^(?:refs\/)?heads\//, '')

/** #388: the branches a git argv (from the subcommand on) makes point somewhere
 *  else (`checkout -B`, `switch -C`, `branch -f`, a copy onto one) or frees for
 *  a new one of that name (`branch -d`, `branch -m`). */
function movedBranches(args: string[]): string[] {
  if (args[0] === 'checkout' || args[0] === 'switch') {
    const apart = createOptionsApart(args)
    return apart.slice(1).filter((_, k) => apart[k] === (args[0] === 'switch' ? '-C' : '-B'))
  }
  if (args[0] !== 'branch') return []
  const names = args.slice(1).filter((arg) => !arg.startsWith('-'))
  const has = (option: RegExp) => args.some((arg) => option.test(arg))
  if (has(/^(?:-[a-zA-Z]*[dDmM]|--(?:d|mo))/)) return names
  if (has(/^(?:-[a-zA-Z]*[cC]|--cop)/)) return names.slice(-1) // [<old>] <new>
  return has(/^(?:-[a-zA-Z]*f|--forc)/) ? names.slice(0, 1) : []
}

/** The `git merge`, `gh pr merge` and `glab mr merge` invocations in a shell
 *  command, with the directory each runs in. `outer` is the state of the
 *  command that `command` is a `$(…)` or backtick substitution of (#382). */
function findMerges(
  command: string,
  quoteAware: boolean,
  git: ReviewRecordGit,
  outer?: { dir: string; switched: Map<string, Place>; refs: RefChanges },
): Merge[] {
  const merges: Merge[] = []
  const refs: RefChanges = outer?.refs ?? { created: [] }
  const switched = outer?.switched ?? new Map<string, Place>()
  const plainFastForward = !outer && PLAIN_FAST_FORWARD.test(command)
  let dir = outer?.dir ?? process.cwd()
  let beforePipeline = new Map<string, number>() // how many failures each place held when the pipeline began
  const open: { subshell: number; outside: string }[] = [] // the subshells here, each with the directory around it
  for (const simple of parseShell(command, { quoteAware })) {
    const subshells = simple.subshells ?? []
    while (open.length > 0 && !subshells.includes(open.at(-1)!.subshell)) dir = open.pop()!.outside
    for (const subshell of subshells.slice(open.length)) open.push({ subshell, outside: dir })
    // Only the quote-aware reading looks inside: the other can end a quoted
    // message at a stray `)` and take the text after it for commands. A shell
    // that reads it that way too (bash 3.2) is left to the CI checker.
    const inside = quoteAware ? [...simple.substitutions, ...simple.expandingStdin.flatMap(substitutionsIn)] : []
    // A pipeline hides only the failures in it: `a && b | c && d` is `a && (b | c) && d`.
    if (!simple.pipedFrom && !simple.andThen) for (const [at, place] of switched) switched.set(at, mayHaveFailed(place))
    if (!simple.pipedFrom) beforePipeline = new Map([...switched].map(([at, place]) => [at, place.failed.length]))
    else for (const [at, place] of switched) switched.set(at, mayHaveFailed(place, beforePipeline.get(at)))
    for (const inner of inside) {
      if (HELP_ONLY.test(inner)) continue
      // What fails in there doesn't stop the command around it.
      const within = new Map([...switched].map(([at, place]) => [at, { ...place, failed: [] }]))
      merges.push(...findMerges(inner, quoteAware, git, { dir, switched: within, refs }))
      for (const [at, place] of within) {
        const before = switched.get(at)
        if (place.now !== before?.now) switched.set(at, { ...mayHaveFailed(place), failed: before?.failed ?? [] })
      }
    }
    const typed = skipPrefixes(simple.words)
    const xargs = basename(typed[0] ?? '') === 'xargs'
    const words = xargs ? skipPrefixes(xargsCommand(typed)) : typed
    const name = basename(words[0] ?? '')
    if (name === 'cd' && words[1]) {
      if (xargs) continue // in a child process: the shell stays where it is
      dir = isAbsolute(words[1]) ? words[1] : resolve(dir, words[1])
      continue
    }
    const sub = name === 'git' ? gitSubcommand(words.slice(1)) : undefined
    const index = sub === undefined ? 0 : words.indexOf(sub)
    const dashC = words.slice(1, index).indexOf('-C')
    const target = dashC >= 0 ? words[dashC + 2]! : undefined
    const gitDir = target ? dashCDir(dir, target) : dir
    if (sub === 'fetch' || sub === 'pull' || (sub === 'remote' && words.slice(index + 1).find((arg) => !arg.startsWith('-')) === 'update')) {
      const updated = words
        .filter((arg) => arg.includes(':')) // `<src>:<dst>`
        .map((arg) => arg.slice(arg.lastIndexOf(':') + 1).replace(/^(?:refs\/)?heads\//, ''))
      refs.created.push(...updated)
      const pulled = sub === 'pull' ? (switched.get(gitDir)?.now?.branch ?? checkedOut(git, gitDir)) : undefined
      refs.fetched = [
        ...(refs.fetched ?? []),
        ...(pulled ? [pulled] : []),
        ...updated,
      ]
    }
    refs.moved = [...(refs.moved ?? []), ...movedBranches(words.slice(index))]
    // Any start point or old name here is one git knows already.
    if (sub === 'branch' && !words.some((arg) => MAKES_NO_BRANCH.test(arg))) refs.created.push(...words.slice(index + 1).filter((arg) => !arg.startsWith('-')))
    const place = switched.get(gitDir) ?? { maybe: [], failed: [] }
    if (sub === 'merge' || sub === 'switch' || sub === 'checkout') {
      if (sub === 'merge') {
        const merge: Merge = { kind: 'git', dir: gitDir, args: words.slice(index), stdin: simple.stdin, switched: place.now, expands: simple.expands, plainFastForward, xargs, fetched: refs.fetched, moved: refs.moved }
        merges.push(merge, ...place.maybe.map((elsewhere) => ({ ...merge, switched: elsewhere, ifSwitchFails: true })))
      } else {
        // Through xargs the branch is unknown, so a later merge is enforced.
        // After `--` its input only names files to restore.
        // With `-I` it takes the place of a word, which can be the branch before a last `--`.
        const placed = words.at(-1) === '--' && typed.slice(0, typed.length - words.length).some((arg) => /^(?:-[0oprtx]*[Ii]|--replace)/.test(arg))
        const throughXargs = sub === 'checkout' && words.includes('--') && !placed ? undefined : { branch: null, head: 'HEAD' }
        const move = xargs ? throughXargs : branchSwitch(words.slice(index))
        const to = move && movesTo(move, sub, git, gitDir, refs.created, place.now?.head)
        // After `||` it is skipped when the step before it worked, and after `!` what follows runs when it fails.
        const negated = simple.words.slice(0, simple.words.length - typed.length).includes('!')
        const stays = simple.orElse || negated
        if (to) switched.set(gitDir, { now: to, maybe: stays ? [place.now] : [], failed: [...place.failed, ...(stays ? [] : [place.now]), ...place.maybe] })
        if (move?.branch && move.branch !== move.head) refs.created.push(move.branch)
      }
    } else if (name === 'gh') {
      const args = forgeMergeArgs(words, 'pr', ['merge'])
      if (args) merges.push({ kind: 'gh', dir, args, stdin: simple.stdin, xargs })
    } else if (name === '' || /^(?:export|declare|typeset|unset)$/.test(name)) {
      refs.gitlabRepo = afterShellStep(refs.gitlabRepo, name, simple.words)
    } else if (name === 'glab') {
      const exported = refs.gitlabRepo?.exported ? refs.gitlabRepo.value : undefined
      const gitlabRepo = assigned('GITLAB_REPO', simple.words.slice(0, simple.words.length - typed.length)) ?? exported
      const args = forgeMergeArgs(words, 'mr', ['merge', 'accept'])
      if (args) merges.push({ kind: 'glab', dir, args, stdin: simple.stdin, xargs, gitlabRepo })
      const { endpoint } = glabApi(words.slice(1))
      if (MERGE_ENDPOINT.test(endpoint) || TRAIN_ENDPOINT.test(endpoint)) {
        merges.push({ kind: 'glab-api', dir, args: words.slice(1), stdin: simple.stdin, xargs, gitlabRepo })
      }
    }
  }
  return merges
}

/** The argv from the merge subcommand on, when `words` is `<cli> <group>
 *  <subcommand>`. Flags may come before either word (#382); they are put
 *  after the subcommand, where the CLI reads them the same. */
function forgeMergeArgs(words: string[], group: string, subcommands: string[]): string[] | undefined {
  const early: string[] = []
  let expected = [group]
  for (let k = 1; k < words.length; k++) {
    const word = words[k]!
    if (word.startsWith('-')) {
      early.push(word)
      // A flag written apart from its value takes the next word.
      if (/^(?:-\w|--[\w-]+)$/.test(word) && !expected.includes(words[k + 1] ?? '')) early.push(...words.slice(++k, k + 1))
    } else if (!expected.includes(word)) return undefined
    else if (expected === subcommands) return [word, ...early, ...words.slice(k + 1)]
    else expected = subcommands
  }
  return undefined
}

/**
 * The only command that can fast-forward a protected branch to its upstream
 * (#227): `git merge --ff-only <ref>` after `cd <dir> &&` or with `-C <dir>`,
 * then optionally `2>&1` and a pipe into `head` or `tail`. It matches the raw
 * text, not parsed words (#229 review): git and the shell find branches in
 * places the parser doesn't (`-`, `-qm`, brace expansion, zsh globs), and a
 * merge that seems to name no branch would be checked as the upstream while
 * merging another. The directory has to be there, because the hook runs in
 * the project while the shell may be in another repository. It is absolute
 * with no `..`, which git and `resolve` read differently through a symlink.
 */
const PLAIN_FAST_FORWARD = (() => {
  const dir = String.raw`(?!\S*\.\.)/[\w./-]*`
  return new RegExp(
    String.raw`^[ \t]*(?:cd[ \t]+${dir}[ \t]*&&[ \t]*git|git[ \t]+-C[ \t]+${dir})[ \t]+merge[ \t]+--ff-only[ \t]+\w[\w./-]*` +
      String.raw`(?:[ \t]+2>&1)?(?:[ \t]*\|[ \t]*(?:head|tail)(?:[ \t]+-n?[ \t]*\d+)?)?[ \t]*$`,
  )
})()

/**
 * A whole command that only prints `gh pr merge` or `glab mr merge` help
 * (#380): an optional `cd <dir> &&`, `-R <repo>` before the subcommand, at
 * most one plain id or branch, the help flag last, then optionally `2>&1`
 * and one pipe into a reader. It matches the raw text, not parsed words,
 * because the flag can be another flag's value (`-m --help`) or be undone by
 * a later `--help=false`, which shell syntax the parser doesn't know can
 * hide. Anything else stays gated.
 */
const HELP_ONLY =
  /^[ \t]*(?:cd[ \t]+[\w./~-]+[ \t]*&&[ \t]*)?(?:(?:gh|glab)(?:[ \t]+(?:-R|--repo)[ \t]+\w[\w./-]*)?[ \t]+[pm]r(?:[ \t]+(?:-R|--repo)[ \t]+\w[\w./-]*)?[ \t]+(?:merge|accept))(?:[ \t]+\w[\w./-]*)?[ \t]+(?:--help|-h)(?:[ \t]+2>&1)?(?:[ \t]*\|[ \t]*(?:head|tail|cat|grep)(?:[ \t]+(?:[\w./-]+|'[^'\n]*'))*)?[ \t]*$/

/** The command an `xargs` argv runs: what follows its options. */
function xargsCommand(words: string[]): string[] {
  const VALUE = /^(?:-[0oprtx]*[adEIJLnPRsS]|--(?:arg-file|delimiter|max-args|max-chars|max-procs|process-slot-var))$/
  let k = 1
  while (words[k]?.startsWith('-')) k += VALUE.test(words[k]!) ? 2 : 1
  return words.slice(k)
}

function skipPrefixes(words: string[]): string[] {
  let k = 0
  while (k < words.length && (/^[A-Za-z_]\w*=/.test(words[k]!) || COMMAND_PREFIXES.has(words[k]!))) k++
  return words.slice(k)
}

/** The `gh pr merge` body: inline, or read from the named file (`file` set
 *  when one was named, so an unreadable one can be reported). The last one
 *  given counts, as in gh. */
function ghBody(argv: string[], dir: string, stdin: string[]): { body?: string; file?: MessageFile } {
  const args = separateFlags(argv, GH_VALUE)
  let out: { body?: string; file?: MessageFile } = {}
  for (let k = 1; k < args.length; k++) {
    const arg = args[k]!
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1
    const flag = eq > 0 ? arg.slice(0, eq) : arg
    if (!GH_VALUE.has(flag)) continue
    const value = eq > 0 ? arg.slice(eq + 1) : (args[++k] ?? '')
    if (flag === '-b' || flag === '--body') out = { body: unwrap(value) }
    else if (flag === '-F' || flag === '--body-file') {
      out = value ? { body: readMessageFile(value, dir, stdin), file: { flag, path: value } } : {}
    }
  }
  return out
}

const GH_VALUE = new Set(['-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit', '-R', '--repo'])
const GLAB_VALUE = new Set(['-m', '--message', '--sha', '--squash-message', '-R', '--repo'])

/** `argv` with each short flag and its value a word of its own: gh and glab
 *  read `-yRo/r` and `-yR=o/r` as `-y -R o/r`. `values` are the flags that
 *  take one, whose value is left as written. */
function separateFlags(argv: string[], values: Set<string>): string[] {
  const out: string[] = []
  for (let k = 0; k < argv.length; k++) {
    const arg = argv[k]!
    let flag = arg
    if (/^-\w./.test(arg)) {
      for (let at = 1; at < arg.length; at++) {
        flag = `-${arg[at]!}`
        out.push(flag)
        if (!values.has(flag)) {
          if (arg[at + 1] === '=') break // `-d=t`: the rest says true or false
          continue
        }
        if (at + 1 < arg.length) {
          out.push(arg.slice(at + 1).replace(/^=/, ''))
          flag = '' // it has its value
        }
        break
      }
    } else out.push(arg)
    if (values.has(flag) && k + 1 < argv.length) out.push(argv[++k]!)
  }
  return out
}

/** The PR (number, URL or branch) and -R repo of a `gh pr merge` argv. */
function ghTarget(argv: string[]): { pr?: string; repo?: string } {
  const args = separateFlags(argv, GH_VALUE)
  const out: { pr?: string; repo?: string } = {}
  for (let k = 1; k < args.length; k++) {
    const arg = args[k]!
    if (arg === '-R' || arg === '--repo') out.repo = args[++k]
    else if (arg.startsWith('--repo=')) out.repo = arg.slice('--repo='.length)
    else if (GH_VALUE.has(arg)) k++
    else if (!arg.startsWith('-')) out.pr ??= arg
  }
  return out
}

/** The MR (id or branch), -R repo and -m message of a `glab mr merge` argv,
 *  the auto-merge flag as written when it isn't plainly on, and whether it
 *  squashes or rebases. */
function glabMerge(argv: string[]): { mr?: string; repo?: string; message?: string; mergesNow?: string; rewrites: boolean } {
  const args = separateFlags(argv, GLAB_VALUE)
  const isTrue = (value: string | undefined) => value === undefined || /^(?:1|t|T|TRUE|true|True)$/.test(value)
  const out: { mr?: string; repo?: string; message?: string; mergesNow?: string; rewrites: boolean } = { rewrites: false }
  for (let k = 1; k < args.length; k++) {
    const arg = args[k]!
    const eq = arg.indexOf('=')
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg
    const value = flag !== arg ? arg.slice(eq + 1) : GLAB_VALUE.has(arg) ? args[++k] : undefined
    if (flag === '-m' || flag === '--message') out.message = unwrap(value ?? '')
    else if (flag === '-R' || flag === '--repo') out.repo = value
    else if (flag === '--auto-merge' || flag === '--when-pipeline-succeeds') {
      out.mergesNow = isTrue(value) ? undefined : arg
    } else if (/^(?:-s|--squash|-r|--rebase)$/.test(flag)) out.rewrites ||= isTrue(value)
    else if (!arg.startsWith('-') && out.mr === undefined) out.mr = arg
  }
  return out
}

/** #390: the line that lets a specs change with no code through. */
const NO_PAIRED_CODE = /^Paired-code: none \([^)\n]*\S[^\n]*\)[ \t]*$/m

export type MrHead = { project: string; commit: string; squash: boolean }

/** #380: GitLab's merge endpoint, any part before `/merge` perhaps in a
 *  variable or a substitution. */
const MERGE_ENDPOINT = /(?:\/merge_requests\/|[$`]).+\/merge(?:\.json)?\/*(?:\?|$)/
/** #403: the endpoint that adds a merge request to a merge train, on POST. */
const TRAIN_ENDPOINT = /\/merge_trains\/merge_requests\//

const GLAB_API_VALUE = new Set(['-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '--hostname', '--input', '--form', '--output', '--placeholder'])

/** The endpoint (empty unless the words after `glab` are an `api` call),
 *  method and parameters, from the query string and the field flags; `input`
 *  when a request body comes from a file or stdin, `host` when it names one. */
function glabApi(argv: string[]): { endpoint: string; method: string; params: URLSearchParams; input: boolean; host: boolean } {
  const args = separateFlags(argv, GLAB_API_VALUE)
  const out = { endpoint: '', method: '', params: new URLSearchParams(), input: false, host: false }
  const positional: string[] = []
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1
    const flag = eq > 0 ? arg.slice(0, eq) : arg
    if (!GLAB_API_VALUE.has(flag)) {
      if (!arg.startsWith('-')) positional.push(arg)
      continue
    }
    const value = eq > 0 ? arg.slice(eq + 1) : (args[++k] ?? '')
    if (flag === '-X' || flag === '--method') out.method = value.toUpperCase()
    else if (flag === '--input') out.input = true
    else if (flag === '--hostname') out.host = true
    else if (/^(?:-f|-F|--field|--raw-field|--form)$/.test(flag)) {
      const [name = '', ...rest] = value.split('=')
      out.params.append(name, rest.join('='))
    }
  }
  // glab sends a POST when there are fields and no method.
  out.method ||= out.input || out.params.size > 0 ? 'POST' : 'GET'
  if (positional[0] === 'api') out.endpoint = positional[1] ?? ''
  new URLSearchParams(out.endpoint.split('?')[1]).forEach((value, name) => out.params.append(name, value))
  return out
}

/** #380: why a `glab mr merge` would land outside the merge train, if it would. */
function skipsMergeTrain(mergesNow: string | undefined, hasPipeline: () => boolean): string | undefined {
  if (mergesNow !== undefined) return `\`${mergesNow}\` merges at once, outside it. Leave the flag out.`
  try {
    if (hasPipeline()) return undefined
  } catch (error) {
    return `the gate couldn't check that the merge request has a pipeline, without which glab merges outside it (${error instanceof Error ? error.message : String(error)}).`
  }
  return 'glab merges at once, outside it, while the merge request has no pipeline. Run this again once its pipeline has started.'
}

function trainViolation(base: string | undefined, skips: string): RuleResult {
  return { kind: 'violation', reason: `This project merges into ${base ?? 'a protected branch'} through its GitLab merge train, and ${skips}` }
}

function violation(target: string, problems: string[], dispositions: boolean | 'unfixed' = false): RuleResult {
  const required =
    dispositions === 'unfixed'
      ? `\nThis project also requires a disposition for each finding not fixed:\n${FINDING_TEMPLATE}`
      : dispositions
        ? `\nThis project also requires severities and dispositions:\n${DISPOSITION_TEMPLATE}`
        : ''
  return {
    kind: 'violation',
    reason:
      `Merging into ${target} needs a review record (code-review-and-quality, "Review Record"). ` +
      'Put one trailer per reviewer you considered, ran or skipped, in the LAST paragraph of the merge ' +
      'message (git merge -m/-F, gh pr merge --body, glab mr merge -m), in the same block as any Co-Authored-By line:' +
      `\n${RECORD_TEMPLATE}${required}` +
      `\nProblems: ${problems.join('; ')}.`,
  }
}

/** Routed agents (#181) the record doesn't list, ran or skipped, as problems. */
export function missingRoutedAgents(record: ReviewRecord, routing: Routing): string[] {
  const listed = new Set(record.agents.map((entry) => entry.agent))
  return routing.agents
    .filter(({ agent }) => !listed.has(bareAgent(agent)))
    .map((routed) => `the router selected \`${routed.agent}\` (${routed.why.join('; ')}) but the record does not list it; ${howToCover(routed)}`)
}

/** Missing routed agents (#181) followed by refused skips (#264): what `record.requireRoutedAgents` judges. */
export function routedAgentProblems(record: ReviewRecord, routing: Routing): string[] {
  return [...missingRoutedAgents(record, routing), ...refusedSkips(record, routing)]
}

/** `the route(s) with a skip policy that selected it (<reasons>)`, and the verb ending to agree with it. */
function policyRoutes({ why, skipWhy }: RoutedAgent): { routes: string; s: string } {
  const reasons = skipWhy ?? why
  return reasons.length === 1
    ? { routes: `the route with a skip policy that selected it (${reasons[0]})`, s: 's' }
    : { routes: `the routes with a skip policy that selected it (${reasons.join('; ')})`, s: '' }
}

function howToCover(routed: RoutedAgent): string {
  const { skip } = routed
  if (skip === undefined) return 'run it, or list it as (skipped: <reason>)'
  const { routes, s } = policyRoutes(routed)
  if (skip === 'never') return `run it: ${routes} allow${s} no skip`
  if (skip.length === 0) return `run it: ${routes} accept different skip keys with none in common`
  return `run it, or list it as (skipped: <key>) or (skipped: <key>: <explanation>) with <key> one of: ${skip.join(', ')}, as ${routes} require${s}`
}

/** `<key>`, or `<key>: ` followed by text that starts with a non-space; trailing whitespace is ignored. */
function matchesKey(reason: string, keys: string[]): boolean {
  const text = reason.trimEnd()
  return keys.some((key) => text === key || (text.startsWith(`${key}: `) && /^\S/.test(text.slice(key.length + 2))))
}

function firedOn(triggers: string[] = []): string {
  const shown = triggers.slice(0, 3).join(', ')
  return triggers.length > 3 ? `${shown} and ${triggers.length - 3} more` : shown
}

/**
 * Routed agents (#264) recorded as skipped against their routes' skip
 * policy, as problems: 'never' (or key lists that share no key) refuses
 * any skip; a key list accepts only `<key>` or `<key>: <explanation>`.
 */
export function refusedSkips(record: ReviewRecord, routing: Routing): string[] {
  return routing.agents.flatMap((routed) => {
    const { agent, skip, triggers } = routed
    if (skip === undefined) return []
    const name = bareAgent(agent)
    const entry = record.agents.find((listed) => listed.agent === name)
    if (entry?.status !== 'skipped') return []
    const had = `the record has (skipped: ${entry.reason})`
    const { routes, s } = policyRoutes(routed)
    if (skip === 'never') {
      return [`\`${name}\` must run: ${routes} allow${s} no skip (skip: never) and fired on ${firedOn(triggers)}; ${had}`]
    }
    if (skip.length === 0) {
      return [
        `\`${name}\` must run: ${routes} accept different skip keys with none in common, ` +
          `so no skip reason satisfies them all; they fired on ${firedOn(triggers)}; ${had}`,
      ]
    }
    if (matchesKey(entry.reason, skip)) return []
    return [
      `\`${name}\` is recorded as (skipped: ${entry.reason}), but ${routes} fired on ${firedOn(triggers)} ` +
        `and accept${s} a skip only as (skipped: <key>) or (skipped: <key>: <explanation>), with one space after the colon and <key> one of: ${skip.join(', ')}; ` +
        'run it, or start the reason with one of those keys',
    ]
  })
}

/** A device check (#262) the diff needs and the record doesn't account for, as problems. */
export function deviceCheckProblems(record: ReviewRecord, routing: Routing): string[] {
  const needed = routing.deviceCheck
  if (!needed) return []
  const { files, skip } = needed
  const ran = 'add `Device-check: ran (<what and where>)` once the check has run'
  const howTo =
    skip === undefined
      ? `${ran}, or \`Device-check: skipped: <reason>\``
      : skip === 'never'
        ? `${ran}; this project accepts no skip`
        : `${ran}, or \`Device-check: skipped: <key>\` or \`Device-check: skipped: <key>: <explanation>\` with <key> one of: ${skip.join(', ')}`
  if (record.malformedDeviceChecks.length > 0) {
    return record.malformedDeviceChecks.map((line) =>
      TYPED_DEVICE_BREAK.test(line) ? `\`${line}\` ${TYPED_BREAK}` : `malformed device-check line: \`${line}\`; ${howTo}`,
    )
  }
  const need = `the merge changes files that need a check on a device or against the live service (${firedOn(files)})`
  if (record.deviceChecks.length === 0) return [`${need}, but the record has no Device-check line; ${howTo}`]
  if (skip === undefined || record.deviceChecks.some(({ status }) => status === 'ran')) return []
  return record.deviceChecks.flatMap((check) => {
    if (check.status === 'ran' || (skip !== 'never' && matchesKey(check.reason, skip))) return []
    const had = `the record has \`Device-check: skipped: ${check.reason}\``
    return [skip === 'never' ? `${need}, and the check must run; ${had}; ${howTo}` : `${had}, but ${need}; ${howTo}`]
  })
}

/** Incurred obligations (#181) the record doesn't address, as problems. */
export function missingObligations(record: ReviewRecord, routing: Routing): string[] {
  return (routing.obligations ?? []).flatMap((obligation) => {
    const reviewer = bareAgent(obligation.reviewWith)
    const files = obligation.files.join(', ')
    const line = record.obligations.find((entry) => entry.id === obligation.id)
    if (!line) {
      return [
        `the diff touches files exempt under obligation \`${obligation.id}\` (${files}); ${reviewer} must confirm: ` +
          `${obligation.check}. Then add \`Review-obligation: ${obligation.id} (addressed by ${reviewer})\``,
      ]
    }
    if (line.addressedBy !== reviewer) {
      return [`obligation ${obligation.id} must be addressed by ${reviewer}, not ${line.addressedBy}`]
    }
    const entry = record.agents.find((agent) => agent.agent === reviewer)
    if (!entry) return [`obligation ${obligation.id} names ${reviewer}, but the record has no Reviewed-by-agent line for it`]
    if (entry.status === 'skipped') return [`obligation ${obligation.id} needs ${reviewer} to run, but ${reviewer} is recorded as skipped`]
    return []
  })
}

/** A `Review-finding:` line as written, for messages. */
export function findingLine(finding: FindingDisposition): string {
  const severity = finding.class === undefined ? finding.severity : `${finding.severity}/${finding.class}`
  const outcome =
    finding.disposition === 'deferred' ? `deferred ${finding.issue}` : finding.disposition === 'rejected' ? `rejected: ${finding.reason}` : 'fixed'
  return `Review-finding: ${finding.agent} ${severity} ${outcome}`
}

/**
 * With `record.requireFindingDispositions` (#263): every reviewer line
 * with findings carries severity tallies, and every finding not fixed,
 * other than FYI notes, has one well-formed deferred or rejected
 * `Review-finding:` line, so a later report can say what
 * happened to each finding, not only how many were fixed. `fixed` lines
 * are optional; they may not outnumber the fixed count, and with the
 * unfixed lines may not outnumber a severity's tally. With `tallies`
 * false (`requireFindingDispositions: 'unfixed'`), a reviewer line need
 * not carry tallies; any it gives are still checked.
 */
export function findingDispositionProblems(record: ReviewRecord, { tallies = true }: { tallies?: boolean } = {}): string[] {
  const problems = record.findingErrors.map(({ error }) => error)
  const agents = new Map(record.agents.map((entry) => [entry.agent, entry]))
  for (const agent of new Set([...record.findings, ...record.findingErrors].flatMap((line) => line.agent ?? []))) {
    const entry = agents.get(agent)
    if (!entry) problems.push(`a Review-finding line names \`${agent}\`, but the record has no Reviewed-by-agent line for it`)
    else if (entry.status === 'skipped') problems.push(`a Review-finding line names \`${agent}\`, but \`${agent}\` is recorded as skipped`)
  }
  // Judged here, not in the parser, so that with the option off these
  // lines stay as ignored as any other Review-finding line.
  for (const finding of record.findings) {
    const line = findingLine(finding)
    if (finding.severity === 'fyi') {
      problems.push(`\`${line}\`: FYI notes need no disposition; leave the line out`)
    } else if (finding.severity === 'critical' && finding.disposition === 'deferred') {
      problems.push(`\`${line}\`: a critical finding blocks the merge; fix it, or reject it with a reason if the reviewer was wrong`)
    }
  }
  for (const entry of record.agents) {
    if (entry.status !== 'ran') continue
    const { agent, findings } = entry
    const fixed = entry.fixed ?? 0
    const fyi = entry.severities?.fyi ?? 0
    const noun = (count: number) => (count === 1 ? 'finding' : 'findings')
    if (fixed > findings - fyi) {
      problems.push(
        `\`${agent}\` records ${fixed} fixed of ${findings} ${noun(findings)}` +
          (fyi > 0 ? `, ${fyi} of them FYI; FYI notes are not fixed` : ''),
      )
      continue
    }
    if (tallies && findings > 0 && !entry.severities) {
      problems.push(
        `\`${agent}\` ran with ${findings} ${noun(findings)} but gives no severity tallies; write ` +
          `\`(ran, ${findings} ${noun(findings)}: <count> <severity>, …[; <M> fixed])\``,
      )
    }
    const counted = record.findings.filter((finding) => finding.agent === agent && finding.severity !== 'fyi')
    const lines = counted.filter((finding) => finding.disposition !== 'fixed')
    const fixedLines = counted.filter((finding) => finding.disposition === 'fixed')
    if (fixedLines.length > fixed) {
      problems.push(`\`${agent}\` has ${fixedLines.length} fixed Review-finding ${fixedLines.length === 1 ? 'line' : 'lines'} but records ${fixed} fixed`)
    }
    const malformed = record.findingErrors.filter((finding) => finding.agent === agent).length
    const unfixed = findings - fyi - fixed
    if (lines.length !== unfixed) {
      problems.push(
        `\`${agent}\` has ${unfixed} unfixed ${noun(unfixed)} (${findings} found, ${fyi > 0 ? `${fyi} fyi, ` : ''}${fixed} fixed) but ` +
          `${lines.length} deferred or rejected Review-finding ${lines.length === 1 ? 'line' : 'lines'}${malformed > 0 ? `, ${malformed} malformed` : ''}; ` +
          'give each finding not fixed, other than FYI notes, one line, deferred to an issue or rejected with a reason' +
          (entry.severities
            ? ''
            : `; with no tallies every finding counts, so leave FYI notes out of the count or tally them (\`(ran, ${findings} ${noun(findings)}: <count> fyi, …; ${fixed} fixed)\`)`),
      )
    }
    for (const severity of SEVERITIES) {
      const count = lines.filter((finding) => finding.severity === severity).length
      const fixedCount = fixedLines.filter((finding) => finding.severity === severity).length
      const tallied = entry.severities?.[severity] ?? 0
      if (!entry.severities || count + fixedCount <= tallied) continue
      problems.push(
        fixedCount === 0
          ? `\`${agent}\` has ${count} unfixed \`${severity}\` ${noun(count)} but its tallies count ${tallied}`
          : `\`${agent}\` has ${count + fixedCount} \`${severity}\` Review-finding lines (${fixedCount} fixed, ${count} unfixed) but its tallies count ${tallied}`,
      )
    }
  }
  return problems
}

/** Routes what `git merge <branches>` brings in: merge-base(head, branch)..branch. */
function defaultRouteMerge(
  review: ReviewConfig,
  obligations: readonly ReviewedExemption[],
): (dir: string, branches: string[], head?: string) => Routing {
  return (dir, branches, head = 'HEAD') => {
    const top = gitTop(dir)
    const input: DiffInput = { files: [], added: {}, binary: [] }
    for (const branch of branches) {
      const base = execFileSync('git', ['merge-base', head, branch], { cwd: top, encoding: 'utf8' }).trim()
      const part = collectDiff(top, { base, head: branch })
      input.files.push(...part.files.filter((file) => !input.files.includes(file)))
      input.binary.push(...part.binary)
      for (const [file, lines] of Object.entries(part.added)) (input.added[file] ??= []).push(...lines)
    }
    return routeReview(review, input, top, obligations)
  }
}

/** Routes a PR from `gh pr diff` (no binary detection: gh's patch omits it). */
function defaultRoutePr(
  review: ReviewConfig,
  git: ReviewRecordGit,
  obligations: readonly ReviewedExemption[],
): (pr: string | undefined, dir: string, repo?: string) => Routing {
  return (pr, dir, repo) => {
    const added: Record<string, string[]> = {}
    parsePatch(run('gh', ghArgs('diff', pr, repo, []), dir), added)
    return routeReview(review, { files: git.prFiles(pr, dir, repo), added, binary: [] }, gitTop(dir), obligations)
  }
}

/** Routes an MR from `glab mr diff --raw`. */
function defaultRouteMr(
  review: ReviewConfig,
  obligations: readonly ReviewedExemption[],
): (mr: string | undefined, repo: string | undefined, dir: string) => Routing {
  return (mr, repo, dir) => {
    const patch = run('glab', glabArgs('diff', mr, repo, ['--raw']), dir)
    const added: Record<string, string[]> = {}
    parsePatch(patch, added)
    return routeReview(review, { files: patchFiles(patch), added, binary: [] }, gitTop(dir), obligations)
  }
}

/**
 * Denies a merge into a protected branch whose message lacks a valid
 * review record. Sibling of `requireGreenTestRun`: scoped by
 * `record.enforceForPaths` against the files the merge brings in, and
 * any error listing those files enforces (fail safe).
 *
 * Gated: `git merge` run directly (after `cd`, or with `git -C`) and
 * `gh pr merge` (record in `--body`/`--body-file`), and `glab mr merge`
 * or `glab mr accept` (record in `-m`/`--message`; denied when the GitLab
 * project merges fast-forward, which makes no merge commit). Each is also
 * judged inside a `$(…)` or backticks, and denied when `xargs` runs it. A
 * `--ff-only` merge to the branch's own remote-tracking upstream passes
 * when its incoming commits carry records (#227; see upstreamFastForward).
 * Not gated:
 * `--squash`, `--no-commit --no-ff`, `--abort`/`--continue`/`--quit`, `git pull`, and a
 * merge hidden inside `bash -c` or a script; the CI checker
 * (`probity-review-record`) is the backstop for those and for merges
 * made outside an agent session.
 */
export function requireReviewRecord(
  review: ReviewConfig,
  deps: {
    git?: ReviewRecordGit
    routeMerge?: (dir: string, branches: string[], head?: string) => Routing
    routePr?: (pr: string | undefined, dir: string, repo?: string) => Routing
    routeMr?: (mr: string | undefined, repo: string | undefined, dir: string) => Routing
    /** The rule entries whose exemption obligations apply (a preset's
     *  output); needed for `record.requireObligations`. */
    obligationsFrom?: readonly RuleEntry[]
  } = {},
): Rule {
  validateReviewConfig(review)
  const git = deps.git ?? defaultReviewRecordGit
  const obligations = deps.obligationsFrom ? obligationsOf(deps.obligationsFrom) : []
  const routeMerge = deps.routeMerge ?? defaultRouteMerge(review, obligations)
  const routePr = deps.routePr ?? defaultRoutePr(review, git, obligations)
  const routeMr = deps.routeMr ?? defaultRouteMr(review, obligations)
  const glab = {
    mrBase: git.mrBase ?? defaultGlab.mrBase,
    mrFiles: git.mrFiles ?? defaultGlab.mrFiles,
    mrMergeMethod: git.mrMergeMethod ?? defaultGlab.mrMergeMethod,
    mrHasPipeline: git.mrHasPipeline ?? defaultGlab.mrHasPipeline,
    mrHead: git.mrHead ?? defaultGlab.mrHead,
    submoduleCommit: git.submoduleCommit ?? defaultGlab.submoduleCommit,
    containsCommit: git.containsCommit ?? defaultGlab.containsCommit,
  }
  const options = review.record ?? {}
  const protectedBranches = options.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES
  const requireRouted = routedAgentsRequired(review)
  const dispositionProblems = (record: ReviewRecord): string[] =>
    options.requireFindingDispositions
      ? findingDispositionProblems(record, { tallies: options.requireFindingDispositions !== 'unfixed' })
      : []
  /** Record errors, plus routed agents it misses when requireRoutedAgents is on. */
  const problems = (record: ReviewRecord, route: () => Routing): string[] => {
    if (record.errors.length > 0) return record.errors
    const dispositions = dispositionProblems(record)
    if (!(requireRouted || options.requireObligations || options.deviceCheck)) return dispositions
    if (options.requireObligations && !deps.obligationsFrom) {
      return [
        ...dispositions,
        'record.requireObligations is on, but the rule has no obligations to check: use requireReviewRecord(review, { obligationsFrom: <your rule entries> })',
      ]
    }
    try {
      const routing = route()
      return [
        ...dispositions,
        ...(requireRouted ? routedAgentProblems(record, routing) : []),
        ...(options.requireObligations ? missingObligations(record, routing) : []),
        ...deviceCheckProblems(record, routing),
      ]
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error)
      // Offered only where it would help: the device check routes the merge too.
      const optOut = requireRouted && !options.deviceCheck ? '; or set `review.record.requireRoutedAgents: false` to stop checking routed reviewers' : ''
      return [
        `could not route the merge to check its reviewers${options.deviceCheck ? ' and device check' : ''} (${cause}). If this is a shallow clone, fetch full history (\`git fetch --unshallow\`)${optOut}`,
      ]
    }
  }
  const touchesEnforced = (list: () => string[]): boolean => {
    if (!options.enforceForPaths) return true
    try {
      return list().some((file) => options.enforceForPaths!.test(file))
    } catch {
      return true
    }
  }

  return async function requireReviewRecord(action): Promise<RuleResult> {
    if (action.kind !== 'command' || !/\b(merge|accept|merge_trains)\b/.test(action.command)) return { kind: 'pass' }
    if (HELP_ONLY.test(action.command)) return { kind: 'pass' }
    // Shells disagree on where a `$(…)` ends, so both readings have to pass.
    const plain = findMerges(action.command, false, git)
    const quoteAware = findMerges(action.command, true, git)
    const same = JSON.stringify(plain) === JSON.stringify(quoteAware)
    for (const merge of same ? plain : [...quoteAware, ...plain]) {
      const result =
        merge.kind === 'git'
          ? judgeGitMerge(merge)
          : merge.kind === 'gh'
            ? judgeGhMerge(merge)
            : merge.kind === 'glab'
              ? judgeGlabMerge(merge)
              : judgeGlabApiMerge(merge)
      if (result?.kind === 'violation' && merge.ifSwitchFails) {
        return { ...result, reason: `${result.reason}\nIf the \`git switch\` or \`git checkout\` before it fails, this merge still runs, on the branch checked out until then. Join them with \`&&\` to rule that out.` }
      }
      if (result) return result
    }
    return { kind: 'pass' }
  }

  function judgeGitMerge(merge: Merge): RuleResult | undefined {
    const { dir, args, switched } = merge
    const { branches, flags, unread } = readMergeArgs(args)
    // Not a merge that lands, if the gate has read the whole command: another
    // word could undo the option (`--squash --no-squash`).
    const literal = !branches.some((name) => /[$`\\]/.test(name)) // `"$X"` could hold an option
    const readable = unread === undefined && merge.expands === undefined && literal && !merge.xargs
    const squash = lastFlag(flags, '--squash', '--no-squash') === '--squash'
    if (readable && (squash || ['--help', '--abort', '--continue', '--quit'].some((flag) => flags.has(flag)))) return undefined
    let branch: string | undefined
    if (switched) {
      branch = switched.branch ?? undefined // switched to an unknown branch: enforce (fail safe)
    } else {
      try {
        branch = git.currentBranch(dir)
      } catch {
        branch = undefined // unknown: enforce (fail safe)
      }
    }
    if (branch !== undefined && !protectedBranches.includes(branch)) return undefined
    const target = branch ?? 'the current branch'
    const head = switched?.head ?? 'HEAD'
    if (merge.xargs) return violation(target, [THROUGH_XARGS])
    if (unread !== undefined) {
      return violation(target, [
        `the gate can't tell which branch \`${unread}\` makes git merge; name each branch in full, and write each option on its own and unabbreviated (\`-q -m "…"\`, not \`-qm "…"\`)`,
      ])
    }
    if (merge.expands !== undefined) {
      return violation(target, [
        `the shell can expand \`${merge.expands}\` into words the gate can't see, such as another branch; quote it, or write the value out`,
      ])
    }
    const incoming = branches.length > 0 ? branches : [head === 'HEAD' ? '@{upstream}' : `${head}@{upstream}`]
    const { fetched } = merge
    const moved = fetched && incoming.find((name) => movedByFetch(dir, name, fetched))
    if (moved !== undefined) {
      // Never `true` here: a command with a fetch in it isn't the exempt form.
      const upstream = flags.has('--ff-only') ? upstreamFastForward(merge, branch, head) : undefined
      return violation(target, [
        typeof upstream === 'string'
          ? upstream
          : `the fetch before it can move \`${moved}\`, so the gate can't tell what this merges; run the fetch in a command of its own, then the merge`,
      ])
    }
    // A `"$B"` in there could be any branch.
    const repointed = incoming.find((name) => (switched && name.startsWith('@{-')) || merge.moved?.some((branch) => /[$`]/.test(branch) || branch === localName(name)))
    if (repointed !== undefined) {
      return violation(target, [
        `a step earlier in the command moves \`${repointed}\`, so the gate can't tell what this merges; run that step in a command of its own, then the merge`,
      ])
    }
    if (!touchesEnforced(() => git.mergeFiles(dir, incoming, head))) return undefined
    if (switched?.unknown) {
      const { sub, name } = switched.unknown
      return violation(target, [
        `the gate can't tell what \`git ${sub} ${name}\` moves to; write the branch name out, and run the ${sub}, with any fetch it needs, in a command of its own, then the merge`,
      ])
    }
    const ff = lastFlag(flags, '--no-ff', '--ff', '--ff-only')
    const ffOnly = ff === '--ff-only'
    // Left to the CI checker, unless it could fast-forward: git then moves the
    // branch all the same.
    if (literal && ff === '--no-ff' && lastFlag(flags, '--no-commit', '--commit') === '--no-commit') return undefined
    if (ffOnly || (ff !== '--no-ff' && safeFastForward(dir, incoming, head))) {
      const upstream = ffOnly ? upstreamFastForward(merge, branch, head) : undefined
      if (upstream === true) return undefined
      return violation(target, [
        upstream ??
          'a fast-forward merge creates no commit to hold the record; merge with `git merge --no-ff <branch> -m "…"`',
      ])
    }
    const message = mergeMessage(args, dir)
    if (message === undefined) {
      const { file } = mergeMessageArgs(args)
      return violation(target, [
        file?.path === '-'
          ? 'git merge cannot read -F - (it fails with "could not read file \'-\'"); write the message to a file for -F <file>, or pass it with -m'
          : file
            ? unreadableFile(file, dir)
            : 'no -m or -F message given',
      ])
    }
    const found = problems(parseReviewRecord(message), () => routeMerge(dir, incoming, head))
    return found.length > 0 ? violation(target, found, options.requireFindingDispositions) : undefined
  }

  function judgeGhMerge({ dir, args, stdin, xargs }: Merge): RuleResult | undefined {
    if (xargs) return violation('a protected branch', [THROUGH_XARGS])
    const { pr, repo } = ghTarget(args)
    let base: string | undefined
    try {
      base = git.prBase(pr, dir, repo)
    } catch {
      base = undefined // unknown: enforce (fail safe)
    }
    if (base !== undefined && !protectedBranches.includes(base)) return undefined
    if (!touchesEnforced(() => git.prFiles(pr, dir, repo))) return undefined
    const target = base ?? 'a protected branch'
    const { body, file } = ghBody(args, dir, stdin)
    if (body === undefined) {
      return violation(target, [file ? unreadableFile(file, dir) : 'no --body or --body-file given'])
    }
    // GitHub puts a subject above the body, so a body that is only the record ends the message (#341).
    const found = problems(parseReviewRecord(`Merge\n\n${body}`), () => routePr(pr, dir, repo))
    return found.length > 0 ? violation(target, found, options.requireFindingDispositions) : undefined
  }

  /** #390: why a specs MR can't merge yet, if it can't. */
  function unpairedSpecs(paired: PairedSpecs, rewrites: boolean, mr: string | undefined, repo: string | undefined, dir: string): string | undefined {
    const { specsProject, codeProject, submodulePath, codeBranch = 'main' } = paired
    const head = glab.mrHead(mr, repo, dir)
    if (head.project.toLowerCase() !== specsProject.toLowerCase()) return undefined
    if (rewrites || head.squash) {
      return `${codeProject} points at a commit of this specs merge request, and a squash or rebase lands a new commit in its place. Merge it without --squash or --rebase (in an API call, without \`squash\` or an \`--input\` body), and with squashing turned off on the merge request or in the project's settings.`
    }
    const landed = glab.submoduleCommit(codeProject, submodulePath, codeBranch, dir)
    if (glab.containsCommit(specsProject, landed, head.commit, dir)) return undefined
    return `${codeProject} ${codeBranch} has not landed this specs merge request yet: its \`${submodulePath}\` submodule points at ${landed.slice(0, 12)}, which doesn't contain the merge request's head ${head.commit.slice(0, 12)}. Merge the code merge request that points at that commit first, then this one in a separate command once it has landed. If its code has already landed and only the target branch was merged in since, or the change needs no code, such as a wording fix, say so on a line of the merge message (\`-m\`, or \`merge_commit_message\` in an API merge; a merge-train call takes no message, so use \`glab mr merge\` there):\`Paired-code: none (<reason>)\`.`
  }

  /** The refusal for a specs MR that can't merge yet, or that can't be checked. */
  function pairedViolation(paired: PairedSpecs, rewrites: boolean, mr: string | undefined, repo: string | undefined, dir: string): RuleResult | undefined {
    let unpaired: string | undefined
    try {
      unpaired = unpairedSpecs(paired, rewrites, mr, repo, dir)
    } catch (error) {
      const { specsProject, codeProject } = paired
      unpaired = `The gate couldn't check whether this is a ${specsProject} merge request that ${codeProject} has landed (${error instanceof Error ? error.message : String(error)}). Name the merge request by its number, check that \`glab\` can read both projects, and run this again.`
    }
    return unpaired ? { kind: 'violation', reason: unpaired } : undefined
  }

  /** Judged for the merge train and the paired specs: the record check doesn't read API merges. */
  function judgeGlabApiMerge({ dir, args, xargs, gitlabRepo }: Merge): RuleResult | undefined {
    const { endpoint, method, params, input, host } = glabApi(args)
    const train = TRAIN_ENDPOINT.test(endpoint)
    // GitLab merges on PUT, and adds to a train on POST.
    if ((train ? /^(?:GET|HEAD|PUT|PATCH|DELETE)$/ : /^(?:GET|HEAD|POST|PATCH|DELETE)$/).test(method)) return undefined
    const auto = params.getAll('auto_merge')
    const joins = auto.length > 0 && auto.every((value) => value === 'true')
    const skips = params.getAll('skip_merge_train').some((value) => value !== 'false')
    const outsideTrain = options.requireMergeTrain && !train && !(joins && !skips && !input)
    if (!outsideTrain && !options.pairedSpecs) return undefined
    // `:id` and `:fullpath` stand for the current repository. `glab mr view`
    // takes no numeric project, other placeholder or other host's URL.
    let named = host ? null : /^\/?projects\/(?:(?::id|:fullpath)|([^/:$]+%2F[^/:$]+))\/(?:merge_trains\/)?merge_requests\/(\d+)(?:[/?]|$)/i.exec(endpoint)
    if (named?.[1] === undefined && gitlabRepo) named = null // `:id` may stand for that project
    let repo: string | undefined
    let base: string | undefined
    try {
      if (named?.[1]) repo = decodeURIComponent(named[1])
      if (named) base = glab.mrBase(named[2], repo, dir)
    } catch {
      base = undefined // unknown: enforce (fail safe)
    }
    if (base !== undefined && !protectedBranches.includes(base)) return undefined
    if (!outsideTrain && options.pairedSpecs) {
      const { specsProject } = options.pairedSpecs
      if (xargs) {
        return {
          kind: 'violation',
          reason: `\`xargs\` adds arguments the gate can't see to this API call, so it can't check whether it merges a ${specsProject} merge request whose code has landed. Merge with \`glab mr merge <number> -R <group>/<project>\` instead.`,
        }
      }
      // GitLab uses the last message given, and takes none for a merge train.
      const messages = train ? [] : params.getAll('merge_commit_message')
      if (messages.length > 0 && messages.every((text) => NO_PAIRED_CODE.test(unwrap(text)))) return undefined
      // A request body can ask for a squash too.
      const rewrites = input || params.getAll('squash').some((value) => value !== 'false')
      if (named) return pairedViolation(options.pairedSpecs, rewrites, named[2], repo, dir)
      return {
        kind: 'violation',
        reason: `The gate can't tell which project or merge request this API call merges, so it can't check whether it is a ${specsProject} one whose code has landed. Merge with \`glab mr merge <number> -R <group>/<project>\` instead.`,
      }
    }
    const unknown = base === undefined ? " The gate couldn't look up its target branch, so it treats it as protected." : ''
    return trainViolation(
      base,
      `an API merge can land outside it unless its parameters are \`auto_merge=true\`, no \`skip_merge_train\`, and no \`--input\` body. Use \`glab mr merge\`, or add \`-F auto_merge=true\`.${unknown}`,
    )
  }

  function judgeGlabMerge({ dir, args, xargs, gitlabRepo }: Merge): RuleResult | undefined {
    if (xargs) return violation('a protected branch', [THROUGH_XARGS])
    const { mr, repo = gitlabRepo, message, mergesNow, rewrites } = glabMerge(args)
    let base: string | undefined
    try {
      base = glab.mrBase(mr, repo, dir)
    } catch {
      base = undefined // unknown: enforce (fail safe)
    }
    if (base !== undefined && !protectedBranches.includes(base)) return undefined
    const skips = options.requireMergeTrain ? skipsMergeTrain(mergesNow, () => glab.mrHasPipeline(mr, repo, dir)) : undefined
    if (skips) return trainViolation(base, skips)
    if (options.pairedSpecs && !NO_PAIRED_CODE.test(message ?? '')) {
      const unpaired = pairedViolation(options.pairedSpecs, rewrites, mr, repo, dir)
      if (unpaired) return unpaired
    }
    if (!touchesEnforced(() => glab.mrFiles(mr, repo, dir))) return undefined
    const target = base ?? 'a protected branch'
    let method: string | undefined
    try {
      method = glab.mrMergeMethod(mr, repo, dir)
    } catch {
      method = undefined // unreadable: judge the message; CI checks the result
    }
    if (method === 'ff') {
      return violation(target, [
        "the GitLab project merges fast-forward, so no merge commit holds the record; set Settings → Merge requests → Merge method to 'Merge commit' or 'Merge commit with semi-linear history'",
      ])
    }
    if (message === undefined) return violation(target, ['no -m/--message given (glab uses it as the merge commit message)'])
    const found = problems(parseReviewRecord(message), () => routeMr(mr, repo, dir))
    return found.length > 0 ? violation(target, found, options.requireFindingDispositions) : undefined
  }

  /**
   * #227: a `--ff-only` merge of a protected branch to its own
   * remote-tracking upstream brings in only commits that already landed
   * there. `true` lets it through: the command is a PLAIN_FAST_FORWARD, and
   * every incoming first-parent commit that touches enforced paths is a
   * merge with a valid record, dispositions included when the project
   * requires them. Routed agents and obligations are not checked: today's
   * routes would fail merges made before a route existed. A string says why
   * an upstream fast-forward is still denied; undefined means it isn't one,
   * and the usual fast-forward denial applies.
   */
  function upstreamFastForward(merge: Merge, branch: string | undefined, head: string): true | string | undefined {
    const { dir, args } = merge
    if (branch === undefined || branch === 'HEAD') return undefined
    if (args.some((arg) => arg === '--no-ff' || arg === '--ff')) return undefined
    const { commitFiles } = git
    if (!git.upstreamRef || !git.fullRefName || !git.firstParentCommits || !commitFiles || !git.resolveCommit) return undefined
    const named = readMergeArgs(args).branches
    if (named.length > 1) return undefined
    let upstream: string
    try {
      upstream = git.upstreamRef(dir, branch)
    } catch {
      return undefined
    }
    if (!upstream.startsWith('refs/remotes/')) return undefined // remote "." is a local branch
    // git resolves the name. The bare forms, which only ever get the message
    // below, are taken to mean this branch's upstream.
    const arg = named[0]
    if (arg !== undefined && !/^@\{(u|upstream)\}$/i.test(arg)) {
      try {
        if (git.fullRefName(dir, arg) !== upstream) return undefined
      } catch {
        return undefined
      }
    }
    const short = upstream.slice('refs/remotes/'.length)
    if (!merge.plainFastForward) {
      return `fast-forwarding ${branch} to its upstream ${short} is allowed only as a command of its own that names the upstream and the checkout, with no other option: with ${branch} checked out, run \`git fetch\` separately, then \`git -C <dir> merge --ff-only ${short}\`, where <dir> is that checkout's absolute path`
    }
    let commits: FirstParentCommit[]
    let headCommit: string
    try {
      commits = git.firstParentCommits(dir, `${head}..${upstream}`)
      headCommit = git.resolveCommit(dir, head)
    } catch (error) {
      return `could not list the commits ${short} brings in to check their review records (${error instanceof Error ? error.message : String(error)})`
    }
    if (commits.length === 0) return true // already up to date
    // The chain must grow from HEAD: otherwise the first-parent diffs don't
    // add up to what the fast-forward changes, and a commit whose first
    // parent is unreviewed work could bring that work in looking empty.
    if (commits[commits.length - 1]!.parents[0] !== headCommit) {
      return `${branch} is not on ${short}'s first-parent line, so its incoming commits' records can't show that everything it brings in was reviewed; merge it with \`git merge --no-ff ${short} -m "…"\` and a record instead`
    }
    for (const { commit, parents, message } of commits) {
      const record = parseReviewRecord(message)
      const errors = parents.length < 2 ? ['it is not a merge commit'] : [...record.errors, ...dispositionProblems(record)]
      // Files are listed only for a commit without a record: one git call each.
      if (errors.length > 0 && touchesEnforced(() => commitFiles(dir, commit))) {
        return `${commit.slice(0, 12)} on ${short} carries no valid review record (${errors[0]}), so fast-forwarding ${branch} to it would land unreviewed work; merge it with \`git merge --no-ff ${short} -m "…"\` and a record instead`
      }
    }
    return true
  }

  /** #388: whether a fetch that also moves the `local` branches can change what `name` merges. */
  function movedByFetch(dir: string, name: string, local: string[]): boolean {
    const ref = refOf(name)
    if (ref === 'FETCH_HEAD' || local.includes(localName(ref))) return true
    if (local.some((branch) => branch.includes('*') && !branch.startsWith('refs/'))) return true // `refs/heads/*:refs/heads/*`
    try {
      return git.fullRefName?.(dir, ref).startsWith('refs/remotes/') ?? false
    } catch {
      return false
    }
  }

  function safeFastForward(dir: string, branches: string[], head: string): boolean {
    try {
      return git.wouldFastForward(dir, branches, head)
    } catch {
      return false
    }
  }
}
