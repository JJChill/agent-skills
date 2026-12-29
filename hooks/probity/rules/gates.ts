import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Action, Rule, RuleContext, RuleResult } from '@nizos/probity'

import {
  canonical,
  commitTrees,
  gitToplevel,
  isGitCommit,
  leadingCdDirectory,
  nestedCommitTrees,
  owningTree,
  runDirectories,
  splitTopLevelCommands,
  worktreeRoots,
  type Known,
} from './commit-target.js'
import { callDirectories } from './call-directories.js'
import { commitAlias } from './commit-alias.js'
import { commitFiles, UnreadableCommitPaths } from './commit-files.js'
import { bringsInUncommitted, directIncomingCommit } from './incoming-commits.js'
import { withJudgeTask } from './judge-task.js'
import { sessionCwd } from './shell-writes.js'
import { JUDGE_FAILURE_REASON, PROVIDER_UNAVAILABLE, isJudgeUnavailable, isUnjudgedDeny, judgeOutput } from './trace-forms.js'

/**
 * Language-neutral gate rules. These accumulated in the Kotlin preset
 * (`kotlin.ts`) because that's where the real-project trials happened,
 * but nothing in them is Kotlin-specific — they take every
 * language-shaped decision (what a test command looks like, what an
 * ambient-effect call looks like) as a pattern option. This module is
 * their canonical home; `kotlin.ts` re-exports wrappers that apply the
 * Kotlin/Gradle defaults, so existing preset configs are unchanged.
 *
 * All rules here are deterministic — no AI call — and delta-based
 * where they judge file content: only what a write INTRODUCES blocks,
 * so brownfield files migrate incrementally instead of freezing.
 */

/**
 * A labeled content pattern; the label names the hit in deny text.
 *
 * `unless`: a file content for which the pattern's hits don't count,
 * e.g. one that binds a local of the global's name. A write can't
 * exempt itself: the exemption holds only when the content after the
 * write qualifies and so did the content before it, unless the
 * pattern had no hits before (a new file, or one that never used the
 * global). Otherwise hits are counted as usual, so removing the
 * qualifying code doesn't make every existing use look new.
 *
 * `hint`: appended to the deny text when this pattern is among the hits.
 */
export type NamedPattern = {
  label: string
  pattern: RegExp
  unless?: (content: string) => boolean
  hint?: string
}

function countMatches(content: string, named: NamedPattern): number {
  let count = 0
  for (const _ of content.matchAll(named.pattern)) count++
  return count
}

/** Patterns whose occurrence count grows from before → after. */
export async function introducedPatterns(
  action: { path: string; content: string },
  ctx: RuleContext | undefined,
  patterns: NamedPattern[],
): Promise<string[]> {
  const hits = patterns.filter((p) => countMatches(action.content, p) > 0)
  if (hits.length === 0) return []
  const before = await ctx?.readFile?.(action.path)
  const beforeContent = before?.kind === 'present' ? before.content : ''
  return hits
    .filter((p) => {
      const beforeCount = countMatches(beforeContent, p)
      const exempt =
        p.unless !== undefined &&
        p.unless(action.content) &&
        (beforeCount === 0 || p.unless(beforeContent))
      return !exempt && countMatches(action.content, p) > beforeCount
    })
    .map(({ label }) => label)
}

/**
 * A browser/runtime global used as itself: not a property of something
 * else (`this.document`, `client.fetch`), not the tail of a longer
 * identifier (`myDocument`, `refetch`). `globalThis.`, `window.` and
 * `self.` are let through as prefixes, since they name the same global.
 */
const JS_GLOBAL = String.raw`(?<![\w$]|(?<!(?<![\w$.])(?:globalThis|window|self))\.)`

/** `globalThis.`, `window.` or `self.`, named as a global itself. */
const JS_GLOBAL_PREFIX = String.raw`(?:(?<![\w$.])(?:globalThis|window|self)\.)`

/** Not in a type query: `typeof Date.now`, `typeof globalThis.performance.now`. */
const JS_NOT_TYPEOF = String.raw`(?<!\btypeof\s+${JS_GLOBAL_PREFIX}?)`

/**
 * A parenthesised list nested at most four deep, built up rather than
 * recursive so matching stays linear: each alternative starts with a
 * different character, so there is nothing to backtrack into.
 */
const JS_PARAMS = [1, 2, 3].reduce(
  (inner) => String.raw`\((?:[^()]|${inner})*\)`,
  String.raw`\([^()]*\)`,
)

/**
 * `fetch(` as a call, including `fetch?.(` and `fetch!(`. A method
 * definition or signature named `fetch` (`fetch(id) {`, `fetch(id):
 * Item`) is not a call: its parameter list is followed by a body on the
 * same line or by a return type. In a ternary consequent (`ok ? fetch(a)
 * : b`, `ok ? x || !fetch(a) : b`) a colon after the call is the
 * ternary's, so only a body rules it out there.
 */
const JS_TERNARY_BEFORE = String.raw`\?[^?:;{}\n]{0,200}`
const JS_FETCH_CALL = new RegExp(
  String.raw`${JS_GLOBAL}fetch\s*(?:\?\.|!)?\s*(?=\()` +
    String.raw`(?:(?<=${JS_TERNARY_BEFORE}fetch\s*(?:\?\.|!)?\s*)` +
    String.raw`(?!${JS_PARAMS}[ \t]*\{)|(?!${JS_PARAMS}(?:\s*:|[ \t]*\{)))`,
  'g',
)

/**
 * The end of the statement that starts at `from`: a `;` or a line break
 * outside brackets, unless the line plainly continues (it ends in `=`,
 * `|`, `&`, `,`, `:`, `?` or `=>`, or the next line starts with `|`,
 * `&`, `?`, `:` or `.`). With `endAtBrace`, the brace closing a body
 * (`interface X { … }`, `declare module 'x' { … }`) ends it too.
 * Unclosed brackets run to the end of the file.
 */
function jsStatementEnd(src: string, from: number, endAtBrace: boolean): number {
  let depth = 0
  // The first non-whitespace index after the current whitespace run,
  // found once per run: rescanning it at every line break of a long
  // run of them would be quadratic.
  let nextCode = -1
  for (let i = from; i < src.length; i++) {
    const c = src[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth = Math.max(0, depth - 1)
      if (endAtBrace && depth === 0 && c === '}') return i + 1
    } else if (depth === 0 && c === ';') return i + 1
    else if (depth === 0 && c === '\n') {
      // Only a line's own trailing spaces are scanned back over, so
      // each character is passed at most once here.
      let p = i - 1
      while (p >= from && (src[p] === ' ' || src[p] === '\t' || src[p] === '\r')) p--
      if (nextCode <= i) {
        nextCode = i + 1
        while (nextCode < src.length && isJsSpace(src.charCodeAt(nextCode))) nextCode++
      }
      const last = src[p] ?? ''
      const next = src[nextCode] ?? ''
      const continues =
        '=|&,:?'.includes(last) ||
        (last === '>' && src[p - 1] === '=') ||
        '|&?:.'.includes(next)
      if (!continues || next === '') return i
    }
  }
  return src.length
}

/** Space, tab, line breaks, form feed, vertical tab. */
function isJsSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13)
}

// One `\s*` between the name and `=` (and one inside the optional
// generic): two adjacent `\s*` could split a long run of spaces every
// way, which is quadratic.
const JS_TYPE_DECLARATION =
  /(?<![\w$.])(?:interface\s+[A-Za-z_$]|type\s+[A-Za-z_$][\w$]*\s*(?:<[^=;\n]{0,200}>\s*)?=|declare\s+[A-Za-z_$])/g

/** End of a `'…'` or `"…"` string opened at `i` (it stops at a line break). */
function jsStringEnd(src: string, i: number): number {
  const quote = src[i]
  let j = i + 1
  while (j < src.length && src[j] !== quote && src[j] !== '\n') {
    j += src[j] === '\\' ? 2 : 1
  }
  return Math.min(j + 1, src.length)
}

/**
 * End of the template literal opened at `i`, `${…}` expressions and
 * templates nested in them included. An explicit stack, not
 * recursion, so deep nesting can't overflow; each character is read
 * once.
 */
function jsTemplateEnd(src: string, i: number): number {
  // 'text' while in template text; a number is the brace depth inside
  // a `${…}` expression.
  const stack: Array<'text' | number> = ['text']
  let j = i + 1
  while (j < src.length) {
    const top = stack[stack.length - 1]!
    const c = src[j]
    if (top === 'text') {
      if (c === '\\') j += 2
      else if (c === '`') {
        stack.pop()
        j++
        if (stack.length === 0) return j
      } else if (c === '$' && src[j + 1] === '{') {
        stack.push(0)
        j += 2
      } else j++
    } else if (c === '`') {
      stack.push('text')
      j++
    } else if (c === '"' || c === "'") j = jsStringEnd(src, j)
    else if (c === '/' && src[j + 1] === '/') {
      const nl = src.indexOf('\n', j)
      j = nl < 0 ? src.length : nl
    } else if (c === '/' && src[j + 1] === '*') {
      const close = src.indexOf('*/', j + 2)
      j = close < 0 ? src.length : close + 2
    } else if (c === '{') {
      stack[stack.length - 1] = top + 1
      j++
    } else if (c === '}') {
      if (top === 0) stack.pop()
      else stack[stack.length - 1] = top - 1
      j++
    } else j++
  }
  return src.length
}

/** Keywords after which a `/` starts a regex rather than dividing. */
const JS_REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
])

/**
 * Whether a `/` whose previous code character is at `prev` (or which
 * follows a string, template or regex literal) starts a regex literal. The usual heuristic: after an operand (a name, a
 * number, a closing bracket, a literal) it divides; after an operator,
 * an opening bracket, a keyword such as `return`, or at the start, it
 * starts a regex.
 */
function jsSlashStartsRegex(src: string, prev: number, afterLiteral: boolean): boolean {
  if (afterLiteral) return false
  if (prev < 0) return true
  const c = src[prev]!
  if (')]}"\'`'.includes(c)) return false
  if (!/[\w$]/.test(c)) return true
  let start = prev
  while (start > 0 && prev - start < 12 && /[\w$]/.test(src[start - 1]!)) start--
  return JS_REGEX_AFTER_WORD.has(src.slice(start, prev + 1))
}

/**
 * End of the regex literal opened at `i`, or -1 when there is none on
 * this line. The body scan is bounded, so a file of unclosed `/[`
 * can't make it quadratic.
 */
function jsRegexEnd(src: string, i: number): number {
  let inClass = false
  for (let j = i + 1; j < src.length && j - i < 500; j++) {
    const c = src[j]
    if (c === '\n') return -1
    if (c === '\\') j++
    else if (c === '[') inClass = true
    else if (c === ']') inClass = false
    else if (c === '/' && !inClass) {
      let end = j + 1
      while (end < src.length && /[a-z]/.test(src[end]!)) end++
      return end
    }
  }
  return -1
}

/**
 * `src` with what binds no runtime name blanked to spaces (line breaks
 * kept): comments, string and template literals (nested templates and
 * `${…}` included), regex literals, and type-only declarations
 * (`interface`, `type X =`, `declare …`), whose parameter names are
 * types, not locals. A linear scan. Telling a regex from a division is
 * a heuristic; a wrong guess can blank too much, which only makes a
 * binding harder to find, so the screen errs towards flagging.
 */
function blankJsNonBindingText(src: string): string {
  const out = src.split('')
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }
  // The last code character before `i`, and whether it ended a
  // literal, for the regex heuristic.
  let prev = -1
  let afterLiteral = false
  for (let i = 0; i < src.length; ) {
    const c = src[i]!
    const d = src[i + 1]
    let end = -1
    let operand = false
    if (c === '/' && d === '/') {
      end = src.indexOf('\n', i)
      if (end < 0) end = src.length
    } else if (c === '/' && d === '*') {
      end = src.indexOf('*/', i + 2)
      end = end < 0 ? src.length : end + 2
    } else if (c === '"' || c === "'") {
      end = jsStringEnd(src, i)
      operand = true
    } else if (c === '`') {
      end = jsTemplateEnd(src, i)
      operand = true
    } else if (c === '/' && jsSlashStartsRegex(src, prev, afterLiteral)) {
      end = jsRegexEnd(src, i)
      operand = end >= 0
    }
    if (end >= 0) {
      blank(i, end)
      // A literal is an operand, so a `/` after it divides; a comment
      // leaves the previous code character as it was.
      if (operand) {
        prev = end - 1
        afterLiteral = true
      }
      i = end
    } else {
      if (!isJsSpace(src.charCodeAt(i))) {
        prev = i
        afterLiteral = false
      }
      i++
    }
  }
  const code = out.join('')
  JS_TYPE_DECLARATION.lastIndex = 0
  for (let m = JS_TYPE_DECLARATION.exec(code); m; m = JS_TYPE_DECLARATION.exec(code)) {
    // A `type X =` alias can hold an object type and go on after it
    // (`{ a: 1 } | B`); an interface or `declare` body ends at its brace.
    const end = jsStatementEnd(code, m.index, !m[0].startsWith('type'))
    blank(m.index, end)
    JS_TYPE_DECLARATION.lastIndex = Math.max(end, m.index + 1)
  }
  return out.join('')
}

/** One-entry-per-content memo: each write tests before and after. */
const blankedCache = new Map<string, string>()
function blankedForBindings(src: string): string {
  let blanked = blankedCache.get(src)
  if (blanked === undefined) {
    blanked = blankJsNonBindingText(src)
    if (blankedCache.size >= 4) blankedCache.clear()
    blankedCache.set(src, blanked)
  }
  return blanked
}

/**
 * Whether the code binds `name` itself: a `const`/`let`/`var`
 * (including `for (const name of …)` and a destructuring), a parameter
 * (typed, or in a list followed by a body or `=>`), an arrow's lone
 * parameter, or a `catch (name)`. Comments, strings and type-only
 * declarations are blanked first, and a local that only aliases the
 * global (`const document = globalThis.document`, `const { navigator }
 * = globalThis`) doesn't count. Heuristic, not scope analysis: one
 * binding anywhere in the file exempts every use of the name in it.
 * Every scan is bounded, so no input makes it quadratic.
 */
function jsBindsName(name: string): (content: string) => boolean {
  const id = String.raw`(?<![\w$.])${name}(?![\w$])`
  const global = String.raw`(?:globalThis|window|self)\b(?!\s*[.[(])`
  const alias = String.raw`(?:globalThis|window|self)\s*\.\s*${name}\b(?!\s*[.[(])`
  const binding = new RegExp(
    [
      String.raw`\b(?:const|let|var)\s+${name}(?![\w$])(?!\s*=\s*(?:${alias}|${global}))`,
      String.raw`\b(?:const|let|var)\s*[{[][^=;{}[\]]{0,500}?${id}(?!\s*:)(?![^=;]{0,500}=\s*${global})`,
      String.raw`\bcatch\s*\(\s*${name}\s*\)`,
      String.raw`${id}\s*=>`,
      String.raw`\((?:[^(){}]{0,500}?,)?\s*${id}\s*\??\s*:`,
      String.raw`(?<!\b(?:if|while|switch|with|for)\s*)\((?:[^(){}]{0,500}?,)?\s*${id}\s*(?:=[^(){},]{0,200})?(?:,[^(){}]{0,500})?\)[ \t]*(?::[^{};=\n]{0,200})?(?:=>|\{)`,
    ].join('|'),
  )
  return (content) => binding.test(blankedForBindings(content))
}

/** The deny-text note for patterns that name a global. */
const JS_SHADOW_HINT =
  'If a hit is a local that shadows the global (`const fetch = …`, a ' +
  'parameter named `document`), rename the local: this screen has no ' +
  'scope analysis.'

/** The deny-text note for `navigator.`, `document.` and `window.`. */
const JS_BINDING_HINT =
  'A file whose code already binds `window`, `document` or `navigator` ' +
  'itself (a `const`, a parameter) gets no screening of access through ' +
  'that name; storage and `fetch` are still screened. Here no such ' +
  'binding was there before this write, so the name is the global.'

/**
 * A storage global used as a value: not a string (`'localStorage'`),
 * an object key or type member (`localStorage: true`; a ternary's
 * colon still counts), an imported name (`import { localStorage }
 * from '../ports/storage'`), or a `typeof` operand.
 */
function jsStorageGlobal(name: string): RegExp {
  return new RegExp(
    String.raw`(?<!['"\x60])(?<!\bimport\s+(?:type\s+)?)${JS_NOT_TYPEOF}${JS_GLOBAL}${name}\b` +
      String.raw`(?:(?<=${JS_TERNARY_BEFORE})|(?!\s*\??:))` +
      String.raw`(?![\w$\s,]{0,200}\}\s*from\b)`,
    'g',
  )
}

/**
 * Ambient effects for a JS/TS core: OS clock, randomness, environment
 * reads, and browser I/O globals. Pass to {@link forbidNewAmbientEffects}
 * from a JS/TS config. `process.env` reads belong in the composition
 * root or a config adapter; if your core legitimately branches on
 * injected config, that config should arrive through a port, not the
 * OS. An uncalled reference (`const now = Date.now`) is the same
 * dependency, called later; `typeof Date.now` in a type is not.
 *
 * Little scope analysis: `navigator.`, `document.` and `window.` don't
 * count in a file that binds that name itself, but any other local that
 * shadows a global (`const fetch = …`) is flagged, and the deny text
 * says to rename it.
 */
export const JS_AMBIENT_EFFECT_PATTERNS: NamedPattern[] = [
  { label: 'Date.now()', pattern: /\bDate\.now\s*\(/g },
  {
    label: 'Date.now (uncalled reference)',
    pattern: new RegExp(String.raw`${JS_NOT_TYPEOF}\bDate\.now\b(?!\s*\()`, 'g'),
  },
  { label: 'new Date() (argless)', pattern: /\bnew\s+Date\s*\(\s*\)/g },
  { label: 'Math.random()', pattern: /\bMath\.random\s*\(/g },
  {
    label: 'Math.random (uncalled reference)',
    pattern: new RegExp(String.raw`${JS_NOT_TYPEOF}\bMath\.random\b(?!\s*\()`, 'g'),
  },
  {
    label: 'performance.now()',
    pattern: new RegExp(String.raw`${JS_GLOBAL}performance\.now\s*\(`, 'g'),
    hint: JS_SHADOW_HINT,
  },
  {
    label: 'performance.now (uncalled reference)',
    pattern: new RegExp(
      String.raw`${JS_NOT_TYPEOF}${JS_GLOBAL}performance\.now\b(?!\s*\()`,
      'g',
    ),
    hint: JS_SHADOW_HINT,
  },
  { label: 'crypto.randomUUID()', pattern: /\bcrypto\.randomUUID\s*\(/g },
  { label: 'randomUUID()', pattern: /\brandomUUID\s*\(/g },
  {
    label: 'crypto.getRandomValues()',
    pattern: /\bcrypto\.getRandomValues\s*\(/g,
  },
  { label: 'process.env', pattern: /\bprocess\.env\b/g },
  { label: 'fetch()', pattern: JS_FETCH_CALL, hint: JS_SHADOW_HINT },
  {
    label: 'fetch (uncalled reference)',
    pattern: new RegExp(
      String.raw`${JS_NOT_TYPEOF}${JS_GLOBAL_PREFIX}fetch\b(?!\s*(?:\?\.|!)?\s*\()`,
      'g',
    ),
  },
  ...['indexedDB', 'localStorage', 'sessionStorage'].map((name) => ({
    label: name,
    pattern: jsStorageGlobal(name),
    hint: JS_SHADOW_HINT,
  })),
  ...['WebSocket', 'XMLHttpRequest'].map((name) => ({
    label: `new ${name}()`,
    pattern: new RegExp(
      String.raw`\bnew\s+${JS_GLOBAL_PREFIX}?${name}\s*\(`,
      'g',
    ),
  })),
  // The dot must start a member name, so prose ending "…the document."
  // or "window..." doesn't count.
  ...['navigator', 'document', 'window'].map((name) => ({
    label: `${name}.*`,
    pattern: new RegExp(
      String.raw`${JS_NOT_TYPEOF}${JS_GLOBAL}${name}\??\.(?=[A-Za-z_$#])`,
      'g',
    ),
    unless: jsBindsName(name),
    hint: JS_BINDING_HINT,
  })),
]

/**
 * Blocks production writes that introduce direct ambient-effect calls.
 * Under ports-and-adapters these are unowned dependencies: clock,
 * randomness, environment, and I/O globals (JS's `fetch`, `document`,
 * `localStorage`) are ports.
 *
 * Delta-based: pre-existing call sites in a brownfield codebase don't
 * block edits to their files; only net-new occurrences do. Scope to
 * production sources — tests and adapter implementations (e.g. a
 * `SystemClock`) legitimately touch the real OS, so exclude adapter
 * paths via globs or negations.
 *
 * @param options.patterns — what an ambient-effect call looks like in
 *   your language ({@link JS_AMBIENT_EFFECT_PATTERNS} for JS/TS; the
 *   Kotlin preset supplies JVM patterns). Each RegExp needs `g`.
 * @param options.seamHint — appended to the block message to point
 *   the agent at the project's canonical seam(s), e.g.
 *   "inject the Clock port from src/ports/clock.ts".
 */
export function forbidNewAmbientEffects(options: {
  patterns: NamedPattern[]
  seamHint?: string
}): Rule {
  return async function forbidNewAmbientEffects(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write') return { kind: 'pass' }
    const introduced = await introducedPatterns(action, ctx, options.patterns)
    if (introduced.length === 0) return { kind: 'pass' }
    const hint = options.seamHint ? ` ${options.seamHint}.` : ''
    const notes = [
      ...new Set(
        options.patterns
          .filter((p) => p.hint && introduced.includes(p.label))
          .map((p) => ` ${p.hint}`),
      ),
    ].join('')
    return {
      kind: 'violation',
      reason:
        `This write introduces direct ambient-effect calls (${introduced.join(
          ', ',
        )}). Clock, randomness, environment, and I/O globals are ` +
        'unowned dependencies: reach them through a port injected into this ' +
        `code, implemented by a thin adapter.${hint} Existing call ` +
        'sites in the file are untouched by this rule — only new ones ' +
        `are blocked.${notes}`,
    }
  }
}

/**
 * Fixed waits for a JS/TS acceptance suite: Playwright's
 * `waitForTimeout`, timer-based sleeps, Cypress's numeric `cy.wait`,
 * sleep helpers, and WebdriverIO's `browser.pause`. Pass to
 * {@link forbidNewFixedWaits}.
 */
export const JS_FIXED_WAIT_PATTERNS: NamedPattern[] = [
  { label: 'waitForTimeout()', pattern: /\bwaitForTimeout\s*\(/g },
  { label: 'setTimeout()', pattern: /\bsetTimeout\s*\(/g },
  { label: 'cy.wait(<ms>)', pattern: /\bcy\.wait\s*\(\s*\d/g },
  { label: 'sleep()', pattern: /\bsleep\s*\(/g },
  { label: 'browser.pause()', pattern: /\bbrowser\.pause\s*\(/g },
]

/** Blanks comments so a wait named in prose doesn't count as a call.
 *  Naive about strings: a `//` inside a string literal hides the rest
 *  of its line, which can only make the screen miss, never misfire. */
function withoutComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')
}

/**
 * Blocks acceptance-suite writes that introduce a fixed wait (issue
 * #119). A sleep postpones a race instead of fixing it and wastes time
 * on every passing run: protocol drivers wait for the concluding
 * event through one poll-with-timeout helper. Scope it to the whole
 * acceptance suite (scenarios, DSL, and drivers), and exempt that one
 * helper with a `!` glob.
 *
 * Delta-based like {@link forbidNewAmbientEffects}: waits already in a
 * file don't block edits to it; only new ones do. Waits named in
 * comments don't count.
 */
export function forbidNewFixedWaits(options: { patterns: NamedPattern[] }): Rule {
  return async function forbidNewFixedWaits(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write') return { kind: 'pass' }
    const uncommented: RuleContext = {
      ...ctx,
      readFile: async (path) => {
        const before = await ctx?.readFile?.(path)
        return before?.kind === 'present'
          ? { ...before, content: withoutComments(before.content) }
          : (before ?? { kind: 'absent' })
      },
    }
    const introduced = await introducedPatterns(
      { path: action.path, content: withoutComments(action.content) },
      uncommented,
      options.patterns,
    )
    if (introduced.length === 0) return { kind: 'pass' }
    return {
      kind: 'violation',
      reason:
        `This write adds a fixed wait to the acceptance suite (${introduced.join(', ')}). ` +
        'A sleep postpones a race instead of fixing it, and costs its ' +
        'full delay on every passing run. Wait for the concluding event ' +
        'instead: poll for the observable outcome with a generous ' +
        "timeout through the suite's one poll helper, so the test is " +
        'fast when the system is fast and tolerant when it is slow. ' +
        'To move time forward, advance a test clock behind the clock ' +
        'port. Waits already in the file are untouched by this rule — ' +
        'only new ones are blocked (see the acceptance-testing skill, ' +
        'Test Isolation).',
    }
  }
}

// Probity's transcript reader refuses files over 100 MiB and throws
// "file at <path> exceeds <n> bytes" from ctx.history() (issue #54).
const TRANSCRIPT_TOO_LARGE = /^file at (.+) exceeds (\d+) bytes$/

/**
 * Turns Probity's "transcript too large" error into a deny that names
 * the cause and the fix; rethrows any other error, so the engine still
 * fails closed on it. Without this, the engine reports the oversized
 * transcript as an opaque `rule error` on every history-based rule
 * until the session is restarted (issue #54). `probity-claude` avoids
 * the limit by handing Probity the transcript's newest part.
 */
export function transcriptLimitViolation(error: unknown): RuleResult {
  const match =
    error instanceof Error ? error.message.match(TRANSCRIPT_TOO_LARGE) : null
  if (!match) throw error
  const limitMiB = Math.round(Number(match[2]) / (1024 * 1024))
  return {
    kind: 'violation',
    reason:
      `Probity could not read this session's transcript (${match[1]}): ` +
      `it is larger than Probity's ${limitMiB} MiB limit, so this check ` +
      'cannot see the session history and stays blocked (fail closed). ' +
      'This is not a judgement of your change. Fix: run the hook through ' +
      "@jjchill/probity-rules' probity-claude bin (0.4.9 or later), which " +
      'reads only the newest part of a long transcript, or start a new ' +
      'session. Do not bypass the hook.',
  }
}

/**
 * Commit-on-green, strictly: Probity's `requireCommand` checks only
 * that a matching test invocation was *recorded* after the last write
 * and would happily pass a transcript whose latest run FAILED. This
 * rule additionally judges the recorded run's output: the last
 * matching test command after the last write must look green
 * (`successPattern` present, `failurePattern` absent).
 *
 * Inherent limit (unchanged from requireCommand): the gate sees only
 * the session transcript. A green run in another terminal, CI, or a
 * wrapper script is invisible — rerun the suite in-session, and keep
 * the CI mirror for human commits.
 *
 * Applies to: `git commit` commands, including `git -C <dir> commit`
 * and `git -c key=value commit`. Deterministic — no AI call.
 *
 * @param options.command — regex matching a test invocation.
 * @param options.commandPredicate — optional additive filter over the
 *   raw command string: a recorded command counts only when both the
 *   regex matches AND this returns true. Narrows, never widens, what
 *   the regex accepts — lets a language preset layer a structural
 *   parse on top of a broad regex.
 * @param options.successPattern — output must match to count as green.
 * @param options.extraSuccessPredicate — optional command-aware extra
 *   way to count a matched run as green (e.g. a structured exit-status
 *   envelope the runner's own text banner wouldn't contain). Receives
 *   the matched run's command and output. A run is green if EITHER
 *   `successPattern` matches OR this returns true — but
 *   `failurePattern`/`extraFailurePredicate` still win over both.
 * @param options.failurePattern — output matching this is red even if
 *   the success pattern also appears.
 * @param options.extraFailurePredicate — optional command-aware extra
 *   way to mark a matched run red (e.g. a structured exit-status
 *   envelope reporting nonzero/malformed with no failure TEXT).
 *   Receives the matched run's command and output; wins over both
 *   `successPattern` and `extraSuccessPredicate`.
 * @param options.enforceForPaths — only demand the run when the
 *   pending commit stages a file whose repo-relative path matches.
 *   Scopes an expensive suite to the code it covers — infra/docs-only
 *   commits pay no friction. Commit-accurate (reads git's staged set,
 *   not session history), plus whatever the same command stages or
 *   names as a commit pathspec (see commit-files.ts). Only a flat
 *   command is read that way: anything more complex, and any listing
 *   error, falls through to enforcing (fail safe).
 * @param options.listCommitFiles — injectable commit-file lister
 *   (defaults to commit-files.ts' `commitFiles`); present for testing.
 *   Its second argument is the root of the tree being committed.
 * @param options.reason — appended to either deny path to name the
 *   suite, accepted forms, and any setup it needs.
 */
export function requireGreenTestRun(options: {
  command: RegExp
  commandPredicate?: (command: string) => boolean
  successPattern: RegExp
  extraSuccessPredicate?: (command: string, output: string) => boolean
  failurePattern: RegExp
  extraFailurePredicate?: (command: string, output: string) => boolean
  enforceForPaths?: RegExp
  listCommitFiles?: (command: string, cwd: string) => string[]
  reason?: string
}): Rule {
  const isTestCommand = (command: string) =>
    options.command.test(command) && (!options.commandPredicate || options.commandPredicate(command))
  return async function requireGreenTestRun(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'command') return { kind: 'pass' }
    const alias = commitAlias(action.command, sessionCwd(process.cwd()))
    if (alias !== null) {
      return {
        kind: 'violation',
        reason:
          `This commits through the git alias \`${alias}\`, which hides what it commits and where from the commit gates. ` +
          'Write the command out as `git commit …` instead.',
      }
    }
    const uncommitted = directIncomingCommit(action.command, sessionCwd(process.cwd()), options.enforceForPaths)
    if (uncommitted !== null) {
      return {
        kind: 'violation',
        reason:
          'This commits code from another commit or a patch before the suite has run on it. ' +
          `Bring it in uncommitted, one commit at a time, with \`${uncommitted}\`, run the test suite, then \`git commit\` it. ` +
          'For a cherry-pick, `git commit -C <commit>` keeps its author and message. ' +
          'After a conflict, stage the resolution, run the suite and `git commit`.' +
          (options.enforceForPaths
            ? ' If it touches no code the suite covers, run it in a call of its own with no other options, so the path scope can apply.'
            : ''),
      }
    }
    if (!isGitCommit(action.command)) return { kind: 'pass' }
    // Scope the gate to commits that stage code the suite validates.
    // On any error listing files, fall through and enforce (fail safe).
    let unreadableWhy: string | undefined
    if (options.enforceForPaths) {
      const pattern = options.enforceForPaths
      // A commit inside a git tree nested in the project (a linked
      // worktree at .claude/worktrees/<name>) is scoped by that tree's
      // staged files, not the project's (issue #63). The command starts
      // in the session's cwd, which may be inside such a tree (#250).
      const session = sessionCwd(process.cwd())
      let files: string[] | undefined
      try {
        if (options.listCommitFiles) {
          const trees = nestedCommitTrees(action.command, gitToplevel(session) ?? session, session)
          files = trees.flatMap((tree) => options.listCommitFiles!(action.command, tree ?? session))
        } else {
          files = commitFiles(action.command, session, isTestCommand)
        }
      } catch (error) {
        files = undefined
        if (error instanceof UnreadableCommitPaths) unreadableWhy = error.message
      }
      if (files && !files.some((file) => pattern.test(file))) {
        return { kind: 'pass' }
      }
    }
    if (bringsInUncommitted(action.command)) {
      return {
        kind: 'violation',
        reason:
          'This brings code in from another commit or a patch and commits it before a test run on it is recorded. ' +
          'Bring it in first, run the test suite, then `git commit` in a command of its own.',
      }
    }
    let history
    try {
      history = (await ctx?.history?.()) ?? []
    } catch (error) {
      return transcriptLimitViolation(error)
    }
    // With several worktrees of one repo in a session, a write or a run
    // that is placed in a different worktree says nothing about this
    // commit (issue #152). A change that can't be placed still counts, and
    // a green run that can't be placed doesn't, so the gate fails closed.
    const committed = commitTrees(action.command)
    if (committed.length === 0) committed.push(canonical(gitToplevel(process.cwd()) ?? process.cwd()))
    // Where each recorded call started; the session's directory when the transcript doesn't say.
    // An optimization: with one tree, greenIn places no run, so a long transcript isn't read again.
    const transcript = committed.some((tree) => worktreeRoots(tree).length > 1) ? process.env.PROBITY_SESSION_TRANSCRIPT : undefined
    const calls = callDirectories(transcript ?? '')
    const raw = calls.size > 0 ? ((await ctx?.rawHistory?.()) ?? []) : [] // one entry for each in `history`
    const startOf = (index: number): Known[] => {
      const event = raw[index]
      return (event?.kind === 'action' && calls.get(event.toolUseId ?? '')) || [sessionCwd(process.cwd())]
    }
    // Each tree it commits in needs a green run of its own.
    for (const tree of committed) {
      const result = greenIn(tree, history, startOf, unreadableWhy)
      if (result.kind === 'violation') return result
    }
    return { kind: 'pass' }
  }

  /** Whether `history` holds a green run since the last change, for a commit in `tree`. */
  function greenIn(
    tree: string,
    history: readonly SessionEvent[],
    startOf: (index: number) => Known[],
    unreadableWhy: string | undefined,
  ): RuleResult {
    const roots = worktreeRoots(tree)
    const elsewhere = (path: string | null): boolean => {
      if (path === null || roots.length < 2) return false
      const owner = owningTree(path, roots)
      return owner !== null && owner !== tree
    }
    // A `cherry-pick --no-commit` or the like changes the tree as a write
    // does, so a run before it tested other code (issue #258).
    const lastWrite = history.reduce((last, event, index) => {
      if (event.kind === 'write') return elsewhere(event.path) ? last : index
      if (event.kind !== 'command' || !bringsInUncommitted(event.command)) return last
      if (elsewhere(leadingCdDirectory(event.command))) return last
      // A run later in the same command did test the change.
      const steps = splitTopLevelCommands(event.command)
      const change = steps.reduce((at, step, k) => (bringsInUncommitted(step) ? k : at), steps.length)
      return steps.slice(change + 1).some(isTestCommand) ? index - 1 : index
    }, -1)
    // A green run counts only when it surely ran in `tree`, any other when it may have (issue #421).
    let unplaced: string | undefined
    let ranIn: string | undefined // the other worktree the last green run was in
    const runs = history.filter((event, index) => {
      if (index <= lastWrite || event.kind !== 'command' || !isTestCommand(event.command)) return false
      if (roots.length < 2) return true
      const places = runDirectories(event.command, startOf(index), isTestCommand).map((dirs) =>
        dirs.map((dir) => dir && owningTree(dir, roots)),
      )
      if (places.some((owners) => owners.every((owner) => owner === tree))) return true
      if (!places.some((owners) => owners.some((owner) => owner === null || owner === tree))) {
        if (isGreenRun(event, options)) ranIn = places.flat()[0] ?? undefined
        return false
      }
      if (!isGreenRun(event, options)) return true
      unplaced = event.command
      return false
    })
    const extra = options.reason ? ` ${options.reason}` : ''
    if (runs.length === 0 && unplaced !== undefined) {
      return {
        kind: 'violation',
        reason:
          `The green test run \`${shortened(unplaced)}\` doesn't show that it ran in ${tree}, the worktree this commits in, so it can't count. ` +
          `Run the suite there with the path written out, \`cd <path> && <test command>\`, then commit.${extra}`,
      }
    }
    if (runs.length === 0) {
      if (unreadableWhy !== undefined) {
        // Issue #345: say the command's shape caused the deny, so a
        // docs-only commit can be retried flat instead of running the suite.
        return {
          kind: 'violation',
          reason:
            `Couldn't tell which files this commit records (${unreadableWhy}), so the test suite is required. ` +
            'If the commit holds no code the suite covers, commit with a flat command in its own call ' +
            '(`git add <paths> && git commit -m "…"`, no `||`, backticks, subshells, other repositories, ' +
            'or branch and message-file steps beyond `git switch -c <name>`) so the path scope can apply. ' +
            `Otherwise run the suite, then commit.${extra}`,
        }
      }
      return {
        kind: 'violation',
        reason:
          'Run the test suite after the last change before committing ' +
          '(see test-driven-development: commit only on green).' +
          (ranIn === undefined ? '' : ` The last green run was in ${ranIn}, and this commits in ${tree}.`) +
          extra,
      }
    }
    const lastRun = runs[runs.length - 1]!
    if (!isGreenRun(lastRun, options)) {
      // Name the run, so a surprising deny shows which one was judged (issue #138).
      const judged = ` Judged run: \`${shortened(lastRun.kind === 'command' ? lastRun.command : '')}\``
      if (!isRedRun(lastRun, options)) {
        // Issue #162: a passing run piped through grep/head/tail loses the
        // summary line, and "not green" sent the agent hunting for failures.
        return {
          kind: 'violation',
          reason:
            'The last recorded test run after your changes shows no failure, but ' +
            "its output has no runner summary line matching " +
            `\`${options.successPattern.source}\`, so it can't count as green. ` +
            'Output filtered or cut short (`| grep`, `| head`, `| tail`) drops ' +
            'that line: rerun the suite with its summary in the output, then ' +
            `commit.${extra}${judged}`,
        }
      }
      return {
        kind: 'violation',
        reason:
          'The last recorded test run after your changes was not ' +
          'green — a recorded invocation is not a passing suite. Fix ' +
          `the failures (or the build) and rerun before committing.${extra}${judged}`,
      }
    }
    return { kind: 'pass' }
  }
}

const JUDGED_COMMAND_EXCERPT = 200

function shortened(command: string): string {
  const line = command.trim().replace(/\s+/g, ' ')
  return line.length > JUDGED_COMMAND_EXCERPT ? `${line.slice(0, JUDGED_COMMAND_EXCERPT)}…` : line
}

// Probity doesn't export its canonical event type; derive it from the context.
type SessionEvent = Awaited<ReturnType<NonNullable<RuleContext['history']>>>[number]

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const PACKAGE_RUNNERS = new Set(['npx', 'bunx'])
const JS_RUNNER = /^(?:[\w./-]*\/)?(?:vitest|jest)$/

/**
 * Whether a shell command runs a JS/TS test suite: one of its top-level
 * commands (split on `;`, `&&`, `||`, `|` and newlines, quote-aware)
 * starts with `npm test`/`npm t`/`npm run test[:…]` (or pnpm, yarn, bun)
 * or the vitest or jest binary, directly or through npx. A command that
 * only mentions a runner (`echo vitest`, an issue body, `npm install -D
 * vitest`) is not a run (issue #150). For `requireGreenTestRun`'s
 * `commandPredicate`; the JS preset uses it with its default command.
 */
export function isJsTestInvocation(command: string): boolean {
  return splitTopLevelCommands(command).some((segment) => {
    const words = segment.trim().split(/\s+/).filter(Boolean)
    if (words[0] === 'env') words.shift()
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift()
    const [first = '', second = '', third = ''] = words
    if (PACKAGE_MANAGERS.has(first)) {
      if (second === 'test' || second === 't') return true
      if (second === 'run') return /^test(?::[\w:-]+)?$/.test(third)
      if (first === 'pnpm' && (second === 'exec' || second === 'dlx')) return JS_RUNNER.test(third)
      return first === 'yarn' && JS_RUNNER.test(second)
    }
    if (PACKAGE_RUNNERS.has(first)) return JS_RUNNER.test(second)
    return JS_RUNNER.test(first)
  })
}

/** How a test or build run is recognized and judged green, shared by the gates below. */
export type GreenRunOptions = {
  command: RegExp
  commandPredicate?: (command: string) => boolean
  successPattern: RegExp
  extraSuccessPredicate?: (command: string, output: string) => boolean
  failurePattern: RegExp
  extraFailurePredicate?: (command: string, output: string) => boolean
}

function isMatchingRun(event: SessionEvent, options: GreenRunOptions): boolean {
  return (
    event.kind === 'command' &&
    options.command.test(event.command) &&
    (!options.commandPredicate || options.commandPredicate(event.command))
  )
}

/** A matching run is red when its output shows a failure signal. */
function isRedRun(event: SessionEvent, options: GreenRunOptions): boolean {
  const output = 'output' in event ? (event.output ?? '') : ''
  const command = event.kind === 'command' ? event.command : ''
  return (
    options.failurePattern.test(output) ||
    (options.extraFailurePredicate?.(command, output) ?? false)
  )
}

/** A matching run is green when no failure signal shows and a success signal does. */
function isGreenRun(event: SessionEvent, options: GreenRunOptions): boolean {
  const output = 'output' in event ? (event.output ?? '') : ''
  const command = event.kind === 'command' ? event.command : ''
  return (
    !isRedRun(event, options) &&
    (options.successPattern.test(output) ||
      (options.extraSuccessPredicate?.(command, output) ?? false))
  )
}

const EXTRACTION_RESPONSE_SPEC = `## Response format

Respond with a single JSON object of exactly this shape:
{"reason":"<your analysis> Finding: <move|new behavior|unsure>","kind":"pass"|"violation"}
Write reason FIRST and set kind to the conclusion your reason reached —
the two must agree. The reason MUST end with the finding label, exactly
one of "Finding: move" (kind pass), "Finding: new behavior" or
"Finding: unsure" (kind violation). For example:
{"reason":"Everything maps to createClient in Client.kt except a new scheme check: it throws on an http:// URL, which no shown source does. Finding: new behavior","kind":"violation"}
Return JSON only. No prose, no code fences.`

const EXTRACTION_INSTRUCTIONS = `## Role

You check one narrow claim for a TDD gate: that a NEW production file
is a refactor, moving logic the codebase already has, and adds no new
behavior. The session's most recent build or test run passed, so the
moved logic is already tested where it lives now.

## Inputs

1. "Existing production sources" — the current on-disk content of
   production files the session read or edited, in full.
2. "Pending new file" — the path and full content about to be written.

## Rules

Pass only if every behavior in the pending file is already performed by
the existing sources shown: each function body, branch, condition,
default value, constant, error path and external call corresponds to
code in those sources, verbatim or re-expressed one for one (renamed,
reordered, split into smaller functions, moved into a class or object,
parameters gathered into a type).

Part of a move, never new behavior:
  - The original code still being in the source file. Mid-refactor the
    logic exists twice until a later write removes the old copy; a
    "parallel" entry point that duplicates shown code is a move.
  - An interface, abstract class or data type that only declares or
    carries operations and values the shown sources already have
    (extracting an interface and its implementation is one refactor).
  - Imports, package declarations, visibility changes, comments.

Violation: anything in the pending file that no shown source performs,
however small — a new branch or condition, a changed default or
constant, an extra parameter that changes behavior, a new external
call, new error handling, new logging or telemetry.

The finding (the reason's last words, see Response format):
  - "Finding: move" — every behavior is in the shown sources (kind pass).
  - "Finding: new behavior" — the pending file produces an outcome a
    caller could observe that no shown source produces: a new rejection
    or validation, a new external call or side effect, a changed literal
    value or default, a new feature. Name it and where it is. Use this
    only when you are certain (kind violation). A different route to an
    outcome the sources already have is NOT new behavior: the same
    cleanup and the same exception reached through try/catch instead of
    a null check, logic moved into a caller or an implementation, a
    loop rewritten as a collection call. If the other half of such a
    restructuring is not shown, the finding is unsure.
  - "Finding: unsure" — you could not match something, for example it
    calls or replaces code with a type whose source is not shown (a
    clock, a helper, a constant defined elsewhere). A substitution you
    cannot verify is unsure, not new behavior (kind violation).`

function mentionedPaths(history: readonly SessionEvent[]): string[] {
  const paths: string[] = []
  for (const event of history) {
    const path =
      event.kind === 'write'
        ? event.path
        : event.kind === 'other' &&
            typeof event.input === 'object' &&
            event.input !== null &&
            typeof (event.input as { file_path?: unknown }).file_path === 'string'
          ? (event.input as { file_path: string }).file_path
          : undefined
    if (path && !paths.includes(path)) paths.push(path)
  }
  return paths
}

const identifiers = (text: string): Set<string> =>
  new Set(text.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? [])

const DECLARED_TYPE = /\b(?:class|interface|object)\s+([A-Za-z_][A-Za-z0-9_]*)/g

/** Whether `content` declares a type (outside comments) that a command
 *  after `lastGreen` reported unresolved. */
function declaresUnresolvedName(
  content: string,
  history: readonly SessionEvent[],
  lastGreen: SessionEvent,
  unresolvedReferences: (command: string, output: string) => string[],
): boolean {
  const unresolved = new Set<string>()
  for (const event of history.slice(history.lastIndexOf(lastGreen) + 1)) {
    if (event.kind !== 'command') continue
    for (const name of unresolvedReferences(event.command, 'output' in event ? (event.output ?? '') : '')) {
      unresolved.add(name)
    }
  }
  if (unresolved.size === 0) return false
  return [...withoutComments(content).matchAll(DECLARED_TYPE)].some((match) => unresolved.has(match[1]!))
}

/** The judging task of the extraction check's question (judge-task.ts). */
export const EXTRACTION_UNDER_GREEN_TASK = 'extractionUnderGreen'

/**
 * Each second question a shipped rule asks its judge under a task of its
 * own, mapped to the task of the rule that asks it. `probity-judge-report`
 * reads a call naming a second question as a call of the rule that asks it.
 */
export const SECOND_QUESTION_TASKS: Readonly<Record<string, string>> = { [EXTRACTION_UNDER_GREEN_TASK]: 'enforceTdd' }

/**
 * Lets a TDD rule's writes through when they move existing, tested code
 * into a NEW production file under green (issue #70): extract a
 * function into another source set, or an interface plus the class that
 * implements it.
 *
 * The TDD judge cannot verify such a move on its own. It sees the
 * session's events clipped (Kotlin preset: 6,000 characters, head and
 * tail), so most of a large source file it was moved from is missing,
 * and the original still on disk reads as a parallel new entry point.
 * This wrapper runs only when the write creates a new production file
 * and the most recent matching build or test run in the session was
 * green. It gives a separate judge the current on-disk content, in
 * full, of the production files the session read or edited, and asks
 * whether every behavior in the new file is already there. A pass is
 * returned with an `extraction-under-green` note. When the judge names
 * specific new behavior ("Finding: new behavior"), the write is blocked: the
 * last run was green, so no failing test justifies it, and the wrapped
 * TDD judge cannot see the full sources to catch it. A "Finding:
 * unsure" answer, any other answer, or a judge error falls through to the
 * wrapped rule.
 *
 * Sources come from disk (`ctx.readFile`), never from transcript text:
 * whatever is in a production file has already been through the gates.
 *
 * @param rule — the TDD rule stack to wrap.
 * @param options — the green-run options `requireGreenTestRun` takes,
 *   plus `productionPattern` and `testPattern` (which paths are
 *   production sources and which are tests) and `maxSourceChars`
 *   (total source text given to the judge, default 120,000; files
 *   sharing the most identifiers with the new file come first), and
 *   `unresolvedReferences` (the names a command's compiler output
 *   reported unresolved). A new file that declares a type a command
 *   after the last green run reported unresolved is scaffolding for that
 *   compile red, not a move (issue #226): a compile-only task isn't a
 *   matching run, so the older green would otherwise send it here, and
 *   the extraction judge would call its `TODO()` body new behavior. It
 *   goes to the wrapped rule, which judges placeholders after a red.
 */
export function withExtractionUnderGreen(
  rule: Rule,
  options: GreenRunOptions & {
    productionPattern: RegExp
    testPattern: RegExp
    maxSourceChars?: number
    unresolvedReferences?: (command: string, output: string) => string[]
  },
): Rule {
  const isProduction = (path: string) =>
    options.productionPattern.test(path) && !options.testPattern.test(path)
  const budget = options.maxSourceChars ?? 120_000
  const wrapped = async function extractionUnderGreen(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write' || !isProduction(action.path)) return rule(action, ctx)
    if (!ctx?.agent || !ctx.readFile || !ctx.history) return rule(action, ctx)
    const before = await ctx.readFile(action.path)
    if (before.kind !== 'absent') return rule(action, ctx)
    let history: readonly SessionEvent[]
    try {
      history = await ctx.history()
    } catch {
      // e.g. an over-limit transcript: the wrapped rule reports it.
      return rule(action, ctx)
    }
    const runs = history.filter((event) => isMatchingRun(event, options))
    const lastRun = runs[runs.length - 1]
    if (!lastRun || !isGreenRun(lastRun, options)) return rule(action, ctx)
    if (options.unresolvedReferences && declaresUnresolvedName(action.content, history, lastRun, options.unresolvedReferences)) {
      return rule(action, ctx)
    }

    const wanted = identifiers(action.content)
    const sources: { path: string; content: string; overlap: number }[] = []
    for (const path of mentionedPaths(history)) {
      if (path === action.path || !isProduction(path)) continue
      const file = await ctx.readFile(path)
      if (file.kind !== 'present') continue
      const overlap = [...identifiers(file.content)].filter((id) => wanted.has(id)).length
      sources.push({ path, content: file.content, overlap })
    }
    sources.sort((a, b) => b.overlap - a.overlap)
    const shown: string[] = []
    let used = 0
    for (const source of sources) {
      if (source.overlap === 0 || used + source.content.length > budget) continue
      shown.push(`### ${source.path}\n\n${source.content}`)
      used += source.content.length
    }
    if (shown.length === 0) return rule(action, ctx)

    try {
      // A different question from the wrapped TDD rule's (judge-task.ts).
      const agent = ctx.agent
      const verdict = await withJudgeTask(EXTRACTION_UNDER_GREEN_TASK, () => agent.reason(
        [
          EXTRACTION_INSTRUCTIONS,
          `## Existing production sources\n\n${shown.join('\n\n')}`,
          `## Pending new file\n\nFile: ${action.path}\n\n${action.content}`,
          EXTRACTION_RESPONSE_SPEC,
        ].join('\n\n'),
      ))
      if (verdict.kind === 'pass') {
        return {
          kind: 'pass',
          reason: verdict.reason,
          notes: [{ kind: 'extraction-under-green' }],
        }
      }
      // A move with new behavior spliced in: the last run is green, so no
      // failing test justifies it. Block here rather than leave it to the
      // TDD judge, which can't see the full sources either.
      const reason = (verdict.reason ?? '').trim()
      const findings = [...reason.matchAll(/Finding:\s*(move|new behavior|unsure)/gi)]
      const last = findings[findings.length - 1]
      const found = last?.[1]?.toLowerCase() === 'new behavior' ? last : undefined
      if (found) {
        return {
          kind: 'violation',
          reason:
            'This new file moves existing code under green, but also adds ' +
            `behavior the sources it came from do not have: ${reason.slice(0, found.index).trim()}\n` +
            'Move the code as it is in this write, then add that behavior in ' +
            'its own red-green step: a failing test for it first.',
        }
      }
    } catch {
      // Judge unavailable or malformed: let the wrapped rule decide.
    }
    return rule(action, ctx)
  }
  Object.defineProperty(wrapped, 'name', { value: rule.name || 'extractionUnderGreen' })
  return wrapped
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
])

function walk(dir: string, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out)
    } else {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

const DEFAULT_STRING_LITERAL =
  /(['"])((?:(?!\1)[^\\\n]|\\.){4,})\1|`((?:(?!`)(?!\$\{)[^\\]|\\.){4,})`/g

function extractStringLiterals(content: string, minLength: number): Set<string> {
  const out = new Set<string>()
  for (const match of content.matchAll(DEFAULT_STRING_LITERAL)) {
    const value = match[2] ?? match[3] ?? ''
    if (value.trim().length >= minLength) out.add(value)
  }
  return out
}

/**
 * Surfaces the "renamed a button, broke the E2E suite" failure at
 * write time: when a write REMOVES a string literal that still appears
 * verbatim in files under `searchRoots` (typically your E2E/UI-test
 * specs, which select elements by visible text or accessible name),
 * the write is blocked with the list of dependent files.
 *
 * The inverse of a glossary guard: `surfaceGlossaryTermBreakage`
 * protects the vocabulary file from code that depends on it; this
 * protects test selectors from the UI code they depend on. Scope it to
 * your UI sources, with `searchRoots` pointing at the spec layers the
 * quick local loop does NOT run (E2E, smoke) — specs the inner loop
 * runs will fail red on their own.
 *
 * Deterministic, delta-based — no AI call. The write goes through once
 * the dependent specs are updated in the same session (or the string
 * genuinely stops being referenced).
 *
 * @param options.searchRoots — absolute paths to scan for usages.
 * @param options.searchPattern — which files count as usage sites
 *   (default: `*.spec.*` / `*.test.*` under the roots).
 * @param options.minLength — ignore removed literals shorter than
 *   this after trimming (default 8; short strings false-positive).
 */
export function surfaceRemovedStringUsage(options: {
  searchRoots: string[]
  searchPattern?: RegExp
  minLength?: number
}): Rule {
  const pattern = options.searchPattern ?? /\.(spec|test)\.[jt]sx?$/
  const minLength = options.minLength ?? 8
  return async function surfaceRemovedStringUsage(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write') return { kind: 'pass' }
    const before = await ctx?.readFile?.(action.path)
    if (!before || before.kind !== 'present') return { kind: 'pass' }
    const beforeStrings = extractStringLiterals(before.content, minLength)
    if (beforeStrings.size === 0) return { kind: 'pass' }
    const afterContent = action.content
    const removed = [...beforeStrings].filter(
      (s) => !afterContent.includes(s),
    )
    if (removed.length === 0) return { kind: 'pass' }
    const files = options.searchRoots
      .flatMap((root) => walk(root))
      .filter((file) => pattern.test(file))
    const broken: string[] = []
    for (const text of removed) {
      // Case-insensitive: specs routinely select via /log out/i-style
      // regexes whose source is lowercased relative to the UI text.
      const needle = text.toLowerCase()
      const users = files.filter((file) => {
        try {
          return readFileSync(file, 'utf8').toLowerCase().includes(needle)
        } catch {
          return false
        }
      })
      if (users.length > 0) {
        broken.push(`"${text}" → ${users.join(', ')}`)
      }
    }
    if (broken.length === 0) return { kind: 'pass' }
    return {
      kind: 'violation',
      reason:
        'This write removes UI text that test specs still select by:\n' +
        broken.map((line) => `  - ${line}`).join('\n') +
        '\nThose suites are not in the quick local loop, so this ' +
        'breaks them silently until CI. Update the listed specs to the ' +
        'new text (and run their suite) alongside this change.',
    }
  }
}

// A deny reason whose last sentence concludes the write is allowed:
// "... This is permitted." (#45), a bare verdict word such as "Pass."
// or "Verdict: pass." (#50), or "... is not over-implementation."
// Negated forms ("is not permitted", "does not pass"), qualified ones
// ("permitted, but ...") and "the tests pass" do not match. A Sonnet
// judge's endings (#169): "... this is a valid single red test add." and
// "Correction: ..., which is allowed as the red step."
const PERMITTED_CONCLUSION = new RegExp(
  [
    String.raw`\b(?:this|it|the write|the change) is a valid (?:[\w-]+ ){0,4}(?:add|addition|step|write|change)\.?\s*$`,
    String.raw`^correction:.*\bwhich is (?:allowed|permitted)\b(?!\s+(?:only|after|if|when|once|unless)\b)[^,;]*\.?\s*$`,
    String.raw`\b(?:is|are) (?:permitted|allowed|acceptable|valid)\.?\s*$`,
    String.raw`\bshould (?:pass|be allowed)\.?\s*$`,
    String.raw`\bno violation\.?\s*$`,
    String.raw`^(?:so,?\s+|verdict:\s*|therefore,?\s+)?(?:pass(?:es|ed)?|allow(?:ed)?|permitted)\.?\s*$`,
    String.raw`\b(?:is|are) not (?:a violation|over-implementation|under-implementation)\.?\s*$`,
  ].join('|'),
  'i',
)

/**
 * Wraps an AI-validated rule so that a deny whose own reason concludes
 * the write is permitted is judged once more.
 *
 * Why (issue #45): Probity's judge answers `{"kind", "reason"}` in that
 * order, with thinking disabled, so it picks `kind` before it reasons.
 * Now and then the reasoning in `reason` reaches the opposite
 * conclusion. One block ended "... adds only ONE new test. This is
 * permitted." and still denied; the identical retry passed.
 *
 * Only a deny whose last sentence says the write is permitted is
 * retried, once, with the same inputs. The second verdict stands,
 * deny or pass. Every other verdict passes through untouched. Wrap
 * the judge rule directly, inside any wrapper that appends notes to
 * `reason`, so the last sentence tested is the judge's own. A
 * conclusion followed by a closing quote or bracket does not match.
 *
 * Asking the judge to reason before `kind` was tried instead and
 * rejected: on a live replica it let a production write with no
 * recorded failing test through 5 of 8 times, against 0 of 8 without.
 *
 * @param rule — the AI-validated rule to wrap.
 */
export function withContradictionRetry(rule: Rule): Rule {
  const wrapped = async function contradictionRetry(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    const result = await rule(action, ctx)
    if (result.kind !== 'violation') return result
    if (!PERMITTED_CONCLUSION.test(lastSentence(result.reason ?? ''))) return result
    return rule(action, ctx)
  }
  Object.defineProperty(wrapped, 'name', { value: rule.name || 'rule' })
  return wrapped
}

function lastSentence(text: string): string {
  const sentences = text.trim().split(/(?<=[.!?])\s+/)
  return sentences[sentences.length - 1] ?? ''
}

// The judge-failure forms and the two predicates live in trace-forms.ts,
// which the hook loads on every call without this module.
export { isJudgeUnavailable, isUnjudgedDeny }

const JUDGE_OUTPUT_EXCERPT = 300

// Failures a second judge call can fix: output that was not a valid
// verdict, or an SDK stream that ended without one. Not retried: a
// missing AI agent (configuration) and a provider that reports it is
// unavailable (spend limit, quota, rate limit, auth) — see
// PROVIDER_UNAVAILABLE.
const TRANSIENT_JUDGE_FAILURE =
  /^(?:could not parse verdict from validator output|validator returned unexpected shape|expected string result from validator|no result message received)/

const UNPARSED_OUTPUT = /^could not parse verdict from validator output:\s*/

function isTransientFailure(reason: string): boolean {
  return TRANSIENT_JUDGE_FAILURE.test(reason) && !PROVIDER_UNAVAILABLE.test(judgeOutput(reason))
}

/**
 * The reason of a deny the judge wrote as broken JSON (an unescaped
 * quote or line break in `reason`, or an answer cut off mid-string),
 * or null when the output does not read as a deny. Anchors on the last
 * `"kind"`, as Probity's own parser takes the verdict from the end.
 */
function salvagedDenyReason(failureReason: string): string | null {
  if (!UNPARSED_OUTPUT.test(failureReason)) return null
  const output = failureReason.replace(UNPARSED_OUTPUT, '')
  const kinds = [...output.matchAll(/"kind"\s*:\s*"(pass|violation)"/g)]
  const last = kinds.at(-1)
  if (!last || last[1] !== 'violation') return null
  const rest = output.slice(last.index! + last[0].length)
  const field = /"reason"\s*:\s*"/.exec(rest)
  if (!field) return null
  const text = rest
    .slice(field.index + field[0].length)
    .replace(/"\s*\}\s*(?:```)?\s*$/, '')
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .trim()
  return text || null
}

/**
 * Wraps an AI-validated rule so that a judge that returned no verdict
 * is handled by cause, instead of reading as a policy verdict on the
 * write.
 *
 * Why: Probity fails closed when it cannot parse the judge's output,
 * which is correct, but the deny text ("could not parse verdict from
 * validator output: …") looks like a rejection of the change. There
 * are two different causes, and they need opposite advice:
 *
 * - The provider is unavailable (spend limit, quota, rate limit, auth)
 *   or no AI agent is configured. No retry is made; the reason says
 *   the write was not judged and that retrying will not help until
 *   the judge is back.
 * - The judge answered, but not as a valid verdict (issue #52): an
 *   unescaped quote or line break inside `reason`, an answer cut off
 *   mid-string, or prose. The judge is asked once more and a
 *   well-formed second verdict stands. If the second answer is still
 *   malformed but reads as a deny, it is reported as the policy block
 *   it is, with the judge's reason quoted in full. Anything else stays
 *   blocked, and the reason says retrying the same write may succeed.
 *
 * Agents already retry a blocked write, so the automatic retry changes
 * what the agent is told, not how many chances the write gets. Inside
 * the presets' `withContradictionRetry`, the worst case is three judge
 * calls, and only when both anomalies occur.
 *
 * Genuine verdicts and passes pass through untouched. The wrapper keeps
 * the wrapped rule's name, so traces and block reports still identify
 * the rule that failed.
 *
 * @param rule — the AI-validated rule to wrap.
 * @param options.deterministicPaths — sentence listing the writes this
 *   rule stack passes without calling the judge (e.g. single-test
 *   fast paths), appended to the deny text so an agent can keep
 *   working while the provider is down.
 */
export function withJudgeFailureDiagnostics(
  rule: Rule,
  options: { deterministicPaths?: string } = {},
): Rule {
  const judge = rule.name || 'rule'
  const wrapped = async function judgeFailureDiagnostics(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    let result
    try {
      result = await rule(action, ctx)
      if (result.kind === 'violation' && isTransientFailure(result.reason ?? '')) {
        result = await rule(action, ctx)
      }
    } catch (error) {
      return transcriptLimitViolation(error)
    }
    if (result.kind !== 'violation') return result
    const reason = result.reason ?? ''
    if (!JUDGE_FAILURE_REASON.test(reason)) return result
    const output = judgeOutput(reason)
    const excerpt =
      output.length > JUDGE_OUTPUT_EXCERPT
        ? `${output.slice(0, JUDGE_OUTPUT_EXCERPT)}…`
        : output

    if (isTransientFailure(reason)) {
      const denied = salvagedDenyReason(reason)
      if (denied) {
        return {
          ...result,
          reason:
            `Probity's AI judge (${judge}) denied this write. Its answer was ` +
            'not valid JSON, so its reason is quoted as written:\n\n' +
            denied,
        }
      }
      const lines = [
        `Probity's AI judge (${judge}) answered twice, but not in the ` +
          'expected format, so this write was not judged and stays blocked ' +
          '(fail closed). This is usually a one-off formatting slip: ' +
          'retrying the same write may succeed. If it keeps happening, ' +
          'check the judge provider (network, model availability).',
      ]
      if (options.deterministicPaths) lines.push(options.deterministicPaths)
      // In full (Probity caps it at 4,000 characters): the judge did
      // answer, and its text is the evidence for an issue report.
      lines.push('Do not bypass the hook. Judge output: ' + (output || '(empty)'))
      return { ...result, reason: lines.join('\n\n') }
    }

    const lines = [
      `Probity's AI judge (${judge}) returned no verdict, so ` +
        'this write was NOT judged — this is an infrastructure failure, not ' +
        'a policy decision about your change. The write stays blocked ' +
        '(fail closed). Rewording, splitting, or retrying the same write ' +
        'will not help until the judge is back.',
      PROVIDER_UNAVAILABLE.test(output)
        ? 'The judge provider reports it is unavailable (spend limit, ' +
          'quota, rate limit, or authentication). Restore service — e.g. ' +
          'raise the limit (/usage-credits) or fix the credentials Probity ' +
          'runs with — then retry.'
        : 'Check the judge provider (auth, network, model availability), ' +
          'then retry.',
    ]
    if (options.deterministicPaths) lines.push(options.deterministicPaths)
    lines.push('Do not bypass the hook. Judge output: ' + (excerpt || '(empty)'))
    return { ...result, reason: lines.join('\n\n') }
  }
  Object.defineProperty(wrapped, 'name', { value: judge })
  return wrapped
}
