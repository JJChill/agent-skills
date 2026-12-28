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

test('jsRuleEntries: the layer screen runs before the ports-boundary judge on a core file (#260)', () => {
  const entries = jsRuleEntries({ layers: LAYERS })
  const layers = find(entries, 'enforceLayeredImports')!
  const boundary = find(entries, 'enforcePortsBoundary')!
  const core = `${ROOT}/src/domain/order.ts`
  assert.ok(covers(layers.block, core) && covers(boundary.block, core))
  assert.ok(layers.index < boundary.index, "the layer block precedes the boundary judge's block")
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

test('jsRuleEntries: layers covers only JS/TS files (#256 review)', () => {
  const found = find(jsRuleEntries({ layers: LAYERS }), 'enforceLayeredImports')!
  for (const ext of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']) {
    assert.ok(covers(found.block, `${ROOT}/src/domain/deep/a.${ext}`), ext)
  }
  for (const ext of ['vue', 'svelte', 'css', 'json', 'md']) {
    assert.equal(covers(found.block, `${ROOT}/src/domain/a.${ext}`), false, ext)
  }
  const narrowed = find(
    jsRuleEntries({ layers: [{ name: 'domain', paths: ['src/domain/**/*.vue', 'src/core/*.ts'] }] }),
    'enforceLayeredImports',
  )!
  assert.equal(covers(narrowed.block, `${ROOT}/src/domain/a.vue`), false)
  assert.ok(covers(narrowed.block, `${ROOT}/src/core/a.ts`))
})

test('jsRuleEntries: layers drops non-JS members of a trailing brace group (#256 second review)', () => {
  const found = find(
    jsRuleEntries({ layers: [{ name: 'domain', paths: ['src/domain/**/*.{ts,vue}', 'src/ui/*.{svelte,vue}'] }] }),
    'enforceLayeredImports',
  )!
  assert.ok(covers(found.block, `${ROOT}/src/domain/a.ts`))
  assert.equal(covers(found.block, `${ROOT}/src/domain/a.vue`), false)
  assert.equal(covers(found.block, `${ROOT}/src/ui/a.svelte`), false)
})

test('jsRuleEntries: a directory-only layer glob covers the JS/TS files under it (#256 second review)', () => {
  for (const dir of ['src/domain', 'src/domain/']) {
    const found = find(jsRuleEntries({ layers: [{ name: 'domain', paths: [dir] }] }), 'enforceLayeredImports')!
    assert.ok(covers(found.block, `${ROOT}/src/domain/deep/a.ts`), dir)
    assert.equal(covers(found.block, `${ROOT}/src/domain/a.vue`), false, dir)
  }
})

test('jsRuleEntries: a brace group of directories covers the JS/TS files under each (#256 third check)', () => {
  const found = find(
    jsRuleEntries({ layers: [{ name: 'core', paths: ['src/{domain,core}'] }] }),
    'enforceLayeredImports',
  )!
  assert.ok(covers(found.block, `${ROOT}/src/domain/deep/a.ts`))
  assert.ok(covers(found.block, `${ROOT}/src/core/a.ts`))
  assert.equal(covers(found.block, `${ROOT}/src/core/a.vue`), false)
})

test('jsRuleEntries: layers leaves __tests__, stories, mocks and fixtures out (#256 review)', () => {
  const found = find(jsRuleEntries({ layers: LAYERS }), 'enforceLayeredImports')!
  for (const path of [
    'src/domain/__tests__/order.ts',
    'src/domain/order.stories.tsx',
    'src/domain/__mocks__/clock.ts',
    'src/domain/__fixtures__/orders.ts',
    'src/domain/fixtures/orders.ts',
  ]) {
    assert.equal(covers(found.block, `${ROOT}/${path}`), false, path)
  }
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
