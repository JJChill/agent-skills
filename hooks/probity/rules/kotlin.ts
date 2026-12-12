import type { Action, Rule, RuleContext, RuleResult } from '@nizos/probity'

import {
  forbidNewAmbientEffects as forbidNewAmbientEffectsGeneric,
  introducedPatterns,
  requireGreenTestRun as requireGreenTestRunGeneric,
  type GreenRunOptions,
  type NamedPattern,
} from './gates.js'
import { splitTopLevelCommands } from './commit-target.js'
import { loadKotlinAstGrep, type AstGrepModule, type AstGrepNode } from './kotlin-parser.js'
import { kotlinEditFacts, type KotlinEditFacts } from './kotlin-edit-facts.js'
import type { ApiDumpFormat, ExportLanguage } from './ports-and-adapters.js'

/**
 * Kotlin/JVM/Android preset for the ports-and-adapters rules. The
 * JS-ecosystem screens in `ports-and-adapters.ts` (ESM imports,
 * jest/vi module mocks) never fire on Kotlin; these are their
 * Kotlin-shaped counterparts.
 *
 * Brownfield note: both rules here judge the DELTA — they block only
 * occurrences the pending write introduces, so files that already
 * carry violations can be edited freely and migrated incrementally.
 */

/**
 * Known framework/vendor/infrastructure imports that never belong in
 * core code under the Dependency Rule. Kotlin `import` syntax.
 * Extend with your stack's packages; `enforcePortsBoundary` catches
 * what this list misses.
 */
export const KOTLIN_INFRASTRUCTURE_IMPORTS =
  /import\s+(?:com\.amazonaws|aws\.sdk\.kotlin|software\.amazon\.awssdk|com\.amplifyframework|com\.apollographql|com\.google\.firebase|com\.sudoplatform|com\.twilio|okhttp3|retrofit2|androidx\.room|androidx\.work|androidx\.datastore|java\.sql|javax\.sql|io\.ktor|org\.koin|org\.springframework|org\.jetbrains\.exposed|app\.cash\.sqldelight|com\.squareup\.sqldelight|net\.zetetic)\./

/**
 * Mocking-library imports, for projects whose convention is
 * hand-written fakes at ports with no mocking library at all (pair
 * with `forbidContentPattern`). Distinct from `forbidStaticMocks`,
 * which permits the library but blocks its monkey-patching APIs.
 */
export const MOCKING_LIBRARY_IMPORTS =
  /import\s+(?:io\.mockk|org\.mockito|org\.powermock)\./

/**
 * Matches a Gradle invocation of a verification task — `test`,
 * flavored/module-qualified `test...Test` tasks (`./gradlew
 * :app:testDevDebugUnitTest`), `allTests`, `jvmTest`, `build`, or
 * `check` (Gradle's `build` and `check` both run the test tasks they
 * depend on, without the literal word "test") — for the commit-on-green
 * `requireGreenTestRun` gate. Matches `gradlew`/`gradle` anywhere in a
 * piped (`./gradlew build | grep ...`) or compound
 * (`foo; ./gradlew build`) command string, not only at its start.
 * Deliberately excludes unrelated tasks such as `assemble`, which
 * builds outputs without running verification.
 */
export const GRADLE_TEST_COMMAND =
  /\bgradlew?\b[^\n;&|]*(?:\b(?:build|check|test|allTests|jvmTest)\b|\btest[A-Za-z0-9]*Test\b|\b(?:ios|macos|tvos|watchos|linux|mingw|androidNative|js|wasmJs|wasmWasi|desktop)[A-Za-z0-9]*Test\b|\b(?:connected|allDevices)[A-Za-z0-9]*(?:Test|Check)\b|\bandroidConnectedCheck\b|\b[a-z][A-Za-z0-9]*Android(?:Device)?Test\b)/

const STATIC_MOCK_PATTERNS: NamedPattern[] = [
  { label: 'Mockito.mockStatic()', pattern: /\bmockStatic\s*[(<]/g },
  { label: 'mockkStatic()', pattern: /\bmockkStatic\s*\(/g },
  { label: 'mockkObject()', pattern: /\bmockkObject\s*\(/g },
  { label: 'mockkConstructor()', pattern: /\bmockkConstructor\s*\(/g },
  { label: 'PowerMock', pattern: /import\s+org\.powermock\b/g },
]

const AMBIENT_EFFECT_PATTERNS: NamedPattern[] = [
  {
    label: 'java.time .now()',
    pattern: /\b(?:Instant|LocalDate|LocalDateTime|LocalTime|ZonedDateTime|OffsetDateTime)\.now\s*\(/g,
  },
  { label: 'System.currentTimeMillis()', pattern: /\bSystem\.currentTimeMillis\s*\(/g },
  { label: 'Date()', pattern: /\bDate\s*\(\s*\)/g },
  { label: 'UUID.randomUUID()', pattern: /\bUUID\.randomUUID\s*\(/g },
  { label: 'Random()/Math.random()', pattern: /\bRandom\s*\(|\bMath\.random\s*\(/g },
  { label: 'System.getenv', pattern: /\bSystem\.getenv\b/g },
]

/**
 * Kotlin counterpart of `forbidInternalModuleMocks`: blocks test
 * writes that introduce static/object/constructor mocking —
 * `Mockito.mockStatic`, MockK's `mockkStatic`/`mockkObject`/
 * `mockkConstructor`, PowerMock — the JVM's monkey-patching
 * equivalents. These always bypass the architecture ("Ports Are the
 * Only Test Seam"): whatever they intercept should be reached through
 * a port and replaced with a fake.
 *
 * Plain `mock<SomeInterface>()` is NOT blocked: whether the mocked
 * type is a port (fine) or an internal class (violation) isn't
 * decidable from the call site — that judgment belongs to
 * `enforcePortsBoundary` or review.
 *
 * Delta-based: pre-existing static mocks in the file don't
 * re-trigger on later edits. Applies to: write actions. No AI call.
 *
 * @example
 * { files: ['**\/src\/test\/**', '**\/src\/androidTest\/**'], rules: [forbidStaticMocks()] }
 */
export function forbidStaticMocks(): Rule {
  return async function forbidStaticMocks(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write') return { kind: 'pass' }
    const introduced = await introducedPatterns(
      action,
      ctx,
      STATIC_MOCK_PATTERNS,
    )
    if (introduced.length === 0) return { kind: 'pass' }
    return {
      kind: 'violation',
      reason:
        `This write introduces static/object mocking (${introduced.join(
          ', ',
        )}). Ports are the only test seam: put the intercepted ` +
        'dependency behind a port and substitute an in-memory fake ' +
        'there instead (see the ports-and-adapters skill).',
    }
  }
}

/**
 * Blocks production writes that introduce direct ambient-effect calls
 * — OS clock (`Instant.now()`, `System.currentTimeMillis()`,
 * `Date()`), randomness (`UUID.randomUUID()`, `Random()`), and
 * environment (`System.getenv`). Under ports-and-adapters these are
 * unowned OS dependencies: clock, randomness, and config are ports.
 *
 * Delta-based: the ~hundreds of pre-existing call sites in a
 * brownfield codebase don't block edits to their files; only net-new
 * occurrences do. Scope to production sources — tests and adapter
 * implementations (e.g. a `DefaultTimeProvider`) legitimately touch
 * the real OS, so exclude adapter paths via globs or negations.
 *
 * @param options.seamHint — appended to the block message to point
 *   the agent at the project's canonical seam(s), e.g.
 *   "inject com.example.commons.core.common.TimeProvider".
 * @param options.patterns — replaces the default pattern list; each
 *   RegExp needs the `g` flag.
 *
 * @example
 * { files: ['**\/src\/main\/**', '!**\/adapters\/**'], rules: [forbidNewAmbientEffects()] }
 */
export function forbidNewAmbientEffects(
  options: { seamHint?: string; patterns?: NamedPattern[] } = {},
): Rule {
  // Kotlin-defaulted wrapper over the language-neutral rule in
  // gates.ts (JS/TS configs use it directly with their own patterns).
  return forbidNewAmbientEffectsGeneric({
    patterns: options.patterns ?? AMBIENT_EFFECT_PATTERNS,
    seamHint: options.seamHint,
  })
}

/**
 * Fixed waits for a Kotlin/Android acceptance suite (issue #119), for
 * `forbidNewFixedWaits` in gates.ts. `delay(` is included even though
 * under `runTest` it only moves virtual time: in an acceptance test it
 * still waits a fixed amount instead of for the concluding event, and
 * a statement can't tell which dispatcher it runs on. Advance the test
 * clock instead; exempt the suite's one poll helper by glob.
 */
export const KOTLIN_FIXED_WAIT_PATTERNS: NamedPattern[] = [
  { label: 'Thread.sleep()', pattern: /\bThread\.sleep\s*\(/g },
  { label: 'TimeUnit.*.sleep()', pattern: /\bTimeUnit\.\w+\.sleep\s*\(/g },
  { label: 'SystemClock.sleep()', pattern: /\bSystemClock\.sleep\s*\(/g },
  { label: 'delay()', pattern: /\bdelay\s*\(/g },
]

/**
 * ast-grep rules matching a JUnit-style test function. Kotest
 * string-invocation specs (`"does a thing" { }`) would need an
 * additional pattern; add one via `withKotlinFastPath`'s `patterns`
 * option if your suite uses them.
 */
const KOTLIN_TEST_PATTERNS: unknown[] = [
  {
    rule: {
      kind: 'function_declaration',
      has: {
        kind: 'modifiers',
        has: {
          kind: 'annotation',
          regex:
            '^@(Test|ParameterizedTest|RepeatedTest|TestFactory)(?:\\b|\\s*\\()',
        },
      },
    },
  },
]

const KOTLIN_TEST_FILE_PATTERN =
  /(?:^|\/)src\/(?:test|[A-Za-z0-9]+Test)\/(?:java|kotlin)\//

/**
 * Any Kotlin/Android test source set — classic `src/test`, and every
 * `src/<name>Test` set (androidTest, sharedTest, commonTest, jvmTest,
 * androidUnitTest, …). The boundary the Kotlin presets give
 * {@link withCharacterizationTest}: the marker only works in test code.
 */
export const KOTLIN_TEST_SOURCE_PATTERN =
  /(?:^|[/\\])src[/\\](?:test|[A-Za-z0-9]+Test)[/\\]/

function findKotlinTestNodes(
  napi: AstGrepModule,
  code: string,
  patterns: unknown[],
): AstGrepNode[] {
  const root = napi.parse('kotlin', code).root()
  return patterns.flatMap((pattern) => root.findAll(pattern))
}

function kotlinTestNodes(
  napi: AstGrepModule,
  code: string,
  patterns: unknown[],
): string[] {
  return findKotlinTestNodes(napi, code, patterns).map((node) => node.text())
}

function nodeIsInside(node: AstGrepNode, insertion: Insertion): boolean {
  const range = node.range()
  return (
    range.start.index >= insertion.startByte &&
    range.end.index <= insertion.endByte
  )
}

function addedTestNode(
  beforeTests: string[],
  afterTests: AstGrepNode[],
  insertion: Insertion,
): AstGrepNode | KotlinFastPathDeclineReason {
  const unmatched = [...afterTests]
  for (const beforeTest of beforeTests) {
    const index = unmatched.findIndex((node) => node.text() === beforeTest)
    if (index === -1) return 'existing-test-changed'
    unmatched.splice(index, 1)
  }
  if (unmatched.length !== 1) {
    return unmatched.length === 0 ? 'no-new-test' : 'several-new-tests'
  }
  const added = unmatched[0]!
  if (beforeTests.includes(added.text())) return 'duplicates-existing-test'
  return nodeIsInside(added, insertion) ? added : 'new-test-outside-insertion'
}

type Insertion = { text: string; startByte: number; endByte: number }

/**
 * Every placement of the one contiguous insertion that turns `before`
 * into `after`, from the greedy (rightmost) placement leftwards. The
 * placement is ambiguous whenever the inserted text ends like the text
 * in front of it — inserting a test ABOVE an existing test shares the
 * `@Test\n  fun ` header, so the greedy prefix swallows that header and
 * the span starts mid-name (issue #43). Each placement yields the same
 * file; callers pick the one that holds the added test whole.
 */
function insertionPlacements(before: string, after: string): Insertion[] {
  if (after.length <= before.length) return []
  let prefix = 0
  while (prefix < before.length && before[prefix] === after[prefix]) {
    prefix += 1
  }
  let beforeSuffix = before.length
  let afterSuffix = after.length
  while (
    beforeSuffix > prefix &&
    before[beforeSuffix - 1] === after[afterSuffix - 1]
  ) {
    beforeSuffix -= 1
    afterSuffix -= 1
  }
  if (beforeSuffix !== prefix) return []
  const placements: Insertion[] = []
  let start = prefix
  let end = afterSuffix
  for (;;) {
    const text = after.slice(start, end)
    const startByte = Buffer.byteLength(after.slice(0, start), 'utf8')
    placements.push({ text, startByte, endByte: startByte + Buffer.byteLength(text, 'utf8') })
    // Slide left while the character leaving the span's end equals the
    // one entering at its start: the resulting file is unchanged.
    if (start === 0 || after[start - 1] !== after[end - 1]) break
    start -= 1
    end -= 1
  }
  return placements
}

function runnableTestFailure(node: AstGrepNode): KotlinFastPathDeclineReason | null {
  const ancestors = node.ancestors()
  const owner = ancestors[1]
  if (
    ancestors[0]?.kind() !== 'class_body' ||
    owner?.kind() !== 'class_declaration' ||
    ancestors[2]?.kind() !== 'source_file' ||
    !owner.children().some((child) => child.kind() === 'class')
  ) {
    return 'test-not-in-top-level-class'
  }
  const bodyStart = owner.text().indexOf('{')
  const header = bodyStart === -1 ? owner.text() : owner.text().slice(0, bodyStart)
  return countMatches(header, DISABLING_TEST_CONTROL) === 0 ? null : 'test-class-disabled'
}

function isRunnableTestNode(node: AstGrepNode): boolean {
  return runnableTestFailure(node) === null
}

function onlyCommentsAndWhitespace(code: string): boolean {
  return /^\s*$/.test(
    code.replace(/\/\/[^\r\n]*\r?\n|\/\*[\s\S]*?\*\//g, ''),
  )
}

function identifiersIn(tests: string[]): Set<string> {
  return new Set(
    tests.flatMap((test) =>
      [...test.matchAll(/`([^`]+)`|\b([A-Za-z_]\w*)\b/g)].map(
        (match) => match[1] ?? match[2]!,
      ),
    ),
  )
}

function existingFileInsertionFailure(
  napi: AstGrepModule,
  after: string,
  insertion: Insertion,
  placements: Insertion[],
  addedTest: AstGrepNode,
  beforeTests: string[],
  patterns: unknown[],
): KotlinFastPathDeclineReason | null {
  if (!nodeIsInside(addedTest, insertion)) return 'new-test-outside-insertion'
  const addedText = addedTest.text()
  const addedAt = insertion.text.indexOf(addedText)
  if (addedAt !== -1) {
    const remainder =
      insertion.text.slice(0, addedAt) +
      insertion.text.slice(addedAt + addedText.length)
    if (onlyCommentsAndWhitespace(remainder)) return null
  }

  const priorIdentifiers = identifiersIn(beforeTests)
  const root = napi.parse('kotlin', after).root()
  const classes = root.findAll({ rule: { kind: 'class_declaration' } })
  // Whether `text` is a whole new test class: null when a class with
  // that text passes, what the first such class lacked, or undefined
  // when no class has that text.
  const asNewTestClass = (text: string): KotlinFastPathDeclineReason | null | undefined => {
    let failure: KotlinFastPathDeclineReason | undefined
    for (const node of classes) {
      if (node.text().trim() !== text) continue
      const name = nodeName(node)
      if (name && priorIdentifiers.has(name)) {
        // The class name would hide that identifier from the existing test.
        failure ??= 'shadows-existing-test-identifier'
        continue
      }
      const tests = patterns.flatMap((pattern) => node.findAll(pattern))
      const functions = node.findAll({ rule: { kind: 'function_declaration' } })
      if (
        tests.length === 1 &&
        tests[0]!.range().start.index === addedTest.range().start.index &&
        tests[0]!.range().end.index === addedTest.range().end.index &&
        isRunnableTestNode(addedTest) &&
        functions.length === 1
      ) {
        return null
      }
      failure ??= 'new-test-class-extra-members'
    }
    return failure
  }
  const chosen = asNewTestClass(insertion.text.trim())
  if (chosen !== undefined) return chosen
  // The same text placed another way can be a whole class: a class added
  // above another ends with the `class ` that follows it, so the first
  // placement starts inside its own header. Only a class that would
  // have passed was turned away by the placement.
  for (const other of placements) {
    const placed = asNewTestClass(other.text.trim())
    if (placed !== undefined) return placed ?? 'new-class-placement-ambiguous'
  }
  return 'insertion-has-other-code'
}

function newTestFileFailure(
  napi: AstGrepModule,
  code: string,
  addedTest: AstGrepNode,
): KotlinFastPathDeclineReason | null {
  const unrunnable = runnableTestFailure(addedTest)
  if (unrunnable) return unrunnable
  const root = napi.parse('kotlin', code).root()
  if (root.findAll({ rule: { kind: 'class_declaration' } }).length !== 1) {
    return 'new-file-not-one-class'
  }
  return root.findAll({ rule: { kind: 'function_declaration' } }).length === 1
    ? null
    : 'new-file-extra-functions'
}

const DISABLING_TEST_CONTROL =
  /@(?:[A-Za-z_]\w*\.)*(?:Ignore|Disabled)\b|\benabled\s*=\s*false\b/g

function countMatches(code: string, pattern: RegExp): number {
  pattern.lastIndex = 0
  return [...code.matchAll(pattern)].length
}

function introducesDisablingControl(before: string, after: string): boolean {
  return (
    countMatches(after, DISABLING_TEST_CONTROL) >
    countMatches(before, DISABLING_TEST_CONTROL)
  )
}

function nodeName(node: AstGrepNode): string | null {
  const names = node
    .children()
    .filter((child) =>
      child.kind() === 'simple_identifier' || child.kind() === 'type_identifier',
    )
  const direct = names.at(-1)?.text()
  if (direct) return direct.replace(/^`|`$/g, '')
  const nested = node.findAll({ rule: { kind: 'simple_identifier' } })[0]
  return nested ? nested.text().replace(/^`|`$/g, '') : null
}

function enclosingScope(node: AstGrepNode): string {
  const container = node
    .ancestors()
    .find((ancestor) =>
      ancestor.kind() === 'class_declaration' ||
      ancestor.kind() === 'object_declaration',
    )
  return container ? (nodeName(container) ?? '<anonymous>') : '<top-level>'
}

function testScopes(
  napi: AstGrepModule,
  code: string,
  patterns: unknown[],
): Set<string> {
  const root = napi.parse('kotlin', code).root()
  const scopes = new Set<string>()
  for (const pattern of patterns) {
    for (const node of root.findAll(pattern)) scopes.add(enclosingScope(node))
  }
  return scopes
}

function containerHeaders(napi: AstGrepModule, code: string): Map<string, string> {
  const root = napi.parse('kotlin', code).root()
  const headers = new Map<string, string>()
  for (const kind of ['class_declaration', 'object_declaration']) {
    for (const node of root.findAll({ rule: { kind } })) {
      const name = nodeName(node)
      if (!name) continue
      const bodyStart = node.text().indexOf('{')
      headers.set(
        name,
        (bodyStart === -1 ? node.text() : node.text().slice(0, bodyStart)).trim(),
      )
    }
  }
  return headers
}

function changesExistingTestContainer(
  napi: AstGrepModule,
  before: string,
  after: string,
  patterns: unknown[],
): boolean {
  const scopes = testScopes(napi, before, patterns)
  const beforeHeaders = containerHeaders(napi, before)
  const afterHeaders = containerHeaders(napi, after)
  for (const scope of scopes) {
    if (scope === '<top-level>') continue
    if (beforeHeaders.get(scope) !== afterHeaders.get(scope)) return true
  }
  return false
}

type Declaration = { name: string; scope: string }

// Syntax whose declarations are local: visible only inside that body,
// so they cannot change what another test's code refers to (#45).
const LOCAL_SCOPE_KINDS = new Set([
  'function_body',
  'lambda_literal',
  'anonymous_initializer',
  'getter',
  'setter',
  'anonymous_function',
])

function isLocalDeclaration(node: AstGrepNode): boolean {
  return node.ancestors().some((ancestor) => LOCAL_SCOPE_KINDS.has(ancestor.kind()))
}

function declarations(napi: AstGrepModule, code: string): Declaration[] {
  const root = napi.parse('kotlin', code).root()
  const found: Declaration[] = []
  for (const kind of [
    'function_declaration',
    'property_declaration',
    'class_declaration',
    'object_declaration',
  ]) {
    for (const node of root.findAll({ rule: { kind } })) {
      if (isLocalDeclaration(node)) continue
      const name = nodeName(node)
      if (name) found.push({ name, scope: enclosingScope(node) })
    }
  }
  for (const node of root.findAll({ rule: { kind: 'import_header' } })) {
    const alias = node.findAll({ rule: { kind: 'type_identifier' } }).at(-1)
    const leaf = node.findAll({ rule: { kind: 'simple_identifier' } }).at(-1)
    const name = (alias ?? leaf)?.text().replace(/^`|`$/g, '')
    if (name) found.push({ name, scope: '<top-level>' })
  }
  return found
}

function introducedDeclarations(
  before: Declaration[],
  after: Declaration[],
): Declaration[] {
  const existing = new Map<string, number>()
  for (const declaration of before) {
    const key = `${declaration.scope}\u0000${declaration.name}`
    existing.set(key, (existing.get(key) ?? 0) + 1)
  }
  return after.filter((declaration) => {
    const key = `${declaration.scope}\u0000${declaration.name}`
    const remaining = existing.get(key) ?? 0
    if (remaining === 0) return true
    existing.set(key, remaining - 1)
    return false
  })
}

function shadowsExistingTestIdentifier(
  napi: AstGrepModule,
  before: string,
  after: string,
  beforeTests: string[],
  patterns: unknown[],
): boolean {
  const identifiers = new Set(
    beforeTests.flatMap((test) =>
      [...test.matchAll(/`([^`]+)`|\b([A-Za-z_]\w*)\b/g)].map(
        (match) => match[1] ?? match[2]!,
      ),
    ),
  )
  const scopes = testScopes(napi, before, patterns)
  return introducedDeclarations(
    declarations(napi, before),
    declarations(napi, after),
  ).some(
    ({ name, scope }) =>
      identifiers.has(name) &&
      (scope === '<top-level>' || scopes.has(scope)),
  )
}

function matchesTestPath(pattern: RegExp, path: string): boolean {
  pattern.lastIndex = 0
  if (pattern !== KOTLIN_TEST_FILE_PATTERN) return pattern.test(path)
  const match = pattern.exec(path)
  if (!match) return false
  const prefix = path.slice(0, match.index)
  return !/(?:^|\/)src\/(?:main|[A-Za-z0-9]+Main)\/(?:java|kotlin)\//.test(
    prefix,
  )
}

/**
 * Why {@link withKotlinFastPath} sent a write it could read to the
 * judge: the first check, in the order it runs them, the write failed.
 * The judge's pass carries `kotlin-fast-path-declined:<reason>`, so a
 * report can count which check turns single-test writes away.
 */
export const KOTLIN_FAST_PATH_DECLINE_REASONS = [
  'not-insert-only',
  'existing-test-changed',
  'no-new-test',
  'several-new-tests',
  'duplicates-existing-test',
  'new-test-outside-insertion',
  'disabling-control-added',
  'test-container-header-changed',
  'shadows-existing-test-identifier',
  'test-not-in-top-level-class',
  'test-class-disabled',
  'new-file-not-one-class',
  'new-file-extra-functions',
  'new-test-class-extra-members',
  'new-class-placement-ambiguous',
  'insertion-has-other-code',
] as const

export type KotlinFastPathDeclineReason = (typeof KOTLIN_FAST_PATH_DECLINE_REASONS)[number]

/** Kind prefix of the note naming a {@link KotlinFastPathDeclineReason}. */
export const KOTLIN_FAST_PATH_DECLINED_NOTE = 'kotlin-fast-path-declined:'

async function delegateDeclined(
  rule: Rule,
  action: Action,
  ctx: RuleContext | undefined,
  reason: KotlinFastPathDeclineReason,
): Promise<RuleResult> {
  const result = await rule(action, ctx)
  // The agent reads a deny's reason, so it stays as the judge wrote it.
  if (result.kind === 'violation') return result
  return {
    ...result,
    notes: [...(result.notes ?? []), { kind: `${KOTLIN_FAST_PATH_DECLINED_NOTE}${reason}` }],
  }
}

async function delegateWithFastPathUnavailable(
  rule: Rule,
  action: Action,
  ctx: RuleContext | undefined,
  detail: string,
): Promise<RuleResult> {
  const result = await rule(action, ctx)
  const diagnostic =
    `Kotlin fast path unavailable (${detail}); delegated to the wrapped rule.`
  if (result.kind === 'violation') {
    return { kind: 'violation', reason: `${result.reason} ${diagnostic}` }
  }
  return {
    ...result,
    reason: result.reason ?? diagnostic,
    notes: [
      ...(result.notes ?? []),
      { kind: 'kotlin-fast-path-unavailable' },
    ],
  }
}

/**
 * Kotlin equivalent of `enforceTdd({ fastPath: true })`, which Probity
 * only implements for TS/JS/Python/C#/Ruby/PHP: wraps a rule so that a
 * `.kt`/`.kts` write adding exactly one new test function passes
 * deterministically — no AI call for the most common write in a TDD
 * loop, adding the next red test. The write must target a Kotlin test
 * source set and add exactly one runnable test function. Existing files
 * must preserve every byte and test function and make one contiguous
 * insertion: the test (plus comments/whitespace), or a separate test
 * class with no additional functions. Brand-new files may include
 * imports and property fixtures but only the one test function.
 * Edits that target production paths, introduce disabling controls,
 * alter an existing test container's header, shadow an identifier used
 * by an existing test, or delete, disable, or weaken tests delegate to
 * the wrapped rule. Everything else (multi-test writes and non-Kotlin
 * files) delegates unchanged. A write the wrapper could read but did
 * not pass gets a `kotlin-fast-path-declined:<reason>` note on the
 * wrapped rule's pass ({@link KOTLIN_FAST_PATH_DECLINE_REASONS}).
 *
 * The parser packages `@ast-grep/napi` and `@ast-grep/lang-kotlin`
 * ship as optional dependencies, so supported npm installs receive
 * them automatically. If a platform cannot install them, or the
 * current file is unavailable, or parsing fails, the wrapper falls
 * through to the wrapped rule — it can only ever skip work, never
 * block.
 *
 * Same trade-off as Probity's own fast-path: a deterministic pass on
 * every single-test addition skips the green→red refactor-readiness
 * check the AI would otherwise perform.
 *
 * @param rule — the TDD rule to wrap. Shipped presets pass their
 *   Kotlin-specialized judge; custom wrappers may supply another rule.
 * @param options.patterns — replaces the default ast-grep test-node
 *   patterns (e.g. to add a Kotest spec pattern).
 * @param options.testFilePattern — limits deterministic passes to test
 *   source paths; defaults to classic and KMP `src/*Test/{java,kotlin}`.
 */
export function withKotlinFastPath(
  rule: Rule,
  options: { patterns?: unknown[]; testFilePattern?: RegExp } = {},
): Rule {
  const patterns = options.patterns ?? KOTLIN_TEST_PATTERNS
  const testFilePattern = options.testFilePattern ?? KOTLIN_TEST_FILE_PATTERN
  const wrapped = async function kotlinFastPath(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (
      action.kind !== 'write' ||
      !/\.kts?$/.test(action.path) ||
      !matchesTestPath(testFilePattern, action.path)
    ) {
      return rule(action, ctx)
    }
    const napi = loadKotlinAstGrep()
    if (!napi) {
      return delegateWithFastPathUnavailable(
        rule,
        action,
        ctx,
        'parser packages could not be loaded',
      )
    }
    const before = await ctx?.readFile?.(action.path)
    if (!before || before.kind === 'unknown') {
      return delegateWithFastPathUnavailable(
        rule,
        action,
        ctx,
        'current file content unavailable',
      )
    }
    const beforeText = before.kind === 'present' ? before.content : ''
    const placements =
      beforeText.length === 0
        ? [
            {
              text: action.content,
              startByte: 0,
              endByte: Buffer.byteLength(action.content, 'utf8'),
            },
          ]
        : insertionPlacements(beforeText, action.content)
    if (placements.length === 0) {
      return delegateDeclined(rule, action, ctx, 'not-insert-only')
    }

    let decline: KotlinFastPathDeclineReason | null
    try {
      const beforeTests = kotlinTestNodes(napi, beforeText, patterns)
      const afterTestNodes = findKotlinTestNodes(napi, action.content, patterns)
      let insertion = placements[0]!
      // Every placement yields the same file, so only the last check in
      // addedTestNode can tell them apart; when no placement holds the
      // new test, each gives the same reason.
      let added: AstGrepNode | KotlinFastPathDeclineReason = 'no-new-test'
      for (const placement of placements) {
        added = addedTestNode(beforeTests, afterTestNodes, placement)
        if (typeof added !== 'string') {
          insertion = placement
          break
        }
      }
      if (typeof added === 'string') {
        decline = added
      } else if (introducesDisablingControl(beforeText, action.content)) {
        decline = 'disabling-control-added'
      } else if (
        changesExistingTestContainer(napi, beforeText, action.content, patterns)
      ) {
        decline = 'test-container-header-changed'
      } else if (
        shadowsExistingTestIdentifier(
          napi,
          beforeText,
          action.content,
          beforeTests,
          patterns,
        )
      ) {
        decline = 'shadows-existing-test-identifier'
      } else {
        decline =
          runnableTestFailure(added) ??
          (beforeText.length === 0
            ? newTestFileFailure(napi, action.content, added)
            : existingFileInsertionFailure(
                napi,
                action.content,
                insertion,
                placements,
                added,
                beforeTests,
                patterns,
              ))
      }
    } catch {
      return delegateWithFastPathUnavailable(
        rule,
        action,
        ctx,
        'parsing failed',
      )
    }
    if (decline === null) {
      return { kind: 'pass', notes: [{ kind: 'fast-path' }] }
    }
    return delegateDeclined(rule, action, ctx, decline)
  }
  // Surface the wrapped rule in engine traces and block reports:
  // a block coming through the wrapper is the inner rule's verdict.
  Object.defineProperty(wrapped, 'name', {
    value: `kotlinFastPath(${rule.name || 'rule'})`,
  })
  return wrapped
}

// Kiro's tool-result envelope reports a command's outcome as JSON
// (`{"exit_status": "exit status: 0", ...}`) instead of the runner's
// own text, so a quiet/`-q` Gradle run with no "BUILD SUCCESSFUL" text
// can still be trusted via exit_status — but only when the Gradle
// invocation is provably the LAST simple command run (a pipe,
// `|| true`, or trailing command reports THAT command's status, not
// Gradle's). Kiro-specific: native Claude, or a caller supplying its
// own successPattern/failurePattern, gets no such allowance.
const KIRO_ZERO_EXIT_STATUS = 'exit status: 0'

/** Parses a Kiro envelope's `exit_status` via `JSON.parse` + a shape
 *  check, never a text regex — malformed/differently-shaped output is
 *  no evidence, never a parsed zero. */
function parseKiroExitStatus(output: string): string | null {
  const trimmed = output.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    const record = parsed as Record<string, unknown>
    const exitStatus = record['exit_status']
    return typeof exitStatus === 'string' &&
      typeof record['stdout'] === 'string' &&
      typeof record['stderr'] === 'string'
      ? exitStatus
      : null
  } catch {
    return null
  }
}

/** True when `output` mentions an `exit_status` field but fails
 *  {@link parseKiroExitStatus}'s canonical-shape check. Distinguishes
 *  "no Kiro evidence" from a broken/non-canonical envelope, which is
 *  red even if it contains banner-like text. */
function isMalformedKiroEnvelope(output: string): boolean {
  const trimmed = output.trim()
  return (
    (trimmed.startsWith('{') || trimmed.startsWith('[')) &&
    trimmed.includes('"exit_status"') &&
    parseKiroExitStatus(output) === null
  )
}

/** True when the LAST top-level simple command is itself a genuine
 *  Gradle verification invocation — not followed by a pipe/`;`/`&&`/
 *  `||`/other command, and not merely mentioning "gradlew" as an
 *  argument (`echo gradlew`). Piped/chained runs still pass via
 *  BUILD SUCCESSFUL; this only gates the exit-status shortcut. */
function gradleInvocationIsFinalCommand(command: string): boolean {
  const segments = splitTopLevelCommands(command)
  let last = ''
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]!.trim().length > 0) {
      last = segments[i]!
      break
    }
  }
  return isGradleVerificationInvocation(last)
}

// Flags consuming the FOLLOWING word as a value (`--flag value`);
// boolean flags like `--no-daemon` take none.
const VALUE_TAKING_FLAGS = new Set([
  '-P', '--project-prop', '-D', '--system-prop', '-I', '--init-script',
  '-c', '--settings-file', '-b', '--build-file', '-p', '--project-dir',
  '-g', '--gradle-user-home', '-x', '--exclude-task', '--args', '--task',
  '--configuration-cache-problems', '--priority', '--max-workers',
  '--console', '--warning-mode',
])
const EXCLUDE_TASK_FLAG = /^(?:-x(?:=?.+)?|--exclude-task(?:=.+)?)$/
const REDIRECT = /^(?:\d*|&)(?:>>?|<<?)/
const REDIRECT_WITH_SEPARATE_TARGET = /^(?:\d*|&)(?:>>?|<<?)$/

/** A Kotlin Multiplatform target's test task (`iosSimulatorArm64Test`,
 *  `macosArm64Test`, `jsNodeTest`, `wasmJsBrowserTest`, `desktopTest`,
 *  issue #94). Compile, link and `…TestBinaries` tasks run nothing and
 *  don't end in `Test`. */
const KMP_TARGET_TEST_TASK =
  /^(?:ios|macos|tvos|watchos|linux|mingw|androidNative|js|wasmJs|wasmWasi|desktop)[A-Za-z0-9]*Test$/

/** An Android Gradle Plugin device-test task (issue #95): connected
 *  devices (`connectedAndroidTest`, `connectedDebugAndroidTest`,
 *  `connectedAndroidDeviceTest`, `connectedCheck`, KMP's
 *  `androidConnectedCheck`) and Gradle Managed Devices
 *  (`atd33AndroidDeviceTest`, `allDevicesAndroidDeviceTest`,
 *  `pixel2api30DebugAndroidTest`). Tasks that only build the test APK
 *  (`assemble…`, `package…`, `compile…`) run nothing. */
const ANDROID_DEVICE_TEST_TASK =
  /^(?:connected[A-Za-z0-9]*(?:Test|Check)|androidConnectedCheck|allDevices[A-Za-z0-9]*(?:Test|Check)|[a-z][A-Za-z0-9]*Android(?:Device)?Test)$/
const ANDROID_BUILD_ONLY_TASK = /^(?:assemble|package|compile|bundle|generate|merge|process|lint|extract|install|uninstall)/

function isVerificationTask(word: string): boolean {
  const task = word.replace(/^:+/, '').split(':').pop() ?? ''
  return (
    task === 'build' ||
    task === 'check' ||
    task === 'test' ||
    task === 'allTests' ||
    task === 'jvmTest' ||
    /^test[A-Za-z0-9]*Test$/.test(task) ||
    KMP_TARGET_TEST_TASK.test(task) ||
    (ANDROID_DEVICE_TEST_TASK.test(task) && !ANDROID_BUILD_ONLY_TASK.test(task))
  )
}

/** Accepts one simple shell command as a genuine Gradle verification
 *  invocation: first word `gradlew`/`./gradlew`/`gradle`; no
 *  `--dry-run` or `-x`/`--exclude-task`; and at least one positional
 *  task (not a flag, flag value, or redirect target) on the allowlist. */
function isGradleVerificationInvocation(simpleCommand: string): boolean {
  const words = simpleCommand.trim().split(/\s+/).filter(Boolean)
  // `ANDROID_SERIAL=emulator-5554 ./gradlew …` and `env VAR=… ./gradlew …`
  // (issue #95): the environment prefix is not the command.
  if (words[0] === 'env') words.shift()
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift()
  if (!/^(?:\.\/|[\w./-]*\/)?gradlew?$/.test(words[0] ?? '')) return false
  if (words.some((word) => word === '--dry-run' || EXCLUDE_TASK_FLAG.test(word))) {
    return false
  }

  let skipNext = false
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!
    if (skipNext) {
      skipNext = false
      continue
    }
    if (REDIRECT.test(word)) {
      skipNext = REDIRECT_WITH_SEPARATE_TARGET.test(word)
      continue
    }
    if (word.startsWith('-')) {
      skipNext = !word.includes('=') && VALUE_TAKING_FLAGS.has(word)
      continue
    }
    if (isVerificationTask(word)) return true
  }
  return false
}

/** Kotlin-default command predicate: true if ANY top-level simple
 *  command is a genuine Gradle verification invocation. */
function isKotlinDefaultGradleCommand(command: string): boolean {
  return splitTopLevelCommands(command).some(isGradleVerificationInvocation)
}

/** Kotlin-default extra-success predicate: trusts a parsed zero exit
 *  status only when the Gradle invocation is the last command run. */
function kotlinDefaultExtraSuccess(command: string, output: string): boolean {
  return (
    gradleInvocationIsFinalCommand(command) &&
    parseKiroExitStatus(output) === KIRO_ZERO_EXIT_STATUS
  )
}

const DEFAULT_SUCCESS_PATTERN = /BUILD SUCCESSFUL/
// A script/dependency-resolution failure can print `FAILURE:` without
// `BUILD FAILED`; a task failure names the task in `Execution failed
// for task ':...'`.
const DEFAULT_FAILURE_PATTERN =
  /FAILED|BUILD FAILED|^FAILURE: |Execution failed for task/m

/** Kotlin-default extra-failure predicate: a parsed non-zero exit
 *  status, or output that looks like an ATTEMPTED but malformed/
 *  non-canonical Kiro envelope, is always red — even alongside a
 *  BUILD SUCCESSFUL banner (which may be echoed/stale text, or a
 *  substring inside broken JSON, not this run's own verdict). */
function kotlinDefaultExtraFailure(output: string): boolean {
  if (isMalformedKiroEnvelope(output)) return true
  const exitStatus = parseKiroExitStatus(output)
  return exitStatus !== null && exitStatus !== KIRO_ZERO_EXIT_STATUS
}

/** Production Kotlin source sets: `src/main/` and `src/<target>Main/` (commonMain, jvmMain, ...). */
export const KOTLIN_PRODUCTION_SOURCE_PATTERN =
  /(?:^|[/\\])src[/\\](?:main|[A-Za-z0-9]+Main)[/\\]/

/**
 * The green-run options the Kotlin commit gate uses (task policy, banners,
 * Kiro exit status), for `withExtractionUnderGreen`. A custom `command`
 * keeps the banners but drops the Gradle-specific predicates, as
 * `requireGreenTestRun` does.
 */
export function kotlinGreenRunOptions(command: RegExp = GRADLE_TEST_COMMAND): GreenRunOptions {
  const isDefault = command === GRADLE_TEST_COMMAND
  return {
    command,
    commandPredicate: isDefault ? isKotlinDefaultGradleCommand : undefined,
    successPattern: DEFAULT_SUCCESS_PATTERN,
    extraSuccessPredicate: isDefault ? kotlinDefaultExtraSuccess : undefined,
    failurePattern: DEFAULT_FAILURE_PATTERN,
    extraFailurePredicate: isDefault
      ? (_command, output) => kotlinDefaultExtraFailure(output)
      : undefined,
  }
}

// K2: `Unresolved reference 'Name'.`; K1: `Unresolved reference: Name`.
const UNRESOLVED_REFERENCE = /\bUnresolved reference(?::\s*|\s+')([A-Za-z_][A-Za-z0-9_]*)/g

/** One simple shell command that runs Gradle, whatever its tasks. */
function isGradleInvocation(simpleCommand: string): boolean {
  const words = simpleCommand.trim().split(/\s+/).filter(Boolean)
  if (words[0] === 'env') words.shift()
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift()
  return /^(?:\.\/|[\w./-]*\/)?gradlew?$/.test(words[0] ?? '')
}

/**
 * The names a Gradle run's Kotlin compiler reported unresolved, for
 * `withExtractionUnderGreen` (issue #226): a new file declaring one of
 * them is scaffolding for that compile red, not a move. Any Gradle
 * invocation counts, compile-only tasks included; other commands (an
 * `echo` quoting a compiler message) report nothing.
 */
export function kotlinUnresolvedReferences(command: string, output: string): string[] {
  if (!splitTopLevelCommands(command).some(isGradleInvocation)) return []
  return [...new Set([...output.matchAll(UNRESOLVED_REFERENCE)].map((match) => match[1]!))]
}

const DEFAULT_GRADLE_GREEN_REASON =
  'Accepted Gradle verification tasks: test/test...Test, build, or check ' +
  '(including module-qualified tasks, allTests/jvmTest and Kotlin ' +
  'Multiplatform target test tasks such as iosSimulatorArm64Test, and ' +
  'Android device tests such as connectedAndroidTest; not --dry-run ' +
  'or -x/--exclude-task). Under Kiro, a quiet run with no BUILD ' +
  'SUCCESSFUL text is accepted only when the tool result is the canonical ' +
  '{"exit_status": "exit status: 0", ...} envelope (a zero exit_status) ' +
  'AND the Gradle invocation is the LAST command run (no trailing pipe, ' +
  '`; next-command`, or `|| fallback`) — those still need the BUILD ' +
  'SUCCESSFUL banner itself.'

/**
 * Gradle/Kiro-defaulted wrapper over `requireGreenTestRun` in
 * `gates.ts` (see that export for the full option contract). The
 * Kotlin defaults (command predicate, Kiro extra success/failure
 * signal, default reason) apply ONLY when `options.command` is
 * referentially the exported {@link GRADLE_TEST_COMMAND}; any other
 * RegExp (a custom pattern, or a preset's own constant such as
 * Swift's `XCODEBUILD_TEST_COMMAND`) falls through to the
 * language-neutral behavior with the caller's own patterns/reason and
 * no default appended. The Kiro exit-status extra-success/failure
 * predicates apply only when the caller omits BOTH `successPattern`
 * and `failurePattern` — supplying either fully suppresses the Kiro
 * allowance, so a caller replacing the evidence contract gets exactly
 * what they specified, nothing more.
 */
export function requireGreenTestRun(options: {
  command: RegExp
  successPattern?: RegExp
  failurePattern?: RegExp
  enforceForPaths?: RegExp
  listCommitFiles?: (command: string, cwd: string) => string[]
  reason?: string
}): Rule {
  const isDefaultGradleCommand = options.command === GRADLE_TEST_COMMAND
  const allowKiroExtras =
    isDefaultGradleCommand && !options.successPattern && !options.failurePattern
  return requireGreenTestRunGeneric({
    command: options.command,
    commandPredicate: isDefaultGradleCommand
      ? isKotlinDefaultGradleCommand
      : undefined,
    successPattern: options.successPattern ?? DEFAULT_SUCCESS_PATTERN,
    extraSuccessPredicate: allowKiroExtras ? kotlinDefaultExtraSuccess : undefined,
    failurePattern: options.failurePattern ?? DEFAULT_FAILURE_PATTERN,
    extraFailurePredicate: allowKiroExtras
      ? (_command, output) => kotlinDefaultExtraFailure(output)
      : undefined,
    enforceForPaths: options.enforceForPaths,
    listCommitFiles: options.listCommitFiles,
    reason: isDefaultGradleCommand
      ? options.reason ?? DEFAULT_GRADLE_GREEN_REASON
      : options.reason,
  })
}

/** Complete single-line telemetry calls — the only additions the
 *  telemetry fast-path recognizes. Multi-line event calls fall
 *  through to the wrapped rule (conservative by design). */
const TELEMETRY_LINE_PATTERNS: RegExp[] = [
  /^[\w.]*logger\.event\(.*\)[,;]?$/i,
  /^breadcrumbs\.(?:action|outcome)\(.*\)[,;]?$/,
]

/**
 * Deterministic fast-path for the write the observability rules
 * encourage: adding telemetry to existing code. A `.kt`/`.kts` write
 * whose entire delta is ADDED lines, every one a complete single-line
 * telemetry call (`logger.event(...)`, `breadcrumbs.action/outcome`),
 * passes without consulting the wrapped rule — no AI call, and no
 * "over-implementation" friction from a TDD gate for instrumentation
 * the adapter-observability rule demands anyway. Anything else — a
 * removed/changed line, a multi-line event call, any non-telemetry
 * addition — falls through unchanged.
 *
 * Wrap it around both sides of the tension: the TDD rule (so
 * telemetry additions aren't judged as unasserted behavior) and
 * `enforceAdapterObservability` (a telemetry-only addition trivially
 * satisfies it).
 */
export function withTelemetryFastPath(
  rule: Rule,
  options: { patterns?: RegExp[]; filePattern?: RegExp } = {},
): Rule {
  const patterns = options.patterns ?? TELEMETRY_LINE_PATTERNS
  // The extension guard is a parameter: a config passing Swift (or
  // any non-Kotlin) telemetry patterns MUST also pass the matching
  // filePattern, or the fast path silently never fires and every
  // source write costs a model call (found live on an iOS trial).
  const filePattern = options.filePattern ?? /\.kts?$/
  const wrapped = async function telemetryFastPath(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write' || !filePattern.test(action.path)) {
      return rule(action, ctx)
    }
    const before = await ctx?.readFile?.(action.path)
    if (!before || before.kind !== 'present') return rule(action, ctx)
    const trim = (text: string) =>
      text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
    const beforeLines = trim(before.content)
    const afterLines = trim(action.content)
    const beforeSet = new Set(beforeLines)
    const afterSet = new Set(afterLines)
    const removed = beforeLines.filter((line) => !afterSet.has(line))
    const added = afterLines.filter((line) => !beforeSet.has(line))
    if (removed.length > 0 || added.length === 0) return rule(action, ctx)
    const allTelemetry = added.every((line) =>
      patterns.some((pattern) => pattern.test(line)),
    )
    if (!allTelemetry) return rule(action, ctx)
    return { kind: 'pass', notes: [{ kind: 'fast-path' }] }
  }
  Object.defineProperty(wrapped, 'name', {
    value: `telemetryFastPath(${rule.name || 'rule'})`,
  })
  return wrapped
}

/** Whether the wrapped judge has nothing to decide about this write. */
function needsNoJudge(facts: KotlinEditFacts, judgeImportChanges: boolean): boolean {
  // A marker turns a deliberate break or a born-green test on or off;
  // its round-trip wrappers and the judge must see that.
  if (facts.probityMarkersChanged) return false
  if (facts.unchanged) return true
  if (facts.importsUnchanged) return facts.codeUnchanged
  return !judgeImportChanges && facts.importChangeIsInert && facts.codeOutsideImportsUnchanged
}

/**
 * Deterministic pass for a Kotlin write that cannot add behaviour,
 * decided on the whole file before and after with the Kotlin parser
 * ({@link kotlinEditFacts}): a write that leaves the file as it is,
 * changes only comments or whitespace, or changes only imports that no
 * code in the file can refer to. Deletions are judged: removing a line
 * can regroup the code that is left. It passes with a `mechanical-edit`
 * note and no judge call. Anything else, a new file, an unreadable or
 * oversized one, source the parser can't read cleanly, or an error in
 * the check itself, goes to the wrapped rule.
 *
 * Wrap it inside the characterization and mutation-probe wrappers:
 * they read their markers first, and this pass leaves any write that
 * touches a `probity:` marker to them and the judge.
 *
 * The presets also put it in front of the thin-driving-adapter,
 * adapter-observability and ports-boundary judges. The boundary judge
 * decides on imports, so it passes `judgeImportChanges: true`: any
 * import added, removed or reordered then goes to the judge; spacing
 * inside a directive, or a comment after one, is not a change.
 */
export function withMechanicalEditFastPath(
  rule: Rule,
  options: { judgeImportChanges?: boolean } = {},
): Rule {
  const judgeImportChanges = options.judgeImportChanges ?? false
  const wrapped = async function mechanicalEditFastPath(
    action: Action,
    ctx?: RuleContext,
  ): Promise<RuleResult> {
    if (action.kind !== 'write' || !/\.kts?$/.test(action.path)) {
      return rule(action, ctx)
    }
    let skip = false
    try {
      const before = await ctx?.readFile?.(action.path)
      if (before?.kind === 'present') {
        const facts = kotlinEditFacts(before.content, action.content)
        skip = facts !== null && needsNoJudge(facts, judgeImportChanges)
      }
    } catch {
      // Fail closed: a check that breaks must never pass a write.
      skip = false
    }
    if (skip) return { kind: 'pass', notes: [{ kind: 'mechanical-edit' }] }
    return rule(action, ctx)
  }
  Object.defineProperty(wrapped, 'name', {
    value: `mechanicalEditFastPath(${rule.name || 'rule'})`,
  })
  return wrapped
}

// The mutation-probe, inverse-scenario and characterization rules are
// language-neutral and live in round-trips.ts; re-exported here so the
// `@jjchill/probity-rules/rules/kotlin` import path keeps working.
export {
  CHARACTERIZATION_MARKER,
  enforceCharacterizationResolution,
  enforceProbeReversion,
  MUTATION_PROBE_MARKER,
  withCharacterizationTest,
  withInverseScenarioGuidance,
  withMutationProbe,
} from './round-trips.js'

/**
 * Kotlin/Android addendum for `enforcePortsBoundary` — pass as
 * `enforcePortsBoundary({ instructions: (d) => d + KOTLIN_BOUNDARY_ADDENDUM })`
 * and extend the "Project layout" section with your module/package
 * conventions.
 */
export const KOTLIN_BOUNDARY_ADDENDUM = `

### Kotlin/Android specifics

  - Ambient OS access in core code is a violation: \`Instant.now()\`
    and friends, \`System.currentTimeMillis()\`, \`Date()\`,
    \`UUID.randomUUID()\`, \`Random()\`, \`System.getenv\` — clock,
    randomness, and environment are ports.
  - Vendor/infrastructure packages (AWS SDK, Amplify, Apollo,
    Firebase, OkHttp, Retrofit, Room, WorkManager, JDBC) belong in
    adapter modules only. In core code, their types in signatures are
    leaked boundaries.
  - Dagger/DI modules, \`@Component\` definitions, and \`…di\` packages
    are composition roots: they import both core and adapters by
    design — always allowed.
  - In tests, \`mockStatic\`/\`mockkStatic\`/\`mockkObject\`/
    \`mockkConstructor\`/PowerMock are always violations. A
    mockito-kotlin \`mock<T>()\` where T is a port interface is an
    acceptable seam (though a shared fake is preferred); \`mock<T>()\`
    of a concrete internal class is a violation — the substitute
    belongs at a port.
  - Robolectric in a test signals Android-framework coupling; that is
    an adapter concern, fine in adapter/UI tests, a smell in tests of
    core logic.
  - A port need not be an interface. A function-typed constructor
    parameter injected at the composition root (e.g.
    \`nowEpochMillis: () -> Long\`, \`randomIv: () -> ByteArray\`) is a
    valid seam — but a default value that calls the real OS
    (\`= { System.currentTimeMillis() }\`) inside core/common code
    defeats it; real defaults belong in platform adapters or DI
    wiring.
  - Kotlin Multiplatform: \`commonMain\` core code is the inside of
    the hexagon; \`expect\`/\`actual\` pairs and per-platform source
    sets (\`androidMain\`, \`iosMain\`, \`desktopMain\`) implementing a
    common declaration are adapters and may touch platform APIs.`

// ── Thin driving adapters (issue #76) ────────────────────────────────

const KOTLIN_DECLARATION =
  /^([ \t]*)((?:(?:public|protected|private|internal|open|final|abstract|sealed|data|enum|value|inline|suspend|override|operator|infix|tailrec|external|const|lateinit|annotation|expect|actual|inner)\s+)*)(fun|val|var|class|interface|object|typealias)\s+(?:<[^>\n]*>\s+)?(?:([\w.<>?, ]+?)\.)?([A-Za-z_]\w*)/gm
const HIDDEN_MODIFIER = /\b(?:private|internal|protected|override)\b/

/**
 * Names a Kotlin file exposes to other modules: non-private,
 * non-internal `fun`s at any depth (extension functions as
 * `Receiver.name`), and top-level types, objects, typealiases and
 * `val`/`var`s. Overrides are skipped (they name the supertype's
 * member, not a new one).
 */
export function kotlinExportedNames(content: string): string[] {
  const names = new Set<string>()
  for (const match of content.matchAll(KOTLIN_DECLARATION)) {
    const [, indent = '', modifiers = '', kind, receiver, name] = match
    if (!name || name === 'interface' || HIDDEN_MODIFIER.test(modifiers)) continue
    // Indented properties are members or locals (alike to a regex);
    // indented types are mostly sealed-outcome cases, noise beside the
    // functions a copy would duplicate.
    if (kind !== 'fun' && indent.length > 0) continue
    names.add(kind === 'fun' && receiver ? `${receiver.replace(/<.*>/, '')}.${name}` : name)
  }
  return [...names]
}

/** Kotlin exports, for `enforceThinDrivingAdapter`'s `coreExports`. */
export const KOTLIN_EXPORTS: ExportLanguage = {
  sourceFile: /\.kt$/,
  testFile: KOTLIN_TEST_SOURCE_PATTERN,
  exportedNames: kotlinExportedNames,
}

// Generated members that say nothing about the domain: constructors,
// data-class and enum boilerplate, synthetic default-argument bridges.
const API_DUMP_NOISE =
  /^(?:<init>|component\d+|copy|equals|hashCode|toString|values|valueOf|entries|getEntries|INSTANCE|Companion|\$VALUES)$|\$/

function simpleName(qualified: string): string {
  return qualified.replace(/<.*>/, '').split(/[/.]/).pop()!.replace(/\$/g, '.')
}

/**
 * Public API, one `Owner: name, name` line per class, from a
 * binary-compatibility-validator dump: a JVM `.api` file
 * (`public final class com/x/Permissions {` with `fun canApprove (…)Z`
 * members) or a Kotlin/Native `.klib.api` file (`final class
 * com.x/Permissions {`, top-level `final fun (com.x/Viewer).com.x/canApprove()`).
 * JVM getters become property names; setters and generated members
 * are dropped. Top-level declarations are grouped under `(top level)`
 * (`…Kt` facade classes in a JVM dump).
 */
export function readKotlinApiDump(content: string): string[] {
  const owners = new Map<string, Set<string>>()
  const add = (owner: string, name: string) => {
    if (API_DUMP_NOISE.test(name)) return
    if (!owners.has(owner)) owners.set(owner, new Set())
    owners.get(owner)!.add(name)
  }
  const klib = content.startsWith('// Klib ABI Dump')
  let owner = '(top level)'
  for (const raw of content.split('\n')) {
    const line = klib ? raw.replace(/ \/\/ .*$/, '') : raw
    if (/^\s*(?:\/\/|$)/.test(line)) continue
    const indented = /^\s/.test(line)
    const type = line.match(
      klib
        ? /^(?:[a-z]+ )*(?:class|interface|object)\s+(?:<.*?>\s+)?([\w.$/]+)/
        : /^(?:public|protected) (?:[a-z]+ )*(?:class|interface)\s+([\w$/]+)/,
    )
    if (type && !indented) {
      const name = simpleName(type[1]!)
      owner = /Kt$/.test(name) && !klib ? '(top level)' : name
      continue
    }
    if (/^}/.test(line)) {
      owner = '(top level)'
      continue
    }
    if (klib) {
      const entry = line.match(/^\s+enum entry (\w+)/)
      if (entry) {
        add(owner, entry[1]!)
        continue
      }
      const member = line.match(
        /^\s*(?:[a-z]+ )*(fun|val|var)\s+(?:<.*?>\s+)?(?:\(([^)]*)\)\.)?(?:[\w.]*\/)?([\w$<>-]+)/,
      )
      if (!member || member[3]!.startsWith('<')) continue
      const where = indented ? owner : '(top level)'
      add(where, member[2] ? `${simpleName(member[2])}.${member[3]}` : member[3]!)
      continue
    }
    const field = line.match(/^\s+public (?:[a-z]+ )*field (\w+) /)
    if (field) {
      add(owner, field[1]!)
      continue
    }
    const fun = line.match(/^\s+(?:public|protected) (?:[a-z]+ )*fun ([\w$<>]+) \(/)
    if (!fun) continue
    const name = fun[1]!
    if (/^set[A-Z]/.test(name)) continue
    add(owner, /^get[A-Z]/.test(name) ? name[3]!.toLowerCase() + name.slice(4) : name)
  }
  return [...owners].map(([name, members]) => `${name}: ${[...members].join(', ')}`)
}

/** binary-compatibility-validator dumps: `*.api`, including `*.klib.api`. */
export const KOTLIN_API_DUMP: ApiDumpFormat = {
  file: /\.api$/,
  read: readKotlinApiDump,
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Kotlin forms of a domain discriminant check, one pattern per field:
 * comparison to a string literal or to an enum entry / object
 * (`role == Role.SUPER_USER`, `Role.SUPER_USER != viewer.role`), a
 * `when (viewer.role)` subject, and an `is`/`!is` type check
 * (`status is Status.Draft`). For `forbidNewDomainDiscriminantChecks`'
 * `patternsFor`.
 */
export function kotlinDomainDiscriminantPatterns(
  discriminants: readonly string[],
): NamedPattern[] {
  return discriminants.map((name) => {
    const field = escapeRegExp(name)
    const subject = String.raw`[\w.?!]*\b${field}\b`
    const value = String.raw`(?:[A-Z]\w*\.)+[A-Za-z_]\w*`
    return {
      label: `${name} compared to a domain value`,
      pattern: new RegExp(
        [
          String.raw`\b${field}\s*[!=]==?\s*(?:"|${value})`,
          String.raw`(?:"[^"\n]*"|${value})\s*[!=]==?\s*${subject}`,
          String.raw`\bwhen\s*\(\s*${subject}\s*\)`,
          String.raw`\b${field}\s+!?is\s+[A-Z]`,
        ].join('|'),
        'g',
      ),
    }
  })
}

/**
 * Kotlin addendum for `enforceThinDrivingAdapter`: what thin means for
 * a CLI command and a Compose screen. Pass as
 * `instructions: (defaults) => defaults + KOTLIN_DRIVING_ADAPTER_ADDENDUM`.
 */
export const KOTLIN_DRIVING_ADAPTER_ADDENDUM = `

### Kotlin specifics: CLI commands and Compose screens

  - A CLI command (a Clikt \`CliktCommand\`, picocli, kotlinx-cli) is a
    driving adapter. Always allowed: declaring options and arguments,
    help text, finding the selected configuration or session, calling
    one use case, and mapping its outcome to output. Mapping is
    translation even with many branches: an exhaustive \`when\` over
    the use case's sealed outcome type that turns each case into an
    exit code, an error code, a message, a hint or JSON is one branch
    per outcome the core already decided. A precondition the command
    itself needs (no configuration selected → a usage error) is
    translation too.
  - Block a command that decides something its use case's outcome
    doesn't already say: branching on domain state or a role to choose
    what happens, retrying or falling back, or calling several use
    cases where one's result decides whether or how the next runs.
    Reading one more value only to display it beside the result (e.g.
    whether the account is signed in after registering) is not
    coordination.
  - Composables: \`remember { mutableStateOf(…) }\`, \`rememberSaveable\`,
    \`collectAsState()\`/\`collectAsStateWithLifecycle()\`, a
    \`LaunchedEffect\` that forwards one intent, navigation callbacks,
    modifiers, theming and \`@Preview\` functions are view state or
    wiring — always allowed. Sending one intent to a ViewModel, or
    calling one use case per user action, is the intended pattern.
  - Composition roots — Koin modules, a \`Composition\` that builds the
    client, DI wiring — are always allowed.`
