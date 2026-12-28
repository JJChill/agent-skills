// Coverage for issue #134: a deliberate break made to watch a scenario
// fail (a mutation check, here on a test-support stub that lives in a
// `src/main` source set) was denied by the TDD judge as an untested
// behaviour change under green. The sanctioned route is the
// `// probity: mutation-probe` marker; a denial that reads like that
// case names it, so the agent finds the route in either harness.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import type { Action, Rule, RuleContext, RuleResult } from '@nizos/probity'

import * as roundTrips from './round-trips.ts'
import { enforceProbeReversion, withMutationProbe } from './kotlin.ts'

// #395: the judges of where code belongs refused a marked break too.
test('a marked break passes a judge of where code belongs without asking it', async () => {
  assert.equal(typeof roundTrips.withProbeExemption, 'function')
  const { calls, rule } = denying('a domain rule in an adapter')
  const result = await roundTrips.withProbeExemption(rule)(write('fun total() = 2 // probity: mutation-probe\n'), ctx)
  assert.equal(result.kind, 'pass')
  assert.equal(calls.length, 0)
})

// The judges read only what a write adds, so against the file on disk a
// removed marker is a comment change, and a break left behind goes unseen.
test('the write that removes the marker is judged against the last commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'probe-exemption-'))
  try {
    const path = join(root, 'Total.kt')
    writeFileSync(path, 'fun total() = 1\n')
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'x')
    writeFileSync(path, 'fun total() = 2 // probity: mutation-probe\n')
    const seen: unknown[] = []
    const rule: Rule = async (action, context) => {
      seen.push(await context?.readFile?.((action as { path: string }).path))
      return { kind: 'pass' }
    }
    const disk = { readFile: async (file: string) => ({ kind: 'present', content: readFileSync(file, 'utf8') }) } as RuleContext
    await roundTrips.withProbeExemption(rule)({ kind: 'write', path, content: 'fun total() = 2\n' }, disk)
    assert.deepEqual(seen, [{ kind: 'present', content: 'fun total() = 1\n' }])
    // Never committed: all of it is new.
    const added = join(root, 'Added.kt')
    writeFileSync(added, 'fun added() = 2 // probity: mutation-probe\n')
    await roundTrips.withProbeExemption(rule)({ kind: 'write', path: added, content: 'fun added() = 2\n' }, disk)
    assert.deepEqual(seen[1], { kind: 'absent' })
    // Committed with its marker: the last commit holds the break too.
    git('add', '.')
    git('commit', '-q', '-m', 'y')
    await roundTrips.withProbeExemption(rule)({ kind: 'write', path: added, content: 'fun added() = 2\n' }, disk)
    assert.deepEqual(seen[2], { kind: 'absent' })
    // A symlinked source: the file it points at, not the link's own text.
    const link = join(root, 'Link.kt')
    symlinkSync('Total.kt', link)
    git('add', 'Link.kt')
    git('commit', '-q', '-m', 'z')
    const restored = { kind: 'write' as const, path: link, content: 'fun total() = 1\n' }
    git('checkout', '-q', 'HEAD~2', '--', 'Total.kt')
    git('commit', '-q', '-m', 'restored')
    writeFileSync(path, 'fun total() = 2 // probity: mutation-probe\n')
    await roundTrips.withProbeExemption(rule)(restored, disk)
    assert.deepEqual(seen[3], { kind: 'present', content: 'fun total() = 1\n' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// #397: nothing is committed at the new path, so all of it read as new.
test('the write that removes the marker from a renamed file is judged against the file as committed at its old path', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probe-rename-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
  const original = `${Array.from({ length: 9 }, (_, n) => `fun part${n}() = ${n}`).join('\n')}\nfun total() = 1\n`
  const broken = original.replace('total() = 1', 'total() = 2 // probity: mutation-probe')
  mkdirSync(join(root, 'old'))
  mkdirSync(join(root, 'new'))
  writeFileSync(join(root, 'old/Prix é.kt'), original)
  git('init', '-q')
  git('add', '.')
  git('commit', '-q', '-m', 'x')
  git('mv', 'old/Prix é.kt', 'new/Total é.kt')
  writeFileSync(join(root, 'new/HEAD'), 'a file git could take for the commit\n')
  const path = join(root, 'new/Total é.kt')
  writeFileSync(path, broken)
  const seen: unknown[] = []
  const rule: Rule = async (action, context) => {
    seen.push(await context?.readFile?.((action as { path: string }).path))
    return { kind: 'pass' }
  }
  const disk = { readFile: async (file: string) => ({ kind: 'present', content: readFileSync(file, 'utf8') }) } as RuleContext
  await roundTrips.withProbeExemption(rule)({ kind: 'write', path, content: original }, disk)
  git('add', '.') // the break staged with the rename
  await roundTrips.withProbeExemption(rule)({ kind: 'write', path, content: original }, disk)
  assert.deepEqual(seen, [{ kind: 'present', content: original }, { kind: 'present', content: original }])
})

test('a marker in build output, which the commit gate skips, exempts nothing', async () => {
  const { rule } = denying('a domain rule in an adapter')
  const marked = (path: string) =>
    roundTrips.withProbeExemption(rule)({ kind: 'write', path, content: 'fun x() = 2 // probity: mutation-probe\n' }, ctx)
  assert.equal((await marked('/repo/app/build/generated/Pay.kt')).kind, 'violation')
  assert.equal((await marked('/repo/app/src/main/kotlin/shop/adapter/out/Pay.kt')).kind, 'pass')
})

test('a folder above the working tree does not make its build output source', async (t) => {
  const root = join(mkdtempSync(join(tmpdir(), 'probe-tree-')), 'src', 'shop')
  t.after(() => rmSync(dirname(dirname(root)), { recursive: true, force: true }))
  mkdirSync(join(root, '.git'), { recursive: true })
  const { rule } = denying('a domain rule in an adapter')
  const path = join(root, 'out', 'Pay.kt')
  const result = await roundTrips.withProbeExemption(rule)({ kind: 'write', path, content: 'fun x() = 2 // probity: mutation-probe\n' }, ctx)
  assert.equal(result.kind, 'violation')
})

test('a marker in a file the commit gate does not scan exempts nothing', async () => {
  const { calls, rule } = denying('a domain rule in an adapter')
  const marked = { kind: 'write' as const, path: '/repo/domain/Total.swift', content: 'let total = 2 // probity: mutation-probe\n' }
  assert.equal((await roundTrips.withProbeExemption(rule)(marked, ctx)).kind, 'violation')
  assert.equal(calls.length, 1)
  assert.equal((await roundTrips.withProbeExemption(rule, { filePattern: /\.swift$/ })(marked, ctx)).kind, 'pass')
})

test('an unmarked write still goes to the judge of where code belongs', async () => {
  const { rule } = denying('a domain rule in an adapter')
  const wrapped = roundTrips.withProbeExemption(Object.defineProperty(rule, 'name', { value: 'enforceX' }))
  assert.equal((await wrapped(write('fun total() = 2\n'), ctx)).kind, 'violation')
  assert.equal(wrapped.name, 'probeExemption(enforceX)')
  const marked = await wrapped(write('fun total() = 2 // probity: mutation-probe\n'), ctx)
  assert.deepEqual(marked, { kind: 'pass', notes: [{ kind: 'mutation-probe' }] })
})

const STUB = '/repo/testbackend/src/main/kotlin/shop/testbackend/StubEmailService.kt'

function denying(reason: string) {
  const calls: Action[] = []
  const rule: Rule = async (action: Action): Promise<RuleResult> => {
    calls.push(action)
    return { kind: 'violation', reason }
  }
  return { calls, rule }
}

const write = (content: string) => ({ kind: 'write' as const, path: STUB, content })
const ctx = {} as RuleContext

test('a marked break passes without consulting the TDD rule', async () => {
  const { calls, rule } = denying('never observed failing')
  const result = await withMutationProbe(rule)(
    write('fun keyId(k: ByteArray) = digest("SHA-1", k) // probity: mutation-probe\n'),
    ctx,
  )
  assert.equal(result.kind, 'pass')
  assert.equal(calls.length, 0)
})

for (const reason of [
  'This is a behaviour change under green with no failing test behind it.',
  'The digest change has not been observed failing in any test run.',
  'No failing test drives this change.',
]) {
  test(`a denial for an untested change names the probe marker: "${reason}"`, async () => {
    const { rule } = denying(reason)
    const result = await withMutationProbe(rule)(write('fun keyId(k: ByteArray) = digest("SHA-1", k)\n'), ctx)
    assert.equal(result.kind, 'violation')
    const text = (result as { reason: string }).reason
    assert.ok(text.startsWith(reason), 'the judge reason comes first')
    assert.match(text, /\/\/ probity: mutation-probe/)
    assert.match(text, /revert/i)
  })
}

// Issue #243: `git checkout -- <file>` reverts the whole file, wiping
// uncommitted work from the same step, and Kiro lanes deny it. The
// hint restores the code with the marker kept, then deletes the
// marker; a checkout is only a fallback for a file with no other work.
test('the probe hint undoes the probe with an edit, not a whole-file checkout', async () => {
  const { rule } = denying('No failing test drives this change.')
  const result = await withMutationProbe(rule)(write('fun keyId(k: ByteArray) = digest("SHA-1", k)\n'), ctx)
  const text = (result as { reason: string }).reason
  assert.match(text, /edit tool/i)
  assert.match(text, /leave the marker/i)
  assert.match(text, /watch them pass, then delete the marker/i)
  assert.match(text, /only for a file with no other uncommitted work/i)
})

test('the commit block names an edit-tool revert, not a whole-file checkout', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probe-reversion-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'Probe.kt'), 'fun x() = 2 // probity: mutation-probe\n')
  const result = enforceProbeReversion({ roots: [root] })({ kind: 'command', command: 'git commit -m x' })
  assert.equal(result.kind, 'violation')
  const text = (result as { reason: string }).reason
  assert.match(text, /edit tool/i)
  assert.match(text, /Probe\.kt/)
  assert.match(text, /leave the marker/i)
  assert.match(text, /only for a file with no other uncommitted work/i)
})

// #397: the file on disk is already restored, so an edit clears nothing.
test('the commit block says how to clear a marker that is only staged', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probe-staged-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'Probe.kt'), 'fun x() = 2 // probity: mutation-probe\n// probity: characterization\n')
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'add', '.'])
  writeFileSync(join(root, 'Probe.kt'), 'fun x() = 1\n')
  for (const gate of [enforceProbeReversion, roundTrips.enforceCharacterizationResolution]) {
    const result = gate({ roots: [root] })({ kind: 'command', command: `git -C ${root} commit -m x` }) as { reason: string }
    assert.match(result.reason, /^[^—]*still on disk or staged — .*marked \(staged\).*`git add <file>` in a command of its own/s, gate.name)
  }
})

// `adapter/out` and `port/out` are common package names, not build output.
test('the commit block finds a marker in a source package named like a build folder', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probe-packages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['app/src/main/kotlin/shop/adapter/out', 'Ios/Sources/Shop/build', 'app/build/generated', 'app/src/node_modules/x']) {
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, dir, 'Pay.kt'), 'fun x() = 2 // probity: mutation-probe\n')
  }
  const result = enforceProbeReversion({ roots: [root] })({ kind: 'command', command: 'git commit -m x' })
  const listed = result.kind === 'violation' ? result.reason.split('\n').slice(1).map((line) => line.trim()).sort() : []
  assert.deepEqual(listed, ['Ios/Sources/Shop/build/Pay.kt','app/src/main/kotlin/shop/adapter/out/Pay.kt'])
})

// The two-step undo depends on these: a restore that keeps the marker
// passes without the TDD rule, and a write without it is judged.
test('a restore that keeps the marker passes without the TDD rule; removing the marker is judged', async () => {
  const { calls, rule } = denying('No failing test drives this change.')
  const restored = await withMutationProbe(rule)(
    write('fun keyId(k: ByteArray) = digest("SHA-256", k) // probity: mutation-probe\n'),
    ctx,
  )
  assert.equal(restored.kind, 'pass')
  assert.equal(calls.length, 0)
  await withMutationProbe(rule)(write('fun keyId(k: ByteArray) = digest("SHA-256", k)\n'), ctx)
  assert.equal(calls.length, 1)
})

test('other denials pass through untouched', async () => {
  const reason = 'Core code imports an infrastructure package.'
  const { rule } = denying(reason)
  const result = await withMutationProbe(rule)(write('import okhttp3.OkHttpClient\n'), ctx)
  assert.equal((result as { reason: string }).reason, reason)
})

test('a pass from the wrapped rule stays a pass', async () => {
  const rule: Rule = async () => ({ kind: 'pass' })
  const result = await withMutationProbe(rule)(write('fun x() = 1\n'), ctx)
  assert.equal(result.kind, 'pass')
})
