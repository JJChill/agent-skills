/**
 * Probity config template — Kotlin/JVM/Android preset.
 *
 * Same enforcement as probity.config.ts (see hooks/PROBITY.md) with
 * the deterministic layer swapped to Kotlin-shaped rules. Calibrated
 * against a multi-module Android codebase (Gradle per project,
 * `<module>-core` / `<module>-ui` split, Mockito-kotlin + JUnit 4,
 * AWS/Amplify/Apollo/OkHttp/Retrofit/Room vendor stack) — adjust the
 * options below to your layout.
 *
 * Install:
 *
 *   npm install -D @nizos/probity @jjchill/probity-rules
 *
 * Note Probity itself still runs on Node: the consuming Kotlin
 * project needs a one-dependency package.json next to gradlew.
 *
 * EDIT THESE OPTIONS to your layout — see presets/kotlin.ts
 * (`KotlinPresetOptions`) for the full list and every option's
 * current default:
 *   - coreGlobs        — your core modules (e.g. `*-core` of a core/ui split)
 *   - staticMockGlobs   — your test source sets
 *   - acceptanceTestGlobs / acceptanceLanguageGlobs — your spec layer
 *   - seamHint          — your ambient-effect port(s)
 *   - commitCommand      — your real Gradle test task
 *   - drivingAdapterGlobs — your Compose screens / CLI commands, held
 *                         thin (opt-in; an AI call per write), with
 *                         domainDiscriminants / coreExportsInJudge /
 *                         coreApiPaths — see hooks/PROBITY.md
 *                         "Driving adapters by project layout"
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { claudeJudge, presetReviewRoutes, probityConfig, reviewConfig } from '@jjchill/probity-rules'
import { kotlinRuleEntries, type KotlinPresetOptions } from '@jjchill/probity-rules/presets/kotlin'

const ROOT = dirname(fileURLToPath(import.meta.url))

// The preset's options, shared by its rules and the review routes below.
const OPTIONS: KotlinPresetOptions = {}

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
  routes: [...presetReviewRoutes('kotlin', OPTIONS)],
  always: ['agent-skills:code-reviewer'],
})

// probityConfig is defineConfig plus a judging-task label on every rule,
// rules you add here included (hooks/PROBITY.md, "Choosing the AI judge").
export default probityConfig({
  rules: kotlinRuleEntries(ROOT, OPTIONS),
  // The installed Claude Code judges, not the copy bundled with Probity's
  // Agent SDK, on the model the judge's rules were measured on: unpinned,
  // it runs on whatever the CLI defaults to, and Sonnet let about a
  // quarter of Opus's TDD denials through (hooks/PROBITY.md, "Choosing
  // the AI judge"). Change the model only after measuring it there.
  ai: claudeJudge({ model: 'claude-opus-5-5' }),
})
