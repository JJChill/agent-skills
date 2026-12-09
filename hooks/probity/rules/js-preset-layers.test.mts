// Coverage for the `layers` option on jsRuleEntries (issues #251 and
// #253): off by default, and when given it wires enforceLayeredImports
// as a free, deterministic screen over the layered source files, ahead
// of the AI-validated TDD rule.
import assert from 'node:assert/strict'
import test from 'node:test'

import type { Rule, RuleBlock, RuleContext, RuleEntry } from '@nizos/probity'

import { jsRuleEntries } from '../presets/js.ts'
import { anchorGlob, buildMatcher, isRuleBlock } from './scoping.ts'

const ROOT = process.cwd()

function find(entries: readonly RuleEntry[], name: string): { block: RuleBlock; rule: Rule; index: number } | undefined {
  for (const [index, entry] of entries.entries()) {
    if (!isRuleBlock(entry)) continue
    const rule = entry.rules?.find((r) => r.name.includes(name))
    if (rule) return { block: entry, rule, index }
  }
  return undefined
}

const covers = (block: RuleBlock, path: string) =>
  buildMatcher(block.files!.map((glob) => anchorGlob(glob, ROOT)))(path)

const noFile: RuleContext = { readFile: async () => ({ kind: 'absent' }) }

const LAYERS = [
  { name: 'domain', paths: ['src/domain/**'] },
  { name: 'application', paths: ['src/application/**'] },
  { name: 'adapters', paths: ['src/adapters/**'] },
]

test('jsRuleEntries wires no layered-imports rule by default', () => {
  assert.equal(find(jsRuleEntries(), 'enforceLayeredImports'), undefined)
})

test('jsRuleEntries: layers blocks a domain file importing an adapter, before the TDD judge', async () => {
  const entries = jsRuleEntries({ layers: LAYERS })
  const found = find(entries, 'enforceLayeredImports')
  assert.ok(found, 'layers should wire enforceLayeredImports')
  const path = `${ROOT}/src/domain/order.ts`
  assert.ok(covers(found.block, path))
  const result = await found.rule(
    { kind: 'write', path, content: "import { save } from '../adapters/db'\n" },
    noFile,
  )
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /domain → adapters/)
  const tdd = find(entries, 'enforceTdd')
  assert.ok(tdd && found.index < tdd.index, 'the free screen runs before the TDD judge')
})

test('jsRuleEntries: layers covers every layer but leaves tests and excluded paths out', () => {
  const found = find(jsRuleEntries({ layers: LAYERS }), 'enforceLayeredImports')!
  assert.ok(covers(found.block, `${ROOT}/src/adapters/db.ts`))
  assert.ok(covers(found.block, `${ROOT}/src/application/place.ts`))
  assert.equal(covers(found.block, `${ROOT}/src/domain/order.test.ts`), false)
  assert.equal(covers(found.block, `${ROOT}/src/domain/order.spec.ts`), false)
  assert.equal(covers(found.block, `${ROOT}/scripts/seed.ts`), false)
  assert.equal(covers(found.block, `${ROOT}/src/domain/build/out.js`), false, 'excludeGlobs still apply')
})

test('jsRuleEntries: layers accepts the rule options, aliases and hint included', async () => {
  const entries = jsRuleEntries({
    layers: { layers: LAYERS, aliases: { '@/': 'src/' }, hint: 'see ADR 0003' },
  })
  const found = find(entries, 'enforceLayeredImports')!
  const result = await found.rule(
    { kind: 'write', path: `${ROOT}/src/domain/order.ts`, content: "import { save } from '@/adapters/db'\n" },
    noFile,
  )
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /see ADR 0003/)
})
