// Issue #264: a project's preset options already say where its UI and its
// integration points are, so they can route design-conformance-reviewer and
// observability-coverage-auditor without the project writing those routes.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createJiti } from 'jiti'

import { presetReviewRoutes, type PresetOptions, type ReviewRoutesPreset } from '../index.ts'
import { validateReviewConfig, type ReviewConfig, type ReviewRoute } from '../rules/review-config.ts'
import { routeReview } from '../rules/review-router.ts'

const DESIGN = 'agent-skills:design-conformance-reviewer'
const OBSERVABILITY = 'agent-skills:observability-coverage-auditor'
const DESIGN_KEYS = ['no-visual-change', 'no-design-source']

/** The agents `routes` select for a diff of `files`, with each one's skip policy. */
function routed(routes: ReviewRoute[], files: string[]): Record<string, unknown> {
  const { agents } = routeReview({ routes }, { files, added: {}, binary: [] }, '/repo')
  return Object.fromEntries(agents.map(({ agent, skip }) => [agent, skip ?? 'reason']))
}

const cases: [string, ReviewRoutesPreset, PresetOptions[ReviewRoutesPreset], string, Record<string, unknown>][] = [
  // [label, preset, options, changed file, expected agents]
  ['a JS component', 'js', {}, 'src/components/Button.tsx', { [DESIGN]: DESIGN_KEYS }],
  ['a JS stylesheet', 'js', {}, 'src/styles/app.scss', { [DESIGN]: DESIGN_KEYS }],
  ['a JS component test', 'js', {}, 'src/components/Button.test.tsx', {}],
  ['a JS component story', 'js', {}, 'src/components/Button.stories.tsx', {}],
  ['JS core code', 'js', {}, 'src/core/order.ts', {}],
  ['a JS page outside ui/ and components/', 'js', {}, 'src/pages/Home.tsx', {}],
  ['a JS data file under assets', 'js', {}, 'src/assets/countries.json', {}],
  ['a JS image under assets', 'js', {}, 'src/assets/img/logo.svg', { [DESIGN]: DESIGN_KEYS }],
  ['a JS font under assets', 'js', {}, 'src/assets/fonts/Inter.woff2', { [DESIGN]: DESIGN_KEYS }],
  ['JS styles with drivingAdapterGlobs off', 'js', { drivingAdapterGlobs: [] }, 'src/app.css', { [DESIGN]: DESIGN_KEYS }],
  ['JS components with drivingAdapterGlobs off', 'js', { drivingAdapterGlobs: [] }, 'src/components/Button.tsx', {}],
  ['a JS page named by drivingAdapterGlobs', 'js', { drivingAdapterGlobs: ['src/pages/**'] }, 'src/pages/Home.tsx', { [DESIGN]: DESIGN_KEYS }],
  ['an Android layout', 'kotlin', {}, 'app/src/main/res/layout/activity_main.xml', { [DESIGN]: DESIGN_KEYS }],
  ['Android colours', 'kotlin', {}, 'app/src/main/res/values-night/colors.xml', { [DESIGN]: DESIGN_KEYS }],
  ['an Android colour file named color.xml', 'kotlin', {}, 'app/src/main/res/values/color.xml', { [DESIGN]: DESIGN_KEYS }],
  ['Android strings', 'kotlin', {}, 'app/src/main/res/values/strings.xml', {}],
  ['a Compose screen named by drivingAdapterGlobs', 'kotlin', { drivingAdapterGlobs: ['**/src/main/**/ui/**'] }, 'app/src/main/java/a/ui/Screen.kt', { [DESIGN]: DESIGN_KEYS }],
  ['a Compose screen with no drivingAdapterGlobs', 'kotlin', {}, 'app/src/main/java/a/ui/Screen.kt', {}],
  ['a Kotlin data package', 'kotlin', {}, 'app/src/main/java/a/data/Repo.kt', { [OBSERVABILITY]: 'reason' }],
  ['a Kotlin vendor adapter', 'kotlin', { vendorAdapterGlobs: ['**/vendor/Twilio*.kt'] }, 'app/src/main/java/a/vendor/TwilioCall.kt', { [OBSERVABILITY]: 'reason' }],
  ['custom Kotlin adapterGlobs', 'kotlin', { adapterGlobs: ['**/gateway/**'] }, 'app/src/main/java/a/data/Repo.kt', {}],
  ['Kotlin core code', 'kotlin', {}, 'app-core/src/main/java/a/domain/Order.kt', {}],
  ['a KMP adapter', 'kmp', {}, 'shared/src/commonMain/kotlin/a/adapter/Http.kt', { [OBSERVABILITY]: 'reason' }],
  ['a KMP drawable', 'kmp', {}, 'shared/src/commonMain/composeResources/drawable/icon.xml', { [DESIGN]: DESIGN_KEYS }],
  ['an Android drawable in a KMP app', 'kmp', {}, 'androidApp/src/main/res/drawable/logo.xml', { [DESIGN]: DESIGN_KEYS }],
  ['KMP domain code', 'kmp', {}, 'shared/src/commonMain/kotlin/a/domain/Order.kt', {}],
  ['a Swift service', 'swift', {}, 'App/Sources/Feature/Services/Api.swift', { [OBSERVABILITY]: 'reason' }],
  ['a Swift asset catalogue', 'swift', {}, 'App/Assets.xcassets/Brand.colorset/Contents.json', { [DESIGN]: DESIGN_KEYS }],
  ['a storyboard', 'swift', {}, 'App/Base.lproj/Main.storyboard', { [DESIGN]: DESIGN_KEYS }],
  ['a SwiftUI view named by drivingAdapterGlobs', 'swift', { drivingAdapterGlobs: ['App/Sources/**/*View.swift'] }, 'App/Sources/Modules/Order/OrderView.swift', { [DESIGN]: DESIGN_KEYS }],
  ['an Xcode preview asset', 'swift', {}, 'App/Preview Content/Preview Assets.xcassets/Sample.imageset/Contents.json', {}],
  ['a preview view under Preview Content', 'swift', { drivingAdapterGlobs: ['App/**/*View.swift'] }, 'App/Preview Content/SampleView.swift', {}],
  ['Swift core code', 'swift', {}, 'App/Sources/Modules/Order/Order.swift', {}],
]

for (const [label, preset, options, file, expected] of cases) {
  test(`should route ${label} (${file}) to ${Object.keys(expected).join(' and ') || 'no reviewer'}`, () => {
    assert.deepEqual(routed(presetReviewRoutes(preset, options), [file]), expected)
  })
}

test('should give every preset routes that pass validation, with plain reasons and no code-reviewer', () => {
  for (const preset of ['js', 'kotlin', 'kmp', 'swift'] as const) {
    const routes = presetReviewRoutes(preset)
    validateReviewConfig({ routes })
    assert.ok(routes.length > 0, preset)
    for (const route of routes) {
      assert.ok([DESIGN, OBSERVABILITY].includes(route.agent), `${preset}: ${route.agent}`)
      assert.ok(route.why.length > 20, `${preset}: ${route.why}`)
      assert.ok(route.paths?.some((glob) => !glob.startsWith('!')), `${preset}: ${route.agent} has an include glob`)
    }
  }
})

test('should give JS no observability route, since its options name no adapters', () => {
  assert.deepEqual(presetReviewRoutes('js').map((route) => route.agent), [DESIGN])
})

test('should compose with a project\'s own routes', () => {
  const own: ReviewRoute = { agent: 'agent-skills:security-auditor', why: 'secrets', added: /password/ }
  const config: ReviewConfig = { routes: [...presetReviewRoutes('kotlin'), own], fallback: ['agent-skills:code-reviewer'] }
  const { agents } = routeReview(config, { files: ['app/src/main/java/a/data/Repo.kt'], added: { 'app/src/main/java/a/data/Repo.kt': ['val password = x'] }, binary: [] }, '/repo')
  assert.deepEqual(agents.map((a) => a.agent), [OBSERVABILITY, 'agent-skills:security-auditor'])
})

// --- the shipped templates ------------------------------------------------------

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..')
const jiti = createJiti(import.meta.url, {
  alias: {
    '@jjchill/probity-rules/presets': join(PACKAGE, 'presets'),
    '@jjchill/probity-rules': join(PACKAGE, 'index.ts'),
  },
})

const CODE_REVIEWER = 'agent-skills:code-reviewer'
// [template, preset, a file a preset route picks up, an unrouted source file]
const templates: [string, ReviewRoutesPreset, string, string][] = [
  ['probity.config.ts', 'js', 'src/components/Button.tsx', 'src/core/order.ts'],
  ['probity.config.kotlin.ts', 'kotlin', 'app/src/main/res/layout/main.xml', 'app-core/src/main/java/a/domain/Order.kt'],
  ['probity.config.kmp.ts', 'kmp', 'shared/src/commonMain/kotlin/a/adapter/Http.kt', 'shared/src/commonMain/kotlin/a/domain/Order.kt'],
  ['probity.config.swift.ts', 'swift', 'App/Assets.xcassets/Brand.colorset/Contents.json', 'App/Sources/Modules/Order/Order.swift'],
]

const reviewOf = async (file: string) => {
  const module = await jiti.import<{ review?: ReviewConfig }>(join(PACKAGE, file))
  assert.ok(module.review, `${file} exports review`)
  return module.review
}
const agentsFor = (review: ReviewConfig, files: string[]) =>
  routeReview(review, { files, added: {}, binary: [] }, '/repo').agents.map(({ agent }) => agent)

for (const [file, preset, routedFile, plainFile] of templates) {
  test(`should ship ${file} with the ${preset} preset's routes and code-reviewer on every change`, async () => {
    const review = await reviewOf(file)
    validateReviewConfig(review)
    assert.deepEqual(review.routes, presetReviewRoutes(preset))
    assert.deepEqual(review.always, [CODE_REVIEWER])
    assert.equal(review.fallback, undefined)
  })

  // fallback runs only when no route fired anywhere in the merge, so it would drop code-reviewer here.
  test(`should route ${file}'s mixed merge (${routedFile} plus ${plainFile}) to code-reviewer too`, async () => {
    const agents = agentsFor(await reviewOf(file), [routedFile, plainFile])
    assert.ok(agents.includes(CODE_REVIEWER), agents.join(', '))
    assert.ok(agents.some((agent) => agent !== CODE_REVIEWER), agents.join(', '))
  })
}
