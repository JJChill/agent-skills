/**
 * What a write to a Gherkin `.feature` file changes, decided on the
 * whole file before and after it. Every line is blank, a comment, a tag
 * line or content; content is everything a reader of the specification
 * reads as wording (titles, steps, descriptions, tables and the
 * `# language:` header). Line kinds follow the reference parser
 * (`@cucumber/gherkin`, `GherkinClassicTokenMatcher`): outside a doc
 * string it tries blank, comment and tag lines before plain text, so
 * each line can be classified on its own. Inside a doc string every
 * line is wording, and pairing delimiters means copying the parser's
 * states, so a file with a doc string has no facts at all. Where a line
 * could be read two ways it is content.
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
// A doc string delimiter, after the parser's own trimming (`\s`).
const DOC_STRING = /^\s*(?:"""|```)/
// The parser's own pattern, widened to any spelling: it re-reads every
// keyword in the file, so a header line is content.
const LANGUAGE_HEADER = /^\s*#\s*language\s*:/i
// One tag: the parser splits a tag line on `@` and allows a trailing
// `#` comment, but a token holding `@` or `#` is left to the judge.
const TAG = /^@[^\s@#]+$/

type Reading = { content: string[]; tags: string[]; comments: string[] }

/**
 * The facts for a write that turns `before` into `after`, or null when
 * either text can't be read with confidence: over 1 MiB, a lone carriage
 * return, or a doc string anywhere. Null means "ask the judge".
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
  const reading: Reading = { content: [], tags: [], comments: [] }
  for (const raw of src.split('\n')) {
    // Kept whole in content, so a changed line end is a changed line.
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (DOC_STRING.test(line)) return null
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
      continue
    }
    reading.content.push(raw)
  }
  return reading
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
