// Regression cases for the JS/TS preset's free core-purity screens
// (issue #251): JS_AMBIENT_EFFECT_PATTERNS (net-new ambient effects)
// and KNOWN_INFRASTRUCTURE_IMPORTS (infrastructure imports). Each form
// the issue lists has a positive case, and each near-miss that must
// stay clean has a negative one: false positives block real core code.
import assert from 'node:assert/strict'
import test from 'node:test'

import type { RuleContext } from '@nizos/probity'

import { KNOWN_INFRASTRUCTURE_IMPORTS } from '../presets/js.ts'
import { introducedPatterns, JS_AMBIENT_EFFECT_PATTERNS } from './gates.ts'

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
