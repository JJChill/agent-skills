// Tests for the Probity decision copy hook (hq#33). Run: node --test hooks/probity-decision-copy.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { copy, copyDirectory, sanitize } from './probity-decision-copy.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'probity-decision-copy.mjs')

/** The repository key decision-log.mjs gives a checkout (scripts/decision-log-keys.json). */
const keyOf = (label, gitDir) => `${label}-${createHash('sha256').update(realpathSync(gitDir).normalize('NFC')).digest('hex').slice(0, 8)}`

const line = (extra = {}) => ({
  v: 1,
  id: '08814c06ad12e099',
  at: '2026-12-17T02:23:38.457Z',
  harness: 'claude-code',
  session: 'session-1',
  tree: 'main',
  tool: 'Write',
  file: 'src/A.kt',
  decision: 'deny',
  by: 'tdd',
  class: 'policy',
  reasonHash: '576c0b7e041b',
  reasonLen: 13,
  ms: 285,
  rules: [{ rule: 'tdd', kind: 'violation', ms: 0 }],
  ...extra,
})

/** A project with one clone (`Homelab`, origin JJChill/homelab) and its decision log holding `lines`. */
function setup(t, lines = [line()]) {
  const dir = mkdtempSync(join(tmpdir(), 'probity-copy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const project = join(dir, 'project')
  const repo = join(project, 'Homelab')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/JJChill/homelab.git\n')
  const state = join(dir, 'state')
  const log = join(state, 'probity', 'decisions', keyOf('Homelab', join(repo, '.git')))
  mkdirSync(log, { recursive: true })
  writeFileSync(join(log, '2026-12.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
  mkdirSync(join(dir, 'shared'))
  const env = { XDG_STATE_HOME: state, AGENT_SKILLS_DECISION_DIR: join(dir, 'shared', 'probity-decisions'), CLAUDE_PROJECT_DIR: project }
  return { dir, project, env, out: join(dir, 'shared', 'probity-decisions', 'homelab', 'session-1.jsonl') }
}

const read = (path) => readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const stop = (extra = {}) => ({ hook_event_name: 'Stop', session_id: 'session-1', ...extra })

test('should copy the session decision lines into a folder named by the repository origin', (t) => {
  const { env, out } = setup(t)
  assert.deepEqual(copy(stop(), env), [out])
  const [copied] = read(out)
  assert.equal(copied.decision, 'deny')
  assert.equal(copied.by, 'tdd')
  assert.equal(copied.session, 'session-1')
})

test('should copy only the lines of the session that stopped', (t) => {
  const { env, out } = setup(t, [line(), line({ id: 'aaaaaaaaaaaaaaaa', session: 'other' })])
  copy(stop(), env)
  assert.deepEqual(read(out).map((l) => l.id), ['08814c06ad12e099'])
})

test('should rewrite the copy rather than append, so each stop leaves the whole session once', (t) => {
  const { env, out } = setup(t)
  copy(stop(), env)
  copy(stop(), env)
  assert.equal(read(out).length, 1)
})

test('should never copy a path or reason text', () => {
  const clean = sanitize(line({ file: 'src/A.kt', writes: ['src/B.kt', '(outside)'], reason: 'secret words' }), 'session-1')
  assert.equal(clean.reason, undefined)
  assert.match(clean.file, /^h:[0-9a-f]{12}$/)
  assert.ok(clean.writes.every((w) => /^h:[0-9a-f]{12}$/.test(w)))
  assert.ok(!JSON.stringify(clean).includes('src/'))
})

test('should give one path the same stand-in within a session, so a rewrite of a denied file still matches', () => {
  assert.equal(sanitize(line(), 's').file, sanitize(line({ writes: ['src/A.kt'] }), 's').writes[0])
  assert.notEqual(sanitize(line(), 's').file, sanitize(line(), 't').file)
})

test('should name a repository it cannot match by its log label, lower-cased', (t) => {
  const { env, dir } = setup(t)
  const other = join(env.XDG_STATE_HOME, 'probity', 'decisions', 'Tax-0badc0de')
  mkdirSync(other)
  writeFileSync(join(other, '2026-12.jsonl'), JSON.stringify(line()) + '\n')
  copy(stop(), env)
  assert.ok(existsSync(join(dir, 'shared', 'probity-decisions', 'tax', 'session-1.jsonl')))
})

test('should put two checkouts of one repository in one file', (t) => {
  const { env, out, project } = setup(t)
  const clone = join(project, 'hq', 'projects', 'homelab', 'repo')
  mkdirSync(join(clone, '.git'), { recursive: true })
  writeFileSync(join(clone, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:JJChill/homelab.git\n')
  const log = join(env.XDG_STATE_HOME, 'probity', 'decisions', keyOf('repo', join(clone, '.git')))
  mkdirSync(log)
  writeFileSync(join(log, '2026-12.jsonl'), JSON.stringify(line({ id: 'bbbbbbbbbbbbbbbb' })) + '\n')
  assert.deepEqual(copy(stop(), env), [out])
  assert.equal(read(out).length, 2)
})

test('should skip lines that are not JSON', (t) => {
  const { env, out } = setup(t, ['not json', line()])
  copy(stop(), env)
  assert.equal(read(out).length, 1)
})

test('should write nothing when the session has no decision lines', (t) => {
  const { env, dir } = setup(t, [line({ session: 'other' })])
  assert.deepEqual(copy(stop(), env), [])
  assert.ok(!existsSync(join(dir, 'shared', 'probity-decisions', 'homelab')))
})

test('should write nothing when the copy folder is unset or relative', (t) => {
  const { env } = setup(t)
  assert.equal(copyDirectory({ ...env, AGENT_SKILLS_DECISION_DIR: '' }), null)
  assert.equal(copyDirectory({ ...env, AGENT_SKILLS_DECISION_DIR: 'shared/x' }), null)
  assert.deepEqual(copy(stop(), { ...env, AGENT_SKILLS_DECISION_DIR: undefined }), [])
})

test('should never create the copy folder parent', (t) => {
  const { env, dir } = setup(t)
  const missing = join(dir, 'gone', 'probity-decisions')
  assert.deepEqual(copy(stop(), { ...env, AGENT_SKILLS_DECISION_DIR: missing }), [])
  assert.ok(!existsSync(join(dir, 'gone')))
})

test('should write nothing through a symlinked copy folder', (t) => {
  const { env, dir } = setup(t)
  mkdirSync(join(dir, 'elsewhere'))
  symlinkSync(join(dir, 'elsewhere'), env.AGENT_SKILLS_DECISION_DIR)
  assert.deepEqual(copy(stop(), env), [])
  assert.deepEqual(readdirSync(join(dir, 'elsewhere')), [])
})

test('should write nothing for an unsafe session id', (t) => {
  const { env } = setup(t)
  assert.deepEqual(copy(stop({ session_id: '../x' }), env), [])
})

test('should print nothing and exit 0 when run as a hook, even on bad input', (t) => {
  const { env, out } = setup(t)
  const ok = spawnSync('node', [SCRIPT], { input: JSON.stringify(stop()), env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout, '')
  assert.ok(existsSync(out))
  const bad = spawnSync('node', [SCRIPT], { input: 'nope', env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.equal(bad.status, 0)
  assert.equal(bad.stdout, '')
})
