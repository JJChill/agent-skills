/**
 * Which files an inline python script writes, when the screen can read
 * the whole script (issue #148).
 *
 * The shell-write screen used to count every path an inline script names
 * once the script called a write API, so a script that read a covered
 * file and wrote its output elsewhere was refused. Narrowing to the write
 * calls' own targets is only safe for a script whose every operation is
 * known: a review of a table-based narrowing found about 30 ways to write
 * a file the table didn't list (#148 review). So this is an allowlist.
 * The narrow reading applies only when:
 *
 *  - every call is a known read or pure call (`ALLOWED_CALLS`,
 *    `ALLOWED_METHODS`), or a known write (`open` with a literal mode,
 *    `write_text`/`write_bytes`, `shutil` copies and moves, `os.rename`,
 *    `os.remove`, `os.unlink`) whose target is a plain string literal,
 *    `Path('…')`, or a name whose single `name = literal` line is its
 *    only other occurrence;
 *  - nothing in it can reach a write some other way: no other imports,
 *    aliases, attribute values, `getattr`/`exec`-style access, dunder
 *    names, f-strings, semicolons, decorators or line continuations
 *    (`BANNED_WORDS` and the checks in {@link pythonWriteTargets});
 *  - python reads the same text the screen does: no non-ASCII code (python
 *    normalises full-width identifiers to ASCII), no BOM or encoding
 *    declaration, no lone carriage return (a line break to python, #148
 *    review 3), and (checked by the caller) a single source that python
 *    runs as its script, with no shell expansion of a heredoc,
 *    here-string or `-c` argument (#148 reviews 2, 4 and 5).
 *
 * Anything else returns `null`, and the screen counts every path the
 * script names, as before #148. Node and ruby scripts are never
 * narrowed: ruby calls need no parentheses and both allow too many
 * dynamic routes to a write.
 */

const MODULES = new Set(['json', 're', 'csv', 'textwrap', 'os', 'sys', 'pathlib', 'difflib', 'shutil'])

/** Calls that read or compute and never write a file. */
const ALLOWED_CALLS = new Set([
  'print', 'len', 'str', 'int', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'sorted', 'reversed',
  'enumerate', 'zip', 'range', 'min', 'max', 'sum', 'any', 'all', 'abs', 'round', 'repr',
  'Path', 'pathlib.Path',
  'json.load', 'json.loads', 'json.dump', 'json.dumps',
  're.sub', 're.subn', 're.findall', 're.finditer', 're.search', 're.match', 're.fullmatch', 're.split',
  're.compile', 're.escape',
  'csv.reader', 'csv.writer', 'csv.DictReader', 'csv.DictWriter',
  'textwrap.dedent', 'textwrap.indent',
  'os.path.exists', 'os.path.isfile', 'os.path.isdir', 'os.path.basename', 'os.path.dirname',
  'os.path.join', 'os.path.splitext',
  'sys.exit', 'sys.stdout.write', 'sys.stderr.write',
  'difflib.unified_diff',
])

/** Methods of str, bytes, list, dict, re, csv and file objects that don't write a file. */
const ALLOWED_METHODS = new Set([
  'read', 'readline', 'readlines', 'read_text', 'read_bytes', 'write', 'writelines', 'writerow', 'writerows',
  'writeheader', 'close', 'flush',
  'splitlines', 'split', 'rsplit', 'strip', 'lstrip', 'rstrip', 'startswith', 'endswith', 'lower', 'upper',
  'title', 'capitalize', 'join', 'format', 'encode', 'decode', 'partition', 'rpartition', 'isdigit',
  'isspace', 'isalpha', 'zfill', 'center', 'ljust', 'rjust', 'expandtabs', 'removeprefix', 'removesuffix',
  'count', 'index', 'find', 'rfind',
  'items', 'keys', 'values', 'get', 'setdefault', 'update', 'append', 'extend', 'insert', 'pop', 'sort', 'add',
  'group', 'groups', 'groupdict', 'findall', 'finditer', 'search', 'match', 'fullmatch', 'sub', 'subn',
  'exists', 'is_file', 'is_dir',
])

/** Attributes read without a call: `sys.argv`, `os.path`, a Path's parts. */
const ALLOWED_ATTRIBUTES = new Set(['argv', 'stdout', 'stderr', 'path', 'name', 'stem', 'suffix'])

/** Known writes: which positional arguments are written (`copyInto` also
 *  writes into a directory target under the source's name). */
const WRITES: Record<string, { written: number[]; copyInto?: boolean }> = {
  'shutil.copy': { written: [1], copyInto: true },
  'shutil.copyfile': { written: [1] },
  'shutil.copy2': { written: [1], copyInto: true },
  'shutil.move': { written: [0, 1], copyInto: true },
  'os.rename': { written: [0, 1] },
  'os.remove': { written: [0] },
  'os.unlink': { written: [0] },
}

const OPEN_KEYWORDS = new Set(['file', 'mode', 'encoding', 'errors', 'newline', 'buffering'])

/** Words whose presence means the script can reach a write the allowlist can't see. */
const BANNED_WORDS = new RegExp(
  '\\b(?:lambda|def|class|global|nonlocal|async|await|yield|del|exec|eval|compile|getattr|setattr|' +
    'delattr|hasattr|globals|locals|vars|builtins|subprocess|system|popen|spawn\\w*|symlink\\w*|link|' +
    'hardlink_to|truncate|chdir|FileIO|touch|replace|mkdir|makedirs|rmdir|rmtree|fdopen|mmap|tempfile|' +
    'fileinput|ctypes|importlib|codecs|io|open_code|breakpoint|input)\\b',
)

const KEYWORDS = new Set(['if', 'elif', 'while', 'not', 'and', 'or', 'in', 'is', 'return', 'assert', 'with', 'else', 'for'])

type Literal = { text: string; plain: boolean }
type Lexed = { code: string; literals: Literal[] }

const PLACEHOLDER = /^\u0001(\d+)\u0002$/

/** The script with each string literal replaced by `\u0001<n>\u0002` and
 *  comments removed; null for an f-string or an unterminated string. */
function lex(script: string): Lexed | null {
  const literals: Literal[] = []
  let code = ''
  let i = 0
  while (i < script.length) {
    const c = script[i]!
    if (c === '#') {
      while (i < script.length && script[i] !== '\n') i++
      continue
    }
    let prefix = ''
    if (/[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z_]\w*/.exec(script.slice(i))![0]
      const next = script[i + word.length]
      if (!/^[rRbBuUfF]{1,2}$/.test(word) || (next !== "'" && next !== '"')) {
        code += word
        i += word.length
        continue
      }
      prefix = word
      i += word.length
    }
    const quote = script[i]
    if (quote !== "'" && quote !== '"') {
      code += script[i]
      i++
      continue
    }
    if (/[fF]/.test(prefix)) return null // an f-string runs the code in its braces
    const delimiter = script.startsWith(quote.repeat(3), i) ? quote.repeat(3) : quote
    let j = i + delimiter.length
    let plain = true
    for (; j < script.length; j++) {
      if (script[j] === '\\') {
        plain = false
        j++
        continue
      }
      if (delimiter.length === 1 && script[j] === '\n') return null
      if (script.startsWith(delimiter, j)) break
    }
    if (j >= script.length) return null
    const text = script.slice(i + delimiter.length, j)
    // A shell may expand `$…` or backticks in an unquoted heredoc.
    if (/[$`]/.test(text) || text === '') plain = false
    literals.push({ text, plain })
    code += `\u0001${literals.length - 1}\u0002`
    i = j + delimiter.length
  }
  return { code, literals }
}

/** The top-level, comma-separated arguments of the call whose `(` is at `open`. */
function callArgs(code: string, open: number): string[] | null {
  const args: string[] = []
  let depth = 0
  let start = open + 1
  for (let i = open; i < code.length; i++) {
    const c = code[i]!
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (--depth === 0) {
        const last = code.slice(start, i).trim()
        if (last || args.length) args.push(last)
        return args
      }
    } else if (c === ',' && depth === 1) {
      args.push(code.slice(start, i).trim())
      start = i + 1
    }
  }
  return null
}

type Callee = { segments: string[]; onExpression: boolean; start: number }

/** The dotted name before the `(` at `open` (`os.path.join`, or `read` of
 *  `open(…).read`), or null when `(` only groups. */
function calleeBefore(code: string, open: number): Callee | 'result' | null {
  let j = open - 1
  while (j >= 0 && /\s/.test(code[j]!)) j--
  if (j < 0) return null
  if (/[)\]}\u0002]/.test(code[j]!)) return 'result'
  if (!/\w/.test(code[j]!)) return null
  const segments: string[] = []
  for (;;) {
    let k = j
    while (k >= 0 && /\w/.test(code[k]!)) k--
    segments.unshift(code.slice(k + 1, j + 1))
    let d = k
    while (d >= 0 && /[ \t]/.test(code[d]!)) d--
    if (d < 0 || code[d] !== '.') return { segments, onExpression: false, start: k + 1 }
    let e = d - 1
    while (e >= 0 && /[ \t]/.test(code[e]!)) e--
    if (e >= 0 && /\w/.test(code[e]!)) {
      j = e
      continue
    }
    return { segments, onExpression: true, start: d }
  }
}

/** Python ends a source line at `\r\n`, `\n` or a lone `\r`. */
const PYTHON_LINE_BREAK = /\r\n|\r|\n/

/** Whether a script holds a lone carriage return, which python reads as a
 *  line break but the screen's `\n`-based reading doesn't (#148 review 3).
 *  One at the very end hides nothing, and is where a CRLF heredoc's last
 *  line leaves its `\r` once the shell's closing newline is dropped. */
export function hasLoneCarriageReturn(script: string): boolean {
  return /\r(?!\n|$)/.test(script)
}

/**
 * Whether python reads this script in an encoding of its own: a BOM, or
 * a PEP 263 declaration on one of the first two lines, split as python
 * splits them (`# coding: utf-7`, `# vim: set fileencoding=…`). The text
 * the screen reads is then not the code python runs: a utf-7 comment can
 * decode to a newline and a call (#148 review 2).
 */
export function declaresEncoding(script: string): boolean {
  if (script.startsWith('\ufeff')) return true
  return script.split(PYTHON_LINE_BREAK, 2).some((line) => /^[ \t\f]*#.*coding[:=]/.test(line))
}

/**
 * The paths an inline python script writes, or null when the screen
 * can't be sure of them; see the file comment.
 */
export function pythonWriteTargets(script: string): string[] | null {
  if (/\\\r?\n/.test(script) || hasLoneCarriageReturn(script) || declaresEncoding(script)) return null
  const lexed = lex(script)
  if (!lexed) return null
  const { code, literals } = lexed
  // Python normalises identifiers (NFKC): a full-width `ｏｐｅｎ` is `open`,
  // which the ASCII checks below would not see (#148 review 2).
  if (/[^\x00-\x7f]/.test(code)) return null
  if (/[;@]|__/.test(code) || BANNED_WORDS.test(code)) return null

  const lines = code.split('\n')
  const importLine = /^\s*(?:import|from)\b/
  for (const line of lines) {
    if (!/\b(?:import|from)\b/.test(line)) continue
    const plain = /^\s*import\s+([\w\s,]+)$/.exec(line)
    if (plain && plain[1]!.split(',').every((name) => MODULES.has(name.trim()))) continue
    if (/^\s*from\s+pathlib\s+import\s+Path\s*$/.test(line)) continue
    return null
  }
  const body = lines.filter((line) => !importLine.test(line)).join('\n')

  // An attribute that isn't called is a value: a bound write method
  // (`w = p.write_text`) or a module member can then be called unseen.
  for (const match of body.matchAll(/\.\s*([A-Za-z_]\w*)\s*(\(?)/g)) {
    if (!match[2] && !ALLOWED_ATTRIBUTES.has(match[1]!)) return null
  }
  // A known function or module used other than by calling it or reading
  // a member: an alias (`f = open`) or a rebinding (`print = open`).
  const known = new Set(['open', ...MODULES, ...[...ALLOWED_CALLS].filter((name) => !name.includes('.'))])
  for (const match of body.matchAll(/(?<![\w.])([A-Za-z_]\w*)\s*(.?)/g)) {
    const name = match[1]!
    if (!known.has(name)) continue
    const next = match[2]
    if (MODULES.has(name) ? next !== '.' : next !== '(') return null
  }

  const literalAt = (placeholder: string): string | null => {
    const match = PLACEHOLDER.exec(placeholder.trim())
    const entry = match ? literals[Number(match[1])] : undefined
    return entry?.plain ? entry.text : null
  }
  const PATH_OF = /^(?:pathlib\s*\.\s*)?Path\s*\(\s*(\u0001\d+\u0002)\s*\)$/
  const literalPath = (text: string): string | null => {
    if (PLACEHOLDER.test(text)) return literalAt(text)
    const path = PATH_OF.exec(text)
    return path ? literalAt(path[1]!) : null
  }
  const resolve = (expression: string | undefined): string | null => {
    if (expression === undefined) return null
    const text = expression.trim()
    if (!/^[A-Za-z_]\w*$/.test(text)) return literalPath(text)
    // The name's single literal assignment must be its only other occurrence.
    const occurrences = [...body.matchAll(new RegExp(`(?<![\\w.])${text}\\b`, 'g'))].length
    if (occurrences !== 2) return null
    const assignment = new RegExp(`^[ \\t]*${text}[ \\t]*=[ \\t]*(.+?)[ \\t]*$`, 'm').exec(body)
    return assignment ? literalPath(assignment[1]!) : null
  }
  const literalMode = (mode: string | undefined): boolean | null => {
    if (mode === undefined) return false
    const text = literalAt(mode)
    return text === null ? null : /[wax+]/.test(text)
  }
  const split = (args: string[]) => {
    if (args.some((arg) => arg.startsWith('*'))) return null
    const positional = args.filter((arg) => !/^\w+\s*=[^=]/.test(arg))
    const keywords = new Map(
      args.filter((arg) => /^\w+\s*=[^=]/.test(arg)).map((arg) => {
        const at = arg.indexOf('=')
        return [arg.slice(0, at).trim(), arg.slice(at + 1).trim()] as const
      }),
    )
    return { positional, keywords }
  }
  /** The receiver of a method call at `dot`: `Path('…')`, or a name. */
  const receiver = (callee: Callee): string | undefined => {
    if (!callee.onExpression) return callee.segments.length === 2 ? callee.segments[0] : undefined
    return /((?:pathlib\s*\.\s*)?Path\s*\(\s*\u0001\d+\u0002\s*\))\s*$/.exec(body.slice(0, callee.start))?.[1]
  }

  const targets: string[] = []
  for (let open = body.indexOf('('); open !== -1; open = body.indexOf('(', open + 1)) {
    const callee = calleeBefore(body, open)
    if (callee === 'result') return null
    if (callee === null) continue
    if (!callee.onExpression && callee.segments.length === 1 && KEYWORDS.has(callee.segments[0]!)) continue
    const args = callArgs(body, open)
    if (!args) return null
    const parts = split(args)
    if (!parts) return null
    const name = callee.segments.join('.')
    const method = callee.segments[callee.segments.length - 1]!
    const onModule = !callee.onExpression && MODULES.has(callee.segments[0]!)

    if (!callee.onExpression && name === 'open') {
      if ([...parts.keywords.keys()].some((key) => !OPEN_KEYWORDS.has(key))) return null
      const write = literalMode(parts.keywords.get('mode') ?? parts.positional[1])
      if (write === null) return null
      if (write) {
        const target = resolve(parts.positional[0] ?? parts.keywords.get('file'))
        if (target === null) return null
        targets.push(target)
      }
    } else if (onModule || (!callee.onExpression && callee.segments.length === 1)) {
      const write = WRITES[name]
      if (write) {
        if (parts.keywords.size) return null
        for (const at of write.written) {
          const target = resolve(parts.positional[at])
          if (target === null) return null
          targets.push(target)
        }
        const source = resolve(parts.positional[0])
        const destination = resolve(parts.positional[1])
        if (write.copyInto && source !== null && destination !== null) {
          targets.push(`${destination.replace(/\/+$/, '')}/${source.split('/').pop()}`)
        }
      } else if (!ALLOWED_CALLS.has(name)) return null
    } else if (method === 'open') {
      // Path.open(mode)
      if ([...parts.keywords.keys()].some((key) => !OPEN_KEYWORDS.has(key) || key === 'file')) return null
      const write = literalMode(parts.keywords.get('mode') ?? parts.positional[0])
      if (write === null) return null
      if (write) {
        const target = resolve(receiver(callee))
        if (target === null) return null
        targets.push(target)
      }
    } else if (method === 'write_text' || method === 'write_bytes') {
      const target = resolve(receiver(callee))
      if (target === null) return null
      targets.push(target)
    } else if (!ALLOWED_METHODS.has(method)) {
      return null
    }
  }
  return targets
}
