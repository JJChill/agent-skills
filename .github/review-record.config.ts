// Review-record settings for this repository's own merges into main (CI only).
//
// Every other consuming project gates its merges with a review record; this
// repository ships the rules they run, so an unreviewed merge here reaches all
// of them at the next release. .github/workflows/review-record.yml checks that
// each merge into main carries a `Reviewed-by-agent:` record naming
// code-reviewer (ran, or skipped with a reason).
//
// The file is deliberately not called probity.config.ts: that name would make
// the plugin's router treat this repository as Probity-enforced and judge
// every edit, which is a separate step (no PreToolUse rules here yet). When
// edits get Probity too, move this `review` export into the root config.
//
// It imports the package from this checkout (built by the workflow), so a
// merge is checked by the rules it brings in, not the last published release.
import { reviewConfig } from '../hooks/probity/dist/rules/review-config.js'

// Everything except docs/ and root-level Markdown (README, CONTRIBUTING,
// AGENTS, CLAUDE). Skills are Markdown too, but they are what this repository
// ships, so they stay enforced.
const SHIPPED = /^(?!docs\/)(?![^/]+\.md$)/

export const review = reviewConfig({
  always: ['agent-skills:code-reviewer'],
  record: { enforceForPaths: SHIPPED },
})
