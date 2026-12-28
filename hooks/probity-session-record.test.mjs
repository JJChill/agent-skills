// Tests for the Probity session record hook (#338). Run: node --test hooks/probity-session-record.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MAX_OUTPUT_CHARS, clip, record, sessionRecordPath } from './probity-session-record.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'probity-session-record.mjs')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'probity-record-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Claude Code sets CLAUDE_CODE_REMOTE=true in a cloud session, and not locally.
  const env = { PROBITY_SESSION_RECORD_DIR: join(dir, 'record'), CLAUDE_CODE_REMOTE: 'true' }
  const missing = join(dir, 'host', 'session-1.jsonl')
  return { dir, env, missing }
}

const lines = (path) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

const bash = (extra = {}) => ({
  hook_event_name: 'PostToolUse',
  session_id: 'session-1',
  tool_name: 'Bash',
  tool_use_id: 'toolu_1',
  tool_input: { command: './gradlew check' },
  tool_response: { stdout: 'BUILD SUCCESSFUL in 9s', stderr: 'warning: x', interrupted: false },
  ...extra,
})

test('should record a Bash call as a transcript tool_use and tool_result when the transcript is missing', (t) => {
  const { env, missing } = setup(t)
  const path = record(bash({ transcript_path: missing }), env)
  assert.equal(path, join(env.PROBITY_SESSION_RECORD_DIR, 'session-1.jsonl'))
  const [use, result] = lines(path)
  assert.deepEqual(use.message.content[0], { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: './gradlew check' } })
  assert.equal(result.type, 'user')
  assert.deepEqual(result.message.content[0], {
    type: 'tool_result',
    tool_use_id: 'toolu_1',
    content: 'BUILD SUCCESSFUL in 9s\nwarning: x',
    is_error: false,
  })
})

test('should record nothing when the transcript exists', (t) => {
  const { dir, env } = setup(t)
  const present = join(dir, 'session-1.jsonl')
  writeFileSync(present, '')
  assert.equal(record(bash({ transcript_path: present }), env), null)
  assert.equal(existsSync(env.PROBITY_SESSION_RECORD_DIR), false)
})

test('should record a failed call with its error so a red run after a green one counts', (t) => {
  const { env, missing } = setup(t)
  const failure = {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'session-1',
    transcript_path: missing,
    tool_name: 'Bash',
    tool_use_id: 'toolu_2',
    tool_input: { command: './gradlew check' },
    error: 'Exit code 1\nFooTest > rejects x FAILED\nBUILD FAILED',
  }
  const [, result] = lines(record(failure, env))
  assert.equal(result.message.content[0].content, failure.error)
  assert.equal(result.message.content[0].is_error, true)
})

test('should record a prompt as a user text line', (t) => {
  const { env, missing } = setup(t)
  const path = record({ hook_event_name: 'UserPromptSubmit', session_id: 'session-1', transcript_path: missing, prompt: 'fix it' }, env)
  assert.deepEqual(lines(path)[0], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'fix it' }] } })
})

test('should keep a sub-agent in a file of its own', (t) => {
  const { env, missing } = setup(t)
  const path = record(bash({ transcript_path: missing, agent_id: 'a1b2' }), env)
  assert.equal(path, join(env.PROBITY_SESSION_RECORD_DIR, 'session-1.agent-a1b2.jsonl'))
})

test('should refuse session and agent ids that could leave the directory', (t) => {
  const { env } = setup(t)
  assert.equal(sessionRecordPath({ session_id: '../x' }, env), null)
  assert.equal(sessionRecordPath({ session_id: 's', agent_id: 'a/b' }, env), null)
  assert.equal(sessionRecordPath({}, env), null)
})

test('should keep the directory 0700 and the file 0600', (t) => {
  const { env, missing } = setup(t)
  const path = record(bash({ transcript_path: missing }), env)
  assert.equal(statSync(env.PROBITY_SESSION_RECORD_DIR).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('should record nothing outside a cloud session, where nothing reads the record (#383)', (t) => {
  const { env, missing } = setup(t)
  const prompt = { hook_event_name: 'UserPromptSubmit', session_id: 'session-1', transcript_path: missing, prompt: 'fix it' }
  for (const remote of [undefined, '', 'false', '1']) {
    assert.equal(record(prompt, { ...env, CLAUDE_CODE_REMOTE: remote }), null, String(remote))
  }
  assert.equal(existsSync(env.PROBITY_SESSION_RECORD_DIR), false)
})

test('should record nothing when switched off', (t) => {
  const { env, missing } = setup(t)
  assert.equal(record(bash({ transcript_path: missing }), { ...env, PROBITY_SESSION_RECORD: 'off' }), null)
})

test('should keep the head and tail of a long output', () => {
  const long = 'h'.repeat(2 * MAX_OUTPUT_CHARS) + 'BUILD SUCCESSFUL'
  const clipped = clip(long)
  assert.ok(clipped.length < long.length)
  assert.ok(clipped.startsWith('hhh'))
  assert.ok(clipped.endsWith('BUILD SUCCESSFUL'))
})

test('should print nothing and exit 0 as a hook, even on bad input', (t) => {
  const { env, missing } = setup(t)
  for (const input of ['not json', JSON.stringify(bash({ transcript_path: missing }))]) {
    const res = spawnSync(process.execPath, [SCRIPT], { input, env: { ...process.env, ...env }, encoding: 'utf8' })
    assert.equal(res.status, 0)
    assert.equal(res.stdout, '')
  }
  assert.equal(lines(join(env.PROBITY_SESSION_RECORD_DIR, 'session-1.jsonl')).length, 2)
})
