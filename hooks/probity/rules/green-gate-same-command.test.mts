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
  const sessionCwd = process.env.PROBITY_SESSION_CWD
  delete process.env.PROBITY_SESSION_CWD
  t.after(() => {
    process.chdir(originalCwd)
    if (sessionCwd === undefined) delete process.env.PROBITY_SESSION_CWD
    else process.env.PROBITY_SESSION_CWD = sessionCwd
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

// #257 review
test('relative paths resolve from the session cwd the hook passes', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  write(root, 'docs/guide.md', '# guide v2\n')
  process.env.PROBITY_SESSION_CWD = join(root, 'ui/palace/src/world')
  await expectEach('violation', ['git add x.ts && git commit -m m', 'git commit -m m x.ts'])
  process.env.PROBITY_SESSION_CWD = join(root, 'docs')
  await expectEach('pass', ['git add guide.md && git commit -m m'])
})

test('paths are relative to the repository top, wherever the hook runs', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  process.chdir(join(root, 'ui'))
  await expectEach('violation', ['git add palace/src/world/x.ts && git commit -m m', 'git commit -m m palace/src/world/x.ts'])
  process.chdir(join(root, 'docs'))
  await expectEach('violation', ['git add ../ui/palace/src/world/x.ts && git commit -m m'])
})

test('interactive staging with no pathspec counts as the whole tree', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  await expectEach('violation', [
    'git add -p && git commit -m m',
    'git add --patch && git commit -m m',
    'git add -i && git commit -m m',
    'git add --interactive && git commit -m m',
    'git add -e && git commit -m m',
    'git add --edit && git commit -m m',
    'git commit -p -m m',
    'git commit --patch -m m',
    'git commit --interactive -m m',
  ])
  git(root, 'checkout', '--', 'ui')
  write(root, 'README.md', '# app v2\n')
  await expectEach('pass', ['git add -p && git commit -m m', 'git commit -p -m m'])
})

test('abbreviated long options are read the way git reads them', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  await expectEach('violation', [
    'git add --upd && git commit -m m',
    'git add --al && git commit -m m',
    'git add --no-ignore && git commit -m m',
  ])
})

test('xargs feeding git add through a pipe fails closed', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', ['git diff --name-only | xargs git -C . add && git commit -m m'])
})

test('a wide spec after a command that may change the tree fails closed', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', [
    'cp README.md ui/palace/z.ts && git add -A && git commit -m m',
    'echo x > ui/palace/z.ts && git add . && git commit -m m',
    'echo x | tee ui/palace/z.ts && git add -A && git commit -m m',
    'npm run fmt && git add docs && git commit -m m',
    "./gen.sh && git add 'ui/*.ts' && git commit -m m",
  ])
  await expectEach('pass', [
    'git add -A && git commit -m m',
    'git status && git add -A && git commit -m m',
    'cp README.md ui/palace/z.ts && git add README.md && git commit -m m',
  ])
})

test('git commands that write the index fail closed in a committing command', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', [
    'git apply --cached p.diff && git commit -m m',
    'git apply --index p.diff && git commit -m m',
    'git update-index --add ui/palace/z.ts && git commit -m m',
    'git read-tree HEAD && git commit -m m',
    'git restore --staged README.md && git commit -m m',
    'git checkout HEAD -- ui/palace/src/world/x.ts && git commit -m m',
    'git reset HEAD~1 && git commit -m m',
    'git stash pop && git add -A && git commit -m m',
    'git stash pop && git commit -m m',
    'git merge --squash topic && git commit -m m',
    'git pull && git commit -m m',
    'git am p.mbox && git commit -m m',
  ])
})

test('an unknown git command name, subcommand or alias fails closed', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', [
    '$GIT add README.md && git commit -m m',
    'git $SUB README.md && git commit -m m',
    'git -c alias.s=add s README.md && git commit -m m',
  ])
})

test('forced staging lists ignored files, and an in-scope directory operand counts', async (t) => {
  const root = repo(t)
  write(root, '.gitignore', 'ui/palace/gen/\n')
  git(root, 'add', '.gitignore')
  git(root, 'commit', '-q', '-m', 'ignore gen')
  write(root, 'ui/palace/gen/out.ts', 'export const g = 1\n')
  await expectEach('violation', [
    'git add -f ui && git commit -m m',
    'git add --force ui && git commit -m m',
    'git add ui/palace && git commit -m m',
  ])
  await expectEach('pass', ['git add ui && git commit -m m'])
})

test('no false positives from -u, commit pathspecs, subshells or staging after the commit', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  write(root, 'ui/palace/src/world/new.ts', 'export const y = 1\n')
  await expectEach('pass', [
    'git add -u && git commit -m m',
    'git commit -m m ui README.md',
    '(cd docs && npm run lint) && git add README.md && git commit -m m',
    'git add README.md && git commit -m m; git add ui/palace/src/world/new.ts',
    `cd ${root} && git add README.md && git commit -m "$(cat <<'EOF'\ndocs: don't stage (all) of it\n\nCo-Authored-By: x\nEOF\n)"`,
    `cd ${root} && git add README.md && git commit -F - <<'EOF'\nfix(docs): it's done)\nEOF`,
  ])
  await expectEach('violation', [
    `(cd docs && true) && git commit -F - <<'EOF'\nmsg (\nEOF\ngit add ui/palace/src/world/new.ts && git commit -m again`,
  ])
})
