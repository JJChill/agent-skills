// Coverage for issue #253: enforceLayeredImports on JS/TS files. A
// TypeScript import specifier is a string literal, which the Kotlin/
// Swift scan blanks, so every JS/TS layer violation used to pass.
// JS/TS layers are placed by path globs; relative specifiers resolve
// against the importing file, aliases against `root`.
import assert from 'node:assert/strict'
import test from 'node:test'

import type { RuleContext } from '@nizos/probity'

import { enforceLayeredImports } from './layered-imports.ts'

function onDisk(content: string | undefined): RuleContext {
  return {
    readFile: async () =>
      content === undefined ? { kind: 'absent' } : { kind: 'present', content },
  }
}

const ROOT = '/repo'
const DOMAIN_FILE = `${ROOT}/src/domain/a.ts`

const write = (content: string, path = DOMAIN_FILE) =>
  ({ kind: 'write', path, content }) as const

const hexagon = enforceLayeredImports({
  root: ROOT,
  layers: [
    { name: 'domain', paths: ['src/domain/**'] },
    { name: 'application', paths: ['src/application/**'] },
    { name: 'adapters', paths: ['src/adapters/**'] },
  ],
  aliases: { '@/': 'src/', '~adapters/': 'src/adapters/' },
})

async function verdict(content: string, path = DOMAIN_FILE, disk?: string) {
  return hexagon(write(content, path), onDisk(disk))
}

// ── Each import form ───────────────────────────────────────────────

const upward: [string, string][] = [
  ['static import', "import { save } from '../adapters/db'"],
  ['default import', 'import Db from "../adapters/db"'],
  ['namespace import', "import * as db from '../adapters/db.js'"],
  ['import type', "import type { Row } from '../adapters/db'"],
  ['multi-line import', "import {\n  save,\n  load,\n} from '../adapters/db'"],
  ['export … from', "export { save } from '../adapters/db'"],
  ['export * from', "export * from '../adapters/db'"],
  ['side-effect import', "import '../adapters/polyfill'"],
  ['dynamic import', "const db = await import('../adapters/db')"],
  ['dynamic import with attributes', "await import('../adapters/data.json', { with: { type: 'json' } })"],
  ['require', "const db = require('../adapters/db')"],
  ['import = require', "import db = require('../adapters/db')"],
  ['path alias', "import { save } from '@/adapters/db'"],
  ['a second alias', "import { save } from '~adapters/db'"],
]

for (const [form, line] of upward) {
  test(`JS: a domain file reaching adapters by ${form} is blocked`, async () => {
    const result = await verdict(`${line}\n\nexport const x = 1\n`)
    assert.equal(result.kind, 'violation', form)
    assert.match(result.reason ?? '', /domain → adapters/)
    assert.match(result.reason ?? '', /domain → application → adapters/)
  })
}

test('JS: the reason names the specifier as written', async () => {
  const result = await verdict("import { save } from '../adapters/db'\n")
  assert.ok((result.reason ?? '').includes('../adapters/db'), result.reason)
})

for (const ext of ['tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']) {
  test(`JS: a .${ext} file is judged`, async () => {
    const result = await verdict(
      "import { save } from '../adapters/db'\n",
      `${ROOT}/src/domain/a.${ext}`,
    )
    assert.equal(result.kind, 'violation')
  })
}

// ── Resolution ────────────────────────────────────────────────────

test('JS: a relative specifier resolves against the importing file', async () => {
  // From src/domain/deep/a.ts, ../adapters is src/domain/adapters: still domain.
  const nested = await verdict(
    "import { x } from '../adapters/x'\n",
    `${ROOT}/src/domain/deep/a.ts`,
  )
  assert.equal(nested.kind, 'pass')
  const climbing = await verdict(
    "import { x } from '../../adapters/x'\n",
    `${ROOT}/src/domain/deep/a.ts`,
  )
  assert.equal(climbing.kind, 'violation')
})

test('JS: a glob naming files by extension matches an extensionless specifier', async () => {
  const rule = enforceLayeredImports({
    root: ROOT,
    layers: [
      { name: 'domain', paths: ['src/domain/**/*.ts'] },
      { name: 'adapters', paths: ['src/adapters/**/*.ts'] },
    ],
  })
  const file = await rule(write("import { x } from '../adapters/x'\n"), onDisk(undefined))
  assert.equal(file.kind, 'violation')
  const folder = await rule(write("import { x } from '../adapters/http'\n"), onDisk(undefined))
  assert.equal(folder.kind, 'violation', 'a folder import resolves to its index file')
})

test('JS: bare package specifiers are not layers', async () => {
  const result = await verdict(
    "import React from 'react'\nimport { readFile } from 'node:fs/promises'\nimport x from 'adapters/db'\n",
  )
  assert.equal(result.kind, 'pass')
})

test('JS: without root, relative layer globs anchor at the working directory', async () => {
  const rule = enforceLayeredImports({
    layers: [
      { name: 'domain', paths: ['src/domain/**'] },
      { name: 'adapters', paths: ['src/adapters/**'] },
    ],
  })
  const result = await rule(
    write("import { x } from '../adapters/x'\n", `${process.cwd()}/src/domain/a.ts`),
    onDisk(undefined),
  )
  assert.equal(result.kind, 'violation')
})

// ── Allowed imports ───────────────────────────────────────────────

test('JS: importing a lower layer, or the same layer, passes', async () => {
  const adapter = await verdict(
    "import { Order } from '../domain/order'\nimport { place } from '@/application/place'\nimport { pool } from './pool'\n",
    `${ROOT}/src/adapters/db.ts`,
  )
  assert.equal(adapter.kind, 'pass')
  const domain = await verdict("import { Money } from './money'\nimport { Id } from '@/domain/id'\n")
  assert.equal(domain.kind, 'pass')
})

test('JS: a file in no layer passes', async () => {
  const result = await verdict(
    "import { save } from '../adapters/db'\n",
    `${ROOT}/scripts/seed.ts`,
  )
  assert.equal(result.kind, 'pass')
})

test('JS: an existing upward import does not block an unrelated edit', async () => {
  const before = "import { save } from '../adapters/db'\nexport const a = 1\n"
  const after = "import { save } from '../adapters/db'\nexport const a = 2\n"
  assert.equal((await verdict(after, DOMAIN_FILE, before)).kind, 'pass')
})

// ── Comments and strings ──────────────────────────────────────────

test('JS: specifiers in comments do not count', async () => {
  const result = await verdict(
    [
      "// import { save } from '../adapters/db'",
      "/* require('../adapters/db') */",
      '/**',
      " * import('../adapters/db')",
      ' */',
      'export const x = 1 // see ../adapters/db',
    ].join('\n'),
  )
  assert.equal(result.kind, 'pass')
})

test('JS: import-like text inside strings and template literals does not count', async () => {
  const result = await verdict(
    [
      `const a = "import { save } from '../adapters/db'"`,
      `const b = 'require("../adapters/db")'`,
      "const c = `import('../adapters/db')`",
      "const d = `from '../adapters/db'`",
      "const e = `multi\nline import '../adapters/db'\n`",
      "const f = obj.require('../adapters/db')",
      "const g = /import '..\\/adapters\\/db'/",
    ].join('\n'),
  )
  assert.equal(result.kind, 'pass', result.reason)
})

test('JS: a dynamic import with a computed argument does not count', async () => {
  const result = await verdict(
    "const m = await import('../adapters/' + name)\nconst n = require(`../adapters/${name}`)\n",
  )
  assert.equal(result.kind, 'pass')
})

test('JS: code inside a template substitution is still read', async () => {
  const result = await verdict("const s = `${require('../adapters/db').name}`\n")
  assert.equal(result.kind, 'violation')
})

test('JS: a regex literal holding a quote does not hide a later import', async () => {
  const result = await verdict(
    "const q = /'/g\nimport { save } from '../adapters/db'\n",
  )
  assert.equal(result.kind, 'violation')
})
