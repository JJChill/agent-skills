// Issue #264: a project's preset options already say where its UI and its
// integration points are, so they can route design-conformance-reviewer and
// observability-coverage-auditor without the project writing those routes.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createJiti } from 'jiti'

import type { RuleEntry } from '@nizos/probity'

import { presetReviewRoutes, type PresetOptions, type ReviewRoutesPreset } from '../index.ts'
import { kmpRuleEntries } from './kmp.ts'
import { kotlinRuleEntries } from './kotlin.ts'
import { resourceOnlyDesignPreset } from './review-routes.ts'
import { swiftRuleEntries } from './swift.ts'
import { isRuleBlock } from '../rules/scoping.ts'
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
  // Issue #287: the JS observability route, on adapterGlobs (default src/adapters/**).
  ['a JS adapter', 'js', {}, 'src/adapters/http/client.ts', { [OBSERVABILITY]: 'reason' }],
  ['JS adapters named by adapterGlobs', 'js', { adapterGlobs: ['src/infra/**'] }, 'src/infra/db.ts', { [OBSERVABILITY]: 'reason' }],
  ['the default JS adapter folder once adapterGlobs is set', 'js', { adapterGlobs: ['src/infra/**'] }, 'src/adapters/http/client.ts', {}],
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
  // Issue #287: designReviewGlobs names the UI source for the design route alone.
  ['a Compose screen named by designReviewGlobs', 'kotlin', { designReviewGlobs: ['**/src/main/**/ui/**'] }, 'app/src/main/java/a/ui/Screen.kt', { [DESIGN]: DESIGN_KEYS }],
  ['a Kotlin driving adapter outside designReviewGlobs', 'kotlin', { drivingAdapterGlobs: ['cli/**'], designReviewGlobs: ['**/ui/**'] }, 'cli/src/main/kotlin/Command.kt', {}],
  ['an Android layout beside designReviewGlobs', 'kotlin', { designReviewGlobs: ['**/ui/**'] }, 'app/src/main/res/layout/main.xml', { [DESIGN]: DESIGN_KEYS }],
  ['a KMP screen named by designReviewGlobs', 'kmp', { designReviewGlobs: ['**/composeApp/src/**'] }, 'composeApp/src/commonMain/kotlin/a/Home.kt', { [DESIGN]: DESIGN_KEYS }],
  ['a SwiftUI view named by designReviewGlobs', 'swift', { designReviewGlobs: ['App/Sources/**/*View.swift'] }, 'App/Sources/Modules/Order/OrderView.swift', { [DESIGN]: DESIGN_KEYS }],
  ['a Swift driving adapter outside designReviewGlobs', 'swift', { drivingAdapterGlobs: ['App/Sources/**/*View.swift'], designReviewGlobs: ['App/Sources/**/Screens/**'] }, 'App/Sources/Modules/Order/OrderView.swift', {}],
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

test('should give JS an observability route on src/adapters by default', () => {
  assert.deepEqual(presetReviewRoutes('js').map((route) => route.agent), [DESIGN, OBSERVABILITY])
})

test('should give JS no observability route when adapterGlobs is empty', () => {
  assert.deepEqual(presetReviewRoutes('js', { adapterGlobs: [] }).map((route) => route.agent), [DESIGN])
})

test('should leave the thin-adapter rules off when only designReviewGlobs is set', () => {
  const thin = (entries: RuleEntry[]) =>
    entries.some((entry) => isRuleBlock(entry) && entry.rules.some((rule) => /ThinDrivingAdapter/.test(rule.name)))
  const options = { designReviewGlobs: ['**/ui/**'] }
  assert.equal(thin(kotlinRuleEntries('/repo', options)), false, 'kotlin')
  assert.equal(thin(kmpRuleEntries('/repo', options)), false, 'kmp')
  assert.equal(thin(swiftRuleEntries('/repo', options)), false, 'swift')
})

test('should name the mobile presets whose design route covers resources only', () => {
  assert.equal(resourceOnlyDesignPreset(presetReviewRoutes('kotlin')), 'kotlin')
  assert.equal(resourceOnlyDesignPreset(presetReviewRoutes('kmp')), 'kmp')
  assert.equal(resourceOnlyDesignPreset(presetReviewRoutes('swift')), 'swift')
  assert.equal(resourceOnlyDesignPreset(presetReviewRoutes('js', { drivingAdapterGlobs: [] })), undefined)
  assert.equal(resourceOnlyDesignPreset(presetReviewRoutes('kotlin', { designReviewGlobs: ['**/ui/**'] })), undefined)
  assert.equal(resourceOnlyDesignPreset(presetReviewRoutes('swift', { drivingAdapterGlobs: ['App/**/*View.swift'] })), undefined)
  assert.equal(resourceOnlyDesignPreset([]), undefined)
})

test('should not name a mobile preset whose designReviewGlobs is an explicit [] (no UI source)', () => {
  for (const preset of ['kotlin', 'kmp', 'swift'] as const) {
    const routes = presetReviewRoutes(preset, { designReviewGlobs: [] })
    assert.equal(resourceOnlyDesignPreset(routes), undefined, preset)
    assert.equal(resourceOnlyDesignPreset(routes.map((route) => ({ ...route }))), undefined, `${preset}, route copied with spread`)
    assert.equal(resourceOnlyDesignPreset(presetReviewRoutes(preset, { drivingAdapterGlobs: [] })), preset, `${preset}, drivingAdapterGlobs [] alone`)
  }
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

// Issue #287: the templates' commented designReviewGlobs examples, read
// from the files, route a screen and leave the tests out.
const examples: [string, ReviewRoutesPreset, string, string][] = [
  ['probity.config.kmp.ts', 'kmp', 'composeApp/src/commonMain/kotlin/a/Home.kt', 'composeApp/src/commonTest/kotlin/a/HomeTest.kt'],
  ['probity.config.kotlin.ts', 'kotlin', 'app/src/main/java/a/ui/Home.kt', 'app/src/test/java/a/ui/HomeTest.kt'],
]
for (const [file, preset, screen, testFile] of examples) {
  test(`should route ${screen} and not ${testFile} with ${file}'s example designReviewGlobs`, () => {
    const line = readFileSync(join(PACKAGE, file), 'utf8').match(/^\s*\/\/ designReviewGlobs: (\[.*\]),$/m)
    assert.ok(line, `${file} has a commented designReviewGlobs example`)
    const designReviewGlobs = JSON.parse(line[1]!.replaceAll("'", '"')) as string[]
    const routes = presetReviewRoutes(preset, { designReviewGlobs })
    assert.deepEqual(routed(routes, [screen]), { [DESIGN]: DESIGN_KEYS })
    assert.deepEqual(routed(routes, [testFile]), {})
  })
}
