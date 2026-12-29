// Issue #40: a sub-agent's PreToolUse payload carries the PARENT
// session's transcript_path plus an agent_id; the sub-agent's own tool
// calls live in <session>/subagents/agent-<id>.jsonl. probity-claude
// repoints transcript_path so history-based rules see the sub-agent's
// work.
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { PROBITY_MAX_TRANSCRIPT_BYTES, activeConfig, afterState, isInstallCommand, kiroFacts, landedInput, preparePayload, probityDirectory, sessionRecordPath, subagentTranscript, targetsConfig, transcriptTail, withoutRequestBlobs, writtenTrees } from './probity-claude.mjs'
import { logFileName, repositoryKey } from './decision-log.mjs'
import { record, sessionRecordPath as recorderPath } from '../../probity-session-record.mjs'
import { landedWithin } from '../rules/landing.ts'

// Every wrapper run here inherits this, so none reaches the user's own
// decision log; a test that wants a line names a temp log instead.
process.env.PROBITY_DECISION_LOG = 'off'
delete process.env.PROBITY_DEBUG

// A synchronous child blocks this process, so `--test-timeout` can't end a
// test that waits on one: a Probity run that hung held a release run for
// the wrapper's default 540 seconds (#387). The wrapper stops at 60 instead,
// with a deny that says so (`hookEnv()` drops this, and its callers set 15),
// and a synchronous child with no timeout of its own is killed at 90.
process.env.PROBITY_CLAUDE_TIMEOUT_S = '60'
const LIMIT = { timeout: 90_000, killSignal: 'SIGKILL' }
const spawnSync = (file, args, options) => childProcess.spawnSync(file, args, { ...LIMIT, ...options })
const execFileSync = (file, args, options) => childProcess.execFileSync(file, args, { ...LIMIT, ...options })

const HERE = dirname(fileURLToPath(import.meta.url))
const WRAPPER = join(HERE, 'probity-claude.mjs')

function bashCall(id, command, output, extra = {}) {
  return [
    { type: 'assistant', ...extra, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
    { type: 'user', ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: false }] } },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')
}

/** A parent transcript plus one sub-agent transcript, laid out as Claude Code writes them. */
function session(t) {
  const dir = mkdtempSync(join(tmpdir(), 'probity-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const parent = join(dir, 'session-1.jsonl')
  writeFileSync(parent, bashCall('toolu_parent', 'echo parent-run', 'parent-run') + '\n')
  mkdirSync(join(dir, 'session-1', 'subagents'), { recursive: true })
  const child = join(dir, 'session-1', 'subagents', 'agent-a1b2.jsonl')
  const failing = 'TokenClientTest[jvm] > rejects expired tokens[jvm] FAILED\n    AssertionError'
  writeFileSync(
    child,
    bashCall('toolu_child', './gradlew :sdk:platform:jvmTest', failing, { isSidechain: true, agentId: 'a1b2' }) + '\n',
  )
  return { dir, parent, child }
}

test('subagentTranscript points at the agent transcript beside the parent', (t) => {
  const { parent, child } = session(t)
  assert.equal(subagentTranscript({ transcript_path: parent, agent_id: 'a1b2' }), child)
})

test('payloads without an agent, or with no agent transcript on disk, are left alone', (t) => {
  const { parent } = session(t)
  assert.equal(subagentTranscript({ transcript_path: parent }), null)
  assert.equal(subagentTranscript({ transcript_path: parent, agent_id: 'missing' }), null)
  assert.equal(subagentTranscript({ transcript_path: parent, agent_id: '../../etc' }), null)
  const raw = JSON.stringify({ transcript_path: parent, tool_name: 'Bash' })
  assert.equal(preparePayload(raw).input, raw)
  assert.equal(preparePayload('not json').input, 'not json')
})

/** A project dir whose Probity config denies with every command it sees in history. */
function historyProject(dir) {
  const project = join(dir, 'project')
  mkdirSync(project)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  writeFileSync(
    join(project, 'probity.config.mjs'),
    `export default { rules: [async function showHistory(action, ctx) {
      const commands = ((await ctx.history?.()) ?? []).filter((e) => e.kind === 'command')
      return { kind: 'violation', reason: 'seen: ' + commands.map((e) => e.command + ' => ' + e.output).join(' | ') }
    }] }\n`,
  )
  return project
}

function runWrapper(project, payload) {
  const res = spawnSync(process.execPath, [WRAPPER], {
    cwd: project,
    input: JSON.stringify({
      session_id: 'session-1',
      cwd: project,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m x' },
      ...payload,
    }),
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  return JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason
}

test('end to end: Probity rules see the sub-agent history through the wrapper', (t) => {
  const { dir, parent } = session(t)
  const project = historyProject(dir)
  const fromParent = runWrapper(project, { transcript_path: parent })
  assert.match(fromParent, /echo parent-run/)
  const fromAgent = runWrapper(project, { transcript_path: parent, agent_id: 'a1b2' })
  assert.match(fromAgent, /gradlew :sdk:platform:jvmTest => .*rejects expired tokens\[jvm\] FAILED/)
  assert.doesNotMatch(fromAgent, /parent-run/)
})

// Issue #54: Probity refuses a transcript over 100 MiB, and every
// history-based rule then fails closed with "rule error: ... exceeds
// 104857600 bytes" until the session is restarted. The wrapper hands
// Probity the most recent part of an oversized transcript instead.

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'probity-tail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('transcriptTail leaves a transcript at or under the limit alone', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 's.jsonl')
  writeFileSync(path, 'a'.repeat(99) + '\n')
  assert.equal(transcriptTail(path, { maxBytes: 100, tailBytes: 40 }), null)
})

test('transcriptTail copies the newest whole lines of an oversized transcript to a private file', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 's.jsonl')
  const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ n: i }))
  writeFileSync(path, lines.join('\n') + '\n')
  const tail = transcriptTail(path, { maxBytes: 50, tailBytes: 40 })
  t.after(() => tail && rmSync(dirname(tail), { recursive: true, force: true }))
  assert.ok(tail, 'expected a tail file')
  assert.ok(tail.endsWith('.jsonl'))
  const kept = readFileSync(tail, 'utf8')
  assert.ok(kept.length <= 40, `tail is ${kept.length} bytes`)
  assert.ok(kept.endsWith(lines.at(-1) + '\n'), 'keeps the newest line')
  for (const line of kept.trim().split('\n')) assert.doesNotThrow(() => JSON.parse(line), `partial line kept: ${line}`)
  assert.equal(statSync(tail).mode & 0o777, 0o600)
})

test('transcriptTail leaves a symlinked transcript for Probity to refuse', (t) => {
  const dir = tempDir(t)
  const real = join(dir, 'real.jsonl')
  writeFileSync(real, 'x'.repeat(200) + '\n')
  const link = join(dir, 'link.jsonl')
  symlinkSync(real, link)
  assert.equal(transcriptTail(link, { maxBytes: 100, tailBytes: 40 }), null)
})

test('preparePayload points an oversized transcript at its tail, and cleanup removes it', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 's.jsonl')
  writeFileSync(path, bashCall('toolu_old', 'echo old', 'old') + '\n' + bashCall('toolu_new', 'echo new', 'new') + '\n')
  const { input, cleanup } = preparePayload(JSON.stringify({ transcript_path: path }), { maxBytes: 100, tailBytes: 400 })
  const tail = JSON.parse(input).transcript_path
  assert.notEqual(tail, path)
  assert.match(readFileSync(tail, 'utf8'), /echo new/)
  cleanup()
  assert.equal(existsSync(tail), false)
})

test('end to end: an over-limit transcript still yields the recent history, not a rule error', (t) => {
  const { dir, parent } = session(t)
  const project = historyProject(dir)
  // Push the parent transcript past Probity's cap with blank lines (which
  // Probity skips), then record the run a commit gate would look for.
  appendFileSync(parent, Buffer.alloc(PROBITY_MAX_TRANSCRIPT_BYTES + 1024, '\n'))
  appendFileSync(parent, bashCall('toolu_build', './gradlew build', 'BUILD SUCCESSFUL in 9s') + '\n')
  const reason = runWrapper(project, { transcript_path: parent })
  assert.doesNotMatch(reason, /rule error|exceeds/)
  assert.match(reason, /gradlew build => BUILD SUCCESSFUL/)
})

// Issue #138: Claude Code now also writes `api-request-blob` entries,
// each re-recording an assistant message after its tool_result. Probity
// emits every tool_use it reads, so each call came back a second time
// with an empty output, and the commit gate judged that empty duplicate
// as the last test run. The wrapper hands Probity a copy without them.

/** A Bash call followed by the api-request-blob that re-records its tool_use. */
function bashCallWithBlob(id, command, output) {
  const blob = {
    type: 'api-request-blob',
    sessionId: 'session-1',
    hash: 'abc123',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `cd /repo && ${command}` }, caller: { type: 'direct' } }] },
  }
  return bashCall(id, command, output) + '\n' + JSON.stringify(blob)
}

test('withoutRequestBlobs leaves a transcript with no request blobs alone', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 's.jsonl')
  writeFileSync(path, bashCall('toolu_1', 'echo hi', 'hi') + '\n')
  assert.equal(withoutRequestBlobs(path), null)
})

test('withoutRequestBlobs copies the transcript to a private file without its request blobs', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 's.jsonl')
  // A tool input that merely contains the marker is a real call and stays.
  const quoting = bashCall('toolu_2', `echo '{"type":"api-request-blob"}'`, 'quoted')
  writeFileSync(path, bashCallWithBlob('toolu_1', './gradlew check', 'BUILD SUCCESSFUL in 1s') + '\n' + quoting + '\n')
  const copy = withoutRequestBlobs(path)
  t.after(() => copy && rmSync(dirname(copy), { recursive: true, force: true }))
  assert.ok(copy, 'expected a filtered copy')
  assert.ok(copy.endsWith('.jsonl'))
  const kept = readFileSync(copy, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(kept.map((entry) => entry.type), ['assistant', 'user', 'assistant', 'user'])
  assert.equal(statSync(copy).mode & 0o777, 0o600)
})

test('preparePayload drops request blobs from an oversized transcript\'s tail too, and cleanup removes every copy', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 's.jsonl')
  writeFileSync(path, bashCall('toolu_old', 'echo old', 'old') + '\n' + bashCallWithBlob('toolu_new', 'echo new', 'new') + '\n')
  const { input, cleanup } = preparePayload(JSON.stringify({ transcript_path: path }), { maxBytes: 100, tailBytes: 1000 })
  const chosen = JSON.parse(input).transcript_path
  assert.notEqual(chosen, path)
  const kept = readFileSync(chosen, 'utf8')
  assert.match(kept, /echo new/)
  assert.doesNotMatch(kept, /api-request-blob/)
  cleanup()
  assert.equal(existsSync(chosen), false)
})

test('end to end: a green run re-recorded by a request blob is seen once, with its output', (t) => {
  const { dir, parent } = session(t)
  const project = historyProject(dir)
  writeFileSync(parent, bashCallWithBlob('toolu_check', './gradlew check', 'BUILD SUCCESSFUL in 1s') + '\n')
  const reason = runWrapper(project, { transcript_path: parent })
  assert.match(reason, /seen: \.\/gradlew check => BUILD SUCCESSFUL in 1s$/)
})

// Issue #338: a claude.ai cloud project thread keeps the transcript in the
// host, so transcript_path names a file that is never there. The plugin's
// session-record hook (hooks/probity-session-record.mjs) writes a substitute
// transcript from PostToolUse; the wrapper reads it when the transcript is missing.

function recordSetup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'probity-record-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Claude Code sets CLAUDE_CODE_REMOTE=true in a cloud session, and not locally.
  const env = { PROBITY_SESSION_RECORD_DIR: join(dir, 'record'), CLAUDE_CODE_REMOTE: 'true' }
  return { dir, env, missing: join(dir, 'host', 'session-1.jsonl') }
}

const recordedRun = (missing, command, stdout, extra = {}) => ({
  hook_event_name: 'PostToolUse',
  session_id: 'session-1',
  transcript_path: missing,
  tool_name: 'Bash',
  tool_use_id: `toolu_${command.length}`,
  tool_input: { command },
  tool_response: { stdout, stderr: '' },
  ...extra,
})

test('sessionRecordPath names the same file the plugin\'s recorder writes', (t) => {
  const { env } = recordSetup(t)
  for (const payload of [{ session_id: 's-1' }, { session_id: 's-1', agent_id: 'a1' }, { session_id: '../x' }, {}]) {
    assert.equal(sessionRecordPath(payload, env), recorderPath(payload, env))
  }
})

test('preparePayload reads the session record when the transcript is missing', (t) => {
  const { env, missing } = recordSetup(t)
  const path = record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL'), env)
  const { input, cleanup } = preparePayload(JSON.stringify({ session_id: 'session-1', transcript_path: missing }), {}, env)
  cleanup()
  assert.equal(JSON.parse(input).transcript_path, path)
  assert.ok(existsSync(path), 'cleanup must not remove the record')
})

test('preparePayload keeps a transcript that exists, and a missing one with no record', (t) => {
  const { dir, env, missing } = recordSetup(t)
  const present = join(dir, 'session-1.jsonl')
  writeFileSync(present, '')
  record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL'), env)
  const kept = JSON.stringify({ session_id: 'session-1', transcript_path: present })
  assert.equal(preparePayload(kept, {}, env).input, kept)
  const none = JSON.stringify({ session_id: 'other', transcript_path: missing })
  assert.equal(preparePayload(none, {}, env).input, none)
})

test('preparePayload reads a sub-agent\'s own record', (t) => {
  const { env, missing } = recordSetup(t)
  record(recordedRun(missing, 'echo parent', 'parent'), env)
  const child = record(recordedRun(missing, 'echo child', 'child', { agent_id: 'a1b2' }), env)
  const { input } = preparePayload(JSON.stringify({ session_id: 'session-1', transcript_path: missing, agent_id: 'a1b2' }), {}, env)
  assert.equal(JSON.parse(input).transcript_path, child)
})

test('end to end: with no transcript, a recorded green run reaches the rules', (t) => {
  const { dir, env, missing } = recordSetup(t)
  const project = historyProject(dir)
  record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL in 9s'), env)
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
  const reason = runWrapper(project, { transcript_path: missing })
  assert.match(reason, /seen: \.\/gradlew check => BUILD SUCCESSFUL in 9s$/)
})

// Issue #342: the record is a file the judged agent can write, so it is read
// only where the transcript really is out of reach.
test('preparePayload leaves the session record alone outside a cloud session (#342)', (t) => {
  const { env, missing } = recordSetup(t)
  record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL'), env)
  const raw = JSON.stringify({ session_id: 'session-1', transcript_path: missing })
  for (const remote of [undefined, '', 'false']) {
    assert.equal(preparePayload(raw, {}, { ...env, CLAUDE_CODE_REMOTE: remote }).input, raw, String(remote))
  }
})

test('preparePayload leaves the session record alone under Kiro (#342)', (t) => {
  const { env, missing } = recordSetup(t)
  record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL'), env)
  const raw = JSON.stringify({ session_id: 'session-1' }) // the shim leaves transcript_path out when it can't translate one
  const started = { PROBITY_KIRO_HOOK_STARTED: '1797000000.5' } // the shim's own marker
  for (const kiro of [{ PROBITY_HARNESS: 'kiro' }, started, { ...started, PROBITY_HARNESS: 'other' }]) {
    assert.equal(preparePayload(raw, {}, { ...env, ...kiro }).input, raw, JSON.stringify(kiro))
  }
})

test('preparePayload refuses a session record the recorder would not have left (#342)', (t) => {
  const tampered = {
    'readable by others': (path) => chmodSync(path, 0o644),
    'a second hard link': (path) => linkSync(path, `${path}.other`),
    'a symlink': (path) => {
      renameSync(path, `${path}.target`)
      symlinkSync(`${path}.target`, path)
    },
    'a directory': (path) => {
      rmSync(path)
      mkdirSync(path, { mode: 0o600 })
    },
    'a named pipe': (path) => {
      rmSync(path)
      assert.equal(spawnSync('mkfifo', ['-m', '600', path]).status, 0)
    },
  }
  for (const [name, tamper] of Object.entries(tampered)) {
    const { env, missing } = recordSetup(t)
    const path = record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL'), env)
    tamper(path)
    const raw = JSON.stringify({ session_id: 'session-1', transcript_path: missing })
    assert.equal(preparePayload(raw, {}, env).input, raw, name)
  }
})

test('preparePayload refuses a session record another user owns (#342)', (t) => {
  const { env, missing } = recordSetup(t)
  record(recordedRun(missing, './gradlew check', 'BUILD SUCCESSFUL'), env)
  const raw = JSON.stringify({ session_id: 'session-1', transcript_path: missing })
  const uid = process.getuid()
  t.mock.method(process, 'getuid', () => uid + 1) // only root could change the file's owner
  assert.equal(preparePayload(raw, {}, env).input, raw)
})

// Issue #66: the hook runs `cd "$CLAUDE_PROJECT_DIR" && probity-claude`.
// After EnterWorktree, CLAUDE_PROJECT_DIR still names the main checkout,
// so Probity loaded the main checkout's probity.config.ts and every rule
// judged the main checkout's specs and files. The wrapper now runs
// Probity in the git worktree the action targets, when that worktree is
// nested in the project and has its own Probity config.

/** A project dir holding a config, with a nested worktree-shaped dir (a `.git` file + its own config). */
function nestedLayout(t, { worktreeConfig = true } = {}) {
  const root = realpathSync(tempDir(t))
  writeFileSync(join(root, 'probity.config.ts'), 'export default {}\n')
  mkdirSync(join(root, '.git'))
  const worktree = join(root, '.claude', 'worktrees', 'wt')
  mkdirSync(join(worktree, 'cli', 'src'), { recursive: true })
  writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere\n')
  if (worktreeConfig) writeFileSync(join(worktree, 'probity.config.ts'), 'export default {}\n')
  return { root, worktree }
}

test('probityDirectory picks the nested worktree an edit targets', (t) => {
  const { root, worktree } = nestedLayout(t)
  const payload = { cwd: root, tool_name: 'Edit', tool_input: { file_path: join(worktree, 'cli/src/A.kt') } }
  assert.equal(probityDirectory(payload, root), worktree)
})

test('probityDirectory resolves a relative file path against the payload cwd', (t) => {
  const { root, worktree } = nestedLayout(t)
  const payload = { cwd: worktree, tool_name: 'Write', tool_input: { file_path: 'cli/src/New.kt' } }
  assert.equal(probityDirectory(payload, root), worktree)
})

test('probityDirectory uses the session cwd for commands', (t) => {
  const { root, worktree } = nestedLayout(t)
  const payload = { cwd: join(worktree, 'cli'), tool_name: 'Bash', tool_input: { command: 'git commit -m x' } }
  assert.equal(probityDirectory(payload, root), worktree)
})

test('probityDirectory follows a command\'s explicit directory over the session cwd', (t) => {
  const { root, worktree } = nestedLayout(t)
  const bash = (command, cwd) => ({ cwd, tool_name: 'Bash', tool_input: { command } })
  assert.equal(probityDirectory(bash(`cd ${root} && git commit -m x`, worktree), root), null)
  assert.equal(probityDirectory(bash(`git -C "${root}" commit -m x`, worktree), root), null)
  assert.equal(probityDirectory(bash(`cd ${worktree} && git commit -m x`, root), root), worktree)
  assert.equal(probityDirectory(bash('git -C .claude/worktrees/wt commit -m x', root), root), worktree)
})

test('probityDirectory keeps the project for main-checkout work, outside paths, and worktrees without a config', (t) => {
  const { root, worktree } = nestedLayout(t)
  const edit = (file_path, cwd = root) => ({ cwd, tool_name: 'Edit', tool_input: { file_path } })
  assert.equal(probityDirectory(edit(join(root, 'src/A.kt')), root), null)
  assert.equal(probityDirectory(edit('/somewhere/else/A.kt'), root), null)
  assert.equal(probityDirectory({ cwd: root, tool_name: 'Bash', tool_input: { command: 'ls' } }, root), null)
  assert.equal(probityDirectory({}, root), null)
  const bare = nestedLayout(t, { worktreeConfig: false })
  assert.equal(probityDirectory(edit(join(bare.worktree, 'cli/src/A.kt')), bare.root), null)
})

test('end to end: an edit in a nested git worktree is judged by that worktree\'s config', (t) => {
  const { dir, parent } = session(t)
  const project = join(realpathSync(dir), 'project')
  mkdirSync(project)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  // Each tree's config reports which root it resolved, the way a real
  // config computes ROOT, and imports from node_modules: the worktree has
  // none of its own and must resolve the project's by walking upward.
  const config = `import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@nizos/probity'
const ROOT = dirname(fileURLToPath(import.meta.url))
export default defineConfig({ rules: [function whereAmI() { return { kind: 'violation', reason: 'root=' + ROOT } }] })
`
  writeFileSync(join(project, 'probity.config.ts'), config)
  writeFileSync(join(project, '.gitignore'), '.claude/worktrees/\nnode_modules\n*.jsonl\n')
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' })
  git(project, 'init', '-q', '-b', 'main')
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'init')
  const worktree = join(project, '.claude', 'worktrees', 'wt')
  git(project, 'worktree', 'add', '-q', worktree, '-b', 'wt')
  const run = (payload) => {
    const res = spawnSync(process.execPath, [WRAPPER, '--debug', 'probity-debug.jsonl'], {
      cwd: project,
      input: JSON.stringify({ session_id: 'session-1', transcript_path: parent, hook_event_name: 'PreToolUse', ...payload }),
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    return JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason
  }
  const edit = (cwd, file_path) => ({ cwd, tool_name: 'Write', tool_input: { file_path, content: 'class A\n' } })
  assert.match(run(edit(worktree, join(worktree, 'src/A.kt'))), new RegExp(`root=${worktree}$`))
  assert.match(run(edit(project, join(project, 'src/A.kt'))), new RegExp(`root=${project}$`))
  assert.ok(existsSync(join(project, 'probity-debug.jsonl')), 'debug log stays in the project directory')
  assert.equal(existsSync(join(worktree, 'probity-debug.jsonl')), false)
})

// Issue #90: a worktree made with `git worktree add ../<name>` sits
// beside the project, not inside it. The wrapper stayed in the main
// checkout, whose rules don't cover paths outside it, so a call in the
// sibling went through unjudged.
function siblingLayout(t, { siblingConfig = 'export default {}\n' } = {}) {
  const base = realpathSync(tempDir(t))
  const project = join(base, 'project')
  const sibling = join(base, 'project-wt')
  mkdirSync(project)
  writeFileSync(join(project, 'probity.config.ts'), 'export default {}\n')
  writeFileSync(join(project, '.gitignore'), 'node_modules\n*.jsonl\n')
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' })
  git(project, 'init', '-q', '-b', 'main')
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'init')
  git(project, 'worktree', 'add', '-q', sibling, '-b', 'wt')
  if (siblingConfig === null) rmSync(join(sibling, 'probity.config.ts'))
  else writeFileSync(join(sibling, 'probity.config.ts'), siblingConfig)
  mkdirSync(join(sibling, 'src'), { recursive: true })
  return { base, project, sibling }
}

test('probityDirectory picks a sibling worktree of the project an edit or command targets', (t) => {
  const { project, sibling } = siblingLayout(t)
  assert.equal(probityDirectory({ cwd: project, tool_name: 'Edit', tool_input: { file_path: join(sibling, 'src/A.kt') } }, project), sibling)
  assert.equal(probityDirectory({ cwd: sibling, tool_name: 'Write', tool_input: { file_path: 'src/A.kt' } }, project), sibling)
  assert.equal(probityDirectory({ cwd: join(sibling, 'src'), tool_name: 'Bash', tool_input: { command: 'ls' } }, project), sibling)
  assert.equal(probityDirectory({ cwd: project, tool_name: 'Bash', tool_input: { command: `cd ${sibling} && ls` } }, project), sibling)
})

test('probityDirectory keeps the project for an unrelated outside path and a sibling without a config', (t) => {
  const { base, project, sibling } = siblingLayout(t)
  mkdirSync(join(base, 'unrelated'))
  assert.equal(probityDirectory({ cwd: project, tool_name: 'Edit', tool_input: { file_path: join(base, 'unrelated/A.kt') } }, project), null)
  const bare = siblingLayout(t, { siblingConfig: null })
  assert.equal(probityDirectory({ cwd: bare.sibling, tool_name: 'Edit', tool_input: { file_path: join(bare.sibling, 'src/A.kt') } }, bare.project), null)
  assert.ok(sibling)
})

// Issue #324: a repository linked into the project (`links/repo -> ../../repo`)
// resolves outside it, so the project's config judged its edits, and one
// with no rules let them all through.
function linkedLayout(t, { config = 'export default {}\n' } = {}) {
  const base = realpathSync(tempDir(t))
  const project = join(base, 'project')
  const repo = join(base, 'repo')
  mkdirSync(join(project, 'links'), { recursive: true })
  mkdirSync(join(project, '.git'))
  writeFileSync(join(project, 'probity.config.ts'), 'export default {}\n')
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, '.git'))
  if (config !== null) writeFileSync(join(repo, 'probity.config.ts'), config)
  writeFileSync(join(repo, 'src/A.kt'), 'class A\n')
  symlinkSync('../../repo', join(project, 'links/repo'))
  symlinkSync('../../repo/src', join(project, 'links/src'))
  symlinkSync('../../repo/src/A.kt', join(project, 'links/A.kt'))
  symlinkSync(project, join(base, 'alias'))
  return { base, project, repo }
}

test('probityDirectory picks a repository linked into the project, reached through the link (#324)', (t) => {
  const { base, project, repo } = linkedLayout(t)
  const edit = (file_path, cwd = project) => probityDirectory({ cwd, tool_name: 'Edit', tool_input: { file_path } }, project)
  const bash = (command, cwd = project) => probityDirectory({ cwd, tool_name: 'Bash', tool_input: { command } }, project)
  assert.equal(edit(join(project, 'links/repo/src/A.kt')), repo)
  assert.equal(edit('links/repo/src/new/B.kt'), repo, 'a new file, by relative path')
  assert.equal(edit(join(project, 'links/src/A.kt')), repo, 'a link to a folder inside the repository')
  assert.equal(edit(join(project, 'links/A.kt')), repo, 'a link to one file')
  assert.equal(edit(join(base, 'alias/links/repo/src/A.kt')), repo, 'the project under another spelling')
  assert.equal(bash('cd links/repo && git commit -m x'), repo)
  assert.equal(bash('git -C links/repo commit -m x'), repo)
  assert.equal(bash('ls', join(project, 'links/repo')), repo)
  assert.equal(edit(join(repo, 'src/A.kt')), null, 'not through the link: outside the project, as before')
  const bare = linkedLayout(t, { config: null })
  assert.equal(probityDirectory({ cwd: bare.project, tool_name: 'Edit', tool_input: { file_path: 'links/repo/src/A.kt' } }, bare.project), null)
})

test('probityDirectory goes by where a linked file lands, whichever tree holds the link (#324)', (t) => {
  const { project, repo } = linkedLayout(t)
  const nested = join(project, 'nested')
  for (const dir of ['nested/src', 'nested/.git', 'src']) mkdirSync(join(project, dir), { recursive: true })
  writeFileSync(join(nested, 'probity.config.ts'), 'export default {}\n')
  writeFileSync(join(nested, 'src/A.kt'), 'class A\n')
  writeFileSync(join(project, 'src/A.kt'), 'class A\n')
  const links = {
    'links/New.kt': [join(repo, 'src/New.kt'), repo], // nothing there yet
    'links/newdir': [join(repo, 'src/newdir'), repo],
    'links/chain.kt': ['New.kt', repo],
    'links/nestedA.kt': [join(nested, 'src/A.kt'), nested],
    'nested/fileA.kt': [join(repo, 'src/A.kt'), repo],
    'nested/main.kt': [join(project, 'src/A.kt'), null],
    'links/own.kt': ['../src/A.kt', null],
    'links/loop.kt': ['loop.kt', null],
  }
  const chosen = {}
  const expected = {}
  for (const [link, [to, tree]] of Object.entries(links)) {
    symlinkSync(to, join(project, link))
    const file_path = join(project, link, link.endsWith('newdir') ? 'B.kt' : '')
    chosen[link] = probityDirectory({ cwd: project, tool_name: 'Write', tool_input: { file_path } }, project)
    expected[link] = tree
  }
  assert.deepEqual(chosen, expected)
  symlinkSync(join(project, 'src/A.kt'), join(repo, 'back.kt'))
  const back = { cwd: project, tool_name: 'Write', tool_input: { file_path: 'links/repo/back.kt' } }
  assert.equal(probityDirectory(back, project), null, 'a link in the repository back into the project')
})

test('probityDirectory keeps a worktree\'s own config for its link to a place with none to use (#324)', (t) => {
  const { base, project, sibling } = siblingLayout(t)
  const nested = join(project, 'nested')
  for (const dir of [join(nested, '.git'), join(base, 'plain'), join(base, 'bare/.git'), join(base, 'open/.git'), join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(nested, 'probity.config.ts'), 'export default {}\n')
  writeFileSync(join(base, 'open/probity.config.ts'), 'export default {}\n')
  chmodSync(join(base, 'open/probity.config.ts'), 0o666)
  for (const tree of [nested, sibling]) {
    for (const [name, to, chosen] of [
      ['plain.kt', join(base, 'plain/A.kt'), tree],
      ['bare.kt', join(base, 'bare/A.kt'), tree],
      ...(process.getuid ? [['open.kt', join(base, 'open/A.kt'), tree]] : []),
      ['main.kt', join(project, 'src/A.kt'), null],
    ]) {
      symlinkSync(to, join(tree, name))
      assert.equal(probityDirectory({ cwd: project, tool_name: 'Write', tool_input: { file_path: join(tree, name) } }, project), chosen, `${tree}: ${name}`)
    }
  }
})

// `mv x link` and `ln -sf x link` replace the link itself, not what it names.
test('writtenTrees names the tree that holds a link as well as the one it lands in (#324)', (t) => {
  const { project, sibling } = siblingLayout(t)
  const repo = linkedLayout(t).repo
  symlinkSync(join(repo, 'src/A.kt'), join(sibling, 'src/Link.kt'))
  symlinkSync(join(repo, 'src/A.kt'), join(project, 'Link.kt'))
  const trees = (file, workDir) => writtenTrees({ cwd: project, tool_name: 'Bash', tool_input: { command: 'mv' } }, project, workDir, () => [file]).sort()
  assert.deepEqual(trees(join(sibling, 'src/Link.kt'), project), [repo, sibling].sort())
  assert.deepEqual(trees(join(project, 'Link.kt'), sibling), [project, repo].sort())
  assert.deepEqual(trees(join(sibling, 'src/A.kt'), project), [sibling])
})

test('probityDirectory follows a link to another repository from a sibling worktree (#324)', (t) => {
  const { base, project, sibling } = siblingLayout(t)
  const repo = join(base, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, 'probity.config.ts'), 'export default {}\n')
  symlinkSync(repo, join(sibling, 'linked'))
  assert.equal(probityDirectory({ cwd: project, tool_name: 'Edit', tool_input: { file_path: join(sibling, 'linked/src/A.kt') } }, project), repo)
})

test('probityDirectory runs no linked config that another user could have put there (#324)', { skip: !process.getuid }, (t) => {
  const { project, repo } = linkedLayout(t)
  const edit = () => probityDirectory({ cwd: project, tool_name: 'Edit', tool_input: { file_path: 'links/repo/src/A.kt' } }, project)
  for (const path of [repo, join(repo, 'probity.config.ts')]) {
    const { mode } = statSync(path)
    chmodSync(path, 0o777)
    assert.equal(edit(), null, `anyone can write ${path}`)
    chmodSync(path, mode)
  }
  assert.equal(edit(), repo)
  const uid = process.getuid()
  t.mock.method(process, 'getuid', () => uid + 1) // only root could change the owner
  assert.equal(edit(), asRoot ? repo : null, 'another user owns it')
})

const ROOT_REPORTING_CONFIG = `import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@nizos/probity'
const ROOT = dirname(fileURLToPath(import.meta.url))
export default defineConfig({ rules: [function whereAmI() { return { kind: 'violation', reason: 'root=' + ROOT } }] })
`

function runIn(project, payload) {
  const res = spawnSync(process.execPath, [WRAPPER], {
    cwd: project,
    input: JSON.stringify({ session_id: 'session-1', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', ...payload }),
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  return JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason
}

test('end to end: a sibling worktree without node_modules is judged by its own config, on the project\'s packages', (t) => {
  const { project, sibling } = siblingLayout(t, { siblingConfig: ROOT_REPORTING_CONFIG })
  writeFileSync(join(project, 'probity.config.ts'), ROOT_REPORTING_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  assert.equal(existsSync(join(sibling, 'node_modules')), false)
  const sed = (cwd, file) => ({ cwd, tool_name: 'Bash', tool_input: { command: `sed -i s/a/b/ ${file}` } })
  assert.match(runIn(project, sed(sibling, join(sibling, 'src/A.kt'))), new RegExp(`root=${sibling}$`))
  const write = { cwd: project, tool_name: 'Write', tool_input: { file_path: join(sibling, 'src/A.kt'), content: 'class A\n' } }
  assert.match(runIn(project, write), new RegExp(`root=${sibling}$`))
  assert.match(runIn(project, sed(project, join(project, 'src/A.kt'))), new RegExp(`root=${project}$`))
})

// Issue #92: a Bash call keeps the session's cwd (the main checkout) and
// reaches a sibling worktree by path. The wrapper also runs Probity in
// each worktree a command writes into, so that worktree's config judges
// the write.
const ALLOW_ALL_CONFIG = `import { defineConfig } from '@nizos/probity'
export default defineConfig({ rules: [] })
`

const SCREEN_CONFIG = `import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@nizos/probity'
import { forbidShellWritesToScopedFiles } from '${join(HERE, '..', 'rules', 'shell-writes.ts')}'
const ROOT = dirname(fileURLToPath(import.meta.url))
export default defineConfig({ rules: [forbidShellWritesToScopedFiles({ root: ROOT, scopes: [['src/**']] })] })
`

test('end to end: a command from the main checkout that writes into a sibling worktree is judged there', (t) => {
  const { project, sibling } = siblingLayout(t, { siblingConfig: SCREEN_CONFIG })
  writeFileSync(join(project, 'probity.config.ts'), ALLOW_ALL_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const bash = (command) => ({ cwd: project, tool_name: 'Bash', tool_input: { command } })
  const denied = (command) => {
    const res = spawnSync(process.execPath, [WRAPPER], {
      cwd: project,
      input: JSON.stringify({ session_id: 'session-1', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', ...bash(command) }),
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason : null
  }
  assert.match(denied(`sed -i s/a/b/ ${join(sibling, 'src/A.kt')}`) ?? '', /writes src\/A\.kt/)
  assert.match(denied(`sed -i s/a/b/ ../project-wt/src/A.kt`) ?? '', /writes src\/A\.kt/)
  assert.match(denied(`python3 - <<'EOF'\nopen('${join(sibling, 'src/A.kt')}', 'w').write('x')\nEOF`) ?? '', /writes src\/A\.kt/)
  assert.equal(denied(`sed -i s/a/b/ ${join(sibling, 'docs/notes.md')}`), null, 'an unscoped sibling path passes')
  assert.equal(denied(`sed -i s/a/b/ ${join(project, 'src/A.kt')}`), null, 'the main checkout keeps its own config')
})

const MARKER_CONFIG = `import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@nizos/probity'
import { enforceCharacterizationResolution } from '${join(HERE, '..', 'rules', 'round-trips.ts')}'
export default defineConfig({ rules: [enforceCharacterizationResolution({ roots: [dirname(fileURLToPath(import.meta.url))] })] })
`

/** A project and a sibling worktree that both gate markers, and the wrapper's deny reason for a Bash command, or null. */
function markerLayout(t) {
  const { project, sibling } = siblingLayout(t, { siblingConfig: MARKER_CONFIG })
  writeFileSync(join(project, 'probity.config.ts'), MARKER_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const mark = (tree) => writeFileSync(join(tree, 'PinTest.kt'), '// probity: characterization\n@Test fun pins() {}\n')
  const run = (command, cwd = project) => {
    const res = spawnSync(process.execPath, [WRAPPER], {
      cwd: project,
      input: JSON.stringify({ session_id: 'session-1', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason : null
  }
  return { project, sibling, mark, run }
}

test('end to end: a commit is judged in the worktree it is made in, wherever the cd is (#419)', (t) => {
  const { project, sibling, mark, run } = markerLayout(t)
  mark(sibling)
  assert.match(run(`export A=b; cd ${sibling} && git commit -m x`) ?? '', /PinTest\.kt/)
  assert.match(run(`git commit -m x; cd ${sibling} && git commit -m y`) ?? '', /PinTest\.kt/, 'the second of two commits')
  assert.equal(run(`git -C ${sibling} log -1; git commit -m x`), null, 'a commit in the project')
  assert.equal(run(`cd ${project} && git commit -m x`, sibling), null, 'from a session in the worktree')
})

test('end to end: a commit whose worktree the command hides is refused, in a repository with worktrees (#419)', (t) => {
  const { project, sibling, run } = markerLayout(t)
  const hidden = 'cd "$SOMEWHERE" && git commit -m x'
  assert.match(run(hidden) ?? '', /can't tell which worktree this commits in.*git -C <path> commit/is)
  assert.equal(run('cd "$SOMEWHERE" && git log'), null, 'no commit')
  execFileSync('git', ['worktree', 'remove', '--force', sibling], { cwd: project, stdio: 'ignore' })
  assert.equal(run(hidden), null, 'only one tree to commit in')
})

const GREEN_CONFIG = `import { defineConfig } from '@nizos/probity'
import { requireGreenTestRun } from '${join(HERE, '..', 'rules', 'gates.ts')}'
export default defineConfig({ rules: [requireGreenTestRun({ command: /npm test/, successPattern: /# fail 0/, failurePattern: /# fail [1-9]/ })] })
`

test('end to end: a test run counts for the worktree the session was in when it ran (#421)', (t) => {
  const { project, sibling } = siblingLayout(t, { siblingConfig: GREEN_CONFIG })
  writeFileSync(join(project, 'probity.config.ts'), GREEN_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const transcript = join(project, 'session.jsonl')
  const entry = (type, content) => JSON.stringify({ type, cwd: sibling, message: { id: 'm1', role: type, content: [content] } })
  writeFileSync(transcript, `${[
    entry('assistant', { type: 'tool_use', id: 'run', name: 'Bash', input: { command: 'npm test' } }),
    entry('user', { type: 'tool_result', tool_use_id: 'run', content: '# fail 0' }),
  ].join('\n')}\n`)
  // The session has moved to the project since.
  const denied = (tree, agent = {}) => {
    const payload = { session_id: 'session-1', transcript_path: transcript, hook_event_name: 'PreToolUse', cwd: project, tool_name: 'Bash', tool_input: { command: `cd ${tree} && git commit -m x` }, ...agent }
    const res = spawnSync(process.execPath, [WRAPPER], { cwd: project, input: JSON.stringify(payload), encoding: 'utf8' })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason : null
  }
  assert.equal(denied(sibling), null)
  assert.match(denied(project) ?? '', /Run the test suite after the last change/)
  // A sub-agent's calls are in a transcript of its own.
  mkdirSync(join(project, 'session', 'subagents'), { recursive: true })
  renameSync(transcript, join(project, 'session', 'subagents', 'agent-a1.jsonl'))
  writeFileSync(transcript, '')
  assert.equal(denied(sibling, { agent_id: 'a1' }), null, 'a sub-agent in the worktree')
  assert.match(denied(project, { agent_id: 'a1' }) ?? '', /The last green run was in/)
})

test('end to end: an edit or a command through a linked repository is judged by that repository\'s config (#324)', (t) => {
  const { project, repo } = linkedLayout(t, { config: SCREEN_CONFIG.replace('rules: [', "rules: [{ files: ['src/**'], rules: [function scoped(action) { return action.path ? { kind: 'violation', reason: 'judged ' + action.path } : { kind: 'pass' } }] }, ") })
  writeFileSync(join(project, 'probity.config.ts'), ALLOW_ALL_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const run = (tool_name, tool_input) => {
    const res = spawnSync(process.execPath, [WRAPPER], {
      cwd: project,
      input: JSON.stringify({ session_id: 'session-1', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: project, tool_name, tool_input }),
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason : null
  }
  const write = (file_path) => run('Write', { file_path, content: 'class A\n' })
  const judged = `Probity: judged ${join(repo, 'src/A.kt')}`
  assert.equal(write(join(project, 'links/repo/src/A.kt')), judged)
  assert.equal(write('links/repo/src/A.kt'), judged)
  assert.equal(write(join(project, 'links/A.kt')), judged)
  assert.equal(write(join(project, 'links/repo/docs/notes.md')), null, 'a file its rules leave alone')
  assert.match(run('Bash', { command: 'sed -i s/a/b/ links/repo/src/A.kt' }) ?? '', /writes src\/A\.kt/)
  assert.match(run('Bash', { command: 'cd links/repo && sed -i s/a/b/ src/A.kt' }) ?? '', /writes src\/A\.kt/)
  // A link in the repository back into the project: the project's rules.
  writeFileSync(join(project, 'probity.config.ts'), SCREEN_CONFIG)
  writeFileSync(join(repo, 'probity.config.ts'), ALLOW_ALL_CONFIG)
  mkdirSync(join(project, 'src'))
  writeFileSync(join(project, 'src/Own.kt'), 'class Own\n')
  symlinkSync(join(project, 'src/Own.kt'), join(repo, 'back.kt'))
  assert.match(run('Bash', { command: 'cd links/repo && echo x > back.kt' }) ?? '', /writes src\/Own\.kt/)
})

test('end to end: packages that resolve nowhere deny with an npm ci hint for the tree', (t) => {
  const missing = ROOT_REPORTING_CONFIG.replace("import { defineConfig } from '@nizos/probity'", "import { defineConfig } from '@nizos/probity'\nimport '@jjchill/not-installed-anywhere'")
  const { project, sibling } = siblingLayout(t, { siblingConfig: missing })
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const reason = runIn(project, { cwd: sibling, tool_name: 'Bash', tool_input: { command: 'ls' } })
  assert.match(reason, /not-installed-anywhere/)
  assert.match(reason, new RegExp(`npm ci.*${sibling}`))
  assert.doesNotMatch(reason, /Edit or Write/)
  const install = spawnSync(process.execPath, [WRAPPER], {
    cwd: project,
    input: JSON.stringify({ session_id: 'session-1', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: sibling, tool_name: 'Bash', tool_input: { command: `cd ${sibling} && npm ci` } }),
    encoding: 'utf8',
  })
  assert.equal(install.status, 0, install.error?.message ?? install.stderr)
  assert.equal(install.stdout, '', 'the install that fixes it goes through')
})

test('isInstallCommand accepts a bare package install and nothing chained to it', () => {
  for (const command of ['npm ci', 'npm install', 'npm i --no-audit', 'cd ../wt && npm ci', 'pnpm install --frozen-lockfile', 'yarn', 'bun install']) {
    assert.ok(isInstallCommand(command), command)
  }
  for (const command of ['npm ci && sed -i s/a/b/ src/A.kt', 'npm test', 'npm install left-pad; rm -rf src', 'echo npm ci']) {
    assert.equal(isInstallCommand(command), false, command)
  }
})

// Issue #81: Probity loads its config on every call and blocks
// everything when that load throws, including the edit that would fix
// the config. The wrapper validates edits to the config before they
// land, and lets edits to an already-broken config through.

const LOADING_CONFIG = `import { defineConfig } from '@nizos/probity'
export default defineConfig({ rules: [function ran() { return { kind: 'violation', reason: 'rule ran' } }] })
`
// The #81 state: a call added before its import.
const BROKEN_CONFIG = LOADING_CONFIG.replace("function ran()", "probe(function ran()").replace("'rule ran' } }]", "'rule ran' } })]")

function configProject(t, content) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-config-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  symlinkSync(join(HERE, '..', 'node_modules'), join(dir, 'node_modules'), 'dir')
  const config = join(dir, 'probity.config.ts')
  writeFileSync(config, content)
  const run = (payload, args = []) => {
    const res = spawnSync(process.execPath, [WRAPPER, ...args], {
      cwd: dir,
      input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', cwd: dir, ...payload }),
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    return res.stdout === '' ? null : JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason
  }
  return { dir, config, run }
}

const editConfig = (config, old_string, new_string) => ({ tool_name: 'Edit', tool_input: { file_path: config, old_string, new_string } })

test('activeConfig honors --config, else finds the nearest config upward', (t) => {
  const { dir, config } = configProject(t, LOADING_CONFIG)
  mkdirSync(join(dir, 'src'))
  assert.equal(activeConfig(join(dir, 'src')), config)
  assert.equal(activeConfig(dir, ['--config', 'other.config.ts']), join(dir, 'other.config.ts'))
  assert.equal(activeConfig(tmpdir()), null)
})

test('targetsConfig matches Edit and Write of the config, by absolute or relative path', (t) => {
  const { dir, config } = configProject(t, LOADING_CONFIG)
  assert.ok(targetsConfig({ tool_name: 'Edit', tool_input: { file_path: config } }, config))
  assert.ok(targetsConfig({ cwd: dir, tool_name: 'Write', tool_input: { file_path: 'probity.config.ts' } }, config))
  assert.equal(targetsConfig({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'a.ts') } }, config), false)
  assert.equal(targetsConfig({ tool_name: 'Bash', tool_input: { command: `cat ${config}` } }, config), false)
})

test('afterState applies an Edit like Claude Code, and gives up where Claude Code would reject it', (t) => {
  const { config } = configProject(t, 'a $& b a\n')
  const edit = (input) => afterState({ tool_name: 'Edit', tool_input: { file_path: config, ...input } }, config)
  assert.equal(edit({ old_string: 'b', new_string: '$&' }), 'a $& $& a\n')
  assert.equal(edit({ old_string: 'a', new_string: 'c', replace_all: true }), 'c $& b c\n')
  assert.equal(edit({ old_string: 'a', new_string: 'c' }), null, 'ambiguous without replace_all')
  assert.equal(edit({ old_string: 'zzz', new_string: 'c' }), null, 'not found')
  assert.equal(afterState({ tool_name: 'Write', tool_input: { file_path: config, content: 'x' } }, config), 'x')
})

test('end to end: an edit that would leave the config unloadable is blocked before it lands', (t) => {
  const { dir, config, run } = configProject(t, LOADING_CONFIG)
  const reason = run(editConfig(config, 'function ran()', 'probe(function ran()'))
  assert.match(reason, /would leave probity\.config\.ts unable to load/)
  assert.match(reason, /add an import before its first use/)
  assert.equal(readFileSync(config, 'utf8'), LOADING_CONFIG)
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.probity-config-check')), [], 'scratch copy removed')
})

test('end to end: edits and Writes that keep the config loading go on to the rules', (t) => {
  const { config, run } = configProject(t, LOADING_CONFIG)
  assert.equal(run(editConfig(config, "'rule ran'", "'rule ran'+''")), 'Probity: rule ran')
  assert.equal(run({ tool_name: 'Write', tool_input: { file_path: config, content: LOADING_CONFIG } }), 'Probity: rule ran')
})

test('end to end: an edit Claude Code would reject is left to Probity', (t) => {
  const { config, run } = configProject(t, LOADING_CONFIG)
  assert.doesNotMatch(run(editConfig(config, 'not in the file', 'x')), /unable to load/)
})

test('end to end: a broken config lets edits to itself through and says so on every other deny', (t) => {
  const { dir, config, run } = configProject(t, BROKEN_CONFIG)
  assert.equal(run(editConfig(config, 'probe(function', 'function')), null, 'no opinion: the normal permission flow decides')
  assert.equal(run({ tool_name: 'Write', tool_input: { file_path: config, content: LOADING_CONFIG } }), null)
  const reason = run({ tool_name: 'Bash', tool_input: { command: 'ls' } })
  assert.match(reason, /^Probity: probe is not defined/)
  assert.ok(reason.includes(`${config} failed to load`), reason)
  assert.ok(reason.includes(`Edit or Write ${config} to fix it`), reason)
  const other = run({ tool_name: 'Write', tool_input: { file_path: join(dir, 'a.ts'), content: 'x' } })
  assert.match(other, /failed to load/)
})

test('end to end: rule denies from a loading config get no lockout hint', (t) => {
  const { run } = configProject(t, LOADING_CONFIG)
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'ls' } }), 'Probity: rule ran')
})

test('end to end: --config names the config the edit guard protects', (t) => {
  const { dir, run } = configProject(t, LOADING_CONFIG)
  const custom = join(dir, 'custom.config.ts')
  writeFileSync(custom, BROKEN_CONFIG)
  assert.equal(run(editConfig(custom, 'probe(function', 'function'), ['--config', 'custom.config.ts']), null)
  assert.match(run({ tool_name: 'Bash', tool_input: { command: 'ls' } }, ['--config', 'custom.config.ts']), /custom\.config\.ts failed to load/)
})

// A read-only directory is the only portable way to stop the scratch copy,
// and root ignores permission bits, so as root (a cloud container) the copy
// is written and there is nothing to test (#330). CI runs it as a normal user.
const asRoot = process.getuid?.() === 0

test('end to end: when the edit check cannot run, Probity still judges the edit', { skip: asRoot && 'root ignores the read-only directory this needs (#330)' }, (t) => {
  const { dir, config, run } = configProject(t, LOADING_CONFIG)
  chmodSync(dir, 0o555) // no room for the scratch copy
  try {
    assert.equal(run(editConfig(config, 'function ran()', 'probe(function ran()')), 'Probity: rule ran')
  } finally {
    chmodSync(dir, 0o755)
  }
})

// Issue #221: Probity matches a tool write's file_path against the files
// globs as written, so a symlink at an excluded path stood in for the
// in-scope file a write through it lands on. The wrapper hands Probity the
// path where the write really lands.
const SCOPED_CONFIG = `import { defineConfig } from '@nizos/probity'
export default defineConfig({
  rules: [{
    files: ['src/**', '!**/build/**'],
    rules: [function scoped(action) { return { kind: 'violation', reason: 'judged ' + action.path } }],
  }],
})
`

function linkProject(t) {
  const { dir, run } = configProject(t, SCOPED_CONFIG)
  mkdirSync(join(dir, 'src/core'), { recursive: true })
  mkdirSync(join(dir, 'src/build'), { recursive: true })
  writeFileSync(join(dir, 'src/core/Foo.kt'), 'class Foo\n')
  writeFileSync(join(dir, 'src/build/gen.kt'), 'class Gen\n')
  symlinkSync('../core/Foo.kt', join(dir, 'src/build/a.png'))
  symlinkSync('a.png', join(dir, 'src/build/b.txt'))
  symlinkSync('../core/New.kt', join(dir, 'src/build/new.png'))
  symlinkSync('../core', join(dir, 'src/build/gen-dir'))
  const outside = realpathSync(tempDir(t))
  writeFileSync(join(outside, 'notes.txt'), 'x\n')
  symlinkSync(join(outside, 'notes.txt'), join(dir, 'src/build/out.txt'))
  return { dir, run }
}

const write = (file_path) => ({ tool_name: 'Write', tool_input: { file_path, content: 'class X\n' } })
const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path, old_string: 'Foo', new_string: 'Bar' } })

test('end to end: a tool write through an excluded symlink is judged as the in-scope file (#221)', (t) => {
  const { dir, run } = linkProject(t)
  assert.equal(run(write(join(dir, 'src/build/a.png'))), `Probity: judged ${join(dir, 'src/core/Foo.kt')}`)
  assert.equal(run(edit('src/build/a.png')), `Probity: judged ${join(dir, 'src/core/Foo.kt')}`)
  // A plain excluded file is still excluded.
  assert.equal(run(write(join(dir, 'src/build/gen.kt'))), null)
})

test('landedInput follows chains, dangling links and symlinked directories, and leaves outside landings alone (#221)', (t) => {
  const { dir } = linkProject(t)
  const landed = (file_path, key = 'file_path') => {
    const payload = { cwd: dir, tool_name: 'Write', tool_input: { [key]: file_path, content: 'x' } }
    return JSON.parse(landedInput(JSON.stringify(payload), dir, landedWithin)).tool_input[key]
  }
  assert.equal(landed(join(dir, 'src/build/b.txt')), join(dir, 'src/core/Foo.kt'), 'chain')
  assert.equal(landed(join(dir, 'src/build/new.png')), join(dir, 'src/core/New.kt'), 'dangling link')
  assert.equal(landed(join(dir, 'src/build/gen-dir/New.kt')), join(dir, 'src/core/New.kt'), 'new file under a linked directory')
  assert.equal(landed('src/build/gen-dir/Foo.kt'), join(dir, 'src/core/Foo.kt'), 'relative path')
  assert.equal(landed(join(dir, 'src/build/b.txt'), 'notebook_path'), join(dir, 'src/core/Foo.kt'), 'notebook_path')
  assert.equal(landed(join(dir, 'src/build/out.txt')), join(dir, 'src/build/out.txt'), 'lands outside the project')
  assert.equal(landed(join(dir, 'src/build/gen.kt')), join(dir, 'src/build/gen.kt'), 'plain file')
  const unchanged = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
  assert.equal(landedInput(unchanged, dir, landedWithin), unchanged)
  assert.equal(landedInput('not json', dir, landedWithin), 'not json')
})

test('landedInput keeps the spelling of a symlinked project root (#221)', (t) => {
  const real = realpathSync(tempDir(t))
  mkdirSync(join(real, 'project/src'), { recursive: true })
  const alias = join(realpathSync(tempDir(t)), 'alias')
  symlinkSync(join(real, 'project'), alias)
  symlinkSync('src', join(real, 'project/link'))
  const payload = { cwd: alias, tool_name: 'Write', tool_input: { file_path: join(alias, 'link/A.kt'), content: 'x' } }
  assert.equal(JSON.parse(landedInput(JSON.stringify(payload), alias, landedWithin)).tool_input.file_path, join(alias, 'src/A.kt'))
  const plain = JSON.stringify({ ...payload, tool_input: { ...payload.tool_input, file_path: join(alias, 'src/A.kt') } })
  assert.equal(landedInput(plain, alias, landedWithin), plain)
})

// Issue #289: Claude Code lets a call through when its hook exits with a
// status other than 0 or 2, or runs past the hook timeout. Probity dying
// without a verdict, or running long, skipped every rule.
const POSIX = process.platform !== 'win32'

/** The environment for a wrapper run, with no deadline from outside the test unless given. */
function hookEnv(extra = {}) {
  const env = { ...process.env }
  delete env.PROBITY_HOOK_DEADLINE_MS
  delete env.PROBITY_CLAUDE_TIMEOUT_S
  // A run of the suite from inside a Kiro hook would otherwise label every line kiro.
  delete env.PROBITY_KIRO_HOOK_STARTED
  delete env.PROBITY_KIRO_STAGES
  delete env.KIRO_SESSION_ID
  delete env.PROBITY_HARNESS
  return { ...env, ...extra }
}

/** A config whose one rule runs `body`, with `record(pid)` and a `sleep()` that never ends. */
function ruleConfig(body) {
  return `import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = dirname(fileURLToPath(import.meta.url))
const record = (pid) => appendFileSync(join(ROOT, 'pids'), pid + '\\n')
const sleep = () => new Promise(() => setInterval(() => {}, 1000))
export default { rules: [async function probe() { ${body} }] }
`
}

const recorded = (dir) =>
  existsSync(join(dir, 'pids')) ? readFileSync(join(dir, 'pids'), 'utf8').split('\n').filter(Boolean).map(Number) : []

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function waitFor(condition, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((done) => setTimeout(done, 50))) {
    if (condition()) return true
  }
  return condition()
}

/** Asserts every pid is gone, allowing a moment for an orphan to be reaped. */
async function assertGone(pids) {
  await waitFor(() => !pids.some(alive), 3000)
  assert.deepEqual(pids.filter(alive), [], 'still running')
}

function ruleProject(t, body) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-crash-')))
  t.after(() => {
    for (const pid of recorded(dir).filter(alive)) process.kill(pid, 'SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  symlinkSync(join(HERE, '..', 'node_modules'), join(dir, 'node_modules'), 'dir')
  writeFileSync(join(dir, 'probity.config.mjs'), ruleConfig(body))
  return dir
}

const reasonOf = (stdout) => {
  try {
    return JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
  } catch {
    return null
  }
}

function runHook(dir, { env = hookEnv(), payload = {}, args = [] } = {}) {
  const started = Date.now()
  const res = spawnSync(process.execPath, [WRAPPER, ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    input: JSON.stringify({ session_id: 's', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Bash', tool_input: { command: 'ls' }, ...payload }),
  })
  return { ...res, ms: Date.now() - started, ended: Date.now(), reason: reasonOf(res.stdout) }
}

/**
 * Starts the wrapper on a Bash call without waiting for it, for a test
 * that signals it. `ended()` gives its exit code and signal, and fails
 * after 15 seconds rather than waiting for ever. A wrapper still running
 * when the test ends is killed, or it would keep this file's process, and
 * so the whole suite, waiting on it (#356).
 */
function startWrapper(t, dir, { env = hookEnv(), command = 'ls', stdout = 'ignore' } = {}) {
  const wrapper = spawn(process.execPath, [WRAPPER], { cwd: dir, env, stdio: ['pipe', stdout, 'ignore'] })
  t.after(() => wrapper.kill('SIGKILL'))
  const closed = once(wrapper, 'close')
  wrapper.stdin.end(JSON.stringify({ session_id: 's', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Bash', tool_input: { command } }))
  const ended = async () => {
    let timer
    const end = await Promise.race([closed, new Promise((done) => (timer = setTimeout(done, 15_000)))])
    clearTimeout(timer)
    // Killed here too: an earlier clean-up that throws skips the one above.
    if (!end) wrapper.kill('SIGKILL')
    assert.ok(end, 'the wrapper was still running after 15 seconds')
    return end
  }
  return { wrapper, ended }
}

/**
 * {@link runHook} with the host's deadline `ms` after the wrapper's own
 * clock, read inside its process once its modules have loaded: a deadline
 * the test set from its clock could pass while a busy machine started the
 * wrapper, which then ignores it as not later than its start (#308).
 */
function runHookWithDeadline(dir, ms, env, payload = {}) {
  const script = `import { main, runAsHook } from ${JSON.stringify(pathToFileURL(WRAPPER).href)}\nprocess.env.PROBITY_HOOK_DEADLINE_MS = String(Date.now() + ${ms})\nawait runAsHook(main)\n`
  const started = Date.now()
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    input: JSON.stringify({ session_id: 's', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Bash', tool_input: { command: 'ls' }, ...payload }),
  })
  return { ...res, ms: Date.now() - started, reason: reasonOf(res.stdout) }
}

test('a Probity child killed by a signal blocks the call, naming the signal (#289)', { skip: !POSIX }, (t) => {
  const dir = ruleProject(t, 'process.abort()')
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: /)
  assert.match(res.reason, /SIGABRT/)
  assert.match(res.reason, /no rule judged this call/)
  assert.ok(res.reason.includes(dir), res.reason)
})

test('a Probity child that exits 1 with no output blocks the call, naming the status (#289)', (t) => {
  const dir = ruleProject(t, 'process.exit(1)')
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: .*status 1/)
})

test('the block carries at most the last 500 characters of the child\'s stderr (#289)', (t) => {
  const dir = ruleProject(t, "writeSync(2, 'head-' + '#'.repeat(2000) + '-tail'); process.exit(1)")
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /-tail/)
  assert.doesNotMatch(res.reason, /head-/)
  assert.equal(res.reason.split('#').length - 1, 495)
})

test('a deny printed before a non-zero exit is forwarded unchanged, with exit 0 (#289)', (t) => {
  const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Probity: printed, then exited 3' } })
  const dir = ruleProject(t, `writeSync(1, ${JSON.stringify(deny)}); process.exit(3)`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, deny)
})

test('an allow is forwarded as before: no output, exit 0 (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(res.stderr, '')
})

test('a crash in a second tree blocks the call even when the first tree allows (#289)', { skip: !POSIX }, (t) => {
  const { project, sibling } = siblingLayout(t, { siblingConfig: 'export default { rules: [function crash() { process.abort() }] }\n' })
  writeFileSync(join(project, 'probity.config.ts'), ALLOW_ALL_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const res = runHook(project, { payload: { tool_input: { command: `sed -i s/a/b/ ${join(sibling, 'src/A.kt')}` } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /SIGABRT/)
  assert.ok(res.reason.includes(sibling), res.reason)
})

test('when two trees crash, the block names the first (#289)', { skip: !POSIX }, (t) => {
  const { project, sibling } = siblingLayout(t, { siblingConfig: 'export default { rules: [function crash() { process.exit(7) }] }\n' })
  writeFileSync(join(project, 'probity.config.ts'), 'export default { rules: [function crash() { process.abort() }] }\n')
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const res = runHook(project, { payload: { tool_input: { command: `sed -i s/a/b/ ${join(sibling, 'src/A.kt')}` } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.ok((res.reason ?? '').startsWith(`Probity: Probity in ${project} was killed by SIGABRT`), res.reason)
  assert.doesNotMatch(res.reason, /status 7/)
})

test('an error inside the wrapper itself blocks the call (#289)', { skip: !POSIX || process.getuid?.() === 0 }, (t) => {
  // An oversized transcript the wrapper can't open: preparePayload throws.
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const transcript = join(dir, 'huge.jsonl')
  writeFileSync(transcript, '')
  truncateSync(transcript, PROBITY_MAX_TRANSCRIPT_BYTES + 1)
  chmodSync(transcript, 0o000)
  const res = runHook(dir, { payload: { transcript_path: transcript } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: probity-claude failed/)
  assert.match(res.reason, /EACCES/)
})

// This test and five below (the grandchild holding stdout, a SIGTERM just after the deadline, a deadline inside the drain,
// a child that outlives SIGTERM, a deny in time beating a timeout) need the rule to start within the 2-second deadline.
// Start-up measured 0.24 to 0.49 s at load averages of 10 to 20; they fail once every process takes about 2.5 s to start.
// The deadline counts from the wrapper's start by design, as the host's limit does (#308).
const slowStart = (detail) => `${detail} (a start slower than the 2-second deadline is the likely cause)`

test('a run past PROBITY_CLAUDE_TIMEOUT_S blocks within seconds, and the child is stopped (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, 'record(process.pid); await sleep()')
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }) })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: Probity took longer than 2 seconds in /, slowStart(res.reason))
  assert.ok(res.reason.includes(dir), res.reason)
  assert.ok(res.ms < 8000, `took ${res.ms} ms`)
  assert.equal(recorded(dir).length, 1, slowStart(`${recorded(dir).length} pids recorded`))
  await assertGone(recorded(dir))
})

test('a grandchild holding the child\'s stdout open does not keep the wrapper waiting, and is stopped too (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(
    t,
    "record(process.pid); record(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] }).pid); await sleep()",
  )
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }) })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /took longer than 2 seconds/, slowStart(res.reason))
  assert.ok(res.ms < 8000, `took ${res.ms} ms`)
  assert.equal(recorded(dir).length, 2, slowStart(`${recorded(dir).length} pids recorded`))
  await assertGone(recorded(dir))
})

test('an earlier PROBITY_HOOK_DEADLINE_MS wins over PROBITY_CLAUDE_TIMEOUT_S (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, 'record(process.pid); await sleep()')
  // Set inside the wrapper's process, so its start-up cannot pass the deadline before the wrapper reads it (#308).
  const res = runHookWithDeadline(dir, 2000, hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '120' }))
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /took longer than/)
  assert.ok(res.ms < 8000, `took ${res.ms} ms`)
  await assertGone(recorded(dir))
})

test('the children get the wrapper\'s deadline as PROBITY_HOOK_DEADLINE_MS, or an earlier one unchanged (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'deadline=' + process.env.PROBITY_HOOK_DEADLINE_MS }")
  const before = Date.now()
  const own = runHook(dir)
  const seen = Number(/deadline=(\d+)$/.exec(own.reason ?? '')?.[1])
  assert.ok(seen > before + 500_000 && seen <= Date.now() + 540_000, `${own.reason}`)
  const host = String(Date.now() + 60_000)
  assert.match(runHook(dir, { env: hookEnv({ PROBITY_HOOK_DEADLINE_MS: host }) }).reason ?? '', new RegExp(`deadline=${host}$`))
})

test('timeoutSeconds takes a positive number of seconds, else the 540-second default (#289)', async () => {
  const { timeoutSeconds } = await import('./probity-claude-runs.mjs')
  for (const raw of [undefined, '', ' ', '0', '-5', 'abc', 'Infinity', 'NaN', '1s', '0x10', '1e-6', '1e3', '+5', '.5', '5.', '0.5', '2147484', '99999999999']) {
    assert.equal(timeoutSeconds(raw), 540, String(raw))
  }
  assert.equal(timeoutSeconds('1'), 1)
  assert.equal(timeoutSeconds('2.5'), 2.5)
  assert.equal(timeoutSeconds(' 30 '), 30)
  assert.equal(timeoutSeconds('2147483'), 2147483)
})

test('a timeout above 595 seconds warns once on stderr and still lets a quick allow through (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  for (const raw of ['595.1', '900', '2147483']) {
    const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: raw }) })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    assert.equal(res.stdout, '', raw)
    const warnings = res.stderr.split('\n').filter((line) => line.includes('PROBITY_CLAUDE_TIMEOUT_S'))
    assert.equal(warnings.length, 1, res.stderr)
    assert.match(warnings[0], new RegExp(`${raw} seconds.*at least 5 seconds above it`))
  }
  assert.equal(runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '595' }) }).stderr, '')
})

test('runDeadline counts from the wrapper\'s start and keeps an earlier host deadline as it is (#289)', async () => {
  const { runDeadline } = await import('./probity-claude-runs.mjs')
  const now = 1_700_000_000_000
  const own = runDeadline({ PROBITY_CLAUDE_TIMEOUT_S: '10' }, now, 2)
  assert.equal(own.deadline, now - 2000 + 10_000)
  assert.equal(own.env.PROBITY_HOOK_DEADLINE_MS, String(own.deadline))
  const env = { PROBITY_HOOK_DEADLINE_MS: String(now + 1000) }
  const host = runDeadline(env, now, 0)
  assert.equal(host.deadline, now + 1000)
  assert.equal(host.env, env)
  assert.equal(runDeadline({ PROBITY_HOOK_DEADLINE_MS: String(now + 9_999_999) }, now, 0).deadline, now + 540_000)
  assert.equal(runDeadline({ PROBITY_HOOK_DEADLINE_MS: 'soon' }, now, 0).deadline, now + 540_000)
  // Only a plain integer later than the wrapper's start is a host deadline.
  for (const raw of ['0', '1000', '-5', '1.5e12', `${now + 1000}.5`, String(now - 2000), String(now - 1000)]) {
    const ignored = runDeadline({ PROBITY_HOOK_DEADLINE_MS: raw }, now, 1)
    assert.equal(ignored.deadline, now - 1000 + 540_000, raw)
    assert.equal(ignored.fromHost, false, raw)
    assert.equal(ignored.env.PROBITY_HOOK_DEADLINE_MS, String(ignored.deadline), raw)
  }
})

test('a host deadline of 0 or 1000 is ignored, so an allow and a deny still go through as they are (#289)', (t) => {
  const allow = ruleProject(t, "return { kind: 'pass' }")
  const deny = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  for (const raw of ['0', '1000']) {
    const allowed = runHook(allow, { env: hookEnv({ PROBITY_HOOK_DEADLINE_MS: raw }) })
    assert.equal(allowed.status, 0, allowed.stderr)
    assert.equal(allowed.stdout, '', raw)
    assert.equal(runHook(deny, { env: hookEnv({ PROBITY_HOOK_DEADLINE_MS: raw }) }).reason, 'Probity: judged', raw)
  }
})

test('a host deadline that passed before the runs started blocks with a reason that says so (#289)', (t) => {
  // The edit's config takes a second to load, so the in-process check
  // holds the runs back past a deadline 400 ms out. The deadline is set
  // inside the wrapper's process once its modules have loaded, so its
  // start-up cannot use the 400 ms up (#308).
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const content = 'await new Promise((done) => setTimeout(done, 1000))\nexport default { rules: [] }\n'
  const res = runHookWithDeadline(dir, 400, hookEnv(), { tool_name: 'Write', tool_input: { file_path: join(dir, 'probity.config.mjs'), content } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: the host's hook deadline had already passed before Probity could run in /)
  assert.doesNotMatch(res.reason, /-?\d+(\.\d+)? seconds?/)
})

test('timeoutReason never gives zero or negative seconds (#289)', async () => {
  const { timeoutReason } = await import('./probity-claude.mjs')
  assert.match(timeoutReason(['/t'], 2, false, false), /took longer than 2 seconds in \/t, and Claude Code lets/)
  assert.match(timeoutReason(['/t'], 1, true, false), /took longer than 1 second in \/t, and the host lets/)
  for (const [seconds, fromHost] of [[30, false], [0, true]]) {
    const reason = timeoutReason(['/t'], seconds, fromHost, true)
    assert.match(reason, /deadline had already passed before Probity could run in \/t/, `${seconds}`)
    assert.doesNotMatch(reason, /seconds?/)
  }
  // Probity did run: a deadline moments after the wrapper's start passed while it ran.
  for (const [seconds, fromHost] of [[0.04, true], [0, false], [-5, true], [Number.NaN, false]]) {
    const reason = timeoutReason(['/t'], seconds, fromHost, false)
    assert.match(reason, /^Probity: Probity was still running in \/t when the (host's )?hook deadline passed/, `${seconds}`)
    assert.doesNotMatch(reason, /before Probity could run|seconds?/, `${seconds}`)
  }
})

test('a SIGTERM to the wrapper stops the Probity child and what it started (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(
    t,
    "record(process.pid); record(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid); await sleep()",
  )
  const { wrapper, ended } = startWrapper(t, dir)
  assert.ok(await waitFor(() => recorded(dir).length === 2, 15_000), 'the rule never ran')
  wrapper.kill('SIGTERM')
  const [, signal] = await ended()
  assert.equal(signal, 'SIGTERM')
  await assertGone(recorded(dir))
})

// Issue #289, follow-up: a rule that writes to stdout leaves output the
// host can't parse, so a deny printed after it was let through.
const NOISY_DENY = (reason) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Probity: ${reason}` } })

test('a rule that logs to stdout before denying still blocks: the deny alone on stdout, the log on stderr (#289)', (t) => {
  const dir = ruleProject(t, "console.log('debug line from a rule'); return { kind: 'violation', reason: 'noisy' }")
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, NOISY_DENY('noisy'))
  assert.match(res.stderr, /debug line from a rule/)
})

test('noise with no line break right before the deny still blocks (#289)', (t) => {
  const dir = ruleProject(t, "writeSync(1, 'partial line, no break'); return { kind: 'violation', reason: 'glued' }")
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, NOISY_DENY('glued'))
  assert.match(res.stderr, /partial line, no break/)
})

test('noise after the deny, or on both sides of it, still reads as the deny (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  const deny = NOISY_DENY('after')
  assert.deepEqual(hookVerdict(`${deny}trailing text`), { stdout: deny, noise: 'trailing text' })
  assert.deepEqual(hookVerdict(`before\n${deny}\nafter`), { stdout: deny, noise: 'before\n\nafter' })
})

test('a noisy deny in a second tree blocks even when the first tree allows (#289)', { skip: !POSIX }, (t) => {
  const noisy = "export default { rules: [function noisy() { console.log('sibling noise'); return { kind: 'violation', reason: 'sibling denies' } }] }\n"
  const { project, sibling } = siblingLayout(t, { siblingConfig: noisy })
  writeFileSync(join(project, 'probity.config.ts'), ALLOW_ALL_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const res = runHook(project, { payload: { tool_input: { command: `sed -i s/a/b/ ${join(sibling, 'src/A.kt')}` } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, NOISY_DENY('sibling denies'))
})

test('a noisy deny with exit 1 is a deny (#289)', (t) => {
  const deny = NOISY_DENY('then exit 1')
  const dir = ruleProject(t, `writeSync(1, 'noise\\n' + ${JSON.stringify(deny)} + '\\nmore noise'); process.exit(1)`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, deny)
})

test('noise with no response in it, exit 0, is forwarded as before (#289)', (t) => {
  const dir = ruleProject(t, "console.log('only noise'); return { kind: 'pass' }")
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, 'only noise\n')
})

test('a brace-heavy fragment that is not JSON does not hide the deny after it (#289)', (t) => {
  const dir = ruleProject(t, "console.log('{ { \"a\": [1, } {{ } \"x'); return { kind: 'violation', reason: 'after braces' }")
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, NOISY_DENY('after braces'))
})

test('hookVerdict leaves a clean response and an empty allow byte for byte (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  for (const stdout of ['', '\n', NOISY_DENY('clean'), `${NOISY_DENY('clean')}\n`, '{"hookSpecificOutput":{"hookEventName":"PreToolUse"},"extra":1}']) {
    assert.deepEqual(hookVerdict(stdout), { stdout, noise: '' }, JSON.stringify(stdout))
  }
  assert.deepEqual(hookVerdict('only noise\n'), { stdout: 'only noise\n', noise: '' })
})

test('hookVerdict never lets noise turn a deny into an allow (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  const deny = NOISY_DENY('real')
  const fakeAllow = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } })
  assert.equal(hookVerdict(`${deny}\n${fakeAllow}`).stdout, deny)
  assert.equal(hookVerdict(`${fakeAllow}\n${deny}`).stdout, deny)
  assert.equal(hookVerdict(`log {"hookSpecificOutput": not json\n${deny}`).stdout, deny)
  // Only a deny is read out of noise: any other response stays in it, unread.
  for (const noisy of [`log\n${fakeAllow}`, `${fakeAllow} trailing`]) assert.deepEqual(hookVerdict(noisy), { stdout: noisy, noise: '' })
  // A response that parses as a whole is never re-read.
  const parsed = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: `quoted ${fakeAllow}` } })
  assert.equal(hookVerdict(parsed).stdout, parsed)
})

// Issue #289, follow-up 2: a child that answered and exited, while a
// process it started still holds its stdout, used to be waited on until
// the deadline, and its verdict thrown away.
const HOLDER = "record(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] }).pid)"
// The rule notes when it answered, so the wrapper's wait after that is
// timed without the start-up before it, which a busy machine stretches (#308).
const ANSWERED = "appendFileSync(join(ROOT, 'answered'), String(Date.now()))"
const sinceAnswer = (dir, res) => res.ended - Number(readFileSync(join(dir, 'answered'), 'utf8'))

test('a deny from a child that exited stands though a grandchild holds its stdout, and the grandchild is stopped (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, `${HOLDER}; ${ANSWERED}; return { kind: 'violation', reason: 'answered, then exited' }`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, NOISY_DENY('answered, then exited'))
  assert.ok(sinceAnswer(dir, res) < 5000, `took ${sinceAnswer(dir, res)} ms after the answer`)
  assert.equal(recorded(dir).length, 1)
  await assertGone(recorded(dir))
})

test('an allow from a child that exited stands though a grandchild holds its stdout, and the grandchild is stopped (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, `${HOLDER}; ${ANSWERED}; return { kind: 'pass' }`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(sinceAnswer(dir, res) < 5000, `took ${sinceAnswer(dir, res)} ms after the answer`)
  assert.equal(recorded(dir).length, 1)
  await assertGone(recorded(dir))
})

test('a child killed by a signal while a grandchild holds its stdout has no usable answer (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, `${HOLDER}; ${ANSWERED}; process.kill(process.pid, 'SIGKILL')`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /killed by SIGKILL/)
  assert.ok(sinceAnswer(dir, res) < 5000, `took ${sinceAnswer(dir, res)} ms after the child died`)
  await assertGone(recorded(dir))
})

// Issue #289, follow-up 2: the wrapper ending before main() finishes
// (an unsettled top-level await exits 13, a throw from a callback exits
// 1) or hanging outside the runs skipped every rule.
function runEntry(body, env = hookEnv()) {
  const script = `import { runAsHook } from ${JSON.stringify(pathToFileURL(WRAPPER).href)}\nawait runAsHook(async () => { ${body} })\n`
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
}

test('an edit whose config never finishes loading is denied, not let through on exit 13 (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const config = join(dir, 'probity.config.mjs')
  const res = runHook(dir, { payload: { tool_name: 'Write', tool_input: { file_path: config, content: 'await new Promise(() => {})\nexport default { rules: [] }\n' } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: probity-claude failed before any rule judged this call/)
  assert.match(res.reason, /status 13/)
  assert.deepEqual(checkCopies(dir), [])
})

/** The config check's scratch copies left in `dir`. */
const checkCopies = (dir) => readdirSync(dir).filter((name) => name.startsWith('.probity-config-check-'))

test('an edit whose config keeps loading forever is denied by the backstop after the deadline (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const config = join(dir, 'probity.config.mjs')
  const content = 'setInterval(() => {}, 1000)\nawait new Promise(() => {})\nexport default { rules: [] }\n'
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }), payload: { tool_name: 'Write', tool_input: { file_path: config, content } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: Probity took longer than 2 seconds/)
  assert.ok(res.ms < 10_000, `took ${res.ms} ms`)
  assert.deepEqual(checkCopies(dir), [])
})

// Issue #289, second review: a signal listener for the check made a
// config that loops synchronously deaf to SIGTERM. The check installs
// none; a copy a signalled wrapper leaves is removed by the next check.
for (const [shape, content] of [
  ['keeps loading asynchronously', 'setInterval(() => {}, 1000)\nawait new Promise(() => {})\nexport default { rules: [] }\n'],
  ['loops synchronously', 'while (true) {}\n'],
]) {
  test(`a SIGTERM ends a wrapper whose checked config ${shape}, and the next check removes the copy it left (#289)`, { skip: !POSIX }, async (t) => {
    const dir = ruleProject(t, "return { kind: 'pass' }")
    const config = join(dir, 'probity.config.mjs')
    const wrapper = spawn(process.execPath, [WRAPPER], { cwd: dir, env: hookEnv(), stdio: ['pipe', 'ignore', 'ignore'] })
    t.after(() => wrapper.kill('SIGKILL'))
    wrapper.stdin.end(JSON.stringify({ session_id: 's', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Write', tool_input: { file_path: config, content } }))
    assert.ok(await waitFor(() => checkCopies(dir).length > 0, 15_000), 'the check never started')
    await new Promise((done) => setTimeout(done, 200))
    const exited = once(wrapper, 'exit')
    const sent = Date.now()
    wrapper.kill('SIGTERM')
    const ended = await Promise.race([exited, new Promise((done) => setTimeout(() => done(null), 3000))])
    assert.ok(ended, `still running ${Date.now() - sent} ms after SIGTERM`)
    assert.equal(ended[1], 'SIGTERM')
    assert.deepEqual(checkCopies(dir), [`.probity-config-check-${wrapper.pid}.mjs`])
    const next = runHook(dir, { payload: { tool_name: 'Write', tool_input: { file_path: config, content: 'export default { rules: [] }\n' } } })
    assert.equal(next.status, 0, next.stderr)
    assert.deepEqual(checkCopies(dir), [])
  })
}

test('the stale-copy sweep leaves a live process\'s copy and files with similar names alone (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const config = join(dir, 'probity.config.mjs')
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  const kept = [
    `.probity-config-check-${process.pid}.mjs`,
    // Pid 1 runs as another user: signalling it is refused, which is not "gone".
    '.probity-config-check-1.mjs',
    `.probity-config-check-${dead}.mjs.bak`,
    `.probity-config-check-${dead}-1.mjs`,
    `.probity-config-check-x${dead}.mjs`,
    `.probity-config-check-0x${dead.toString(16)}.mjs`,
    `.probity-config-check-${dead}.ts`,
    '.probity-config-check-.mjs',
    `probity-config-check-${dead}.mjs`,
    // The extension is matched literally, and only a pid as a wrapper writes it counts.
    `.probity-config-check-${dead}xmjs`,
    `.probity-config-check-0${dead}.mjs`,
    '.probity-config-check-99999999999999999999.mjs',
  ]
  for (const name of [...kept, `.probity-config-check-${dead}.mjs`]) writeFileSync(join(dir, name), 'user file\n')
  const res = runHook(dir, { payload: { tool_name: 'Write', tool_input: { file_path: config, content: 'export default { rules: [] }\n' } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('probity-config-check')).sort(), kept.sort())
  for (const name of kept) assert.equal(readFileSync(join(dir, name), 'utf8'), 'user file\n', name)
})

// Issue #289, third review: one entry the sweep could not remove made
// every later check of an edit to the config unable to run.
test('an entry the stale-copy sweep cannot remove is left in place, and the check still denies a broken edit (#289)', (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const config = join(dir, 'probity.config.mjs')
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  const name = `.probity-config-check-${dead}.mjs`
  const stuck = join(dir, name)
  mkdirSync(stuck)
  writeFileSync(join(stuck, 'user file'), 'kept\n')
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = runHook(dir, { payload: { tool_name: 'Write', tool_input: { file_path: config, content: 'syntax error (\n' } } })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    assert.match(res.reason ?? '', /unable to load/, res.stderr)
    assert.equal(readFileSync(join(stuck, 'user file'), 'utf8'), 'kept\n')
    assert.deepEqual(checkCopies(dir), [name])
  }
})

const PROBITY_ROOT = join(HERE, '..', 'node_modules', '@nizos', 'probity')

test('the config check never overwrites a file named like its copy, and that is a check that cannot run (#289)', async (t) => {
  const { configLoadError } = await import('./probity-claude.mjs')
  const dir = realpathSync(tempDir(t))
  const config = join(dir, 'probity.config.mjs')
  writeFileSync(config, 'export default { rules: [] }\n')
  const clash = join(dir, `.probity-config-check-${process.pid}.mjs`)
  writeFileSync(clash, 'user file\n')
  await assert.rejects(configLoadError(PROBITY_ROOT, config, 'export default { rules: [] }\n'), { code: 'EEXIST' })
  assert.equal(readFileSync(clash, 'utf8'), 'user file\n')
  // A directory of that name is left alone too, by this check and the next.
  rmSync(clash)
  mkdirSync(clash)
  await assert.rejects(configLoadError(PROBITY_ROOT, config, 'export default { rules: [] }\n'), { code: 'EEXIST' })
  assert.equal(await configLoadError(PROBITY_ROOT, config), null)
  assert.ok(statSync(clash).isDirectory())
})

test('a scratch write the directory refuses is a check that cannot run, and leaves nothing behind (#289)', { skip: !POSIX || process.getuid?.() === 0 }, async (t) => {
  const { configLoadError } = await import('./probity-claude.mjs')
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const config = join(dir, 'probity.config.mjs')
  const listeners = Object.fromEntries(['SIGTERM', 'SIGINT', 'SIGHUP', 'exit'].map((name) => [name, process.listenerCount(name)]))
  chmodSync(dir, 0o555)
  try {
    await assert.rejects(configLoadError(PROBITY_ROOT, config, 'export default { rules: [] }\n'), { code: 'EACCES' })
    assert.deepEqual(Object.fromEntries(Object.keys(listeners).map((name) => [name, process.listenerCount(name)])), listeners)
    assert.deepEqual(checkCopies(dir), [])
    // Through the wrapper, the edit goes on to Probity, as for any check that cannot run.
    const res = runHook(dir, { payload: { tool_name: 'Write', tool_input: { file_path: config, content: 'syntax error (\n' } } })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    assert.match(res.stderr, /cannot check the edit to .*EACCES/)
    assert.equal(res.stdout, '')
    assert.deepEqual(checkCopies(dir), [])
  } finally {
    chmodSync(dir, 0o755)
  }
  // The next check, with the directory writable, runs and leaves no copy.
  assert.equal(await configLoadError(PROBITY_ROOT, config, 'export default { rules: [] }\n'), null)
  assert.deepEqual(checkCopies(dir), [])
})

test('a throw from an event callback, an unhandled rejection and an unsettled await each end as a deny (#289)', () => {
  const cases = {
    'status 1': "setTimeout(() => { throw new Error('thrown from a callback') }, 10); await new Promise(() => setInterval(() => {}, 1000))",
    'status 1 ': "setTimeout(() => { Promise.reject(new Error('rejected outside the chain')) }, 10); await new Promise(() => setInterval(() => {}, 1000))",
    'status 13': 'await new Promise(() => {})',
  }
  for (const [status, body] of Object.entries(cases)) {
    const res = runEntry(body)
    assert.equal(res.status, 0, `${body}: ${res.stderr}`)
    assert.match(reasonOf(res.stdout) ?? '', new RegExp(`^Probity: probity-claude failed.*${status.trim()}`), body)
  }
})

test('the deliberate exits keep their status and output (#289)', (t) => {
  // No @nizos/probity to be found: exit 2 with the reason on stderr.
  const bare = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-bare-')))
  t.after(() => rmSync(bare, { recursive: true, force: true }))
  const missing = runHook(bare)
  assert.equal(missing.status, 2)
  assert.equal(missing.stdout, '')
  assert.match(missing.stderr, /cannot find @nizos\/probity/)
  // An edit to a config that already fails to load: exit 0, no output.
  const { config, dir } = configProject(t, BROKEN_CONFIG)
  const broken = runHook(dir, { payload: editConfig(config, 'function ran()', 'function ran2()') })
  assert.equal(broken.status, 0, broken.stderr)
  assert.equal(broken.stdout, '')
  assert.match(broken.stderr, /fails to load; not blocking this edit/)
})

test('runAsHook leaves no exit listener behind once the entry finishes (#289)', async () => {
  const { runAsHook } = await import('./probity-claude.mjs')
  const before = process.listenerCount('exit')
  await runAsHook(async () => {})
  assert.equal(process.listenerCount('exit'), before)
})

// Issue #289, review: reading noisy stdout must stay linear, or a long
// enough log holds the wrapper past the host's timeout.
const UNCLOSED = '{"hookSpecificOutput":['.repeat(20_000)

test('hookVerdict reads hundreds of KiB of unclosed response starts quickly, on one line or many (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  const deny = NOISY_DENY('after the starts')
  for (const noise of [UNCLOSED, UNCLOSED.replaceAll('[', '[\n'), '{"hookSpecificOutput":'.repeat(20_000)]) {
    const started = performance.now()
    assert.deepEqual(hookVerdict(noise), { stdout: noise, noise: '' })
    assert.equal(hookVerdict(`${noise}${deny}`).stdout, deny)
    assert.equal(hookVerdict(`${noise}\n${deny}`).stdout, deny)
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`)
  }
})

test('the wrapper reads hundreds of KiB of unclosed response starts within 3 s of the rule\'s answer (#289)', (t) => {
  // Timed from the rule's answer, with no short deadline that a slow start could reach first (#308).
  const dir = ruleProject(t, `await new Promise((done) => process.stdout.write(${JSON.stringify(UNCLOSED)}, done)); ${ANSWERED}; return { kind: 'pass' }`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, UNCLOSED)
  assert.ok(sinceAnswer(dir, res) < 3000, `took ${sinceAnswer(dir, res)} ms after the answer`)
})

// Issue #289, review: a signal to the wrapper while a tree is already
// being stopped (at the deadline or after a drain) re-raised at once and
// left the processes running; so did a second signal.
const STUBBORN = "process.on('SIGTERM', () => {}); record(process.pid); await sleep()"

/** Starts the wrapper, sends it `signals` at the given times after the rule ran, and waits for it to end. */
async function signalWrapper(t, dir, env, signals) {
  const { wrapper, ended } = startWrapper(t, dir, { env })
  const started = Date.now()
  assert.ok(await waitFor(() => recorded(dir).length > 0, 15_000), 'the rule never ran')
  for (const [at, signal] of signals) {
    await new Promise((done) => setTimeout(done, Math.max(0, started + at - Date.now())))
    wrapper.kill(signal)
  }
  return ended()
}

test('a SIGTERM just after the deadline still stops a child that ignores SIGTERM (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, STUBBORN)
  // The deadline counts from the wrapper's start, about when the rule records.
  await signalWrapper(t, dir, hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }), [[2300, 'SIGTERM']])
  assert.equal(recorded(dir).length, 1, slowStart(`${recorded(dir).length} pids recorded`))
  await assertGone(recorded(dir))
})

test('two SIGTERMs 50 ms apart still stop a child that ignores SIGTERM (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, STUBBORN)
  await signalWrapper(t, dir, hookEnv(), [[300, 'SIGTERM'], [350, 'SIGTERM']])
  assert.equal(recorded(dir).length, 1)
  await assertGone(recorded(dir))
})

/** Starts the wrapper and, once the rule recorded a pid, sends `signals`, each `[ms after the previous one, signal]`. */
async function signalAfterRule(t, dir, signals) {
  const { wrapper, ended } = startWrapper(t, dir, { stdout: 'pipe' })
  let stdout = ''
  wrapper.stdout.on('data', (chunk) => (stdout += chunk))
  assert.ok(await waitFor(() => recorded(dir).length > 0, 15_000), 'the rule never ran')
  for (const [after, signal] of signals) {
    await new Promise((done) => setTimeout(done, after))
    wrapper.kill(signal)
  }
  const [code, signal] = await ended()
  return { code, signal, stdout }
}

// Issue #289, second review: the signal path's grace period and its
// listeners after the runs ended were untested (mutations N16, N10).
test('a SIGTERM gives the child the grace period to stop a judge it started in a group of its own (#289)', { skip: !POSIX }, async (t) => {
  // As a kiro-cli judge is started: the child kills the judge's group 100 ms after SIGTERM, well under the
  // 500 ms grace period. Its handler is in place before the pid is recorded, which the test waits for (#308).
  const dir = ruleProject(
    t,
    "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true }); process.on('SIGTERM', () => setTimeout(() => { process.kill(-g.pid, 'SIGKILL'); process.exit(143) }, 100)); record(g.pid); await sleep()",
  )
  const { signal } = await signalAfterRule(t, dir, [[300, 'SIGTERM']])
  assert.equal(signal, 'SIGTERM')
  await assertGone(recorded(dir))
})

test('a second SIGTERM after the child died cannot cut short the stop of what is left in its group (#289)', { skip: !POSIX }, async (t) => {
  // The child dies on SIGTERM; a process it started ignores SIGTERM and holds no pipe. That process writes `ready` once
  // its handler is in place, and only then is its pid recorded, so the signals come after it (#308).
  const started = "process.on('SIGTERM', () => {}); require('fs').writeFileSync(require('path').join(process.argv[1], 'ready'), ''); setInterval(() => {}, 1000)"
  const dir = ruleProject(t, `const g = spawn(process.execPath, ['-e', ${JSON.stringify(started)}, ROOT], { stdio: 'ignore' }); while (!existsSync(join(ROOT, 'ready'))) await new Promise((done) => setTimeout(done, 10)); record(g.pid); await sleep()`)
  const { signal } = await signalAfterRule(t, dir, [[300, 'SIGTERM'], [200, 'SIGTERM']])
  assert.equal(signal, 'SIGTERM')
  await assertGone(recorded(dir))
})

test('a SIGINT to the wrapper reaches the child as SIGINT (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(
    t,
    "for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => { appendFileSync(join(ROOT, 'got'), name); process.exit(1) }); record(process.pid); await sleep()",
  )
  const { signal } = await signalAfterRule(t, dir, [[300, 'SIGINT']])
  assert.equal(signal, 'SIGINT')
  assert.equal(readFileSync(join(dir, 'got'), 'utf8'), 'SIGINT')
})

test('a wrapper ended by a forwarded signal prints nothing to stdout (#289)', { skip: !POSIX }, async (t) => {
  // The child dies on the SIGTERM forwarded to it: no deny may blame Probity for the host's signal.
  const dir = ruleProject(t, 'record(process.pid); await sleep()')
  const { signal, stdout } = await signalAfterRule(t, dir, [[300, 'SIGTERM']])
  assert.equal(signal, 'SIGTERM')
  assert.equal(stdout, '')
  await assertGone(recorded(dir))
})

// Issue #289, review: conditions of the stop and the deadline that no
// test pinned (the reviewer's surviving mutations M8, M9, M15, M16, M17,
// M26 and M27).
test('a deadline that falls inside the drain keeps the exited child\'s verdict (#289)', { skip: !POSIX }, async (t) => {
  // The child answers 400 ms before the deadline, while a grandchild holds its pipe.
  const dir = ruleProject(
    t,
    `${HOLDER}; await new Promise((done) => setTimeout(done, Number(process.env.PROBITY_HOOK_DEADLINE_MS) - Date.now() - 400)); return { kind: 'violation', reason: 'answered just before the deadline' }`,
  )
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }) })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.reason, 'Probity: answered just before the deadline', slowStart(res.reason))
  await assertGone(recorded(dir))
})

test('a child that outlives SIGTERM at the deadline is killed after the grace period (#289)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, STUBBORN)
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }) })
  assert.match(res.reason ?? '', /took longer than 2 seconds/, slowStart(res.reason))
  assert.equal(recorded(dir).length, 1, slowStart(`${recorded(dir).length} pids recorded`))
  await assertGone(recorded(dir))
})

test('a pipe holder outside the child\'s process group does not keep the wrapper waiting past the deadline (#289)', { skip: !POSIX }, (t) => {
  const dir = ruleProject(
    t,
    "record(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).pid); await sleep()",
  )
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }) })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /took longer than 2 seconds/)
  assert.ok(res.ms < 8000, `took ${res.ms} ms`)
})

test('a deny in time from one tree beats a timeout in another (#289)', { skip: !POSIX }, (t) => {
  const hang = "export default { rules: [async function hang() { await new Promise(() => setInterval(() => {}, 1000)) }] }\n"
  const { project, sibling } = siblingLayout(t, { siblingConfig: hang })
  writeFileSync(join(project, 'probity.config.ts'), "export default { rules: [function deny() { return { kind: 'violation', reason: 'denied in time' } }] }\n")
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const res = runHook(project, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }), payload: { tool_input: { command: `sed -i s/a/b/ ${join(sibling, 'src/A.kt')}` } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.reason, 'Probity: denied in time', slowStart(res.reason))
})

/**
 * Starts `script` as {@link startProbity} starts a Probity child, waits
 * for the `ready` file it writes once its SIGTERM handler is in place, and
 * only then gives the runs a deadline 50 ms out. The stop at the deadline
 * is timed from there, whatever start-up took on a busy machine: with the
 * wrapper's 2-second deadline, counted from the wrapper's start, the
 * signal could come before the handler was in place (#308).
 */
async function stopAtDeadlineOnceReady(t, script) {
  const { startProbity, runUntil } = await import('./probity-claude-runs.mjs')
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-grace-')))
  const bin = join(dir, 'child.cjs')
  writeFileSync(bin, script)
  const handle = startProbity(bin, [dir], dir, hookEnv(), '')
  t.after(() => {
    try {
      process.kill(-handle.child.pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
    rmSync(dir, { recursive: true, force: true })
  })
  assert.ok(await waitFor(() => existsSync(join(dir, 'ready')), 15_000), 'the SIGTERM handler was never put in place')
  const [run] = await runUntil([handle], Date.now() + 50)
  return { dir, run }
}

// Each clean-up takes 100 ms, well under the 1-second grace period at the deadline.
const CLEAN_UP = "setTimeout(() => { require('fs').appendFileSync(require('path').join(dir, 'stopped'), 'yes'); process.exit(0) }, 100)"

test('a child gets the grace period after SIGTERM to stop what it started (#289)', { skip: !POSIX }, async (t) => {
  const { dir, run } = await stopAtDeadlineOnceReady(
    t,
    `const dir = process.argv[2]; process.on('SIGTERM', () => ${CLEAN_UP}); require('fs').writeFileSync(require('path').join(dir, 'ready'), ''); setInterval(() => {}, 1000)`,
  )
  assert.equal(run.timedOut, true)
  assert.ok(existsSync(join(dir, 'stopped')), 'the child was killed before it could clean up')
})

test('what a child started gets the grace period too, after the child itself is gone (#289)', { skip: !POSIX }, async (t) => {
  // The child dies on SIGTERM at once; the process it started takes 100 ms to finish.
  const started = `const dir = process.argv[1]; process.on('SIGTERM', () => ${CLEAN_UP}); require('fs').writeFileSync(require('path').join(dir, 'ready'), ''); setInterval(() => {}, 1000)`
  const { dir, run } = await stopAtDeadlineOnceReady(
    t,
    `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(started)}, process.argv[2]], { stdio: 'ignore' }); setInterval(() => {}, 1000)`,
  )
  assert.equal(run.timedOut, true)
  assert.ok(existsSync(join(dir, 'stopped')), 'the process Probity started was killed before it could clean up')
})

test('a pipe holder that needs a moment to stop after the drain gets the grace period (#289)', { skip: !POSIX }, async (t) => {
  // The child allows and exits once the process it started, which holds its stdout and takes 100 ms to finish on SIGTERM, has its handler in place (#308).
  const holder = "const dir = process.argv[1]; process.on('SIGTERM', () => setTimeout(() => { require('fs').appendFileSync(require('path').join(dir, 'stopped'), 'yes'); process.exit(0) }, 100)); require('fs').writeFileSync(require('path').join(dir, 'ready'), ''); setInterval(() => {}, 1000)"
  const dir = ruleProject(t, `record(spawn(process.execPath, ['-e', ${JSON.stringify(holder)}, ROOT], { stdio: ['ignore', 'inherit', 'inherit'] }).pid); while (!existsSync(join(ROOT, 'ready'))) await new Promise((done) => setTimeout(done, 10)); return { kind: 'pass' }`)
  const res = runHook(dir)
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(await waitFor(() => existsSync(join(dir, 'stopped')), 1000), 'the pipe holder was killed before it could finish')
  await assertGone(recorded(dir))
})

test('a deny split across lines is not read out of noise (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  const split = NOISY_DENY('split').replace('{"hookSpecificOutput":{', '{"hookSpecificOutput":{\n')
  for (const noisy of [`noise\n${split}`, `noise ${split}\ntail`]) assert.deepEqual(hookVerdict(noisy), { stdout: noisy, noise: '' })
})

test('of two denies in noise, the last one wins (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  const first = NOISY_DENY('first')
  const last = NOISY_DENY('last')
  assert.deepEqual(hookVerdict(`log ${first} more\n${last} tail`), { stdout: last, noise: `log ${first} more\n tail` })
})

test('a deny whose reason has an escaped quote before a brace is still read out of noise (#289)', async () => {
  const { hookVerdict } = await import('./probity-claude.mjs')
  // One escaped quote: in pairs, misreading them cancels out.
  const deny = NOISY_DENY('a lone " then } brace')
  assert.equal(hookVerdict(`noise\n${deny}`).stdout, deny)
})

test('a signal also stops what a tree that already answered left in its process group (#289)', { skip: !POSIX }, async (t) => {
  // The project tree allows at once but leaves a process in its group;
  // the sibling tree is still running when the wrapper is signalled.
  const leaves = `import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
export default { rules: [function leaves() {
  const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  appendFileSync(${JSON.stringify('PIDS')}, g.pid + '\\n')
  return { kind: 'pass' }
}] }
`
  const hangs = `import { appendFileSync } from 'node:fs'
export default { rules: [async function hangs() {
  appendFileSync(${JSON.stringify('PIDS')}, process.pid + '\\n')
  await new Promise(() => setInterval(() => {}, 1000))
}] }
`
  const { project, sibling } = siblingLayout(t, { siblingConfig: 'export default {}\n' })
  const pids = join(project, 'pids')
  t.after(() => {
    for (const pid of recorded(project).filter(alive)) process.kill(pid, 'SIGKILL')
  })
  writeFileSync(join(project, 'probity.config.mjs'), leaves.replace('"PIDS"', JSON.stringify(pids)))
  rmSync(join(project, 'probity.config.ts'))
  rmSync(join(sibling, 'probity.config.ts'))
  writeFileSync(join(sibling, 'probity.config.mjs'), hangs.replace('"PIDS"', JSON.stringify(pids)))
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const { wrapper, ended } = startWrapper(t, project, { command: `sed -i s/a/b/ ${join(sibling, 'src/A.kt')}` })
  assert.ok(await waitFor(() => recorded(project).length === 2, 15_000), 'the rules never ran')
  // Let the project tree finish and close its pipes.
  await new Promise((done) => setTimeout(done, 500))
  wrapper.kill('SIGTERM')
  await ended()
  await assertGone(recorded(project))
})

test('a deny printed by a child that then hangs is reported as a timeout (#289)', { skip: !POSIX }, (t) => {
  const deny = NOISY_DENY('printed, then hung')
  const dir = ruleProject(t, `await new Promise((done) => process.stdout.write(${JSON.stringify(deny)}, done)); record(process.pid); await sleep()`)
  const res = runHook(dir, { env: hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '2' }) })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.match(res.reason ?? '', /^Probity: Probity took longer than 2 seconds/)
})

// Issue #267: the wrapper writes one decision line per hook call, from
// a private --debug file, through a child it does not wait for.

/** A temp decision log and temp dir for a wrapper run, and the run's environment with them. */
function logSetup(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-log-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const scratch = join(base, 'tmp')
  mkdirSync(scratch)
  const log = join(base, 'decisions.jsonl')
  return { base, log, scratch, env: (extra = {}) => hookEnv({ PROBITY_DECISION_LOG: log, TMPDIR: scratch, ...extra }) }
}

const hookId = () => randomBytes(8).toString('hex')
const fileLines = (file) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []

/** The lines in `file` with `id`, once there are `count`; fails after a hard deadline. */
async function linesWith(file, id, count = 1) {
  const found = () => fileLines(file).filter((line) => line.id === id)
  assert.ok(await waitFor(() => found().length >= count, 15_000), `no line ${id} in ${file}: ${existsSync(file) ? readFileSync(file, 'utf8') : 'no file'}`)
  return found()
}

/** A rule that denies and says whether Probity was given --debug. */
const ARGV_RULE = "return { kind: 'violation', reason: 'debug=' + process.argv.includes('--debug') }"

test('a hook that runs from inside a linked worktree names that worktree on its decision line, as under Kiro (#344)', async (t) => {
  const { sibling } = siblingLayout(t, { siblingConfig: null })
  symlinkSync(join(HERE, '..', 'node_modules'), join(sibling, 'node_modules'), 'dir')
  writeFileSync(join(sibling, 'probity.config.mjs'), ruleConfig(ARGV_RULE))
  const { log, env } = logSetup(t)
  const id = hookId()
  assert.equal(runHook(sibling, { env: env({ PROBITY_HOOK_ID: id }) }).status, 0)
  const [line] = await linesWith(log, id)
  assert.equal(line.tree, 'project-wt')
})

test('a submodule under worktrees/ is not taken for a linked worktree on the decision line (#344)', async (t) => {
  const dir = ruleProject(t, ARGV_RULE)
  const { base, log, env } = logSetup(t)
  const gitdir = join(base, 'modules', 'worktrees', 'lib')
  mkdirSync(dirname(gitdir), { recursive: true })
  execFileSync('git', ['init', '-q', `--separate-git-dir=${gitdir}`, dir], { stdio: 'ignore' })
  const id = hookId()
  assert.equal(runHook(dir, { env: env({ PROBITY_HOOK_ID: id }) }).status, 0)
  const [line] = await linesWith(log, id)
  assert.equal(line.tree, 'main')
})

test('one decision line per call, from a private --debug file that is gone afterwards (#267)', async (t) => {
  const dir = ruleProject(t, ARGV_RULE)
  const { log, scratch, env } = logSetup(t)
  const ids = [hookId(), hookId()]
  for (const id of ids) {
    const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id }) })
    assert.equal(res.status, 0, res.error?.message ?? res.stderr)
    assert.equal(res.reason, 'Probity: debug=true')
  }
  for (const id of ids) {
    const [line, ...more] = await linesWith(log, id)
    assert.deepEqual(more, [])
    assert.deepEqual(
      [line.v, line.harness, line.session, line.tree, line.tool, line.decision, line.by, line.class],
      [1, 'claude-code', 's', 'main', 'Bash', 'deny', 'probe', 'policy'],
    )
    assert.deepEqual(line.rules.map((rule) => [rule.rule, rule.kind]), [['probe', 'violation']])
    assert.ok(Number.isInteger(line.ms) && line.ms > 0)
    assert.equal('reason' in line, false)
  }
  assert.deepEqual(readdirSync(scratch).filter((name) => name.startsWith('probity-claude')), [], 'no private --debug directory is left')
  const ids2 = fileLines(log).map((line) => line.id)
  assert.equal(ids2.length, new Set(ids2).size)
})

test('the line names the file relative to its tree, never the content (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id }), payload: { tool_name: 'Write', tool_input: { file_path: join(dir, 'src', 'A.kt'), content: 'CANARY-CONTENT' } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  const [line] = await linesWith(log, id)
  assert.deepEqual([line.tool, line.file, line.decision], ['Write', join('src', 'A.kt'), 'allow'])
  assert.ok(!readFileSync(log, 'utf8').includes('CANARY'))
})

test('a user --debug log gets the full entry, and so does PROBITY_DEBUG, the flag winning (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const flagged = runHook(dir, { env: env({ PROBITY_HOOK_ID: id, PROBITY_DEBUG: 'from-env.jsonl' }), args: ['--debug', 'from-flag.jsonl'] })
  assert.equal(flagged.reason, 'Probity: judged')
  const [entry] = fileLines(join(dir, 'from-flag.jsonl'))
  assert.equal(entry.request.tool_input.command, 'ls')
  assert.equal(entry.trace[0].rule, 'probe')
  assert.equal(existsSync(join(dir, 'from-env.jsonl')), false)
  await linesWith(log, id)
  // With the decision log off, PROBITY_DEBUG alone still gets the entry.
  const viaEnv = runHook(dir, { env: hookEnv({ PROBITY_DECISION_LOG: 'off', PROBITY_DEBUG: join(dir, 'from-env.jsonl') }) })
  assert.equal(viaEnv.reason, 'Probity: judged')
  assert.equal(fileLines(join(dir, 'from-env.jsonl')).length, 1)
})

test('two --debug flags: the first is the user log, none is left for Probity, and the line is written (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id }), args: ['--debug', 'a.jsonl', '--debug', 'b.jsonl'] })
  assert.equal(res.reason, 'Probity: judged')
  assert.equal(fileLines(join(dir, 'a.jsonl')).length, 1)
  assert.equal(existsSync(join(dir, 'b.jsonl')), false)
  const [line] = await linesWith(log, id)
  assert.deepEqual(line.missing, undefined)
  assert.equal(line.by, 'probe')
})

test('an existing 0644 debug log still gets its entry; a symlink or a FIFO there is refused without delaying the verdict (#267)', { skip: !POSIX }, (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const open = join(dir, 'open.jsonl')
  writeFileSync(open, '')
  chmodSync(open, 0o644)
  assert.equal(runHook(dir, { args: ['--debug', open] }).reason, 'Probity: judged')
  assert.equal(fileLines(open).length, 1)
  const target = join(dir, 'target.jsonl')
  writeFileSync(target, '')
  symlinkSync(target, join(dir, 'link.jsonl'))
  const linked = runHook(dir, { args: ['--debug', 'link.jsonl'] })
  assert.equal(linked.reason, 'Probity: judged')
  assert.equal(readFileSync(target, 'utf8'), '')
  assert.match(linked.stderr, /^probity-claude: the debug log .*link\.jsonl was not written: open failed: ELOOP\n$/)
  execFileSync('mkfifo', [join(dir, 'fifo.jsonl')])
  // A reader on the FIFO lets the open succeed, so the type check is what refuses it.
  const reader = spawn('cat', [join(dir, 'fifo.jsonl')], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => reader.kill('SIGKILL'))
  const read = []
  reader.stdout.on('data', (chunk) => read.push(chunk))
  const fifo = runHook(dir, { args: ['--debug', 'fifo.jsonl'] })
  assert.equal(fifo.reason, 'Probity: judged')
  assert.ok(fifo.ms < 10_000, `took ${fifo.ms} ms`)
  assert.match(fifo.stderr, /fifo\.jsonl was not written: (not a regular file|open failed: ENXIO)\n$/)
  assert.equal(Buffer.concat(read).length, 0, 'nothing was written into the FIFO')
})

test('the hook never finds the log or appends itself: only the writer does (#267)', () => {
  // Those calls are not bounded in time, and the agent controls the .git they read.
  const source = readFileSync(WRAPPER, 'utf8')
  for (const name of ['decisionLogTarget', 'repositoryKey', 'appendLine', 'appendDecisionLine', 'defaultLogDirectory']) {
    assert.equal(source.includes(name), false, `probity-claude.mjs names ${name}`)
  }
})

test('with the log off and no debug log, Probity gets no --debug, and the suite never reaches the default location (#267)', async (t) => {
  // hookEnv() is this suite's environment: the top of the file turns the log off.
  const dir = ruleProject(t, ARGV_RULE)
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-home-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = hookEnv({ HOME: home })
  delete env.XDG_STATE_HOME
  const res = runHook(dir, { env })
  assert.equal(res.reason, 'Probity: debug=false')
  assert.deepEqual(readdirSync(home), [])
})

test('with no setting, the line lands in the per-user state directory under HOME (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-home-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = hookEnv({ HOME: home, PROBITY_HOOK_ID: hookId() })
  delete env.PROBITY_DECISION_LOG
  delete env.XDG_STATE_HOME
  assert.equal(runHook(dir, { env }).status, 0)
  const file = join(home, '.local', 'state', 'probity', 'decisions', repositoryKey(dir), logFileName(new Date()))
  const [line] = await linesWith(file, env.PROBITY_HOOK_ID)
  assert.equal(line.decision, 'allow')
})

test('under PROBITY_HARNESS=kiro the reason text is kept to 500 characters, and REASONS=0 removes it (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'r'.repeat(600) }")
  const { log, env } = logSetup(t)
  const kept = hookId()
  runHook(dir, { env: env({ PROBITY_HOOK_ID: kept, PROBITY_HARNESS: 'kiro' }) })
  const [line] = await linesWith(log, kept)
  assert.equal(line.harness, 'kiro')
  assert.equal(line.reason, `Probity: ${'r'.repeat(491)}`)
  assert.equal(line.reasonLen, 609)
  const none = hookId()
  runHook(dir, { env: env({ PROBITY_HOOK_ID: none, PROBITY_HARNESS: 'kiro', PROBITY_DECISION_LOG_REASONS: '0' }) })
  const [bare] = await linesWith(log, none)
  assert.equal('reason' in bare, false)
  const claude = hookId()
  runHook(dir, { env: env({ PROBITY_HOOK_ID: claude }) })
  assert.equal('reason' in (await linesWith(log, claude))[0], false)
})

// Issue #267, second review O3: the Kiro shim exports its start time as
// PROBITY_KIRO_HOOK_STARTED (`date +%s`), so a call from it is labelled
// kiro without a PROBITY_HARNESS prefix. A value that is not a time is
// not taken as the shim's, and PROBITY_HARNESS still wins.
test('a call from the Kiro shim is labelled kiro by its start-time marker, and PROBITY_HARNESS still wins (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'r'.repeat(600) }")
  const { log, env } = logSetup(t)
  const label = async (extra) => {
    const id = hookId()
    runHook(dir, { env: env({ PROBITY_HOOK_ID: id, ...extra }) })
    return (await linesWith(log, id))[0]
  }
  const shim = await label({ PROBITY_KIRO_HOOK_STARTED: '1797219455' })
  assert.deepEqual([shim.harness, shim.reason?.length], ['kiro', 500], JSON.stringify(shim))
  assert.equal((await label({ PROBITY_KIRO_HOOK_STARTED: '1797219455.123456' })).harness, 'kiro')
  for (const value of ['', 'yes', '1797219455; x', '-1']) {
    assert.equal((await label({ PROBITY_KIRO_HOOK_STARTED: value })).harness, 'claude-code', `marker ${JSON.stringify(value)}`)
  }
  assert.equal((await label({ PROBITY_KIRO_HOOK_STARTED: '1797219455', PROBITY_HARNESS: 'other' })).harness, 'other')
  assert.equal('reason' in (await label({ PROBITY_KIRO_HOOK_STARTED: '1797219455', PROBITY_DECISION_LOG_REASONS: '0' })), false)
})

// Issue #267, PR 3: the shim's stage timings (PROBITY_KIRO_STAGES, epoch
// seconds) go into the wrapper's line under `kiro`, last, as whole
// milliseconds from PROBITY_KIRO_HOOK_STARTED, with only names of the
// report's NAME form.
test('a call from the Kiro shim carries its stage timings under kiro, last, filtered (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const { log, env } = logSetup(t)
  const run = async (extra) => {
    const id = hookId()
    runHook(dir, { env: env({ PROBITY_HOOK_ID: id, ...extra }) })
    return (await linesWith(log, id))[0]
  }
  const stages = ['worktree=1797219455.012345', 'input=1797219455,5', 'x;y=1797219456', 'CANARY(=nope', 'late=1797299999', 'early=1797219000', `${'n'.repeat(81)}=1797219456`, 'transcript=1797219456.25', 'bare', '=1797219456'].join(' ')
  const line = await run({ PROBITY_KIRO_HOOK_STARTED: '1797219455', PROBITY_KIRO_STAGES: stages })
  assert.equal(Object.keys(line).at(-1), 'kiro', JSON.stringify(line))
  assert.deepEqual(line.kiro, { stages: { worktree: 12, input: 500, transcript: 1250 } })
  assert.ok(!JSON.stringify(line).includes('CANARY'))
  assert.equal('kiro' in (await run({ PROBITY_KIRO_STAGES: stages })), false, 'no kiro object without the shim marker')
  assert.equal('kiro' in (await run({ PROBITY_KIRO_HOOK_STARTED: '1797219455' })), false, 'no kiro object without stages')
})

test('kiroFacts keeps whole milliseconds from the hook start up to an hour, and at most 16 stages (#267)', () => {
  const env = (stages) => ({ PROBITY_KIRO_HOOK_STARTED: '1797219455', PROBITY_KIRO_STAGES: stages })
  assert.deepEqual(kiroFacts(env('a=1797219455.0004 b=1797223055 late=1797223055.001 early=1797219454.999 x=1e3 y=0x10')), { stages: { a: 0, b: 3_600_000 } })
  assert.equal(kiroFacts(env('late=1797299999 early=1797219000')), undefined)
  const many = Array.from({ length: 40 }, (_, i) => `s${i}=1797219456`).join(' ')
  assert.equal(Object.keys(kiroFacts(env(many)).stages).length, 16)
  // A name the line would drop is not counted: twenty of them leave room for the good ones (review N7).
  const crowded = [...Array.from({ length: 20 }, (_, i) => `bad;${i}=1797219456`), '__proto__=1797219456', 'input=1797219456'].join(' ')
  assert.deepEqual(kiroFacts(env(crowded)), { stages: { input: 1000 } })
  assert.equal(kiroFacts({ PROBITY_KIRO_STAGES: 'a=1797219456' }), undefined)
})

// kiro-cli 3.x: KIRO_SESSION_ID is the root conversation, and the event's
// session_id (which the shim copies into the payload) is the session of
// the agent that made the call, a sub-agent's own when it differs.
test('under the Kiro shim the root session is the line\'s session and a differing event session its agent (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const { log, env } = logSetup(t)
  const run = async (extra, session = 'sess_child') => {
    const id = hookId()
    runHook(dir, { env: env({ PROBITY_HOOK_ID: id, ...extra }), payload: { session_id: session } })
    const [line] = await linesWith(log, id)
    return [line.session, line.agent]
  }
  const shim = { PROBITY_KIRO_HOOK_STARTED: '1797219455' }
  assert.deepEqual(await run({ ...shim, KIRO_SESSION_ID: 'sess_root' }), ['sess_root', 'sess_child'])
  assert.deepEqual(await run({ ...shim, KIRO_SESSION_ID: 'sess_child' }), ['sess_child', undefined])
  assert.deepEqual(await run({ ...shim, KIRO_SESSION_ID: 'bad id\nCANARY' }), ['sess_child', undefined])
  assert.deepEqual(await run({ ...shim, KIRO_SESSION_ID: 'sess_root' }, 'bad id'), ['sess_root', undefined])
  assert.deepEqual(await run({ KIRO_SESSION_ID: 'sess_root' }), ['sess_child', undefined], 'outside the shim KIRO_SESSION_ID is not read')
})

test('a Bash call that writes into a second tree gives one line, with trees and the writes (#267)', { skip: !POSIX }, async (t) => {
  const { project, sibling } = siblingLayout(t, { siblingConfig: "export default { rules: [function sib() { return { kind: 'violation', reason: 'sib' } }] }\n" })
  writeFileSync(join(project, 'probity.config.ts'), ALLOW_ALL_CONFIG)
  symlinkSync(join(HERE, '..', 'node_modules'), join(project, 'node_modules'), 'dir')
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(project, { env: env({ PROBITY_HOOK_ID: id }), payload: { tool_input: { command: `sed -i s/a/b/ ${join(sibling, 'src/A.kt')}` } } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.reason, 'Probity: sib')
  const [line, ...more] = await linesWith(log, id)
  assert.deepEqual(more, [])
  // The sibling's run answered, so the line names its tree and rule.
  assert.deepEqual([line.trees, line.writes, line.tree, line.by], [2, [join('src', 'A.kt')], 'project-wt', 'sib'], JSON.stringify(line))
})

test('a run whose private entry is missing keeps its verdict, and its line says the trace is missing (#267)', async (t) => {
  // A directory at the --debug path makes Probity's own append fail, so no entry is written.
  const dir = ruleProject(t, "const { mkdirSync } = await import('node:fs'); mkdirSync(process.argv[process.argv.indexOf('--debug') + 1]); return { kind: 'violation', reason: 'judged' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id }) })
  assert.equal(res.reason, 'Probity: judged')
  const [line] = await linesWith(log, id)
  assert.deepEqual([line.decision, line.class, line.missing, line.rules], ['deny', 'policy', ['trace'], undefined])
})

/** Runs one outcome and returns its line. */
async function outcomeOf(t, dir, options = {}) {
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(dir, { ...options, env: env({ PROBITY_HOOK_ID: id, ...options.env }) })
  const [line] = await linesWith(log, id)
  return { res, line }
}

test('the outcomes the wrapper decides itself each write a line with a fixed by and class (#267)', { skip: !POSIX || process.getuid?.() === 0 }, async (t) => {
  const check = (line, decision, by, kind) => {
    assert.deepEqual([line.decision, line.by, line.class, line.rules], [decision, by, kind, undefined], JSON.stringify(line))
  }
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const config = join(dir, 'probity.config.mjs')
  const write = (content) => ({ tool_name: 'Write', tool_input: { file_path: config, content } })

  check((await outcomeOf(t, dir, { payload: write("throw new Error('no')\n") })).line, 'deny', 'probity-claude:config-guard', 'config')
  const slow = 'await new Promise((done) => setTimeout(done, 1000))\nexport default { rules: [] }\n'
  check((await outcomeOf(t, dir, { env: { PROBITY_HOOK_DEADLINE_MS: String(Date.now() + 400) }, payload: write(slow) })).line, 'timeout', 'probity-claude:deadline', 'timeout')
  check((await outcomeOf(t, dir, { payload: write('await new Promise(() => {})\nexport default { rules: [] }\n') })).line, 'error', 'probity-claude:exit', 'infra')
  const forever = 'setInterval(() => {}, 1000)\nawait new Promise(() => {})\nexport default { rules: [] }\n'
  check((await outcomeOf(t, dir, { env: { PROBITY_CLAUDE_TIMEOUT_S: '2' }, payload: write(forever) })).line, 'timeout', 'probity-claude:backstop', 'timeout')
  const transcript = join(dir, 'huge.jsonl')
  writeFileSync(transcript, '')
  truncateSync(transcript, PROBITY_MAX_TRANSCRIPT_BYTES + 1)
  chmodSync(transcript, 0o000)
  check((await outcomeOf(t, dir, { payload: { transcript_path: transcript } })).line, 'error', 'probity-claude:error', 'infra')

  writeFileSync(config, "throw new Error('broken')\n")
  const broken = await outcomeOf(t, dir, { payload: write('export default { rules: [] }\n') })
  assert.equal(broken.res.stdout, '')
  check(broken.line, 'allow', 'probity-claude:config-broken', 'config')

  check((await outcomeOf(t, ruleProject(t, 'record(process.pid); await sleep()'), { env: { PROBITY_CLAUDE_TIMEOUT_S: '2' } })).line, 'timeout', 'probity-claude:timeout', 'timeout')
  check((await outcomeOf(t, ruleProject(t, 'process.abort()'))).line, 'error', 'probity-claude:no-answer', 'infra')

  const bare = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-bare-')))
  t.after(() => rmSync(bare, { recursive: true, force: true }))
  const missing = await outcomeOf(t, bare)
  assert.equal(missing.res.status, 2)
  check(missing.line, 'error', 'probity-claude:no-probity', 'infra')
})

test('handOff returns at once, under a $(...) reader, while the writer is still busy (#267)', { skip: !POSIX }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-handoff-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const out = join(base, 'out.jsonl')
  const writer = join(base, 'slow-writer.mjs')
  writeFileSync(writer, `import { appendFileSync } from 'node:fs'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
await new Promise((done) => setTimeout(done, 5000))
appendFileSync(${JSON.stringify(out)}, Buffer.concat(chunks))
`)
  const parent = join(base, 'parent.mjs')
  writeFileSync(parent, `import { handOff } from ${JSON.stringify(pathToFileURL(WRAPPER).href)}
handOff('{"id":"handed"}\\n', ${JSON.stringify(base)}, process.env, ${JSON.stringify(writer)})
`)
  const started = Date.now()
  const res = spawnSync('bash', ['-c', `out=$("${process.execPath}" "${parent}"); echo "[$out]"`], { encoding: 'utf8', timeout: 15_000 })
  const ms = Date.now() - started
  assert.equal(res.stdout, '[]\n', res.stderr)
  t.diagnostic(`the reader waited ${ms} ms`)
  assert.ok(ms < 2000, `the reader waited ${ms} ms`)
  assert.equal(existsSync(out), false)
  assert.ok(await waitFor(() => existsSync(out) && readFileSync(out, 'utf8') === '{"id":"handed"}\n', 15_000), 'the writer never wrote')
})

// Issue #267, second review. A driver runs the wrapper's own main through
// runAsHook with injected seams (how the line module loads, the hand-off,
// whether the host has user ids), so no environment variable reaches
// the production code to change them.
const JITI = import.meta.resolve('jiti')
const DECISION_LINE = join(HERE, '..', 'rules', 'decision-line.ts')

/** Writes the driver into `dir` and returns its path. */
function driverIn(dir) {
  const driver = join(dir, 'driver.mjs')
  writeFileSync(driver, `import { appendFileSync } from 'node:fs'
import { handOff, main, runAsHook, writeVerdict } from ${JSON.stringify(pathToFileURL(WRAPPER).href)}
const seams = JSON.parse(process.env.DRIVER_SEAMS ?? '{}')
let written = ''
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...rest) => { written += chunk; return write(chunk, ...rest) }
const real = async () => (await import(${JSON.stringify(JITI)})).createJiti(import.meta.url).import(${JSON.stringify(DECISION_LINE)})
const loaders = {
  real,
  hang: () => new Promise(() => {}),
  slow: () => new Promise((done) => setTimeout(() => done(real()), 5000)),
  throw: async () => { throw new Error('the module broke') },
}
const spy = (text, ...rest) => {
  appendFileSync(process.env.DRIVER_OUT, JSON.stringify({ stdoutBefore: written, text }) + '\\n')
  if (!seams.noWriter) handOff(text, ...rest)
}
const entries = {
  main,
  hang: async () => { writeVerdict(seams.verdict); await new Promise(() => {}) },
  throws: async () => { writeVerdict(seams.verdict); throw new Error('after the verdict') },
  backstop: async () => { writeVerdict(seams.verdict); setInterval(() => {}, 1000); await new Promise(() => {}) },
}
await runAsHook(entries[seams.entry ?? 'main'], { loadLines: loaders[seams.load ?? 'real'], handOff: spy, ...('userIds' in seams && { userIds: seams.userIds }) })
`)
  return driver
}

/** Runs the driver in `dir` as the hook would run the wrapper; `handed` is what reached the hand-off. */
function runDriven(dir, { env = hookEnv(), payload = {}, args = [], seams = {} } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-driver-')))
  try {
    const out = join(base, 'handed.jsonl')
    const started = Date.now()
    const res = spawnSync(process.execPath, [driverIn(base), ...args], {
      cwd: dir,
      env: { ...env, DRIVER_SEAMS: JSON.stringify(seams), DRIVER_OUT: out },
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      input: JSON.stringify({ session_id: 's', transcript_path: '/dev/null', hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Bash', tool_input: { command: 'ls' }, ...payload }),
    })
    return { ...res, ms: Date.now() - started, handed: fileLines(out) }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

const LINE_WAIT_MS = 250
/**
 * The slow seam loads in 5,000 ms and the hang never does, so a run under
 * this shows the hook did not wait for either. A fixed figure, not one
 * from another run's time, which under machine load can differ by
 * seconds (second review O1).
 */
const NO_LONG_WAIT_MS = 4000

test('a line module that never loads, loads late or throws: one verdict, the same status, a bare line, and no long wait (#267)', { skip: !POSIX, timeout: 120_000 }, async (t) => {
  const allow = ruleProject(t, "return { kind: 'pass' }")
  const deny = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const bare = realpathSync(mkdtempSync(join(tmpdir(), 'probity-claude-bare-')))
  t.after(() => rmSync(bare, { recursive: true, force: true }))
  const guard = { tool_name: 'Write', tool_input: { file_path: join(allow, 'probity.config.mjs'), content: "throw new Error('no')\n" } }
  const cases = [['allow', allow, {}], ['deny', deny, {}], ['the config guard', allow, guard], ['no Probity', bare, {}]]
  for (const [what, dir, payload] of cases) {
    const { log, env } = logSetup(t)
    const id = hookId()
    const normal = runDriven(dir, { env: env({ PROBITY_HOOK_ID: id }), payload })
    const [line] = await linesWith(log, id)
    // A cold load past the bound is allowed under load, so the normal line may be bare too.
    assert.deepEqual(normal.handed.map((handed) => handed.stdoutBefore), [normal.stdout], `${what}: the verdict is on stdout before the line is handed off`)
    for (const load of ['hang', 'slow', 'throw']) {
      const loadId = hookId()
      const res = runDriven(dir, { env: env({ PROBITY_HOOK_ID: loadId }), payload, seams: { load } })
      assert.equal(res.stdout, normal.stdout, `${what}, ${load}: one verdict`)
      assert.equal(res.status, normal.status, `${what}, ${load}: ${res.stderr}`)
      assert.ok(res.ms < NO_LONG_WAIT_MS, `${what}, ${load}: took ${res.ms} ms, against a bound of ${NO_LONG_WAIT_MS} ms (the wait gives up after ${LINE_WAIT_MS} ms)`)
      t.diagnostic(`${what}, ${load}: ${res.ms} ms`)
      const [bareLine] = await linesWith(log, loadId)
      assert.deepEqual([bareLine.decision, bareLine.missing], [line.decision, ['decision-line']], `${what}, ${load}: ${JSON.stringify(bareLine)}`)
      assert.deepEqual(res.handed.map((handed) => handed.stdoutBefore), [res.stdout])
    }
  }
})

// PR 3: a bare line (the line module not loaded) holds no text it has not
// checked, so the shim's stage names are left out with the tree and paths.
test('a bare line leaves out the Kiro shim\'s stages, as it leaves out the tree and paths (#267)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runDriven(dir, { env: env({ PROBITY_HOOK_ID: id, PROBITY_KIRO_HOOK_STARTED: '1797219455', PROBITY_KIRO_STAGES: 'worktree=1797219455.5' }), seams: { load: 'throw' } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  const [line] = await linesWith(log, id)
  assert.deepEqual([line.harness, line.missing, 'kiro' in line], ['kiro', ['decision-line'], false], JSON.stringify(line))
})

test('once a verdict is out, no later ending prints a second one or changes the status (#267)', { skip: !POSIX }, (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const verdict = NOISY_DENY('the only verdict')
  for (const [entry, env] of [['hang', hookEnv()], ['throws', hookEnv()], ['backstop', hookEnv({ PROBITY_CLAUDE_TIMEOUT_S: '1' })]]) {
    const res = runDriven(dir, { env, seams: { entry, verdict } })
    assert.equal(res.stdout, verdict, `${entry}: ${res.stdout}`)
    assert.equal(res.status, 0, `${entry}: ${res.stderr}`)
  }
})

test('with a temp directory that cannot be written, the verdict is as before and the user debug log is passed straight through (#267)', { skip: !POSIX || process.getuid?.() === 0 }, async (t) => {
  // Skipped as root, who can write into a 0500 directory.
  const allow = ruleProject(t, "return { kind: 'pass' }")
  const deny = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  for (const [dir, reason] of [[allow, null], [deny, 'Probity: judged']]) {
    const { base, log, env } = logSetup(t)
    const locked = join(base, 'locked')
    mkdirSync(locked, { mode: 0o500 })
    t.after(() => existsSync(locked) && chmodSync(locked, 0o700))
    const debug = join(base, `debug-${randomBytes(4).toString('hex')}.jsonl`)
    const on = hookId()
    const logged = runHook(dir, { env: env({ TMPDIR: locked, PROBITY_DEBUG: debug, PROBITY_HOOK_ID: on }) })
    assert.equal(logged.status, 0, logged.stderr)
    assert.equal(logged.reason, reason, logged.stdout)
    const [line] = await linesWith(log, on)
    assert.deepEqual([line.decision, line.missing], [reason ? 'deny' : 'allow', ['trace']])
    const off = runHook(dir, { env: env({ TMPDIR: locked, PROBITY_DEBUG: debug, PROBITY_DECISION_LOG: 'off' }) })
    assert.equal(off.status, 0, off.stderr)
    assert.equal(off.reason, reason, off.stdout)
    assert.equal(fileLines(debug).length, 2, 'Probity wrote both entries itself')
  }
})

test('a 4,000-character file path under a deny keeps decision, by and class, and the line says it was cut (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id }), payload: { tool_name: 'Write', tool_input: { file_path: join(dir, 'src', 'a'.repeat(4000)), content: 'x' } } })
  assert.equal(res.reason, 'Probity: judged')
  const [line] = await linesWith(log, id)
  assert.deepEqual([line.decision, line.by, line.class, line.truncated], ['deny', 'probe', 'policy', true], JSON.stringify(line))
})

test('--debug a --debug: the later bare flag is dropped, so the call runs as it did before the take-over (#267)', async (t) => {
  // origin/main ran Probity with both flags, and Probity read the first.
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id }), args: ['--debug', 'a.jsonl', '--debug'] })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.reason, 'Probity: judged')
  assert.equal(fileLines(join(dir, 'a.jsonl')).length, 1)
  await linesWith(log, id)
  const first = runHook(dir, { args: ['--debug'] })
  assert.equal(first.status, 2)
  assert.match(first.stderr, /--debug is missing its path/)
})

// Issue #267, second review R1: after a --debug, origin/main took the
// next word as its path whatever it started with, so `--debug --agent
// claude-code` was judged as usual and the entry went to a file named
// `--agent`. Each row is origin/main's status, verdict and the files its
// Probity wrote in the project, as the review recorded them; the wrapper
// must match it with the log on and off.
const DEBUG_FORMS = [
  [['--debug'], 2, null, []],
  [['--debug', ''], 0, 'Probity: judged', []],
  [['--debug', '', '--debug', 'b.jsonl'], 0, 'Probity: judged', []],
  [['--debug', 'a.jsonl', '--debug', 'b.jsonl', '--debug'], 0, 'Probity: judged', ['a.jsonl']],
  [['--debug', '-x'], 0, 'Probity: judged', ['-x']],
  [['--debug', '--agent', 'claude-code'], 0, 'Probity: judged', ['--agent']],
  [['--debug', '--agent', 'kiro'], 0, 'Probity: judged', ['--agent']],
  [['--debug', '--debug', 'b.jsonl'], 0, 'Probity: judged', ['--debug']],
]
for (const [args, status, reason, made] of DEBUG_FORMS) {
  test(`${args.map((arg) => JSON.stringify(arg)).join(' ')}: the status, verdict and debug log origin/main gave, log on and off (#267)`, async (t) => {
    for (const on of [true, false]) {
      const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
      const before = new Set(readdirSync(dir))
      const { log, env } = logSetup(t)
      const id = hookId()
      const res = runHook(dir, { env: env({ PROBITY_HOOK_ID: id, ...(!on && { PROBITY_DECISION_LOG: 'off' }) }), args })
      const where = `${args.join(' ')}, log ${on ? 'on' : 'off'}`
      assert.equal(res.status, status, `${where}: ${res.stderr}`)
      assert.equal(res.reason, reason, `${where}: ${res.stdout}`)
      assert.deepEqual(readdirSync(dir).filter((name) => !before.has(name)).sort(), made, where)
      for (const name of made) assert.equal(fileLines(join(dir, name)).length, 1, `${where}: ${name}`)
      if (on) assert.equal((await linesWith(log, id))[0].decision, status === 0 ? 'deny' : 'error', where)
    }
  })
}

test('an empty --debug value or PROBITY_DEBUG means no user log, and says nothing on stderr (#267)', (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'judged' }")
  const { env } = logSetup(t)
  for (const run of [{ env: env(), args: ['--debug', ''] }, { env: env({ PROBITY_DEBUG: '' }) }, { env: env({ PROBITY_DEBUG: '  ' }) }]) {
    const res = runHook(dir, run)
    assert.equal(res.reason, 'Probity: judged')
    assert.equal(res.stderr, '')
  }
})

test('with no user ids, no --debug is taken over and no writer starts; the user debug log goes to Probity as before (#267)', { skip: !POSIX }, (t) => {
  const dir = ruleProject(t, "return { kind: 'violation', reason: 'debug=' + process.argv[process.argv.indexOf('--debug') + 1] }")
  const { scratch, env } = logSetup(t)
  const res = runDriven(dir, { env: env(), args: ['--debug', 'mine.jsonl'], seams: { userIds: false } })
  assert.equal(res.status, 0, res.error?.message ?? res.stderr)
  assert.equal(res.reason ?? reasonOf(res.stdout), `Probity: debug=${join(dir, 'mine.jsonl')}`)
  assert.equal(fileLines(join(dir, 'mine.jsonl')).length, 1)
  assert.deepEqual(res.handed, [], 'no line was handed off')
  assert.deepEqual(readdirSync(scratch).filter((name) => name.startsWith('probity-claude')), [], 'no private --debug directory was made')
})

test('handOff hides the child\'s window, and swallows a spawn or a pipe write that throws (#267)', async () => {
  const { handOff } = await import('./probity-claude.mjs')
  let options
  const child = (end) => ({ on() {}, stdin: { on() {}, end }, unref() {} })
  handOff('x\n', '/', {}, 'writer.mjs', (_command, _args, given) => {
    options = given
    return child(() => {})
  })
  assert.deepEqual([options.windowsHide, options.detached, options.stdio], [true, true, ['pipe', 'ignore', 'ignore']])
  assert.doesNotThrow(() => handOff('x\n', '/', {}, 'writer.mjs', () => { throw Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }) }))
  assert.doesNotThrow(() => handOff('x\n', '/', {}, 'writer.mjs', () => child(() => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) })))
})

test('a malformed session_id or agent_id never reaches the line (#267)', async (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  const { log, env } = logSetup(t)
  const id = hookId()
  runHook(dir, { env: env({ PROBITY_HOOK_ID: id }), payload: { session_id: 'bad id\nCANARY-SESSION', agent_id: `CANARY-AGENT${'a'.repeat(200)}` } })
  const [line] = await linesWith(log, id)
  assert.deepEqual(['session' in line, 'agent' in line], [false, false])
  assert.ok(!readFileSync(log, 'utf8').includes('CANARY'))
})

test('a tree whose folder name fails the NAME form is written as (other), and a file named ..foo is inside its tree (#267)', { skip: !POSIX }, async (t) => {
  const dir = ruleProject(t, "return { kind: 'pass' }")
  mkdirSync(join(dir, '.git'))
  const worktree = join(dir, 'trees', 'wt\nCANARY-TREE')
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere\n')
  writeFileSync(join(worktree, 'probity.config.mjs'), ruleConfig("return { kind: 'pass' }"))
  const { log, env } = logSetup(t)
  const inWorktree = hookId()
  runHook(dir, { env: env({ PROBITY_HOOK_ID: inWorktree }), payload: { tool_name: 'Write', tool_input: { file_path: join(worktree, 'src', 'A.kt'), content: 'x' } } })
  const [line] = await linesWith(log, inWorktree)
  assert.deepEqual([line.tree, line.file], ['(other)', join('src', 'A.kt')], JSON.stringify(line))
  assert.ok(!readFileSync(log, 'utf8').includes('CANARY'))
  const dotted = hookId()
  runHook(dir, { env: env({ PROBITY_HOOK_ID: dotted }), payload: { tool_name: 'Write', tool_input: { file_path: join(dir, '..foo'), content: 'x' } } })
  assert.equal((await linesWith(log, dotted))[0].file, '..foo')
})
