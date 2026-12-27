/**
 * Probity config template — Swift/iOS preset.
 *
 * Same enforcement stack as the Kotlin presets (see hooks/PROBITY.md),
 * recalibrated for a native iOS app: an Xcode workspace with the
 * acceptance suite in AcceptanceTests/ following the four-layer model
 * (Specs + Component test glue / Scenarios / DSL / Drivers), XCUITest
 * plus an app-hosted component-test target, MVVM view models over
 * use-case ports, and Markdown Given/When/Then specs in docs/specs/.
 * Calibrated against a production CocoaPods + SwiftPM app — adjust
 * globs and package names to your layout.
 *
 * Install:
 *
 *   npm install -D @nizos/probity @jjchill/probity-rules
 *
 * Probity runs on Node: `npm install -D @nizos/probity` (a
 * one-dependency package.json with `"type": "module"` next to the
 * xcworkspace is fine).
 *
 * EDIT: the rule entries live in `presets/swift.ts`
 * (`swiftRuleEntries`). The globs inside it (AcceptanceTests/ layers,
 * App/Sources packages) are calibrated to the reference app above —
 * audit them against your tree with `npx probity-scope-report` before
 * trusting the gate; the file's own comments flag which patterns need
 * per-project calibration (test command, driver scopes). The main code
 * globs are options: `tddGlobs`, `coreGlobs` (ports and core behavior)
 * and `adapterGlobs` (boundary observability) default to the reference
 * app's paths.
 *
 * SwiftUI views (opt-in, issue #77): set `drivingAdapterGlobs` to hold
 * views thin. Starting globs per layout, and the `domainDiscriminants`,
 * `coreExportsInJudge` and `coreApiPaths` options, are in
 * hooks/PROBITY.md, "Driving adapters by project layout".
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { claudeJudge, presetReviewRoutes, probityConfig, requireReviewRecord, reviewConfig } from '@jjchill/probity-rules'
import { swiftRuleEntries, type SwiftPresetOptions } from '@jjchill/probity-rules/presets/swift'

const ROOT = dirname(fileURLToPath(import.meta.url))

// The preset's options, shared by its rules and the review routes below.
const OPTIONS: SwiftPresetOptions = {
  // Your UI source, routed to design-conformance-reviewer (until set, only
  // resource changes are; probity-scope-report warns). With no UI source in
  // the project, set designReviewGlobs: [] instead:
  // designReviewGlobs: ['App/Sources/**/Views/**', 'App/Sources/**/*View.swift', '!**/*Tests.swift', '!**/Previews/**'],
  // drivingAdapterGlobs: ['App/Sources/**/Views/**', 'App/Sources/**/*View.swift', '!**/*Tests.swift', '!**/Previews/**'],
  // domainDiscriminants: ['role'],
  // coreExportsInJudge: true,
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
  routes: [...presetReviewRoutes('swift', OPTIONS)],
  always: ['agent-skills:code-reviewer'],
  record: { enforceForPaths: NOT_DOCS },
})

// probityConfig is defineConfig plus a judging-task label on every rule,
// rules you add here included (hooks/PROBITY.md, "Choosing the AI judge").
export default probityConfig({
  rules: [...swiftRuleEntries(ROOT, OPTIONS), requireReviewRecord(review)],
  // The installed Claude Code judges, not the copy bundled with Probity's
  // Agent SDK, on the model the judge's rules were measured on: unpinned,
  // it runs on whatever the CLI defaults to, and Sonnet let about a
  // quarter of Opus's TDD denials through (hooks/PROBITY.md, "Choosing
  // the AI judge"). Change the model only after measuring it there.
  ai: claudeJudge({ model: 'claude-opus-5-5' }),
})
