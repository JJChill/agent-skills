/**
 * The project's review configuration: one named export in
 * probity.config.ts, read by the merge gate (`requireReviewRecord`), the
 * CI checker (`probity-review-record`) and, later, the review router.
 *
 * It sits next to the default export, not inside it, because Probity's
 * `Config` is a closed `{ rules, ai }` type:
 *
 *   export const review = reviewConfig({
 *     mainBranch: 'main',
 *     record: { enforceForPaths: /^(src|ui)\//, protectedBranches: ['main'] },
 *   })
 *
 *   export default probityConfig({
 *     rules: [...kotlinRuleEntries(ROOT), requireReviewRecord(review)],
 *   })
 */
export type ReviewRecordOptions = {
  /** Only demand a record when the merge changes a file whose
   *  repo-relative path matches. Omitted: every merge into a protected
   *  branch needs one. */
  enforceForPaths?: RegExp
  /** Branches a merge into which needs a record. Default ['main', 'master']. */
  protectedBranches?: string[]
  /** Also require every agent the router selects for the merge's diff to
   *  appear in the record, ran or skipped with a reason. Default: on when
   *  the config has `routes`, a `fallback` or `always` agents, off when it
   *  has none (#264); `false` turns it off. Read it through
   *  `routedAgentsRequired`. */
  requireRoutedAgents?: boolean
  /** Also require a `Review-obligation:` line, addressed by the declared
   *  reviewer who ran, for every exemption obligation the merge incurs.
   *  The gate needs `requireReviewRecord(review, { obligationsFrom })`.
   *  Default false. */
  requireObligations?: boolean
  /** Also require a severity tally on every reviewer line with findings,
   *  and one `Review-finding:` line, deferred to an issue or rejected
   *  with a reason, for every finding not fixed (#263). `'unfixed'` asks
   *  only for the `Review-finding:` lines, not the tallies. Default false. */
  requireFindingDispositions?: boolean | 'unfixed'
  /** Require a `Device-check:` line when the merge changes a file one of
   *  these globs matches (#262). Judged wherever the record itself is
   *  required, so the files must also match `enforceForPaths`. */
  deviceCheck?: DeviceCheckOptions
  /** Refuse a GitLab merge into a protected branch that skips the
   *  project's merge train, whatever files it changes (#380). For projects
   *  with merge trains, on GitLab 19.1 or later. Default false. */
  requireMergeTrain?: boolean
  /** Hold a GitLab merge into a protected branch of a specs repository until
   *  the code repository, which has it as a submodule, has landed the same
   *  commit (#390). Applies whatever files the merge changes. */
  pairedSpecs?: PairedSpecs
}

export type DeviceCheckOptions = {
  /** Globs, relative to `root`, for the code only a real device or the live service can prove. */
  paths: string[]
  /** What `Device-check: skipped: <reason>` may say, as a route's `skip`
   *  does for a reviewer. 'reason' (default): anything. */
  skip?: SkipPolicy
}

export type PairedSpecs = {
  /** The specs project's full path (`group/specs`). */
  specsProject: string
  /** The code project's full path (`group/code`). */
  codeProject: string
  /** Where the code project has the submodule (`specs`). */
  submodulePath: string
  /** The code project's branch that must have landed the commit. Default 'main'. */
  codeBranch?: string
}

/**
 * One routing rule: `agent` is warranted when any changed file matches
 * `paths`, OR some added line (in the files `lines` selects) matches
 * `added` and does not match `notAdded`, both tested on that same line.
 * Added lines are given without their leading `+`. Regex flags are
 * yours, so write `/…/i` for a case-insensitive route.
 */
export type ReviewRoute = {
  /** Persona to run, as launched (`code-reviewer`, `agent-skills:security-auditor`). */
  agent: string
  /** Short reason printed with the agent. */
  why: string
  /** Globs, relative to `root`, matched against changed files. */
  paths?: string[]
  added?: RegExp
  notAdded?: RegExp
  /** Which files' added lines `added` sees: 'prod' (default) is code
   *  files outside `testPaths`; 'code' adds test sources. Non-code and
   *  binary files are never grepped. */
  lines?: 'prod' | 'code'
  /** Whether `agent` may be recorded as skipped when this route fires,
   *  judged only with `record.requireRoutedAgents` (#264). 'reason'
   *  (default): any reason. 'never': it must run. A list of kebab-case
   *  keys: the skip reason must be one key, alone or followed by
   *  `: <explanation>`. */
  skip?: SkipPolicy
}

export type SkipPolicy = 'reason' | 'never' | string[]

export type ReviewConfig = {
  /** The branch reviews are measured against. Default 'main'. */
  mainBranch?: string
  /** Directory `paths` and `ignore` globs are relative to: absolute, or
   *  relative to the repository root. Default the repository root. */
  root?: string
  /** Test source paths, tested against repo-relative paths. */
  testPaths?: RegExp
  /** Files that are not code: never grepped, and they don't trigger
   *  the fallback. */
  nonCode?: RegExp
  /** Globs, relative to `root`, left out of routing entirely. */
  ignore?: string[]
  /** Count untracked, non-ignored files as fully added. Default true. */
  includeUntracked?: boolean
  routes?: ReviewRoute[]
  /** Agents warranted by every diff with changes. */
  always?: string[]
  /** Agents run when no route fired and a production code file changed.
   *  A docs- or config-only diff runs nothing. */
  fallback?: string[]
  record?: ReviewRecordOptions
}

export const DEFAULT_TEST_PATHS = /(^|\/)(test|tests|__tests__|spec)\/|\/src\/[A-Za-z]*[Tt]est\//
export const DEFAULT_NON_CODE =
  /\.(md|txt|ya?ml|json|toml|properties|lock|png|jpe?g|gif|webp|svg|ico|pdf)$/i

/** Typed identity helper, like Probity's `defineConfig`. */
export function reviewConfig(config: ReviewConfig): ReviewConfig {
  return config
}

export const DEFAULT_PROTECTED_BRANCHES = ['main', 'master']

/**
 * Whether the merge gate and `probity-review-record` judge the routed
 * agents: `record.requireRoutedAgents` when set, else whether the config
 * routes anything. A config with no routes, fallback or always agents
 * selects no agent, so unless `requireObligations` or `deviceCheck` needs
 * it, it is not routed at all, and a routing error can't deny its merges.
 */
export function routedAgentsRequired(config: ReviewConfig): boolean {
  const option = config.record?.requireRoutedAgents
  if (option !== undefined) return option
  return Boolean(config.routes?.length || config.fallback?.length || config.always?.length)
}

const SKIP_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** `probity-review-route` prints one `agent|why` line per agent (#287), so
 *  no printed field may hold a `|`, a control character (C0, DEL, C1,
 *  which covers tab, the line breaks, ESC and U+0085) or U+2028/U+2029. */
export const TEXT_OUTPUT_BREAK = /[|\p{Cc}\u2028\u2029]/u
const BREAKS_TEXT = 'holds a |, a line break or another control character, which would break the agent|why lines probity-review-route prints'

/** `text` quoted, with the characters `JSON.stringify` leaves raw (C1, U+2028, U+2029) escaped too. */
function quote(text: string): string {
  return JSON.stringify(text).replace(/[\u0080-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Throws on a field the router cannot use; the message names the route's
 * agent. An agent name that would break the text output is refused here,
 * since it can never match a record. A route's `why` is display text and
 * is checked only where it is printed (`textOutputProblems`), so a bad one
 * leaves the config loading and the merge gate working (#287).
 */
export function validateReviewConfig(config: ReviewConfig): void {
  const dispositions: unknown = config.record?.requireFindingDispositions
  if (dispositions !== undefined && dispositions !== true && dispositions !== false && dispositions !== 'unfixed') {
    throw new Error(`Invalid review config: record.requireFindingDispositions must be true, false or 'unfixed', not ${JSON.stringify(dispositions)}`)
  }
  const train: unknown = config.record?.requireMergeTrain
  if (train !== undefined && typeof train !== 'boolean') {
    throw new Error(`Invalid review config: record.requireMergeTrain must be true or false, not ${JSON.stringify(train)}`)
  }
  const paired = config.record?.pairedSpecs
  if (paired !== undefined) {
    for (const field of ['specsProject', 'codeProject', 'submodulePath', 'codeBranch'] as const) {
      const value: unknown = paired[field]
      if (field === 'codeBranch' && value === undefined) continue
      if (typeof value !== 'string' || value === '') {
        throw new Error(`Invalid review config: record.pairedSpecs.${field} must be a non-empty string, not ${JSON.stringify(value)}`)
      }
      // A URL or a .git name would match no project, and turn the check off.
      if (field.endsWith('Project') && !/^[\w.-]+(?:\/[\w.-]+)+(?<!\.git)$/.test(value)) {
        throw new Error(`Invalid review config: record.pairedSpecs.${field} must be a full project path such as group/project, not ${JSON.stringify(value)}`)
      }
    }
  }
  const device = config.record?.deviceCheck
  if (device !== undefined) {
    const paths: unknown = device?.paths
    const isGlob = (glob: unknown) => typeof glob === 'string' && glob !== ''
    if (!Array.isArray(paths) || !paths.every(isGlob) || paths.every((glob) => glob.startsWith('!'))) {
      throw new Error(`Invalid review config: record.deviceCheck.paths must be a list of globs with at least one that doesn't start with !, not ${JSON.stringify(paths)}`)
    }
    validateSkip(device.skip, (what) => {
      throw new Error(`Invalid review config: record.deviceCheck: ${what}`)
    })
  }
  for (const list of ['always', 'fallback'] as const) {
    for (const agent of config[list] ?? []) {
      if (TEXT_OUTPUT_BREAK.test(agent)) {
        throw new Error(`Invalid review config: ${list} agent ${quote(agent)} ${BREAKS_TEXT}`)
      }
    }
  }
  for (const route of config.routes ?? []) {
    if (TEXT_OUTPUT_BREAK.test(route.agent)) {
      throw new Error(`Invalid review route for ${quote(route.agent)}: agent ${BREAKS_TEXT}`)
    }
    const fail = (what: string): never => {
      throw new Error(`Invalid review route for ${route.agent}: ${what}`)
    }
    validateSkip(route.skip, fail)
  }
}

/** Calls `fail` with what is wrong with a skip policy, if anything. */
function validateSkip(skip: SkipPolicy | undefined, fail: (what: string) => never): void {
  if (skip === undefined || skip === 'reason' || skip === 'never') return
  if (!Array.isArray(skip)) fail(`skip must be 'reason', 'never' or a list of kebab-case keys, not ${JSON.stringify(skip)}`)
  if (skip.length === 0) fail("an empty list would refuse every skip; write skip: 'never'")
  const seen = new Set<string>()
  for (const key of skip as unknown[]) {
    if (typeof key !== 'string' || !SKIP_KEY.test(key)) fail(`skip key ${JSON.stringify(key)} is not kebab-case (e.g. 'no-visual-change')`)
    if (seen.has(key as string)) fail(`skip key ${JSON.stringify(key)} is listed twice`)
    seen.add(key as string)
  }
}

/**
 * The display text that `probity-review-route`'s text output cannot
 * carry: a route's `why` or an obligation's `check` holding a `|`, a
 * control character or U+2028/U+2029, one message per entry, naming it.
 * Empty when every field prints (#287).
 */
export function textOutputProblems(config: ReviewConfig, obligations: readonly { id: string; check: string }[] = []): string[] {
  return [
    ...(config.routes ?? [])
      .filter((route) => TEXT_OUTPUT_BREAK.test(route.why))
      .map((route) => `Invalid review route for ${route.agent}: why ${quote(route.why)} ${BREAKS_TEXT}`),
    ...obligations
      .filter((obligation) => TEXT_OUTPUT_BREAK.test(obligation.check))
      .map((obligation) => `Invalid review obligation ${quote(obligation.id)}: check ${quote(obligation.check)} ${BREAKS_TEXT}`),
  ]
}
