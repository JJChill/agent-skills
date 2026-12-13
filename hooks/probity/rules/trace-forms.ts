/**
 * The name forms and deny-reason predicates a Probity trace is read
 * with, shared by the judge report (`judge-report.ts`) and the decision
 * line (`decision-line.ts`). It imports nothing, because the hook loads
 * the decision line on every call and the gates and Kotlin rules cost
 * tens of milliseconds more to load.
 */

/** A task name, note kind or judge label as printed; anything else becomes {@link OTHER}. */
export const NAME = /^[A-Za-z][\w.:()-]{0,79}$/
/** A rule name that is a wrapper chain, such as `characterizationTest(mutationProbe(enforceTdd))`. */
export const CHAIN = /^[\w().:-]{1,400}$/
/** One part of a judge label (`judge`, `model`, `effort`), checked before they are joined. */
export const PART = /^[A-Za-z][\w.-]{0,79}$/
/** What a name of no allowed form is written as. */
export const OTHER = '(other)'

/** The trace note on the pass of a rule started before the engine reached it. */
export const STARTED_EARLY_NOTE = 'started-early' as const

/**
 * Why `withKotlinFastPath` sent a write it could read to the
 * judge: the first check, in the order it runs them, the write failed.
 * The judge's pass carries `kotlin-fast-path-declined:<reason>`, so a
 * report can count which check turns single-test writes away.
 */
export const KOTLIN_FAST_PATH_DECLINE_REASONS = [
  'not-insert-only',
  'existing-test-changed',
  'no-new-test',
  'several-new-tests',
  'duplicates-existing-test',
  'new-test-outside-insertion',
  'disabling-control-added',
  'test-container-header-changed',
  'shadows-existing-test-identifier',
  'test-not-in-top-level-class',
  'test-class-disabled',
  'new-file-not-one-class',
  'new-file-extra-functions',
  'new-test-class-extra-members',
  'new-class-placement-ambiguous',
  'insertion-has-other-code',
] as const

/** Kind prefix of the note naming one of {@link KOTLIN_FAST_PATH_DECLINE_REASONS}. */
export const KOTLIN_FAST_PATH_DECLINED_NOTE = 'kotlin-fast-path-declined:'

/**
 * The note kinds this package's rules write. Only these print, since a
 * kind from a project's own rule could name its code; the decline
 * reasons are closed the same way.
 */
export const NOTE_KINDS: readonly string[] = [
  'fast-path', 'mechanical-edit', 'no-wording-change', 'mutation-probe', 'characterization', 'characterization-resolved',
  'extraction-under-green', 'kotlin-fast-path-unavailable', STARTED_EARLY_NOTE,
]

// Reasons Probity's verdict plumbing produces when the AI judge never
// returned a verdict at all — the validator's raw output was not JSON,
// had the wrong shape, or the SDK stream produced no result. None of
// these is a code-policy judgment of the pending write. The
// "<name> judge unavailable" form comes from this package's own judges
// (rules/kiro-judge.ts): the judge could not be started or answered
// nothing.
export const JUDGE_FAILURE_REASON =
  /^(?:could not parse verdict from validator output|validator returned unexpected shape|expected string result from validator|no result message received|enforceTdd: no AI agent available|\w+ judge unavailable)/

// Judge failures that mean "no service": nothing to retry against this
// judge, so a judge chain moves on to the next one.
const JUDGE_UNAVAILABLE_REASON =
  /^(?:\w+ judge unavailable|no result message received|expected string result from validator|enforceTdd: no AI agent available)/

// Provider messages that mean "no service" rather than "bad output":
// spend/credit limits, quota, rate limits, and auth failures.
export const PROVIDER_UNAVAILABLE =
  /spend limit|usage[- ]credits|credit balance|out of credits|quota|rate[- ]limit|too many requests|overloaded|unauthori[sz]ed|authentication|invalid api key|\b(?:401|403|429|529)\b/i

/** What the judge printed, from a judge-failure reason: the text after its fixed opening. */
export function judgeOutput(reason: string): string {
  return reason.replace(JUDGE_FAILURE_REASON, '').replace(/^\s*:/, '').trim()
}

/**
 * Whether a verdict's reason says the judge gave no verdict because it
 * is unavailable, rather than judging the write: one of this package's
 * judges could not be started or answered nothing, the SDK stream
 * ended without a result, or the provider reports a spend limit,
 * quota, rate limit or authentication failure. Output that was simply
 * not valid JSON is not unavailability: the judge is up, and
 * `withJudgeFailureDiagnostics` asks it again.
 */
export function isJudgeUnavailable(reason: string): boolean {
  if (JUDGE_UNAVAILABLE_REASON.test(reason)) return true
  return JUDGE_FAILURE_REASON.test(reason) && PROVIDER_UNAVAILABLE.test(judgeOutput(reason))
}

// The two deny texts `withJudgeFailureDiagnostics` gives a write the
// judge did not judge. The rule name may hold brackets (a wrapped chain).
const UNJUDGED_DENY = /^Probity's AI judge \(.*?\) (?:returned no verdict|answered twice, but not in the expected format)/

/**
 * Whether a rule's deny reason says the write was not judged: the judge
 * was unavailable or gave no verdict that could be parsed, whether or
 * not `withJudgeFailureDiagnostics` rewrote the reason. A malformed
 * answer that reads as a deny is the judge's verdict, so it is not.
 * Lets a report split infrastructure failures from policy denies.
 */
export function isUnjudgedDeny(reason: string): boolean {
  return JUDGE_FAILURE_REASON.test(reason) || UNJUDGED_DENY.test(reason)
}
