// The writer is the child probity-claude hands each decision line to
// (issue #267). These tests run it as the hook does, as a program with
// the line on stdin, always under a temp HOME or log directory.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { decisionLogTarget, errorsFileFor, logFileName, repositoryKey } from './decision-log.mjs'
import { KEY_NAME, KEY_SETTLE_TRIES, MAX_INPUT_BYTES, checkLog, pathKey } from './decision-log-writer.mjs'

const WRITER = join(dirname(fileURLToPath(import.meta.url)), 'decision-log-writer.mjs')
const LINE = { v: 1, id: '0123456789abcdef', at: '2026-01-05T10:00:00.000Z', harness: 'claude-code', tool: 'Write', file: 'src/Secret/Main.kt', decision: 'allow', ms: 3 }

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'decision-writer-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Runs the writer as the hook does, with only the variables the hook passes. */
function write(projectDir, input, env) {
  const res = spawnSync(process.execPath, [WRITER, projectDir], { input: typeof input === 'string' ? input : JSON.stringify(input), env, encoding: 'utf8', timeout: 15_000 })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout + res.stderr, '')
  return res
}

function check(projectDir, env) {
  return spawnSync(process.execPath, [WRITER, '--check', projectDir], { env, encoding: 'utf8', timeout: 15_000 })
}

const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])

test('with no setting, the line goes to the per-user state directory under HOME', (t) => {
  const home = temp(t)
  const project = join(home, 'project')
  mkdirSync(project)
  write(project, LINE, { HOME: home })
  const file = join(home, '.local', 'state', 'probity', 'decisions', repositoryKey(project), logFileName(new Date()))
  assert.deepEqual(lines(file), [LINE])
})

test('hashed paths: the same path hashes the same twice, two paths differ, and no path text is written', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' }
  write(home, LINE, env)
  write(home, LINE, env)
  write(home, { ...LINE, file: 'src/Other.kt', tool: 'Bash', writes: ['src/Secret/Main.kt', 'b.txt'] }, env)
  const file = join(log, logFileName(new Date()))
  const text = readFileSync(file, 'utf8')
  for (const path of ['Secret', 'Main.kt', 'Other.kt', 'b.txt']) assert.ok(!text.includes(path), `${path} in ${text}`)
  const [first, second, third] = lines(file)
  assert.match(first.file, /^[0-9a-f]{16}$/)
  assert.equal(first.file, second.file)
  assert.notEqual(third.file, first.file)
  assert.deepEqual(third.writes, [first.file, third.writes[1]])
  assert.notEqual(third.writes[1], first.file)
  assert.equal(readFileSync(join(log, KEY_NAME)).length, 32)
})

// PR 5, second review, finding 15: `(outside)` is the wrapper's marker for
// a path outside every tree, not a path. Hashed, it read as one file.
test('hashed paths keep the marker (outside) as it is, in file and in writes, and hash the paths beside it (#267)', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' }
  write(home, { ...LINE, tool: 'Bash', file: '(outside)', writes: ['src/Secret/Main.kt', '(outside)'] }, env)
  write(home, LINE, env)
  const [shell, plain] = lines(join(log, logFileName(new Date())))
  assert.equal(shell.file, '(outside)')
  assert.deepEqual(shell.writes, [plain.file, '(outside)'])
  assert.match(plain.file, /^[0-9a-f]{16}$/)
})

// PR 3, review O2: hashing keeps the schema order, `rules`, `kiro` and
// `truncated` last, with or without a key.
test('hashed paths keep every key in schema order: rules, then kiro, then truncated last (#267)', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' }
  const full = { ...LINE, tool: 'Bash', writes: ['a.txt'], missing: ['trace'], rules: [{ rule: 'probe', kind: 'pass', ms: 1 }], kiro: { stages: { input: 3 } }, truncated: true }
  write(home, full, env)
  const [hashed] = lines(join(log, logFileName(new Date())))
  assert.deepEqual(Object.keys(hashed), Object.keys(full))
  assert.match(hashed.file, /^[0-9a-f]{16}$/)
  // Without a key the paths go and `missing` gets `paths`, in its own place.
  const keyless = join(home, 'keyless')
  mkdirSync(keyless, { mode: 0o700 })
  mkdirSync(join(keyless, KEY_NAME))
  const noKey = { HOME: home, PROBITY_DECISION_LOG: keyless, PROBITY_DECISION_LOG_PATHS: 'hash' }
  const { missing, ...withoutMissing } = full
  write(home, withoutMissing, noKey)
  const [dropped] = lines(join(keyless, logFileName(new Date())))
  assert.deepEqual(Object.keys(dropped), ['v', 'id', 'at', 'harness', 'tool', 'decision', 'ms', 'missing', 'rules', 'kiro', 'truncated'])
  assert.deepEqual(dropped.missing, ['paths'])
})

test('hashed paths with a key that cannot be read: the paths are dropped, never written in plain', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' }
  write(home, LINE, env)
  chmodSync(join(log, KEY_NAME), 0o644)
  write(home, { ...LINE, writes: ['b.txt'] }, env)
  const [, second] = lines(join(log, logFileName(new Date())))
  assert.equal('file' in second, false)
  assert.equal('writes' in second, false)
  assert.deepEqual(second.missing, ['paths'])
})

test('a refused log file: the line is dropped and the errors file beside it says why', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log }
  write(home, LINE, env)
  const file = join(log, logFileName(new Date()))
  chmodSync(file, 0o644)
  write(home, LINE, env)
  assert.equal(lines(file).length, 1)
  const errors = lines(file.replace(/\.jsonl$/, '.errors.jsonl'))
  assert.equal(errors.length, 1)
  assert.deepEqual(Object.keys(errors[0]), ['at', 'problem'])
  assert.equal(errors[0].problem, 'log file: open to others')
})

test('standard input over the bound is dropped unwritten', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  write(home, JSON.stringify({ ...LINE, pad: 'x'.repeat(MAX_INPUT_BYTES) }), { HOME: home, PROBITY_DECISION_LOG: log })
  assert.equal(existsSync(log), false)
})

test('--check: off, writable, and a file open to others with its remedy', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const off = check(home, { HOME: home, PROBITY_DECISION_LOG: 'off' })
  assert.equal(off.status, 0)
  assert.match(off.stdout, /off/)
  const fresh = check(home, { HOME: home, PROBITY_DECISION_LOG: log })
  assert.equal(fresh.status, 0, fresh.stdout)
  const file = join(log, logFileName(new Date()))
  assert.ok(fresh.stdout.includes(file))
  assert.equal(existsSync(file), false, '--check makes no log file')
  write(home, LINE, { HOME: home, PROBITY_DECISION_LOG: log })
  assert.equal(check(home, { HOME: home, PROBITY_DECISION_LOG: log }).status, 0)
  chmodSync(file, 0o644)
  const open = check(home, { HOME: home, PROBITY_DECISION_LOG: log })
  assert.equal(open.status, 1)
  assert.ok(open.stdout.includes(`${file}: log file: open to others`), open.stdout)
  assert.ok(open.stdout.includes(`chmod 600 '${file}'`), open.stdout)
  const relative = check(home, { HOME: home, PROBITY_DECISION_LOG: 'relative/dir' })
  assert.equal(relative.status, 1)
  assert.deepEqual(readdirSync(home).sort(), ['log'])
})

// Issue #267, review O5: a folder the user picked may hold other files,
// so a bare errors.jsonl there could belong to something else.
test('a refused log the user named: the errors file is named after it, and the default location keeps errors.jsonl', (t) => {
  const home = temp(t)
  const mine = join(home, 'picked', 'mine.jsonl')
  write(home, LINE, { HOME: home, PROBITY_DECISION_LOG: mine })
  chmodSync(mine, 0o644)
  write(home, LINE, { HOME: home, PROBITY_DECISION_LOG: mine })
  assert.deepEqual(readdirSync(join(home, 'picked')).sort(), ['mine.errors.jsonl', 'mine.jsonl'])
  assert.equal(lines(join(home, 'picked', 'mine.errors.jsonl'))[0].problem, 'log file: open to others')
  const monthly = join(home, 'monthly')
  write(home, LINE, { HOME: home, PROBITY_DECISION_LOG: monthly })
  chmodSync(join(monthly, logFileName(new Date())), 0o644)
  write(home, LINE, { HOME: home, PROBITY_DECISION_LOG: monthly })
  assert.ok(existsSync(join(monthly, logFileName(new Date()).replace(/\.jsonl$/, '.errors.jsonl'))))
  const project = join(home, 'project')
  mkdirSync(project)
  write(project, LINE, { HOME: home })
  const folder = join(home, '.local', 'state', 'probity', 'decisions', repositoryKey(project))
  chmodSync(join(folder, logFileName(new Date())), 0o644)
  write(project, LINE, { HOME: home })
  assert.equal(lines(join(folder, 'errors.jsonl')).length, 1)
  assert.deepEqual(
    [errorsFileFor({ base: '/b', levels: [], file: '/b/x.jsonl' }), errorsFileFor({ base: '/b', levels: ['p', 'd', 'k'], file: '/b/p/d/k/2026-01.jsonl' })],
    ['/b/x.errors.jsonl', '/b/p/d/k/errors.jsonl'],
  )
})

// Second review R2: the remedy named the log's own folder whatever level
// had failed, so the pasted command fixed nothing.
test('--check names the level that failed, and its remedy fixes that level', { skip: process.platform === 'win32' }, (t) => {
  const home = temp(t)
  const project = join(home, 'project')
  mkdirSync(project)
  const state = join(home, 'state')
  const probity = join(state, 'probity')
  const env = { HOME: home, XDG_STATE_HOME: state }
  const fixOf = (res) => res.stdout.split('\n').find((line) => line.startsWith('To fix it: '))
  for (const [level, words] of [[state, 'base directory'], [probity, 'log directory']]) {
    mkdirSync(level, { recursive: true })
    chmodSync(level, 0o777)
    const res = check(project, env)
    assert.equal(res.status, 1, res.stdout)
    assert.ok(res.stdout.includes(`A line cannot be written there: ${level}: ${words}: writable by others.`), res.stdout)
    assert.equal(fixOf(res), `To fix it: chmod go-w '${level}'`, res.stdout)
    execFileSync('sh', ['-c', fixOf(res).slice('To fix it: '.length)])
    const after = check(project, env)
    assert.equal(after.status, 0, after.stdout)
  }
  const elsewhere = join(home, 'elsewhere')
  mkdirSync(elsewhere, { mode: 0o700 })
  rmSync(probity, { recursive: true })
  symlinkSync(elsewhere, probity)
  const linked = check(project, env)
  assert.equal(linked.status, 1, linked.stdout)
  assert.ok(linked.stdout.includes(`A line cannot be written there: ${probity}: log directory: not a directory.`), linked.stdout)
  assert.equal(fixOf(linked), `To fix it: move '${probity}' away`, linked.stdout)
})

// Second review O4: a reader skips the errors files, so a log by one of
// their names would be skipped whole.
test('a log named errors.jsonl or ending in .errors.jsonl is refused: nothing is written, and --check says why', (t) => {
  const home = temp(t)
  for (const name of ['errors.jsonl', 'x.errors.jsonl']) {
    const folder = join(home, `picked-${name}`)
    const env = { HOME: home, PROBITY_DECISION_LOG: join(folder, name) }
    write(home, LINE, env)
    assert.equal(existsSync(folder), false, `${name}: nothing is made`)
    const res = check(home, env)
    assert.equal(res.status, 1, res.stdout)
    assert.match(res.stdout, /kept for notes about lines that could not be written/, res.stdout)
    assert.ok(res.stdout.includes(`another name, such as '${join(folder, 'decisions.jsonl')}'`), res.stdout)
    assert.equal(existsSync(folder), false, `${name}: --check makes nothing`)
  }
})

// Review O1: a refused key turned hashing off for good with no reason given.
const keySetups = [
  ['a symlink', (key) => { writeFileSync(`${key}.real`, Buffer.alloc(32, 1), { mode: 0o600 }); symlinkSync(`${key}.real`, key) }, 'open failed: ELOOP'],
  ['a FIFO', (key) => execFileSync('mkfifo', [key]), 'not a regular file'],
  ['31 bytes', (key) => writeFileSync(key, Buffer.alloc(31, 1), { mode: 0o600 }), 'wrong size'],
  ['mode 0644', (key) => { writeFileSync(key, Buffer.alloc(32, 1)); chmodSync(key, 0o644) }, 'open to others'],
]
for (const [what, setup, problem] of keySetups) {
  test(`--check names why a path-hash key that is ${what} is refused, gives the remedy, and exits 1`, { skip: process.platform === 'win32' }, (t) => {
    const home = temp(t)
    const log = join(home, 'log')
    mkdirSync(log, { mode: 0o700 })
    const key = join(log, KEY_NAME)
    setup(key)
    const res = check(home, { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' })
    assert.equal(res.status, 1, res.stdout)
    assert.ok(res.stdout.includes(`${key}: key file: ${problem}.`), res.stdout)
    assert.ok(res.stdout.includes(`To fix it: rm '${key}' (hashes made after this will not match older ones)`), res.stdout)
  })
}

test('--check on a key with a second link from a stopped writer: remove the leftover, and the hashes keep matching', { skip: process.platform === 'win32' }, (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' }
  write(home, LINE, env)
  const key = join(log, KEY_NAME)
  const leftover = join(log, `${KEY_NAME}.99999999.abcdef012345`)
  linkSync(key, leftover)
  const res = check(home, env)
  assert.equal(res.status, 1, res.stdout)
  assert.ok(res.stdout.includes(`${key}: key file: links.`), res.stdout)
  assert.ok(res.stdout.includes(`To fix it: rm '${leftover}' (the key stays, so hashes keep matching)`), res.stdout)
  rmSync(leftover)
  const other = join(log, `${KEY_NAME}.99999998.0123456789ab`)
  writeFileSync(other, Buffer.alloc(32, 2), { mode: 0o600 })
  const after = check(home, env)
  assert.equal(after.status, 0, after.stdout)
  assert.ok(after.stdout.includes('Paths are hashed.'), after.stdout)
  assert.ok(after.stdout.includes(`Left by a writer that was stopped, not in use: '${other}'`), after.stdout)
})

test('--check never makes the key: it says the next hook call will', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const res = check(home, { HOME: home, PROBITY_DECISION_LOG: log, PROBITY_DECISION_LOG_PATHS: 'hash' })
  assert.equal(res.status, 0, res.stdout)
  assert.ok(res.stdout.includes('the key is made on the next hook call'), res.stdout)
  assert.deepEqual(readdirSync(log), [])
})

// Review N2: the remedy is meant to be pasted into a shell.
test('--check quotes a path with a single quote safely, and gives no command for a path with a control character', { skip: process.platform === 'win32' }, (t) => {
  const home = temp(t)
  for (const [name, safe] of [["it's here", true], ['it\nhere', false]]) {
    const log = join(home, name)
    write(home, LINE, { HOME: home, PROBITY_DECISION_LOG: log })
    const file = join(log, logFileName(new Date()))
    chmodSync(file, 0o644)
    const res = check(home, { HOME: home, PROBITY_DECISION_LOG: log })
    assert.equal(res.status, 1, res.stdout)
    const fix = res.stdout.split('\n').filter((line) => line.startsWith('To fix it:'))
    assert.equal(fix.length, 1, res.stdout)
    if (safe) assert.equal(fix[0], `To fix it: chmod 600 '${file.replaceAll("'", "'\\''")}'`)
    else {
      assert.ok(!res.stdout.includes('chmod'), res.stdout)
      assert.match(fix[0], /control character/)
    }
  }
  // What the quoted command does, run by a shell: the file named, nothing else.
  const file = join(home, "it's here", logFileName(new Date()))
  const command = check(home, { HOME: home, PROBITY_DECISION_LOG: join(home, "it's here") }).stdout.split('\n').find((line) => line.startsWith('To fix it:')).slice('To fix it: '.length)
  execFileSync('sh', ['-c', command])
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

// Review O3: with no user ids the appender refuses every line.
test('--check on a host with no user ids says the log is not supported there, and exits 1', () => {
  const saved = process.getuid
  process.getuid = undefined
  try {
    const { code, lines: said } = checkLog({ projectDir: tmpdir(), env: { PROBITY_DECISION_LOG: join(tmpdir(), 'unused') } })
    assert.equal(code, 1)
    assert.deepEqual(said, ['The decision log is not supported on this platform: it needs user ids to check who owns its files.'])
  } finally {
    process.getuid = saved
  }
})

// A writer links its finished key into place and removes its private
// name a moment later. Between the two the key has two links, which the
// read refuses, so a second writer in that moment used to write its line
// with `missing: ["paths"]`.
function keyWithTwoLinks(t) {
  const log = join(temp(t), 'log')
  const target = decisionLogTarget({ env: { PROBITY_DECISION_LOG: log }, projectDir: log })
  const key = pathKey(target)
  assert.equal(key?.length, 32)
  const scratch = join(log, `${KEY_NAME}.99999999.abcdef012345`)
  linkSync(join(log, KEY_NAME), scratch)
  // A clock tied to the key's change time, so the two-second window is
  // read from the link and not from how long a busy machine took since (#308).
  const changed = lstatSync(join(log, KEY_NAME)).ctimeMs
  return { target, key, scratch, at: (ms) => () => changed + ms }
}

test("a key another writer has just linked into place is waited for until that writer's private name is gone", { skip: process.platform === 'win32' }, (t) => {
  const { target, key, scratch, at } = keyWithTwoLinks(t)
  let pauses = 0
  const read = pathKey(target, {
    pause: () => {
      pauses += 1
      if (pauses === 2) rmSync(scratch)
    },
    now: at(10),
  })
  assert.deepEqual(read, key)
  assert.equal(pauses, 2)
})

test('the wait for a just-linked key ends, and the paths are then left out', { skip: process.platform === 'win32' }, (t) => {
  const { target, at } = keyWithTwoLinks(t)
  let pauses = 0
  assert.equal(pathKey(target, { pause: () => (pauses += 1), now: at(10) }), null)
  assert.equal(pauses, KEY_SETTLE_TRIES)
})

test('a key left with two links by a writer that was stopped is refused without waiting', { skip: process.platform === 'win32' }, (t) => {
  const { target, at } = keyWithTwoLinks(t)
  // Three seconds either way is outside the two-second window: a clock that stepped back ends the wait too.
  for (const shift of [3_000, -3_000]) {
    let pauses = 0
    assert.equal(pathKey(target, { pause: () => (pauses += 1), now: at(shift) }), null, String(shift))
    assert.equal(pauses, 0, String(shift))
  }
})

test('a key refused for another reason is not waited for, however lately it changed', { skip: process.platform === 'win32' }, (t) => {
  const log = join(temp(t), 'log')
  const target = decisionLogTarget({ env: { PROBITY_DECISION_LOG: log }, projectDir: log })
  assert.equal(pathKey(target)?.length, 32)
  chmodSync(join(log, KEY_NAME), 0o644)
  const changed = lstatSync(join(log, KEY_NAME)).ctimeMs
  let pauses = 0
  assert.equal(pathKey(target, { pause: () => (pauses += 1), now: () => changed + 10 }), null)
  assert.equal(pauses, 0)
})

// Review O6: two writers on first use must end with one key, so both
// lines hash a path alike. Each pair's input goes out once both have
// started, so their key creation overlaps.
test('two writers racing on first use of the key hash a path alike', { skip: process.platform === 'win32', timeout: 30_000 }, async (t) => {
  const home = temp(t)
  const env = (dir) => ({ HOME: home, PROBITY_DECISION_LOG: dir, PROBITY_DECISION_LOG_PATHS: 'hash' })
  const started = (child) => new Promise((done) => child.on('spawn', done))
  const ended = (child) => new Promise((done) => child.on('close', done))
  const pairs = Array.from({ length: 20 }, (_, i) => join(home, `race-${i}`))
  await Promise.all(pairs.map(async (dir) => {
    const children = [0, 1].map(() => spawn(process.execPath, [WRITER, home], { env: env(dir), stdio: ['pipe', 'ignore', 'ignore'] }))
    await Promise.all(children.map(started))
    // Node takes about 30 ms to reach the read; both are then waiting on stdin.
    await new Promise((done) => setTimeout(done, 100))
    for (const child of children) child.stdin.end(JSON.stringify(LINE))
    await Promise.all(children.map(ended))
  }))
  for (const dir of pairs) {
    const written = lines(join(dir, logFileName(new Date())))
    assert.equal(written.length, 2, dir)
    assert.match(written[0].file ?? '', /^[0-9a-f]{16}$/, JSON.stringify(written))
    assert.equal(written[0].file, written[1].file, `${dir}: two keys`)
  }
})
