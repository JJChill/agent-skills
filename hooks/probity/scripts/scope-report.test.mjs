import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'scope-report.ts')
const TSX = join(HERE, '..', 'node_modules', '.bin', 'tsx')

// Rule names are all the report sees, so plain named functions stand
// in for the real rules.
const CONFIG = `
function forbidContentPattern() { return { kind: 'pass' } }
export default {
  rules: [
    { files: ${JSON.stringify(['**/src/test/**'])}, rules: [forbidContentPattern] },
    { files: ${JSON.stringify(['**/src/main/**'])}, rules: [forbidContentPattern] },
  ],
}
`

function workspace(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'scope-report-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

function report(dir) {
  const res = spawnSync(TSX, [SCRIPT, '--root', dir, '--config', join(dir, 'probity.config.mjs')], {
    encoding: 'utf8',
  })
  return (res.stdout ?? '') + (res.stderr ?? '')
}

test('a test-wide content screen over adapter tests is not flagged as core purity', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': CONFIG,
    'sdk/src/test/kotlin/adapter/HttpAdapterTest.kt': 'class HttpAdapterTest',
    'sdk/src/test/kotlin/di/ModuleTest.kt': 'class ModuleTest',
    'sdk/src/main/kotlin/domain/PathId.kt': 'object PathId',
  })
  const out = report(dir)
  assert.match(out, /No scoping warnings\./, out)
})

test('a core-purity rule claiming production adapter code is still flagged', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': CONFIG,
    'sdk/src/test/kotlin/adapter/HttpAdapterTest.kt': 'class HttpAdapterTest',
    'sdk/src/main/kotlin/adapter/HttpAdapter.kt': 'class HttpAdapter',
  })
  const out = report(dir)
  assert.match(out, /block 2 \[forbidContentPattern\] claims 1 adapter\/DI\/UI-looking file/, out)
  assert.match(out, /src\/main\/kotlin\/adapter\/HttpAdapter\.kt/, out)
  assert.doesNotMatch(out, /block 1 \[forbidContentPattern\] claims/, out)
})

function strictReport(dir, extra = []) {
  const res = spawnSync(
    TSX,
    [SCRIPT, '--root', dir, '--config', join(dir, 'probity.config.mjs'), '--strict', ...extra],
    { encoding: 'utf8' },
  )
  return { code: res.status, out: (res.stdout ?? '') + (res.stderr ?? '') }
}

const GREENFIELD_CONFIG = `
function enforceTdd() { return { kind: 'pass' } }
export default {
  rules: [
    { files: ['src/core/**'], rules: [enforceTdd] },
    { files: ['src/adapters/**'], rules: [enforceTdd] },
  ],
}
`

test('--allow-empty lets a greenfield scope pass --strict', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': GREENFIELD_CONFIG,
    'src/core/Thing.ts': 'export {}',
  })
  const failing = strictReport(dir)
  assert.equal(failing.code, 1, failing.out)
  assert.match(failing.out, /DEAD SCOPE: block 2/, failing.out)

  const passing = strictReport(dir, ['--allow-empty', 'src/adapters/**'])
  assert.equal(passing.code, 0, passing.out)
  assert.match(passing.out, /empty \(expected, --allow-empty\)/, passing.out)
})

test('--allow-empty only exempts the block that lists the glob', (t) => {
  const dir = workspace(t, { 'probity.config.mjs': GREENFIELD_CONFIG })
  const out = strictReport(dir, ['--allow-empty', 'src/adapters/**'])
  assert.equal(out.code, 1, out.out)
  assert.match(out.out, /DEAD SCOPE: block 1/, out.out)
  assert.doesNotMatch(out.out, /DEAD SCOPE: block 2/, out.out)
})

test('a stale --allow-empty fails --strict; a misspelt one warns', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': GREENFIELD_CONFIG,
    'src/core/Thing.ts': 'export {}',
    'src/adapters/Http.ts': 'export {}',
  })
  // Issue #252: a flag whose block has filled is a warning, so a stale
  // flag can't stay green and later re-allow an emptied scope.
  const stale = strictReport(dir, ['--allow-empty', 'src/adapters/**'])
  assert.equal(stale.code, 1, stale.out)
  assert.match(stale.out, /⚠ --allow-empty src\/adapters\/\*\* is stale: block 2 \[enforceTdd\] now matches files; drop the flag/, stale.out)

  const typo = strictReport(dir, ['--allow-empty', 'src/adapter/**'])
  assert.equal(typo.code, 1, typo.out)
  assert.match(typo.out, /--allow-empty src\/adapter\/\*\* matches no block's files glob/, typo.out)
})

// Issue #252: blocks that share the allowed glob but have files of
// their own are not told to drop a flag another block still needs.
const SHARED_GLOB_CONFIG = `
function enforceTdd() { return { kind: 'pass' } }
export default {
  rules: [
    { files: ['src/core/**'], rules: [enforceTdd] },
    { files: ['src/adapters/**'], rules: [enforceTdd] },
    { files: ['src/adapters/**', 'src/core/**'], rules: [enforceTdd] },
  ],
}
`

test('--allow-empty hints only at the block it allowed, not blocks sharing the glob', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': SHARED_GLOB_CONFIG,
    'src/core/Thing.ts': 'export {}',
  })
  const { code, out } = strictReport(dir, ['--allow-empty', 'src/adapters/**'])
  assert.equal(code, 0, out)
  assert.match(out, /block 2 \[enforceTdd\]\n  src\/adapters\/\*\*  \(0\)\n  → 0 file\(s\) — empty \(expected, --allow-empty\)/, out)
  assert.doesNotMatch(out, /drop the flag/, out)
  assert.doesNotMatch(out, /stale/, out)
})

test('--allow-empty is stale once every block listing it has files', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': SHARED_GLOB_CONFIG,
    'src/core/Thing.ts': 'export {}',
    'src/adapters/Http.ts': 'export {}',
  })
  const { code, out } = strictReport(dir, ['--allow-empty', 'src/adapters/**'])
  assert.equal(code, 1, out)
  assert.match(out, /--allow-empty src\/adapters\/\*\* is stale: blocks 2, 3 \[enforceTdd\] now match files/, out)
  assert.equal(out.match(/drop the flag/g)?.length, 1, out)
})

test('a stale --allow-empty given twice warns once', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': GREENFIELD_CONFIG,
    'src/core/Thing.ts': 'export {}',
    'src/adapters/Http.ts': 'export {}',
  })
  const { code, out } = strictReport(dir, ['--allow-empty', 'src/adapters/**', '--allow-empty', 'src/adapters/**'])
  assert.equal(code, 1, out)
  assert.equal(out.match(/is stale/g)?.length, 1, out)
  assert.match(out, /1 warning\(s\)/, out)
})

// Issue #72: the JS preset's thin-driving-adapter block is reported
// like any other, flagged when its globs match nothing, and not
// mistaken for a core-purity rule pointed at UI files.
const JS_PRESET_CONFIG = `
import { jsRuleEntries } from ${JSON.stringify(join(HERE, '..', 'presets', 'js.ts'))}
export default { rules: jsRuleEntries({ domainDiscriminants: ['role'] }) }
`

test('the JS preset reports its driving-adapter block, flagging it when no UI files exist', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': JS_PRESET_CONFIG,
    'src/core/timesheet.ts': 'export {}',
  })
  const out = report(dir)
  assert.match(
    out,
    /DEAD SCOPE: block \d+ \[forbidNewDomainDiscriminantChecks, enforceThinDrivingAdapter\] matches no files/,
    out,
  )
})

test('the JS preset driving-adapter block claims UI files without a core-purity warning', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': JS_PRESET_CONFIG,
    'src/core/timesheet.ts': 'export {}',
    'src/ui/TimesheetPage.tsx': 'export {}',
    'src/ui/TimesheetPage.test.tsx': 'export {}',
  })
  const out = report(dir)
  assert.doesNotMatch(out, /DEAD SCOPE: block \d+ \[forbidNewDomainDiscriminantChecks/, out)
  assert.doesNotMatch(out, /enforceThinDrivingAdapter\] claims/, out)
  assert.match(
    out,
    /\[forbidNewDomainDiscriminantChecks, enforceThinDrivingAdapter\][\s\S]*?→ 1 file\(s\)\n\s+src\/ui\/TimesheetPage\.tsx\n/,
    out,
  )
})

// Issue #76: the KMP preset's driving-adapter block is opt-in. Unset,
// a core-only repo gets no block (so no DEAD SCOPE); set to a CLI
// module, it claims the commands and not the core.
function kmpConfig(options) {
  return `
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kmpRuleEntries } from ${JSON.stringify(join(HERE, '..', 'presets', 'kmp.ts'))}
const ROOT = dirname(fileURLToPath(import.meta.url))
export default { rules: kmpRuleEntries(ROOT, ${JSON.stringify(options)}) }
`
}

test('the KMP preset wires no driving-adapter block unless drivingAdapterGlobs is set', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': kmpConfig({}),
    'sdk/src/commonMain/kotlin/x/domain/Viewer.kt': 'class Viewer',
  })
  const out = report(dir)
  assert.doesNotMatch(out, /enforceThinDrivingAdapter/, out)
})

test('the KMP preset driving-adapter block claims CLI commands, not the core', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': kmpConfig({
      coreGlobs: ['**/src/commonMain/**/domain/**'],
      drivingAdapterGlobs: ['cli/src/main/**/commands/**'],
      domainDiscriminants: ['role'],
    }),
    'sdk/src/commonMain/kotlin/x/domain/Viewer.kt': 'class Viewer',
    'cli/src/main/kotlin/x/commands/SudosCommand.kt': 'class SudosCommand',
    'cli/src/main/kotlin/x/Composition.kt': 'interface Composition',
  })
  const out = report(dir)
  assert.match(
    out,
    /\[forbidNewDomainDiscriminantChecks, probeExemption\(mechanicalEditFastPath\(enforceThinDrivingAdapter\)\)\][\s\S]*?→ 1 file\(s\)\n\s+cli\/src\/main\/kotlin\/x\/commands\/SudosCommand\.kt\n/,
    out,
  )
  assert.doesNotMatch(out, /DEAD SCOPE: block \d+ \[forbidNewDomainDiscriminantChecks/, out)
})

// Issue #181: exemption obligations at setup time.
const REVIEWED_CONFIG = `
import { reviewedBlock } from '${join(HERE, '..', 'rules', 'review-obligations.ts')}'
function enforceKotlinTdd() { return { kind: 'pass' } }
export default {
  rules: [
    reviewedBlock({
      files: ['ui/**', { glob: '!ui/**/*Screen.kt', id: 'thin-rendering', reviewWith: 'code-reviewer', check: 'renders only', reason: 'thin' }, '!ui/**/Browser*.kt'],
      rules: [enforceKotlinTdd],
    }),
  ],
}
`

test('lists each review obligation with the files it covers', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': REVIEWED_CONFIG,
    'ui/notes/NotesScreen.kt': 'x',
    'ui/notes/NotesViewModel.kt': 'x',
  })
  const out = report(dir)
  assert.match(out, /Review obligations:\n\s+thin-rendering \(code-reviewer\): !ui\/\*\*\/\*Screen\.kt {2}\(1\)/, out)
})

test('warns about a TDD exemption that declares no review obligation', (t) => {
  const dir = workspace(t, { 'probity.config.mjs': REVIEWED_CONFIG, 'ui/notes/NotesScreen.kt': 'x' })
  const res = strictReport(dir)
  assert.equal(res.code, 1, res.out)
  assert.match(res.out, /!ui\/\*\*\/Browser\*\.kt is exempt with no review obligation/, res.out)
})

// Issue #186: a config outside --root. Probity anchors relative globs at
// the config's directory (its loadConfig does, with --config too), so
// the report must say so rather than leave bare DEAD SCOPE lines.
test('names the anchor directory in the header', (t) => {
  const dir = workspace(t, { 'probity.config.mjs': CONFIG, 'sdk/src/main/kotlin/domain/A.kt': 'x' })
  assert.match(report(dir), new RegExp(`Globs anchored at: ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
})

test('warns once, explaining both effects, when the config is outside --root', (t) => {
  const repo = workspace(t, { 'docs/GLOSSARY.md': '# G', 'spikes/x.kt': 'x' })
  const outside = workspace(t, {
    'probity.config.mjs': `
function surfaceGlossaryTermBreakage() { return { kind: 'pass' } }
export default { rules: [{ files: ['docs/GLOSSARY.md', '!spikes/**'], rules: [surfaceGlossaryTermBreakage] }] }
`,
  })
  const res = spawnSync(TSX, [SCRIPT, '--root', repo, '--config', join(outside, 'probity.config.mjs')], { encoding: 'utf8' })
  const out = (res.stdout ?? '') + (res.stderr ?? '')
  assert.match(out, /CONFIG OUTSIDE ROOT/, out)
  assert.match(out, /relative include globs match nothing/, out)
  assert.match(out, /relative `!` exclusions exclude nothing/, out)
  assert.match(out, /Probity anchors the same way/, out)
  assert.equal(out.match(/CONFIG OUTSIDE ROOT/g).length, 1, out)
})

test('does not warn about the config location when it sits inside --root', (t) => {
  const dir = workspace(t, { 'probity.config.mjs': CONFIG, 'sdk/src/main/kotlin/domain/A.kt': 'x' })
  assert.doesNotMatch(report(dir), /CONFIG OUTSIDE ROOT/)
})

// Issue #245: only path segments below a glob's static prefix count as
// evidence a core rule points at adapters. The literal base is where
// the author deliberately pointed the rule.
const CORE_UNDER_UI_CONFIG = `
function forbidContentPattern() { return { kind: 'pass' } }
export default {
  rules: [
    { files: ['ui/palace/src/world/**', 'ui/palace/src/domain/**'], rules: [forbidContentPattern] },
  ],
}
`

test('a core glob whose literal base path holds a ui segment passes --strict', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': CORE_UNDER_UI_CONFIG,
    'ui/palace/src/domain/x.ts': 'export const x = 1',
    'ui/palace/src/world/y.ts': 'export const y = 1',
  })
  const { code, out } = strictReport(dir)
  assert.match(out, /No scoping warnings\./, out)
  assert.equal(code, 0, out)
})

test('an adapter segment below a core glob\'s literal base is still flagged', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': CORE_UNDER_UI_CONFIG,
    'ui/palace/src/domain/x.ts': 'export const x = 1',
    'ui/palace/src/domain/adapters/http.ts': 'export const http = 1',
  })
  const { code, out } = strictReport(dir)
  assert.match(out, /claims 1 adapter\/DI\/UI-looking file\(s\), e\.g\. ui\/palace\/src\/domain\/adapters\/http\.ts/, out)
  assert.equal(code, 1, out)
})

test('a wildcard in the glob ends its literal base', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': `
function forbidContentPattern() { return { kind: 'pass' } }
export default { rules: [{ files: ['src/*/domain/**'], rules: [forbidContentPattern] }] }
`,
    'src/ui/domain/x.ts': 'export const x = 1',
  })
  const { code, out } = strictReport(dir)
  assert.match(out, /claims 1 adapter\/DI\/UI-looking file/, out)
  assert.equal(code, 1, out)
})

// #245 review: the glob's base is exempt only above its last segment —
// that last directory is what the glob targets, so a core glob pointing
// straight at an adapter directory is still flagged.
for (const [name, files, path] of [
  ['a core glob naming an adapter directory', ['src/adapters/**'], 'src/adapters/http.ts'],
  ['a broad glob beside an adapter glob', ['src/**', 'src/adapters/**'], 'src/adapters/http.ts'],
  ['a slipped infrastructure glob', ['src/core/**', 'src/infrastructure/**'], 'src/infrastructure/db.ts'],
  ['a literal file glob under an adapter directory', ['src/core/adapters/Http.kt', 'src/core/**'], 'src/core/adapters/Http.kt'],
]) {
  test(`${name} is still flagged`, (t) => {
    const dir = workspace(t, {
      'probity.config.mjs': `
function forbidContentPattern() { return { kind: 'pass' } }
export default { rules: [{ files: ${JSON.stringify(files)}, rules: [forbidContentPattern] }] }
`,
      [path]: 'x',
    })
    const { code, out } = strictReport(dir)
    assert.match(out, /claims 1 adapter\/DI\/UI-looking file/, out)
    assert.equal(code, 1, out)
  })
}

// #245 re-review: an adapter directory anywhere in the base below its
// last source root is still flagged; only the container above it
// (`ui/palace/` in `ui/palace/src/domain/**`) is skipped.
for (const [name, files, path] of [
  ['a core glob inside an adapter directory', ['src/adapters/http/**'], 'src/adapters/http/client.ts'],
  ['a slipped glob inside an infrastructure directory', ['src/core/**', 'src/infrastructure/persistence/**'], 'src/infrastructure/persistence/db.ts'],
  ['a broad glob beside a deeper adapter glob', ['src/**', 'src/adapters/http/**'], 'src/adapters/http/client.ts'],
  ['a base with no source root', ['ui/palace/domain/**'], 'ui/palace/domain/x.ts'],
]) {
  test(`${name} is still flagged`, (t) => {
    const dir = workspace(t, {
      'probity.config.mjs': `
function forbidContentPattern() { return { kind: 'pass' } }
export default { rules: [{ files: ${JSON.stringify(files)}, rules: [forbidContentPattern] }] }
`,
      [path]: 'x',
    })
    const { code, out } = strictReport(dir)
    assert.match(out, /claims 1 adapter\/DI\/UI-looking file/, out)
    assert.equal(code, 1, out)
  })
}

const LITERAL_CORE_CONFIG = `
function forbidContentPattern() { return { kind: 'pass' } }
export default { rules: [{ files: ['ui/palace/domain/**', 'ui/palace/Model.ts'], rules: [forbidContentPattern] }] }
`

test('--allow-core confirms a flagged path really is core', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': LITERAL_CORE_CONFIG,
    'ui/palace/domain/x.ts': 'x',
    'ui/palace/Model.ts': 'x',
  })
  const { code, out } = strictReport(dir, ['--allow-core', 'ui/palace/domain/**', '--allow-core', 'ui/palace/Model.ts'])
  assert.match(out, /No scoping warnings\./, out)
  assert.equal(code, 0, out)
})

test('--allow-core only covers the paths it matches', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': LITERAL_CORE_CONFIG,
    'ui/palace/domain/x.ts': 'x',
    'ui/palace/Model.ts': 'x',
  })
  const { code, out } = strictReport(dir, ['--allow-core', 'ui/palace/domain/**'])
  assert.match(out, /claims 1 adapter\/DI\/UI-looking file\(s\), e\.g\. ui\/palace\/Model\.ts/, out)
  assert.equal(code, 1, out)
})

test('an --allow-core glob that matches nothing warns', (t) => {
  const dir = workspace(t, {
    'probity.config.mjs': LITERAL_CORE_CONFIG,
    'ui/palace/domain/x.ts': 'x',
    'ui/palace/Model.ts': 'x',
  })
  const { code, out } = strictReport(dir, ['--allow-core', 'ui/palace/domain/**', '--allow-core', 'ui/palace/Model.ts', '--allow-core', 'ui/plaace/**'])
  assert.match(out, /--allow-core ui\/plaace\/\*\* matches no file/, out)
  assert.equal(code, 1, out)
})

test('a src directory above the repo is not taken as the source root', (t) => {
  const outer = workspace(t, {
    'src/repo/probity.config.mjs': `
function forbidContentPattern() { return { kind: 'pass' } }
export default { rules: [{ files: ['ui/palace/domain/**'], rules: [forbidContentPattern] }] }
`,
    'src/repo/ui/palace/domain/x.ts': 'x',
  })
  const { code, out } = strictReport(join(outer, 'src', 'repo'))
  assert.match(out, /claims 1 adapter\/DI\/UI-looking file/, out)
  assert.equal(code, 1, out)
})

// Issue #287: a mobile preset's design route on resources only never
// routes a screen's source, so the report names the option to set.
function routedConfig(preset, options) {
  return `
import { presetReviewRoutes } from ${JSON.stringify(join(HERE, '..', 'presets', 'review-routes.ts'))}
function enforceTdd() { return { kind: 'pass' } }
export const review = { routes: presetReviewRoutes(${JSON.stringify(preset)}, ${JSON.stringify(options)}) }
export default { rules: [{ files: ['src/**'], rules: [enforceTdd] }] }
`
}

for (const preset of ['kotlin', 'kmp', 'swift']) {
  test(`warns under --strict when the ${preset} design route covers resources only`, (t) => {
    const dir = workspace(t, { 'probity.config.mjs': routedConfig(preset, {}), 'src/a.kt': 'x' })
    const { code, out } = strictReport(dir)
    assert.equal(code, 1, out)
    assert.match(out, new RegExp(`the ${preset} preset's design-conformance-reviewer route covers visual resources only`), out)
    assert.match(out, /set designReviewGlobs/, out)
    assert.match(out, /designReviewGlobs: \[\] if the project has no UI source/, out)
  })

  test(`still warns under --strict when the ${preset} options set only drivingAdapterGlobs: []`, (t) => {
    const dir = workspace(t, { 'probity.config.mjs': routedConfig(preset, { drivingAdapterGlobs: [] }), 'src/a.kt': 'x' })
    const { code, out } = strictReport(dir)
    assert.equal(code, 1, out)
    assert.match(out, /covers visual resources only/, out)
  })
}

for (const [name, preset, options] of [
  ['designReviewGlobs', 'kotlin', { designReviewGlobs: ['**/ui/**'] }],
  ['drivingAdapterGlobs', 'swift', { drivingAdapterGlobs: ['App/**/*View.swift'] }],
  ['the JS preset', 'js', {}],
  ['kotlin designReviewGlobs []', 'kotlin', { designReviewGlobs: [] }],
  ['kmp designReviewGlobs []', 'kmp', { designReviewGlobs: [] }],
  ['swift designReviewGlobs []', 'swift', { designReviewGlobs: [] }],
]) {
  test(`does not warn about the design route with ${name}`, (t) => {
    const dir = workspace(t, { 'probity.config.mjs': routedConfig(preset, options), 'src/a.kt': 'x' })
    const { code, out } = strictReport(dir)
    assert.doesNotMatch(out, /covers visual resources only/, out)
    assert.equal(code, 0, out)
  })
}
