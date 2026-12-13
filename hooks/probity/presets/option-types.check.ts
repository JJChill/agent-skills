/**
 * Type-level checks on preset options that the docs promise (#287).
 * Test files are left out of `npm run typecheck`, so a promise about a
 * type is pinned here, where `tsc --noEmit` reads it. Types only: this
 * module emits no code.
 */
import type { JsPresetOptions } from './js.js'

/** Fails to compile unless `T` is `true`. */
type Assert<T extends true> = T

/** `adapterGlobs: []` turns the JS observability route off, as the JSDoc and docs/options.md say. */
export type JsAdapterGlobsOff = Assert<[] extends NonNullable<JsPresetOptions['adapterGlobs']> ? true : false>
