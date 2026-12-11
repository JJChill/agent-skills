import { createRequire } from 'node:module'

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
 * `catch` can see it. A string can only be that deep if the text holds
 * more than 1,023 `${`.
 */
const MAX_TEMPLATE_OPENERS = 1000

/**
 * Unclosed `/*` openers cost the parser about their number times the
 * length of the text: 2,000 of them before 1 MiB of code took over 30
 * seconds. This bound keeps the worst case to a few seconds, while a
 * large file of closed KDoc comments stays well under it.
 */
const MAX_COMMENT_OPENER_COST = 200_000_000

function count(text: string, token: string, limit: number): number {
  let found = 0
  for (let at = text.indexOf(token); at !== -1 && found <= limit; at = text.indexOf(token, at + token.length)) found++
  return found
}

/**
 * Whether `text` can be handed to the Kotlin parser without risking the
 * process or the hook's time limit. Every parse through
 * {@link loadKotlinAstGrep} checks it; a caller that gets "not safe"
 * must ask the judge instead.
 */
export function isSafeToParseKotlin(text: string): boolean {
  if (count(text, '${', MAX_TEMPLATE_OPENERS) > MAX_TEMPLATE_OPENERS) return false
  const openerLimit = Math.floor(MAX_COMMENT_OPENER_COST / Math.max(1, text.length))
  return count(text, '/*', openerLimit) <= openerLimit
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
