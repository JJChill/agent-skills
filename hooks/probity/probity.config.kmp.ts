/**
 * Probity config template — Kotlin Multiplatform preset.
 *
 * Same enforcement as probity.config.kotlin.ts, recalibrated for a
 * KMP codebase with ports-and-adapters codified per feature module:
 * source sets (`commonMain`/`androidMain`/`desktopMain`/`iosMain`,
 * tests in `commonTest`/`androidHostTest`/…), core vs adapter split
 * by package (`domain`/`port`/`usecase`/`presentation` vs
 * `adapter`/`di`/`ui`), kotlin.test + hand-written fakes with NO
 * mocking library, Koin at the composition root only, and
 * acceptance tests driven through a Robot DSL at the ViewModel
 * boundary with Markdown Given/When/Then specs in docs/specs/.
 *
 * Install:
 *
 *   npm install -D @nizos/probity @jjchill/probity-rules
 *
 * The Kotlin TDD fast-path parser ships automatically as optional
 * dependencies of `@jjchill/probity-rules`. Use `npm install
 * --omit=optional` only when the deterministic fast path is not
 * required; Kotlin writes then delegate to the AI TDD rule.
 *
 * EDIT: the rule entries live in `presets/kmp.ts` (`kmpRuleEntries`).
 * The globs inside it (core/domain packages, source sets, adapter
 * packages) are calibrated to the reference codebase above — audit
 * them against your tree with `npx probity-scope-report` and adjust
 * to your layout. The optional `parity` second argument turns on the
 * per-scenario driver mapping; see the commented example in
 * presets/kmp.ts.
 *
 * Thin driving adapters are opt-in: set `drivingAdapterGlobs` to your
 * Compose screens or CLI commands (e.g. `['cli/src/main/**\/commands/**']`)
 * to have each write there judged before the TDD gate. See
 * hooks/PROBITY.md "Driving adapters by project layout".
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { claudeJudge, presetReviewRoutes, probityConfig, reviewConfig } from '@jjchill/probity-rules'
import { kmpRuleEntries, type KmpPresetOptions } from '@jjchill/probity-rules/presets/kmp'

const ROOT = dirname(fileURLToPath(import.meta.url))

// The preset's options, shared by its rules and the review routes below.
const OPTIONS: KmpPresetOptions = {}

// Review routing (hooks/probity/docs/options.md, "Review routing"):
// `npx probity-review-route` lists the reviewers a diff needs. The
// preset's routes send UI changes to design-conformance-reviewer and
// adapter changes to observability-coverage-auditor. code-reviewer runs on
// every change: it is in `always`, not `fallback`, because `fallback` runs
// only when no route fired anywhere in the merge, so a merge that also
// touched one UI file would lose it. Add your own routes after the
// preset's. The merge gate (add requireReviewRecord(review) to the rules)
// and the CI job's `probity-review-record --routed-range` (ci/ templates)
// each require the routed reviewers in every merge's record. To keep
// routing advisory, add `record: { requireRoutedAgents: false }`.
export const review = reviewConfig({
  routes: [...presetReviewRoutes('kmp', OPTIONS)],
  always: ['agent-skills:code-reviewer'],
})

// probityConfig is defineConfig plus a judging-task label on every rule,
// rules you add here included (hooks/PROBITY.md, "Choosing the AI judge").
export default probityConfig({
  rules: kmpRuleEntries(ROOT, OPTIONS),
  // The installed Claude Code judges, not the copy bundled with Probity's
  // Agent SDK, on the model the judge's rules were measured on: unpinned,
  // it runs on whatever the CLI defaults to, and Sonnet let about a
  // quarter of Opus's TDD denials through (hooks/PROBITY.md, "Choosing
  // the AI judge"). Change the model only after measuring it there.
  ai: claudeJudge({ model: 'claude-opus-5-5' }),
  // To judge on kiro-cli, falling back to the Claude judge where
  // kiro-cli is missing or down, import { judgeChain, kiroJudge } too and
  // use instead:
  //   ai: judgeChain([kiroJudge(), claudeJudge({ model: 'claude-opus-5-5' })]),
})
