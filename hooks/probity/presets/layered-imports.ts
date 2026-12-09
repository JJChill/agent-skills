/**
 * The JS preset's `layers` option (issues #251, #253): wires
 * `enforceLayeredImports` over the layered source files. Deterministic,
 * so the preset puts it among its free screens, ahead of the judged
 * rules.
 */
import type { RuleBlock } from '@nizos/probity'

import { JS_EXTENSIONS } from '../rules/js-specifiers.js'
import { enforceLayeredImports, type LayeredImportsOptions } from '../rules/layered-imports.js'

/** Test code may reach across layers (a domain test wiring an adapter
 *  fake), and so may stories, mocks and fixtures. */
const NOT_PRODUCTION = [
  '!**/*.test.*',
  '!**/*.spec.*',
  '!**/*.stories.*',
  '!**/__tests__/**',
  '!**/__mocks__/**',
  '!**/__fixtures__/**',
  '!**/fixtures/**',
]

const JS_TAIL = `*.{${JS_EXTENSIONS.map((ext) => ext.slice(1)).join(',')}}`

/**
 * A layer glob narrowed to JS/TS files, so a `.vue` or `.svelte` file
 * under a layer isn't read as Kotlin: `src/domain/**` becomes
 * `src/domain/**\/*.{ts,…}`. A glob naming another extension
 * (`**\/*.vue`) is dropped; any other is kept as written.
 */
function jsOnly(glob: string): string | null {
  if (glob.endsWith('**')) return `${glob}/${JS_TAIL}`
  if (glob.endsWith('/*') || glob === '*') return glob.replace(/\*$/, JS_TAIL)
  const ext = glob.match(/\.(\w+)$/)?.[1]
  if (ext && !JS_EXTENSIONS.includes(`.${ext}` as (typeof JS_EXTENSIONS)[number])) return null
  return glob
}

/** The block for `layers` (the layer list, or the rule's full options),
 *  scoped to the JS/TS files under every layer's `paths`, minus tests,
 *  stories, mocks and fixtures; none when unset or when no layer names
 *  a path. */
export function layeredImportsBlock(
  layers: LayeredImportsOptions['layers'] | LayeredImportsOptions | undefined,
): RuleBlock | undefined {
  if (!layers) return undefined
  const options: LayeredImportsOptions = 'layers' in layers ? layers : { layers }
  const includes = options.layers
    .flat()
    .flatMap((layer) => layer.paths ?? [])
    .filter((glob) => !glob.startsWith('!'))
    .flatMap((glob) => jsOnly(glob) ?? [])
  if (includes.length === 0) return undefined
  const [first, ...rest] = [...includes, ...NOT_PRODUCTION]
  return { files: [first!, ...rest], rules: [enforceLayeredImports(options)] }
}
