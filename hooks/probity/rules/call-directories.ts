import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { Known } from './commit-target.js'

type Entry = {
  cwd?: unknown
  message?: { id?: unknown; content?: { type?: string; id?: string; name?: string; tool_use_id?: string; input?: { command?: unknown } }[] }
} | null

/**
 * The directories each Bash call in the transcript at `path` may have
 * started in, by the call's id (issue #421). Claude Code records the
 * session's directory on every entry. The entries of one message are
 * written before its calls run, so there a call may also start where an
 * earlier one left the shell, which that one's result records.
 */
export function callDirectories(path: string, base: string = process.cwd()): Map<string, Known[]> {
  let lines: string[]
  try {
    lines = readFileSync(path, 'utf8').split('\n')
  } catch {
    return new Map()
  }
  const calls: { id: string; message: unknown; cwd: string; command: string }[] = []
  const left = new Map<string, string>()
  for (const line of lines) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue
    let entry: Entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const { cwd, message } = entry ?? {}
    if (typeof cwd !== 'string' || !Array.isArray(message?.content)) continue
    for (const item of message.content) {
      if (item?.type === 'tool_result' && item.tool_use_id) left.set(item.tool_use_id, cwd)
      if (item?.type !== 'tool_use' || item.name !== 'Bash' || !item.id) continue
      calls.push({ id: item.id, message: message.id, cwd: resolve(base, cwd), command: String(item.input?.command) })
    }
  }
  const starts = new Map<string, Known[]>()
  let message: unknown
  let earlier: Known[] = [] // where the message's calls so far may have left the shell
  for (const call of calls) {
    if (call.message === undefined || call.message !== message) earlier = []
    message = call.message
    starts.set(call.id, [...new Set([call.cwd, ...earlier])])
    const after = left.get(call.id) ?? (/\b(?:cd|pushd|popd)\b/.test(call.command) ? null : call.cwd)
    earlier.push(after)
  }
  return starts
}
