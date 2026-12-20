// Coverage for the preset-options work (issues #18, #19, #21):
//   - the JS preset's opt-in spec-to-test parity wiring (off by
//     default, on when `specsDir` is set)
//   - the KMP preset's options object superseding its old
//     `{ driverScopes, defaultScopes }` second parameter, while old
//     callers keep working unchanged
//   - `excludeGlobs` keeping spikes/build output out of every
//     files-scoped block across the KMP, Kotlin, and JS presets
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import test from 'node:test'

import type { Rule, RuleBlock, RuleContext, RuleEntry } from '@nizos/probity'

import { jsRuleEntries } from '../presets/js.ts'
import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import { anchorGlob, buildMatcher, isRuleBlock } from './scoping.ts'

function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'preset-options-test-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

/** Finds a rule by its function name anywhere in a rule-entry list —
 *  as a flat rule, or inside a `{ files, rules }` block. */
function findRule(
  entries: readonly RuleEntry[],
  name: string,
): { block?: RuleBlock; rule: Rule } | undefined {
  for (const entry of entries) {
    if (!isRuleBlock(entry)) {
      if (entry.name === name) return { rule: entry }
      continue
    }
    const rule = entry.rules?.find((r) => r.name === name)
    if (rule) return { block: entry, rule }
  }
  return undefined
}

function findBlockContaining(entries: readonly RuleEntry[], name: string): RuleBlock | undefined {
  return findRule(entries, name)?.block
}

const noopCtx: RuleContext = {
  readFile: async () => ({ kind: 'absent' }),
}

// ── Issue #18: JS preset parity is opt-in, off by default ──────────

test('jsRuleEntries wires no spec-to-test parity rules by default', () => {
  const entries = jsRuleEntries()
  for (const name of [
    'requireSpecBackedAcceptanceTest',
    'surfaceScenarioLinkBreakage',
    'enforceSpecTestParity',
    'surfaceGlossaryTermBreakage',
  ]) {
    assert.equal(findRule(entries, name), undefined, `${name} should not be wired by default`)
  }
})

test('jsRuleEntries wires spec-to-test parity once specsDir is set', () => {
  const dir = workspace({
    'docs/specs/checkout.feature.md': '## Scenario: Existing scenario\nGiven a\nThen b\n',
  })
  try {
    const entries = jsRuleEntries({ specsDir: join(dir, 'docs/specs') })
    assert.ok(findRule(entries, 'requireSpecBackedAcceptanceTest'), 'requireSpecBackedAcceptanceTest wired')
    assert.ok(findRule(entries, 'surfaceScenarioLinkBreakage'), 'surfaceScenarioLinkBreakage wired')
    assert.ok(findRule(entries, 'enforceSpecTestParity'), 'enforceSpecTestParity wired')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('jsRuleEntries blocks a new it() with no Covers tag once specsDir is set', async () => {
  const dir = workspace({
    'docs/specs/checkout.feature.md': '## Scenario: Existing scenario\nGiven a\nThen b\n',
  })
  try {
    const entries = jsRuleEntries({ specsDir: join(dir, 'docs/specs') })
    const found = findRule(entries, 'requireSpecBackedAcceptanceTest')
    assert.ok(found, 'requireSpecBackedAcceptanceTest should be wired')
    const action = {
      kind: 'write' as const,
      path: join(dir, 'acceptance/checkout.test.ts'),
      content: "it('does the thing', () => {})\n",
    }
    const result = await found.rule(action, noopCtx)
    assert.equal(result.kind, 'violation')
    assert.match((result as { reason: string }).reason, /Covers:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('jsRuleEntries passes a new it() carrying a resolving Covers tag', async () => {
  const dir = workspace({
    'docs/specs/checkout.feature.md': '## Scenario: Existing scenario\nGiven a\nThen b\n',
  })
  try {
    const entries = jsRuleEntries({ specsDir: join(dir, 'docs/specs') })
    const found = findRule(entries, 'requireSpecBackedAcceptanceTest')
    assert.ok(found)
    const action = {
      kind: 'write' as const,
      path: join(dir, 'acceptance/checkout.test.ts'),
      content:
        "// Covers: checkout.feature.md :: Scenario: Existing scenario\nit('does the thing', () => {})\n",
    }
    const result = await found.rule(action, noopCtx)
    assert.equal(result.kind, 'pass')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Issue #19: KmpPresetOptions supersedes the old parity param ────

test('kmpRuleEntries: old { driverScopes } callers keep working unchanged', () => {
  const entries = kmpRuleEntries('/repo', {
    driverScopes: [{ name: 'system', filePattern: /acceptance[/\\]system[/\\]/ }],
  })
  assert.ok(Array.isArray(entries) && entries.length > 0)
  assert.ok(findRule(entries, 'enforceSpecTestParity'), 'enforceSpecTestParity still wired')
})

test('kmpRuleEntries: specsDir option overrides where scenarios/covers are scanned', async () => {
  const dir = workspace({
    'custom-specs/checkout.feature.md': '## Scenario: Custom-dir scenario\nGiven a\nThen b\n',
  })
  try {
    const entries = kmpRuleEntries(dir, { specsDir: join(dir, 'custom-specs') })
    const found = findRule(entries, 'requireSpecBackedAcceptanceTest')
    assert.ok(found)
    const blocked = await found.rule(
      {
        kind: 'write',
        path: join(dir, 'acceptance/CheckoutSpec.kt'),
        content: '@Test fun testThing() {}\n',
      },
      noopCtx,
    )
    assert.equal(blocked.kind, 'violation', 'default docs/specs is not scanned once specsDir is overridden')

    const allowed = await found.rule(
      {
        kind: 'write',
        path: join(dir, 'acceptance/CheckoutSpec.kt'),
        content:
          '// Covers: checkout.feature.md :: Scenario: Custom-dir scenario\n@Test fun testThing() {}\n',
      },
      noopCtx,
    )
    assert.equal(allowed.kind, 'pass', 'custom specsDir is scanned for existing scenarios')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('kmpRuleEntries: acceptanceTestGlobs option overrides which files carry the write-time gate', () => {
  const defaultEntries = kmpRuleEntries('/repo')
  const defaultBlock = findBlockContaining(defaultEntries, 'requireSpecBackedAcceptanceTest')
  assert.ok(defaultBlock?.files)
  assert.ok(buildMatcher(defaultBlock!.files!.map((g) => anchorGlob(g, '/repo')))('/repo/acceptance/FooSpec.kt'))

  const customEntries = kmpRuleEntries('/repo', {
    acceptanceTestGlobs: ['**/acceptanceTests/**/*Spec.kt'],
  })
  const customBlock = findBlockContaining(customEntries, 'requireSpecBackedAcceptanceTest')
  assert.ok(customBlock?.files)
  const matches = buildMatcher(customBlock!.files!.map((g) => anchorGlob(g, '/repo')))
  assert.ok(matches('/repo/acceptanceTests/FooSpec.kt'), 'custom glob matches the new layout')
  assert.equal(matches('/repo/acceptance/FooSpec.kt'), false, 'old default layout no longer matches')
})

test('kmpRuleEntries: glossaryPath option overrides which file the glossary-drift gate scopes to', () => {
  const defaultEntries = kmpRuleEntries('/repo')
  const defaultBlock = findBlockContaining(defaultEntries, 'surfaceGlossaryTermBreakage')
  assert.ok(defaultBlock?.files)
  assert.ok(
    buildMatcher(defaultBlock!.files!.map((g) => anchorGlob(g, '/repo')))('/repo/docs/GLOSSARY.md'),
  )

  const customEntries = kmpRuleEntries('/repo', {
    glossaryPath: '/repo/reference/TERMS.md',
  })
  const customBlock = findBlockContaining(customEntries, 'surfaceGlossaryTermBreakage')
  assert.ok(customBlock?.files)
  const matches = buildMatcher(customBlock!.files!.map((g) => anchorGlob(g, '/repo')))
  assert.ok(matches('/repo/reference/TERMS.md'), 'custom glossary path is scoped in')
  assert.equal(matches('/repo/docs/GLOSSARY.md'), false, 'old default path is no longer scoped in')
})

// ── Issue #21: excludeGlobs keeps spikes/build out of scope ─────────

const spikeWrite = {
  kind: 'write' as const,
  path: '/repo/spikes/prototype/src/main/kotlin/Foo.kt',
  content: 'class Foo',
}

function findKotlinTddBlock(entries: readonly RuleEntry[]): RuleBlock | undefined {
  return entries.find(
    (entry): entry is RuleBlock =>
      isRuleBlock(entry) &&
      !!entry.rules?.some((rule) => rule.name.includes('kotlinFastPath(enforceTdd)')),
  )
}

function tddBlockMatches(entries: readonly RuleEntry[], root: string, path: string): boolean {
  const block = findKotlinTddBlock(entries)
  assert.ok(block?.files, 'TDD block should exist')
  return buildMatcher(block!.files!.map((g) => anchorGlob(g, root)))(path)
}

test('kmpRuleEntries: a spikes/ write is excluded from the TDD block by default', () => {
  const entries = kmpRuleEntries('/repo')
  assert.equal(tddBlockMatches(entries, '/repo', spikeWrite.path), false)
})

test('kmpRuleEntries: excludeGlobs: [] re-includes spikes/ in the TDD block', () => {
  const entries = kmpRuleEntries('/repo', { excludeGlobs: [] })
  assert.equal(tddBlockMatches(entries, '/repo', spikeWrite.path), true)
})

test('kotlinRuleEntries: a spikes/ write is excluded from the TDD block by default, included with excludeGlobs: []', () => {
  const defaultEntries = kotlinRuleEntries('/repo')
  assert.equal(tddBlockMatches(defaultEntries, '/repo', spikeWrite.path), false)
  const openEntries = kotlinRuleEntries('/repo', { excludeGlobs: [] })
  assert.equal(tddBlockMatches(openEntries, '/repo', spikeWrite.path), true)
})

// ── Issue #94: harnessGlobs, test infrastructure outside the TDD gate ──

function blocksMatching(entries: readonly RuleEntry[], root: string, path: string): RuleBlock[] {
  return entries.filter(
    (entry): entry is RuleBlock =>
      isRuleBlock(entry) && !!entry.files && buildMatcher(entry.files.map((g) => anchorGlob(g, root)))(path),
  )
}

for (const [label, build, harnessCheck, harnessAdapter] of [
  [
    'kmpRuleEntries',
    (options = {}) => kmpRuleEntries('/repo', options),
    '/repo/harness/ios/framework/src/iosMain/kotlin/harness/HarnessChecks.kt',
    '/repo/harness/ios/framework/src/iosMain/kotlin/harness/adapter/Probe.kt',
  ],
  [
    'kotlinRuleEntries',
    (options = {}) => kotlinRuleEntries('/repo', options),
    '/repo/harness/src/main/kotlin/harness/HarnessChecks.kt',
    '/repo/harness/src/main/kotlin/harness/adapter/Probe.kt',
  ],
] as const) {
  test(`${label}: harnessGlobs takes a path out of the TDD block and nothing else`, () => {
    const before = build()
    assert.equal(tddBlockMatches(before, '/repo', harnessCheck), true, 'in the TDD block by default')
    const after = build({ harnessGlobs: ['harness/**'] })
    assert.equal(tddBlockMatches(after, '/repo', harnessCheck), false)
    const others = (entries: readonly RuleEntry[]) =>
      blocksMatching(entries, '/repo', harnessAdapter).filter((block) => block !== findKotlinTddBlock(entries)).length
    assert.equal(others(after), others(before), 'every other block still covers harness code')
    assert.ok(others(after) > 0)
  })
}

test('jsRuleEntries: a build/ write is excluded from the TDD block by default, included with excludeGlobs: []', () => {
  const buildWrite = '/repo/src/build/index.js'
  const defaultEntries = jsRuleEntries()
  const defaultBlock = findRule(defaultEntries, 'enforceTdd')?.block
  assert.ok(defaultBlock?.files, 'TDD block should exist in JS preset')
  assert.equal(
    buildMatcher(defaultBlock!.files!.map((g) => anchorGlob(g, '/repo')))(buildWrite),
    false,
  )
  const openEntries = jsRuleEntries({ excludeGlobs: [] })
  const openBlock = findRule(openEntries, 'enforceTdd')?.block
  assert.ok(openBlock?.files)
  assert.equal(
    buildMatcher(openBlock!.files!.map((g) => anchorGlob(g, '/repo')))(buildWrite),
    true,
  )
})

// An empty glob option must leave no block behind: with the exclusions
// appended, Probity reads negations alone as `**` minus them (every file),
// and its loader turns an empty list into `[undefined]`, which throws on
// every write (#354).
const NO_CORE = [
  ['jsRuleEntries', () => jsRuleEntries({ coreGlobs: [] as never, specGlobs: [] as never }), ['forbidNewAmbientEffects', 'enforcePortsBoundary', 'enforceAcceptanceLanguage']],
  ['jsRuleEntries with excludeGlobs: []', () => jsRuleEntries({ coreGlobs: [] as never, excludeGlobs: [] }), ['forbidNewAmbientEffects', 'enforcePortsBoundary']],
  ['kotlinRuleEntries', () => kotlinRuleEntries('/repo', { coreGlobs: [] as never }), ['forbidNewAmbientEffects']],
  ['kmpRuleEntries', () => kmpRuleEntries('/repo', { coreGlobs: [] as never }), ['forbidNewAmbientEffects']],
] as const

for (const [preset, build, names] of NO_CORE) {
  test(`${preset}: an empty glob option leaves no block for its rules`, () => {
    const entries = build()
    for (const name of names) {
      assert.equal(findBlockContaining(entries, name), undefined, `${name} should be off`)
    }
    for (const entry of entries) {
      if (isRuleBlock(entry)) assert.ok(entry.files?.some((g) => !g.startsWith('!')), 'every block keeps an include glob')
    }
  })
}

test('jsRuleEntries: commitEnforceForPaths lets a commit of other files through without a test run', async () => {
  const gate = findRule(jsRuleEntries({ commitEnforceForPaths: /^src\// }), 'requireGreenTestRun')?.rule
  assert.ok(gate, 'the JS preset should have a commit gate')
  const ctx: RuleContext = { ...noopCtx, history: async () => [] }
  // The gate reads repo-relative paths from the session's git tree.
  const repo = workspace({ 'notes/x.md': '# x\n', 'src/x.js': 'export {}\n' })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  const before = process.cwd()
  process.chdir(repo)
  try {
    const docs = await gate!({ kind: 'command', command: 'git add notes/x.md && git commit -m x' }, ctx)
    assert.equal(docs.kind, 'pass')
    const code = await gate!({ kind: 'command', command: 'git add src/x.js && git commit -m x' }, ctx)
    assert.equal(code.kind, 'violation')
    // A command the gate can't read is gated, whatever it stages.
    const unreadable = await gate!({ kind: 'command', command: 'git add notes/x.md && git commit -m x || true' }, ctx)
    assert.equal(unreadable.kind, 'violation')
  } finally {
    process.chdir(before)
    rmSync(repo, { recursive: true, force: true })
  }
})

// ── seamHint / conventionHint ─────────────────────────────────────────

/** Runs the adapter-observability judge and returns the prompt it built. */
async function observabilityPrompt(entries: RuleEntry[], path: string): Promise<string> {
  const found = entries.find(
    (entry): entry is RuleBlock =>
      isRuleBlock(entry) &&
      entry.rules.some((rule) => rule.name.includes('enforceAdapterObservability')),
  )
  assert.ok(found, 'preset should wire enforceAdapterObservability')
  const rule = found.rules.find((r) => r.name.includes('enforceAdapterObservability'))!
  let prompt = ''
  const ctx: RuleContext = {
    readFile: async () => ({ kind: 'present', content: 'class HttpGateway' }),
    rawHistory: async () => [],
    history: async () => [],
    agent: {
      reason: async (value) => {
        prompt = value
        return { kind: 'pass', reason: '' }
      },
    },
  }
  await rule(
    {
      kind: 'write',
      path,
      content: 'class HttpGateway { suspend fun fetch() = client.get("/sudos") }',
    },
    ctx,
  )
  return prompt
}

test('kmpRuleEntries: conventionHint replaces the default telemetry convention', async () => {
  const path = '/repo/sdk/core/src/commonMain/kotlin/adapter/HttpGateway.kt'
  const custom = await observabilityPrompt(
    kmpRuleEntries('/repo', { conventionHint: 'Record through the Telemetry port.' }),
    path,
  )
  assert.match(custom, /Record through the Telemetry port\./)
  assert.doesNotMatch(custom, /Logger\.event/)
  assert.match(await observabilityPrompt(kmpRuleEntries('/repo'), path), /Logger\.event/)
})

test('kotlinRuleEntries: conventionHint reaches the adapter-observability judge', async () => {
  const prompt = await observabilityPrompt(
    kotlinRuleEntries('/repo', { conventionHint: 'Record through the Telemetry port.' }),
    '/repo/app/src/main/kotlin/data/HttpGateway.kt',
  )
  assert.match(prompt, /Record through the Telemetry port\./)
})

test('kmpRuleEntries: seamHint replaces the default ambient-effect hint', async () => {
  const found = findRule(
    kmpRuleEntries('/repo', { seamHint: 'Inject the Clock port from core/port.' }),
    'forbidNewAmbientEffects',
  )
  assert.ok(found, 'KMP preset should wire forbidNewAmbientEffects')
  const result = await found.rule(
    {
      kind: 'write',
      path: '/repo/sdk/core/src/commonMain/kotlin/domain/Expiry.kt',
      content: 'fun now() = Clock.System.now()\nval t = System.currentTimeMillis()',
    },
    { readFile: async () => ({ kind: 'absent' }) },
  )
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /Inject the Clock port from core\/port\./)
})

test('kmpRuleEntries: acceptanceLanguageGlobs narrows the Language Test scope', () => {
  const block = (entries: RuleEntry[]) =>
    entries.find(
      (entry): entry is RuleBlock =>
        isRuleBlock(entry) &&
        entry.rules.some((rule) => rule.name.includes('enforceAcceptanceLanguage')),
    )!
  const claims = (entries: RuleEntry[], path: string) =>
    buildMatcher(block(entries).files.map((glob) => anchorGlob(glob, '/repo')))(path)
  const dsl = '/repo/sdk/src/jvmTest/kotlin/acceptance/dsl/Developer.kt'
  const spec = '/repo/sdk/src/jvmTest/kotlin/acceptance/RegistrationSpec.kt'
  assert.equal(claims(kmpRuleEntries('/repo'), dsl), true, 'default claims every acceptance file')
  const narrowed = kmpRuleEntries('/repo', {
    acceptanceLanguageGlobs: ['specs/**/*.feature', '**/acceptance/**/*Spec.kt'],
  })
  assert.equal(claims(narrowed, dsl), false)
  assert.equal(claims(narrowed, spec), true)
})

// Issue #68: the observability judge treated calls through SecretBackend,
// an interface declared in the same module, as external I/O, and demanded
// an event the TDD judge then rejected as untested. The judge is told that
// delegating through the codebase's own types is not external I/O at the
// call site. (Replayed against the real judge: the two #68 writes went from
// 0/3 to 3/3 pass; direct java.nio and HTTP-client writes stayed blocked.)
test('the adapter-observability prompt passes delegation through the codebase\'s own types', async () => {
  const { enforceAdapterObservability } = await import('./ports-and-adapters.ts')
  let prompt = ''
  const rule = enforceAdapterObservability()
  await rule(
    { kind: 'write', path: '/repo/src/jvmMain/kotlin/app/adapter/AccountKeySecrets.kt', content: 'class AccountKeySecrets' },
    {
      readFile: async () => ({ kind: 'absent' }),
      agent: {
        reason: async (value: string) => {
          prompt = value
          return { kind: 'pass', reason: '' }
        },
      },
    } as unknown as RuleContext,
  )
  assert.match(prompt, /performs external I\/O itself/)
  assert.match(prompt, /Delegation through the codebase's own abstractions/)
  assert.match(prompt, /Block only when this file itself reaches the vendor or platform API/)
})

// Issue #112: the presets pass the live-test options to the parity gate.
test('kmpRuleEntries passes liveTestPattern and liveFloorScopes to the parity gate', async () => {
  const dir = workspace({
    'docs/specs/s.feature': 'Feature: F\n\n  @critical\n  Scenario: Blocked\n    Given a\n',
    'app/acceptance/live/T.kt': '// Covers: s.feature :: Scenario: Blocked\n@Test\nfun blocked() {\n}\n',
  })
  const entries = kmpRuleEntries(dir, {
    specsDir: join(dir, 'docs/specs'),
    testRoots: [dir],
    driverScopes: [{ name: 'critical', filePattern: /acceptance/ }],
    liveTestPattern: /[/\\]live[/\\]/,
    liveFloorScopes: ['critical'],
  })
  const gate = findRule(entries, 'enforceSpecTestParity')!.rule
  const result = await gate({ kind: 'command', command: 'git commit -m x' } as never, noopCtx)
  rmSync(dir, { recursive: true, force: true })
  assert.equal(result.kind, 'violation')
  assert.match((result as { reason: string }).reason, /live tests only/)
})

// Issue #114: the presets pass dependencyClaimsPaths to the parity gate.
test('kmpRuleEntries passes dependencyClaimsPaths to the parity gate', async () => {
  const dir = workspace({
    'docs/specs/s.feature': 'Feature: F\n\n  Scenario: Synced\n    Given a\n',
    'docs/deps.txt': '# source: example-sdk\ns.feature :: Synced sha=000000000000\n',
  })
  const entries = kmpRuleEntries(dir, {
    specsDir: join(dir, 'docs/specs'),
    testRoots: [dir],
    dependencyClaimsPaths: [join(dir, 'docs/deps.txt')],
  })
  const gate = findRule(entries, 'enforceSpecTestParity')!.rule
  const result = await gate({ kind: 'command', command: 'git commit -m x' } as never, noopCtx)
  rmSync(dir, { recursive: true, force: true })
  assert.equal(result.kind, 'violation')
  assert.match((result as { reason: string }).reason, /dependency claim from example-sdk is void/)
})
