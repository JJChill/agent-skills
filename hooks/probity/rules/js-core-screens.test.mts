// Regression cases for the JS/TS preset's free core-purity screens
// (issue #251): JS_AMBIENT_EFFECT_PATTERNS (net-new ambient effects)
// and KNOWN_INFRASTRUCTURE_IMPORTS (infrastructure imports). Each form
// the issue lists has a positive case, and each near-miss that must
// stay clean has a negative one: false positives block real core code.
import assert from 'node:assert/strict'
import test from 'node:test'

import type { RuleContext } from '@nizos/probity'

import { jsRuleEntries, KNOWN_INFRASTRUCTURE_IMPORTS } from '../presets/js.ts'
import {
  forbidNewAmbientEffects,
  introducedPatterns,
  JS_AMBIENT_EFFECT_PATTERNS,
} from './gates.ts'
import { isRuleBlock } from './scoping.ts'

const noopCtx: RuleContext = {
  readFile: async () => ({ kind: 'absent' }),
}

async function ambientHits(content: string): Promise<string[]> {
  return introducedPatterns(
    { path: '/repo/src/core/x.ts', content },
    noopCtx,
    JS_AMBIENT_EFFECT_PATTERNS,
  )
}

// ── JS_AMBIENT_EFFECT_PATTERNS ─────────────────────────────────────

const AMBIENT_POSITIVES: [string, string][] = [
  // Existing forms, kept.
  ['const t = Date.now()', 'Date.now()'],
  ['const d = new Date()', 'new Date() (argless)'],
  ['const r = Math.random()', 'Math.random()'],
  ['const id = crypto.randomUUID()', 'crypto.randomUUID()'],
  ['const v = process.env.API_URL', 'process.env'],
  // Browser I/O globals.
  ['const res = await fetch(url)', 'fetch()'],
  ['fetch("/log", { method: "POST" })', 'fetch()'],
  ['return fetch (url).then((r) => r.json())', 'fetch()'],
  ['const r = cached ? stale : await fetch(url)', 'fetch()'],
  ['const r = online ? fetch(url) : cached', 'fetch()'],
  ['const r = online ? await fetch(url) : cached', 'fetch()'],
  ['const r = await globalThis.fetch(url)', 'fetch()'],
  ['self.fetch(url)', 'fetch()'],
  ['globalThis.localStorage.clear()', 'localStorage'],
  ['const req = indexedDB.open("db")', 'indexedDB'],
  ['localStorage.setItem("k", v)', 'localStorage'],
  ['const s = sessionStorage.getItem("k")', 'sessionStorage'],
  ['const ws = new WebSocket(url)', 'new WebSocket()'],
  ['const xhr = new XMLHttpRequest()', 'new XMLHttpRequest()'],
  ['const lang = navigator.language', 'navigator.*'],
  ['document.title = "x"', 'document.*'],
  ['const el = document.getElementById("a")', 'document.*'],
  ['window.addEventListener("resize", f)', 'window.*'],
  ['const w = window?.innerWidth', 'window.*'],
  // Clock and randomness the issue adds.
  ['const t0 = performance.now()', 'performance.now()'],
  ['crypto.getRandomValues(buf)', 'crypto.getRandomValues()'],
  ['globalThis.crypto.getRandomValues(buf)', 'crypto.getRandomValues()'],
  // Bare, un-called references: the effect happens later, elsewhere.
  ['const r = Math.random', 'Math.random (uncalled reference)'],
  ['const now = Date.now', 'Date.now (uncalled reference)'],
  ['const clock = { now: Date.now }', 'Date.now (uncalled reference)'],
  ['const tick = performance.now', 'performance.now (uncalled reference)'],
  // Shadowing a global is flagged too: the screen has no scope analysis.
  ['const fetch = makeFetcher(); fetch(url)', 'fetch()'],
]

for (const [content, label] of AMBIENT_POSITIVES) {
  test(`ambient screen flags ${JSON.stringify(content)} as ${label}`, async () => {
    const hits = await ambientHits(content)
    assert.ok(hits.includes(label), `expected ${label}, got ${JSON.stringify(hits)}`)
  })
}

const AMBIENT_NEGATIVES: string[] = [
  // Properties and methods that only share a name with a global.
  'const r = await client.fetch(url)',
  'const r = await this.fetch(url)',
  'const r = await api?.fetch(url)',
  'const u = await fetchUser(id)',
  'const u = await refetch()',
  'class Repo {\n  fetch() {\n    return this.items\n  }\n}',
  'class Repo {\n  async fetch(id: string): Promise<Item> {\n    return this.items[id]\n  }\n}',
  'class Repo {\n  fetch(filter: (i: Item) => boolean): Item[] {\n    return []\n  }\n}',
  'const port = { fetch(id) { return id } }',
  'function fetch(id: string) { return id }',
  'type Port = { fetch(id: string): Promise<Item> }',
  'interface Port {\n  fetch(id: string): Promise<Item>\n  fetch(id: string, opts: { deep: boolean }): Item\n}',
  'abstract class Repo {\n  abstract fetch(id: string): Item\n}',
  'const t = foo.globalThis.fetch(url)',
  'const t = this.document.title',
  'const t = myDocument.title',
  'const d = foo.document.body',
  'const w = foo.window',
  'const w = foo.window.size',
  'const n = this.navigator.route()',
  'const s = state.localStorage',
  'const s = mySessionStorage.get()',
  'const db = this.indexedDB',
  'const t = clock.performance.now()',
  'const r = rng.getRandomValues(buf)',
  'type Conn = WebSocket',
  'const c = new WebSocketish()',
  'const x = new XMLHttpRequestUpload()',
  // Near-misses of the uncalled-reference forms.
  'const r = Math.randomInt(10)',
  'const x = Math.randomness',
  'const d = Date.nowish',
  'type Clock = { now: typeof Date.now }',
  'type Rng = typeof Math.random',
  'let tick: typeof performance.now',
  'const t = clock.now()',
  'const t = DateTime.now()',
  // Mentions without access.
  'if (typeof window === "undefined") return',
  'const documentId = doc.id',
]

for (const content of AMBIENT_NEGATIVES) {
  test(`ambient screen passes ${JSON.stringify(content)}`, async () => {
    assert.deepEqual(await ambientHits(content), [])
  })
}

test('ambient screen counts the called and uncalled forms separately', async () => {
  assert.deepEqual(await ambientHits('const a = Math.random()'), ['Math.random()'])
  assert.deepEqual(await ambientHits('const a = Date.now()'), ['Date.now()'])
  assert.deepEqual(await ambientHits('const a = performance.now()'), [
    'performance.now()',
  ])
})

// ── KNOWN_INFRASTRUCTURE_IMPORTS ───────────────────────────────────

const INFRA_POSITIVES: string[] = [
  // Existing form, kept.
  "import { readFile } from 'fs'",
  "import { readFile } from 'node:fs'",
  "import express from 'express'",
  'import { Pool } from "pg"',
  "export { S3Client } from '@aws-sdk/client-s3'",
  // Side-effect, dynamic and CommonJS forms.
  "import 'fs'",
  'import "node:fs"',
  "const fs = await import('fs')",
  "const fs = await import ( 'node:fs/promises' )",
  "const fs = require('fs')",
  "const { exec } = require ( 'child_process' )",
  "import fs = require('node:fs')",
  // Subpaths.
  "import { readFile } from 'fs/promises'",
  "import { readFile } from 'node:fs/promises'",
  "import { spawn } from 'child_process'",
  "import { spawn } from 'node:child_process'",
  "import { promisify } from 'node:child_process/promises'",
  "import { Router } from 'express/lib/router'",
  // node:os and os.
  "import { hostname } from 'node:os'",
  "import os from 'os'",
  // Browser storage wrappers.
  "import { openDB } from 'idb'",
  "import { openDB } from 'idb/with-async-ittr'",
  "import Dexie from 'dexie'",
]

for (const content of INFRA_POSITIVES) {
  test(`infrastructure screen flags ${JSON.stringify(content)}`, () => {
    assert.ok(KNOWN_INFRASTRUCTURE_IMPORTS.test(content))
  })
}

const INFRA_NEGATIVES: string[] = [
  "import { Clock } from './ports/clock'",
  "import { fs } from './fs'",
  "import { x } from '../fs/promises'",
  "import fse from 'fs-extra'",
  "import { a } from 'osmosis'",
  "import { a } from 'pg-format-like'",
  "import { a } from 'idbx'",
  "import { a } from 'dexie-ish'",
  "import { a } from '@acme/fs'",
  "import { join } from 'node:path'",
  "import { join } from 'path'",
  "const m = await import('./adapters/fs')",
  "const m = require('./fs')",
  'const label = "imported from"',
]

for (const content of INFRA_NEGATIVES) {
  test(`infrastructure screen passes ${JSON.stringify(content)}`, () => {
    assert.equal(KNOWN_INFRASTRUCTURE_IMPORTS.test(content), false)
  })
}

// ── PR #254 review ─────────────────────────────────────────────────

const REVIEW_AMBIENT_POSITIVES: [string, string][] = [
  // The global prefixes count for navigator/document/window too.
  ['const up = globalThis.navigator.onLine', 'navigator.*'],
  ['const t = globalThis.document.title', 'document.*'],
  ['const w = self.window.innerWidth', 'window.*'],
  // fetch call forms the first cut missed.
  ['const r = await fetch?.(url)', 'fetch()'],
  ['const r = await fetch!(url)', 'fetch()'],
  ['const r = cond ? void fetch(a) : b', 'fetch()'],
  ['const r = fetch(url)\n{\n  log(r)\n}', 'fetch()'],
  ['const f = globalThis.fetch', 'fetch (uncalled reference)'],
  ['const f = window.fetch.bind(window)', 'fetch (uncalled reference)'],
  // Storage access is still caught next to the new exclusions.
  ['const v = localStorage.getItem(k)', 'localStorage'],
  ['const s = ok ? sessionStorage.getItem(k) : null', 'sessionStorage'],
  // A binding of a different name doesn't hide the global.
  ['const windowSize = 3\nconst w = window.innerWidth', 'window.*'],
  ['function f(win: Window) { return window.innerWidth }', 'window.*'],
  ['if (window.matchMedia) {\n  go()\n}', 'window.*'],
  ['const o = { window: 3 }\nconst w = window.innerWidth', 'window.*'],
  ['track(window, "resize")\nconst w = window.innerWidth', 'window.*'],
]

for (const [content, label] of REVIEW_AMBIENT_POSITIVES) {
  test(`review: ambient screen flags ${JSON.stringify(content)} as ${label}`, async () => {
    const hits = await ambientHits(content)
    assert.ok(hits.includes(label), `expected ${label}, got ${JSON.stringify(hits)}`)
  })
}

const REVIEW_AMBIENT_NEGATIVES: string[] = [
  // A full stop ending prose isn't member access.
  "throw new DomainError('Could not find the document.')",
  '// Rejects bookings outside the cancellation window.',
  ' * Returns the latest version of the document.',
  '`Retry after the rate-limit window...`',
  // The file binds the name itself.
  'function withinWindow(window: TimeWindow, t) { return t >= window.start }',
  'for (const window of windows) total += window.size',
  'function sign(document: Doc) { return { ...document, id: document.id } }',
  'const document = load(id)\nreturn document.title',
  'let navigator = makeNavigator()\nnavigator.go(1)',
  'const { window } = booking\nreturn window.end',
  'const { start, window } = booking\nreturn window.end',
  'const [document] = docs\nreturn document.id',
  'const ends = windows.map((window) => window.end)',
  'const ends = windows.map(window => window.end)',
  'class Svc {\n  check(window, t) {\n    return window.start <= t\n  }\n}',
  'try { go() } catch (document) { log(document.message) }',
  // Method definitions with deeper nested parameters.
  'class R {\n  async fetch(\n    id: string,\n    onProgress: (e: (p: number) => void) => void,\n  ): Promise<Item> {\n    return this.items[id]\n  }\n}',
  'class R { fetch(id = makeId(a(b))) { return id } }',
  // Storage names as keys, types, strings and imports.
  "type Backend = 'localStorage' | 'memory'",
  'const caps = { localStorage: true }',
  'interface Caps { localStorage: boolean; sessionStorage?: boolean }',
  "import { localStorage } from '../ports/storage'",
  "import { indexedDB, sessionStorage as s } from '../ports/storage'",
  // typeof through a global prefix.
  'let tick: typeof globalThis.performance.now',
  'type Now = typeof globalThis.Date.now',
]

for (const content of REVIEW_AMBIENT_NEGATIVES) {
  test(`review: ambient screen passes ${JSON.stringify(content)}`, async () => {
    assert.deepEqual(await ambientHits(content), [])
  })
}

test('review: the ambient screen stays fast on long adversarial lines', async () => {
  const lines = [
    'fetch(' + '('.repeat(5000) + 'a'.repeat(50000),
    'fetch(' + 'a('.repeat(20000),
    ('x ? fetch(' + '(a)'.repeat(50) + ') ').repeat(2000),
    'fetch(' + '((('.repeat(3000) + ')))'.repeat(3000) + ' {',
    'fetch('.repeat(20000),
    // The binding detector for navigator/document/window.
    'const { a '.repeat(20000) + 'window.x',
    '(' + 'a, '.repeat(30000) + ' window.x',
    '(a, b) '.repeat(20000) + 'window.x',
    'catch ( '.repeat(20000) + 'document.x',
    // The storage import-braces exclusion.
    'import { ' + 'a, '.repeat(30000) + 'localStorage',
  ]
  for (const line of lines) {
    const start = performance.now()
    await ambientHits(line)
    const ms = performance.now() - start
    assert.ok(ms < 500, `took ${ms.toFixed(0)}ms on a ${line.length}-char line`)
  }
})

test('review: the JS deny text says to rename a local that shadows a global', async () => {
  const rule = forbidNewAmbientEffects({ patterns: JS_AMBIENT_EFFECT_PATTERNS })
  const result = await rule(
    { kind: 'write', path: '/repo/src/core/x.ts', content: 'const fetch = make()\nfetch(u)\n' },
    noopCtx,
  )
  assert.equal(result.kind, 'violation')
  assert.match((result as { reason: string }).reason, /shadows the global.*rename/i)
})

// Delta behaviour through the real rule.
function ctxWith(before: string): RuleContext {
  return { readFile: async () => ({ kind: 'present', content: before }) }
}

test('review: an existing window.x plus an edit elsewhere passes', async () => {
  const rule = forbidNewAmbientEffects({ patterns: JS_AMBIENT_EFFECT_PATTERNS })
  const before = 'export const w = () => window.innerWidth\nexport const a = 1\n'
  const after = 'export const w = () => window.innerWidth\nexport const a = 2\n'
  const result = await rule({ kind: 'write', path: '/repo/src/core/x.ts', content: after }, ctxWith(before))
  assert.equal(result.kind, 'pass')
})

test('review: a second window.x in a file that had one blocks', async () => {
  const rule = forbidNewAmbientEffects({ patterns: JS_AMBIENT_EFFECT_PATTERNS })
  const before = 'export const w = () => window.innerWidth\n'
  const after = before + 'export const h = () => window.innerHeight\n'
  const result = await rule({ kind: 'write', path: '/repo/src/core/x.ts', content: after }, ctxWith(before))
  assert.equal(result.kind, 'violation')
  assert.match((result as { reason: string }).reason, /window\.\*/)
})

test('review: an added fetch() blocks and names only the new effect', async () => {
  const rule = forbidNewAmbientEffects({ patterns: JS_AMBIENT_EFFECT_PATTERNS })
  const before = 'const t = Date.now()\n'
  const after = before + 'const r = await fetch(url)\n'
  const result = await rule({ kind: 'write', path: '/repo/src/core/x.ts', content: after }, ctxWith(before))
  assert.equal(result.kind, 'violation')
  assert.match((result as { reason: string }).reason, /fetch\(\)/)
  assert.doesNotMatch((result as { reason: string }).reason, /Date\.now/)
})

// The import screen as jsRuleEntries wires it.
function coreImportScreen() {
  for (const entry of jsRuleEntries()) {
    if (!isRuleBlock(entry)) continue
    if (!(entry.files as readonly string[] | undefined)?.includes('src/core/**')) continue
    const rule = entry.rules?.find((r) => r.name === 'forbidContentPattern')
    if (rule) return rule
  }
  throw new Error('no forbidContentPattern on coreGlobs')
}

test('review: jsRuleEntries blocks a core write that requires fs/promises', async () => {
  const result = await coreImportScreen()(
    { kind: 'write', path: '/repo/src/core/x.ts', content: "const fs = require('fs/promises')\n" },
    noopCtx,
  )
  assert.equal(result.kind, 'violation')
})

test('review: jsRuleEntries passes a core write importing node:path', async () => {
  const result = await coreImportScreen()(
    { kind: 'write', path: '/repo/src/core/x.ts', content: "import { join } from 'node:path'\n" },
    noopCtx,
  )
  assert.equal(result.kind, 'pass')
})

const REVIEW_INFRA_POSITIVES: string[] = [
  "import WebSocket from 'ws'",
  "import localforage from 'localforage'",
  "const { WebSocketServer } = require('ws')",
]
for (const content of REVIEW_INFRA_POSITIVES) {
  test(`review: infrastructure screen flags ${JSON.stringify(content)}`, () => {
    assert.ok(KNOWN_INFRASTRUCTURE_IMPORTS.test(content))
  })
}

const REVIEW_INFRA_NEGATIVES: string[] = [
  // A method named require/import is not a module load.
  "x.require('fs')",
  "loader.import('fs')",
  "$require('fs')",
  "import { a } from 'wsx'",
]
for (const content of REVIEW_INFRA_NEGATIVES) {
  test(`review: infrastructure screen passes ${JSON.stringify(content)}`, () => {
    assert.equal(KNOWN_INFRASTRUCTURE_IMPORTS.test(content), false)
  })
}

// ── PR #254 second review ──────────────────────────────────────────

const REVIEW2_AMBIENT_POSITIVES: [string, string][] = [
  // B1: a binding in a comment, string or template doesn't count.
  ['// let document\ndocument.cookie = "x"', 'document.*'],
  ['/* let navigator */\nnavigator.sendBeacon("u")', 'navigator.*'],
  ['const s = "const document = 1"\ndocument.cookie = "x"', 'document.*'],
  ["const s = 'let window'\nwindow.open()", 'window.*'],
  ['const s = `var window`\nwindow.open()', 'window.*'],
  // A local aliasing the global is not a domain binding.
  ['const document = globalThis.document\ndocument.cookie = "x"', 'document.*'],
  ['const { navigator } = globalThis\nnavigator.sendBeacon("u")', 'navigator.*'],
  // R2: a parameter in a type-only declaration binds nothing at runtime.
  ['interface R { render(document: Doc): void }\ndocument.title = "x"', 'document.*'],
  ['type H = (e: Event, window?: Win) => void\nwindow.open()', 'window.*'],
  [
    'type H =\n  | ((window: Win) => void)\n  | null\nwindow.open()',
    'window.*',
  ],
  ['declare function f(document: Doc): void\ndocument.title = "x"', 'document.*'],
  ['export interface P {\n  go(navigator: Nav): void\n}\nnavigator.sendBeacon("u")', 'navigator.*'],
  // A real binding still doesn't hide storage or fetch.
  ['function f(window: W) { return localStorage.getItem(window.key) }', 'localStorage'],
  ['function f(document: D) { return fetch(document.url) }', 'fetch()'],
  // Non-blocking: a ternary colon isn't a key colon.
  ['const s = ok ? localStorage : memory', 'localStorage'],
  ['const s = ok ? sessionStorage : memory', 'sessionStorage'],
  // Non-blocking: more forms between ? and fetch.
  ['const r = a ? x || fetch(u) : b', 'fetch()'],
  ['const r = a ? !fetch(u) : b', 'fetch()'],
  ['const r = a ? (await fetch(u)) : b', 'fetch()'],
]

for (const [content, label] of REVIEW2_AMBIENT_POSITIVES) {
  test(`review 2: ambient screen flags ${JSON.stringify(content)} as ${label}`, async () => {
    const hits = await ambientHits(content)
    assert.ok(hits.includes(label), `expected ${label}, got ${JSON.stringify(hits)}`)
  })
}

const REVIEW2_AMBIENT_NEGATIVES: string[] = [
  // A real binding next to a type-only one still counts.
  'interface R { render(document: Doc): void }\nfunction sign(document: Doc) { return document.id }',
  // A string after the binding doesn't undo it.
  'const window = pick(w)\nlog("the window.")\nreturn window.end',
  // Non-blocking: a ternary over a type member or key stays clean.
  'type Caps = { a?: string; localStorage: boolean }',
  'const o = ok ? { localStorage: true } : null',
  'const s = a ? b : { sessionStorage: 1 }',
  // Non-blocking: typeof on the member and storage patterns.
  'if (typeof localStorage === "undefined") return',
  'type T = typeof window.location',
  'type D = typeof globalThis.document.body',
  'let n: typeof navigator.language',
]

for (const content of REVIEW2_AMBIENT_NEGATIVES) {
  test(`review 2: ambient screen passes ${JSON.stringify(content)}`, async () => {
    assert.deepEqual(await ambientHits(content), [])
  })
}

// B2: a write can't exempt itself; the binding has to be there before.
const EXISTING = '/repo/src/core/x.ts'

async function verdict(before: string | undefined, after: string) {
  const rule = forbidNewAmbientEffects({ patterns: JS_AMBIENT_EFFECT_PATTERNS })
  const ctx: RuleContext =
    before === undefined
      ? noopCtx
      : { readFile: async () => ({ kind: 'present', content: before }) }
  return rule({ kind: 'write', path: EXISTING, content: after }, ctx)
}

test('review 2: a commented binding added by the write does not exempt it', async () => {
  const result = await verdict(
    'document.title="a"\n',
    '// const document\ndocument.title="a"\ndocument.cookie="b"\n',
  )
  assert.equal(result.kind, 'violation')
})

test('review 2: a real binding added to a file that used the global does not exempt it', async () => {
  const result = await verdict(
    'document.title="a"\n',
    'const document = load()\ndocument.title="a"\ndocument.cookie="b"\n',
  )
  assert.equal(result.kind, 'violation')
})

test('review 2: a binding that was already there keeps the file exempt', async () => {
  const before = 'function sign(document: Doc) { return document.id }\n'
  const after = 'function sign(document: Doc) { return { id: document.id, v: document.version } }\n'
  assert.equal((await verdict(before, after)).kind, 'pass')
})

test('review 2: a file that never used the global may introduce a local', async () => {
  const before = 'export const a = 1\n'
  const after = before + 'export function sign(document: Doc) { return document.id }\n'
  assert.equal((await verdict(before, after)).kind, 'pass')
})

test('review 2: a new file with a real binding is exempt', async () => {
  const after = 'export function sign(document: Doc) { return document.id }\n'
  assert.equal((await verdict(undefined, after)).kind, 'pass')
})

test('review 2: removing the only binding does not count existing uses as new', async () => {
  const before = 'function f(document: Doc) {\n  return document.id\n}\n'
  const after = 'function f(doc: Doc) {\n  return document.id\n}\n'
  assert.equal((await verdict(before, after)).kind, 'pass')
})

test('review 2: removing the binding and adding a use blocks', async () => {
  const before = 'function f(document: Doc) {\n  return document.id\n}\n'
  const after = 'function f(doc: Doc) {\n  return document.id + document.cookie\n}\n'
  assert.equal((await verdict(before, after)).kind, 'violation')
})

test('review 2: the deny text says a binding file gets no DOM screening through that name', async () => {
  const result = await verdict(undefined, 'document.title = "x"\n')
  assert.equal(result.kind, 'violation')
  assert.match(
    (result as { reason: string }).reason,
    /binds `window`, `document` or `navigator`.*no screening/,
  )
})

// R1: 1 MB inputs that made the storage and binding regexes quadratic.
test('review 2: the ambient screen stays fast on 1 MB adversarial inputs', async () => {
  const MB = 1_000_000
  const lines = [
    'localStorage '.repeat(MB / 13),
    '(' + ' '.repeat(MB) + 'window.x',
    'catch (' + ' '.repeat(MB) + 'window.x',
    '(' + 'window,'.repeat(MB / 7) + 'window.x',
    '(' + 'a, '.repeat(MB / 3) + 'window.x',
    'import { ' + 'a, '.repeat(MB / 3) + 'localStorage',
    '? ' + ' '.repeat(MB) + 'fetch(x) : y',
    ('a ? ' + 'x || '.repeat(50)).repeat(MB / 254) + 'fetch(u)',
    ('ok ? ' + 'b '.repeat(100)).repeat(MB / 205) + 'localStorage',
    'interface I {' + ' a: b;'.repeat(MB / 6) + '\nwindow.x',
    'type T = ' + '('.repeat(MB) + '\nwindow.x',
    '"'.repeat(MB) + '\nwindow.x',
    '/*' + ' '.repeat(MB) + '\nwindow.x',
    '`' + '${'.repeat(MB / 2) + '\nwindow.x',
  ]
  for (const line of lines) {
    const start = performance.now()
    await ambientHits(line)
    const ms = performance.now() - start
    assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms on ${JSON.stringify(line.slice(0, 30))}…`)
  }
})

// ── PR #254 third review ───────────────────────────────────────────

const REVIEW3_AMBIENT_POSITIVES: [string, string][] = [
  // A quote in a regex literal doesn't pair with a string's quote.
  ['const re = /"/; const s = "const document = 1";\ndocument.cookie = \'x\'', 'document.*'],
  ['const re = /[/"]/; const s = "let document"\ndocument.title = 1', 'document.*'],
  ['function f(s) { return /"/.test(s) }\nconst t = "let window"\nwindow.open()', 'window.*'],
  ['const re = x ? /\'/g : null; const s = \'var navigator\'\nnavigator.sendBeacon("u")', 'navigator.*'],
  // A regex body is not code either.
  ['const re = /const document = 1/\ndocument.cookie = "x"', 'document.*'],
  // A nested template doesn't end the outer one early.
  ['const s = `${`const document = 1`}`;\ndocument.cookie = \'x\'', 'document.*'],
  ['const s = `a ${b ? `x` : `y`} const window = 1`\nwindow.open()', 'window.*'],
  ['const s = `${ { a: "}" }.a } let navigator`\nnavigator.sendBeacon("u")', 'navigator.*'],
]

for (const [content, label] of REVIEW3_AMBIENT_POSITIVES) {
  test(`review 3: ambient screen flags ${JSON.stringify(content)} as ${label}`, async () => {
    const hits = await ambientHits(content)
    assert.ok(hits.includes(label), `expected ${label}, got ${JSON.stringify(hits)}`)
  })
}

const REVIEW3_AMBIENT_NEGATIVES: string[] = [
  // Division is not a regex, so the binding after it stays code.
  'const r = a / b; const window = pick(w) / 2\nreturn window.size',
  'const r = (a) / 2; const document = load(r) / 1\nreturn document.id',
  'const r = arr[0] / 2; let navigator = make()\nnavigator.go(1)',
  // Code after a nested template is still code.
  'const s = `${`x`}`; const window = pick(w)\nreturn window.size',
  'const s = `${a}`; const document = load()\nreturn document.id',
]

for (const content of REVIEW3_AMBIENT_NEGATIVES) {
  test(`review 3: ambient screen passes ${JSON.stringify(content)}`, async () => {
    assert.deepEqual(await ambientHits(content), [])
  })
}

// Runs of line breaks in a type statement, and the other scans of the
// blanker, stay linear at 1 MB.
test('review 3: the blanker stays fast on 1 MB adversarial inputs', async () => {
  const MB = 1_000_000
  const lines = [
    'type A = B' + '\n'.repeat(MB) + '| C\ndocument.x',
    'interface A' + '\n'.repeat(MB) + '.x\ndocument.x',
    'declare const a: B' + '\n'.repeat(MB) + '| C\ndocument.x',
    'type A = B' + ' \n'.repeat(MB / 2) + '& C\ndocument.x',
    'type A' + ' '.repeat(MB) + '\ndocument.x',
    'type A' + ' '.repeat(MB) + '<' + ' '.repeat(100) + '\ndocument.x',
    'x =/['.repeat(MB / 5) + '\ndocument.x',
    '(/'.repeat(MB / 2) + '\ndocument.x',
    '`${'.repeat(MB / 3) + '\ndocument.x',
    '`${`'.repeat(MB / 4) + '\ndocument.x',
    'return' + ' '.repeat(MB) + '/x\ndocument.x',
  ]
  for (const line of lines) {
    const start = performance.now()
    await ambientHits(line)
    const ms = performance.now() - start
    assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms on ${JSON.stringify(line.slice(0, 30))}…`)
  }
})
