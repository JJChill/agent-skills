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

test('no false positives from -u, commit pathspecs or heredoc messages', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  write(root, 'ui/palace/src/world/new.ts', 'export const y = 1\n')
  await expectEach('pass', [
    'git add -u && git commit -m m',
    'git commit -m m ui README.md',
    `cd ${root} && git add README.md && git commit -m "$(cat <<'EOF'\ndocs: don't stage (all) of it\n\nCo-Authored-By: x\nEOF\n)"`,
    `cd ${root} && git add README.md && git commit -F - <<'EOF'\nfix(docs): it's done)\nEOF`,
  ])
  await expectEach('violation', [
    // Not a flat list, or staging after the commit: the gate enforces.
    '(cd docs && npm run lint) && git add README.md && git commit -m m',
    'git add README.md && git commit -m m; git add ui/palace/src/world/new.ts',
    `(cd docs && true) && git commit -F - <<'EOF'\nmsg (\nEOF\ngit add ui/palace/src/world/new.ts && git commit -m again`,
  ])
})

// #257 second review: only a flat list of simple commands is read; anything
// more complex enforces the gate.
test('commands that are not a flat list enforce the gate', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  const scoped = 'ui/palace/src/world/x.ts'
  await expectEach('violation', [
    // parentheses in a comment or a parameter expansion faking a subshell
    `cd docs # (\n) && git add ${scoped} && git commit -m m`,
    `cd docs # )\ncd .. ; git add ${scoped}\ngit commit -m m`,
    `echo \${a:-(} && cd docs && echo \${a:-)} && cd .. && git add ${scoped} && git commit -m m`,
    `cd docs && : \${x:-(} && git add ../${scoped} && git commit -m m`,
    // a heredoc delimiter that isn't a plain word
    `cat <<'E'x\n(\nE\nEx\ngit add ${scoped} && git commit -m m`,
    `cat <<E'x'\n)\nEx\ngit add ${scoped} && git commit -m m`,
    // staging hidden from "after the commit" by background, loops or functions
    `git commit -m m & git add ${scoped}; wait`,
    `for f in ${scoped}; do git add $f; done; git commit -m m`,
    `while false; do :; done; git add ${scoped} && git commit -m m`,
    `f() { git add ${scoped}; }; f && git commit -m m`,
    `f() { cd docs; }; git add ${scoped} && git commit -m m`,
    `function f { cd docs; } ; git add ${scoped} && git commit -m m`,
    `if true; then git add ${scoped}; fi && git commit -m m`,
    `trap 'git add ${scoped}' EXIT; git commit -m m`,
    `eval git add ${scoped} && git commit -m m`,
    // brace expansion
    `git add {${scoped},README.md} && git commit -m m`,
    `git add ui/palace/src/world/{x,y}.ts && git commit -m m`,
    // CDPATH
    'CDPATH=ui cd palace && git add src/world/x.ts && git commit -m m',
    'export CDPATH=ui; cd palace && git add src/world/x.ts && git commit -m m',
    // directory stacks, unreadable cd targets, other joins
    `pushd docs && popd && git add ${scoped} && git commit -m m`,
    'cd ~/x && git add ../ui && git commit -m m',
    `git add ${scoped} || git commit -m m`,
    `git add ${scoped} | cat && git commit -m m`,
  ])
})

test('CDPATH in the environment enforces the gate for a command that cds', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  const saved = process.env.CDPATH
  t.after(() => {
    if (saved === undefined) delete process.env.CDPATH
    else process.env.CDPATH = saved
  })
  process.env.CDPATH = 'ui'
  await expectEach('violation', ['cd palace && git add src/world/x.ts && git commit -m m'])
})

test('flat commands, comments and heredoc messages still read precisely', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  write(root, 'docs/guide.md', '# guide v2\n')
  await expectEach('pass', [
    'git add -A && git commit -m m',
    'npm run lint && git add README.md && git commit -m m',
    'cd docs && git add guide.md && cd .. && git commit -m m',
    "git add README.md # it's the readme\ngit commit -m m",
    'git -C docs add guide.md && git commit -m m',
    'npm test && git add -A && git commit -m m',
    `git add README.md && git commit -m "$(cat <<'EOF'\nfix(docs): it's (finally) done\n\nCo-Authored-By: x\nEOF\n)"`,
    `git add README.md && git commit -F - <<'EOF'\nfix(docs): don't (x)\nEOF`,
    'git add README.md && git commit -m m | tail -1',
  ])
})

test('the commit tree follows the session cwd and the command into a nested worktree', async (t) => {
  const root = repo(t)
  write(root, '.gitignore', '.claude/worktrees/\n')
  git(root, 'add', '.gitignore')
  git(root, 'commit', '-q', '-m', 'ignore worktrees')
  const worktree = join(root, '.claude/worktrees/w')
  git(root, 'worktree', 'add', '-q', worktree, '-b', 'w')
  write(worktree, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  write(worktree, 'README.md', '# app v2\n')
  // Case A: reached through two cds.
  await expectEach('violation', ['cd ui && cd ../.claude/worktrees/w && git add ui/palace/src/world/x.ts && git commit -m m'])
  await expectEach('pass', ['cd ui && cd ../.claude/worktrees/w && git add README.md && git commit -m m'])
  // Case B: the session is inside the worktree, which has no config of its own.
  process.env.PROBITY_SESSION_CWD = worktree
  await expectEach('violation', ['git add ui/palace/src/world/x.ts && git commit -m m'])
  await expectEach('pass', ['git add README.md && git commit -m m'])
  git(worktree, 'add', 'ui/palace/src/world/x.ts')
  await expectEach('violation', ['git commit -m x'])
})

test('staging in another repository than the commit enforces the gate', async (t) => {
  const root = repo(t)
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'probity-other-')))
  t.after(() => rmSync(other, { recursive: true, force: true }))
  git(other, 'init', '-q', '-b', 'main')
  write(other, 'README.md', 'x\n')
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', [`git -C ${other} add README.md && git add README.md && git commit -m m`])
})

// #257 third review: aliases and hooks defined in the same command.
test('git aliases, unknown subcommands and hooks written in the command enforce the gate', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  write(root, 'README.md', '# app v2\n')
  const scoped = 'ui/palace/src/world/x.ts'
  await expectEach('violation', [
    `git config alias.stg add && git stg ${scoped} && git commit -m x`,
    `git config alias.stg add; git stg ${scoped}; git commit -m x`,
    'git config alias.ci "commit -a" && git ci -m x && git commit --allow-empty -m y',
    `git aa ${scoped} && git commit -m x`,
    'git config core.hooksPath .h && git add README.md && git commit -m x',
    'git -c core.hooksPath=.h add README.md && git commit -m x',
    'git -c core.hooksPath=.h commit -m x README.md',
    `printf '#!/bin/sh\\ngit add ${scoped}\\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit; git add README.md && git commit -m x`,
    'cp hook.sh .git/hooks/pre-commit && git add README.md && git commit -m x',
    'mv hook.sh .git/hooks/pre-commit && git add README.md && git commit -m x',
    'echo x | tee .git/hooks/pre-commit && git add README.md && git commit -m x',
    'chmod +x .git/hooks/pre-commit && git add README.md && git commit -m x',
  ])
  await expectEach('pass', [
    'git config --get user.name && git add README.md && git commit -m x',
    'cat .git/HEAD && git add README.md && git commit -m x',
  ])
})

test('writing into a configured hooks directory enforces the gate', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  git(root, 'config', 'core.hooksPath', '.husky')
  await expectEach('violation', ['cp hook.sh .husky/pre-commit && git add README.md && git commit -m x'])
  await expectEach('pass', ['git add README.md && git commit -m x'])
})

// Issue #345: a commit whose files can't be read was denied with the same
// "run the test suite" reason as a code commit, so the agent couldn't tell
// its command shape caused the deny and ran the whole suite instead.
test('a commit whose files cannot be read says why, and names the flat form', async (t) => {
  const root = repo(t)
  write(root, 'docs/guide.md', '# guide v2\n')
  const result = await judge('git add docs && git commit -m "Adds `x.md`"')
  assert.equal(result.kind, 'violation')
  const reason = result.kind === 'violation' ? result.reason : ''
  assert.match(reason, /Couldn't tell which files this commit records \(backtick\)/)
  assert.match(reason, /git add <paths> && git commit -m/)
  assert.match(reason, /in its own call/)
})

test('a readable code commit keeps the plain run-the-suite reason', async (t) => {
  const root = repo(t)
  write(root, 'ui/palace/src/world/x.ts', 'export const x = 2\n')
  const result = await judge('git add ui/palace/src/world/x.ts && git commit -m m')
  assert.equal(result.kind, 'violation')
  assert.doesNotMatch(result.kind === 'violation' ? result.reason : '', /Couldn't tell/)
})

// Issue #258: an index prepared in an earlier call isn't the one git lists.
test('a commit from an alternate index file enforces the gate', async (t) => {
  const root = repo(t)
  write(root, 'README.md', '# app v2\n')
  await expectEach('violation', [
    'GIT_INDEX_FILE=/tmp/idx git commit -m x',
    'export GIT_INDEX_FILE=/tmp/idx && git commit -m x',
  ])
  await expectEach('pass', ['git add README.md && git commit -m x'])
})

// Issue #258: an alias hides the commit, its `-a` and its tree from every
// commit gate, so it is refused whatever ran before; plain `git commit` isn't.
async function expectAliasDeny(name: string, command: string) {
  const greenRun = { kind: 'command', command: 'npm test', output: '3 passed' }
  const result = await rule({ kind: 'command', command }, { history: async () => [greenRun] } as unknown as RuleContext)
  assert.equal(result.kind, 'violation', command)
  assert.match((result as { reason: string }).reason, new RegExp(`alias \`${name}\``), command)
}

test('a commit through a configured git alias is refused, naming the alias', async (t) => {
  const root = repo(t)
  git(root, 'config', 'alias.probityci', 'commit -a')
  await expectAliasDeny('probityci', 'git probityci -m x')
})

test('a commit through an alias of an alias is refused, and an alias loop ends', async (t) => {
  const root = repo(t)
  git(root, 'config', 'alias.probityci', 'commit')
  git(root, 'config', 'alias.probitywip', 'probityci -m wip')
  git(root, 'config', 'alias.probityloop', 'probityloop -m')
  await expectAliasDeny('probitywip', 'git probitywip')
  await expectEach('pass', ['git probityloop x'])
})

test("an alias in the repository git -C names, or given with -c, is refused", async (t) => {
  const root = repo(t)
  git(root, 'config', 'alias.probityci', 'commit')
  process.chdir(tmpdir())
  await expectAliasDeny('probityci', `git -C ${root} probityci -m x`)
  await expectAliasDeny('probityone', 'git -c alias.probityone=commit probityone -m x')
})

test("an alias named like one of git's own commands is ignored, as git does", async (t) => {
  const root = repo(t)
  git(root, 'config', 'alias.status', 'commit -a')
  await expectEach('pass', ['git status'])
})

test('an alias is found after a cd, an assignment or a prefix command', async (t) => {
  const root = repo(t)
  git(root, 'config', 'alias.probityci', 'commit')
  process.chdir(tmpdir())
  await expectAliasDeny('probityci', `cd ${root} && LANG=C env git probityci -m x`)
  await expectAliasDeny('probityci', `cd -P -- ${root} && git probityci -m x`)
})

test("an unknown subcommand named like an object's own property is no alias", async (t) => {
  repo(t)
  await expectEach('pass', ['git constructor'])
})

test('a commit through a shell alias is refused', async (t) => {
  const root = repo(t)
  git(root, 'config', 'alias.probitysave', '!git commit -am wip')
  await expectAliasDeny('probitysave', 'git probitysave')
})

// Issue #345, part 2: a new branch at HEAD leaves the tree and index alone,
// and creating it in the commit command is a common habit.
test('creating a branch at HEAD in the commit command keeps the files readable', async (t) => {
  const root = repo(t)
  write(root, 'docs/guide.md', '# guide v2\n')
  await expectEach('pass', [
    'git switch -c topic && git add docs && git commit -m m',
    'git switch --create topic && git add docs && git commit -m m',
    'git checkout -b topic && git add docs && git commit -m m',
  ])
  await expectEach('violation', [
    'git switch -c topic main && git add docs && git commit -m m',
    'git switch -c topic --discard-changes && git add docs && git commit -m m',
    'git checkout -b topic -f && git add docs && git commit -m m',
    'git checkout -fb topic && git add docs && git commit -m m',
    'git switch --orphan topic && git add docs && git commit -m m',
  ])
})
