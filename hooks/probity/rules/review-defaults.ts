/**
 * Default review routes from a project's preset options (#264). The
 * options that tell a preset where the driving adapters and the adapters
 * are also say which changes need a design check and which need an
 * observability check, so a project gets those reviewers routed without
 * writing the routes itself. Compose them with the project's own:
 *
 *   export const review = reviewConfig({
 *     routes: [...presetReviewRoutes('kotlin', OPTIONS), ...own],
 *     fallback: ['agent-skills:code-reviewer'],
 *   })
 *
 * `code-reviewer` is not routed here: it belongs in `fallback`.
 */
import type { JsPresetOptions } from '../presets/js.js'
import type { KmpPresetOptions } from '../presets/kmp.js'
import type { KotlinPresetOptions } from '../presets/kotlin.js'
import type { SwiftPresetOptions } from '../presets/swift.js'
import {
  JS_DRIVING_ADAPTER_GLOBS,
  KMP_ADAPTER_GLOBS,
  KOTLIN_ADAPTER_GLOBS,
  SWIFT_ADAPTER_GLOBS,
} from '../presets/default-globs.js'
import type { ReviewRoute } from './review-config.js'

export type ReviewRoutesPreset = 'js' | 'kotlin' | 'kmp' | 'swift'

export const DESIGN_REVIEWER = 'agent-skills:design-conformance-reviewer'
export const OBSERVABILITY_REVIEWER = 'agent-skills:observability-coverage-auditor'
/** The skips the design route accepts: nothing visible changed, or there is no design to check against. */
export const DESIGN_SKIP_KEYS = ['no-visual-change', 'no-design-source']

/** Stylesheets and static assets under `src/`. */
const JS_UI_RESOURCES = ['src/**/*.{css,scss,sass,less}', 'src/assets/**']
/** Android resources that change how a screen looks; strings and other values are left out. */
const ANDROID_UI_RESOURCES = [
  '**/src/*/res/{layout,drawable,mipmap,color,font,anim,animator}*/**',
  '**/src/*/res/values*/{colors,dimens,styles,themes}*.xml',
]
/** Compose Multiplatform images and fonts. */
const COMPOSE_UI_RESOURCES = ['**/src/*Main/composeResources/{drawable,font}*/**']
const APPLE_UI_RESOURCES = ['**/*.xcassets/**', '**/*.storyboard', '**/*.xib']

export function presetReviewRoutes(preset: 'js', options?: JsPresetOptions): ReviewRoute[]
export function presetReviewRoutes(preset: 'kotlin', options?: KotlinPresetOptions): ReviewRoute[]
export function presetReviewRoutes(preset: 'kmp', options?: KmpPresetOptions): ReviewRoute[]
export function presetReviewRoutes(preset: 'swift', options?: SwiftPresetOptions): ReviewRoute[]
/**
 * Routes for `preset`, read from the same options the preset takes:
 * `design-conformance-reviewer` on the UI (the `drivingAdapterGlobs`,
 * the preset's default for JS, plus the platform's visual resources),
 * skippable only as `no-visual-change` or `no-design-source`; and
 * `observability-coverage-auditor` on the integration points
 * (`adapterGlobs`, or the KMP adapter packages, plus
 * `vendorAdapterGlobs`). JS names no adapters, so it gets no
 * observability route.
 */
export function presetReviewRoutes(
  preset: ReviewRoutesPreset,
  options: JsPresetOptions & KotlinPresetOptions & KmpPresetOptions & SwiftPresetOptions = {},
): ReviewRoute[] {
  const vendor = options.vendorAdapterGlobs ?? []
  switch (preset) {
    case 'js':
      return [designRoute(options.drivingAdapterGlobs ?? JS_DRIVING_ADAPTER_GLOBS, JS_UI_RESOURCES)]
    case 'kotlin':
      return [
        designRoute(options.drivingAdapterGlobs ?? [], ANDROID_UI_RESOURCES),
        ...observabilityRoute([...(options.adapterGlobs ?? KOTLIN_ADAPTER_GLOBS), ...vendor]),
      ]
    case 'kmp':
      return [
        designRoute(options.drivingAdapterGlobs ?? [], [...COMPOSE_UI_RESOURCES, ...ANDROID_UI_RESOURCES]),
        ...observabilityRoute([...KMP_ADAPTER_GLOBS, ...vendor]),
      ]
    case 'swift':
      return [
        designRoute(options.drivingAdapterGlobs ?? [], APPLE_UI_RESOURCES),
        ...observabilityRoute([...(options.adapterGlobs ?? SWIFT_ADAPTER_GLOBS), ...vendor]),
      ]
  }
}

/** Always has an include glob: the resources. A `!` glob from the
 *  driving adapters (tests, previews) excludes files from the whole route. */
function designRoute(drivingAdapterGlobs: readonly string[], resources: readonly string[]): ReviewRoute {
  return {
    agent: DESIGN_REVIEWER,
    why: 'UI sources or visual resources changed: check the screens against the design',
    paths: [...drivingAdapterGlobs, ...resources],
    skip: [...DESIGN_SKIP_KEYS],
  }
}

/** None when no include glob is left: a list of only `!` globs would match every file. */
function observabilityRoute(globs: readonly string[]): ReviewRoute[] {
  if (!globs.some((glob) => !glob.startsWith('!'))) return []
  return [
    {
      agent: OBSERVABILITY_REVIEWER,
      why: 'an adapter or other integration point changed: check its calls, retries and errors can be diagnosed from telemetry',
      paths: [...globs],
    },
  ]
}
