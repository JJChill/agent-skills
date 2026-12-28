/**
 * The scenario-fidelity block (issue #120), built once for the KMP,
 * Swift and JS presets: changed Covers-tagged tests are judged against
 * the scenarios they claim, on writes to acceptance tests and specs,
 * wrapped in the same failure diagnostics and contradiction retry as
 * the presets' other judges.
 */
import type { Action, Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { isUnjudgedDeny, withContradictionRetry, withJudgeFailureDiagnostics } from '../rules/gates.js'
import { enforceScenarioFidelity } from '../rules/scenario-fidelity.js'

const WIP_ROUTE =
  'If the scenario and its test both have to change, neither can match the other after one edit. ' +
  'Mark the scenario wip (`@wip` above it in a .feature file, `(wip)` right after `## Scenario` in Markdown) ' +
  'and change its text in the same edit, then the test, then remove the marker if you added it, before you ' +
  'commit: removing it judges the pair again.'

/** Adds {@link WIP_ROUTE} to a deny. Outside the contradiction retry,
 *  which reads the last sentence of the judge's own reason. */
function withWipRoute(rule: Rule): Rule {
  const wrapped = async function wipRoute(action: Action, ctx?: RuleContext): Promise<RuleResult> {
    const result = await rule(action, ctx)
    if (result.kind !== 'violation' || isUnjudgedDeny(result.reason)) return result
    return { ...result, reason: `${result.reason}\n\n${WIP_ROUTE}` }
  }
  Object.defineProperty(wrapped, 'name', { value: rule.name })
  return wrapped
}

/** The block, or none when `enabled` is false or no glob is given. */
export function scenarioFidelityBlock(
  enabled: boolean | undefined,
  globs: readonly string[],
  options: Parameters<typeof enforceScenarioFidelity>[0],
): RuleEntry[] {
  if (enabled === false || !globs.some((glob) => !glob.startsWith('!'))) return []
  const [first, ...rest] = globs
  return [
    {
      files: [first!, ...rest],
      rules: [withWipRoute(withJudgeFailureDiagnostics(withContradictionRetry(enforceScenarioFidelity(options))))],
    },
  ]
}
