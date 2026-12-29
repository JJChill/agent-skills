import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { callDirectories } from './call-directories.ts'

const use = (message: string, id: string, cwd: string | undefined, command = 'ls') => ({
  type: 'assistant', cwd, message: { id: message, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
})
const result = (id: string, cwd?: string) => ({ type: 'user', cwd, message: { content: [{ type: 'tool_result', tool_use_id: id, content: '' }] } })

test('calls with no message id stand alone, and a relative directory is under the session\'s (#421)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'call-directories-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 's.jsonl')
  const call = (id: string, cwd: string) => ({ cwd, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'cd /x' } }] } })
  writeFileSync(path, [call('a', '/a'), call('b', '../wt')].map((entry) => JSON.stringify(entry)).join('\n'))
  assert.deepEqual([...callDirectories(path, '/repo/main')], [['a', ['/a']], ['b', ['/repo/wt']]])
})

test('a call starts where its entry says, or where an earlier call of its message left the shell (#421)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'call-directories-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 's.jsonl')
  const entries = [
    use('m1', 'a', '/a', 'cd /b'), result('a', '/b'),
    use('m2', 'b', '/b'), result('b', '/b'),
    // One message: the entry of a later call still has the directory from before the `cd`.
    use('m3', 'c', '/b', 'cd /c'), use('m3', 'd', '/b'), result('c', '/c'), result('d', '/c'),
    // No record of where a `cd` left it.
    use('m4', 'e', '/c', 'cd /d'), use('m4', 'f', '/c'), result('e'),
    use('m5', 'g', undefined),
  ]
  writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\nnot json "tool_use"\n`)
  assert.deepEqual([...callDirectories(path)], [
    ['a', ['/a']], ['b', ['/b']], ['c', ['/b']], ['d', ['/b', '/c']], ['e', ['/c']], ['f', ['/c', null]],
  ])
  assert.deepEqual([...callDirectories(join(dir, 'absent.jsonl'))], [])
})
