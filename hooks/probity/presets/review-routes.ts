/**
 * Default review routes from a project's preset options (#264). The
 * options that tell a preset where the driving adapters and the adapters
 * are also say which changes need a design check and which need an
 * observability check, so a project gets those reviewers routed without
 * writing the routes itself. Compose them with the project's own:
 *
 *   export const review = reviewConfig({
 *     routes: [...presetReviewRoutes('kotlin', OPTIONS), ...own],
 *     always: ['agent-skills:code-reviewer'],
 *   })
 *
 * `code-reviewer` is not routed here.
 */
import type { ReviewRoute } from '../rules/review-config.js'
import type { Globs } from '../rules/scoping.js'
import { KMP_ADAPTER_GLOBS, KOTLIN_ADAPTER_GLOBS, SWIFT_ADAPTER_GLOBS } from './default-globs.js'
import type { JsPresetOptions } from './js.js'
import type { KmpPresetOptions } from './kmp.js'
import type { KotlinPresetOptions } from './kotlin.js'
import type { SwiftPresetOptions } from './swift.js'

/** Each preset's options type, by the name `presetReviewRoutes` takes. */
export type PresetOptions = {
  js: JsPresetOptions
  kotlin: KotlinPresetOptions
  kmp: KmpPresetOptions
  swift: SwiftPresetOptions
}
export type ReviewRoutesPreset = keyof PresetOptions

const DESIGN_REVIEWER = 'agent-skills:design-conformance-reviewer'
const OBSERVABILITY_REVIEWER = 'agent-skills:observability-coverage-auditor'
/** The skips the design route accepts: nothing visible changed, or there is no design to check against. */
const DESIGN_SKIP_KEYS = ['no-visual-change', 'no-design-source']

/** JS UI sources for the design route, narrower than the thinness rules'
 *  default (every `.tsx`), which would route nearly every React change. */
const JS_DESIGN_SOURCES = ['src/ui/**', 'src/components/**', '!**/*.test.*', '!**/*.spec.*', '!**/*.stories.*']
/** Stylesheets, and images and fonts under `src/assets` (not its data files). */
const JS_UI_RESOURCES = [
  'src/**/*.{css,scss,sass,less}',
  'src/assets/**/*.{svg,png,jpg,jpeg,gif,webp,avif,ico,woff,woff2,ttf,otf}',
]
/** Android resources that change how a screen looks; strings and other values are left out. */
const ANDROID_UI_RESOURCES = [
  '**/src/*/res/{layout,drawable,mipmap,color,font,anim,animator}*/**',
  '**/src/*/res/values*/{color,dimens,styles,themes}*.xml',
]
/** Compose Multiplatform images and fonts. */
const COMPOSE_UI_RESOURCES = ['**/src/*Main/composeResources/{drawable,font}*/**']
/** Asset catalogues, storyboards and XIBs, minus Xcode's preview-only content. */
const APPLE_UI_RESOURCES = ['**/*.xcassets/**', '**/*.storyboard', '**/*.xib', '!**/Preview Content/**']

/** The fields read, whichever preset's options type they come from. */
type RoutedOptions = {
  drivingAdapterGlobs?: readonly string[]
  adapterGlobs?: Globs
  vendorAdapterGlobs?: readonly string[]
}

/**
 * Routes for `preset`, read from the same options the preset takes:
 * `design-conformance-reviewer` on the UI (the `drivingAdapterGlobs`;
 * for JS, unless they are set, `src/ui/**` and `src/components/**`;
 * plus the platform's visual resources),
 * skippable only as `no-visual-change` or `no-design-source`; and
 * `observability-coverage-auditor` on the integration points
 * (`adapterGlobs`, or the KMP adapter packages, plus
 * `vendorAdapterGlobs`). JS names no adapters, so it gets no
 * observability route. Options are matched structurally: only
 * `drivingAdapterGlobs`, `adapterGlobs` and `vendorAdapterGlobs` are
 * read, and `adapterGlobs` only for Kotlin and Swift.
 */
export function presetReviewRoutes<P extends ReviewRoutesPreset>(preset: P, options?: PresetOptions[P]): ReviewRoute[] {
  const { drivingAdapterGlobs, adapterGlobs, vendorAdapterGlobs = [] } = (options ?? {}) as RoutedOptions
  switch (preset) {
    case 'js':
      return [designRoute(drivingAdapterGlobs ?? JS_DESIGN_SOURCES, JS_UI_RESOURCES)]
    case 'kotlin':
      return [
        designRoute(drivingAdapterGlobs ?? [], ANDROID_UI_RESOURCES),
        ...observabilityRoute([...(adapterGlobs ?? KOTLIN_ADAPTER_GLOBS), ...vendorAdapterGlobs]),
      ]
    case 'kmp':
      return [
        designRoute(drivingAdapterGlobs ?? [], [...COMPOSE_UI_RESOURCES, ...ANDROID_UI_RESOURCES]),
        ...observabilityRoute([...KMP_ADAPTER_GLOBS, ...vendorAdapterGlobs]),
      ]
    case 'swift':
      return [
        designRoute(drivingAdapterGlobs ?? [], APPLE_UI_RESOURCES),
        ...observabilityRoute([...(adapterGlobs ?? SWIFT_ADAPTER_GLOBS), ...vendorAdapterGlobs]),
      ]
  }
  throw new Error(`presetReviewRoutes: unknown preset ${JSON.stringify(preset)}; use 'js', 'kotlin', 'kmp' or 'swift'`)
}

/** Always has an include glob: the resources. A `!` glob, from the
 *  sources or the resources, excludes files from the whole route. */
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
