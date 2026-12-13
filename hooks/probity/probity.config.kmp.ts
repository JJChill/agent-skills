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

import { claudeJudge, presetReviewRoutes, probityConfig, requireReviewRecord, reviewConfig } from '@jjchill/probity-rules'
import { kmpRuleEntries, type KmpPresetOptions } from '@jjchill/probity-rules/presets/kmp'

const ROOT = dirname(fileURLToPath(import.meta.url))

// The preset's options, shared by its rules and the review routes below.
const OPTIONS: KmpPresetOptions = {
  // Your UI source, routed to design-conformance-reviewer (until set, only
  // resource changes are; probity-scope-report warns). Narrow the example to
  // the project's screen packages: as written it also routes non-UI code in
  // the *Main source sets, such as an Android activity. With no UI source in
  // the project, set designReviewGlobs: [] instead:
  // designReviewGlobs: ['**/composeApp/src/*Main/**', '**/src/*Main/**/ui/**', '!**/*Preview*.kt'],
}

// Files whose change needs a review record: all but Markdown, plain text
// and docs/, so a documentation-only merge needs none.
const NOT_DOCS = /^(?!docs\/)(?!.*\.(md|mdx|txt|rst|adoc)$)/

// Review routing and the review record (hooks/probity/docs/options.md,
// "Review routing" and "Review record"). `npx probity-review-route` lists
// the reviewers a diff needs. The preset's routes send UI changes to
// design-conformance-reviewer and adapter changes to
// observability-coverage-auditor. code-reviewer runs on every change: it
// is in `always`, not `fallback`, because `fallback` runs only when no
// route fired anywhere in the merge, so a merge that also touched one UI
// file would lose it. Add your own routes after the preset's.
//
// A merge into main or master now needs a review record
// (`Reviewed-by-agent:` lines, code-review-and-quality Step 6) that names
// every routed reviewer, ran or skipped with a reason its route accepts.
// requireReviewRecord(review) in the rules checks this at merge time, and
// the CI job's `probity-review-record --routed-range` (ci/ templates)
// checks pushed merges. A merge that changes only Markdown or plain text,
// or only files under docs/, needs no record.
//
// To keep the record but stop requiring the routed reviewers, add
// `requireRoutedAgents: false` to `record`. To turn the gate off, drop
// requireReviewRecord(review) from the rules. Another protected branch:
// set `protectedBranches`.
export const review = reviewConfig({
  routes: [...presetReviewRoutes('kmp', OPTIONS)],
  always: ['agent-skills:code-reviewer'],
  record: { enforceForPaths: NOT_DOCS },
})

// probityConfig is defineConfig plus a judging-task label on every rule,
// rules you add here included (hooks/PROBITY.md, "Choosing the AI judge").
export default probityConfig({
  rules: [...kmpRuleEntries(ROOT, OPTIONS), requireReviewRecord(review)],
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
