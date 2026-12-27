/**
 * The forwarding-only block (issue #102), built once for every preset:
 * vendor adapters whose success path can't be tested offline leave the
 * TDD block and are held to `enforceForwardingOnlyAdapter` instead,
 * wrapped in the same failure diagnostics and contradiction retry as
 * the presets' other judges. Presets list it before their TDD block.
 */
import type { RuleEntry } from '@nizos/probity'

import { withContradictionRetry, withJudgeFailureDiagnostics } from '../rules/gates.js'
import { enforceForwardingOnlyAdapter } from '../rules/ports-and-adapters.js'
import { withProbeExemption } from '../rules/round-trips.js'

/** The block for `globs`, or undefined when no include glob is given.
 *  `probeFiles` are the files the preset's `enforceProbeReversion` scans,
 *  where a mutation-probe marker skips the judge. */
export function vendorAdapterBlock(globs: readonly string[] = [], probeFiles?: RegExp): RuleEntry | undefined {
  if (!globs.some((glob) => !glob.startsWith('!'))) return undefined
  const [first, ...rest] = globs
  const judge = withJudgeFailureDiagnostics(withContradictionRetry(enforceForwardingOnlyAdapter()))
  return {
    files: [first!, ...rest],
    rules: [probeFiles ? withProbeExemption(judge, { filePattern: probeFiles }) : judge],
  }
}

/** `!`-negations of `globs`' includes, for the TDD block to leave them out. */
export function vendorAdapterExclusions(globs: readonly string[] = []): string[] {
  return globs.filter((glob) => !glob.startsWith('!')).map((glob) => `!${glob}`)
}
