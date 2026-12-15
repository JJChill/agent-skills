// Coverage for issue #297: the implementation-word screen that the
// acceptance-language fast paths run before passing a write without the
// judge. It matched whole words only, so `@api_v2`, `@APIs` and
// `@clickable` went through unjudged. It now breaks text into words
// (separators, camel case, letters against digits) and matches each word
// exactly or as a plural, with `click` and `mock` matched as stems.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Rule, RuleContext, RuleResult } from '@nizos/probity'

import { mechanismWordIn, namesMechanism, withAcceptanceLanguageFastPath, withNoWordingChangeFastPath } from './acceptance-language.ts'

// The issue's table: text it reported missed, then text already screened.
const MISSED = [
  '@api_v2',
  '@apiV2',
  '@APIs',
  '@headers',
  '@clickable',
  '@mocked',
  '@REST',
  '@db',
  '@grpc',
  '@webhook',
  '# calls the REST APIs',
  '# via the db',
]
const SCREENED = ['@api-v2', '@ui.button', '@rest/endpoint', '@database', '# mocked server']

// Domain words that hold a listed word and must still pass: a miss in
// the single-test fast path costs a judge call on an ordinary test.
// `rests`: REST takes no plural, and "the balance rests" is a verb.
// `apiary`: a beehive, not a form of `api`; only `api` and `apis` match.
// `adb`, `dbl`: other words, not forms of `db`; `adb` (the Android tool)
// is implementation language but is left to the judge's full read.
const NOT_MECHANISM = ['restore', 'interest', 'capital', 'restaurant', 'the balance rests', 'apiary', 'adb', 'dbl']

const BAKERY = `Feature: Ordering bread

  # Orders close at noon.
  @wip
  Scenario: A loaf ordered before noon is baked the same day
    Given a baker with an open oven
    Then the loaf is ready the same afternoon
`

const SPEC = `package com.example.acceptance

import kotlin.test.Test

class BakerySpec {
    // A loaf ordered before noon is baked the same day.
    @Test
    fun sameDayLoaf() {
    }
}
`

/** The table's text as a Gherkin tag or comment line. */
function gherkinLine(text: string): string {
  return text
}

/** The table's text as a Kotlin comment. */
function kotlinComment(text: string): string {
  return `// ${text.replace(/^# /, '')}`
}

/** SPEC with one more `@Test`, led by a comment holding `text`. */
function oneMoreTest(text: string): string {
  return SPEC.replace(
    '    }\n}\n',
    `    }\n\n    ${kotlinComment(text)}\n    @Test\n    fun secondLoaf() {\n    }\n}\n`,
  )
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

function readsAs(content: string): RuleContext {
  return { readFile: async () => ({ kind: 'present', content }) }
}

async function run(wrap: (rule: Rule) => Rule, path: string, before: string, after: string) {
  const spy = judgeSpy()
  const result: RuleResult = await wrap(spy.rule)({ kind: 'write', path, content: after }, readsAs(before))
  return { judged: spy.calls() === 1, result }
}

function tempSpec(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'probity-mechanism-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'BakerySpec.kt')
}

/** Each of the three places that run the screen, as a judged-or-not check. */
const PLACES = {
  'the Kotlin single-test fast path': async (path: string, text: string) =>
    (await run(withAcceptanceLanguageFastPath, path, SPEC, oneMoreTest(text))).judged,
  'the no-wording pass, a feature file': async (_path: string, text: string) =>
    (await run(withNoWordingChangeFastPath, '/repo/docs/specs/bakery.feature', BAKERY, BAKERY.replace('  @wip\n', `  @wip\n  ${gherkinLine(text)}\n`))).judged,
  'the no-wording pass, a Kotlin spec': async (path: string, text: string) =>
    (await run(withNoWordingChangeFastPath, path, SPEC, SPEC.replace('    @Test\n', `    ${kotlinComment(text)}\n    @Test\n`))).judged,
}

// ── The function ───────────────────────────────────────────────────

test("namesMechanism screens every row of the issue's table", () => {
  for (const text of [...MISSED, ...SCREENED]) assert.equal(namesMechanism(text), true, text)
})

test('namesMechanism passes domain words that only contain a listed word', () => {
  for (const text of NOT_MECHANISM) assert.equal(namesMechanism(text), false, text)
  for (const text of ['RESTORE', 'Interest', 'CAPITAL', 'Restaurant', 'BalanceRests', 'APIARY']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('case does not matter', () => {
  for (const text of ['@REST', '@Rest', '@rest', '@Api', '@API', '@api', 'DB', 'Db', 'GRPC', 'gRPC', 'WebHook']) {
    assert.equal(namesMechanism(text), true, text)
  }
})

test('words are split on every character that is not a letter or digit', () => {
  for (const text of ['x_api_y', 'x-api-y', 'x.api.y', 'x/api/y', 'x:api', '(api)', 'api\tx', '"api"', 'x+api']) {
    assert.equal(namesMechanism(text), true, text)
  }
})

test('words are split at camel-case boundaries, and the joined word is read too', () => {
  const cases = ['myApiClient', 'restEndpoint', 'callsRest', 'uiState', 'theDbIsEmpty', 'aWebhookArrives', 'mockkObject']
  for (const text of cases) assert.equal(namesMechanism(text), true, text)
  // A listed word written in two cased parts.
  for (const text of ['gRPC', 'WebHook', 'GraphQL', 'WebSocket']) assert.equal(namesMechanism(text), true, text)
})

test('a run of capitals before lower case is read three ways', () => {
  // HTTP|Server, JSON|Payload, UI|Kit, API|Client: the standard split.
  for (const text of ['HTTPServer', 'JSONPayload', 'UIKit', 'APIClient', 'DBConnection', 'theRESTCall']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // The run with the letters after it, as a plural: APIs, URLs, DBs, UIs.
  for (const text of ['APIs', 'URLs', 'DBs', 'UIs', 'APIsV2', 'theUIsAreReady']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // The run on its own: RESTful names REST; restful and Restful are a night's sleep.
  assert.equal(namesMechanism('RESTful'), true, 'RESTful')
  assert.equal(namesMechanism('restful'), false, 'restful')
  assert.equal(namesMechanism('Restful'), false, 'Restful')
  // Neither reading of a domain word in capitals matches.
  for (const text of ['CAPITALGains', 'RESTORE', 'RESTORATION', 'INTERESTRate', 'ADBs', 'GUI']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('words are split between letters and digits', () => {
  for (const text of ['api2', 'v2api', 'apiV2', 'db2', 'html5', 'http2Client', 'grpc1']) {
    assert.equal(namesMechanism(text), true, text)
  }
  for (const text of ['restore2', '2interest', 'capital3']) assert.equal(namesMechanism(text), false, text)
})

test('a listed word matches as its English plural', () => {
  for (const text of ['apis', 'headers', 'queues', 'servers', 'databases', 'urls', 'cookies', 'selectors', 'webhooks', 'dbs', 'endpoints', 'payloads', 'buttons', 'gateways', 'backends', 'uis', 'websockets']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // Only the plural: no other ending makes a listed word match.
  for (const text of ['apiary', 'headerless', 'serverless']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('click and mock match as the start of a word, other listed words do not', () => {
  for (const text of ['clickable', 'clicked', 'clicking', 'clicks', 'mocked', 'mocking', 'mockito', 'mockk', 'Mockery']) {
    assert.equal(namesMechanism(text), true, text)
  }
  for (const text of ['restful', 'resting', 'apical', 'dbase', 'serverside', 'headerline']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('the words added for #297 are screened, and "the rest of" is one of them', () => {
  // `rest` is matched as a whole word, so the ordinary phrase goes to
  // the judge too: a false hit costs a judge call, never a block.
  for (const text of ['REST', 'db', 'grpc', 'webhook', 'graphql', 'GraphQL', 'websocket', 'WebSocket', 'html', 'ui', 'the rest of the order']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // Words considered and left out: ordinary domain words in many projects.
  for (const text of ['request', 'response', 'fake', 'tap', 'stub', 'spy', 'socket', 'dom', 'status code']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('hostile input: long runs, mixed scripts, no ASCII, empty text', () => {
  const mib = 1024 * 1024
  for (const ch of ['A', 'a', '_', '9', 'aA', 'A1', 'Aa', '\u00e9', '\u0411', '\u4e2d', ' ']) {
    const text = ch.repeat(Math.ceil(mib / ch.length))
    const started = performance.now()
    assert.equal(namesMechanism(text), false, `a megabyte of ${JSON.stringify(ch)}`)
    // Linear work takes milliseconds; the bound only catches a pattern
    // that backtracks, which takes minutes, and leaves room for load.
    assert.ok(performance.now() - started < 5_000, `a megabyte of ${JSON.stringify(ch)} took too long`)
  }
  assert.equal(namesMechanism(`${'A'.repeat(mib)}api`), false, 'one long capital-led word')
  assert.equal(namesMechanism(`${'_'.repeat(mib)}api`), true, 'api after a megabyte of underscores')
  assert.equal(namesMechanism(`${'9'.repeat(mib)}api`), true, 'api after a megabyte of digits')
  assert.equal(namesMechanism(`${'x'.repeat(mib)}Api`), true, 'Api after a megabyte of lower case')
  assert.equal(namesMechanism('Пекарня печёт хлеб'), false, 'no ASCII at all')
  assert.equal(namesMechanism('面包店烤面包'), false, 'no ASCII, no case')
  assert.equal(namesMechanism('apiБаза'), true, 'a Cyrillic capital starts a word')
  assert.equal(namesMechanism('服务器API'), true, 'capitals after letters with no case')
  assert.equal(namesMechanism('café crème'), false, 'accented domain words')
  assert.equal(namesMechanism(''), false, 'empty text')
})

test('mechanismWordIn names the listed word a hit is a form of', () => {
  const cases: Record<string, string | null> = {
    '@APIs': 'api',
    '@clickable': 'click',
    'MockServer': 'mock',
    'the db': 'db',
    'cookies': 'cookie',
    'a loaf before noon': null,
    '': null,
  }
  for (const [text, word] of Object.entries(cases)) assert.equal(mechanismWordIn(text), word, text)
})

// ── The three places ───────────────────────────────────────────────

for (const [place, judged] of Object.entries(PLACES)) {
  test(`${place}: a neutral line still passes without the judge`, async (t) => {
    assert.equal(await judged(tempSpec(t), '@nightly'), false)
    assert.equal(await judged(tempSpec(t), '# Orders close at midday.'), false)
  })

  test(`${place}: every row of the issue's table is judged`, async (t) => {
    const path = tempSpec(t)
    for (const text of [...MISSED, ...SCREENED]) assert.equal(await judged(path, text), true, text)
  })
}

test('the Kotlin single-test fast path passes domain words that only contain a listed word', async (t) => {
  const path = tempSpec(t)
  for (const text of NOT_MECHANISM) {
    const { judged, result } = await run(withAcceptanceLanguageFastPath, path, SPEC, oneMoreTest(text))
    assert.equal(judged, false, text)
    assert.deepEqual(result, { kind: 'pass', notes: [{ kind: 'fast-path' }] }, text)
  }
})
