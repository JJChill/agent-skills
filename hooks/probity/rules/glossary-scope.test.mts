// Issue #252: the JS preset scoped its glossary-drift block by the
// glossary's basename (`**/GLOSSARY.md`), so every GLOSSARY.md in a
// monorepo picked up the rule, not just the one `glossaryPath` names.
// The Kotlin preset had the opposite gap (below).
import assert from 'node:assert/strict'
import test from 'node:test'

import type { RuleBlock, RuleEntry } from '@nizos/probity'

import { jsRuleEntries } from '../presets/js.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import { anchorGlob, buildMatcher, isRuleBlock } from './scoping.ts'

function glossaryBlock(entries: readonly RuleEntry[]): RuleBlock | undefined {
  return entries.find(
    (entry): entry is RuleBlock =>
      isRuleBlock(entry) && (entry.rules ?? []).some((rule) => rule.name === 'surfaceGlossaryTermBreakage'),
  )
}

// The block's globs, anchored as Probity anchors them at the config's
// directory.
function matcherFor(block: RuleBlock, configDir: string) {
  return buildMatcher(block.files!.map((glob) => anchorGlob(glob, configDir)))
}

test('the glossary block applies to the configured glossary only', () => {
  const block = glossaryBlock(
    jsRuleEntries({ specsDir: '/repo/docs/specs', glossaryPath: '/repo/docs/GLOSSARY.md' }),
  )
  assert.ok(block?.files)
  const matches = matcherFor(block, '/repo')
  assert.equal(matches('/repo/docs/GLOSSARY.md'), true)
  assert.equal(matches('/repo/packages/palace/GLOSSARY.md'), false)
  assert.equal(matches('/repo/GLOSSARY.md'), false)
})

test('the glossary block follows a glossaryPath outside the config directory', () => {
  const block = glossaryBlock(
    jsRuleEntries({ specsDir: '/mono/apps/web/docs/specs', glossaryPath: '/mono/docs/TERMS.md' }),
  )
  assert.ok(block?.files)
  const matches = matcherFor(block, '/mono/apps/web')
  assert.equal(matches('/mono/docs/TERMS.md'), true)
  assert.equal(matches('/mono/apps/web/docs/TERMS.md'), false)
})

test('glob characters in the glossary path are matched literally', () => {
  const block = glossaryBlock(
    jsRuleEntries({ specsDir: '/repo/docs/specs', glossaryPath: '/repo/[docs]/GLOSSARY (v2).md' }),
  )
  assert.ok(block?.files)
  const matches = matcherFor(block, '/repo')
  assert.equal(matches('/repo/[docs]/GLOSSARY (v2).md'), true)
  assert.equal(matches('/repo/d/GLOSSARY (v2).md'), false)
})

test('no glossary block without glossaryPath', () => {
  assert.equal(glossaryBlock(jsRuleEntries({ specsDir: '/repo/docs/specs' })), undefined)
})

// The Kotlin preset took glossaryPath for its judges but kept the drift
// block on docs/GLOSSARY.md, so a custom glossary got no drift check.
test('the Kotlin preset glossary block follows glossaryPath', () => {
  const block = glossaryBlock(kotlinRuleEntries('/repo', { glossaryPath: '/repo/reference/TERMS.md' }))
  assert.ok(block?.files)
  const matches = matcherFor(block, '/repo')
  assert.equal(matches('/repo/reference/TERMS.md'), true)
  assert.equal(matches('/repo/docs/GLOSSARY.md'), false)
})

test('the Kotlin preset glossary block defaults to docs/GLOSSARY.md', () => {
  const block = glossaryBlock(kotlinRuleEntries('/repo'))
  assert.equal(block?.files?.[0], 'docs/GLOSSARY.md')
})
