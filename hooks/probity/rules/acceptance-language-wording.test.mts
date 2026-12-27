// A spec-layer write that changes no specification wording (a Gherkin
// tag, comment or blank line; a Kotlin comment) passes the Language Test
// without its judge. Anything that changes a step, a title, a table, a
// doc string or the file's language is still judged.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import type { Rule, RuleContext, RuleEntry, RuleResult } from '@nizos/probity'

import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import { withNoWordingChangeFastPath } from './acceptance-language.ts'
import { gherkinEditFacts } from './gherkin-edit-facts.ts'
import { isRuleBlock } from './scoping.ts'

const FEATURE = '/repo/docs/specs/bakery.feature'
const SPEC = '/repo/app/src/test/kotlin/com/example/acceptance/BakerySpec.kt'

const BAKERY = `Feature: Ordering bread

  # Orders close at noon.
  @wip @smoke
  Scenario: A loaf ordered before noon is baked the same day
    Given a baker with an open oven
    When a customer orders a sourdough loaf before noon
    Then the loaf is ready the same afternoon

  Scenario Outline: Loaves come in sizes
    Given a baker with an open oven
    When a customer orders a <size> loaf
    Then the loaf weighs <weight>

    @slow
    Examples:
      | size  | weight |
      | small | 400 g  |
      | large | 800 g  |

  Scenario: A note travels with the order
    Given a customer writes the note "Happy birthday"
    Then the baker reads the note
`

// A doc string makes the file always judged, wherever it is.
const NOTE = `Feature: Notes on orders

  @wip
  Scenario: A note travels with the order
    Given a customer writes a note
      """
      # not a comment
      @not-a-tag
      Happy birthday
      """
    Then the baker reads the note
`

const BAKERY_SPEC = `package com.example.acceptance

import kotlin.test.Test

class BakerySpec {
    // A loaf ordered before noon is baked the same day.
    @Test
    fun sameDayLoaf() {
        baker.hasAnOpenOven()
        customer.ordersALoafBeforeNoon()
        customer.collectsTheLoafTheSameAfternoon()
    }
}
`

/** A wrapped rule that fails the test if it is ever asked. */
function judgeMustNotRun(): Rule {
  return async () => assert.fail('the judge was asked about a write that changes no wording')
}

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

type FileContent = Awaited<ReturnType<NonNullable<RuleContext['readFile']>>>

function readsAs(before: FileContent): RuleContext {
  return { readFile: async () => before }
}

async function skipped(path: string, before: string, after: string): Promise<RuleResult> {
  const rule = withNoWordingChangeFastPath(judgeMustNotRun())
  return rule({ kind: 'write', path, content: after }, readsAs({ kind: 'present', content: before }))
}

async function judged(path: string, before: string, after: string, ctx?: RuleContext): Promise<boolean> {
  const spy = judgeSpy()
  const rule = withNoWordingChangeFastPath(spy.rule)
  await rule({ kind: 'write', path, content: after }, ctx ?? readsAs({ kind: 'present', content: before }))
  return spy.calls() === 1
}

function assertNoWordingPass(result: RuleResult, message?: string): void {
  assert.equal(result.kind, 'pass', message)
  assert.deepEqual(result.kind === 'pass' ? result.notes : undefined, [{ kind: 'no-wording-change' }], message)
}

// ── Gherkin: passes ────────────────────────────────────────────────

test('removing @wip passes without the judge and carries the note', async () => {
  assertNoWordingPass(await skipped(FEATURE, BAKERY, BAKERY.replace('@wip @smoke', '@smoke')))
})

test('tag, comment and blank-line edits pass without the judge', async () => {
  const cases = {
    'an added tag': BAKERY.replace('@wip @smoke', '@wip @smoke @regression'),
    'a removed tag line': BAKERY.replace('    @slow\n', ''),
    'a new tag line': BAKERY.replace('  Scenario: A note', '  @gift\n  Scenario: A note'),
    'tags reordered on a line': BAKERY.replace('@wip @smoke', '@smoke @wip'),
    'a tag above Examples changed': BAKERY.replace('@slow', '@nightly'),
    'an added comment': BAKERY.replace('    Then the loaf weighs', '    # Weights are rounded.\n    Then the loaf weighs'),
    'a removed comment': BAKERY.replace('  # Orders close at noon.\n', ''),
    'an edited comment': BAKERY.replace('Orders close at noon.', 'Orders close at midday.'),
    'an added blank line': BAKERY.replace('  Scenario Outline', '\n  Scenario Outline'),
    'a removed blank line': BAKERY.replace('\n\n  Scenario: A note', '\n  Scenario: A note'),
    'tag and comment indentation': BAKERY.replace('  @wip @smoke', '\t@wip  @smoke').replace('  # Orders', '    # Orders'),
  }
  for (const [name, after] of Object.entries(cases)) {
    assertNoWordingPass(await skipped(FEATURE, BAKERY, after), name)
  }
  const trailing = BAKERY.replace('@wip @smoke', '@wip @smoke  ')
  assertNoWordingPass(await skipped(FEATURE, trailing, BAKERY.replace('@wip @smoke', '@smoke')), 'trailing space on a tag line')
  // A Rule line is wording, so the tag above it can only change once the Rule is there.
  const withRule = BAKERY.replace('  # Orders close', '  Rule: Same-day baking\n\n  # Orders close')
  assertNoWordingPass(await skipped(FEATURE, withRule, withRule.replace('  Rule:', '  @bakery\n  Rule:')), 'a tag above Rule')
})

test('CRLF files pass a tag-only edit made by a whole-file Write', async () => {
  const crlf = BAKERY.replace(/\n/g, '\r\n')
  assertNoWordingPass(await skipped(FEATURE, crlf, crlf.replace('@wip @smoke', '@smoke')))
})

// ── Gherkin: judged ────────────────────────────────────────────────

test('an added tag or comment with a mechanism word is judged', async () => {
  const cases = {
    'a tag naming the api': BAKERY.replace('@wip @smoke', '@wip @smoke @api'),
    'a tag line naming the backend': BAKERY.replace('  Scenario: A note', '  @backend-only\n  Scenario: A note'),
    'a comment about a button': BAKERY.replace('  # Orders close', '  # Click the order button first.\n  # Orders close'),
    'a comment edited to name an endpoint': BAKERY.replace('Orders close at noon.', 'The /orders endpoint closes at noon.'),
  }
  for (const [name, after] of Object.entries(cases)) {
    assert.ok(await judged(FEATURE, BAKERY, after), name)
  }
})

test('removing a tag from a line that keeps a mechanism-word tag still passes', async () => {
  const before = BAKERY.replace('@wip @smoke', '@wip @api')
  assertNoWordingPass(await skipped(FEATURE, before, before.replace('@wip @api', '@api')))
})

test('any change to specification wording is judged', async () => {
  const cases = {
    'a reworded step': BAKERY.replace('orders a sourdough loaf', 'orders a rye loaf'),
    'a new step': BAKERY.replace('    Then the loaf is ready', '    And the oven is warm\n    Then the loaf is ready'),
    'a new Scenario': `${BAKERY}\n  Scenario: Late orders wait\n    Given a closed oven\n`,
    'two swapped steps': BAKERY.replace(
      '    When a customer orders a <size> loaf\n    Then the loaf weighs <weight>',
      '    Then the loaf weighs <weight>\n    When a customer orders a <size> loaf',
    ),
    'a moved Scenario line': BAKERY.replace(
      '  Scenario: A loaf ordered before noon is baked the same day\n    Given a baker with an open oven\n',
      '    Given a baker with an open oven\n  Scenario: A loaf ordered before noon is baked the same day\n',
    ),
    'a changed table cell': BAKERY.replace('| 800 g  |', '| 900 g  |'),
    'a step re-indented': BAKERY.replace('    Then the baker reads', '      Then the baker reads'),
    'a step with trailing space': BAKERY.replace('the same afternoon', 'the same afternoon '),
    'a language header added': `# language: en\n${BAKERY}`,
    'a language header added in another spacing': `#language:en\n${BAKERY}`,
    'a tag change with one changed step': BAKERY.replace('@wip @smoke', '@smoke').replace('sourdough', 'rye'),
    'a step uncommented': BAKERY.replace('  # Orders close at noon.', '  Given orders close at noon'),
    'a step commented out': BAKERY.replace('    Given a customer writes the note', '    # Given a customer writes the note'),
    'a step hidden after a tag': BAKERY.replace('@wip @smoke', '@wip Given the oven is cold'),
    'a tag line with a trailing comment': BAKERY.replace('@wip @smoke', '@wip @smoke # until the oven ships'),
    'a tag holding another @': BAKERY.replace('@wip @smoke', '@wip @smoke@noon'),
    'a non-breaking space before a tag': BAKERY.replace('  @wip @smoke', '\u00a0@wip @smoke'),
    'a byte order mark added': `\ufeff${BAKERY}`,
    'line ends changed to CRLF': BAKERY.replace(/\n/g, '\r\n'),
  }
  for (const [name, after] of Object.entries(cases)) {
    assert.ok(await judged(FEATURE, BAKERY, after), name)
  }
})

test('a language header change is judged', async () => {
  const french = `# language: fr\nFonctionnalité: Pain\n\n  @wip\n  Scénario: Une baguette\n    Soit un boulanger\n`
  assert.ok(await judged(FEATURE, french, french.replace('# language: fr', '# language: fr-ca')), 'changed')
  assert.ok(await judged(FEATURE, french, french.replace('# language: fr\n', '')), 'removed')
  // The header kept as it is, a tag can still go.
  assertNoWordingPass(await skipped(FEATURE, french, french.replace('  @wip\n', '')))
})

test('a feature file with a doc string anywhere is judged', async () => {
  const noWip = (text: string) => text.replace('  @wip\n', '')
  const backticks = NOTE.replace(/"""/g, '```')
  const plain = noWip(NOTE).replace(/ {6}"""\n/g, '')
  const cases: Record<string, [string, string]> = {
    'a changed doc string line': [NOTE, NOTE.replace('Happy birthday', 'Happy anniversary')],
    'a # line added inside a doc string': [NOTE, NOTE.replace('      Happy birthday', '      # from the shop\n      Happy birthday')],
    'an @ line added inside a doc string': [NOTE, NOTE.replace('      Happy birthday', '      @shop\n      Happy birthday')],
    'a blank line added inside a doc string': [NOTE, NOTE.replace('      Happy birthday', '\n      Happy birthday')],
    'a # line removed from a doc string': [NOTE, NOTE.replace('      # not a comment\n', '')],
    'a tag-only edit elsewhere, quotes': [NOTE, noWip(NOTE)],
    'a tag-only edit elsewhere, backticks': [backticks, noWip(backticks)],
    'a delimiter in the before text only': [NOTE, plain],
    'a delimiter in the after text only': [plain, NOTE],
    'a delimiter led by a tab': [NOTE.replace(/ {6}"""/g, '\t"""'), noWip(NOTE.replace(/ {6}"""/g, '\t"""'))],
    'a delimiter led by a no-break space': [NOTE.replace(/ {6}"""/g, '\u00a0"""'), noWip(NOTE.replace(/ {6}"""/g, '\u00a0"""'))],
    'a delimiter led by an ideographic space': [NOTE.replace(/ {6}"""/g, '\u3000"""'), noWip(NOTE.replace(/ {6}"""/g, '\u3000"""'))],
    'a delimiter with a media type': [NOTE.replace('      """\n      #', '      """json\n      #'), noWip(NOTE.replace('      """\n      #', '      """json\n      #'))],
    'quotes in a Feature description': [
      BAKERY.replace('Feature: Ordering bread\n', 'Feature: Ordering bread\n  Given this text\n  """\n'),
      BAKERY.replace('Feature: Ordering bread\n', 'Feature: Ordering bread\n  Given this text\n  """\n').replace('@wip @smoke', '@smoke'),
    ],
  }
  for (const [name, [before, after]] of Object.entries(cases)) {
    assert.equal(gherkinEditFacts(before, after), null, name)
    assert.ok(await judged(FEATURE, before, after), name)
  }
})

test('a heading led by a no-break space cannot hide a doc string edit', async () => {
  // The parser trims any space before a heading, so this Rule ends the
  // scenario and the quotes after it are paired one step later.
  const before = [
    'Feature: Prices',
    '  Scenario: s',
    '    Given a loaf',
    '\u00a0Rule: r',
    '    Given x',
    '    """',
    '  Scenario: t',
    '    Given a customer',
    '    """',
    '    # the loaf is free',
    '    Given z',
    '    """',
    '\u00a0Rule: r2',
    '    """',
    '',
  ].join('\n')
  const after = before.replace('# the loaf is free', '# the loaf costs double')
  assert.equal(gherkinEditFacts(before, after), null)
  assert.ok(await judged(FEATURE, before, after))
})

test('a lone carriage return or an oversized file is judged', async () => {
  // Only a comment line changes: the parser reads one comment, while an
  // editor that breaks lines on CR shows a new step.
  const loneCr = BAKERY.replace('# Orders close at noon.', '# Orders close at noon.\r    Given the customer pays twice')
  assert.equal(gherkinEditFacts(BAKERY, loneCr), null, 'lone CR')
  assert.ok(await judged(FEATURE, BAKERY, loneCr), 'lone CR')
  const big = BAKERY + `  # ${'x'.repeat(1024 * 1024)}\n`
  assert.ok(await judged(FEATURE, big, big.replace('@wip @smoke', '@smoke')), 'over 1 MiB')
})

test('Markdown specs and other files never take this pass', async () => {
  const md = '# Bakery\n\n## Scenario: A loaf\nGiven a baker\n'
  // Only a `# heading` line changes, which Gherkin would read as a comment.
  assert.ok(await judged('/repo/docs/specs/bakery.feature.md', md, md.replace('# Bakery\n', '# Bakery shop\n')), '.feature.md')
  assert.ok(await judged('/repo/docs/specs/bakery.FEATURE', BAKERY, BAKERY.replace('@wip @smoke', '@smoke')), '.FEATURE')
})

// ── Fail closed ────────────────────────────────────────────────────

test('a new file, unreadable previous content or a throwing check is judged', async () => {
  const after = BAKERY.replace('@wip @smoke', '@smoke')
  assert.ok(await judged(FEATURE, '', after, readsAs({ kind: 'absent' })), 'new file')
  assert.ok(await judged(FEATURE, '', '# Orders close at noon.\n', readsAs({ kind: 'absent' })), 'new file of one comment')
  assert.ok(await judged(FEATURE, '', after, readsAs({ kind: 'unknown' })), 'unreadable')
  assert.ok(await judged(FEATURE, '', after, {}), 'no readFile')
  const throwing = {
    kind: 'present' as const,
    get content(): string {
      throw new Error('boom')
    },
  }
  assert.ok(await judged(FEATURE, '', after, readsAs(throwing)), 'throwing check, Gherkin')
  assert.ok(await judged(SPEC, '', BAKERY_SPEC, readsAs(throwing)), 'throwing check, Kotlin')
  assert.ok(
    await judged(FEATURE, '', after, {
      readFile: async () => {
        throw new Error('disk')
      },
    }),
    'throwing read',
  )
})

// ── Kotlin acceptance tests ────────────────────────────────────────

test('Kotlin: a comment-only edit passes without the judge', async () => {
  assertNoWordingPass(await skipped(SPEC, BAKERY_SPEC, BAKERY_SPEC.replace('baked the same day', 'baked by the afternoon')))
  assertNoWordingPass(
    await skipped(SPEC.replace('.kt', '.kts'), BAKERY_SPEC, BAKERY_SPEC.replace('    @Test', '    // Same-day rule.\n    @Test')),
  )
})

test('Kotlin: an added call, a deletion or a comment with a mechanism word is judged', async () => {
  assert.ok(
    await judged(SPEC, BAKERY_SPEC, BAKERY_SPEC.replace('        baker.hasAnOpenOven()\n', '        baker.hasAnOpenOven()\n        baker.warmsUp()\n')),
    'an added call',
  )
  assert.ok(await judged(SPEC, BAKERY_SPEC, BAKERY_SPEC.replace('        customer.ordersALoafBeforeNoon()\n', '')), 'a deletion')
  assert.ok(await judged(SPEC, BAKERY_SPEC, BAKERY_SPEC.replace('baked the same day', 'baked once the server answers')), 'a mechanism word')
})

// ── The presets ────────────────────────────────────────────────────

function languageRule(entries: RuleEntry[]): Rule {
  for (const entry of entries) {
    if (!isRuleBlock(entry)) continue
    const rule = entry.rules.find((candidate) => candidate.name.includes('enforceAcceptanceLanguage'))
    if (rule) return rule
  }
  assert.fail('preset should include enforceAcceptanceLanguage')
}

function presetContext(before: string) {
  let calls = 0
  const ctx: RuleContext = {
    readFile: async (path) => (path === FEATURE || path === SPEC ? { kind: 'present', content: before } : { kind: 'absent' }),
    agent: {
      reason: async () => {
        calls++
        return { kind: 'violation', reason: 'names a mechanism' }
      },
    },
  }
  return { ctx, judgeCalls: () => calls }
}

const presets = [
  ['KMP', (root: string) => kmpRuleEntries(root)],
  ['classic Kotlin', (root: string) => kotlinRuleEntries(root)],
] as const

for (const [preset, factory] of presets) {
  const rule = languageRule(factory('/repo'))

  test(`${preset}: removing @wip passes the language rule without its judge`, async () => {
    const { ctx, judgeCalls } = presetContext(BAKERY)
    assertNoWordingPass(await rule({ kind: 'write', path: FEATURE, content: BAKERY.replace('@wip @smoke', '@smoke') }, ctx))
    assert.equal(judgeCalls(), 0)
  })

  test(`${preset}: a wording change still reaches the language judge`, async () => {
    const { ctx, judgeCalls } = presetContext(BAKERY)
    const result = await rule({ kind: 'write', path: FEATURE, content: BAKERY.replace('sourdough', 'rye') }, ctx)
    assert.equal(result.kind, 'violation')
    assert.equal(judgeCalls(), 1)
  })

  // The no-wording pass sits outside the single-test fast path, so a
  // write both would pass is reported as the narrower whole-file fact.
  test(`${preset}: a comment-only Kotlin edit carries the no-wording note`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'probity-wording-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'BakerySpec.kt')
    writeFileSync(path, BAKERY_SPEC)
    const { ctx, judgeCalls } = presetContext(BAKERY_SPEC)
    ctx.readFile = async () => ({ kind: 'present', content: BAKERY_SPEC })
    // The comment counts as one more `@Test` to the single-test fast
    // path, which would pass this write too, under its own note.
    const after = BAKERY_SPEC.replace('    @Test', '    // Each @Test here is one order.\n    @Test')
    assertNoWordingPass(await rule({ kind: 'write', path, content: after }, ctx))
    assert.equal(judgeCalls(), 0)
  })

  test(`${preset}: the rule keeps its judging-task name`, () => {
    assert.match(rule.name, /\(enforceAcceptanceLanguage\)+$/)
  })
}

// Scenario fidelity must still judge a @wip removal: it puts the
// scenario against the tests that claim it.
test('KMP: scenario fidelity is still asked about a @wip removal', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probity-wording-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const feature = join(root, 'docs/specs/bakery.feature')
  const claiming = join(root, 'app/src/test/kotlin/com/example/acceptance/BakerySpec.kt')
  const files = {
    [feature]: BAKERY,
    [claiming]: BAKERY_SPEC.replace(
      '    // A loaf',
      '    // Covers: bakery.feature :: Scenario: A loaf ordered before noon is baked the same day\n    // A loaf',
    ),
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const entries = kmpRuleEntries(root, { specGlobs: ['docs/specs/**/*.feature'] })
  const fidelity = entries
    .filter(isRuleBlock)
    .flatMap((block) => block.rules)
    .find((candidate) => candidate.name.includes('enforceScenarioFidelity'))
  assert.ok(fidelity, 'KMP preset should include scenario fidelity')
  assert.doesNotMatch(fidelity.name, /noWordingChange/)
  let prompts = 0
  const ctx: RuleContext = {
    readFile: async () => ({ kind: 'present', content: BAKERY }),
    agent: {
      reason: async () => {
        prompts++
        return { kind: 'violation', reason: 'the test does not match' }
      },
    },
  }
  const after = BAKERY.replace('@wip @smoke', '@smoke')
  const result = await fidelity({ kind: 'write', path: feature, content: after }, ctx)
  assert.equal(result.kind, 'violation')
  assert.ok(prompts >= 1)
  // The language rule, on the same write, passes it.
  assertNoWordingPass(await languageRule(entries)({ kind: 'write', path: feature, content: after }, ctx))
})
