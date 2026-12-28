// Issue #258: `git cherry-pick`, `git revert` and `git am` commit code from
// another commit or a patch, which no run in the session has tested. The
// gate refuses the ones that commit directly and names the route that
// tests the code first: bring it in uncommitted, run the suite, commit.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import type { RuleContext } from '@nizos/probity'

import { requireGreenTestRun } from './gates.ts'

const RUNS = { command: /npm test/, successPattern: /passed/, failurePattern: /failed/ }
const scoped = requireGreenTestRun({ ...RUNS, enforceForPaths: /^src\// })

const greenRun = { kind: 'command', command: 'npm test', output: '3 passed' }

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** A repo on `main` with two commits on `topic`: one in src/, one in docs/. The hook runs at its root. */
function repo(t: { after: (fn: () => void) => void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'probity-incoming-')))
  const originalCwd = process.cwd()
  const sessionCwd = process.env.PROBITY_SESSION_CWD
  delete process.env.PROBITY_SESSION_CWD
  t.after(() => {
    process.chdir(originalCwd)
    if (sessionCwd !== undefined) process.env.PROBITY_SESSION_CWD = sessionCwd
    rmSync(root, { recursive: true, force: true })
  })
  const commit = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', rel)
    return git(root, 'rev-parse', 'HEAD')
  }
  git(root, 'init', '-q', '-b', 'main')
  commit('README.md', '# app\n')
  git(root, 'switch', '-q', '-c', 'topic')
  const code = commit('src/x.ts', 'export const x = 1\n')
  const docs = commit('docs/guide.md', '# guide\n')
  git(root, 'switch', '-q', 'main')
  process.chdir(root)
  return { root, code, docs }
}

async function judge(command: string, history: unknown[] = [greenRun], rule = scoped) {
  const result = await rule({ kind: 'command', command }, { history: async () => history } as unknown as RuleContext)
  return result.kind === 'violation' ? result.reason : 'pass'
}

test('a cherry-pick that commits nothing passes', async (t) => {
  const { code } = repo(t)
  for (const command of [`git cherry-pick -n ${code}`, `git cherry-pick --no-commit ${code}`, 'git cherry-pick --abort', 'git cherry-pick --quit']) {
    assert.equal(await judge(command), 'pass', command)
  }
})

test('a cherry-pick of commits that touch no covered file passes', async (t) => {
  const { root, code, docs } = repo(t)
  assert.equal(await judge(`git cherry-pick -x ${docs}`), 'pass')
  assert.equal(await judge(`git -C ${root} cherry-pick ${code}..${docs}`), 'pass')
  assert.notEqual(await judge('git cherry-pick main..topic'), 'pass', 'a range with a covered file')
  assert.notEqual(await judge('git cherry-pick no-such-commit'), 'pass', 'a commit git cannot read')
})

test('a revert is refused and scoped the same way', async (t) => {
  const { code, docs } = repo(t)
  assert.match(await judge(`git revert --no-edit ${code}`), /git revert --no-commit/)
  assert.equal(await judge(`git revert --no-edit ${docs}`), 'pass')
  assert.equal(await judge(`git revert -n ${code}`), 'pass')
})

test('git am is refused unless its patch files touch no covered file', async (t) => {
  const { root, code, docs } = repo(t)
  const patch = (name: string, commit: string) => writeFileSync(join(root, name), `${git(root, 'format-patch', '-1', '--stdout', commit)}\n`)
  patch('code.patch', code)
  patch('docs.patch', docs)
  assert.match(await judge('git am code.patch'), /git apply --index <patch>/)
  assert.equal(await judge('git am docs.patch'), 'pass')
  assert.notEqual(await judge('git am docs.patch code.patch'), 'pass')
  assert.notEqual(await judge('git am < docs.patch'), 'pass', 'a patch on stdin is not read')
  assert.equal(await judge('git am --abort'), 'pass')
  assert.notEqual(await judge('git am -n code.patch'), 'pass', 'to git am, -n is --no-verify')
})

test('a run from before the change came in does not count for its commit', async (t) => {
  const { root, code } = repo(t)
  git(root, 'cherry-pick', '--no-commit', code)
  const pick = { kind: 'command', command: `git cherry-pick --no-commit ${code}`, output: '' }
  assert.match(await judge('git commit -m x', [greenRun, pick]), /Run the test suite after the last change/)
  assert.equal(await judge('git commit -m x', [greenRun, pick, greenRun]), 'pass')
  const quit = { kind: 'command', command: 'git cherry-pick --quit', output: '' }
  assert.equal(await judge('git commit -m x', [pick, greenRun, quit]), 'pass', 'quitting leaves the files alone')
})

test('git apply brings a change in too, unless it only checks or reports', async (t) => {
  const { root } = repo(t)
  writeFileSync(join(root, 'README.md'), '# app v2\n')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/y.ts'), 'export const y = 1\n')
  git(root, 'add', '.')
  const ran = (command: string) => ({ kind: 'command', command, output: '' })
  assert.notEqual(await judge('git commit -m x', [greenRun, ran('git apply --index code.patch')]), 'pass')
  assert.equal(await judge('git commit -m x', [greenRun, ran('git apply --check code.patch')]), 'pass')
  assert.equal(await judge('git commit -m x', [greenRun, ran('git apply --stat code.patch')]), 'pass')
  assert.equal(await judge('git commit -m x', [greenRun, ran('git apply --numstat code.patch')]), 'pass')
  assert.equal(await judge('git commit -m x', [greenRun, ran('git apply --summary code.patch')]), 'pass')
  assert.notEqual(await judge('git commit -m x', [greenRun, ran('git apply --stat --apply code.patch')]), 'pass')
})

test('bringing a change in and committing it in one command is refused', async (t) => {
  const { code } = repo(t)
  assert.match(await judge(`git cherry-pick -n ${code} && git commit -m x`), /in a command of its own/)
  assert.match(await judge('git apply --index code.patch && npm test && git commit -m x'), /in a command of its own/)
})

test('a run in the same command counts when it comes after the change', async (t) => {
  const { root, code } = repo(t)
  git(root, 'cherry-pick', '--no-commit', code)
  const ran = (command: string) => ({ kind: 'command', command, output: '3 passed' })
  assert.equal(await judge('git commit -m x', [ran(`git cherry-pick -n ${code} && npm test`)]), 'pass')
  assert.notEqual(await judge('git commit -m x', [ran(`npm test && git cherry-pick -n ${code}`)]), 'pass')
})

test('a change brought into another worktree leaves this one\'s run standing', async (t) => {
  const { root, code } = repo(t)
  const other = `${root}-other`
  git(root, 'worktree', 'add', '-q', '-b', 'other', other)
  t.after(() => rmSync(other, { recursive: true, force: true }))
  git(root, 'cherry-pick', '--no-commit', code)
  const ran = (command: string) => ({ kind: 'command', command, output: '' })
  assert.equal(await judge('git commit -m x', [greenRun, ran(`cd ${other} && git cherry-pick -n ${code}`)]), 'pass')
  assert.notEqual(await judge('git commit -m x', [greenRun, ran(`cd ${root} && git cherry-pick -n ${code}`)]), 'pass')
})

test('common options that move no path keep the scope readable', async (t) => {
  const { docs } = repo(t)
  for (const options of ['-s', '--signoff', '-e', '--edit', '-m 1', '--mainline 1', '--mainline=1', '--ff', '-S', '--gpg-sign']) {
    assert.equal(await judge(`git cherry-pick ${options} ${docs}`), 'pass', options)
  }
  assert.notEqual(await judge(`git cherry-pick -X subtree=src ${docs}`), 'pass', 'an option that moves the files')
})

test('looking at a stopped git am, or asking for help, passes', async (t) => {
  repo(t)
  for (const command of ['git am --show-current-patch', 'git am --show-current-patch=diff', 'git cherry-pick -h', 'git revert --help']) {
    assert.equal(await judge(command), 'pass', command)
  }
})

test('continuing after a conflict is refused, and the reason says how to finish', async (t) => {
  repo(t)
  assert.match(await judge('git cherry-pick --continue'), /After a conflict, stage the resolution, run the suite and `git commit`/)
})

test('a covered file in a patch is seen from a subdirectory', async (t) => {
  const { root, code } = repo(t)
  writeFileSync(join(root, 'code.patch'), `${git(root, 'format-patch', '-1', '--stdout', code)}\n`)
  mkdirSync(join(root, 'docs'))
  assert.notEqual(await judge('cd docs && git am ../code.patch'), 'pass')
  assert.notEqual(await judge('git -C docs am ../code.patch'), 'pass')
})

test('a patch that moves a covered file out of scope is refused', async (t) => {
  const { root } = repo(t)
  git(root, 'switch', '-q', 'topic')
  git(root, 'mv', 'src/x.ts', 'docs/x.ts')
  git(root, 'commit', '-q', '-m', 'move')
  writeFileSync(join(root, 'move.patch'), `${git(root, 'format-patch', '-1', '-M', '--stdout')}\n`)
  assert.notEqual(await judge('git am move.patch'), 'pass')
})

test('a covered file is seen through an annotated tag', async (t) => {
  const { root, code } = repo(t)
  git(root, 'tag', '-a', 'v1', '-m', 'release', code)
  assert.notEqual(await judge('git cherry-pick v1'), 'pass')
})

test('the scope is not trusted after a step that can change what the names mean', async (t) => {
  const { docs } = repo(t)
  assert.notEqual(await judge(`git fetch && git cherry-pick ${docs}`), 'pass')
  assert.notEqual(await judge(`curl -o docs.patch https://example.test/p && git cherry-pick ${docs}`), 'pass')
  mkdirSync('docs')
  assert.equal(await judge(`cd docs && git cherry-pick ${docs}`), 'pass')
})

test('the scope is not trusted in a directory the hook cannot resolve', async (t) => {
  const { docs } = repo(t)
  for (const command of ['cd "$WT" && git', 'cd - && git', 'cd && git', 'git -C "$WT"']) {
    assert.notEqual(await judge(`${command} cherry-pick ${docs}`), 'pass', command)
  }
})

test('the scope is not trusted for a repository named another way', async (t) => {
  const { docs } = repo(t)
  for (const command of ['git --git-dir=../w/.git', 'git --git-dir ../w/.git', 'git --work-tree=../w', 'GIT_DIR=../w/.git git']) {
    assert.notEqual(await judge(`${command} cherry-pick ${docs}`), 'pass', command)
  }
})

test('under a scope, the refusal says how a change to uncovered files gets through', async (t) => {
  const { code, docs } = repo(t)
  const alone = /If it touches no code the suite covers, run it in a call of its own/
  assert.match(await judge(`git status && git cherry-pick ${docs}`), alone)
  const unscoped = requireGreenTestRun(RUNS)
  assert.doesNotMatch(await judge(`git cherry-pick ${code}`, [greenRun], unscoped), alone)
})

test('a merge commit is read against each parent, whatever log.diffMerges says', async (t) => {
  const { root, code } = repo(t)
  git(root, 'switch', '-q', '-c', 'side')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'side')
  git(root, 'merge', '-q', '--no-ff', '-m', 'merge', code)
  const merge = git(root, 'rev-parse', 'HEAD')
  git(root, 'switch', '-q', '-')
  git(root, 'config', 'log.diffMerges', 'dense-combined')
  assert.notEqual(await judge(`git cherry-pick -m 1 ${merge}`), 'pass')
})

test('a later option that commits or applies after all wins', async (t) => {
  const { code } = repo(t)
  assert.notEqual(await judge(`git cherry-pick -n --commit ${code}`), 'pass')
})

test('a cherry-pick that commits covered code is refused even after a green run', async (t) => {
  const { code } = repo(t)
  const reason = await judge(`git cherry-pick ${code}`)
  assert.match(reason, /git cherry-pick --no-commit/)
  assert.match(reason, /one commit at a time/)
  assert.match(reason, /`git commit -C <commit>` keeps its author and message/)
})
