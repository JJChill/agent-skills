/**
 * Preset defaults that more than one module reads: the preset itself,
 * and `presetReviewRoutes`, which routes reviewers to the same files.
 * Frozen, since every preset run shares them.
 */
import type { Globs } from '../rules/scoping.js'

const frozen = (globs: Globs): Globs => Object.freeze([...globs]) as unknown as Globs

/** JS/TS `drivingAdapterGlobs` default: UI components, minus tests and stories. */
export const JS_DRIVING_ADAPTER_GLOBS = frozen([
  'src/ui/**',
  'src/components/**',
  'src/**/*.tsx',
  '!**/*.test.*',
  '!**/*.spec.*',
  '!**/*.stories.*',
])

/** Kotlin `adapterGlobs` default, held to boundary observability. */
export const KOTLIN_ADAPTER_GLOBS = frozen([
  '**/src/main/**/adapter/**',
  '**/src/main/**/adapters/**',
  '**/src/main/**/data/**',
])

/** KMP adapter packages, held to boundary observability (no option). */
export const KMP_ADAPTER_GLOBS = frozen(['**/src/*Main/kotlin/**/adapter/**'])

/** Swift `adapterGlobs` default, held to boundary observability. */
export const SWIFT_ADAPTER_GLOBS = frozen([
  'App/Sources/**/Adapters/**',
  'App/Sources/**/Services/**',
  'App/Sources/**/Analytics/**',
])
