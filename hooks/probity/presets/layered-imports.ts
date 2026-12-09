/**
 * The JS preset's `layers` option (issues #251, #253): wires
 * `enforceLayeredImports` over the layered source files. Deterministic,
 * so the preset puts it among its free screens, ahead of the judged
 * rules.
 */
import type { RuleBlock } from '@nizos/probity'

import { enforceLayeredImports, type LayeredImportsOptions } from '../rules/layered-imports.js'

/** Tests may reach across layers (a domain test using an adapter fake). */
const TEST_FILES = ['!**/*.test.*', '!**/*.spec.*']

/** The block for `layers` (the layer list, or the rule's full options),
 *  scoped to every layer's `paths` minus test files; none when unset or
 *  when no layer names a path. */
export function layeredImportsBlock(
  layers: LayeredImportsOptions['layers'] | LayeredImportsOptions | undefined,
): RuleBlock | undefined {
  if (!layers) return undefined
  const options: LayeredImportsOptions = 'layers' in layers ? layers : { layers }
  const paths = options.layers.flat().flatMap((layer) => layer.paths ?? [])
  const includes = paths.filter((glob) => !glob.startsWith('!'))
  if (includes.length === 0) return undefined
  const [first, ...rest] = [...includes, ...TEST_FILES]
  return { files: [first!, ...rest], rules: [enforceLayeredImports(options)] }
}
