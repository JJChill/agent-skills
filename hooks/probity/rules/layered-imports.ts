import type { Action, Rule, RuleContext, RuleResult } from '@nizos/probity'

import { posix } from 'node:path'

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
  /** JS/TS path aliases, as in tsconfig `paths`: a specifier starting
   *  with a key (`'@/'`) has it replaced by the value (`'src/'`), read
   *  from `root`. Longest key first. tsconfig itself is not read. */
  aliases?: Readonly<Record<string, string>>
  /** Project root that relative `paths` globs and alias targets are
   *  anchored at. Default: the working directory, which is the
   *  project root in a Probity hook process. */
  root?: string
}

type Placement = { rank: number; unit: string; label: string }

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

const JS_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const JS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']

/** Words after which a `/` starts a regex literal, not a division. */
const BEFORE_REGEX =
  /(?:^|[^\w$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/

function regexAllowed(code: string): boolean {
  const before = code.trimEnd()
  if (before === '') return true
  if ('(,=:[!&|?{};+-*%<>~^'.includes(before[before.length - 1]!)) return true
  return BEFORE_REGEX.test(before)
}

/**
 * Blanks JS/TS comments, template literal text and regex literals, and
 * swaps each string literal for a `"#n"` token indexing `strings`, so
 * the import forms are matched on code alone. Code inside a template's
 * `${…}` is kept. A best-effort lexer, not a parser: JSX text holding
 * an apostrophe blanks the rest of its line.
 */
function jsCode(source: string): { code: string; strings: string[] } {
  const strings: string[] = []
  let out = ''
  let i = 0
  let depth = 0
  // Brace depth outside each open `${`, innermost last.
  const substitutions: number[] = []

  /** Skips template text from `i` to its closing backtick or next `${`. */
  function skipTemplate(): void {
    while (i < source.length) {
      if (source[i] === '\\') i += 2
      else if (source[i] === '`') {
        i += 1
        return
      } else if (source[i] === '$' && source[i + 1] === '{') {
        i += 2
        substitutions.push(depth)
        depth += 1
        return
      } else i += 1
    }
  }

  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? source.length : end
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      out += ' '
    } else if (ch === '"' || ch === "'") {
      let j = i + 1
      let value = ''
      while (j < source.length && source[j] !== ch && source[j] !== '\n') {
        if (source[j] === '\\') {
          value += source[j + 1] ?? ''
          j += 2
        } else {
          value += source[j]
          j += 1
        }
      }
      i = j + 1
      out += `"#${strings.length}"`
      strings.push(value)
    } else if (ch === '`') {
      i += 1
      out += '``'
      skipTemplate()
    } else if (ch === '/' && regexAllowed(out)) {
      let j = i + 1
      let inClass = false
      while (j < source.length && source[j] !== '\n') {
        if (source[j] === '\\') j += 1
        else if (source[j] === '[') inClass = true
        else if (source[j] === ']') inClass = false
        else if (source[j] === '/' && !inClass) break
        j += 1
      }
      i = j + 1
      out += '/./'
    } else if (ch === '}' && substitutions.at(-1) === depth - 1) {
      substitutions.pop()
      depth -= 1
      i += 1
      out += '``'
      skipTemplate()
    } else {
      if (ch === '{') depth += 1
      if (ch === '}') depth -= 1
      out += ch
      i += 1
    }
  }
  return { code: out, strings }
}

/**
 * JS/TS import forms whose specifier is a lone string literal:
 * `import … from 'x'`, `export … from 'x'`, `import 'x'`,
 * `import('x')`, `require('x')` and `import x = require('x')`.
 * `from "x"` is valid only in an import or export declaration, so the
 * keyword is enough to tell it from other code.
 */
const JS_IMPORT =
  /(?<![\w$.])(?:(?:from|import)\s*"#(\d+)"|(?:import|require)\s*\(\s*"#(\d+)"\s*[,)])/g

function jsSpecifiers(content: string): string[] {
  const { code, strings } = jsCode(content)
  return [...code.matchAll(JS_IMPORT)].map((m) => strings[Number(m[1] ?? m[2])]!)
}

/** What the code references: every qualified name in Kotlin, import
 *  paths in Swift, import specifiers in JS/TS. */
function references(path: string, content: string): string[] {
  if (JS_FILE.test(path)) return jsSpecifiers(content)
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
 * a lone string-literal argument, and `import x = require('x')`.
 * `import type` counts: a type is still a dependency on its layer, as
 * a Kotlin import of a type is. A relative specifier resolves against
 * the importing file and an `aliases` one against `root`; the path is
 * placed by the layers' `paths` globs, tried as written, with each JS
 * extension and as a folder's `index` file. A bare package specifier
 * (`react`) is in no layer.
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
  const root = (options.root ?? process.cwd()).replace(/\\/g, '/')
  // Probity anchors a block's `files`, not a rule's own globs.
  const anchor = (glob: string) => (glob.replace(/^!/, '').startsWith('/') ? glob : anchorGlob(glob, root))
  const aliases = Object.entries(options.aliases ?? {}).sort(([a], [b]) => b.length - a.length)
  // Array.isArray doesn't narrow a readonly array, hence the cast.
  const ranks: (readonly ImportLayer[])[] = options.layers.map((entry) =>
    Array.isArray(entry) ? (entry as readonly ImportLayer[]) : [entry as ImportLayer],
  )
  const ranked = ranks.flatMap((layers, rank) =>
    layers.map((layer) => ({
      rank,
      layer,
      inPaths: layer.paths?.length ? buildMatcher(layer.paths.map(anchor)) : () => false,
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
    return placePath(path)
  }

  /** The path a JS/TS specifier names, or null for a bare package. */
  function resolveSpecifier(from: string, specifier: string): string | null {
    if (/^\.\.?(?:\/|$)/.test(specifier)) {
      return posix.resolve(posix.dirname(from.replace(/\\/g, '/')), specifier)
    }
    if (specifier.startsWith('/')) return posix.normalize(specifier)
    const alias = aliases.find(([key]) => specifier.startsWith(key))
    return alias ? posix.resolve(root, alias[1] + specifier.slice(alias[0].length)) : null
  }

  /** A JS/TS specifier is placed by the path it resolves to (as
   *  written, with each extension, or as a folder's index file); any
   *  other reference by package. */
  function placeRef(path: string, ref: string): Placement | null {
    if (!JS_FILE.test(path)) return place(ref)
    const target = resolveSpecifier(path, ref)
    if (!target) return null
    return placePath(
      target,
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
