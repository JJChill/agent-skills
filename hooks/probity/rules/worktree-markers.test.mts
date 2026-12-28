// Issue #39: the probe and characterization commit gates scanned every
// file under the configured root, including linked git worktrees that
// Claude Code creates inside the repository (.claude/worktrees/agent-<id>).
// One worktree's open marker blocked commits in every other tree.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { enforceCharacterizationResolution, enforceProbeReversion } from './kotlin.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })

function write(root: string, rel: string, content: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), content)
}

/** A repo with two linked worktrees nested inside it, as Claude Code lays them out. */
function repoWithWorktrees(t: { after: (fn: () => void) => void }) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'probity-worktrees-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
  const a = join(repo, '.claude/worktrees/agent-a')
  const b = join(repo, '.claude/worktrees/agent-b')
  git(repo, 'worktree', 'add', '-q', a, '-b', 'a')
  git(repo, 'worktree', 'add', '-q', b, '-b', 'b')
  return { repo, a, b }
}

const PROBE = 'fun token() = null // probity: mutation-probe — proving the test bites\n'
const MARKED = '// probity: characterization\n@Test\nfun `rejects expired tokens`() {}\n'

const gates = [
  ['enforceProbeReversion', enforceProbeReversion, 'src/main/kotlin/Token.kt', PROBE],
  ['enforceCharacterizationResolution', enforceCharacterizationResolution, 'src/test/kotlin/TokenTest.kt', MARKED],
] as const

test('a commit is gated by the tree it is made in, wherever the command names it (#419)', async (t) => {
  const { repo, a, b } = repoWithWorktrees(t)
  write(a, 'src/test/kotlin/TokenTest.kt', MARKED)
  const rule = enforceCharacterizationResolution({ roots: [repo] })
  const verdict = async (command: string) => (await rule({ kind: 'command', command })).kind
  for (const command of [
    `set -e\ncd ${a}\ngit commit -m x`,
    `(cd ${a} && git commit -m x)`,
    `cd ${b} && ls; cd ${a}; git commit -m x`,
  ]) assert.equal(await verdict(command), 'violation', command)
  for (const command of [
    `(cd ${a} && ls); cd ${b} && git commit -m x`,
    `git -C ${a} log -1; git -C ${b} commit -m x`,
  ]) assert.equal(await verdict(command), 'pass', command)
  // Each of several commits is gated where it is made.
  assert.equal(await verdict(`cd ${a} && git commit -m x; cd ${repo} && git commit -m y`), 'violation')
  assert.equal(await verdict(`git -C ${b} commit -m x; git -C ${a} commit -m y`), 'violation')
  // A commit in the main checkout is gated there, whatever else is committed.
  write(repo, 'src/test/kotlin/MainTest.kt', MARKED)
  assert.equal(await verdict(`cd ${b} && git commit -m x; cd ${repo} && git commit -m y`), 'violation')
})

for (const [name, gate, rel, content] of gates) {
  test(`${name}: a marker in one worktree does not block a sibling worktree or the main tree`, async (t) => {
    const { repo, a, b } = repoWithWorktrees(t)
    write(a, rel, content)
    const rule = gate({ roots: [repo] })
    const fromSibling = await rule({ kind: 'command', command: `cd ${b} && git commit -m x` })
    assert.equal(fromSibling.kind, 'pass', fromSibling.reason)
    const fromMain = await rule({ kind: 'command', command: `git -C ${repo} commit -m x` })
    assert.equal(fromMain.kind, 'pass', fromMain.reason)
  })

  test(`${name}: a marker still blocks a commit in its own worktree`, async (t) => {
    const { repo, a } = repoWithWorktrees(t)
    write(a, rel, content)
    const rule = gate({ roots: [repo] })
    for (const command of [`cd ${a} && git commit -m x`, `git -C "${a}" commit -m x`]) {
      const result = await rule({ kind: 'command', command })
      assert.equal(result.kind, 'violation', command)
      assert.match(result.reason ?? '', new RegExp(`\\n\\s+${rel.replace(/\./g, '\\.')}$`))
    }
  })

  test(`${name}: a main-tree marker blocks main-tree commits but not worktree commits`, async (t) => {
    const { repo, b } = repoWithWorktrees(t)
    write(repo, rel, content)
    const rule = gate({ roots: [repo] })
    const fromMain = await rule({ kind: 'command', command: `git -C ${repo} commit -m x` })
    assert.equal(fromMain.kind, 'violation')
    assert.doesNotMatch(fromMain.reason ?? '', /\.claude\/worktrees/)
    const fromWorktree = await rule({ kind: 'command', command: `cd ${b} && git commit -m x` })
    assert.equal(fromWorktree.kind, 'pass', fromWorktree.reason)
  })

  // #397: the commit takes the staged version, not the one on disk.
  test(`${name}: a staged marker blocks the commit after the file on disk is restored`, async (t) => {
    const { repo, a } = repoWithWorktrees(t)
    for (const tree of [repo, a]) {
      write(tree, rel, content)
      write(tree, `build/${rel}`, content)
      write(tree, 'notes.md', content)
      git(tree, 'add', '-f', rel, `build/${rel}`, 'notes.md')
      write(tree, rel, 'fun token() = 1\n')
      const result = await gate({ roots: [repo] })({ kind: 'command', command: `git -C ${tree} commit -m x` })
      assert.equal(result.kind, 'violation', tree)
      const listed = (result.reason ?? '').split('\n').filter((line) => line.startsWith('    ')).map((line) => line.trim())
      assert.deepEqual(listed, [`${rel} (staged)`])
    }
  })

  test(`${name}: a marker committed earlier does not block a commit that leaves its file alone`, async (t) => {
    const { repo } = repoWithWorktrees(t)
    write(repo, rel, content)
    git(repo, 'add', '.')
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'marked')
    write(repo, rel, 'fun token() = 1\n')
    write(repo, 'notes.md', 'notes\n')
    git(repo, 'add', 'notes.md')
    const result = await gate({ roots: [repo] })({ kind: 'command', command: `git -C ${repo} commit -m x` })
    assert.equal(result.kind, 'pass', result.reason)
  })

  test(`${name}: a staged marker blocks when git ignores the file on disk`, async (t) => {
    for (const flag of ['--skip-worktree', '--assume-unchanged']) {
      const { repo } = repoWithWorktrees(t)
      write(repo, rel, content)
      git(repo, 'add', '.')
      write(repo, rel, 'fun token() = 1\n')
      git(repo, 'update-index', flag, rel)
      for (const command of ['git commit -am x', `git add ${rel} && git commit -m x`]) {
        const result = await gate({ roots: [repo] })({ kind: 'command', command: `cd ${repo} && ${command}` })
        assert.equal(result.kind, 'violation', `${flag}: ${command}`)
      }
    }
  })

  test(`${name}: a staged marker is found whatever git's own settings print`, async (t) => {
    const { repo } = repoWithWorktrees(t)
    write(repo, `app/${rel}`, content)
    git(repo, 'add', '.')
    write(repo, `app/${rel}`, 'fun token() = 1\n')
    for (const setting of [['color.ui', 'always'], ['grep.fullName', 'true'], ['diff.relative', 'true'], ['diff.noprefix', 'true']]) {
      git(repo, 'config', ...setting)
      const result = await gate({ roots: [join(repo, 'app')] })({ kind: 'command', command: `git -C ${repo} commit -m x` })
      assert.match(result.reason ?? '', new RegExp(`\\n    ${rel} \\(staged\\)$`), setting[0])
    }
  })

  test(`${name}: a staged marker does not block a commit that takes the restored file from disk`, async (t) => {
    const { repo } = repoWithWorktrees(t)
    write(repo, rel, content)
    write(repo, 'notes.md', 'notes\n')
    git(repo, 'add', '.')
    write(repo, rel, 'fun token() = 1\n')
    const expected = {
      'git commit -am x': 'pass',
      [`git commit -m x -- ${rel}`]: 'pass',
      'git commit -m x notes.md': 'pass',
      [`git add ${rel} && git commit -m x`]: 'pass',
      'npm test && git add -A && git commit -m x': 'pass',
      'git add -u src && git commit -m x': 'pass',
      [`echo 'a; b'; git add ${rel} && git status && git commit -m "x; y"`]: 'pass',
      [`git add ${rel} && git commit -F - <<'EOF'\nit's; x\nEOF`]: 'pass',
      [`git add ${rel} && # restored\n\n  git commit -m x`]: 'pass',
      // The rest commit the staged version, or may.
      [`! git add missing ${rel} && git commit -m x`]: 'violation',
      [`git add missing ${rel}; git commit -m x`]: 'violation',
      [`npm test && git add -A\ngit commit -m x`]: 'violation',
      [`git add missing ${rel} | cat && git commit -m x`]: 'violation',
      'git add notes.md && git commit -m x': 'violation',
      'git commit -i -m x notes.md': 'violation',
      'git commit -m x && git add -A': 'violation',
      'git commit -m x && git commit -am y': 'violation',
      [`git add -n ${rel}; git commit -m x`]: 'violation',
      [`git add -p ${rel}; git commit -m x`]: 'violation',
      'git commit -p -m x notes.md': 'violation',
      [`git rm --cached notes.md && git commit -m x`]: 'violation',
      [`if true; then git add ${rel}; fi; git commit -m x`]: 'violation',
      'git commit -a --no-all -m x': 'violation',
      [`git --literal-pathspecs add '*' && git commit -m x`]: 'violation',
      [`GIT_LITERAL_PATHSPECS=1 git add '*' && git commit -m x`]: 'violation',
    }
    const kinds: Record<string, string> = {}
    for (const command of Object.keys(expected)) {
      kinds[command] = (await gate({ roots: [repo] })({ kind: 'command', command: `cd ${repo} && ${command}` })).kind
    }
    assert.deepEqual(kinds, expected)
  })

  test(`${name}: a submodule-style directory (a .git file) is not scanned from the parent`, async (t) => {
    const { repo } = repoWithWorktrees(t)
    write(repo, 'vendor/lib/.git', 'gitdir: ../../.git/modules/lib\n')
    write(repo, join('vendor/lib', rel), content)
    const result = await gate({ roots: [repo] })({
      kind: 'command',
      command: `git -C ${repo} commit -m x`,
    })
    assert.equal(result.kind, 'pass', result.reason)
  })
}
