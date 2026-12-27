// A hook call with no transcript fails closed in the history rules (#306).
//
// Under Kiro, a session with no session file, or a transducer that fails,
// gives the payload no `transcript_path`, and Probity then gives the rules
// no `history`. The shim goes on in that case, as it always did, because a
// rule that needs history to allow something then has nothing to allow it
// with: each of these blocks a call it would pass with a green run or a
// recorded red in the history.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Rule, RuleContext } from '@nizos/probity'
import { requireGreenTestRun } from './gates.ts'
import { withCharacterizationTest } from './round-trips.ts'

const MARKED = `class PathIdTest {
    // probity: characterization
    @Test
    fun \`rejects ids containing slashes\`() {
        assertFalse(PathId.isValid("a/b"))
    }
}
`
const RESOLVED = MARKED.replace('    // probity: characterization\n', '')

// What the claude-code vendor builds without a transcript_path: no history.
const noTranscript = (before?: string): RuleContext => ({
  readFile: async () => (before === undefined ? { kind: 'absent' } : { kind: 'present', content: before }),
})

test('without a transcript, the green gate blocks a commit', async () => {
  const gate = requireGreenTestRun({ command: /gradlew test/, successPattern: /BUILD SUCCESSFUL/, failurePattern: /FAILED/ })
  const commit = { kind: 'command', command: 'git commit -m x' } as const
  assert.equal((await gate(commit, noTranscript())).kind, 'violation')
  const green = { kind: 'command', command: './gradlew test', output: 'BUILD SUCCESSFUL' }
  const withHistory = { ...noTranscript(), history: async () => [green] } as unknown as RuleContext
  assert.equal((await gate(commit, withHistory)).kind, 'pass')
})

test('without a transcript, removing a characterization marker is blocked', async () => {
  const pass: Rule = async () => ({ kind: 'pass' })
  const rule = withCharacterizationTest(pass, { filePattern: /Test\.kt$/ })
  const write = { kind: 'write', path: 'src/test/PathIdTest.kt', content: RESOLVED } as const
  assert.equal((await rule(write, noTranscript(MARKED))).kind, 'violation')
  const red = { kind: 'command', command: './gradlew test', output: 'rejects ids containing slashes FAILED' }
  const withHistory = { ...noTranscript(MARKED), history: async () => [red] } as unknown as RuleContext
  assert.equal((await rule(write, withHistory)).kind, 'pass')
})
