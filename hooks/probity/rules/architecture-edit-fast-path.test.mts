// The mechanical-edit pass in front of the three architecture judges:
// thin driving adapter, ports boundary and adapter observability. A
// Kotlin write that changes no code passes without the judge; the
// boundary judge also sees every import change, since imports are what
// it judges.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { jsRuleEntries } from '../presets/js.ts'
import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import { swiftRuleEntries } from '../presets/swift.ts'
import { taskOf } from './judge-task.ts'
import { withMechanicalEditFastPath } from './kotlin.ts'

const SCREEN = `package com.example.orders.ui

import com.example.orders.usecase.PlaceOrder
import kotlin.math.max

/**
 * Shows the basket and places the order.
 */
class BasketScreen(private val placeOrder: PlaceOrder) {
    // The badge never shows less than one.
    fun badge(count: Int): Int = max(count, 1)

    fun onPlace(basketId: String) {
        placeOrder(basketId)
        println("placed $basketId")
    }
}
`

const SCREEN_PATH = '/repo/app/src/main/kotlin/com/example/orders/ui/BasketScreen.kt'

type Variant = { rule: string; wrap: (rule: Rule) => Rule; importsJudged: boolean }

// As the presets wire them.
const VARIANTS: Variant[] = [
  { rule: 'enforceThinDrivingAdapter', wrap: (rule) => withMechanicalEditFastPath(rule), importsJudged: false },
  { rule: 'enforceAdapterObservability', wrap: (rule) => withMechanicalEditFastPath(rule), importsJudged: false },
  {
    rule: 'enforcePortsBoundary',
    wrap: (rule) => withMechanicalEditFastPath(rule, { judgeImportChanges: true }),
    importsJudged: true,
  },
]

function judgeSpy() {
  let calls = 0
  return {
    calls: () => calls,
    rule: (async () => {
      calls++
      return { kind: 'violation', reason: 'judged' }
    }) as Rule,
  }
}

const judgeMustNotRun: Rule = async () => assert.fail('the judge was asked about a write that changes no code')

function readsAs(content: string): RuleContext {
  return { readFile: async () => ({ kind: 'present', content }) }
}

function assertMechanicalPass(result: RuleResult, message = 'expected a mechanical-edit pass'): void {
  assert.equal(result.kind, 'pass', message)
  assert.deepEqual(result.kind === 'pass' ? result.notes : undefined, [{ kind: 'mechanical-edit' }], message)
}

async function judged(variant: Variant, before: string, after: string, path = SCREEN_PATH): Promise<boolean> {
  const spy = judgeSpy()
  await variant.wrap(spy.rule)({ kind: 'write', path, content: after }, readsAs(before))
  return spy.calls() === 1
}

const UNUSED = 'import com.example.orders.format.Unused\n'
const withUnused = SCREEN.replace('import kotlin.math.max\n', `import kotlin.math.max\n${UNUSED}`)

for (const variant of VARIANTS) {
  const passes = async (before: string, after: string, path = SCREEN_PATH) =>
    variant.wrap(judgeMustNotRun)({ kind: 'write', path, content: after }, readsAs(before))

  test(`${variant.rule}: unchanged, comment-only and whitespace-only writes pass without the judge`, async () => {
    const cases = {
      unchanged: SCREEN,
      'a KDoc edit': SCREEN.replace('Shows the basket', 'Shows the current basket'),
      'a new line comment': SCREEN.replace('    fun onPlace', '    // Called by the button.\n    fun onPlace'),
      'a removed comment': SCREEN.replace('    // The badge never shows less than one.\n', ''),
      're-indented code': SCREEN.replace('        placeOrder(basketId)', '            placeOrder(basketId)'),
      'a blank line': SCREEN.replace('    fun onPlace', '\n    fun onPlace'),
    }
    for (const [name, after] of Object.entries(cases)) assertMechanicalPass(await passes(SCREEN, after), name)
  })

  test(`${variant.rule}: an added call beside a comment change is judged`, async () => {
    const after = SCREEN.replace('Shows the basket', 'Shows the basket.').replace(
      '        println("placed $basketId")',
      '        println("placed $basketId")\n        placeOrder(basketId)',
    )
    assert.equal(await judged(variant, SCREEN, after), true)
  })

  test(`${variant.rule}: a deletion is judged`, async () => {
    assert.equal(await judged(variant, SCREEN, SCREEN.replace('        println("placed $basketId")\n', '')), true)
  })

  test(`${variant.rule}: a string literal holding // is code, so changing it is judged`, async () => {
    const before = SCREEN.replace('"placed $basketId"', '"see https://example.com"')
    assert.equal(await judged(variant, before, before.replace('https://example.com', 'https://example.org')), true)
  })

  test(`${variant.rule}: a comment that adds, changes or removes a probity marker is judged`, async () => {
    const marked = SCREEN.replace('    fun onPlace', '    // probity: mutation-probe\n    fun onPlace')
    assert.equal(await judged(variant, SCREEN, marked), true, 'added')
    assert.equal(await judged(variant, marked, SCREEN), true, 'removed')
    assert.equal(await judged(variant, marked, marked.replace('mutation-probe', 'characterization')), true, 'changed')
  })

  test(`${variant.rule}: a new file, unreadable content and a throwing check are judged`, async () => {
    for (const before of [{ kind: 'absent' }, { kind: 'unknown' }] as const) {
      const spy = judgeSpy()
      await variant.wrap(spy.rule)({ kind: 'write', path: SCREEN_PATH, content: SCREEN }, { readFile: async () => before })
      assert.equal(spy.calls(), 1, before.kind)
    }
    const throwing: RuleContext = {
      readFile: async () => {
        throw new Error('disk gone')
      },
    }
    const spy = judgeSpy()
    await variant.wrap(spy.rule)({ kind: 'write', path: SCREEN_PATH, content: SCREEN }, throwing)
    assert.equal(spy.calls(), 1, 'throwing read')
    const odd = { readFile: async () => ({ kind: 'present', content: 42 }) } as unknown as RuleContext
    const again = judgeSpy()
    await variant.wrap(again.rule)({ kind: 'write', path: SCREEN_PATH, content: SCREEN }, odd)
    assert.equal(again.calls(), 1, 'a check that throws')
  })

  test(`${variant.rule}: a .kts build script that changes only comments passes, and other files are judged`, async () => {
    const script = 'plugins {\n    kotlin("jvm")\n}\n'
    assertMechanicalPass(await passes(script, `// Build for the app.\n${script}`, '/repo/app/build.gradle.kts'))
    assert.equal(await judged(variant, SCREEN, SCREEN, '/repo/app/src/main/res/values/strings.xml'), true)
  })

  if (variant.importsJudged) {
    test(`${variant.rule}: any import added, removed, reordered or aliased is judged`, async () => {
      const reordered = SCREEN.replace(
        'import com.example.orders.usecase.PlaceOrder\nimport kotlin.math.max\n',
        'import kotlin.math.max\nimport com.example.orders.usecase.PlaceOrder\n',
      )
      const cases = {
        'an unused import added': [SCREEN, withUnused],
        'an unused import removed': [withUnused, SCREEN],
        'imports reordered': [SCREEN, reordered],
        'an import replaced by an alias': [withUnused, withUnused.replace('format.Unused', 'format.Unused as Spare')],
        'a star import added': [SCREEN, SCREEN.replace(UNUSED, '').replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport io.ktor.client.*\n')],
        'a framework import beside a comment edit': [SCREEN, withUnused.replace(UNUSED, 'import io.ktor.client.HttpClient\n').replace('Shows', 'Lists')],
      }
      for (const [name, [before, after]] of Object.entries(cases)) {
        assert.equal(await judged(variant, before!, after!), true, name)
      }
    })
  } else {
    test(`${variant.rule}: an inert import added, removed or reordered passes`, async () => {
      const reordered = SCREEN.replace(
        'import com.example.orders.usecase.PlaceOrder\nimport kotlin.math.max\n',
        'import kotlin.math.max\nimport com.example.orders.usecase.PlaceOrder\n',
      )
      assertMechanicalPass(await passes(SCREEN, withUnused), 'added')
      assertMechanicalPass(await passes(withUnused, SCREEN), 'removed')
      assertMechanicalPass(await passes(SCREEN, reordered), 'reordered')
    })

    test(`${variant.rule}: an import the code uses, a used alias and a star import are judged`, async () => {
      const cases = {
        'a used import removed': [SCREEN, SCREEN.replace('import kotlin.math.max\n', '')],
        'a used name rebound': [SCREEN, SCREEN.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.orders.format.println\n')],
        'an alias the code uses': [SCREEN, SCREEN.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.orders.format.Badge as max\n')],
        'an alias hiding a used name': [SCREEN, SCREEN.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.orders.format.PlaceOrder as Spare\n')],
        'a star import added': [SCREEN, SCREEN.replace('import kotlin.math.max\n', 'import kotlin.math.max\nimport com.example.orders.format.*\n')],
      }
      for (const [name, [before, after]] of Object.entries(cases)) {
        assert.equal(await judged(variant, before!, after!), true, name)
      }
    })
  }
}

// The presets: each architecture judge keeps its judging task, and only
// a write that changes no code skips it.

const PRESETS = [
  ['KMP', kmpRuleEntries, {
    enforceThinDrivingAdapter: '/repo/app/src/androidMain/kotlin/com/example/orders/ui/BasketScreen.kt',
    enforcePortsBoundary: '/repo/sdk/src/commonMain/kotlin/com/example/orders/usecase/PlaceOrder.kt',
    enforceAdapterObservability: '/repo/sdk/src/androidMain/kotlin/com/example/orders/adapter/HttpOrders.kt',
  }],
  ['classic Kotlin', kotlinRuleEntries, {
    enforceThinDrivingAdapter: SCREEN_PATH,
    enforcePortsBoundary: '/repo/app/src/main/kotlin/com/example/orders/domain/PlaceOrder.kt',
    enforceAdapterObservability: '/repo/app/src/main/kotlin/com/example/orders/adapter/HttpOrders.kt',
  }],
] as const

function ruleFor(entries: RuleEntry[], task: string): Rule {
  for (const entry of entries) {
    if (typeof entry === 'function') continue
    const rule = entry.rules.find((candidate) => taskOf(candidate.name) === task)
    if (rule) return rule
  }
  assert.fail(`no ${task} rule`)
}

function presetContext(before: string) {
  let calls = 0
  const ctx: RuleContext = {
    readFile: async () => ({ kind: 'present', content: before }),
    rawHistory: async () => [],
    history: async () => [],
    agent: {
      reason: async () => {
        calls++
        return { kind: 'violation', reason: 'Adds a decision.' }
      },
    },
  }
  return { ctx, judgeCalls: () => calls }
}

for (const [preset, factory, paths] of PRESETS) {
  const entries = factory('/repo', { drivingAdapterGlobs: ['**/ui/**'] })
  for (const [task, path] of Object.entries(paths)) {
    const rule = ruleFor(entries, task)

    test(`${preset}: ${task} keeps its judging task behind the pass`, () => {
      assert.match(rule.name, /mechanicalEditFastPath\(/)
      assert.equal(taskOf(rule.name), task)
    })

    test(`${preset}: a comment-only write skips ${task}`, async () => {
      const { ctx, judgeCalls } = presetContext(SCREEN)
      const result = await rule({ kind: 'write', path, content: SCREEN.replace('Shows', 'Lists') }, ctx)
      assertMechanicalPass(result)
      assert.equal(judgeCalls(), 0)
    })

    test(`${preset}: a code change still reaches ${task}`, async () => {
      const { ctx, judgeCalls } = presetContext(SCREEN)
      const result = await rule({ kind: 'write', path, content: SCREEN.replace('max(count, 1)', 'max(count, 2)') }, ctx)
      assert.equal(result.kind, 'violation')
      assert.ok(judgeCalls() >= 1)
    })
  }

  test(`${preset}: the boundary judge still sees an unused import`, async () => {
    const { ctx, judgeCalls } = presetContext(SCREEN)
    await ruleFor(entries, 'enforcePortsBoundary')({ kind: 'write', path: paths.enforcePortsBoundary, content: withUnused }, ctx)
    assert.equal(judgeCalls(), 1)
  })
}

// #395: a marked break skips every architecture judge in the presets that
// block commits while the marker is on disk. The JS preset has no such gate.
const PROBE_TASKS = ['enforceThinDrivingAdapter', 'enforcePortsBoundary', 'enforceAdapterObservability', 'enforceForwardingOnlyAdapter']
for (const [preset, factory, path] of [
  ['KMP', kmpRuleEntries, SCREEN_PATH],
  ['classic Kotlin', kotlinRuleEntries, SCREEN_PATH],
  ['Swift', swiftRuleEntries, '/repo/App/Sources/Views/Basket.swift'],
] as const) {
  test(`${preset}: a marked break skips the architecture judges`, async () => {
    const entries = factory('/repo', { drivingAdapterGlobs: ['**/ui/**'], vendorAdapterGlobs: ['**/vendor/**'] })
    for (const task of PROBE_TASKS) {
      const { ctx, judgeCalls } = presetContext('val limit = 1\n')
      const result = await ruleFor(entries, task)({ kind: 'write', path, content: 'val limit = 2 // probity: mutation-probe\n' }, ctx)
      assert.equal(result.kind, 'pass', task)
      assert.equal(judgeCalls(), 0, task)
    }
  })
}

for (const [preset, factory, name] of [
  ['KMP', kmpRuleEntries, 'Basket.kt'],
  ['classic Kotlin', kotlinRuleEntries, 'Basket.kt'],
  ['Swift', swiftRuleEntries, 'Basket.swift'],
] as const) {
  test(`${preset}: a break left behind reaches the architecture judges when its marker goes`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'probe-preset-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const path = join(root, name)
    writeFileSync(path, 'val limit = 1\n')
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'x')
    const entries = factory(root, { drivingAdapterGlobs: ['**/ui/**'], vendorAdapterGlobs: ['**/vendor/**'] })
    const marked = '// probity: mutation-probe\nval limit = 2\n// probity: mutation-probe\n'
    writeFileSync(path, marked)
    for (const task of PROBE_TASKS) {
      const rule = ruleFor(entries, task)
      const { ctx, judgeCalls } = presetContext(marked)
      await rule({ kind: 'write', path, content: 'val limit = 2\n// probity: mutation-probe\n' }, ctx)
      assert.equal(judgeCalls(), 0, `${task}: one marker left`)
      await rule({ kind: 'write', path, content: 'val limit = 2\n' }, ctx)
      assert.ok(judgeCalls() >= 1, `${task}: no marker left`)
    }
  })
}

test('the JS and Swift driving-adapter judges see a comment-only write', async () => {
  const js = ruleFor(jsRuleEntries(), 'enforceThinDrivingAdapter')
  const swift = ruleFor(swiftRuleEntries('/repo', { drivingAdapterGlobs: ['App/Sources/**/Views/**'] }), 'enforceThinDrivingAdapter')
  for (const [rule, path] of [[js, '/repo/src/ui/Basket.tsx'], [swift, '/repo/App/Sources/Views/Basket.swift']] as const) {
    assert.equal(rule.name, rule === js ? 'enforceThinDrivingAdapter' : 'probeExemption(enforceThinDrivingAdapter)')
    const { ctx, judgeCalls } = presetContext('// Shows the basket.\nexport const x = 1\n')
    await rule({ kind: 'write', path, content: '// Lists the basket.\nexport const x = 1\n' }, ctx)
    assert.equal(judgeCalls(), 1, path)
  }
})
