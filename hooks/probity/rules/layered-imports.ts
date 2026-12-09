import type { Action, Rule, RuleContext, RuleResult } from '@nizos/probity'

import { existsSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

import { JS_EXTENSIONS, JS_FILE, jsSpecifiers } from './js-specifiers.js'
import { anchorGlob, buildMatcher } from './scoping.js'

/**
 * One layer of an ordered architecture: atomic design levels, or
 * presentation over domain over data.
 */
export type ImportLayer = {
  name: string
  /**
   * Kotlin package prefixes (`com.x.design.atoms`) or Swift module
   * names (`Atoms`). A reference belongs to the layer whose prefix
   * matches the most segments. A `*` segment matches any one segment
   * and makes each package it matches a sibling of the others:
   * `com.x.feature.*` puts `feature.home` and `feature.settings` at one
   * rank, unable to reference each other.
   */
  packages?: readonly string[]
  /**
   * Globs that place a file in this layer when its source names no
   * package (Swift, JS/TS). A Kotlin file is placed by its `package`
   * line. For JS/TS they also place each import: the specifier,
   * resolved to a path, belongs to the first layer whose globs match
   * it. A relative glob is anchored at the rule's `root`.
   */
  paths?: readonly string[]
}

/** Options for {@link enforceLayeredImports}. */
export type LayeredImportsOptions = {
  /** Lowest first. A nested array is a group of layers at one rank:
   *  each may reference lower ranks but not the others in its group. */
  layers: readonly (ImportLayer | readonly ImportLayer[])[]
  /** A layer may reference only the rank directly below it (strict
   *  layering), not every lower one. */
  strict?: boolean
  /** Appended to the block message, e.g. where the layering is
   *  decided ("see ADR 0012"). */
  hint?: string
  /** JS/TS path aliases, as in tsconfig `paths` (whose file is not
   *  read). A specifier starting with a key has it replaced by the
   *  value, read from `root`: `{ '@/*': 'src/*' }` or `{ '@/': 'src/' }`
   *  (a trailing `*` is dropped from both). A key with no trailing `/`
   *  (`'@db'`) matches itself and its subpaths only. Longest key first.
   *  A tsconfig array target (`['src/*', 'gen/*']`) uses its first
   *  entry only. */
  aliases?: Readonly<Record<string, string | readonly string[]>>
  /** Project root that relative `paths` globs and alias targets are
   *  anchored at. Default: the directory of the nearest
   *  `probity.config.{ts,mts,js,mjs}` above the working directory,
   *  where Probity anchors a block's `files` ({@link findProbityRoot});
   *  the working directory when there is none. */
  root?: string
}

type Placement = { rank: number; unit: string; label: string }

const CONFIG_EXTENSIONS = ['ts', 'mts', 'js', 'mjs']

/**
 * The directory of the nearest `probity.config.{ts,mts,js,mjs}` at or
 * above `startDir`: where Probity anchors relative block globs. Port of
 * @nizos/probity `src/config.ts#findConfig` (not exported); returns
 * `startDir` where that throws for want of a config.
 */
export function findProbityRoot(startDir: string): string {
  let dir = startDir
  while (true) {
    if (CONFIG_EXTENSIONS.some((ext) => existsSync(join(dir, `probity.config.${ext}`)))) return dir
    const parent = dirname(dir)
    if (parent === dir) return startDir
    dir = parent
  }
}

/** Forward slashes, so a Windows path reads like a POSIX one. */
const slashed = (path: string) => path.replace(/\\/g, '/')

const DRIVE = /^[A-Za-z]:(?=\/|$)/

/** `posix.resolve` that keeps a Windows drive (`C:/repo`) as the root
 *  instead of resolving it under the working directory. */
function resolvePath(base: string, path: string): string {
  const target = slashed(path)
  if (DRIVE.test(target)) return resolvePath(target, '.')
  const drive = base.match(DRIVE)?.[0]
  if (!drive) return posix.resolve(base, target)
  return drive + posix.resolve('/', base.slice(drive.length) || '/', target)
}

/** A glob naming a bare directory (`src/domain`, `src/domain/`,
 *  `src/{domain,core}`: no wildcard or dot in its last segment) widened
 *  to the files under it; any other glob unchanged. A directory whose
 *  name has a dot (`src/core.v2`) reads as a file: write `src/core.v2/**`. */
function directoryGlob(glob: string): string {
  const trimmed = glob.replace(/\/$/, '')
  const last = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return /[*?[.]/.test(last) || last === '' ? glob : `${trimmed}/**`
}

/** Alias keys and targets with tsconfig's trailing `*` dropped. */
function aliasTable(aliases: NonNullable<LayeredImportsOptions['aliases']>): [string, string][] {
  const bare = (s: string) => s.replace(/\*$/, '')
  return Object.entries(aliases)
    .flatMap(([key, value]): [string, string][] => {
      // A tsconfig `paths` array: the first entry, as a project's own
      // sources come first there.
      const target = typeof value === 'string' ? value : value[0]
      return target === undefined ? [] : [[bare(key), bare(target)]]
    })
    .sort(([a], [b]) => b.length - a.length)
}

function applyAlias(specifier: string, [key, value]: [string, string]): string | null {
  if (key.endsWith('/') || key === '') {
    return specifier.startsWith(key) ? value + specifier.slice(key.length) : null
  }
  if (specifier === key) return value
  return specifier.startsWith(`${key}/`) ? value + specifier.slice(key.length) : null
}

/** Blanks comments and string literals so only code is scanned. */
function codeOnly(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const rest = source.slice(i, i + 3)
    if (rest.startsWith('//')) {
      const end = source.indexOf('\n', i)
      i = end === -1 ? source.length : end
    } else if (rest.startsWith('/*')) {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      out += ' '
    } else if (rest === '"""') {
      const end = source.indexOf('"""', i + 3)
      i = end === -1 ? source.length : end + 3
      out += '""'
    } else if (source[i] === '"' || source[i] === "'") {
      const quote = source[i]
      let j = i + 1
      while (j < source.length && source[j] !== quote && source[j] !== '\n') {
        j += source[j] === '\\' ? 2 : 1
      }
      i = j + 1
      out += '""'
    } else {
      out += source[i]
      i += 1
    }
  }
  return out
}

const KOTLIN_PACKAGE = /^\s*package\s+([\w.]+)/m
const QUALIFIED_NAME = /(?<![\w.])[A-Za-z_]\w*(?:\.(?:[A-Za-z_]\w*|\*))+/g
const SWIFT_IMPORT =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([\w.]+)/gm

/** What the code references: every qualified name in Kotlin, import
 *  paths in Swift, import specifiers in JS/TS. */
function references(path: string, content: string): string[] {
  if (JS_FILE.test(path)) return jsSpecifiers(path, content)
  const code = codeOnly(content)
  if (path.endsWith('.swift')) return [...code.matchAll(SWIFT_IMPORT)].map((m) => m[1]!)
  return [...code.replace(KOTLIN_PACKAGE, '').matchAll(QUALIFIED_NAME)].map((m) => m[0])
}

/**
 * Ordered-layer import rule (issue #154): each layer may reference
 * only the layers below it. Blocks a write that adds a reference from
 * a layer to one above it, or to a sibling at the same rank. Kotlin
 * files are judged on `import` lines and fully-qualified references
 * in code; Swift files on `import` lines (module names); JS/TS files
 * on import specifiers (issue #253). Comments and string literals are
 * ignored, except a JS/TS specifier in an import form.
 *
 * JS/TS (.ts .tsx .js .jsx .mjs .cjs .mts .cts): `import … from`,
 * `export … from`, `import 'x'`, `import('x')` and `require('x')` with
 * a lone string-literal (or substitution-free template) argument,
 * `import x = require('x')`, and `/// <reference path="x" />`.
 * `import type` counts: a type is still a dependency on its layer, as
 * a Kotlin import of a type is. A relative specifier resolves against
 * the importing file and an `aliases` one against `root`; the path is
 * placed by the layers' `paths` globs, tried as written, with each JS
 * extension (`./x.js` also as `./x.ts`) and as a folder's `index`
 * file. A bare specifier (`react`, or a `baseUrl`-style `domain/x`)
 * is a package, in no layer, unless an alias maps it.
 *
 * Delta-based, like the other import screens: only references the
 * write adds beyond what the file on disk already has block, so an
 * existing upward import doesn't freeze its file. No AI call.
 *
 * Applies to: write actions. Scope it to the source files of the
 * layered code (leave tests out if they may reach across layers).
 *
 * Options: see {@link LayeredImportsOptions}.
 *
 * @example
 * { files: ['ui/design/src/**\/*.kt', '!**\/test/**'], rules: [enforceLayeredImports({
 *   layers: [
 *     { name: 'tokens', packages: ['com.x.design.tokens'] },
 *     { name: 'atoms', packages: ['com.x.design.atoms'] },
 *     { name: 'molecules', packages: ['com.x.design.molecules'] },
 *   ],
 * })] }
 *
 * @example
 * { files: ['src/**\/*.ts', '!**\/*.test.ts'], rules: [enforceLayeredImports({
 *   layers: [
 *     { name: 'domain', paths: ['src/domain/**'] },
 *     { name: 'application', paths: ['src/application/**'] },
 *     { name: 'adapters', paths: ['src/adapters/**'] },
 *   ],
 *   aliases: { '@/': 'src/' },
 * })] }
 */
export function enforceLayeredImports(options: LayeredImportsOptions): Rule {
  const root = slashed(options.root ?? findProbityRoot(process.cwd()))
  // Probity anchors a block's `files`, not a rule's own globs.
  const anchor = (glob: string) => {
    const bare = glob.replace(/^!/, '')
    return bare.startsWith('/') || DRIVE.test(bare) ? glob : anchorGlob(glob, root)
  }
  const aliases = aliasTable(options.aliases ?? {})
  // Array.isArray doesn't narrow a readonly array, hence the cast.
  const ranks: (readonly ImportLayer[])[] = options.layers.map((entry) =>
    Array.isArray(entry) ? (entry as readonly ImportLayer[]) : [entry as ImportLayer],
  )
  const ranked = ranks.flatMap((layers, rank) =>
    layers.map((layer) => ({
      rank,
      layer,
      inPaths: layer.paths?.length ? buildMatcher(layer.paths.map(anchor).map(directoryGlob)) : () => false,
    })),
  )
  const order = ranks
    .map((layers) =>
      layers.length > 1 ? `{${layers.map((layer) => layer.name).join(' | ')}}` : layers[0]!.name,
    )
    .join(' → ')

  function place(name: string): Placement | null {
    const segments = name.split('.')
    let best: (Placement & { length: number }) | null = null
    for (const { rank, layer } of ranked) {
      for (const prefix of layer.packages ?? []) {
        const parts = prefix.split('.')
        if (parts.length > segments.length) continue
        if (!parts.every((part, i) => part === '*' || part === segments[i])) continue
        if (best && best.length >= parts.length) continue
        const captured = parts.flatMap((part, i) => (part === '*' ? [segments[i]!] : []))
        const tag = captured.join('.')
        best = {
          rank,
          length: parts.length,
          unit: `${layer.name}|${tag}`,
          label: tag ? `${layer.name} ${tag}` : layer.name,
        }
      }
    }
    return best && { rank: best.rank, unit: best.unit, label: best.label }
  }

  function placePath(...candidates: string[]): Placement | null {
    const hit = ranked.find(({ inPaths }) => candidates.some(inPaths))
    return hit ? { rank: hit.rank, unit: `${hit.layer.name}|`, label: hit.layer.name } : null
  }

  function placeFile(path: string, content: string): Placement | null {
    const byName = path.endsWith('.swift') || JS_FILE.test(path)
    const pkg = byName ? null : codeOnly(content).match(KOTLIN_PACKAGE)?.[1]
    const byPackage = pkg ? place(pkg) : null
    if (byPackage) return byPackage
    return placePath(slashed(path))
  }

  /** The path a JS/TS specifier names, or null for a bare package. */
  function resolveSpecifier(from: string, specifier: string): string | null {
    if (/^\.\.?(?:\/|$)/.test(specifier)) return resolvePath(posix.dirname(slashed(from)), specifier)
    if (specifier.startsWith('/') || DRIVE.test(specifier)) return resolvePath(root, specifier)
    for (const alias of aliases) {
      const mapped = applyAlias(specifier, alias)
      if (mapped !== null) return resolvePath(root, mapped)
    }
    return null
  }

  /** A JS/TS specifier is placed by the path it resolves to: as
   *  written, with each extension (`./x.js` also as `./x.ts`), or as a
   *  folder's index file. Any other reference is placed by package. */
  function placeRef(path: string, ref: string): Placement | null {
    if (!JS_FILE.test(path)) return place(ref)
    const target = resolveSpecifier(path, ref)
    if (!target) return null
    const stem = target.replace(JS_FILE, '')
    return placePath(
      target,
      ...JS_EXTENSIONS.map((ext) => stem + ext),
      ...JS_EXTENSIONS.map((ext) => target + ext),
      ...JS_EXTENSIONS.map((ext) => `${target}/index${ext}`),
    )
  }

  /** Why `to` may not be referenced from `from`, or null when it may. */
  function breach(from: Placement, to: Placement): string | null {
    if (to.unit === from.unit) return null
    if (to.rank > from.rank) return 'upward'
    if (to.rank === from.rank) return 'sibling'
    if (options.strict && to.rank < from.rank - 1) return 'skip'
    return null
  }

  function breaches(path: string, content: string, from: Placement): Map<string, number> {
    const counts = new Map<string, number>()
    for (const ref of references(path, content)) {
      const to = placeRef(path, ref)
      if (to && breach(from, to)) counts.set(ref, (counts.get(ref) ?? 0) + 1)
    }
    return counts
  }

  return async function enforceLayeredImports(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write') return { kind: 'pass' }
    const from = placeFile(action.path, action.content)
    if (!from) return { kind: 'pass' }
    const after = breaches(action.path, action.content, from)
    if (after.size === 0) return { kind: 'pass' }
    const disk = await ctx?.readFile?.(action.path)
    const before = breaches(action.path, disk?.kind === 'present' ? disk.content : '', from)
    const edges = new Map<string, { kinds: Set<string>; refs: string[] }>()
    for (const [ref, count] of after) {
      if (count <= (before.get(ref) ?? 0)) continue
      const to = placeRef(action.path, ref)!
      const edge = `${from.label} → ${to.label}`
      const entry = edges.get(edge) ?? { kinds: new Set<string>(), refs: [] }
      entry.kinds.add(breach(from, to)!)
      entry.refs.push(ref)
      edges.set(edge, entry)
    }
    if (edges.size === 0) return { kind: 'pass' }
    const kinds = new Set([...edges.values()].flatMap((e) => [...e.kinds]))
    const why = [
      kinds.has('upward') && 'a layer may reference only layers below it',
      kinds.has('sibling') && 'siblings at one rank may not reference each other',
      kinds.has('skip') && 'with strict layering, only the layer directly below',
    ].filter(Boolean)
    const listed = [...edges].map(([edge, { refs }]) => `${edge} (${refs.join(', ')})`)
    const hint = options.hint ? ` ${options.hint}.` : ''
    return {
      kind: 'violation',
      reason:
        `This write adds a reference against the layer order: ${listed.join('; ')}. ` +
        `Layers, lowest first: ${order}; ${why.join('; ')}. ` +
        'Move what both need down into a lower layer, or move this code up ' +
        `to the layer that may use it.${hint} Existing references in the file ` +
        'are untouched by this rule — only new ones are blocked.',
    }
  }
}
