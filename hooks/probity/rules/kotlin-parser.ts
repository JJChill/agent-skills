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

let astGrep: AstGrepModule | null | undefined

/**
 * The ast-grep module with the Kotlin grammar registered, or null when
 * the optional parser packages are not installed on this platform.
 * Callers that get null must fall back to the judge. Its `parse` throws
 * for text that {@link isSafeToParseKotlin} rejects, so no caller can
 * hand such text to the grammar.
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
      parse: (language, code) => {
        if (!isSafeToParseKotlin(code)) throw new Error('Kotlin source not safe to parse')
        return napi.parse(language, code)
      },
    }
  } catch {
    // Optional dependencies unavailable on this install or platform.
    astGrep = null
  }
  return astGrep
}
