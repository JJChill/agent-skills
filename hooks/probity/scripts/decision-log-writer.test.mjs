// The writer is the child probity-claude hands each decision line to
// (issue #267). These tests run it as the hook does, as a program with
// the line on stdin, always under a temp HOME or log directory.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { logFileName, repositoryKey } from './decision-log.mjs'
import { KEY_NAME, MAX_INPUT_BYTES } from './decision-log-writer.mjs'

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

test('a refused log file: the line is dropped and errors.jsonl beside it says why', (t) => {
  const home = temp(t)
  const log = join(home, 'log')
  const env = { HOME: home, PROBITY_DECISION_LOG: log }
  write(home, LINE, env)
  const file = join(log, logFileName(new Date()))
  chmodSync(file, 0o644)
  write(home, LINE, env)
  assert.equal(lines(file).length, 1)
  const errors = lines(join(log, 'errors.jsonl'))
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
