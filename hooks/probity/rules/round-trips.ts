import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'

import type { Action, Rule, RuleContext, RuleResult } from '@nizos/probity'

import { committedAsStaged } from './commit-files.js'
import { canonical, gitToplevel, isGitCommit, nestedCommitTrees } from './commit-target.js'
import { transcriptLimitViolation } from './gates.js'

/**
 * Language-neutral round-trips that let a project retrofit tests onto
 * behaviour that already exists, which the plain TDD gate blocks (a
 * test for existing behaviour is born green):
 *
 * - the mutation probe (`withMutationProbe`, `enforceProbeReversion`):
 *   break production code on purpose to see a retrofitted test fail,
 *   and revert before commit;
 * - the characterization test (`withCharacterizationTest`,
 *   `enforceCharacterizationResolution`): pin existing behaviour, then
 *   resolve the marker before commit;
 * - `withInverseScenarioGuidance` for brownfield seam gaps.
 *
 * They take patterns as options and work for any language. Until
 * 0.4.67 they lived in kotlin.ts, which still re-exports them.
 */
/**
 * Marker that declares a write a mutation probe: a deliberate,
 * temporary break of production behavior made to prove a retrofitted
 * test can fail (see acceptance-testing's mutation-check step). Put
 * it in a comment on or near the mutated line:
 *
 *   // probity: mutation-probe — proving RetrySpec bites; revert before commit
 */
export const MUTATION_PROBE_MARKER = /probity:\s*mutation-probe/

const PROBE_SKIP_DIRS = new Set(['node_modules', '.git', '.gradle', '.idea'])
/** Build output, except below a source folder, where they are package
 *  names (`src/main/kotlin/shop/adapter/out`). */
const BUILD_DIRS = new Set(['build', 'out', 'dist'])
const SOURCE_DIRS = new Set(['src', 'Sources'])

export const DEFAULT_PROBE_FILE_PATTERN = /\.(?:kt|kts|java)$/

function skipsDir(name: string, inSource: boolean): boolean {
  return PROBE_SKIP_DIRS.has(name) || (!inSource && BUILD_DIRS.has(name))
}

/** Whether {@link walkFiles} reaches a file at `path` from the top of its working tree. */
function isScanned(path: string): boolean {
  let tree = dirname(path)
  while (tree !== dirname(tree) && !existsSync(join(tree, '.git'))) tree = dirname(tree)
  return isReached(relative(tree, dirname(path)).split(sep))
}

function isReached(dirs: string[]): boolean {
  let inSource = false
  for (const name of dirs) {
    if (skipsDir(name, inSource)) return false
    inSource ||= SOURCE_DIRS.has(name)
  }
  return true
}

/** The files below `dir` with staged changes whose staged version carries
 *  `marker`, relative to it (#397); none when git can't say. */
function stagedMarkedFiles(dir: string, filePattern: RegExp, marker: RegExp): string[] {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
  try {
    const changed = new Set(git('diff', '--cached', '--relative', '--no-renames', '--name-only', '-z').split('\0'))
    return git('grep', '--cached', '-lzF', '--no-color', '--no-full-name', '--no-recurse-submodules', '-e', 'probity:')
      .split('\0')
      .filter((file) => changed.has(file) && filePattern.test(file) && isReached(file.split('/').slice(0, -1)))
      .filter((file) => marker.test(git('show', `:./${file}`)))
  } catch {
    return [] // no match, or no repository
  }
}

function walkFiles(dir: string, out: string[] = [], top = true, inSource = false): string[] {
  // A directory holding a `.git` FILE is another working tree — a
  // linked `git worktree` (Claude Code puts sub-agent worktrees at
  // .claude/worktrees/agent-<id>/) or a submodule. Its markers belong
  // to that tree's commits, never to this one's.
  if (!top && isFile(join(dir, '.git'))) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (skipsDir(entry.name, inSource)) continue
      walkFiles(join(dir, entry.name), out, false, inSource || SOURCE_DIRS.has(entry.name))
    } else {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Files under the scanned roots that carry `marker`, as paths relative
 * to the tree scanned. When the commit targets a git working tree
 * nested inside a root (a linked worktree), that tree is scanned in
 * the root's place — so each worktree is gated by its own markers
 * only, and sibling worktrees never block each other.
 */
function markedFiles(
  roots: string[],
  command: string,
  filePattern: RegExp,
  marker: RegExp,
): string[] {
  const trees = roots.flatMap((root) => nestedCommitTrees(command, root).map((tree) => tree ?? root))
  return trees.flatMap((scanned) => {
    const onDisk = walkFiles(scanned)
      .filter((file) => filePattern.test(file))
      .filter((file) => {
        try {
          return marker.test(readFileSync(file, 'utf8'))
        } catch {
          return false
        }
      })
      .map((file) => relative(scanned, file).split(sep).join('/'))
    const staged = stagedMarkedFiles(scanned, filePattern, marker).filter((file) => !onDisk.includes(file))
    if (staged.length === 0) return onDisk
    const top = gitToplevel(scanned) ?? scanned
    const below = relative(canonical(top), canonical(scanned)).split(sep).join('/')
    const prefix = below ? `${below}/` : ''
    const recorded = committedAsStaged(command, process.cwd(), top, staged.map((file) => prefix + file))
    return [...onDisk, ...recorded.map((file) => `${file.slice(prefix.length)}${STAGED}`)]
  })
}

const STAGED = ' (staged)'

/** The end of a refusal: the files {@link markedFiles} found, one a line. */
function listOutstanding(files: string[]): string {
  const advice = files.some((file) => file.endsWith(STAGED))
    ? ' A file marked (staged) has no marker on disk, but the commit would take the version staged earlier, which has one: run `git add <file>` in a command of its own first.'
    : ''
  return `${advice}\n${files.map((file) => `    ${file}`).join('\n')}`
}

/**
 * Wraps a TDD rule so that a write carrying the
 * {@link MUTATION_PROBE_MARKER} passes deterministically — no AI call,
 * no red-before-green demand. Mutation checks (deliberately breaking
 * production code to prove a retrofitted test fails) are *mandated* by
 * the acceptance-testing skill, and an unwrapped `enforceTdd`
 * correctly denies them: a deliberate regression has no failing test
 * in front of it and never will. Without this wrapper the only way to
 * run a mutation check is to override the gate — which trains agents
 * and humans to ignore deny decisions.
 *
 * The bypass is not free: pair this with {@link enforceProbeReversion}
 * so `git commit` is blocked while any probe marker is still on disk.
 * The pair converts an override into an enforced round-trip: mark →
 * watch the test fail → restore the code with the marker kept (it
 * passes like the probe) → delete the marker → commit opens again.
 * Removing just the marker while keeping the mutation is a fresh
 * unmarked production write, judged by the wrapped TDD rule as usual,
 * which judges it against the file on disk and may not see the break.
 *
 * Only the TDD rule is bypassed here; the presets wrap the AI judges of
 * architecture in {@link withProbeExemption}. Deterministic screens
 * (vendor imports, ambient effects) still apply to probe writes — a
 * probe has no business introducing those.
 *
 * An unmarked write the TDD rule denies for lacking a red gets a note
 * naming the marker (issue #134): a deliberate break and untested new
 * behaviour look alike to the judge, and a test-support stub in a
 * `src/main` source set is judged as production code.
 *
 * @param rule — the wrapped TDD stack. Shipped presets supply their
 *   package-internal Kotlin-specialized judge before applying this wrapper.
 */
export function withMutationProbe(rule: Rule): Rule {
  const wrapped = async function mutationProbe(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind === 'write' && MUTATION_PROBE_MARKER.test(action.content)) {
      return { kind: 'pass', notes: [{ kind: 'mutation-probe' }] }
    }
    const result = await rule(action, ctx)
    if (
      result.kind === 'violation' &&
      PROBE_CANDIDATE_REASON.test(result.reason ?? '') &&
      !RETROFIT_REASON.test(result.reason ?? '')
    ) {
      return { ...result, reason: `${result.reason}\n\n${PROBE_HINT}` }
    }
    return result
  }
  Object.defineProperty(wrapped, 'name', {
    value: `mutationProbe(${rule.name || 'rule'})`,
  })
  return wrapped
}

/** The file as last committed, at its old path after an uncommitted
 *  `git mv` (#397); absent, so that all of it is new, when it never was or
 *  was committed with its marker. */
function committed(path: string): { kind: 'present'; content: string } | { kind: 'absent' } {
  try {
    // Git keeps a link's target path as its content, and knows a path by one letter case.
    const file = realpathSync.native(path)
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dirname(file), ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      })
    const now = git('rev-parse', '--show-prefix').replace(/\n$/, '') + basename(file)
    // Each rename is three fields: its score, the old path and the new one.
    const renames = git('diff', '--cached', '--no-relative', '-M', '--diff-filter=R', '--name-status', '-z', 'HEAD', '--').split('\0')
    const at = renames.findIndex((field, k) => k % 3 === 2 && field === now)
    const content = git('show', `HEAD:${at < 0 ? now : renames[at - 1]}`)
    return MUTATION_PROBE_MARKER.test(content) ? { kind: 'absent' } : { kind: 'present', content }
  } catch {
    return { kind: 'absent' }
  }
}

/**
 * Lets a write carrying the {@link MUTATION_PROBE_MARKER} past an AI
 * judge of where code belongs (ports boundary, thin adapters): the break
 * that best proves a test is often exactly a misplaced rule (#395). Use it
 * only with {@link enforceProbeReversion}, which blocks commits while the
 * marker is on disk.
 *
 * These judges read only what a write adds, so the write that removes the
 * last marker is judged against the last commit, not the file on disk:
 * a break left behind is then something the write adds.
 *
 * @param options.filePattern — the files the commit gate scans, given the
 *   same as its own (default: `.kt`/`.kts`/`.java`). A marker elsewhere
 *   exempts nothing.
 */
export function withProbeExemption(rule: Rule, options: { filePattern?: RegExp } = {}): Rule {
  const filePattern = options.filePattern ?? DEFAULT_PROBE_FILE_PATTERN
  const wrapped = async function probeExemption(action: Action, ctx?: RuleContext): Promise<RuleResult> {
    if (action.kind !== 'write' || !filePattern.test(action.path) || !isScanned(action.path)) return rule(action, ctx)
    if (MUTATION_PROBE_MARKER.test(action.content)) return { kind: 'pass', notes: [{ kind: 'mutation-probe' }] }
    const before = await ctx?.readFile?.(action.path)
    if (!ctx || before?.kind !== 'present' || !MUTATION_PROBE_MARKER.test(before.content)) return rule(action, ctx)
    const readFile = async (path: string) => (path === action.path ? committed(path) : ctx.readFile!(path))
    return rule(
      action,
      new Proxy(ctx, { get: (target, key, receiver) => (key === 'readFile' ? readFile : Reflect.get(target, key, receiver)) }),
    )
  }
  Object.defineProperty(wrapped, 'name', { value: `probeExemption(${rule.name || 'rule'})` })
  return wrapped
}

// The inverse-scenario note only helps when the denial is about a
// missing red or when the write is removing control — appended
// anywhere else it reads as boilerplate (observed live on a
// minimal-green denial about an undefined symbol).
const MISSING_RED_REASON =
  /never (?:been )?observed|not (?:been )?observed failing|no (?:clean |assertion-level |prior )*red|passe[sd] (?:all|without)|without (?:a |any )?(?:failing|red)/i

// The other recurring composition-root denial: a multi-part fixture
// (fake + fixture accessor + enum value) landed piecewise, and the
// first write is blocked for referencing a sibling it doesn't define.
const UNDEFINED_SIBLING_REASON =
  /not defined|no declaration|undefined|not declared|does not (?:add|define|declare)|isn't defined/i

// A test write denied as bending a red test to the code (issue #136).
// The judge can't tell a wrong expectation about the code from a wrong
// one about the test environment, so the denial stands and the note
// names the way through instead. Neither marker applies to this case.
const RETROFIT_REASON =
  /retrofit|weaken|loosen|bend|(?:fit|match)(?:es|ing)? (?:the )?(?:current |existing |new )?(?:production |implementation|code)|replac\w* (?:the )?(?:asserted|expected) (?:outcome|value|result)/i

const RESTART_HINT =
  'Note: if the original expectation was wrong rather than the code — ' +
  'for example about the test environment — restart the cycle so the ' +
  'corrected expectation is seen failing: revert the production change ' +
  'made since the red and the test itself with the edit tool (or delete ' +
  'a file created since the red). Restoring the code from before the red ' +
  'is not a deliberate break and needs no probe marker; if the judge ' +
  'denies the restore anyway, restore with the marker on the changed ' +
  'line, then delete the marker. git checkout -- ' +
  '<file> also works, but only for a file with no other uncommitted ' +
  'work: it reverts the whole file. Write the test again as a new test ' +
  'with the corrected expectation, run it and watch it fail on that ' +
  'assertion against the unchanged code, then reapply the production ' +
  'change. Do not loosen the test or pin what the code now produces.'

// A denial for an untested change under green reads the same whether
// the write is new behaviour or a deliberate break (issue #134, a
// sabotage check on a test-support stub). The note names the
// sanctioned route for the second case.
const PROBE_CANDIDATE_REASON = new RegExp(
  `${MISSING_RED_REASON.source}|under green|no failing test|untested behaviou?r`,
  'i',
)

const PROBE_HINT =
  'Note: if this write is a deliberate break — a mutation check or ' +
  'sabotage made to watch a test or scenario fail, in production code ' +
  'or in a stub or fake used only by tests — put `// probity: ' +
  'mutation-probe` in a comment on the changed line and retry. The write ' +
  'passes; run the tests and watch them fail, then undo the probe in two ' +
  'edits with the edit tool: first restore the original code and leave ' +
  'the marker (that write passes like the probe did), run the tests and ' +
  'watch them pass, then delete the marker comment. git checkout -- ' +
  '<file> also works, but only for a file with no other uncommitted ' +
  'work: it reverts the whole file. Commits are blocked while the ' +
  'marker is on disk.'

const ATOMIC_FIXTURE_HINT =
  'Note: if this block cites a symbol the write references but does not ' +
  'define, the fake, its fixture key/accessor, and its enum value are ' +
  'ONE coherent unit — land them in a single atomic write instead of ' +
  'piecewise edits judged alone.'

const INVERSE_SCENARIO_GUIDANCE =
  'Note for test-control infrastructure (fixtures, fakes registered in an ' +
  'acceptance composition root): if the scenario this control serves ' +
  'passes WITHOUT it — the environment already satisfies its Given (no ' +
  'network, no credentials, empty state) — do not resolve this block by ' +
  'deleting the control. That leaves the precondition owned by the ' +
  'environment and makes the opposite precondition unspecifiable. The ' +
  'legitimate red is the INVERSE scenario on the same port (e.g. the ' +
  'success path when only failure happens for free): write that scenario, ' +
  'watch it fail, and let it drive this fixture; then move the original ' +
  'scenario onto the explicit fixture as a refactor under green. If the ' +
  'seam itself is missing, mark the scenario `## Scenario (wip):` and ' +
  'surface the seam gap to the user instead of working around it.'

/**
 * Wraps a TDD rule so that a violation on a write to the project's
 * test-control layer — acceptance composition roots, fixture/fake
 * registrations — carries the inverse-scenario escape route in its
 * deny text.
 *
 * Why: on brownfield systems the environment often produces the sad
 * path for free (a simulator with no backend fails every sign-in), so
 * a sad-path scenario never goes red and an unwrapped TDD gate appears
 * to "refuse" the control fixture. The observed failure mode is the
 * agent resolving that tension in the wrong direction — deleting the
 * control and letting the environment own the Given. The deny message
 * is what the agent reads at that decision point, so the correct move
 * (write the inverse scenario; its red drives the fixture) must be
 * stated there, not only in the skill prose.
 *
 * Pass-through everywhere else: verdicts are unchanged, only the
 * violation reason on matching paths gains a guidance paragraph — and
 * only the paragraph that applies. The inverse-scenario note is
 * appended when the denial is about a missing red (or the write
 * removes existing content — the deletion temptation); a denial citing
 * an undefined symbol gets the atomic-fixture hint instead (a
 * multi-part fixture judged piecewise). Other denials pass through
 * untouched, so the guidance never reads as boilerplate.
 *
 * @param rule — the TDD rule to wrap (already wrapped in fast-paths /
 *   mutation-probe as usual).
 * @param options.filePattern — paths that hold test-control
 *   infrastructure (e.g. /App[/\\]Sources[/\\]Acceptance[/\\]/ or a
 *   fixtures directory).
 */
export function withInverseScenarioGuidance(
  rule: Rule,
  options: { filePattern: RegExp },
): Rule {
  const wrapped = async function inverseScenarioGuidance(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    const result = await rule(action, ctx)
    if (
      result.kind !== 'violation' ||
      action.kind !== 'write' ||
      !options.filePattern.test(action.path)
    ) {
      return result
    }
    const reason = result.reason ?? ''
    let removesContent = false
    const before = await ctx?.readFile?.(action.path)
    if (before?.kind === 'present') {
      const after = new Set(
        action.content.split('\n').map((line) => line.trim()),
      )
      removesContent = before.content
        .split('\n')
        .map((line) => line.trim())
        .some((line) => line.length > 0 && !after.has(line))
    }
    if (removesContent || MISSING_RED_REASON.test(reason)) {
      return { ...result, reason: `${reason}\n\n${INVERSE_SCENARIO_GUIDANCE}` }
    }
    if (UNDEFINED_SIBLING_REASON.test(reason)) {
      return { ...result, reason: `${reason}\n\n${ATOMIC_FIXTURE_HINT}` }
    }
    return result
  }
  Object.defineProperty(wrapped, 'name', {
    value: `inverseScenarioGuidance(${rule.name || 'rule'})`,
  })
  return wrapped
}

/**
 * The commit half of the mutation-probe round-trip (see
 * {@link withMutationProbe}): blocks `git commit` while any source
 * file under `roots` still contains the probe marker, listing the
 * files. Undoing the mutation (restore the code with the marker
 * kept, then delete the marker) clears it, so a clean tree needs no
 * bookkeeping. The deny text offers `git checkout -- <file>` only for
 * a file with no other uncommitted work: it reverts the whole file,
 * uncommitted work included, and some lanes deny it
 * (issue #243).
 * Deterministic filesystem scan — no AI call.
 *
 * Applies to: command actions matching `git commit`.
 *
 * @param options.roots — absolute paths to scan (the repo root is
 *   fine; node_modules/build dirs are skipped).
 * @param options.filePattern — which files can carry probes
 *   (default: `.kt`/`.kts`/`.java`).
 */
export function enforceProbeReversion(options: {
  roots: string[]
  filePattern?: RegExp
}): Rule {
  const filePattern = options.filePattern ?? DEFAULT_PROBE_FILE_PATTERN
  return function enforceProbeReversion(action: Action): RuleResult {
    if (action.kind !== 'command') return { kind: 'pass' }
    if (!isGitCommit(action.command)) return { kind: 'pass' }
    const outstanding = markedFiles(
      options.roots,
      action.command,
      filePattern,
      MUTATION_PROBE_MARKER,
    )
    if (outstanding.length === 0) return { kind: 'pass' }
    return {
      kind: 'violation',
      reason:
        'Mutation probe(s) still on disk or staged — a deliberate break made to ' +
        'prove a test bites must be undone before committing. For ' +
        'each, restore the original code with the edit tool and leave ' +
        'the marker, run the tests, then delete the marker comment. git ' +
        'checkout -- <file> also works, but only for a file with no other ' +
        'uncommitted work: it reverts the whole file.' +
        listOutstanding(outstanding),
    }
  }
}

/**
 * Marker that declares a test a characterization test: the first test
 * for behavior that already exists in production, so no natural red
 * can precede it (the test is born green). Put it in a comment on or
 * directly above the test function:
 *
 *     // probity: characterization
 *     func testSignedInUserWithoutAnEntitlementIsOfferedPlans() async { … }
 */
export const CHARACTERIZATION_MARKER = /probity:\s*characterization\b/

// Kotlin test names are often backticked sentences
// (fun `rejects blank ids`()); capture the whole name so the removal
// proof looks for that test, not its first word.
// The `>` of a function type's `->` closes nothing.
const TYPE_PARAMETERS = '<(?:->|(?!->)[^<>]|<(?:->|(?!->)[^<>])*>)*>'
const FUNCTION_NAME = new RegExp(
  `(?:func|fun)\\s+(?:${TYPE_PARAMETERS}\\s*)?(?:\`([^\`]+)\`|([\\p{L}_][\\p{L}\\p{M}\\p{N}_]*))`,
  'u',
)

/** Kotlin's and Swift's function modifiers: any other word before a comment is code. */
const MODIFIERS =
  'public|private|internal|protected|fileprivate|package|open|final|abstract|override|suspend|inline|operator|infix|' +
  'tailrec|external|expect|actual|static|class|mutating|nonmutating|nonisolated|isolated|dynamic|distributed'

/** What may stand between a marker and its function: space, comments (the
 *  end of a block comment is found by {@link nestedCommentEnd}), a Swift
 *  `#if` line, a modifier, a word before an annotation, and an
 *  annotation's name (its arguments are skipped by {@link argumentsEnd}). */
const BEFORE_FUNCTION = new RegExp(
  `^(?:\\s+|//.*|/\\*|#if\\b.*|(?:${MODIFIERS})\\s+|[a-z]+\\s+(?=@)|@[\\w.:]+(?:${TYPE_PARAMETERS})?|@(?=\\[))`,
)
/** A function's modifiers, then its keyword and name. */
const DECLARATION = new RegExp(`^(?:[a-z]+(?:\\([a-z]+\\))?\\s+)*?${FUNCTION_NAME.source}`, 'u')

/** The brackets in an annotation's arguments, and the strings and comments
 *  a bracket doesn't count in. A string's closing quote is optional, or an
 *  unclosed one is read again from each quote in it. An expression in a
 *  string can hold quotes; its length is limited for the same reason. */
const ARGUMENT_TOKENS = new RegExp(
  [
    String.raw`"""[\s\S]*?"""+`,
    String.raw`(?<!#)#+"[^\n]{0,500}?"#+`, // a Swift raw string
    String.raw`"(?:\$\{(?:[^{}"\n]|"[^"\n]{0,100}"){0,50}\}|\\\((?:[^()"\n]|"[^"\n]{0,100}"|\((?:[^()"\n]|"[^"\n]{0,100}"){0,50}\)){0,50}\)|\\.|[^"\\\n])*"?`,
    String.raw`'(?:\\.|[^'\\\n])'`,
    String.raw`//.*`,
    String.raw`/\*[\s\S]*?\*/`,
    String.raw`[()[\]]`,
  ].join('|'),
  'g',
)

/** The end of the bracketed arguments `text` starts with. */
function argumentsEnd(text: string): number {
  let depth = 0
  for (const { 0: token, index } of text.matchAll(ARGUMENT_TOKENS)) {
    if (token === '(' || token === '[') depth++
    else if ((token === ')' || token === ']') && --depth === 0) return index + 1
  }
  return text.length
}

/** The end of the block comment `text` starts inside, when the comments
 *  nested in it (Kotlin and Swift allow them) all close within 5000 characters. */
function nestedCommentEnd(text: string): number | undefined {
  let depth = 1
  for (const { 0: token, index } of text.slice(0, 5000).matchAll(/\/\*|\*\//g)) {
    depth += token === '/*' ? 1 : -1
    if (depth === 0) return index + 2
  }
  return undefined
}

/** The end of the block comment `text` starts inside, by its first closing mark. */
function firstCommentEnd(text: string): number {
  const first = text.indexOf('*/')
  return first < 0 ? text.length : first + 2
}

/** The function declared next in `text`, when only comments and annotations come before it. */
function nextFunction(text: string): string | null {
  let rest = text
  let nests = true
  for (let skip = rest.match(BEFORE_FUNCTION); skip; skip = rest.match(BEFORE_FUNCTION)) {
    rest = rest.slice(skip[0].length)
    if (skip[0] === '/*') {
      const end: number | undefined = nests ? nestedCommentEnd(rest) : undefined
      nests = end !== undefined // else each later comment is searched for nesting too
      rest = rest.slice(end ?? firstCommentEnd(rest))
    } else if (skip[0].startsWith('@') && /^[ \t]*[([]/.test(rest)) rest = rest.slice(argumentsEnd(rest))
  }
  const match = rest.match(DECLARATION)
  return match ? (match[1] ?? match[2])! : null
}

/** The test each characterization marker declares: the function on its
 *  line, or the one that only comments and annotations separate it from.
 *  `null` when there is none, as for a marker inside a test's body. */
function markedTests(content: string): (string | null)[] {
  return [...content.matchAll(new RegExp(CHARACTERIZATION_MARKER, 'g'))].map(({ 0: marker, index }) => {
    const line = content.slice(content.lastIndexOf('\n', index) + 1, index)
    const onLine = line.match(FUNCTION_NAME)
    if (onLine) return (onLine[1] ?? onLine[2])!
    const lineComment = /(?<!:)\/\//.test(line) // not the `//` of a URL
    const inBlock = !lineComment && content.lastIndexOf('/*', index) > content.lastIndexOf('*/', index)
    const close = inBlock ? '*/' : '\n'
    const end = content.indexOf(close, index + marker.length)
    return end < 0 ? null : nextFunction(content.slice(end + close.length))
  })
}

const untied = (found: (string | null)[]) => found.filter((name) => name === null).length

const functionNames = (content: string) =>
  [...content.matchAll(new RegExp(FUNCTION_NAME, 'gu'))].map((match) => (match[1] ?? match[2])!)

/** For each marker that declares no test, the function it sits in: the
 *  last one before it, or the first in the file when none is. */
function strayMarkerFunctions(content: string): (string | undefined)[] {
  const tests = markedTests(content)
  return [...content.matchAll(new RegExp(CHARACTERIZATION_MARKER, 'g'))]
    .filter((_, marker) => tests[marker] === null)
    .map(({ index }) => functionNames(content.slice(0, index)).at(-1) ?? functionNames(content)[0])
}

/** Test names whose characterization markers this write removes, and a
 *  `null` when it removes one that can't be tied to a function. Such a
 *  marker is still there when the write keeps it, or moves it to a test
 *  that was in the file without one (#386). One whose own test is marked
 *  as well is spare: that test's marker still asks for the proof. */
function removedMarkerTests(
  before: string,
  after: string,
): (string | null)[] {
  const [was, is] = [markedTests(before), markedTests(after)]
  const functions = functionNames(before)
  const moved = is.filter((name) => name !== null && !was.includes(name) && functions.includes(name)).length
  const kept = strayMarkerFunctions(after)
  const spare = strayMarkerFunctions(before).filter(
    (name) => name !== undefined && was.includes(name) && !kept.includes(name),
  ).length
  const removed = was.filter((name) => name !== null && !is.includes(name))
  return untied(was) > untied(is) + moved + spare ? [...removed, null] : removed
}

// A test-layer denial that asks for a red the test can never have —
// the behavior already exists, so the test is born green. Broader than
// MISSING_RED_REASON: judges phrase this as "must be observed failing
// first" or "treats this as new behavior".
const CHARACTERIZATION_CANDIDATE_REASON = new RegExp(
  `${MISSING_RED_REASON.source}|observed? (?:it |the test |to )?fail|fail(?:ing|s)? first|red first|new (?:unimplemented )?behaviou?r|existing behaviou?r|already (?:implemented|exists|passes|satisf)`,
  'i',
)

const CHARACTERIZATION_HINT =
  'Note: if this test pins behavior production ALREADY has (a ' +
  'characterization or regression test — e.g. covering a branch a ' +
  'mutation review found untested), no honest red can precede it. Put ' +
  '`// probity: characterization` in a comment directly above the test ' +
  'function and retry: the write passes, then prove the test bites — ' +
  'mutation-probe the production path (`// probity: mutation-probe`), ' +
  'run the test and watch it fail, revert the probe, remove the marker. ' +
  'Commits are blocked while the marker is on disk. Do not break ' +
  'production to manufacture a red.'

// Claude Code keeps only a 2KB preview of a large tool output in the
// transcript and saves the rest to <session>/tool-results/<id>.txt. A
// full-module Gradle run with a failing test is usually that large, and
// its FAILED line is rarely in the first 2KB.
const PERSISTED_OUTPUT = /<persisted-output>[^]*?Full output saved to: (\S+[/\\]tool-results[/\\][^\s/\\]+\.txt)/

/** A command's output, reading Claude Code's saved full output when the
 *  transcript only kept a preview. */
function fullCommandOutput(output: string): string {
  const saved = output.match(PERSISTED_OUTPUT)?.[1]
  if (!saved) return output
  try {
    return readFileSync(saved, 'utf8')
  } catch {
    return output
  }
}

/**
 * Wraps a TDD rule to sanction the **characterization round-trip** —
 * the only honest way to add the FIRST test for behavior that predates
 * it (common on brownfield systems). A test for existing behavior is
 * born green, so no red keyed to it can be observed before it exists;
 * an unwrapped TDD gate correctly denies it, and a mutation probe
 * can't help yet because a probe only fails tests that already exist.
 * Without this wrapper the only ways out are an override or leaving
 * the behavior unspecified.
 *
 * The round-trip, each step enforced:
 *
 *   1. Write the test carrying {@link CHARACTERIZATION_MARKER} — this
 *      wrapper passes it deterministically (test-layer paths only).
 *   2. Run the suite green, then mutation-probe the production path
 *      (`// probity: mutation-probe`) and observe the new test FAIL —
 *      the recorded red is the proof the test bites.
 *   3. Revert the probe. Remove the characterization marker — this
 *      wrapper allows the removal only when the session transcript
 *      records a test run in which the marked test failed.
 *   4. Commit — {@link enforceCharacterizationResolution} blocks while
 *      any marker is still on disk, so an unproven characterization
 *      test can't land.
 *
 * The bypass is confined: only writes to paths matching
 * `options.filePattern` (the test layer) skip the wrapped rule, so a
 * production write can't borrow the marker. Same inherent limit as
 * every transcript gate: reds observed in another terminal or CI are
 * invisible — run the probe in-session.
 *
 * Discoverability: when the wrapped rule denies an unmarked test-layer
 * write for lacking a red, the deny text gains a note naming the
 * marker, so an agent pinning existing behavior learns the sanctioned
 * route at the point it is blocked instead of breaking production.
 * A test-layer write denied as retrofitting (bending a red test to the
 * code) gets the restart-the-cycle note instead (issue #136), never the
 * marker: a corrected expectation is seen failing by restarting, not
 * by characterizing what the code now does.
 *
 * @param rule — the TDD rule to wrap (fast-paths/probe wrappers
 *   included as usual).
 * @param options.filePattern — paths that hold test code (e.g.
 *   /AcceptanceTests[/\\]/ or /src[/\\]\w+Test[/\\]/). Required: it is
 *   the boundary that keeps the marker useless in production files.
 */
export function withCharacterizationTest(
  rule: Rule,
  options: { filePattern: RegExp },
): Rule {
  const wrapped = async function characterizationTest(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write' || !options.filePattern.test(action.path)) {
      return rule(action, ctx)
    }
    const before = await ctx?.readFile?.(action.path)
    const beforeText =
      before?.kind === 'present' ? before.content : ''
    if (untied(markedTests(action.content)) > untied(markedTests(beforeText))) {
      return {
        kind: 'violation',
        reason:
          'This write adds a characterization marker that is not above a ' +
          'test, so its proof could never be checked. Put the marker in a ' +
          'comment directly above the test it declares (above its ' +
          'annotations, or between them and the function), not inside ' +
          'the test body. The test must be a `fun` or `func`, with only ' +
          'comments and annotations between the two. Text that only ' +
          'mentions the marker counts as one too.',
      }
    }
    const markerRemains = CHARACTERIZATION_MARKER.test(action.content)
    const removed = removedMarkerTests(beforeText, action.content)
    if (removed.length > 0) {
      if (removed.some((name) => name === null)) {
        return {
          kind: 'violation',
          reason:
            'A characterization marker is being removed but could not ' +
            'be tied to a test function — keep the marker in a comment ' +
            'directly above the test it declares, and remove them ' +
            'together with the proof in hand.',
        }
      }
      let history
      try {
        history = (await ctx?.history?.()) ?? []
      } catch (error) {
        return transcriptLimitViolation(error)
      }
      const outputs = history.flatMap((event) =>
        event.kind === 'command' && 'output' in event && typeof event.output === 'string'
          ? [fullCommandOutput(event.output)]
          : [],
      )
      const unproven = (removed as string[]).filter(
        (name) => !outputs.some((output) => output.includes(name) && /fail/i.test(output)),
      )
      if (unproven.length > 0) {
        return {
          kind: 'violation',
          reason:
            'Characterization marker removed without a recorded red: no ' +
            'test run in this session shows the marked test(s) failing ' +
            `(${unproven.join(', ')}). Prove the test bites first — ` +
            'mutation-probe the production path it specifies ' +
            '(// probity: mutation-probe), run the suite, watch this ' +
            'test fail on its concluding assertion, revert the probe — ' +
            'then remove the marker. Working in a Claude Code sub-agent? ' +
            'The PreToolUse hook must run `probity-claude`, not the bare ' +
            '`probity` bin: the bare bin reads the parent session\'s ' +
            'transcript and cannot see a sub-agent\'s test runs.',
        }
      }
      return { kind: 'pass', notes: [{ kind: 'characterization-resolved' }] }
    }
    if (markerRemains) {
      return { kind: 'pass', notes: [{ kind: 'characterization' }] }
    }
    const result = await rule(action, ctx)
    if (result.kind === 'violation' && RETROFIT_REASON.test(result.reason ?? '')) {
      return { ...result, reason: `${result.reason}\n\n${RESTART_HINT}` }
    }
    if (
      result.kind === 'violation' &&
      CHARACTERIZATION_CANDIDATE_REASON.test(result.reason ?? '')
    ) {
      return {
        ...result,
        reason: `${result.reason}\n\n${CHARACTERIZATION_HINT}`,
      }
    }
    return result
  }
  Object.defineProperty(wrapped, 'name', {
    value: `characterizationTest(${rule.name || 'rule'})`,
  })
  return wrapped
}

/**
 * The commit half of the characterization round-trip (see
 * {@link withCharacterizationTest}): blocks `git commit` while any
 * test file under `roots` still carries the characterization marker —
 * the marker only comes off through the proof-checked removal path,
 * so a characterization test that has never been observed failing
 * cannot land. Deterministic filesystem scan — no AI call.
 *
 * Applies to: command actions matching `git commit`.
 *
 * @param options.roots — absolute paths to scan.
 * @param options.filePattern — which files can carry the marker
 *   (default: `.kt`/`.kts`/`.java`).
 */
export function enforceCharacterizationResolution(options: {
  roots: string[]
  filePattern?: RegExp
}): Rule {
  const filePattern = options.filePattern ?? DEFAULT_PROBE_FILE_PATTERN
  return function enforceCharacterizationResolution(
    action: Action,
  ): RuleResult {
    if (action.kind !== 'command') return { kind: 'pass' }
    if (!isGitCommit(action.command)) return { kind: 'pass' }
    const outstanding = markedFiles(
      options.roots,
      action.command,
      filePattern,
      CHARACTERIZATION_MARKER,
    )
    if (outstanding.length === 0) return { kind: 'pass' }
    return {
      kind: 'violation',
      reason:
        'Characterization marker(s) still on disk or staged — a first test for ' +
        'pre-existing behavior must be proven to bite before it lands: ' +
        'mutation-probe the production path, watch the marked test ' +
        'fail, revert the probe, then remove the marker (the removal ' +
        'is checked against the recorded red).' +
        listOutstanding(outstanding),
    }
  }
}
