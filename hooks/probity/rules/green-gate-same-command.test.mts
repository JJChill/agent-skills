// Issue #250: a path-scoped requireGreenTestRun (enforceForPaths) read the
// files being committed from git's index only. The PreToolUse hook runs
// before any `git add` in the same command, so `git add x && git commit`
// and a pathspec commit (`git commit -m … x`) saw an empty list and passed
// with no test run. The file list now also takes the paths the command
// stages or names, and a command whose paths can't be read is in scope.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import type { RuleContext } from '@nizos/probity'

import { requireGreenTestRun } from './gates.ts'

const noRuns = { history: async () => [] } as unknown as RuleContext
const rule = requireGreenTestRun({
  command: /npm test/,
  successPattern: /passed/,
  failurePattern: /failed/,
  enforceForPaths: /^ui\/palace\//,
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
  })

function write(root: string, rel: string, content: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), content)
}

/** A repo with a committed ui file and README; the hook runs at its root. */
function repo(t: { after: (fn: () => void) => void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'probity-same-cmd-')))
  const originalCwd = process.cwd()
  t.after(() => {
    process.chdir(originalCwd)
    rmSync(root, { recursive: true, force: true })
  })
  git(root, 'init', '-q', '-b', 'main')
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 1\n')
  write(root, 'README.md', '# app\n')
  write(root, 'docs/guide.md', '# guide\n')
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'init')
  process.chdir(root)
  return root
}

const judge = (command: string) => rule({ kind: 'command', command }, noRuns)

async function expectEach(kind: 'pass' | 'violation', commands: string[]) {
  for (const command of commands) {
    const result = await judge(command)
    assert.equal(result.kind, kind, command)
  }
}

test('the issue table: every way of committing an unstaged scoped file is gated', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  await expectEach('violation', [
    'git add ui/palace/src/world/x.ts && git commit -m wip',
    'git commit -m wip ui/palace/src/world/x.ts',
    'git commit -am wip',
  ])
  git(root, 'add', 'ui/palace/src/world/x.ts')
  await expectEach('violation', ['git commit -m wip'])
})

test('pathspecs after commit options and `--` are read', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  await expectEach('violation', [
    'git commit -m wip -- ui/palace/src/world/x.ts',
    'git commit -o ui/palace/src/world/x.ts -m wip',
    'git commit --only -m wip ui/palace/src/world/x.ts',
    'git commit -i ui/palace/src/world/x.ts -m wip',
    'git commit --include -m wip ui/palace/src/world/x.ts',
    'git commit -mwip ui/palace/src/world/x.ts',
    'git commit --message=wip ui/palace/src/world/x.ts',
    'git commit -F msg.txt ui/palace/src/world/x.ts',
  ])
})

test('git stage, git add flags and a relative cd are read', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  await expectEach('violation', [
    'git stage ui/palace/src/world/x.ts && git commit -m wip',
    'git add -v -- ui/palace/src/world/x.ts && git commit -m wip',
    'git add README.md ui/palace/src/world/x.ts; git commit -m wip',
    'cd ui && git add palace/src/world/x.ts && git commit -m wip',
    'git -C ui add palace/src/world/x.ts && git commit -m wip',
    `git add ${root}/ui/palace/src/world/x.ts && git commit -m wip`,
  ])
})

test('a new untracked scoped file staged in the same command is gated', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/new.ts', 'export const y = 1\n')
  await expectEach('violation', [
    'git add ui/palace/src/world/new.ts && git commit -m wip',
    'git add -A && git commit -m wip',
    'git add ui && git commit -m wip',
  ])
})

test('whole-tree, directory and glob staging resolve to the changed files', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  await expectEach('violation', [
    'git add -A && git commit -m wip',
    'git add --all && git commit -m wip',
    'git add . && git commit -m wip',
    'git add -u && git commit -m wip',
    'git add ui && git commit -m wip',
    'git add ui/ && git commit -m wip',
    "git add 'ui/*.ts' && git commit -m wip",
    'git add ui/palace/src/world/*.ts && git commit -m wip',
    'git commit -m wip ui',
  ])
})

test('git rm and git mv in the same command are read', async (t) => {
  repo(t)
  await expectEach('violation', [
    'git rm -r -q ui/palace && git commit -m wip',
    'git rm --cached ui/palace/src/world/x.ts && git commit -m wip',
    'git mv ui/palace/src/world/x.ts ui/palace/src/world/y.ts && git commit -m wip',
    'git mv README.md ui/palace/README.md && git commit -m wip',
  ])
  await expectEach('pass', ['git rm -q docs/guide.md && git commit -m docs'])
})

test('paths the command cannot name are in scope (fail closed)', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', [
    'git add "$FILE" && git commit -m wip',
    'git add $(git ls-files -m) && git commit -m wip',
    'git ls-files -m | xargs git add && git commit -m wip',
    "sh -c 'git add README.md && git commit -m wip'",
    'git add --pathspec-from-file=list.txt && git commit -m wip',
    'git commit -m wip --pathspec-from-file=list.txt',
    'for f in a b; do git add "$f"; done && git commit -m wip',
    '(cd docs && git add guide.md) && git add ui/palace/src/world/x.ts && git commit -m wip',
    'echo $(git add README.md) && git commit -m wip',
  ])
})

test('staging only out-of-scope files still passes', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  write(root, 'README.md', '# app v2\n')
  write(root, 'docs/guide.md', '# guide v2\n')
  await expectEach('pass', [
    'git add README.md && git commit -m docs',
    'git add docs && git commit -m docs',
    'git add docs/ README.md && git commit -m docs',
    'git commit -m docs README.md',
    'git commit -m docs -- docs/guide.md',
    "git add 'docs/*.md' && git commit -m docs",
    'git add README.md && git commit -m "git add ui/palace/src/world/x.ts"',
    'cd docs && git add guide.md && git commit -m docs',
    `cd ${root} && git add README.md && git commit -m "docs(readme): v2"`,
    `git add README.md && git commit -m "$(cat <<'EOF'\ndocs: run git add ui/palace first\nEOF\n)"`,
  ])
})

test('whole-tree staging passes when nothing in scope changed', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('pass', ['git add -A && git commit -m docs', 'git add . && git commit -m docs', 'git commit -m docs'])
})

test('a nested worktree commit reads what it stages relative to its own tree', async (t) => {
  const root = repo(t)
  write(root, '.gitignore', '.claude/worktrees/\n')
  git(root, 'add', '.gitignore')
  git(root, 'commit', '-q', '-m', 'ignore worktrees')
  const worktree = join(root, '.claude/worktrees/agent-a')
  git(root, 'worktree', 'add', '-q', worktree, '-b', 'agent-a')
  write(worktree, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  write(worktree, 'README.md', '# app v2\n')
  await expectEach('violation', [
    'cd .claude/worktrees/agent-a && git add ui/palace/src/world/x.ts && git commit -m wip',
    `cd ${worktree} && git add -A && git commit -m wip`,
  ])
  await expectEach('pass', ['cd .claude/worktrees/agent-a && git add README.md && git commit -m docs'])
})
