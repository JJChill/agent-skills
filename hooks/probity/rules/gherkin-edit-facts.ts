/**
 * What a write to a Gherkin `.feature` file changes, decided on the
 * whole file before and after it. Every line is blank, a comment, a tag
 * line or content; content is everything a reader of the specification
 * reads as wording (titles, steps, descriptions, tables, doc strings and
 * the `# language:` header). Line kinds follow the reference parser
 * (`@cucumber/gherkin`, `GherkinClassicTokenMatcher`); where a line could
 * be read two ways it is content, and where the file's structure can't
 * be told with confidence there are no facts at all.
 */
export type GherkinEditFacts = {
  /** The content lines are the same, byte for byte and in the same order. */
  wordingUnchanged: boolean
  /** Tags the write adds, as a multiset, so moving a tag adds none. */
  tagsAdded: string[]
  /** Comment lines the write adds or edits, trimmed. */
  commentsAdded: string[]
}

/** Probity's `readFile` serves files up to 1 MiB; anything larger is judged. */
const MAX_CHARS = 1024 * 1024
// The parser splits lines on CRLF or LF only; other tools show a lone
// CR as a line break, so the two would read different lines.
const LONE_CARRIAGE_RETURN = /\r(?!\n)/
// The parser's own pattern, widened to any spelling: it re-reads every
// keyword in the file, so a header line is content.
const LANGUAGE_HEADER = /^\s*#\s*language\s*:/i
const DELIMITER = /^\s*("""|```)/
// One tag: the parser splits a tag line on `@` and allows a trailing
// `#` comment, but a token holding `@` or `#` is left to the judge.
const TAG = /^@[^\s@#]+$/
// English (the default dialect) step keywords and section headings.
const STEP = /^[ \t]*(?:\*|Given|When|Then|And|But) /
const STEP_SECTION = /^[ \t]*(?:Background|Example|Scenario|Scenario Outline|Scenario Template):/
const OTHER_SECTION = /^[ \t]*(?:Feature|Business Need|Ability|Rule|Examples|Scenarios):/

type Reading = { content: string[]; tags: string[]; comments: string[] }

/**
 * The facts for a write that turns `before` into `after`, or null when
 * either text can't be read with confidence: over 1 MiB, a lone carriage
 * return, or a doc string the parser might pair differently. Null means
 * "ask the judge".
 */
export function gherkinEditFacts(before: string, after: string): GherkinEditFacts | null {
  const a = read(before)
  const b = read(after)
  if (!a || !b) return null
  return {
    wordingUnchanged: a.content.length === b.content.length && a.content.every((line, i) => line === b.content[i]),
    tagsAdded: multisetMinus(b.tags, a.tags),
    commentsAdded: multisetMinus(b.comments, a.comments),
  }
}

function read(src: string): Reading | null {
  if (src.length > MAX_CHARS || LONE_CARRIAGE_RETURN.test(src)) return null
  const lines = src.split('\n')
  const hasLanguageHeader = lines.some((line) => LANGUAGE_HEADER.test(line))
  const reading: Reading = { content: [], tags: [], comments: [] }
  let open: string | undefined
  let stepsAllowed = false
  // The last line that was neither blank nor a comment, outside a doc string.
  let previous = ''
  for (const raw of lines) {
    // Kept whole in content, so a changed line end is a changed line.
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (open !== undefined) {
      reading.content.push(raw)
      const trimmed = line.replace(/^\s+/, '')
      if (trimmed.startsWith(open)) {
        // The parser closes on any line starting with the opening
        // delimiter; text after it, or indentation other than spaces and
        // tabs, is where parsers could disagree.
        if (trimmed.slice(3).trim() !== '' || !indentedBySpaces(line)) return null
        open = undefined
        previous = line
      }
      continue
    }
    const delimiter = DELIMITER.exec(line)?.[1]
    if (delimiter !== undefined) {
      // The parser opens a doc string only right after a step (comments
      // and blank lines between are fine); anywhere else the line is
      // description text and the pairing that follows is unknowable.
      if (hasLanguageHeader || !stepsAllowed || !STEP.test(previous) || !indentedBySpaces(line)) return null
      open = delimiter
      reading.content.push(raw)
      continue
    }
    // Only spaces and tabs count as indentation: every parser reads them
    // so, and a line led by any other space is content.
    const body = line.replace(/^[ \t]+/, '').trimEnd()
    if (body === '') continue
    if (body.startsWith('#') && !LANGUAGE_HEADER.test(line)) {
      reading.comments.push(body)
      continue
    }
    const tokens = body.split(/[ \t]+/)
    if (tokens.every((token) => TAG.test(token))) {
      reading.tags.push(...tokens)
      previous = line
      continue
    }
    reading.content.push(raw)
    if (STEP_SECTION.test(line)) stepsAllowed = true
    else if (OTHER_SECTION.test(line)) stepsAllowed = false
    previous = line
  }
  return reading
}

function indentedBySpaces(line: string): boolean {
  return /^[ \t]*\S/.test(line)
}

function multisetMinus(x: string[], y: string[]): string[] {
  const left = new Map<string, number>()
  for (const value of y) left.set(value, (left.get(value) ?? 0) + 1)
  return x.filter((value) => {
    const n = left.get(value) ?? 0
    if (n === 0) return true
    left.set(value, n - 1)
    return false
  })
}
