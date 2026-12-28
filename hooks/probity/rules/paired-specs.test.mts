// #390: `record.pairedSpecs` holds a merge in a specs repository until the
// code repository, which has it as a submodule, has landed the same commit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PairedSpecs } from './review-config.ts'
import { defaultGlab, requireReviewRecord, type ReviewRecordGit } from './review-record.ts'

const RECORD_LINE = 'Reviewed-by-agent: code-reviewer (ran, 0 findings)'
const RECORD = `-m "Merge b\n\n${RECORD_LINE}"`
const PAIRED = { specsProject: 'group/specs', codeProject: 'group/code', submodulePath: 'specs' }

/** GitLab where specs MR 42 has head `new`, on top of `old`. */
function fakeGitLab(pointer: string, overrides: Partial<ReviewRecordGit> = {}): ReviewRecordGit {
  const history: Record<string, string[]> = { old: ['old'], new: ['old', 'new'], newer: ['old', 'new', 'newer'] }
  return {
    currentBranch: () => 'main',
    mergeFiles: () => [],
    wouldFastForward: () => false,
    prFiles: () => [],
    prBase: () => 'main',
    mrBase: () => 'main',
    mrFiles: () => ['features/a.feature'],
    mrMergeMethod: () => 'merge',
    // Without -R the checkout is the specs repository, where 42 is the MR.
    mrHead: (mr, repo = 'group/specs') => {
      assert.deepEqual([mr, repo], ['42', 'group/specs'])
      return { project: 'group/specs', commit: 'new', squash: false }
    },
    submoduleCommit: (project, path, ref) => {
      assert.deepEqual([project, path, ref], ['group/code', 'specs', 'main'])
      return pointer
    },
    containsCommit: (project, commit, inside) => {
      assert.equal(project, 'group/specs')
      return history[commit]!.includes(inside)
    },
    ...overrides,
  }
}

async function judge(command: string, git: ReviewRecordGit, pairedSpecs: PairedSpecs = PAIRED) {
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\//, pairedSpecs } }, { git })
  return rule({ kind: 'command', command } as never, undefined as never)
}

test('should read the merge request, the submodule and the history through glab', { skip: process.platform === 'win32' }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-glab-'))
  const page = (names: string[]) => JSON.stringify(names.map((name) => ({ type: name === 'specs' ? 'commit' : 'tree', path: `lib/${name}`, id: `${name}-id` })))
  const first = Array.from({ length: 100 }, (_, k) => `dir${k}`)
  writeFileSync(
    join(bin, 'glab'),
    [
      '#!/bin/sh',
      'case "$*" in',
      `  "mr view 42 -R group/specs -F json") echo '{"sha":"new","squash":false,"squash_on_merge":true,"references":{"full":"group/specs!42"}}' ;;`,
      `  "api projects/group%2Fcode/repository/tree?path=lib&ref=main&per_page=100&page=1") echo '${page(first)}' ;;`,
      `  "api projects/group%2Fcode/repository/tree?path=lib&ref=main&per_page=100&page=2") echo '${page(['specs'])}' ;;`,
      `  "api projects/group%2Fspecs/repository/merge_base?refs%5B%5D=newer&refs%5B%5D=new") echo '{"id":"new"}' ;;`,
      `  "api projects/group%2Fspecs/repository/merge_base?refs%5B%5D=old&refs%5B%5D=new") echo '{"id":"old"}' ;;`,
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  )
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  try {
    assert.deepEqual(defaultGlab.mrHead('42', 'group/specs', bin), { project: 'group/specs', commit: 'new', squash: true })
    assert.equal(defaultGlab.submoduleCommit('group/code', 'lib/specs', 'main', bin), 'specs-id')
    assert.throws(() => defaultGlab.submoduleCommit('group/code', 'lib/other', 'main', bin), /no submodule at lib\/other/)
    assert.equal(defaultGlab.containsCommit('group/specs', 'newer', 'new', bin), true)
    assert.equal(defaultGlab.containsCommit('group/specs', 'old', 'new', bin), false)
  } finally {
    process.env.PATH = path
    rmSync(bin, { recursive: true, force: true })
  }
})

test('should hold a specs merge until code main points at a commit that contains it', async () => {
  const command = `glab mr merge 42 -y -R group/specs ${RECORD}`
  const early = await judge(command, fakeGitLab('old'))
  assert.equal(early.kind, 'violation')
  assert.match(early.reason ?? '', /group\/code/)
  assert.equal((await judge(command, fakeGitLab('new'))).kind, 'pass')
  assert.equal((await judge(command, fakeGitLab('newer'))).kind, 'pass')
})

test('should let a specs merge with no code change through on a Paired-code line that says why', async () => {
  const merge = (line: string) => judge(`glab mr merge 42 -y -m "Merge b\n\n${RECORD_LINE}\n${line}"`, fakeGitLab('old'))
  assert.equal((await merge('Paired-code: none (wording only)')).kind, 'pass')
  for (const line of ['Paired-code: none', 'Paired-code: none ()', 'Paired-code: none ( )', 'Paired-code: group/code!7', 'See Paired-code: none (wording only)']) {
    const result = await merge(line)
    assert.equal(result.kind, 'violation', line)
    assert.match(result.reason ?? '', /Paired-code: none \(<reason>\)/)
  }
})

// A squash or rebase lands a new commit, and the one code main points at is
// lost when the branch is deleted.
test('should refuse a specs merge that would not keep the commit code main points at', async () => {
  const landed = fakeGitLab('new')
  for (const flag of ['--squash', '-s', '-ys', '--rebase', '-r', '--squash=true']) {
    const result = await judge(`glab mr merge 42 ${flag} ${RECORD}`, landed)
    assert.equal(result.kind, 'violation', flag)
    assert.match(result.reason ?? '', /new commit/, flag)
  }
  assert.equal((await judge(`glab mr merge 42 --squash=false ${RECORD}`, landed)).kind, 'pass')
  const squashes = fakeGitLab('new', { mrHead: () => ({ project: 'group/specs', commit: 'new', squash: true }) })
  assert.equal((await judge(`glab mr merge 42 -y ${RECORD}`, squashes)).kind, 'violation')
})

test('should refuse a merge it cannot check, with the error', async () => {
  const fails = (name: 'mrHead' | 'submoduleCommit' | 'containsCommit') =>
    fakeGitLab('new', {
      [name]: () => {
        throw new Error(`${name} failed`)
      },
    })
  for (const name of ['mrHead', 'submoduleCommit', 'containsCommit'] as const) {
    const result = await judge(`glab mr merge 42 -y ${RECORD}`, fails(name))
    assert.equal(result.kind, 'violation', name)
    assert.match(result.reason ?? '', new RegExp(`${name} failed`))
  }
})

test('should read the submodule on the code branch the project names', async () => {
  const git = fakeGitLab('old', { submoduleCommit: (_project, _path, ref) => (ref === 'develop' ? 'new' : 'old') })
  const result = await judge(`glab mr merge 42 -y ${RECORD}`, git, { ...PAIRED, codeBranch: 'develop' })
  assert.equal(result.kind, 'pass')
})

test('should reject a pairedSpecs setting it cannot use', () => {
  const load = (pairedSpecs: unknown) => () => requireReviewRecord({ record: { pairedSpecs: pairedSpecs as PairedSpecs } })
  assert.throws(load({ ...PAIRED, codeProject: undefined }), /record\.pairedSpecs\.codeProject must be a non-empty string/)
  assert.throws(load({ ...PAIRED, submodulePath: '' }), /record\.pairedSpecs\.submodulePath must be a non-empty string/)
  for (const specsProject of ['https://gitlab.com/group/specs', 'group/specs.git', '/group/specs', 'group/specs/', 'specs']) {
    assert.throws(load({ ...PAIRED, specsProject }), /record\.pairedSpecs\.specsProject must be a full project path/, specsProject)
  }
  assert.doesNotThrow(load({ ...PAIRED, specsProject: 'group/sub.team/specs-1' }))
  assert.throws(load({ ...PAIRED, codeBranch: '' }), /record\.pairedSpecs\.codeBranch must be a non-empty string/)
  assert.throws(load(true), /record\.pairedSpecs\.specsProject must be a non-empty string/)
})

test('should tell a refused agent what to do next', async () => {
  const reason = async (git: ReviewRecordGit) => (await judge(`glab mr merge 42 -y ${RECORD}`, git)).reason ?? ''
  assert.match(await reason(fakeGitLab('old')), /in a separate command once it has landed/)
  assert.match(await reason(fakeGitLab('old')), /If its code has already landed and only the target branch was merged in since/)
  const squashes = fakeGitLab('new', { mrHead: () => ({ project: 'group/specs', commit: 'new', squash: true }) })
  assert.match(await reason(squashes), /on the merge request or in the project's settings/)
  const offline = fakeGitLab('new', {
    mrHead: () => {
      throw new Error('Command failed: glab mr view')
    },
  })
  assert.match(await reason(offline), /by its number.*can read both projects/)
})

test('should look nothing up when the project has no paired specs', async () => {
  const mrHead = () => assert.fail('looked up the merge request')
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\// } }, { git: fakeGitLab('old', { mrHead }) })
  assert.equal((await rule({ kind: 'command', command: 'glab mr merge 42 -y' } as never, undefined as never)).kind, 'pass')
})

test('should check only merges into protected branches, or an unknown one', async () => {
  assert.equal((await judge('glab mr merge 42 -y', fakeGitLab('old', { mrBase: () => 'draft' }))).kind, 'pass')
  const unknown = fakeGitLab('old', {
    mrBase: () => {
      throw new Error('offline')
    },
  })
  assert.equal((await judge(`glab mr merge 42 -y ${RECORD}`, unknown)).kind, 'violation')
})

test('should look up the merge request in the repository -R names', async () => {
  // Run from the code checkout, whose own merge request 42 is another one.
  const mrHead: ReviewRecordGit['mrHead'] = (_mr, repo) => ({ project: repo ?? 'group/code', commit: 'new', squash: false })
  assert.equal((await judge(`glab mr merge 42 -y -R group/specs ${RECORD}`, fakeGitLab('old', { mrHead }))).kind, 'violation')
})

test('should look up the merge request in the project GITLAB_REPO names (#403)', async () => {
  // glab reads it when there is no -R. The gate's own glab runs without it.
  const mrHead: ReviewRecordGit['mrHead'] = (_mr, repo) => ({ project: repo ?? 'group/code', commit: 'new', squash: false })
  const kind = async (command: string) => (await judge(command, fakeGitLab('old', { mrHead }))).kind
  const merge = `glab mr merge 42 -y ${RECORD}`
  for (const command of [
    `GITLAB_REPO=group/specs ${merge}`,
    `env GITLAB_REPO=group/specs ${merge}`,
    `export GITLAB_REPO=group/specs && ${merge}`,
  ]) {
    assert.equal(await kind(command), 'violation', command)
  }
  assert.equal(await kind(`GITLAB_REPO=group/specs ${merge} -R group/code`), 'pass', '-R comes first')
  assert.equal(await kind(`GITLAB_REPO=group/specs glab mr list; ${merge}`), 'pass', "another command's prefix")
})

test('should follow GITLAB_REPO through the ways a shell exports and unsets it (#403)', async () => {
  const mrHead: ReviewRecordGit['mrHead'] = (_mr, repo) => ({ project: repo || 'group/code', commit: 'new', squash: false })
  const merge = `glab mr merge 42 -y ${RECORD}`
  const kinds: Record<string, string> = {}
  for (const before of [
    'GITLAB_REPO=group/specs; export GITLAB_REPO',
    'declare -x GITLAB_REPO=group/specs',
    'typeset -x GITLAB_REPO=group/specs',
    'declare -rx GITLAB_REPO=group/specs',
    'export GITLAB_REPO=group/code; GITLAB_REPO=group/specs',
    'GITLAB_REPO=group/specs',
    'declare GITLAB_REPO=group/specs',
    'export GITLAB_REPO=group/specs; unset GITLAB_REPO',
  ]) {
    kinds[before] = (await judge(`${before}; ${merge}`, fakeGitLab('old', { mrHead }))).kind
  }
  assert.deepEqual(kinds, {
    'GITLAB_REPO=group/specs; export GITLAB_REPO': 'violation',
    'declare -x GITLAB_REPO=group/specs': 'violation',
    'typeset -x GITLAB_REPO=group/specs': 'violation',
    'declare -rx GITLAB_REPO=group/specs': 'violation',
    'export GITLAB_REPO=group/code; GITLAB_REPO=group/specs': 'violation',
    'GITLAB_REPO=group/specs': 'pass',
    'declare GITLAB_REPO=group/specs': 'pass',
    'export GITLAB_REPO=group/specs; unset GITLAB_REPO': 'pass',
  })
})

test('should hold a specs merge made through glab api (#403)', async () => {
  const api = 'glab api -X PUT projects/group%2Fspecs/merge_requests/42/merge'
  const early = await judge(api, fakeGitLab('old'))
  assert.equal(early.kind, 'violation')
  assert.match(early.reason ?? '', /has not landed this specs merge request yet/)
  assert.equal((await judge(api, fakeGitLab('new'))).kind, 'pass')
  assert.equal((await judge(api, fakeGitLab('old', { mrBase: () => 'draft' }))).kind, 'pass', 'not a protected branch')
  assert.equal((await judge(api.replace('-X PUT ', ''), fakeGitLab('old'))).kind, 'pass', 'a GET merges nothing')
})

test('should refuse an API merge whose project it cannot tell, saying how to name it (#403)', async () => {
  const landed = fakeGitLab('new')
  for (const command of [
    'glab api -X PUT projects/7/merge_requests/42/merge',
    'glab api -X PUT "projects/$ID/merge_requests/42/merge"',
    'glab api -X PUT projects/group%2Fspecs/merge_requests/$MR/merge',
    'glab api --hostname gl.example.com -X PUT projects/group%2Fspecs/merge_requests/42/merge',
    'GITLAB_REPO=group/specs glab api -X PUT projects/:id/merge_requests/42/merge',
  ]) {
    const result = await judge(command, landed)
    assert.equal(result.kind, 'violation', command)
    assert.match(result.reason ?? '', /glab mr merge <number> -R <group>\/<project>/, command)
  }
  assert.equal((await judge('glab api -X PUT projects/:id/merge_requests/42/merge', landed)).kind, 'pass')
})

test('should read the squash and message fields of an API merge (#403)', async () => {
  const api = 'glab api -X PUT projects/group%2Fspecs/merge_requests/42/merge'
  const results = {
    squash: (await judge(`${api} -F squash=true`, fakeGitLab('new'))).kind,
    body: (await judge(`${api} --input body.json`, fakeGitLab('new'))).kind,
    'no squash': (await judge(`${api} -F squash=false`, fakeGitLab('new'))).kind,
    reason: (await judge(`${api} -f "merge_commit_message=Merge b\n\nPaired-code: none (wording only)"`, fakeGitLab('old'))).kind,
  }
  assert.deepEqual(results, { squash: 'violation', body: 'violation', 'no squash': 'pass', reason: 'pass' })
})

test('should take the Paired-code line of an API merge only where GitLab records it (#403)', async () => {
  const project = 'projects/group%2Fspecs'
  const line = '-f "merge_commit_message=Paired-code: none (wording only)"'
  const merge = `glab api -X PUT ${project}/merge_requests/42/merge`
  const results = {
    merge: (await judge(`${merge} ${line}`, fakeGitLab('old'))).kind,
    'replaced by a later field': (await judge(`${merge} ${line} -f merge_commit_message=other`, fakeGitLab('old'))).kind,
    'a merge train takes no message': (await judge(`glab api -X POST ${project}/merge_trains/merge_requests/42 ${line}`, fakeGitLab('old'))).kind,
  }
  assert.deepEqual(results, { merge: 'pass', 'replaced by a later field': 'violation', 'a merge train takes no message': 'violation' })
  assert.match((await judge(merge, fakeGitLab('old'))).reason ?? '', /`merge_commit_message`/)
  const train = await judge(`glab api -X POST ${project}/merge_trains/merge_requests/42`, fakeGitLab('old'))
  assert.match(train.reason ?? '', /a merge-train call takes no message, so use `glab mr merge`/)
})

test('should refuse an API merge that xargs adds arguments to (#403)', async () => {
  const result = await judge('echo squash=true | xargs glab api -X PUT projects/group%2Fspecs/merge_requests/42/merge -F', fakeGitLab('new'))
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /`xargs` adds arguments.*glab mr merge <number> -R <group>\/<project>/)
  assert.doesNotMatch(result.reason ?? '', /review record/)
})

test('should hold a specs merge request added to a merge train through the API (#403)', async () => {
  const train = 'glab api -X POST projects/group%2Fspecs/merge_trains/merge_requests/42'
  const results = {
    early: (await judge(train, fakeGitLab('old'))).kind,
    'POST by default with a field': (await judge(`${train.replace('-X POST ', '')} -f sha=new`, fakeGitLab('old'))).kind,
    landed: (await judge(train, fakeGitLab('new'))).kind,
    'only reading the train': (await judge(train.replace('-X POST ', ''), fakeGitLab('old'))).kind,
  }
  assert.deepEqual(results, {
    early: 'violation',
    'POST by default with a field': 'violation',
    landed: 'pass',
    'only reading the train': 'pass',
  })
})

test('should leave merges in other projects alone', async () => {
  const codeMr = fakeGitLab('old', { mrHead: () => ({ project: 'group/code', commit: 'new', squash: false }) })
  assert.equal((await judge(`glab mr merge 7 -y ${RECORD}`, codeMr)).kind, 'pass')
  const sameProject = fakeGitLab('old', { mrHead: () => ({ project: 'Group/Specs', commit: 'new', squash: false }) })
  assert.equal((await judge(`glab mr merge 42 -y ${RECORD}`, sameProject)).kind, 'violation') // GitLab paths ignore case
})
