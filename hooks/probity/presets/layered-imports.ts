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

const isJs = (ext: string) => (JS_EXTENSIONS as readonly string[]).includes(`.${ext}`)

/**
 * A layer glob narrowed to JS/TS files, so a `.vue` or `.svelte` file
 * under a layer isn't read as Kotlin: `src/domain/**` and the bare
 * directory `src/domain` become `src/domain/**\/*.{ts,…}`. A trailing
 * `.{ts,vue}` keeps only its JS/TS members, and a glob naming only
 * other extensions (`**\/*.vue`) is dropped. Any other is kept as
 * written.
 */
function jsOnly(glob: string): string | null {
  if (glob.endsWith('**')) return `${glob}/${JS_TAIL}`
  if (glob.endsWith('/')) return `${glob}**/${JS_TAIL}`
  if (glob.endsWith('/*') || glob === '*') return glob.replace(/\*$/, JS_TAIL)
  const group = glob.match(/\.\{([^{}]*)\}$/)
  if (group) {
    const kept = group[1]!.split(',').filter(isJs)
    if (kept.length === 0) return null
    const tail = kept.length === 1 ? `.${kept[0]}` : `.{${kept.join(',')}}`
    return glob.slice(0, group.index) + tail
  }
  const ext = glob.match(/\.(\w+)$/)?.[1]
  if (ext) return isJs(ext) ? glob : null
  const last = glob.slice(glob.lastIndexOf('/') + 1)
  // A bare directory, or a brace group of them (`src/{domain,core}`): no
  // dot and no wildcard in the last segment.
  if (!/[*?[.]/.test(last)) return `${glob}/**/${JS_TAIL}`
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
