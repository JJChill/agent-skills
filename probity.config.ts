/**
 * Probity for this repository's own code: the rules package in
 * hooks/probity/, the plugin's hook scripts in hooks/, and the
 * validators and eval runner in scripts/.
 *
 * It runs the published @jjchill/probity-rules (root package.json), not
 * the checkout, so a half-finished change to a rule never judges the
 * writes that finish it. Bump the root dependency after a release.
 *
 * What it enforces:
 *   - the TDD gate on the JS/TS source and tests listed in TDD (a model
 *     call per write that isn't a single new test);
 *   - no mocking of this repository's own modules in tests;
 *   - the shell-write screen on those files (edit them with Write/Edit);
 *   - a green root `npm test` before a commit that stages code
 *     (CODE below); skills, docs and other Markdown commit freely;
 *   - a review record on an agent's merge into main (the same settings
 *     the Review record workflow checks on every push).
 * Off, because this repository has no such layer: core purity,
 * the Language Test, thin driving adapters, adapter observability,
 * fixed waits. Each glob option set to [] switches its rules off
 * (0.4.80+).
 *
 * Not judged: skills/, agents/, references/, docs/, the evals' fixtures,
 * shell scripts and the Kiro shim's Python. CI's validators, evals and
 * hook regression tests stay their gate.
 */
import { claudeJudge, probityConfig, requireReviewRecord, reviewConfig } from '@jjchill/probity-rules'
import { jsRuleEntries } from '@jjchill/probity-rules/presets/js'

const TDD = [
  'hooks/probity/index.ts',
  'hooks/probity/rules/**',
  'hooks/probity/presets/**',
  'hooks/probity/internal/**',
  'hooks/probity/scripts/**',
  'hooks/*.mjs',
  'scripts/**/*.js',
] as const

// Commits staging any of these need a green `npm test` first: the code it
// tests, and the files that say what a green run is and wire the hook.
const CODE =
  /^(?:hooks|scripts)\/.*\.(?:[cm]?[jt]s|json)$|^(?:package(?:-lock)?\.json|probity\.config\.ts|scripts\/test-all\.sh|\.claude\/settings\.json)$/

// Merges changing anything but docs/ and root-level Markdown need a review
// record. Skills are Markdown too, but they are what this repository
// ships, so they stay in. Each finding left unfixed needs a Review-finding
// line, deferred to an issue or rejected with a reason ('unfixed': no
// severity tallies needed; 0.4.81+).
const SHIPPED = /^(?!docs\/)(?![^/]+\.md$)/

export const review = reviewConfig({
  always: ['agent-skills:code-reviewer'],
  record: { enforceForPaths: SHIPPED, requireFindingDispositions: 'unfixed' },
})

export default probityConfig({
  rules: [
    ...jsRuleEntries({
      tddGlobs: TDD,
      // This repo's own tests only: the eval fixtures hold sample projects,
      // some written with mocks on purpose.
      mockGlobs: ['hooks/probity/**/*.test.{ts,mts,js,mjs}', 'hooks/*.test.mjs', 'scripts/**/*-test.js'],
      // `[] as never`: these options are typed as non-empty lists.
      coreGlobs: [] as never,
      specGlobs: [] as never,
      drivingAdapterGlobs: [],
      adapterGlobs: [] as never,
      fixedWaitGlobs: [] as never,
      // Root `npm test` (scripts/test-all.sh) prints each suite's `# pass N`
      // and `# fail N` lines, and `# fail 1` for a suite that exits non-zero.
      commitSuccessPattern: /^# pass [1-9]\d*$/m,
      commitFailurePattern: /^# fail [1-9]\d*$/m,
      commitEnforceForPaths: CODE,
    }),
    requireReviewRecord(review),
  ],
  ai: claudeJudge({ model: 'claude-opus-5-5' }),
})
