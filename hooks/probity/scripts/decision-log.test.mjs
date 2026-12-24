// Issue #267, PR 1: where the decision log goes, and the appender that
// writes one line to it without following links, blocking on a FIFO,
// or throwing.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { LINE_CAP, appendDecisionLine, appendLine, decisionLogTarget, directoryProblem, fileProblem, formatDecisionLine, keyForPath, logFileName, repositoryKey } from './decision-log.mjs'

const MODULE_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'decision-log.mjs')).href

const NOW = new Date('2026-12-08T10:15:02.123Z')

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'decision-log-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore' })

/** A repository at `<base>/project` with one commit. */
function repository(base, name = 'project') {
  const project = join(base, name)
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, 'src', 'Main.kt'), 'fun main() {}\n')
  git(project, 'init', '-q', '-b', 'main')
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'init')
  return project
}

test('logFileName is one file per UTC month', () => {
  assert.equal(logFileName(NOW), '2026-12.jsonl')
  assert.equal(logFileName(new Date('2026-12-31T23:30:00-05:00')), '2027-01.jsonl')
  assert.equal(logFileName(new Date('2027-03-01T00:00:00Z')), '2027-03.jsonl')
})

test('PROBITY_DECISION_LOG set to off, 0, false, no or none, in any case, turns the log off', () => {
  for (const value of ['off', ' OFF ', '0', 'false', 'False', 'no', 'NO', 'none', 'None']) {
    assert.equal(decisionLogTarget({ env: { PROBITY_DECISION_LOG: value }, home: '/h', projectDir: '/p', now: NOW }), null, value)
  }
})

test('PROBITY_DECISION_LOG ending in .jsonl names the file', () => {
  assert.deepEqual(decisionLogTarget({ env: { PROBITY_DECISION_LOG: '/logs/all.jsonl' }, home: '/h', projectDir: '/p', now: NOW }), {
    base: '/logs',
    levels: [],
    file: '/logs/all.jsonl',
  })
})

test('any other PROBITY_DECISION_LOG path names a directory of monthly files', () => {
  assert.deepEqual(decisionLogTarget({ env: { PROBITY_DECISION_LOG: '/logs/probity' }, home: '/h', projectDir: '/p', now: NOW }), {
    base: '/logs/probity',
    levels: [],
    file: '/logs/probity/2026-12.jsonl',
  })
})

test('a leading ~/ in PROBITY_DECISION_LOG is the home directory', () => {
  assert.deepEqual(decisionLogTarget({ env: { PROBITY_DECISION_LOG: '~/logs' }, home: '/h', projectDir: '/p', now: NOW }), {
    base: '/h/logs',
    levels: [],
    file: '/h/logs/2026-12.jsonl',
  })
  assert.equal(decisionLogTarget({ env: { PROBITY_DECISION_LOG: '~/all.jsonl' }, home: '/h', projectDir: '/p', now: NOW }).file, '/h/all.jsonl')
  assert.deepEqual(decisionLogTarget({ env: { PROBITY_DECISION_LOG: '~/logs' }, home: '', projectDir: '/p', now: NOW }), {
    problem: 'PROBITY_DECISION_LOG: no home directory for ~/',
  })
})

test('a PROBITY_DECISION_LOG that is not an absolute path is refused with a reason, and nothing is created', (t) => {
  const project = scratch(t)
  for (const value of ['logs', 'logs/all.jsonl', './logs', '..', '~', '~other/logs', 'offline']) {
    const target = decisionLogTarget({ env: { PROBITY_DECISION_LOG: value }, home: '/h', projectDir: project, now: NOW })
    assert.deepEqual(target, { problem: 'PROBITY_DECISION_LOG: not an absolute path' }, value)
    assert.equal(appendLine(target, 'x\n'), 'PROBITY_DECISION_LOG: not an absolute path')
    assert.equal(appendDecisionLine(target, ENTRY), 'PROBITY_DECISION_LOG: not an absolute path')
  }
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(dirname(project)).filter((name) => name === 'all.jsonl' || name === '2026-12.jsonl'), [])
})

test('by default the log is in the per-user state directory, keyed by repository', (t) => {
  const project = repository(scratch(t))
  const key = repositoryKey(project)
  for (const env of [{}, { PROBITY_DECISION_LOG: '' }, { PROBITY_DECISION_LOG: '  ' }]) {
    assert.deepEqual(decisionLogTarget({ env, home: '/h', projectDir: project, now: NOW }), {
      base: '/h/.local/state',
      levels: ['probity', 'decisions', key],
      file: `/h/.local/state/probity/decisions/${key}/2026-12.jsonl`,
    })
  }
  assert.equal(decisionLogTarget({ env: { XDG_STATE_HOME: '/state' }, home: '/h', projectDir: project, now: NOW }).file, `/state/probity/decisions/${key}/2026-12.jsonl`)
  // The XDG spec says a relative value is invalid and is ignored.
  assert.equal(decisionLogTarget({ env: { XDG_STATE_HOME: 'state' }, home: '/h', projectDir: project, now: NOW }).base, '/h/.local/state')
})

test('with no home directory and no XDG_STATE_HOME there is nowhere to write, and the target says so', () => {
  for (const home of ['', 'relhome', './relhome']) {
    assert.deepEqual(decisionLogTarget({ env: {}, home, projectDir: '/p', now: NOW }), { problem: 'no home directory' }, JSON.stringify(home))
    assert.equal(decisionLogTarget({ env: { XDG_STATE_HOME: '/state' }, home, projectDir: '/p', now: NOW }).base, '/state')
  }
})

test('a home directory that is not an absolute path is no home for ~/ either', () => {
  for (const home of ['', 'relhome']) {
    assert.deepEqual(decisionLogTarget({ env: { PROBITY_DECISION_LOG: '~/logs' }, home, projectDir: '/p', now: NOW }), {
      problem: 'PROBITY_DECISION_LOG: no home directory for ~/',
    }, JSON.stringify(home))
  }
})

/** `script` run in a child process with `env` as its whole environment and a 5-second limit; gives what it printed, parsed. */
function inChild(script, env = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env, timeout: 5000, killSignal: 'SIGKILL' })
  assert.equal(result.error?.code, undefined, 'the child took more than 5 seconds')
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('a HOME that is relative or empty gives no default log, and creates nothing', (t) => {
  const work = scratch(t)
  for (const home of ['relhome', '']) {
    const target = inChild(`
      import { decisionLogTarget } from ${JSON.stringify(MODULE_URL)}
      process.chdir(${JSON.stringify(work)})
      process.stdout.write(JSON.stringify(decisionLogTarget({ env: {}, projectDir: '/p' }) ?? 'null'))
    `, { HOME: home })
    assert.deepEqual(target, { problem: 'no home directory' }, JSON.stringify(home))
  }
  assert.deepEqual(readdirSync(work), [])
})

test('with the working directory removed, decisionLogTarget and repositoryKey answer without throwing', (t) => {
  const gone = join(scratch(t), 'gone')
  const state = join(scratch(t), 'state')
  const result = inChild(`
    import { mkdirSync, rmSync } from 'node:fs'
    import { decisionLogTarget, repositoryKey } from ${JSON.stringify(MODULE_URL)}
    mkdirSync(${JSON.stringify(gone)})
    process.chdir(${JSON.stringify(gone)})
    rmSync(${JSON.stringify(gone)}, { recursive: true })
    const run = (f) => { try { return { value: f() ?? 'null' } } catch (error) { return { threw: String(error?.code ?? error) } } }
    process.stdout.write(JSON.stringify({
      target: run(() => decisionLogTarget({ env: { XDG_STATE_HOME: ${JSON.stringify(state)} }, home: '/h' })),
      key: run(() => repositoryKey('.')),
      relative: run(() => repositoryKey('a/b')),
    }))
  `)
  assert.deepEqual(result.target, { value: { problem: 'no working directory' } })
  assert.match(result.key.value ?? result.key.threw, /^[A-Za-z0-9._-]+-[0-9a-f]{8}$/)
  assert.match(result.relative.value ?? result.relative.threw, /^b-[0-9a-f]{8}$/)
  assert.equal(existsSync(state), false)
})

test('the repository key is the same from the main checkout, a nested worktree and a sibling worktree, and survives their removal', (t) => {
  const base = scratch(t)
  const project = repository(base)
  const nested = join(project, 'wt')
  const sibling = join(base, 'sibling')
  writeFileSync(join(project, '.gitignore'), 'wt/\n')
  git(project, 'worktree', 'add', '-q', nested, '-b', 'nested')
  git(project, 'worktree', 'add', '-q', sibling, '-b', 'sibling')

  const key = repositoryKey(project)
  assert.match(key, /^project-[0-9a-f]{8}$/)
  assert.equal(repositoryKey(join(project, 'src')), key)
  assert.equal(repositoryKey(nested), key)
  assert.equal(repositoryKey(join(nested, 'src')), key)
  assert.equal(repositoryKey(sibling), key)
  assert.equal(repositoryKey(join(sibling, 'src')), key)

  git(project, 'worktree', 'remove', '--force', sibling)
  assert.equal(repositoryKey(project), key)
  assert.equal(repositoryKey(nested), key)
  git(project, 'worktree', 'remove', '--force', nested)
  assert.equal(repositoryKey(project), key)
})

test('two clones of the same name get different keys', (t) => {
  const one = repository(join(scratch(t), 'a'))
  const two = repository(join(scratch(t), 'b'))
  assert.notEqual(repositoryKey(one), repositoryKey(two))
  assert.equal(repositoryKey(one).split('-')[0], 'project')
})

test('a bare repository with worktrees is keyed by the bare directory', (t) => {
  const base = scratch(t)
  const project = repository(base)
  const bare = join(base, 'shop.git')
  git(base, 'clone', '-q', '--bare', project, bare)
  git(bare, 'worktree', 'add', '-q', join(base, 'one'), 'main')
  git(bare, 'worktree', 'add', '-q', join(base, 'two'), '-b', 'two')
  const key = repositoryKey(join(base, 'one'))
  assert.match(key, /^shop-[0-9a-f]{8}$/)
  assert.equal(repositoryKey(join(base, 'two', 'src')), key)
  assert.notEqual(key, repositoryKey(project))
})

test('a bare clone kept in .bare beside a .git file is named by the folder holding it', (t) => {
  const base = scratch(t)
  const project = repository(base)
  const holder = join(base, 'shop')
  mkdirSync(holder)
  git(holder, 'clone', '-q', '--bare', project, '.bare')
  writeFileSync(join(holder, '.git'), 'gitdir: ./.bare\n')
  git(holder, 'worktree', 'add', '-q', join(holder, 'main'), 'main')
  const key = repositoryKey(join(holder, 'main'))
  assert.match(key, /^shop-[0-9a-f]{8}$/)
  assert.equal(repositoryKey(holder), key)
})

test('a submodule is its own repository, named by its directory', (t) => {
  const base = scratch(t)
  const library = repository(base, 'library')
  const project = repository(base)
  git(project, 'submodule', 'add', '-q', library, 'libs/lib')
  const key = repositoryKey(join(project, 'libs', 'lib'))
  assert.match(key, /^lib-[0-9a-f]{8}$/)
  assert.equal(repositoryKey(join(project, 'libs', 'lib', 'src')), key)
  assert.notEqual(key, repositoryKey(project))
  assert.notEqual(key, repositoryKey(library))
})

/** Whether `dir` or a folder above it holds `.git`, so it can't stand for a folder with no git. */
function insideGit(dir) {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true
    if (dirname(at) === at) return false
  }
}

test('a folder with no git is keyed by its own real path', (t) => {
  const base = scratch(t)
  if (insideGit(base)) return t.skip('the temp directory is inside a git repository')
  const folder = join(base, 'notes')
  mkdirSync(folder)
  const key = repositoryKey(folder)
  assert.match(key, /^notes-[0-9a-f]{8}$/)
  assert.equal(repositoryKey(folder), key)
  mkdirSync(join(base, 'other'))
  assert.notEqual(repositoryKey(join(base, 'other')).split('-')[1], key.split('-')[1])
  const odd = join(base, 'a b:c\u00e9')
  mkdirSync(odd)
  assert.match(repositoryKey(odd), /^a_b_c_-[0-9a-f]{8}$/)
  assert.match(repositoryKey(join(base, 'does-not-exist')), /^does-not-exist-[0-9a-f]{8}$/)
})

test('the key of a canonical path matches every vector the ports share', () => {
  const { vectors } = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'decision-log-keys.json'), 'utf8'))
  assert.ok(vectors.length >= 10)
  for (const { note, path, git, key } of vectors) assert.equal(keyForPath(path, git), key, note)
})

test('the same repository named in another case gets one key', (t) => {
  const base = scratch(t)
  const project = repository(join(base, 'a'), 'same')
  const other = join(base, 'a', 'SAME')
  if (!existsSync(other)) return t.skip('this file system is case-sensitive, so the case of a path cannot differ for one folder')
  assert.equal(repositoryKey(other), repositoryKey(project))
  assert.match(repositoryKey(join(other, 'src')), /^same-[0-9a-f]{8}$/)
  if (insideGit(base)) return
  const plain = join(base, 'plain')
  mkdirSync(plain)
  assert.equal(repositoryKey(join(base, 'PLAIN')), repositoryKey(plain))
})

test('the same folder named in NFC and in NFD gets one key', (t) => {
  const base = scratch(t)
  const project = repository(base, 'caf\u00e9')
  const decomposed = join(base, 'cafe\u0301')
  if (!existsSync(decomposed)) return t.skip('this file system tells NFC and NFD names apart, so they name two folders')
  assert.equal(repositoryKey(decomposed), repositoryKey(project))
  assert.match(repositoryKey(decomposed), /^caf_-[0-9a-f]{8}$/)
})

test('an orphaned worktree, whose .git file names a gitdir that is gone, gets one key from every depth', (t) => {
  const lane = join(scratch(t), 'lane')
  mkdirSync(join(lane, 'src', 'deep'), { recursive: true })
  writeFileSync(join(lane, '.git'), `gitdir: ${join(dirname(lane), 'main', '.git', 'worktrees', 'lane')}\n`)
  const key = repositoryKey(lane)
  assert.equal(key, keyForPath(lane, false))
  assert.equal(repositoryKey(join(lane, 'src')), key)
  assert.equal(repositoryKey(join(lane, 'src', 'deep')), key)
})

test('a .git that exists in another form but leads nowhere keys the folder holding it, from any depth', (t) => {
  const base = scratch(t)
  const project = repository(base)
  const realGitdir = join(project, '.git')
  const target = join(base, 'gitfile')
  writeFileSync(target, `gitdir: ${realGitdir}\n`)
  const forms = {
    'a FIFO': (dotGit) => execFileSync('mkfifo', [dotGit]),
    'a symlink to a file': (dotGit) => symlinkSync(target, dotGit),
    'a symlink to /dev/null': (dotGit) => symlinkSync('/dev/null', dotGit),
    'a dangling symlink': (dotGit) => symlinkSync(join(base, 'nowhere'), dotGit),
    'a file over 4,096 bytes': (dotGit) => writeFileSync(dotGit, `gitdir: ${realGitdir}\n`.padEnd(5000, '\n')),
    'a file with junk before the gitdir line': (dotGit) => writeFileSync(dotGit, `junk\ngitdir: ${realGitdir}\n`),
    'a file whose gitdir line starts with a space': (dotGit) => writeFileSync(dotGit, ` gitdir: ${realGitdir}\n`),
  }
  for (const [form, make] of Object.entries(forms)) {
    const holder = join(base, form.replace(/[^a-z0-9]+/gi, '-'))
    mkdirSync(join(holder, 'sub'), { recursive: true })
    make(join(holder, '.git'))
    const key = keyForPath(holder, false)
    assert.equal(repositoryKey(holder), key, form)
    assert.equal(repositoryKey(join(holder, 'sub')), key, `${form}, from a subfolder`)
  }
  // The same gitdir line, alone and at the start of a small file, is followed.
  const good = join(base, 'good')
  mkdirSync(join(good, 'sub'), { recursive: true })
  writeFileSync(join(good, '.git'), `gitdir: ${realGitdir}\n`)
  assert.equal(repositoryKey(join(good, 'sub')), repositoryKey(project))
})

test('a broken .git file still gives a key, without throwing', (t) => {
  const base = scratch(t)
  const broken = join(base, 'broken')
  mkdirSync(broken)
  writeFileSync(join(broken, '.git'), 'not a gitdir line\n')
  assert.match(repositoryKey(broken), /^broken-[0-9a-f]{8}$/)
  const missing = join(base, 'missing')
  mkdirSync(missing)
  writeFileSync(join(missing, '.git'), 'gitdir: /nowhere/at/all\n')
  assert.match(repositoryKey(missing), /^missing-[0-9a-f]{8}$/)
  if (!existsSync('/.git')) assert.match(repositoryKey('/'), /^repo-[0-9a-f]{8}$/)
})

/**
 * repositoryKey run in a child process with a 3-second limit, while
 * `statSync` and `lstatSync` report `swapped` as the small regular file
 * `decoy`. That is what a look by name sees when a swapper puts the real
 * file back for an instant, so the read meets the FIFO or device every
 * time, with no race to win. A read that blocks fails the test instead
 * of hanging the suite.
 */
function keyInChild(dir, swapped, decoy) {
  const script = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const [dir, swapped, decoy] = process.argv.slice(1)
    const lie = (real) => (path, ...rest) => real(String(path) === swapped ? decoy : path, ...rest)
    fs.statSync = lie(fs.statSync)
    fs.lstatSync = lie(fs.lstatSync)
    syncBuiltinESMExports()
    const { repositoryKey } = await import(${JSON.stringify(MODULE_URL)})
    const started = performance.now()
    const key = repositoryKey(dir)
    process.stdout.write(JSON.stringify({ key, ms: performance.now() - started }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir, swapped, decoy], {
    encoding: 'utf8',
    timeout: 3000,
    killSignal: 'SIGKILL',
  })
  assert.equal(result.error?.code, undefined, 'the key lookup blocked past 3 seconds')
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

for (const [where, kind] of [['.git', 'a FIFO'], ['.git', 'a symlink to /dev/zero'], ['commondir', 'a FIFO'], ['commondir', 'a symlink to /dev/zero']]) {
  test(`${kind} at ${where} is never read, even when a look by name says it is a small file`, { timeout: 10000 }, (t) => {
    const base = scratch(t)
    if (insideGit(base)) return t.skip('the temp directory is inside a git repository')
    const tree = join(base, 'tree')
    const gitdir = join(base, 'gitdir')
    mkdirSync(tree)
    mkdirSync(gitdir)
    const decoy = join(base, 'decoy')
    writeFileSync(decoy, `gitdir: ${gitdir}\n`)
    const swapped = join(where === '.git' ? tree : gitdir, where)
    if (where === 'commondir') writeFileSync(join(tree, '.git'), `gitdir: ${gitdir}\n`)
    if (kind === 'a FIFO') execFileSync('mkfifo', [swapped])
    else symlinkSync('/dev/zero', swapped)
    const { key, ms } = keyInChild(tree, swapped, decoy)
    assert.match(key, where === '.git' ? /^tree-[0-9a-f]{8}$/ : /^gitdir-[0-9a-f]{8}$/)
    assert.ok(ms < 1000, `took ${ms} ms`)
  })
}

test('a .git that is a symlink to a git directory is followed, and one to a file is not', (t) => {
  const base = scratch(t)
  if (insideGit(base)) return t.skip('the temp directory is inside a git repository')
  const project = repository(base)
  const linked = join(base, 'linked')
  mkdirSync(linked)
  symlinkSync(join(project, '.git'), join(linked, '.git'))
  assert.equal(repositoryKey(linked), repositoryKey(project))
  const file = join(base, 'gitfile')
  writeFileSync(file, `gitdir: ${join(project, '.git')}\n`)
  const viaFile = join(base, 'via-file')
  mkdirSync(viaFile)
  symlinkSync(file, join(viaFile, '.git'))
  assert.match(repositoryKey(viaFile), /^via-file-[0-9a-f]{8}$/)
})

// The appender.

/** A target shaped like the default one, under a private state directory. */
function stateTarget(t) {
  const state = join(scratch(t), 'state')
  mkdirSync(state, { mode: 0o700 })
  const levels = ['probity', 'decisions', 'project-0123abcd']
  return { state, target: { base: state, levels, file: join(state, ...levels, '2026-12.jsonl') } }
}

/** The target's levels made as real directories, as the appender would. */
function makeLevels(target, count = target.levels.length) {
  let dir = target.base
  for (const level of target.levels.slice(0, count)) {
    dir = join(dir, level)
    mkdirSync(dir, { mode: 0o700 })
  }
  return dir
}

const mode = (path) => statSync(path).mode & 0o777

/**
 * appendLine run in a child process with a 5-second limit, so a write
 * that blocks fails the test instead of hanging the suite. Gives what
 * appendLine returned (null when written, else why not) and its time.
 */
function appendInChild(target, text = '{"v":1}\n') {
  const script = `
    import { appendLine } from ${JSON.stringify(MODULE_URL)}
    const started = performance.now()
    const problem = appendLine(JSON.parse(process.argv[1]), ${JSON.stringify(text)})
    process.stdout.write(JSON.stringify({ problem, ms: performance.now() - started }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(target)], {
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  })
  assert.equal(result.error?.code, undefined, 'the appender blocked past 5 seconds')
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('appendLine creates the levels 0700 and the file 0600, and appends', (t) => {
  const { state, target } = stateTarget(t)
  assert.equal(appendLine(target, '{"n":1}\n'), null)
  assert.equal(appendLine(target, '{"n":2}\n'), null)
  assert.equal(readFileSync(target.file, 'utf8'), '{"n":1}\n{"n":2}\n')
  assert.equal(mode(join(state, 'probity')), 0o700)
  assert.equal(mode(join(state, 'probity', 'decisions')), 0o700)
  assert.equal(mode(dirname(target.file)), 0o700)
  assert.equal(mode(target.file), 0o600)
})

test('appendLine creates a missing base directory 0700, and the base may be a link the user made', (t) => {
  const base = scratch(t)
  const target = { base: join(base, 'a', 'b'), levels: [], file: join(base, 'a', 'b', 'all.jsonl') }
  assert.equal(appendLine(target, 'x\n'), null)
  assert.equal(mode(join(base, 'a', 'b')), 0o700)
  symlinkSync(join(base, 'a', 'b'), join(base, 'link'))
  assert.equal(appendLine({ base: join(base, 'link'), levels: [], file: join(base, 'link', 'all.jsonl') }, 'y\n'), null)
  assert.equal(readFileSync(target.file, 'utf8'), 'x\ny\n')
})

test('a FIFO with no reader at the log path is refused at once instead of blocking', (t) => {
  const { target } = stateTarget(t)
  makeLevels(target)
  execFileSync('mkfifo', [target.file])
  const { problem, ms } = appendInChild(target)
  assert.equal(problem, 'open failed: ENXIO')
  assert.ok(ms < 1000, `took ${ms} ms`)
})

test('a FIFO with a reader at the log path gets nothing', { timeout: 15000 }, async (t) => {
  const { target } = stateTarget(t)
  makeLevels(target)
  execFileSync('mkfifo', [target.file])
  const reader = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { constants, openSync, readSync } from 'node:fs'
      const fd = openSync(process.argv[1], constants.O_RDONLY | constants.O_NONBLOCK)
      process.stdout.write('ready\\n')
      process.stdin.resume()
      process.stdin.on('end', () => {
        let total = 0
        const buffer = Buffer.alloc(65536)
        try { for (let n; (n = readSync(fd, buffer)) > 0; ) total += n } catch {}
        process.stdout.write('read ' + total)
        process.exit(0)
      })
      `,
      target.file,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  t.after(() => reader.kill('SIGKILL'))
  let output = ''
  reader.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk))
  while (!output.includes('ready')) await once(reader.stdout, 'data')
  const { problem, ms } = appendInChild(target)
  reader.stdin.end()
  // 'close', not 'exit': its last output can arrive after 'exit' (#360).
  await once(reader, 'close')
  assert.equal(problem, 'log file: not a regular file')
  assert.ok(ms < 1000, `took ${ms} ms`)
  assert.match(output, /read 0$/)
})

test('a symlink at the log path is refused and its target left alone', (t) => {
  const { state, target } = stateTarget(t)
  makeLevels(target)
  const elsewhere = join(state, 'elsewhere.jsonl')
  symlinkSync(elsewhere, target.file)
  assert.equal(appendLine(target, 'x\n'), 'open failed: ELOOP')
  assert.equal(existsSync(elsewhere), false, 'the open followed the link and created its target')
  writeFileSync(elsewhere, 'mine\n')
  assert.equal(appendLine(target, 'x\n'), 'open failed: ELOOP')
  assert.equal(readFileSync(elsewhere, 'utf8'), 'mine\n')
})

test('a hard link at the log path is refused and the other file left alone', (t) => {
  const { state, target } = stateTarget(t)
  makeLevels(target)
  const other = join(state, 'other.txt')
  writeFileSync(other, 'mine\n', { mode: 0o600 })
  linkSync(other, target.file)
  assert.equal(appendLine(target, 'x\n'), 'log file: links')
  assert.equal(readFileSync(other, 'utf8'), 'mine\n')
})

test('a log file with any group or other permission bit is refused and left as it is', (t) => {
  for (const bits of [0o666, 0o644, 0o640, 0o604, 0o610]) {
    const { target } = stateTarget(t)
    makeLevels(target)
    writeFileSync(target.file, 'mine\n')
    chmodSync(target.file, bits)
    assert.equal(appendLine(target, 'x\n'), 'log file: open to others', bits.toString(8))
    assert.equal(readFileSync(target.file, 'utf8'), 'mine\n')
    assert.equal(mode(target.file), bits)
  }
})

test('a directory at the log path is refused', (t) => {
  const { target } = stateTarget(t)
  makeLevels(target)
  mkdirSync(target.file)
  assert.equal(appendLine(target, 'x\n'), 'open failed: EISDIR')
})

test('a symlink at any level the appender creates is refused, and nothing is written through it', (t) => {
  for (let index = 0; index < 3; index++) {
    const { state, target } = stateTarget(t)
    const parent = makeLevels(target, index)
    const elsewhere = join(state, 'elsewhere')
    mkdirSync(join(elsewhere, ...target.levels.slice(index + 1)), { recursive: true, mode: 0o700 })
    symlinkSync(elsewhere, join(parent, target.levels[index]))
    assert.equal(appendLine(target, 'x\n'), 'log directory: not a directory', `level ${target.levels[index]}`)
    assert.equal(existsSync(join(elsewhere, ...target.levels.slice(index + 1), '2026-12.jsonl')), false)
  }
})

test('a log directory, or a level above it, that another user can write to is refused', (t) => {
  for (const [index, bits] of [[2, 0o720], [2, 0o702], [0, 0o777]]) {
    const { target } = stateTarget(t)
    makeLevels(target)
    const dir = join(target.base, ...target.levels.slice(0, index + 1))
    chmodSync(dir, bits)
    assert.equal(appendLine(target, 'x\n'), 'log directory: writable by others', `${target.levels[index]} at ${bits.toString(8)}`)
    assert.equal(existsSync(target.file), false)
  }
  const { target } = stateTarget(t)
  chmodSync(target.base, 0o770)
  assert.equal(appendLine(target, 'x\n'), 'base directory: writable by others')
})

test('an XDG_STATE_HOME that is unusable drops the line', (t) => {
  const base = scratch(t)
  const levels = ['probity', 'decisions', 'k']
  const target = (stateHome) => ({ base: stateHome, levels, file: join(stateHome, ...levels, '2026-12.jsonl') })

  const shared = join(base, 'shared')
  mkdirSync(shared)
  chmodSync(shared, 0o1777)
  assert.equal(appendLine(target(shared), 'x\n'), 'base directory: writable by others')
  assert.deepEqual(readdirSync(shared), [])

  writeFileSync(join(base, 'file'), '')
  assert.match(appendLine(target(join(base, 'file')), 'x\n'), /^mkdir failed: E[A-Z]+$/, 'a regular file')
  assert.match(appendLine(target(join(base, 'file', 'below')), 'x\n'), /^mkdir failed: E[A-Z]+$/, 'below a regular file')

  const locked = join(base, 'locked')
  mkdirSync(locked, { mode: 0o500 })
  if (process.getuid() === 0) t.diagnostic('skipped the not-creatable case: root bypasses directory permissions, so mkdir in a 0500 directory succeeds')
  else assert.equal(appendLine(target(join(locked, 'state')), 'x\n'), 'mkdir failed: EACCES', 'not creatable')

  execFileSync('mkfifo', [join(base, 'fifo')])
  assert.match(appendInChild(target(join(base, 'fifo'))).problem, /^mkdir failed: E[A-Z]+$/, 'a FIFO')
})

test('appendLine takes exactly one line: one newline, at the end', (t) => {
  const { target } = stateTarget(t)
  for (const text of ['a\nb\n', '\n\n', 'no newline', '', 'a\n\n', '\nx']) {
    assert.equal(appendLine(target, text), 'text is not one line', JSON.stringify(text))
  }
  assert.equal(existsSync(join(target.base, target.levels[0])), false, 'nothing was created')
  assert.equal(appendLine(target, '{"n":1}\r\n'), null)
  assert.equal(appendLine(target, '\n'), null)
  assert.equal(readFileSync(target.file, 'utf8'), '{"n":1}\r\n\n')
})

test('appendLine never throws on a bad target or text, and says what was wrong', () => {
  for (const target of [null, undefined, {}, { base: 1 }, { base: '/', levels: [], file: '' }]) {
    assert.equal(appendLine(target, 'x\n'), 'no target')
  }
  assert.equal(appendLine({ base: '/', levels: 'x', file: '/x' }, 'x\n'), 'bad levels')
  assert.equal(appendLine({ base: tmpdir(), levels: ['..'], file: join(tmpdir(), 'never.jsonl') }, 'x\n'), 'bad levels')
  assert.equal(appendLine({ base: tmpdir(), levels: [], file: join(tmpdir(), 'never.jsonl') }, 42), 'text is not a string')
})

test('a reason never holds the text or the path', (t) => {
  const { state, target } = stateTarget(t)
  makeLevels(target)
  mkdirSync(target.file)
  const secret = '{"secret":"do-not-echo"}\n'
  const problem = appendLine(target, secret)
  assert.equal(typeof problem, 'string')
  assert.ok(!problem.includes('do-not-echo') && !problem.includes(state), problem)
  assert.match(problem, /^[a-z][a-z .:-]*(: E[A-Z0-9]+)?$/)
})

test('directoryProblem and fileProblem name what is wrong, owner included', (t) => {
  const base = scratch(t)
  const file = join(base, 'f')
  writeFileSync(file, '', { mode: 0o600 })
  const uid = process.getuid()
  const as = (stats, fields) => Object.assign(Object.create(stats), fields)

  const dir = lstatSync(base)
  assert.equal(directoryProblem(dir, uid), null)
  assert.equal(directoryProblem(as(dir, { uid: uid + 1 }), uid), 'owner')
  assert.equal(directoryProblem(as(dir, { mode: dir.mode | 0o020 }), uid), 'writable by others')
  assert.equal(directoryProblem(lstatSync(file), uid), 'not a directory')

  const stats = statSync(file)
  assert.equal(fileProblem(stats, uid), null)
  assert.equal(fileProblem(as(stats, { uid: uid + 1 }), uid), 'owner')
  assert.equal(fileProblem(as(stats, { nlink: 2 }), uid), 'links')
  assert.equal(fileProblem(as(stats, { mode: stats.mode | 0o004 }), uid), 'open to others')
  assert.equal(fileProblem(statSync(base), uid), 'not a regular file')
})

/**
 * Runs `run` while `fs[name]` is replaced by `wrap(real)`. The module
 * imports named functions from `node:fs`, and `syncBuiltinESMExports`
 * makes those bindings follow the replacement, so this reaches the
 * appender's own calls.
 */
function patched(name, wrap, run) {
  const real = fs[name]
  fs[name] = wrap(real)
  syncBuiltinESMExports()
  try {
    return run()
  } finally {
    fs[name] = real
    syncBuiltinESMExports()
  }
}

/** A copy of `stats` with `fields` changed. */
const changed = (stats, fields) => Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, fields)

/** A look that reports `path` with `fields` changed, from its `from`-th call on (counting from 1). */
const lieAbout = (path, fields, from = 1) => (real) => {
  let calls = 0
  return (at, ...rest) => {
    const stats = real(at, ...rest)
    return String(at) === path && ++calls >= from ? changed(stats, fields) : stats
  }
}

test('a log file another user owns is refused end to end, and gets nothing', (t) => {
  const { target } = stateTarget(t)
  const problem = patched('fstatSync', (real) => (fd, ...rest) => changed(real(fd, ...rest), { uid: process.getuid() + 1 }), () => appendLine(target, 'x\n'))
  assert.equal(problem, 'log file: owner')
  assert.equal(readFileSync(target.file, 'utf8'), '')
})

test('a level or a base another user owns is refused end to end, and nothing is opened below it', (t) => {
  const other = { uid: process.getuid() + 1 }
  const level = stateTarget(t).target
  assert.equal(patched('lstatSync', lieAbout(dirname(level.file), other), () => appendLine(level, 'x\n')), 'log directory: owner')
  assert.equal(existsSync(level.file), false)
  const base = stateTarget(t).target
  assert.equal(patched('statSync', lieAbout(base.base, other), () => appendLine(base, 'x\n')), 'base directory: owner')
  assert.equal(existsSync(join(base.base, base.levels[0])), false)
})

test('a log file swapped after the open is refused, and nothing is written to it', (t) => {
  const { target } = stateTarget(t)
  const problem = patched('lstatSync', lieAbout(target.file, { ino: 1 }), () => appendLine(target, 'x\n'))
  assert.equal(problem, 'log file moved')
  assert.equal(readFileSync(target.file, 'utf8'), '')
})

test('a log directory swapped after the open is refused, and nothing is written', (t) => {
  const { target } = stateTarget(t)
  const problem = patched('lstatSync', lieAbout(dirname(target.file), { ino: 1 }, 2), () => appendLine(target, 'x\n'))
  assert.equal(problem, 'log directory moved')
  assert.equal(readFileSync(target.file, 'utf8'), '')
  const base = join(scratch(t), 'logs')
  const flat = { base, levels: [], file: join(base, 'all.jsonl') }
  assert.equal(patched('statSync', lieAbout(base, { ino: 1 }, 2), () => appendLine(flat, 'x\n')), 'log directory moved')
  assert.equal(readFileSync(flat.file, 'utf8'), '')
})

test('a file that is not directly in the last checked directory is refused and not created', (t) => {
  const dir = scratch(t)
  const [checked, elsewhere] = [join(dir, 'checked'), join(dir, 'elsewhere')]
  mkdirSync(elsewhere, { mode: 0o700 })
  assert.equal(appendLine({ base: checked, levels: [], file: join(elsewhere, 'x.jsonl') }, 'x\n'), 'file not in the log directory')
  assert.equal(appendLine({ base: checked, levels: [], file: join(checked, 'sub', 'x.jsonl') }, 'x\n'), 'file not in the log directory')
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.deepEqual(readdirSync(checked), [])
})

test('a write that stops short is reported', (t) => {
  const { target } = stateTarget(t)
  const problem = patched('writeSync', (real) => (fd, buffer, offset, length) => real(fd, buffer, offset, Math.floor(length / 2)), () => appendLine(target, '{"n":1}\n'))
  assert.equal(problem, 'short write')
  assert.equal(readFileSync(target.file, 'utf8'), '{"n"')
})

/**
 * Starts 8 child processes running `script` with `target`, their writer
 * number and a start time shared by all, so their writes overlap; each
 * prints how many lines it failed to write. Resolves when all are done.
 */
async function eightWriters(script, target) {
  const start = Date.now() + 500
  const children = Array.from({ length: 8 }, (_, writer) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(target), String(writer), String(start)], { stdio: ['ignore', 'pipe', 'inherit'] })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk))
    return once(child, 'close').then(([code]) => ({ code, output }))
  })
  for (const { code, output } of await Promise.all(children)) assert.deepEqual({ code, output }, { code: 0, output: '0' })
}

/** The child's line `n` for `writer`: one JSON line of 1,024 to 4,023 bytes, newline included. */
const LINE_SOURCE = `
  const lineFor = (writer, n) => {
    const size = 1024 + ((n * 7919 + writer * 104729) % 3000)
    const head = JSON.stringify({ writer, n, pad: '' })
    return head.slice(0, -2) + 'x'.repeat(size - head.length) + '"}\\n'
  }
`

/** Every line of `file` parses, is 1 to 4 KB, and the set is exactly `writers` times `perWriter` distinct lines. */
function assertWhole(file, writers, perWriter) {
  const lines = readFileSync(file, 'utf8').split('\n')
  assert.equal(lines.pop(), '')
  assert.equal(lines.length, writers * perWriter)
  const seen = new Set()
  for (const line of lines) {
    const { writer, n } = JSON.parse(line)
    seen.add(`${writer}:${n}`)
    assert.ok(Buffer.byteLength(line) + 1 >= 1024 && Buffer.byteLength(line) + 1 <= 4096)
  }
  assert.equal(seen.size, writers * perWriter)
}

test('8 processes writing 500 lines of 1 to 4 KB each through one O_APPEND descriptor each leave every line whole', { timeout: 60000 }, async (t) => {
  // The appender's open flags, and one writeSync per line, as appendLine
  // does; but each process opens once, so the writes overlap densely and
  // no per-line open and close is paid.
  const { target } = stateTarget(t)
  makeLevels(target)
  const script = `
    import { closeSync, constants as c, openSync, writeSync } from 'node:fs'
    ${LINE_SOURCE}
    const [target, writer, start] = [JSON.parse(process.argv[1]), Number(process.argv[2]), Number(process.argv[3])]
    const fd = openSync(target.file, c.O_WRONLY | c.O_APPEND | c.O_CREAT | c.O_NOFOLLOW | c.O_NONBLOCK, 0o600)
    while (Date.now() < start) {}
    let failed = 0
    for (let n = 0; n < 500; n++) {
      const buffer = Buffer.from(lineFor(writer, n))
      if (writeSync(fd, buffer, 0, buffer.length) !== buffer.length) failed++
    }
    closeSync(fd)
    process.stdout.write(String(failed))
  `
  await eightWriters(script, target)
  assertWhole(target.file, 8, 500)
})

test('8 processes appending 20 lines each through appendLine, with no levels in place, leave every line whole', { timeout: 60000 }, async (t) => {
  // Every process starts by making the same missing levels at once.
  const { target } = stateTarget(t)
  const script = `
    import { appendLine } from ${JSON.stringify(MODULE_URL)}
    ${LINE_SOURCE}
    const [target, writer, start] = [JSON.parse(process.argv[1]), Number(process.argv[2]), Number(process.argv[3])]
    while (Date.now() < start) {}
    let failed = 0
    for (let n = 0; n < 20; n++) if (appendLine(target, lineFor(writer, n)) !== null) failed++
    process.stdout.write(String(failed))
  `
  await eightWriters(script, target)
  assertWhole(target.file, 8, 20)
  assert.equal(mode(dirname(target.file)), 0o700)
})

// The line cap.

const ENTRY = { v: 1, id: '5f0c2a9e1b7d4c36', at: '2026-12-08T10:15:02.123Z', harness: 'kiro', tool: 'Edit', decision: 'deny' }

test('a line under the cap is the entry as JSON plus a newline, unmarked', () => {
  assert.equal(LINE_CAP, 4096)
  assert.equal(formatDecisionLine(ENTRY), `${JSON.stringify(ENTRY)}\n`)
})

test('an over-long line is cut to the cap, marked, and still valid JSON with its identity', () => {
  const rules = Array.from({ length: 200 }, (_, n) => ({ rule: `rule${n}`, kind: 'pass', ms: n, notes: ['\u00e9\u{1F600}'.repeat(5)] }))
  const entry = { ...ENTRY, file: 'src/Main.kt', rules }
  const line = formatDecisionLine(entry)
  assert.ok(Buffer.byteLength(line) <= LINE_CAP, `${Buffer.byteLength(line)} bytes`)
  assert.ok(line.endsWith('}\n'))
  const parsed = JSON.parse(line)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.id, ENTRY.id)
  assert.equal(parsed.at, ENTRY.at)
  assert.equal(parsed.decision, 'deny')
  assert.equal(parsed.file, 'src/Main.kt')
  assert.ok(parsed.rules.length > 0 && parsed.rules.length < 200)
  assert.deepEqual(parsed.rules, rules.slice(0, parsed.rules.length))
  assert.equal(entry.rules.length, 200, 'the entry passed in is not changed')
})

test('an over-long single value is dropped before the identity keys', () => {
  const line = formatDecisionLine({ ...ENTRY, file: 'x'.repeat(10000) })
  assert.ok(Buffer.byteLength(line) <= LINE_CAP)
  const parsed = JSON.parse(line)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.file, undefined)
  assert.equal(parsed.id, ENTRY.id)
  const huge = JSON.parse(formatDecisionLine({ v: 1, id: 'y'.repeat(10000) }))
  assert.deepEqual(huge, { v: 1, truncated: true })
})

// Issue #267, review R1: the judged agent chooses `file_path`, and a long
// one used to push `decision`, `by` and `class` out of the line.
const DECIDED = { v: 1, id: '5f0c2a9e1b7d4c36', at: '2026-12-08T10:15:02.123Z', harness: 'claude-code', session: 's1', tree: 'main', tool: 'Write' }
const DECISION = { decision: 'deny', by: 'enforceTdd', class: 'policy', reasonHash: '0123456789ab', reasonLen: 40, ms: 12 }

for (const [what, paths] of [
  ['a 4,000-character file', { file: `src/${'a'.repeat(4000)}` }],
  ['a 5,000-character writes entry', { writes: ['src/A.kt', `src/${'z/'.repeat(2500)}`] }],
  ['a 700-character path of control characters', { file: '\u0001'.repeat(700) }],
]) {
  test(`${what} is cut before the decision: decision, by, class and ms stay with the identity (#267)`, () => {
    const entry = { ...DECIDED, ...paths, ...DECISION, rules: [{ rule: 'enforceTdd', kind: 'violation', ms: 3 }] }
    const line = formatDecisionLine(entry)
    assert.ok(Buffer.byteLength(line) <= LINE_CAP, `${Buffer.byteLength(line)} bytes`)
    assert.equal(line.indexOf('\n'), line.length - 1)
    const parsed = JSON.parse(line)
    assert.equal(parsed.truncated, true)
    assert.deepEqual(
      [parsed.v, parsed.id, parsed.at, parsed.decision, parsed.by, parsed.class, parsed.ms],
      [1, DECIDED.id, DECIDED.at, 'deny', 'enforceTdd', 'policy', 12],
      line,
    )
  })
}

test('an identity value too long for the cap is the one dropped, and the rest of the identity stays (#267)', () => {
  // `by` passes the report's CHAIN form (400 characters) on the hook's lines; any other writer of a line gets this.
  const parsed = JSON.parse(formatDecisionLine({ ...DECIDED, ...DECISION, by: 'b'.repeat(10000), file: 'f'.repeat(10000) }))
  assert.deepEqual([parsed.decision, parsed.class, parsed.ms, parsed.id, parsed.truncated, 'by' in parsed], ['deny', 'policy', 12, DECIDED.id, true, false])
})

// Second review O2: the array step emptied an identity key that was an array.
test('an identity key that is an array is never emptied by the cut (#267)', () => {
  const line = formatDecisionLine({ ...DECIDED, file: `src/${'a'.repeat(4000)}`, ...DECISION, decision: ['deny', 'ask'] })
  assert.ok(Buffer.byteLength(line) <= LINE_CAP, `${Buffer.byteLength(line)} bytes`)
  const parsed = JSON.parse(line)
  assert.equal(parsed.truncated, true)
  assert.deepEqual([parsed.decision, parsed.by, parsed.class, parsed.ms], [['deny', 'ask'], 'enforceTdd', 'policy', 12], line)
})

/**
 * formatDecisionLine run in a child process with a 5-second limit, so
 * a cut that takes quadratic time fails the test instead of stalling the
 * suite. `build` is the body of a function that returns the entry.
 */
function formatInChild(build) {
  const script = `
    import { formatDecisionLine } from ${JSON.stringify(MODULE_URL)}
    const entry = (() => { ${build} })()
    const started = performance.now()
    const line = formatDecisionLine(entry)
    process.stdout.write(JSON.stringify({ line, ms: performance.now() - started }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1 << 26 })
  assert.equal(result.error?.code, undefined, 'formatting took more than 5 seconds')
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

for (const count of [20000, 1000, 600]) {
  test(`an entry with ${count} top-level keys is cut in a bounded number of passes, to one valid line`, { timeout: 15000 }, () => {
    const { line, ms } = formatInChild(`
      const entry = { v: 1, id: 'abc', at: 'now' }
      for (let n = 0; n < ${count}; n++) entry['key' + n] = n
      return entry
    `)
    assert.ok(ms < 1000, `took ${ms} ms`)
    assert.ok(Buffer.byteLength(line) <= LINE_CAP, `${Buffer.byteLength(line)} bytes`)
    assert.equal(line.indexOf('\n'), line.length - 1)
    const parsed = JSON.parse(line)
    assert.equal(parsed.truncated, true)
    assert.deepEqual([parsed.v, parsed.id, parsed.at], [1, 'abc', 'now'])
    const kept = Object.keys(parsed).filter((key) => key.startsWith('key'))
    assert.deepEqual(kept, kept.map((_, n) => `key${n}`), 'the keys kept are the first ones, in order')
    if (count <= 1000) assert.ok(kept.length > 100, `only ${kept.length} keys kept`)
  })
}

test('an entry that cannot be written as JSON gives no line, and appendDecisionLine drops it', (t) => {
  const circular = { v: 1 }
  circular.self = circular
  assert.equal(formatDecisionLine(circular), null)
  assert.equal(formatDecisionLine({ v: 1n }), null)
  assert.equal(formatDecisionLine('text'), null)
  assert.equal(formatDecisionLine(null), null)
  const { target } = stateTarget(t)
  assert.equal(appendDecisionLine(target, circular), 'entry is not JSON')
  assert.equal(existsSync(target.file), false)
  assert.equal(appendDecisionLine(target, ENTRY), null)
  assert.deepEqual(JSON.parse(readFileSync(target.file, 'utf8')), ENTRY)
})
