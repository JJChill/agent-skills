// Coverage for issue #253: enforceLayeredImports on JS/TS files. A
// TypeScript import specifier is a string literal, which the Kotlin/
// Swift scan blanks, so every JS/TS layer violation used to pass.
// JS/TS layers are placed by path globs; relative specifiers resolve
// against the importing file, aliases against `root`.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { RuleContext } from '@nizos/probity'

import { enforceLayeredImports, findProbityRoot } from './layered-imports.ts'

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

// ── Default root: where Probity found the config (#256 review) ─────

function project(configName: string | null): { top: string; nested: string } {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'layered-root-')))
  const nested = join(top, 'packages', 'web')
  mkdirSync(nested, { recursive: true })
  if (configName) writeFileSync(join(top, configName), 'export default {}\n')
  return { top, nested }
}

function inDir<T>(dir: string, body: () => T): T {
  const was = process.cwd()
  process.chdir(dir)
  try {
    return body()
  } finally {
    process.chdir(was)
  }
}

for (const name of ['probity.config.ts', 'probity.config.mts', 'probity.config.js', 'probity.config.mjs']) {
  test(`JS: findProbityRoot walks up from a directory to the nearest ${name}`, () => {
    const { top, nested } = project(name)
    try {
      assert.equal(findProbityRoot(nested), top)
      assert.equal(findProbityRoot(top), top)
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })
}

test('JS: findProbityRoot falls back to the start directory when no config is found', () => {
  const { top, nested } = project(null)
  try {
    assert.equal(findProbityRoot(nested), nested)
  } finally {
    rmSync(top, { recursive: true, force: true })
  }
})

test('JS: without root, relative layer globs anchor at the config directory, not cwd', async () => {
  const { top, nested } = project('probity.config.ts')
  try {
    const rule = inDir(nested, () =>
      enforceLayeredImports({
        layers: [
          { name: 'domain', paths: ['src/domain/**'] },
          { name: 'adapters', paths: ['src/adapters/**'] },
        ],
        aliases: { '@/': 'src/' },
      }),
    )
    const relative = await rule(
      write("import { x } from '../adapters/x'\n", `${top}/src/domain/a.ts`),
      onDisk(undefined),
    )
    assert.equal(relative.kind, 'violation')
    const aliased = await rule(
      write("import { x } from '@/adapters/x'\n", `${top}/src/domain/a.ts`),
      onDisk(undefined),
    )
    assert.equal(aliased.kind, 'violation', 'alias targets anchor at the config directory too')
  } finally {
    rmSync(top, { recursive: true, force: true })
  }
})

// ── tsconfig-style aliases (#256 review) ──────────────────────────

for (const [label, aliases] of [
  ['tsconfig spelling', { '@/*': 'src/*' }],
  ['prefix spelling', { '@/': 'src/' }],
  ['tsconfig spelling, one folder', { '@adapters/*': 'src/adapters/*' }],
] as const) {
  test(`JS: an alias in ${label} resolves`, async () => {
    const rule = enforceLayeredImports({
      root: ROOT,
      layers: [
        { name: 'domain', paths: ['src/domain/**'] },
        { name: 'adapters', paths: ['src/adapters/**'] },
      ],
      aliases,
    })
    const spec = '@adapters/*' in aliases ? '@adapters/db' : '@/adapters/db'
    const result = await rule(write(`import { save } from '${spec}'\n`), onDisk(undefined))
    assert.equal(result.kind, 'violation', JSON.stringify(aliases))
  })
}

test("JS: an alias pasted from tsconfig with an array target uses its first entry", async () => {
  const rule = enforceLayeredImports({
    root: ROOT,
    layers: [
      { name: 'domain', paths: ['src/domain/**'] },
      { name: 'adapters', paths: ['src/adapters/**'] },
    ],
    aliases: { '@/*': ['src/*', 'generated/*'] },
  })
  const result = await rule(write("import { save } from '@/adapters/db'\n"), onDisk(undefined))
  assert.equal(result.kind, 'violation')
})

test('JS: an alias key without a wildcard matches only itself or its subpaths', async () => {
  const rule = enforceLayeredImports({
    root: ROOT,
    layers: [
      { name: 'domain', paths: ['src/domain/**'] },
      { name: 'adapters', paths: ['src/adapters/**'] },
    ],
    aliases: { '@db': 'src/adapters/db' },
  })
  assert.equal((await rule(write("import x from '@db'\n"), onDisk(undefined))).kind, 'violation')
  assert.equal((await rule(write("import x from '@db/pool'\n"), onDisk(undefined))).kind, 'violation')
  assert.equal((await rule(write("import x from '@dbx/tool'\n"), onDisk(undefined))).kind, 'pass')
})

// ── Extensions (#256 review) ──────────────────────────────────────

test("JS: a '.js' specifier resolves to the '.ts' source", async () => {
  const rule = enforceLayeredImports({
    root: ROOT,
    layers: [
      { name: 'domain', paths: ['src/domain/**/*.ts'] },
      { name: 'adapters', paths: ['src/adapters/**/*.ts'] },
    ],
  })
  const result = await rule(write("import { x } from '../adapters/x.js'\n"), onDisk(undefined))
  assert.equal(result.kind, 'violation')
})

// ── Windows paths (#256 review) ───────────────────────────────────

test('JS: a Windows drive path resolves under its drive, not under cwd', async () => {
  const rule = enforceLayeredImports({
    root: 'C:\\repo',
    layers: [
      { name: 'domain', paths: ['src/domain/**'] },
      { name: 'adapters', paths: ['src/adapters/**'] },
    ],
    aliases: { '@/*': 'src/*' },
  })
  for (const path of ['C:/repo/src/domain/a.ts', 'C:\\repo\\src\\domain\\a.ts']) {
    for (const spec of ['../adapters/db', '@/adapters/db']) {
      const result = await rule(write(`import x from '${spec}'\n`, path), onDisk(undefined))
      assert.equal(result.kind, 'violation', `${path} ${spec}`)
    }
  }
  const lower = await rule(
    write("import x from '../domain/order'\n", 'C:/repo/src/adapters/db.ts'),
    onDisk(undefined),
  )
  assert.equal(lower.kind, 'pass')
})

// ── More forms (#256 review) ──────────────────────────────────────

test('JS: a template literal with no substitution is a constant specifier', async () => {
  assert.equal((await verdict('const db = await import(`../adapters/db`)\n')).kind, 'violation')
  assert.equal((await verdict('const db = require(`../adapters/db`)\n')).kind, 'violation')
  assert.equal((await verdict('const s = `../adapters/db`\n')).kind, 'pass')
})

test('JS: a triple-slash reference path counts as an import', async () => {
  const result = await verdict('/// <reference path="../adapters/globals.d.ts" />\nexport const x = 1\n')
  assert.equal(result.kind, 'violation')
  const types = await verdict('/// <reference types="node" />\nexport const x = 1\n')
  assert.equal(types.kind, 'pass')
})

// ── JSX text (#256 review) ────────────────────────────────────────

const tsx = (content: string) => verdict(content, `${ROOT}/src/domain/view.tsx`)

test('JSX: a closing tag is not a regex literal', async () => {
  const result = await tsx(
    "export const A = () => <div>ok</div>; import { save } from '../adapters/db'\n",
  )
  assert.equal(result.kind, 'violation')
})

test('JSX: a glob in element text does not hide the rest of the file', async () => {
  const result = await tsx(
    ["export const A = () => <p>src/*.ts</p>", "import { save } from '../adapters/db'"].join('\n'),
  )
  assert.equal(result.kind, 'violation')
})

test('JSX: a lone backtick in element text does not hide the rest of the file', async () => {
  const result = await tsx(
    ["export const A = () => <p>press ` to open</p>", "import { save } from '../adapters/db'"].join('\n'),
  )
  assert.equal(result.kind, 'violation')
})

test('JS: a directory-only layer glob places the files under it (#256 second review)', async () => {
  const rule = enforceLayeredImports({
    root: ROOT,
    layers: [
      { name: 'domain', paths: ['src/domain'] },
      { name: 'adapters', paths: ['src/adapters/'] },
    ],
  })
  const result = await rule(write("import { x } from '../adapters/x'\n"), onDisk(undefined))
  assert.equal(result.kind, 'violation')
  const grouped = enforceLayeredImports({
    root: ROOT,
    layers: [
      { name: 'core', paths: ['src/{domain,core}'] },
      { name: 'adapters', paths: ['src/adapters'] },
    ],
  })
  const fromGroup = await grouped(write("import { x } from '../adapters/x'\n"), onDisk(undefined))
  assert.equal(fromGroup.kind, 'violation', 'a brace group of directories places the files under each')
})

// ── Postfix operators before a division (#256 second review) ──────

test('JS: a division after a TS non-null `!` is not a regex', async () => {
  const result = await verdict(
    [
      'export function label(n: number | undefined, d: number) {',
      '  return `${(n! / d) * 100}%`',
      '}',
      "import { save } from '../adapters/db'",
      'export const greeting = `hi`',
    ].join('\n'),
  )
  assert.equal(result.kind, 'violation')
})

test('JS: a division after postfix ++ inside a template substitution is not a regex', async () => {
  const result = await verdict(
    [
      'export function half(i: number) {',
      '  return `${i++ / 2}`',
      '}',
      "import { save } from '../adapters/db'",
      'export const t = `x`',
    ].join('\n'),
  )
  assert.equal(result.kind, 'violation')
})

test('JS: a division after postfix ++ or -- on one line is not a regex', async () => {
  const plus = await verdict("let i = 0; const h = i++ / 2; import { save } from '../adapters/db'\n")
  assert.equal(plus.kind, 'violation')
  const minus = await verdict("let i = 0; const h = a[0]-- / 2; import { save } from '../adapters/db'\n")
  assert.equal(minus.kind, 'violation')
})

test('JS: a spaced postfix ++ before a division is not a regex (#256 third check)', async () => {
  const oneLine = await verdict("let n = a ++ / 2; import {x} from '../adapters/db'\n")
  assert.equal(oneLine.kind, 'violation')
  const tabbed = await verdict("let n = a\t-- / 2; import {x} from '../adapters/db'\n")
  assert.equal(tabbed.kind, 'violation')
  const crossLine = await verdict("n = a ++ / b + `/${c}`\nimport {x} from '../adapters/db'\n``\n")
  assert.equal(crossLine.kind, 'violation')
})

test('JS: ++ on the next line is a prefix, so a regex after it still hides its quote', async () => {
  const result = await verdict("let n = a\n++/'/.lastIndex; import {x} from '../adapters/db'\n")
  assert.equal(result.kind, 'violation')
})

for (const word of ['in', 'of', 'return', 'delete', 'typeof']) {
  test(`JS: a property named ${word} is an operand, so the next / divides (#256 third check)`, async () => {
    const dot = await verdict(`const r = o.${word} / 2; import { save } from '../adapters/db'\n`)
    assert.equal(dot.kind, 'violation', `o.${word}`)
    const optional = await verdict(`const r = o?.${word} / 2; import { save } from '../adapters/db'\n`)
    assert.equal(optional.kind, 'violation', `o?.${word}`)
  })
}

test('JS: a prefix ! still starts a regex, so its quote hides nothing', async () => {
  const bang = await verdict("const ok = !/'/.test(s); import { save } from '../adapters/db'\n")
  assert.equal(bang.kind, 'violation')
  const keyword = await verdict("if (!x) return !/'/.test(s); import { save } from '../adapters/db'\n")
  assert.equal(keyword.kind, 'violation')
})

// ── Performance (#256 review) ─────────────────────────────────────

for (const [label, unit] of [
  ['unclosed block comments', '/* '],
  ['unclosed backticks', '\\`'],
  ['lone backticks', '`'],
] as const) {
  test(`JS: 1 MB of ${label} is scanned in well under a second`, async () => {
    const big = unit.repeat(Math.ceil(1_000_000 / unit.length))
    const started = performance.now()
    await verdict(big)
    const took = performance.now() - started
    assert.ok(took < 1000, `took ${Math.round(took)} ms`)
  })
}

test('JS: a 1 MB file with many slashes is scanned in well under a second', async () => {
  const line = 'const r = a / b / c; const s = /x\\/y/g.test(t) ? 1 : 2 // note\n'
  const big = line.repeat(Math.ceil(1_000_000 / line.length)) + "import { save } from '../adapters/db'\n"
  const started = performance.now()
  const result = await verdict(big)
  const took = performance.now() - started
  assert.equal(result.kind, 'violation')
  assert.ok(took < 1000, `took ${Math.round(took)} ms`)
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
