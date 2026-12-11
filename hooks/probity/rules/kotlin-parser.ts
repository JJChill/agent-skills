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

let astGrep: AstGrepModule | null | undefined

/**
 * The ast-grep module with the Kotlin grammar registered, or null when
 * the optional parser packages are not installed on this platform.
 * Callers that get null must fall back to the judge.
 */
export function loadKotlinAstGrep(): AstGrepModule | null {
  if (astGrep !== undefined) return astGrep
  try {
    const require = createRequire(import.meta.url)
    const napi = require('@ast-grep/napi') as AstGrepModule
    const lang = require('@ast-grep/lang-kotlin') as { default?: unknown }
    napi.registerDynamicLanguage({ kotlin: lang.default ?? lang })
    astGrep = napi
  } catch {
    // Optional dependencies unavailable on this install or platform.
    astGrep = null
  }
  return astGrep
}
