// #380: `record.requireMergeTrain` refuses GitLab merges that skip the
// project's merge train.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requireReviewRecord, type ReviewRecordGit } from './review-record.ts'

const RECORD = '-m "Merge b\n\nReviewed-by-agent: code-reviewer (ran, 0 findings)"'

function fakeGitLab(overrides: Partial<ReviewRecordGit> = {}): ReviewRecordGit {
  return {
    currentBranch: () => 'main',
    mergeFiles: () => ['src/app.kt'],
    wouldFastForward: () => false,
    prFiles: () => ['src/app.kt'],
    prBase: () => 'main',
    mrBase: () => 'main',
    mrFiles: () => ['src/app.kt'],
    mrMergeMethod: () => 'merge',
    mrHasPipeline: () => true,
    ...overrides,
  }
}

async function judge(command: string, git = fakeGitLab(), requireMergeTrain = true) {
  const rule = requireReviewRecord({ record: { enforceForPaths: /^src\//, requireMergeTrain } }, { git })
  return rule({ kind: 'command', command } as never, undefined as never)
}

test('should refuse glab mr merge that turns auto-merge off when the project requires its merge train', async () => {
  const command = `glab mr merge 42 -y --auto-merge=false ${RECORD}`
  const result = await judge(command)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /merge train/)
  assert.equal((await judge(command, fakeGitLab(), false)).kind, 'pass')
})

// glab leaves auto-merge out for a merge request with no pipeline, so GitLab
// merges it at once.
test('should refuse glab mr merge while the merge request has no pipeline', async () => {
  const command = `glab mr merge 42 -y ${RECORD}`
  const none = fakeGitLab({ mrHasPipeline: () => false })
  const result = await judge(command, none)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /no pipeline/)
  assert.equal((await judge(command, none, false)).kind, 'pass')
})

test('should refuse glab mr merge when the pipeline lookup fails, with its error', async () => {
  const offline = fakeGitLab({
    mrHasPipeline: () => {
      throw new Error('glab: connection refused')
    },
  })
  const result = await judge(`glab mr merge 42 -y ${RECORD}`, offline)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /connection refused/)
})

test('should refuse a glab api merge that does not ask for auto-merge', async () => {
  const command = 'glab api --method PUT projects/group%2Frepo/merge_requests/42/merge -f sha=abc'
  const result = await judge(command)
  assert.equal(result.kind, 'violation')
  assert.match(result.reason ?? '', /auto_merge=true/)
  assert.equal((await judge(command, fakeGitLab(), false)).kind, 'pass')
})

test('should read the parameters of a glab api merge', async () => {
  const merge = 'glab api -X PUT projects/7/merge_requests/42/merge'
  for (const command of [
    `${merge} -F auto_merge=true -F skip_merge_train=true`,
    `${merge} -F auto_merge=true -F auto_merge=false`,
    `${merge} -F auto_merge=true --input body.json`,
    `${merge} -H auto_merge=true`,
    'glab api -XPUT "projects/7/merge_requests/42/merge?auto_merge=false"',
  ]) {
    assert.equal((await judge(command)).kind, 'violation', command)
  }
  for (const command of [
    `${merge} -F auto_merge=true`,
    `${merge} --raw-field=auto_merge=true -f skip_merge_train=false`,
    `${merge} -fauto_merge=true`,
    'glab api -XPUT "projects/7/merge_requests/42/merge?auto_merge=true"',
    'glab api projects/7/merge_requests/42/merge', // a GET merges nothing
  ]) {
    assert.equal((await judge(command)).kind, 'pass', command)
  }
})

test('should take only the endpoint argument of glab api for the merge', async () => {
  const mrBase = (mr: string | undefined) => (mr === '41' ? 'dev' : 'main')
  const field = '-f "merge_commit_message=Follows /projects/g%2Fr/merge_requests/41/merge"'
  assert.equal((await judge(`glab api -X PUT ${field} projects/g%2Fr/merge_requests/42/merge`, fakeGitLab({ mrBase }))).kind, 'violation')
  for (const command of [
    'glab api -X PUT projects/7/merge_requests/42 -f "description=Uses PUT /projects/7/merge_requests/42/merge"',
    'glab issue create -t api -X PUT -d "projects/7/merge_requests/42/merge"',
  ]) {
    assert.equal((await judge(command)).kind, 'pass', command)
  }
})

test('should know the merge endpoint in the other forms GitLab and the shell accept', async () => {
  for (const endpoint of [
    'projects/7/merge_requests/42/merge/',
    '"projects/7/merge_requests/42/merge/?sha=a"',
    'projects/7/merge_requests/42/merge.json',
    '"$MR/merge"',
    '"${MR}/merge"',
    '"projects/7/merge_requests/$(cat /tmp/iid)/merge"',
    '"projects/7/$MR/merge"',
    '"${MR%/}/merge"',
    '"`cat /tmp/endpoint`/merge"',
  ]) {
    assert.equal((await judge(`glab api -X PUT ${endpoint}`)).kind, 'violation', endpoint)
  }
})

test('should read glab api flags written before api', async () => {
  for (const flags of ['--hostname gl.example.com -X PUT', '-X PUT', '--method=PUT']) {
    assert.equal((await judge(`glab ${flags} api projects/7/merge_requests/42/merge`)).kind, 'violation', flags)
  }
})

test('should refuse an API merge whose project it cannot look up, and say so', async () => {
  // A lookup here would read another project's merge request.
  const other = fakeGitLab({ mrBase: () => 'dev' })
  for (const command of [
    'glab api -X PUT projects/7/merge_requests/42/merge',
    'glab api -X PUT projects/:namespace%2Fother/merge_requests/42/merge',
    'glab api --hostname gl.example.com -X PUT projects/g%2Fr/merge_requests/42/merge',
    'glab api -X PUT https://gl.example.com/api/v4/projects/g%2Fr/merge_requests/42/merge',
  ]) {
    const result = await judge(command, other)
    assert.equal(result.kind, 'violation', command)
    assert.match(result.reason ?? '', /couldn't look up its target branch/, command)
  }
})

test('should reject a requireMergeTrain that is not true or false', () => {
  const record = { requireMergeTrain: 'false' as unknown as boolean }
  assert.throws(() => requireReviewRecord({ record }), /record\.requireMergeTrain must be true or false, not "false"/)
})

test('should leave merges into other branches alone, and hold a protected one whatever it changes', async () => {
  const asked: unknown[] = []
  const other = fakeGitLab({
    mrBase: (mr, repo) => {
      asked.push([mr, repo])
      return 'release-notes'
    },
  })
  assert.equal((await judge('glab mr merge 42 -y --auto-merge=false', other)).kind, 'pass')
  assert.equal((await judge('glab api -X PUT projects/group%2Frepo/merge_requests/42/merge', other)).kind, 'pass')
  assert.equal((await judge('glab api -X PUT projects/:id/merge_requests/43/merge', other)).kind, 'pass')
  assert.deepEqual(asked, [['42', undefined], ['42', 'group/repo'], ['43', undefined]])
  asked.length = 0
  assert.equal((await judge('GITLAB_REPO= glab api -X PUT projects/:id/merge_requests/43/merge', other)).kind, 'pass', 'an empty GITLAB_REPO')
  assert.equal((await judge('glab api -X PUT projects/group%2Fmy%2Eapp/merge_requests/42/merge', other)).kind, 'pass')
  assert.deepEqual(asked, [['43', undefined], ['42', 'group/my.app']])
  const docsOnly = fakeGitLab({ mrFiles: () => ['docs/a.md'] })
  assert.equal((await judge('glab mr merge 42 -y --auto-merge=false', docsOnly)).kind, 'violation')
})

test('should read the auto-merge flag as glab does', async () => {
  for (const flags of ['--auto-merge=0', '--auto-merge=F', '--when-pipeline-succeeds=false', '--auto-merge --auto-merge=false', '--auto-merge=$AUTO']) {
    assert.equal((await judge(`glab mr merge 42 -y ${flags} ${RECORD}`)).kind, 'violation', flags)
  }
  for (const flags of ['', '--auto-merge', '--auto-merge=true', '--auto-merge=1', '--auto-merge=false --auto-merge', '--squash-message --auto-merge=false']) {
    assert.equal((await judge(`glab mr merge 42 -y ${flags} ${RECORD}`)).kind, 'pass', flags)
  }
})
