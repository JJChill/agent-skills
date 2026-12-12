import { createRequire } from 'node:module'

import { kotlinLexicalReport } from './kotlin-lexical.js'

/** The parts of an ast-grep node the Kotlin rules use. */
export type AstGrepNode = {
  ancestors(): AstGrepNode[]
  children(): AstGrepNode[]
  findAll(rule: unknown): AstGrepNode[]
  kind(): string
  range(): { start: { index: number }; end: { index: number } }
  text(): string
}
export type AstGrepModule = {
  registerDynamicLanguage: (langs: Record<string, unknown>) => void
  parse: (lang: string, code: string) => { root(): AstGrepNode }
}

/**
 * The grammar's scanner keeps one stack entry per open string and calls
 * `abort()` past 1,024 of them, which kills the hook process where no
 * `catch` can see it. A string is only opened, or left open by an error,
 * inside a `${`, so counting `${` bounds that stack however the grammar
 * recovers from errors; nesting depth does not.
 */
const MAX_TEMPLATE_OPENERS = 1000

/**
 * For text the lexical scanner can't follow, `/*` openers cost the
 * parser about their number times the text's length when they are left
 * open (2,000 in 1 MiB of code took over 30 seconds). 25 million keeps
 * one parse near 0.2 seconds, and the single-test fast path parses a
 * file several times in one hook call.
 */
const MAX_COMMENT_OPENER_COST = 25_000_000

function count(text: string, token: string, limit: number): number {
  let found = 0
  for (let at = text.indexOf(token); at !== -1 && found <= limit; at = text.indexOf(token, at + token.length)) found++
  return found
}

function withinCommentCost(text: string): boolean {
  const openerLimit = Math.floor(MAX_COMMENT_OPENER_COST / Math.max(1, text.length))
  return count(text, '/*', openerLimit) <= openerLimit
}

/**
 * Whether `text` can be handed to the Kotlin parser without risking the
 * process or the hook's time limit. Every parse through
 * {@link loadKotlinAstGrep} checks it; a caller that gets "not safe"
 * must ask the judge instead.
 *
 * Text holding more than 1,000 `${` is never safe, since that count is
 * the only bound on the grammar's string stack that does not depend on
 * its error recovery. A block comment left open, read by the lexical
 * scanner in `kotlin-lexical.ts`, is not safe either, because unclosed
 * openers make parsing slow. The dependency runs one way: this guard
 * uses the scanner, and the scanner never touches the parser, so the two
 * stay independent readings of a file. Where the scanner can't follow
 * the text (a multi-dollar string, say), or a raw string holds a
 * backslash before a quote or dollar sign, which is where the grammar's
 * string boundaries differ from the scanner's, the comment cost bound
 * decides instead.
 */
export function isSafeToParseKotlin(text: string): boolean {
  if (count(text, '${', MAX_TEMPLATE_OPENERS) > MAX_TEMPLATE_OPENERS) return false
  const report = kotlinLexicalReport(text)
  if (report.unclosedComment) return false
  if (report.text !== null && !report.rawStringBackslash) return true
  return withinCommentCost(text)
}

/**
 * A parse that takes longer than this, in milliseconds, makes every
 * later parse of a text not already parsed throw in this process. One
 * hook call is one process, and the single-test fast path parses the
 * same two texts several times, so one slow text would otherwise cost
 * the write several slow parses before it reached the judge.
 */
export const KOTLIN_PARSE_BUDGET_MS = 1_000

/** How many trees {@link guardKotlinParse} keeps, oldest dropped first. */
export const KOTLIN_PARSE_CACHE_ENTRIES = 4

export type KotlinParseOptions = {
  /** Milliseconds from a monotonic clock; `performance.now` by default. */
  clock?: () => number
}

/**
 * Wraps the grammar's `parse` the way {@link loadKotlinAstGrep} uses
 * it. Text that {@link isSafeToParseKotlin} rejects throws before
 * anything else is looked at. The same language and text return the
 * same tree, from a cache of {@link KOTLIN_PARSE_CACHE_ENTRIES} trees;
 * callers only read the trees, never edit them. Once one parse has
 * taken longer than {@link KOTLIN_PARSE_BUDGET_MS}, a text not in the
 * cache throws instead of being parsed, so the callers ask the judge,
 * while the slow parse's own tree stays usable.
 */
export function guardKotlinParse(
  grammarParse: AstGrepModule['parse'],
  options: KotlinParseOptions = {},
): AstGrepModule['parse'] {
  const clock = options.clock ?? (() => performance.now())
  const trees = new Map<string, ReturnType<AstGrepModule['parse']>>()
  let overBudget = false
  return (language, code) => {
    if (!isSafeToParseKotlin(code)) throw new Error('Kotlin source not safe to parse')
    const key = `${language}\u0000${code}`
    const cached = trees.get(key)
    if (cached) return cached
    if (overBudget) throw new Error('Kotlin parsing ran over its time budget in this process')
    const started = clock()
    let tree
    try {
      tree = grammarParse(language, code)
    } finally {
      // A slow parse counts whether it returns or throws.
      if (clock() - started > KOTLIN_PARSE_BUDGET_MS) overBudget = true
    }
    trees.set(key, tree)
    if (trees.size > KOTLIN_PARSE_CACHE_ENTRIES) trees.delete(trees.keys().next().value!)
    return tree
  }
}

let astGrep: AstGrepModule | null | undefined
let parseOptions: KotlinParseOptions = {}

/**
 * Drops the loaded module with its trees and its budget state, so the
 * next {@link loadKotlinAstGrep} starts afresh with `options`. For tests,
 * and for a long-lived process that runs many hook calls.
 */
export function resetKotlinAstGrep(options: KotlinParseOptions = {}): void {
  astGrep = undefined
  parseOptions = options
}

/**
 * The ast-grep module with the Kotlin grammar registered, or null when
 * the optional parser packages are not installed on this platform.
 * Callers that get null must fall back to the judge. Its `parse` is
 * {@link guardKotlinParse} around the grammar's: it throws for text that
 * {@link isSafeToParseKotlin} rejects, so no caller can hand such text
 * to the grammar, and for new text once a parse has run over budget.
 */
export function loadKotlinAstGrep(): AstGrepModule | null {
  if (astGrep !== undefined) return astGrep
  try {
    const require = createRequire(import.meta.url)
    const napi = require('@ast-grep/napi') as AstGrepModule
    const lang = require('@ast-grep/lang-kotlin') as { default?: unknown }
    napi.registerDynamicLanguage({ kotlin: lang.default ?? lang })
    astGrep = {
      registerDynamicLanguage: (langs) => napi.registerDynamicLanguage(langs),
      parse: guardKotlinParse((language, code) => napi.parse(language, code), parseOptions),
    }
  } catch {
    // Optional dependencies unavailable on this install or platform.
    astGrep = null
  }
  return astGrep
}
