// Coverage for forbidShellWritesToScopedFiles (issue #79): a file edit
// made through a shell command (Claude Code's Bash, Kiro's shell) skips
// every content rule, so a command that writes a path some files-scoped
// block covers is denied with a redirect to the write tool.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { RuleEntry } from '@nizos/probity'

import { jsRuleEntries } from '../presets/js.ts'
import { kmpRuleEntries } from '../presets/kmp.ts'
import { kotlinRuleEntries } from '../presets/kotlin.ts'
import { swiftRuleEntries } from '../presets/swift.ts'
import {
  forbidShellWritesToScopedFiles,
  parseShell,
  shellWritePaths,
  shellWriteTargets,
  withShellWriteScreen,
} from './shell-writes.ts'

const ROOT = '/repo'

const rule = forbidShellWritesToScopedFiles({
  root: ROOT,
  scopes: [['src/**', '!**/build/**'], ['**/src/jvmMain/**']],
})

async function verdict(command: string) {
  return rule({ kind: 'command', command })
}

async function assertBlocked(command: string, path: string) {
  const result = await verdict(command)
  assert.equal(result.kind, 'violation', `expected a block for: ${command}`)
  assert.match((result as { reason: string }).reason, new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
}

async function assertAllowed(command: string) {
  const result = await verdict(command)
  assert.equal(result.kind, 'pass', `expected a pass for: ${command}\n${JSON.stringify(result)}`)
}

test('blocks the #79 Kiro case: a python heredoc writing a file named by a shell variable', async () => {
  const command = [
    'f=sdk/anonyome/src/jvmMain/kotlin/com/anonyome/AnonyomePushReader.kt',
    `python3 - "$f" <<'EOF'`,
    'import sys',
    'p = sys.argv[1]',
    's = open(p).read()',
    "open(p, 'w').write(s.replace('!!', '?: return'))",
    'EOF',
  ].join('\n')
  await assertBlocked(command, 'sdk/anonyome/src/jvmMain/kotlin/com/anonyome/AnonyomePushReader.kt')
})

test('blocks redirection into a scoped file, including a heredoc', async () => {
  await assertBlocked("cat > src/core/a.ts <<'EOF'\nexport const a = 1\nEOF", 'src/core/a.ts')
  await assertBlocked('echo "x" >> src/core/a.ts', 'src/core/a.ts')
  await assertBlocked("printf '%s' x >| 'src/core/a.ts'", 'src/core/a.ts')
  await assertBlocked('build 2>&1 &> src/log.ts', 'src/log.ts')
})

test('blocks in-place editors and tee', async () => {
  await assertBlocked("sed -i '' 's/a/b/' src/a.ts", 'src/a.ts')
  await assertBlocked("sed -i.bak -e 's/a/b/' src/a.ts", 'src/a.ts')
  await assertBlocked("sed --in-place 's/a/b/' src/a.ts", 'src/a.ts')
  await assertBlocked("perl -pi -e 's/a/b/' src/a.ts", 'src/a.ts')
  await assertBlocked('echo hi | tee -a src/a.ts', 'src/a.ts')
})

test('blocks copies, moves and dd into a scoped path', async () => {
  await assertBlocked('cp /tmp/a.ts src/core/a.ts', 'src/core/a.ts')
  await assertBlocked('cp /tmp/a.ts src/core/', 'src/core/a.ts')
  await assertBlocked('mv -f /tmp/a.ts src/a.ts', 'src/a.ts')
  await assertBlocked('dd if=/tmp/a of=src/a.ts', 'src/a.ts')
})

test('blocks node, ruby and python -c writes', async () => {
  await assertBlocked(`node -e "require('fs').writeFileSync('src/a.ts', '')"`, 'src/a.ts')
  await assertBlocked(`ruby -e "File.write('src/a.rb', 'x')"`, 'src/a.rb')
  await assertBlocked(
    `python3 -c "from pathlib import Path; Path('src/a.py').write_text('x')"`,
    'src/a.py',
  )
})

test('blocks a patch applied from a heredoc', async () => {
  const command = [
    "git apply <<'EOF'",
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'EOF',
  ].join('\n')
  await assertBlocked(command, 'src/a.ts')
})

test('blocks an absolute path inside the root and a write after cd-free chaining', async () => {
  await assertBlocked("sed -i 's/a/b/' /repo/src/a.ts", 'src/a.ts')
  await assertBlocked("npm test && sed -i 's/a/b/' src/a.ts; echo done", 'src/a.ts')
})

test('follows a for loop variable and a cd into the tree', async () => {
  await assertBlocked("for f in src/a.ts src/b.ts; do sed -i 's/a/b/' \"$f\"; done", 'src/b.ts')
  await assertBlocked("cd src && sed -i 's/a/b/' a.ts", 'src/a.ts')
  await assertAllowed("cd /tmp && sed -i 's/a/b/' src/a.ts")
})

// Issue #101: the write went into a worktree the same command created, so no
// existing worktree held it and the main checkout's screen skipped a path
// outside its root. A new worktree is a checkout of the same repository:
// paths under it are judged against this config's scopes, relative to it.
test('blocks a write into a worktree the same command creates (#101)', async () => {
  const command = [
    'git worktree add -b 198-bring-up-to-date ../repo-198 origin/main 2>&1 | tail -1;',
    'cd ../repo-198 && git submodule update --init specs >/dev/null 2>&1;',
    'ln -s ../repo/node_modules node_modules;',
    'cd specs && git fetch -q origin && git checkout -q -b 13-keeping-up-to-date origin/main',
    '&& cp /tmp/keeping-up-to-date.feature features/devices/keeping-up-to-date.feature && git status --short',
  ].join(' ')
  const screen = forbidShellWritesToScopedFiles({ root: ROOT, scopes: [['specs/features/**/*.feature']] })
  const result = await screen({ kind: 'command', command })
  assert.equal(result.kind, 'violation')
  assert.match((result as { reason: string }).reason, /specs\/features\/devices\/keeping-up-to-date\.feature/)
})

test('reads git worktree add forms: options, -C, --detach, an absolute path', () => {
  assert.deepEqual(shellWriteTargets("git worktree add --detach -f /base/wt HEAD && sed -i 's/a/b/' /base/wt/src/a.ts", '/repo'), ['src/a.ts'])
  assert.deepEqual(shellWriteTargets("git -C /repo worktree add ../wt2 -b x; echo x > ../wt2/src/b.ts", '/repo'), ['src/b.ts'])
  assert.deepEqual(shellWriteTargets("git worktree add -B y ../wt3 main && cd ../wt3 && tee src/c.ts < /tmp/c", '/repo'), ['src/c.ts'])
  // A path outside the root and outside any new worktree is still not this config's to judge.
  assert.deepEqual(shellWriteTargets("git worktree add ../wt4 && sed -i 's/a/b/' /elsewhere/src/a.ts", '/repo'), [])
  // git worktree list/remove create nothing.
  assert.deepEqual(shellWriteTargets("git worktree remove ../wt5; sed -i 's/a/b/' ../wt5/src/a.ts", '/repo'), [])
})

test('allows reads, out-of-scope writes and excluded paths', async () => {
  await assertAllowed('cat src/a.ts')
  await assertAllowed("sed -n '1,10p' src/a.ts")
  await assertAllowed('grep -rn foo src > /tmp/out.txt')
  await assertAllowed('echo x > notes.txt')
  await assertAllowed('npm test 2>&1 | tail -20')
  await assertAllowed('echo x > /dev/null')
  await assertAllowed("sed -i 's/a/b/' src/build/gen.ts")
  await assertAllowed('cp src/a.ts /tmp/a.ts')
  await assertAllowed("python3 - <<'EOF'\nprint(open('src/a.ts').read())\nif 1 > 0: pass\nEOF")
  await assertAllowed(`node -e "console.log(require('fs').readFileSync('src/a.ts','utf8'))"`)
  await assertAllowed("sed -i 's/a/b/' /elsewhere/src/a.ts")
})

test('passes write actions through: the write tool is judged by the content rules', async () => {
  const result = await rule({ kind: 'write', path: '/repo/src/a.ts', content: 'x' })
  assert.equal(result.kind, 'pass')
})

test('shellWriteTargets reads a patch file named on the command line', () => {
  const root = mkdtempSync(join(tmpdir(), 'shell-writes-'))
  mkdirSync(join(root, 'tmp'))
  writeFileSync(join(root, 'tmp/fix.patch'), '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n')
  assert.deepEqual(shellWriteTargets('git apply tmp/fix.patch', root), ['src/a.ts'])
  assert.deepEqual(shellWriteTargets('patch -p1 < tmp/fix.patch', root), ['src/a.ts'])
})

test('shellWritePaths gives absolute paths, resolved from the session cwd, inside the project or not', () => {
  assert.deepEqual(shellWritePaths("sed -i 's/a/b/' ../wt/src/a.ts", '/base/repo'), ['/base/wt/src/a.ts'])
  assert.deepEqual(shellWritePaths('echo x > /base/wt/src/a.ts', '/base/repo'), ['/base/wt/src/a.ts'])
  assert.deepEqual(shellWritePaths("cd ../wt && sed -i 's/a/b/' src/a.ts", '/base/repo'), ['/base/wt/src/a.ts'])
  assert.deepEqual(shellWriteTargets("sed -i 's/a/b/' a.ts", '/repo', '/repo/src'), ['src/a.ts'])
  assert.deepEqual(shellWritePaths("sed -E -i 's/a/b/' x.ts", '/r'), ['/r/x.ts'])
  assert.deepEqual(shellWritePaths("sed -i '' 's/a/b/' x.ts", '/r'), ['/r/x.ts'])
  assert.deepEqual(shellWritePaths("perl -i -pe 's/a/b/' x.ts", '/r'), ['/r/x.ts'])
})

test('the screen resolves relative paths from PROBITY_SESSION_CWD when the hook sets it', async (t) => {
  const saved = process.env.PROBITY_SESSION_CWD
  t.after(() => {
    if (saved === undefined) delete process.env.PROBITY_SESSION_CWD
    else process.env.PROBITY_SESSION_CWD = saved
  })
  process.env.PROBITY_SESSION_CWD = '/repo/src'
  await assertBlocked("sed -i 's/a/b/' a.ts", 'src/a.ts')
  process.env.PROBITY_SESSION_CWD = '/elsewhere'
  await assertAllowed("sed -i 's/a/b/' src/a.ts")
  process.env.PROBITY_SESSION_CWD = 'relative/is/ignored'
  await assertBlocked("sed -i 's/a/b/' src/a.ts", 'src/a.ts')
})

test('withShellWriteScreen screens every files-scoped block and can be switched off', async () => {
  const entries: RuleEntry[] = [{ files: ['src/core/**'], rules: [] }]
  const screened = withShellWriteScreen(entries, { root: ROOT })
  assert.equal(screened.length, 2)
  const screen = screened[0]
  assert.equal(typeof screen, 'function')
  const blocked = await (screen as Function)({ kind: 'command', command: "sed -i 's/a/b/' src/core/x.ts" })
  assert.equal(blocked.kind, 'violation')
  const allowed = await (screen as Function)({ kind: 'command', command: "sed -i 's/a/b/' src/ui/x.ts" })
  assert.equal(allowed.kind, 'pass')
  assert.equal(withShellWriteScreen(entries, { root: ROOT, enabled: false }).length, 1)
})

test('every preset puts the screen first, with an opt-out', async () => {
  const sed = { kind: 'command' as const, command: "sed -i 's/a/b/' src/x.ts" }
  const js = jsRuleEntries()
  assert.equal(typeof js[0], 'function')
  assert.equal((await (js[0] as Function)(sed)).kind, 'violation')
  assert.notEqual(typeof jsRuleEntries({ shellWriteScreen: false })[0], 'function')

  const kmp = kmpRuleEntries(ROOT)
  const kmpSed = { kind: 'command' as const, command: "sed -i 's/a/b/' shared/src/commonMain/kotlin/A.kt" }
  assert.equal((await (kmp[0] as Function)(kmpSed)).kind, 'violation')
  assert.equal(kmpRuleEntries(ROOT, { shellWriteScreen: false }).length, kmp.length - 1)
  assert.equal(kotlinRuleEntries(ROOT, { shellWriteScreen: false }).length, kotlinRuleEntries(ROOT).length - 1)

  const swift = swiftRuleEntries(ROOT)
  const swiftSed = { kind: 'command' as const, command: "sed -i '' 's/a/b/' AcceptanceTests/Specs/A.swift" }
  assert.equal((await (swift[0] as Function)(swiftSed)).kind, 'violation')
  assert.equal(swiftRuleEntries(ROOT, { shellWriteScreen: false }).length, swift.length - 1)
})

test("decodes ANSI-C $'…' quoting into the word (#191)", () => {
  const [simple] = parseShell("echo $'a\\nb\\t\\'c\\\\ \\x41\\101\\u00e9' \"$'kept'\"")
  assert.deepEqual(simple!.words, ['echo', "a\nb\t'c\\ AAé", "$'kept'"])
})

test("decodes $'…' edge cases as bash does: out-of-range \\U, NUL, \\cX, raw bytes", () => {
  const words = (command: string) => parseShell(command)[0]!.words
  assert.deepEqual(words("echo $'a\\U110000b' $'\\UFFFFFFFF'"), ['echo', 'a\\U110000b', '\\UFFFFFFFF'])
  assert.deepEqual(words("echo $'src/a.ts\\0junk' $'b.ts\\x00x' $'c.ts\\c@d'"), ['echo', 'src/a.ts', 'b.ts', 'c.ts'])
  assert.deepEqual(words("echo $'x\\cJy'"), ['echo', 'x\ny'])
  assert.deepEqual(words("echo $'caf\\303\\251.ts' $'\\xc3\\xa9'"), ['echo', 'café.ts', 'é'])
})

test("blocks a $'…' write target cut at its NUL, as bash writes it", async () => {
  await assertBlocked("echo hi > $'src/a.ts\\0x'", 'writes src/a.ts,')
})

test("closes a $'…' string after \\c\\\\ and \\c\\' as bash does, so the redirect is still seen", async () => {
  await assertBlocked("echo $'\\c\\\\' > src/a.ts", 'writes src/a.ts,')
  assert.deepEqual(parseShell("echo $'\\c\\'x' y")[0]!.words, ['echo', '\x07x', 'y'])
})

// #219: Edit and Write can't write binary, and no content rule can judge
// it, so a binary asset (an image, font, audio or video file) copied in
// from the shell is let through. #223: only a regular file is, never a
// directory with a binary-looking name.
function assetTree() {
  const root = mkdtempSync(join(tmpdir(), 'probity-assets-'))
  const assets = mkdtempSync(join(tmpdir(), 'probity-downloads-'))
  mkdirSync(join(root, 'src/res/existing.png'), { recursive: true })
  for (const name of ['step1.png', 'a.WEBP', 'x.jpg', 'f.ttf', 'icon.ico', 'clip.mp4', 'doc.pdf', 'logo.svg', 'Foo.kt']) {
    writeFileSync(join(assets, name), 'bytes')
  }
  mkdirSync(join(assets, 'evil.png'))
  writeFileSync(join(assets, 'evil.png', 'Evil.kt'), 'class Evil')
  const screen = forbidShellWritesToScopedFiles({ root, scopes: [['src/**']] })
  const kind = async (command: string) => (await screen({ kind: 'command', command })).kind
  return { root, assets, kind }
}

test('lets a binary asset into a scoped path from the shell (#219)', async () => {
  const { assets: d, kind } = assetTree()
  for (const command of [
    `cp ${d}/step1.png src/commonMain/composeResources/drawable/setup_step_1.png`,
    `sips -Z 264 ${d}/step1.png --out src/commonMain/composeResources/drawable/setup_step_2.png`,
    `cp ${d}/a.WEBP src/res/b.WEBP && mv ${d}/x.jpg src/res/y.jpeg && cp ${d}/f.ttf src/font/f.ttf`,
    `cp ${d}/icon.ico src/app.ico; cp ${d}/clip.mp4 src/media/clip.mp4; cp ${d}/doc.pdf src/docs/doc.pdf`,
    // Into an existing directory, the file keeps its own (binary) name.
    `cp ${d}/step1.png src/res/existing.png/`,
    // A redirect writes one file.
    `curl -s https://example.com/i.png > src/res/i.png`,
  ]) {
    assert.equal(await kind(command), 'pass', command)
  }
})

test('still blocks a text file written alongside a binary asset (#219)', async () => {
  const { assets: d, kind } = assetTree()
  assert.equal(await kind(`cp ${d}/step1.png src/res/a.png && echo x > src/Main.kt`), 'violation')
  // SVG is text: the write tool can write it, and the rules can judge it.
  assert.equal(await kind(`cp ${d}/logo.svg src/res/logo.svg`), 'violation')
})

test('blocks a directory with a binary-looking name (#223)', async () => {
  const { assets: d, kind } = assetTree()
  for (const command of [
    // A directory named *.png, copied or moved in whole.
    `cp -R ${d}/evil.png src/test/kotlin/`,
    `cp -R ${d}/evil.png src/test/kotlin/evil.png`,
    `mv ${d}/evil.png src/test/kotlin/evil.png`,
    `rsync -a ${d}/evil.png src/test/kotlin/`,
    `ln -s ${d}/evil.png src/test/kotlin/evil.png`,
    // A directory made in the same command, before the copy runs.
    `mkdir -p src/d.png && cp ${d}/Foo.kt src/d.png`,
    `install -d src/d.png && cp ${d}/Foo.kt src/d.png`,
    // A source the hook can't see yet.
    `cp ${d}/missing.png src/res/missing.png`,
    // A path an interpreter script names.
    `python3 -c "import shutil; shutil.copytree('${d}/evil.png', 'src/d.png')"`,
    // A redirect into an existing directory with a binary name.
    `echo x > src/res/existing.png`,
  ]) {
    assert.equal(await kind(command), 'violation', command)
  }
})

test('a tee to several binary-named paths is still screened (#223)', async () => {
  const { kind } = assetTree()
  assert.equal(await kind('echo x | tee /tmp/elsewhere.log src/b.png'), 'violation')
})

// #221: a path is matched where the write lands, not where it is written.
// A symlink at an excluded or binary-exempt path, or outside the project,
// can stand in for an in-scope file, so links resolve before matching, and
// an `ln` (or `cp -s`/`cp -l`/`link`) whose target is in scope is refused.
function linkTree() {
  // mkdtemp under os.tmpdir() is behind /var -> /private/var on macOS: the
  // root as given is not its realpath, as in the commit-target fix.
  const root = mkdtempSync(join(tmpdir(), 'probity-links-'))
  const outside = mkdtempSync(join(tmpdir(), 'probity-links-out-'))
  const d = mkdtempSync(join(tmpdir(), 'probity-links-assets-'))
  writeFileSync(join(d, 'step1.png'), 'bytes')
  for (const dir of ['src/main', 'src/build', 'src/res', 'spikes']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'src/main/Foo.kt'), 'class Foo')
  writeFileSync(join(root, 'spikes/notes.txt'), 'notes')
  symlinkSync('../main/Foo.kt', join(root, 'src/build/a.png'))
  symlinkSync('../main/Foo.kt', join(root, 'src/res/x.png'))
  symlinkSync('../src/main/Foo.kt', join(root, 'spikes/a.txt'))
  symlinkSync('../src/main', join(root, 'spikes/dir'))
  symlinkSync('../src/main/New.kt', join(root, 'spikes/dangling.txt'))
  symlinkSync('notes.txt', join(root, 'spikes/self.txt'))
  symlinkSync(join(root, 'src/main/Foo.kt'), join(outside, 'x'))
  const rule = forbidShellWritesToScopedFiles({ root, scopes: [['src/**', '!**/build/**']] })
  const kind = async (command: string) => {
    const previous = process.env.PROBITY_SESSION_CWD
    process.env.PROBITY_SESSION_CWD = root
    try {
      return (await rule({ kind: 'command', command })).kind
    } finally {
      if (previous === undefined) delete process.env.PROBITY_SESSION_CWD
      else process.env.PROBITY_SESSION_CWD = previous
    }
  }
  const write = async (path: string) => (await rule({ kind: 'write', path: join(root, path), content: 'x' })).kind
  return { root, outside, d, kind, write }
}

test('blocks a shell write through a symlink that resolves into scope (#221)', async () => {
  const { outside, d, kind } = linkTree()
  for (const command of [
    'cat > src/build/a.png <<EOF\nclass Evil\nEOF', // an excluded path
    'echo x > spikes/a.txt', // an out-of-scope path
    'echo x > src/res/x.png', // a binary-exempt name
    `cp ${d}/step1.png src/res/x.png`, // a binary copy onto the link
    'echo x > spikes/dir/New.kt', // a new file under a directory link
    'echo x > spikes/dangling.txt', // a link to a file that doesn't exist yet
    `echo x > ${outside}/x`, // a link outside the project
  ]) {
    assert.equal(await kind(command), 'violation', command)
  }
})

test('blocks an ln whose target is in scope, wherever the link goes (#221)', async () => {
  const { root, outside, kind } = linkTree()
  for (const command of [
    'ln -s ../main/Foo.kt src/build/b.png; cat /tmp/evil > src/build/b.png',
    'cd src/main && ln -s Foo.kt x.png', // the issue comment's form
    'ln -sf ../src/main/Foo.kt spikes/b.txt',
    'ln src/main/Foo.kt spikes/hard.txt', // a hard link
    'ln -t spikes src/main/Foo.kt',
    'ln -s -t spikes ../src/main/Foo.kt',
    'ln -s ../src/main/Foo.kt ../spikes/notes.txt spikes/',
    `ln -s ${outside}/x spikes/y.txt`, // a link to a link into scope
    `cp -s ${root}/src/main/Foo.kt spikes/c.txt`,
    'cp -l src/main/Foo.kt spikes/c.txt',
    'link src/main/Foo.kt spikes/c.txt',
  ]) {
    assert.equal(await kind(command), 'violation', command)
  }
})

test('reads the attached target-directory forms of ln (#221)', async () => {
  const { kind } = linkTree()
  assert.equal(await kind('ln -s --target-directory=spikes ../src/main/Foo.kt; echo x > spikes/Foo.kt'), 'violation')
  assert.equal(await kind('ln -s -tspikes ../src/main/Foo.kt; echo x > spikes/Foo.kt'), 'violation')
})

test('a write through a link whose target the command text hides is denied (#221)', async () => {
  const { kind } = linkTree()
  assert.equal(await kind('ln -s "$PWD/src/main/Foo.kt" spikes/p.txt; echo x > spikes/p.txt'), 'violation')
  assert.equal(await kind('ln -s "$(pwd)/src/main" spikes/q; echo x > spikes/q/New.kt'), 'violation')
  // Making such a link without writing through it is left to later checks.
  assert.equal(await kind('ln -s "$HOME/notes.txt" spikes/r.txt'), 'pass')
})

test('a binary asset copied through a directory link stays an asset (#221)', async () => {
  const { root, d } = linkTree()
  symlinkSync('../src/res', join(root, 'spikes/res'))
  const rule = forbidShellWritesToScopedFiles({ root, scopes: [['src/**']] })
  const result = await rule({ kind: 'command', command: `cp ${d}/step1.png ${root}/spikes/res/new.png` })
  assert.equal(result.kind, 'pass')
})

test('maps a write beneath a link the same command makes onto its target (#221)', async () => {
  const { kind } = linkTree()
  assert.equal(await kind('ln -s ../src/main spikes/d2 && echo x > spikes/d2/New.kt'), 'violation')
  assert.equal(await kind('ln -s ../src spikes/d3; cd spikes/d3/main; echo x > New.kt'), 'violation')
})

test('allows links and writes that stay out of scope (#221)', async () => {
  const { d, kind } = linkTree()
  for (const command of [
    'echo x > spikes/self.txt', // a link to an out-of-scope file
    'ln -s notes.txt spikes/other.txt',
    'ln -s ../../spikes/notes.txt src/build/n.txt', // into an excluded path, target out of scope
    'echo x > spikes/new.txt',
    `cp ${d}/step1.png src/res/real.png`, // a real binary asset still passes
    'echo x > src/build/out.txt', // excluded, no link
  ]) {
    assert.equal(await kind(command), 'pass', command)
  }
  assert.equal(await kind('echo x > src/main/Foo.kt'), 'violation')
})

test('blocks the write tool through a link into scope; plain paths pass (#221)', async () => {
  const { write } = linkTree()
  for (const path of ['src/build/a.png', 'spikes/a.txt', 'spikes/dir/New.kt', 'spikes/dangling.txt']) {
    assert.equal(await write(path), 'violation', path)
  }
  // Paths with no link into scope are left to the content rules.
  for (const path of ['spikes/notes.txt', 'spikes/self.txt', 'src/main/Foo.kt', 'src/build/out.txt']) {
    assert.equal(await write(path), 'pass', path)
  }
})
