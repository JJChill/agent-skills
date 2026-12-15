// Coverage for issue #297: the implementation-word screen that the
// acceptance-language fast paths run before passing a write without the
// judge. It matched whole words only, so `@api_v2`, `@APIs` and
// `@clickable` went through unjudged. It now breaks text into ASCII
// words (separators, non-ASCII characters, camel case, letters against
// digits), reads adjacent parts joined, and matches each reading exactly
// or as a plural, with a few words matched as the start or end of a word.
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
// `rest` standing alone in prose is the everyday word.
const NOT_MECHANISM = [
  'restore',
  'interest',
  'capital',
  'restaurant',
  'the balance rests',
  'apiary',
  'adb',
  'dbl',
  'the rest of the order',
  'Rest days are unpaid',
  'the loaf cools at rest',
]

// The screen before #297, kept to check that nothing it screened is
// missed now.
const OLD_SCREEN =
  /\b(?:backend|server|gateway|database|sql|endpoint|https?|url|api|queue|json|xml|payload|click|button|css|xpath|selector|cookie|header|mock)\b/i
const OLD_WORDS = ['backend', 'server', 'gateway', 'database', 'sql', 'endpoint', 'http', 'https', 'url', 'api', 'queue', 'json', 'xml', 'payload', 'click', 'button', 'css', 'xpath', 'selector', 'cookie', 'header', 'mock']
const ADDED_WORDS = ['db', 'rest', 'grpc', 'graphql', 'webhook', 'websocket', 'html', 'ui', 'gui']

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
  // Alternating case, which only the whole-run reading joins back up.
  for (const text of ['WeBhOoK', 'dAtAbAsE', 'sErVeR', 'hEaDeR', 'pAyLoAd']) {
    assert.equal(namesMechanism(text), true, text)
  }
})

test('words are split on every character that is not a letter or digit', () => {
  for (const text of ['x_api_y', 'x-api-y', 'x.api.y', 'x/api/y', 'x:api', '(api)', 'api\tx', '"api"', 'x+api']) {
    assert.equal(namesMechanism(text), true, text)
  }
})

test('a word ends where an ASCII letter meets a non-ASCII letter or mark', () => {
  const cases = [
    '中api',
    'api中',
    '服务器server',
    '用户通过api查询订单',
    '点击button',
    'サーバーのapiを呼ぶ',
    'éapi',
    'cafébutton',
    'пapi',
    'api\u0301',
    '\u0301click',
    '\u{10400}api',
    'api\u{10428}',
  ]
  for (const text of cases) assert.equal(namesMechanism(text), true, JSON.stringify(text))
  // The ASCII letters on their own are read: no fragment here is a listed word.
  for (const text of ['café crème', 'naïve', 'résumé', 'Bäckerei', 'reste', 'restée']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('everything the old screen matched is still screened (a fixed-seed sample)', () => {
  // Pieces as in the #297 review: listed words in three cases, fragments,
  // separators, digits, capitals, and non-ASCII letters, a mark, a digit
  // and spaces.
  const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1)
  const pieces = [
    ...OLD_WORDS,
    ...OLD_WORDS.map((w) => w.toUpperCase()),
    ...OLD_WORDS.map(cap),
    ...ADDED_WORDS,
    ...ADDED_WORDS.map((w) => w.toUpperCase()),
    ...['res', 'tore', 'cap', 'ital', 's', 'es', 'S', 'a', 'X', 'Y', 'ab', 'Q', 'L'],
    ...['_', '-', '.', '/', ':', ' ', "'", '@', '#', '$', '0', '1', '2', '9', 'v2'],
    ...['\u00e9', '\u4e2d', '\u0411', '\u0301', '\u00df', '\u{10400}', '\u0660', '\u00a0', '\u2014'],
  ]
  let seed = 99
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  let screenedBefore = 0
  for (let k = 0; k < 200_000; k++) {
    let text = ''
    for (let j = 1 + Math.floor(random() * 5); j > 0; j--) text += pieces[Math.floor(random() * pieces.length)]
    if (!OLD_SCREEN.test(text)) continue
    screenedBefore++
    if (!namesMechanism(text)) assert.fail(`the old screen matched ${JSON.stringify(text)}`)
  }
  // The sample reaches the old screen often enough to mean something.
  assert.ok(screenedBefore > 20_000, `${screenedBefore}`)
})

test('words are split at camel-case boundaries, and the joined word is read too', () => {
  const cases = ['myApiClient', 'restEndpoint', 'callsRest', 'uiState', 'theDbIsEmpty', 'aWebhookArrives', 'mockkObject']
  for (const text of cases) assert.equal(namesMechanism(text), true, text)
  // A listed word written in two cased parts.
  for (const text of ['gRPC', 'WebHook', 'GraphQL', 'WebSocket']) assert.equal(namesMechanism(text), true, text)
})

test('adjacent cased parts are read joined, inside a longer run', () => {
  const cases = [
    'gRPCClient',
    'gRPCChannel',
    'GraphQLClient',
    'myGraphQL',
    'WebSocketSession',
    'theWebSocket',
    'WebHookHandler',
    'webHookController',
    'parseJSONWebHook',
    // A join longer than the longest form, read by its start.
    'myGraphQLHTTPClient',
    'createGraphQLJSONResponse',
    // A join exactly as long as the longest form.
    'myWebSockets',
  ]
  for (const text of cases) assert.equal(namesMechanism(text), true, text)
  // Each part is joined to the next part only: alternating case after a
  // prefix is no real identifier, and the whole-run reading does not
  // start at the word.
  for (const text of ['xSeRvEr', 'xHeAdEr']) assert.equal(namesMechanism(text), false, text)
  // Everyday mixed-case words, whose joined parts are no listed word.
  for (const text of ['McDonald', 'iPhone', 'eBay', 'LaTeX', 'YouTube', 'PayPal', 'MacBook', 'DeLorean']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('a run of capitals before lower case is read three ways', () => {
  // HTTP|Server, JSON|Payload, UI|Kit, API|Client: the standard split.
  for (const text of ['HTTPServer', 'JSONPayload', 'UIKit', 'APIClient', 'DBConnection', 'theRESTCall']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // The run with the letters after it: XPath is X|Path by the standard
  // split, and XP on its own, so only this reading finds xpath.
  for (const text of ['XPath', 'XPaths', '//XPath', 'byXPath']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // The run on its own: RESTful names REST; restful and Restful are a night's sleep.
  assert.equal(namesMechanism('RESTful'), true, 'RESTful')
  assert.equal(namesMechanism('restful'), false, 'restful')
  assert.equal(namesMechanism('Restful'), false, 'Restful')
  // Neither reading of a domain word in capitals matches.
  for (const text of ['CAPITALGains', 'RESTORE', 'RESTORATION', 'INTERESTRate', 'ADBs']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('a run of capitals that is two listed forms joined is screened', () => {
  for (const text of ['RESTAPI', 'JSONAPI', 'APIURL', 'DBURL', 'HTTPSURL', 'XMLHTTPRequest', 'theRESTAPIs', 'APIURLs', 'APIUI', 'RESTDB']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // 19 letters, the longest pair of forms that only the two-form join finds.
  assert.equal(mechanismWordIn('ENDPOINTSWEBSOCKETS'), 'endpoint', 'ENDPOINTSWEBSOCKETS')
  for (const text of ['RESTORE', 'CAPITAL', 'INTERESTRATE', 'RESTS', 'GUIDE', 'BUILD']) {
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
  // Plurals in capitals: the run on its own already names the word.
  for (const text of ['APIs', 'URLs', 'DBs', 'UIs', 'APIsV2', 'theUIsAreReady']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // No other ending makes a word outside the stems and prefixes match.
  for (const text of ['apiary', 'apiece', 'headerless', 'payloader']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('the stems match as the start of a word, other listed words do not', () => {
  for (const text of ['clickable', 'clicked', 'clicking', 'clicks', 'mocked', 'mocking', 'mockito', 'mockk', 'Mockery']) {
    assert.equal(namesMechanism(text), true, text)
  }
  for (const text of ['queued', 'queueing', 'queuer']) assert.equal(namesMechanism(text), true, text)
  for (const text of ['serverside', 'serverless']) assert.equal(namesMechanism(text), true, text)
  // Mixed case still matches through the joined readings.
  for (const text of ['MoCk', 'MoCkEd', 'cLiCkS']) assert.equal(namesMechanism(text), true, text)
  // A stem is read inside its reading only: no reading of xMoCKery
  // (x|Mo|C|Kery) starts with mock, though the letters after Mo do.
  assert.equal(namesMechanism('xMoCKery'), false, 'xMoCKery')
  // `server` is a stem at the start of a word only.
  for (const text of ['observer', 'observers', 'serve', 'served', 'restful', 'resting', 'apical', 'dbase', 'headerline']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('joined-word prefixes match as the start of a word', () => {
  const cases = {
    http: 'httpclient',
    json: 'jsonified',
    xml: 'xmlparser',
    html: 'htmlelement',
    sql: 'sqlite',
    grpc: 'grpcclient',
    graphql: 'graphqlschema',
    webhook: 'webhookhandler',
    websocket: 'websocketsession',
    xpath: 'xpathquery',
    url: 'urlencoded',
  }
  for (const [word, text] of Object.entries(cases)) assert.equal(mechanismWordIn(text), word, text)
  // `api`, `rest`, `db` and `ui` stay exact.
  for (const text of ['restore', 'interest', 'capital', 'apiary', 'apiece', 'suite', 'dbl']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('sql and click also match as the end of a word', () => {
  const cases = { mysql: 'sql', nosql: 'sql', postgresql: 'sql', onclick: 'click', dblclick: 'click', rightclick: 'click' }
  for (const [text, word] of Object.entries(cases)) assert.equal(mechanismWordIn(text), word, text)
})

test('the words added for #297 are screened', () => {
  for (const text of ['REST', 'db', 'grpc', 'webhook', 'graphql', 'GraphQL', 'websocket', 'WebSocket', 'html', 'ui', 'gui', 'GUI', 'guis']) {
    assert.equal(namesMechanism(text), true, text)
  }
  // Words considered and left out: ordinary domain words in many projects.
  for (const text of ['request', 'response', 'fake', 'tap', 'stub', 'spy', 'socket', 'dom', 'status code']) {
    assert.equal(namesMechanism(text), false, text)
  }
})

test('rest is screened as the protocol, not as the everyday word', () => {
  // In capitals, inside an identifier, joined by a digit, by _ on either
  // side, or by - . / : before a letter or digit, on either side.
  const protocol = [
    'REST', 'RESTful', 'the REST APIs', 'restApi', 'RestClient', 'callsRest',
    'rest_api', 'rest-client', 'rest.v2', '@rest/endpoint', 'rest2',
    'client-rest', 'v2.rest', '2rest', 'x_rest',
    '_rest', 'rest_', '__rest__',
    'rest:smoke', 'x:rest:y', 'scope:rest',
  ]
  for (const text of protocol) assert.equal(mechanismWordIn(text), 'rest', text)
  // After @, wherever the tag stands.
  for (const text of ['@rest', '@Rest', '@REST', '// @rest', '# @rest', '@rest:smoke', '// @Rest', '@wip @rest']) {
    assert.equal(mechanismWordIn(text), 'rest', text)
  }
  // Standing alone in prose, in lower case or capitalised, beside
  // punctuation that does not join words.
  const prose = [
    'the rest of the order', 'Rest days are unpaid', 'at rest', 'the rest.', 'rest', 'Rest', '# the rest is baked',
    'rest, then bake', 'the rest: two loaves', "rest's", 'rest(s)', 'rest+recovery', '"rest"', 'rest; then bake', 'rest?', '(rest)',
  ]
  for (const text of prose) assert.equal(namesMechanism(text), false, text)
  // Known false hits, each costing a judge call: - and / join words, so
  // hyphen and slash compounds of the everyday word are screened too.
  for (const text of ['rest-day rota', 'work/rest balance']) assert.equal(mechanismWordIn(text), 'rest', text)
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

test('the no-wording pass judges an @rest tag, also commented out or scoped, and passes "the rest" in a comment', async (t) => {
  const feature = PLACES['the no-wording pass, a feature file']
  const spec = PLACES['the no-wording pass, a Kotlin spec']
  for (const tag of ['@rest', '@Rest', '@REST', '# @rest', '@rest:smoke']) assert.equal(await feature('', tag), true, tag)
  assert.equal(await spec(tempSpec(t), '@rest'), true, '// @rest')
  for (const text of ['# the rest of the order is baked', '# Rest days are unpaid']) {
    assert.equal(await feature('', text), false, text)
    assert.equal(await spec(tempSpec(t), text), false, text)
  }
})
