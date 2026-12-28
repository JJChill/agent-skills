#!/usr/bin/env node
// agent-skills Probity session record (PostToolUse, PostToolUseFailure, UserPromptSubmit)
//
// Probity's history rules (the green-test commit gate, the TDD judge, the
// characterization marker) read the session's Claude Code transcript at the
// payload's `transcript_path`. A claude.ai cloud project thread keeps that
// transcript in the host: the path names a file that never exists in the
// container, so every history rule saw an empty session and the commit gate
// denied every commit, even right after a green run (#338).
//
// In a cloud session (CLAUDE_CODE_REMOTE is `true`), when the payload's
// transcript is missing, this hook appends the call it was given to a
// substitute transcript, in the transcript's own format: one `tool_use`
// line and one `tool_result` line per tool call, a user `text` line per
// prompt. probity-claude (`scripts/probity-claude.mjs` in the
// probity-rules package) reads it in place of the missing transcript. When
// the transcript exists, nothing is written.
//
// Where: $PROBITY_SESSION_RECORD_DIR, else <claude config>/probity/session-record
// (<claude config> is $CLAUDE_CONFIG_DIR, else ~/.claude). One file per
// session, `<session_id>.jsonl`, and one per sub-agent,
// `<session_id>.agent-<agent_id>.jsonl`. probity-claude's
// `sessionRecordPath` computes the same name; a test holds them together.
//
// It records only what the host reports after a call ran, as a transcript
// would. Like a local transcript, the file is written by your own user, so
// an agent with a free-form shell could write to it too. From probity-rules
// 0.4.84 probity-claude therefore reads it only in a cloud session
// (CLAUDE_CODE_REMOTE is `true`), never under Kiro, and only when it is a
// regular 0600 file with one link that this user owns, so the chmod in
// `record` has to stay. In a cloud session the gates trust it as they do a
// transcript (#342).
//
// It prints nothing (UserPromptSubmit stdout would enter the context), never
// blocks, and always exits 0. PROBITY_SESSION_RECORD=off turns it off.
import { randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The largest tool output kept per call: its head and its tail, where test summaries are. */
export const MAX_OUTPUT_CHARS = 64 * 1024
const HEAD_CHARS = 16 * 1024

const ID = /^[\w-]{1,128}$/

/** The directory the records go in. */
export function recordDirectory(env = process.env) {
  const own = env.PROBITY_SESSION_RECORD_DIR
  if (own && isAbsolute(own)) return own
  const config = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(homedir(), '.claude')
  return join(config, 'probity', 'session-record')
}

/** The record file for a payload's session (and sub-agent), or null when its ids are unusable. */
export function sessionRecordPath(payload, env = process.env) {
  const { session_id: session, agent_id: agent } = payload ?? {}
  if (typeof session !== 'string' || !ID.test(session)) return null
  if (agent !== undefined && (typeof agent !== 'string' || !ID.test(agent))) return null
  const name = agent === undefined ? `${session}.jsonl` : `${session}.agent-${agent}.jsonl`
  return join(recordDirectory(env), name)
}

/** `text` cut to its head and tail when longer than MAX_OUTPUT_CHARS. */
export function clip(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  const tail = MAX_OUTPUT_CHARS - HEAD_CHARS
  const dropped = text.length - MAX_OUTPUT_CHARS
  return `${text.slice(0, HEAD_CHARS)}\n… ${dropped} characters left out …\n${text.slice(-tail)}`
}

/** The text a transcript's tool_result would hold for this call. */
export function outputOf(payload) {
  if (payload.hook_event_name === 'PostToolUseFailure') {
    return typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error ?? '')
  }
  const response = payload.tool_response
  if (typeof response === 'string') return response
  if (response && typeof response === 'object') {
    if (typeof response.stdout === 'string' || typeof response.stderr === 'string') {
      return [response.stdout, response.stderr].filter((part) => typeof part === 'string' && part !== '').join('\n')
    }
    if (typeof response.file?.content === 'string') return response.file.content
  }
  return JSON.stringify(response ?? '')
}

/** The transcript lines for a payload, or [] when it records nothing. */
export function linesFor(payload) {
  const event = payload?.hook_event_name
  if (event === 'UserPromptSubmit') {
    if (typeof payload.prompt !== 'string') return []
    return [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: payload.prompt }] } }]
  }
  if (event !== 'PostToolUse' && event !== 'PostToolUseFailure') return []
  if (typeof payload.tool_name !== 'string') return []
  const id = typeof payload.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : `probity_${randomBytes(8).toString('hex')}`
  return [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: payload.tool_name, input: payload.tool_input ?? {} }] } },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: clip(outputOf(payload)), is_error: event === 'PostToolUseFailure' }],
      },
    },
  ]
}

/** Appends the payload's lines to its session record when its transcript is missing. Returns the path written, or null. */
export function record(payload, env = process.env) {
  if (env.PROBITY_SESSION_RECORD === 'off') return null
  // probity-claude reads the record only there. Locally a new session's
  // first prompt comes before its transcript file, and was left here (#383).
  if (env.CLAUDE_CODE_REMOTE !== 'true') return null
  const transcript = payload?.transcript_path
  if (typeof transcript === 'string' && transcript !== '' && existsSync(transcript)) return null
  const path = sessionRecordPath(payload, env)
  if (!path) return null
  const lines = linesFor(payload)
  if (lines.length === 0) return null
  const dir = recordDirectory(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  appendFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    record(JSON.parse(readFileSync(0, 'utf8')))
  } catch {
    // Never block a call or erase a prompt over a record.
  }
  process.exit(0)
}
