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
   *  with a reason, for every finding not fixed (#263). Default false. */
  requireFindingDispositions?: boolean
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
 * selects no agent, so it is not routed at all, and a routing error
 * can't deny its merges.
 */
export function routedAgentsRequired(config: ReviewConfig): boolean {
  const option = config.record?.requireRoutedAgents
  if (option !== undefined) return option
  return Boolean(config.routes?.length || config.fallback?.length || config.always?.length)
}

const SKIP_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** `probity-review-route` prints one `agent|why` line per agent (#287), so neither field may hold these. */
export const TEXT_OUTPUT_BREAK = /[|\r\n]/
const BREAKS_TEXT = 'holds a | or a line break, which would break the agent|why lines probity-review-route prints'

/** Throws on a field the router cannot use or print; the message names the route's agent. */
export function validateReviewConfig(config: ReviewConfig): void {
  for (const list of ['always', 'fallback'] as const) {
    for (const agent of config[list] ?? []) {
      if (TEXT_OUTPUT_BREAK.test(agent)) {
        throw new Error(`Invalid review config: ${list} agent ${JSON.stringify(agent)} ${BREAKS_TEXT}`)
      }
    }
  }
  for (const route of config.routes ?? []) {
    if (TEXT_OUTPUT_BREAK.test(route.agent)) {
      throw new Error(`Invalid review route for ${JSON.stringify(route.agent)}: agent ${BREAKS_TEXT}`)
    }
    const fail = (what: string): never => {
      throw new Error(`Invalid review route for ${route.agent}: ${what}`)
    }
    if (TEXT_OUTPUT_BREAK.test(route.why)) fail(`why ${JSON.stringify(route.why)} ${BREAKS_TEXT}`)
    const { skip } = route
    if (skip === undefined || skip === 'reason' || skip === 'never') continue
    if (!Array.isArray(skip)) fail(`skip must be 'reason', 'never' or a list of kebab-case keys, not ${JSON.stringify(skip)}`)
    if (skip.length === 0) fail("an empty list would refuse every skip; write skip: 'never'")
    const seen = new Set<string>()
    for (const key of skip as unknown[]) {
      if (typeof key !== 'string' || !SKIP_KEY.test(key)) fail(`skip key ${JSON.stringify(key)} is not kebab-case (e.g. 'no-visual-change')`)
      if (seen.has(key as string)) fail(`skip key ${JSON.stringify(key)} is listed twice`)
      seen.add(key as string)
    }
  }
}
