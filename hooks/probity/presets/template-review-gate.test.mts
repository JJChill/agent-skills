// Issue #264: each shipped template turns on the review record gate, so a
// new project's merges into main carry a record naming the routed reviewers.
// These tests run the template's own rule against a real repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import type { Config, Rule } from '@nizos/probity'
import { createJiti } from 'jiti'

import type { ReviewConfig } from '../rules/review-config.ts'

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..')
const jiti = createJiti(import.meta.url, {
  alias: {
    '@jjchill/probity-rules/presets': join(PACKAGE, 'presets'),
    '@jjchill/probity-rules': join(PACKAGE, 'index.ts'),
  },
})

// [template, a file its preset routes, the reviewers a merge of that file needs]
const templates: [string, string, string[]][] = [
  ['probity.config.ts', 'src/components/Button.tsx', ['code-reviewer', 'design-conformance-reviewer']],
  ['probity.config.kotlin.ts', 'app/src/main/res/layout/main.xml', ['code-reviewer', 'design-conformance-reviewer']],
  ['probity.config.kmp.ts', 'shared/src/commonMain/kotlin/a/adapter/Http.kt', ['code-reviewer', 'observability-coverage-auditor']],
  ['probity.config.swift.ts', 'App/Assets.xcassets/Brand.colorset/Contents.json', ['code-reviewer', 'design-conformance-reviewer']],
]

async function load(file: string): Promise<{ review: ReviewConfig; gate: Rule | undefined }> {
  const module = await jiti.import<{ review: ReviewConfig; default: Config }>(join(PACKAGE, file))
  const gate = module.default.rules.find((entry): entry is Rule => typeof entry === 'function' && entry.name === 'requireReviewRecord')
  return { review: module.review, gate }
}

/** A repository on main with a branch `feature` that changes `file`. */
function repo(t: test.TestContext, file: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'template-review-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'README.md'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('switch', '-q', '-c', 'feature')
  mkdirSync(join(dir, dirname(file)), { recursive: true })
  writeFileSync(join(dir, file), 'changed\n')
  git('add', '.')
  git('commit', '-q', '-m', 'work')
  git('switch', '-q', 'main')
  return dir
}

const merge = async (gate: Rule, dir: string, ...lines: string[]) =>
  gate({ kind: 'command', command: `cd ${dir} && git merge --no-ff feature -m "Merge feature\n\n${lines.join('\n')}"` } as never, {} as never)
const ran = (agent: string) => `Reviewed-by-agent: ${agent} (ran, 0 findings)`

for (const [file, routedFile, reviewers] of templates) {
  test(`should ship ${file} with the review record gate in its rules`, async () => {
    assert.ok((await load(file)).gate, 'requireReviewRecord(review) is in the rules')
  })

  test(`should deny, under ${file}, a merge into main with no record or one missing a routed reviewer`, async (t) => {
    const { gate } = await load(file)
    const dir = repo(t, routedFile)
    const none = await merge(gate!, dir)
    assert.equal(none.kind, 'violation')
    assert.match(none.reason ?? '', /no Reviewed-by-agent/)
    const partial = await merge(gate!, dir, ran('code-reviewer'))
    assert.equal(partial.kind, 'violation')
    assert.match(partial.reason ?? '', new RegExp(reviewers[1]!))
  })

  test(`should pass, under ${file}, a merge into main whose record lists the routed reviewers`, async (t) => {
    const { gate } = await load(file)
    assert.equal((await merge(gate!, repo(t, routedFile), ...reviewers.map(ran))).kind, 'pass')
  })

  test(`should let, under ${file}, a documentation-only merge into main through with no record`, async (t) => {
    const { gate } = await load(file)
    assert.equal((await merge(gate!, repo(t, 'docs/guide.md'))).kind, 'pass')
  })
}
