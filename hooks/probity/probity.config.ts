/**
 * Probity config template for agent-skills projects — plain JS/TS
 * preset.
 *
 * Copy this file to your project root as `probity.config.ts`, install
 * the rules package and Probity itself:
 *
 *   npm install -D @nizos/probity @jjchill/probity-rules
 *
 * then wire the hook (see hooks/PROBITY.md).
 *
 * EDIT THESE OPTIONS to your layout — the defaults below describe a
 * common src/core + src/adapters project and WILL need adjusting:
 *   - coreGlobs             — where your core/domain code lives
 *   - infrastructureImports — your stack's known vendor/framework imports
 *   - specGlobs             — where your acceptance specs live
 *   - drivingAdapterGlobs   — your UI components / route handlers, held
 *                             thin (an AI call per write; [] = off)
 *   - adapterGlobs          — your adapters, routed to the observability
 *                             reviewer (default src/adapters/**; [] = off)
 *   - domainDiscriminants   — fields whose literal comparison in UI code
 *                             is a domain decision, e.g. ['role'] (off
 *                             until set; blocks free, before the AI call)
 *   - specsDir              — turns on spec-first (see the block below)
 *   - glossaryPath          — absolute path to a ubiquitous-language glossary
 *   - commitCommand / commitSuccessPattern / commitFailurePattern
 *                           — your real test command and its output shapes
 * See presets/js.ts (`JsPresetOptions`) for the full list and every
 * option's current default.
 *
 * What this preset enforces as shipped: the TDD gate on src/ and tests,
 * core purity (vendor imports, clock/random/env reads, the boundary
 * judge) on src/core and src/domain, no mocking of your own modules, the
 * Language Test on spec files, thin driving adapters, no fixed waits in
 * acceptance code, and a green test run before every commit.
 * What it does NOT enforce until you opt in: spec-first (an acceptance
 * test must cite an existing scenario; spec edits can't orphan a test;
 * commits need spec↔test parity) — set `specsDir` below; glossary
 * drift — set `glossaryPath`. The mutation-probe and characterization
 * round-trips are not wired in this preset at all (see Brownfield).
 *
 * Brownfield? The mutation-probe and characterization round-trips
 * (`withMutationProbe`/`enforceProbeReversion`,
 * `withCharacterizationTest`/`enforceCharacterizationResolution`,
 * language-neutral, from `@jjchill/probity-rules` or
 * `@jjchill/probity-rules/rules/round-trips`) sanction retrofitting tests onto
 * pre-existing behavior, which the plain TDD gate otherwise blocks (a
 * test for existing behavior is born green). Wire them when you start
 * backfilling coverage; see hooks/PROBITY.md.
 */
import { fileURLToPath } from 'node:url'

import { claudeJudge, presetReviewRoutes, probityConfig, requireReviewRecord, reviewConfig } from '@jjchill/probity-rules'
import { jsRuleEntries, type JsPresetOptions } from '@jjchill/probity-rules/presets/js'

// The preset's options, shared by its rules and the review routes below.
const OPTIONS: JsPresetOptions = {
  // ── Spec-first: OFF until specsDir is set ─────────────────────────
  // Uncomment this one line to turn it on. Specs are Markdown files in
  // specs/ (`<name>.feature.md`, `## Scenario: <title>` headings);
  // acceptance tests are acceptance/**/*.test.* (acceptanceTestGlobs).
  // Then:
  //   - a new test case in an acceptance test needs a
  //     `// Covers: <name>.feature.md :: Scenario: <title>` tag naming a
  //     scenario that already exists (the spec is written first);
  //   - renaming or removing a scenario a test covers is blocked until
  //     the test's tag is updated in the same change;
  //   - a commit is blocked while a non-wip scenario has no covering
  //     test (mark unfinished ones `## Scenario (wip):`).
  // Existing specs with gaps? Baseline them once and point
  // parityBaselinePath at the file:
  //   npx probity-spec-parity --specs specs --baseline specs/.parity-baseline --write-baseline
  // specsDir: fileURLToPath(new URL('./specs', import.meta.url)),
  // parityBaselinePath: fileURLToPath(new URL('./specs/.parity-baseline', import.meta.url)),
  // glossaryPath: fileURLToPath(new URL('./docs/GLOSSARY.md', import.meta.url)),
  // domainDiscriminants: ['role'],
  // coreExportsInJudge: true,
}

// Files whose change needs a review record: all but Markdown, plain text
// and docs/, so a documentation-only merge needs none.
const NOT_DOCS = /^(?!docs\/)(?!.*\.(md|mdx|txt|rst|adoc)$)/

// Review routing and the review record (hooks/probity/docs/options.md,
// "Review routing" and "Review record"). `npx probity-review-route` lists
// the reviewers a diff needs. The preset's routes send UI changes to
// design-conformance-reviewer and changes under adapterGlobs (default
// src/adapters/**) to observability-coverage-auditor. code-reviewer runs
// on every change: it is in `always`, not `fallback`, because `fallback`
// runs only when no route fired anywhere in the merge, so a merge that
// also touched one UI file would lose it. Add your own routes after the
// preset's.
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
  routes: [...presetReviewRoutes('js', OPTIONS)],
  always: ['agent-skills:code-reviewer'],
  record: { enforceForPaths: NOT_DOCS },
})

// probityConfig is defineConfig plus a judging-task label on every rule,
// rules you add here included (hooks/PROBITY.md, "Choosing the AI judge").
export default probityConfig({
  rules: [...jsRuleEntries(OPTIONS), requireReviewRecord(review)],
  // The installed Claude Code judges, not the copy bundled with Probity's
  // Agent SDK, on the model the judge's rules were measured on: unpinned,
  // it runs on whatever the CLI defaults to, and Sonnet let about a
  // quarter of Opus's TDD denials through (hooks/PROBITY.md, "Choosing
  // the AI judge"). Change the model only after measuring it there.
  ai: claudeJudge({ model: 'claude-opus-5-5' }),
})
