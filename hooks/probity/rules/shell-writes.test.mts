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
    'f=sdk/platform/src/jvmMain/kotlin/com/example/PlatformPushReader.kt',
    `python3 - "$f" <<'EOF'`,
    'import sys',
    'p = sys.argv[1]',
    's = open(p).read()',
    "open(p, 'w').write(s.replace('!!', '?: return'))",
    'EOF',
  ].join('\n')
  await assertBlocked(command, 'sdk/platform/src/jvmMain/kotlin/com/example/PlatformPushReader.kt')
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

// #237: perl switches bundled with a record separator (`-0pi`, `-0777pi`)
// weren't seen as in-place, so the edit passed unscreened.
test('blocks perl -i bundled with -0, with the target in a variable', async () => {
  await assertBlocked("perl -0pi -e 's/a/b/' src/a.ts", 'src/a.ts')
  await assertBlocked("f=src/a.ts && perl -0pi -e 's/a/b/' \"$f\"", 'src/a.ts')
  await assertBlocked("perl -0777pi -e 's/a/b/g' src/a.ts", 'src/a.ts')
  await assertBlocked("perl -0pie 's/a/b/' src/a.ts", 'src/a.ts')
  assert.deepEqual(shellWritePaths("perl -0pi -e 's/a/b/' a.kt b.kt", '/r'), ['/r/a.kt', '/r/b.kt'])
  // perl reads `-0pie` as -i with the backup suffix `e`: the script
  // argument is then a script file, and the target is still screened.
  assert.ok(shellWritePaths("perl -0pie 's/a/b/' a.kt", '/r').includes('/r/a.kt'))
})

test('blocks perl -i after -l with digits, and keeps a file after a module switch ending in e', async () => {
  assert.deepEqual(shellWritePaths("perl -l12pi -e 's/a/b/' a.kt", '/r'), ['/r/a.kt'])
  assert.deepEqual(shellWritePaths("perl -pe 's/a/b/' -i -Mautodie a.kt", '/r'), ['/r/a.kt'])
  assert.deepEqual(shellWritePaths("perl -i -pe 's/a/b/' -Mfeature a.kt", '/r'), ['/r/a.kt'])
})

test('a perl module or include switch holding an i is not in-place', () => {
  assert.deepEqual(shellWritePaths("perl -Mlib=x -ne 'print' src/a.ts", '/r'), [])
  assert.deepEqual(shellWritePaths("perl -Iinclude -ne 'print' src/a.ts", '/r'), [])
})

test('perl -0 without -i writes nothing', () => {
  assert.deepEqual(shellWritePaths("perl -0ne 'print' src/a.ts", '/r'), [])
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

test('sees a write after a substitution that only a text count of its parentheses ends in time (#385)', () => {
  // Shells disagree on where some of these end, so the write rules keep the
  // reading that shows the command after it.
  for (const command of [
    "A=$(echo \\$'a\\'); cp x src/a.ts; echo ')'",
    "A=$( (( y = 1<<2 ))\necho 1); cp x src/a.ts\necho '\n2\n)'",
    'A=$(cat <<EOF\nhi\nEOF)\ncp x src/a.ts\nB=$(cat <<EOF\nhi\nEOF\n)',
    'echo "$(cat <<\'EOF\'\n1) "; cp x src/a.ts; echo "\nEOF\n)"',
  ]) {
    assert.deepEqual(shellWriteTargets(command, '/repo'), ['src/a.ts'], command)
  }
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

// Issue #221: a symlink at an excluded path can point at an in-scope file,
// and a write through it lands there. The screen judges each path where it
// really lands. The project is a temp dir as mkdtemp names it (on macOS
// under /var, a symlink to /private/var), so the root's own spelling is
// exercised too.
function linkTree() {
  const root = mkdtempSync(join(tmpdir(), 'probity-links-'))
  const outside = mkdtempSync(join(tmpdir(), 'probity-outside-'))
  mkdirSync(join(root, 'src/core'), { recursive: true })
  mkdirSync(join(root, 'src/build'), { recursive: true })
  mkdirSync(join(root, 'spikes'), { recursive: true })
  writeFileSync(join(root, 'src/core/Foo.kt'), 'class Foo\n')
  writeFileSync(join(root, 'src/build/gen.kt'), 'class Gen\n')
  writeFileSync(join(outside, 'notes.txt'), 'x\n')
  writeFileSync(join(outside, 'pic.png'), 'bytes')
  symlinkSync('../core/Foo.kt', join(root, 'src/build/a.png'))
  symlinkSync('a.png', join(root, 'src/build/b.txt'))
  symlinkSync('../core/New.kt', join(root, 'src/build/new.png'))
  symlinkSync('../core', join(root, 'src/build/gen-dir'))
  symlinkSync('../src/core/Foo.kt', join(root, 'spikes/Foo.kt'))
  symlinkSync(join(outside, 'notes.txt'), join(root, 'src/build/out.txt'))
  symlinkSync(join(outside, 'notes.txt'), join(root, 'src/core/Link.kt'))
  const screen = forbidShellWritesToScopedFiles({ root, scopes: [['src/**', '!**/build/**', '!spikes/**']] })
  const judge = async (command: string) => screen({ kind: 'command', command })
  return { root, outside, judge }
}

async function blockedAs(judge: (command: string) => Promise<{ kind: string }>, command: string, path: string) {
  const result = await judge(command)
  assert.equal(result.kind, 'violation', command)
  assert.match((result as unknown as { reason: string }).reason, new RegExp(`writes ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`), command)
}

test('a shell write through an excluded symlink is judged as the in-scope file it lands on (#221)', async () => {
  const { judge, outside } = linkTree()
  await blockedAs(judge, 'echo x > src/build/a.png', 'src/core/Foo.kt')
  await blockedAs(judge, 'echo x | tee -a src/build/a.png', 'src/core/Foo.kt')
  await blockedAs(judge, 'echo x > spikes/Foo.kt', 'src/core/Foo.kt')
  // A binary-named link is not a binary asset when it lands on source.
  await blockedAs(judge, `cp ${outside}/pic.png src/build/a.png`, 'src/core/Foo.kt')
})

test('a plain excluded file is still excluded (#221)', async () => {
  const { judge } = linkTree()
  assert.equal((await judge('echo x > src/build/gen.kt')).kind, 'pass')
  assert.equal((await judge("sed -i 's/a/b/' src/build/gen.kt")).kind, 'pass')
})

test('a symlink chain is followed to its end (#221)', async () => {
  const { judge } = linkTree()
  await blockedAs(judge, 'echo x >> src/build/b.txt', 'src/core/Foo.kt')
})

test('a dangling symlink is judged as the file a write through it would create (#221)', async () => {
  const { judge } = linkTree()
  await blockedAs(judge, 'echo x > src/build/new.png', 'src/core/New.kt')
})

test('a new file under a symlinked directory is judged where it lands (#221)', async () => {
  const { judge, root } = linkTree()
  await blockedAs(judge, 'echo x > src/build/gen-dir/New.kt', 'src/core/New.kt')
  await blockedAs(judge, `echo x > ${root}/src/build/gen-dir/Foo.kt`, 'src/core/Foo.kt')
})

test('a link that lands outside the project keeps today\'s judgement (#221)', async () => {
  const { judge } = linkTree()
  assert.equal((await judge('echo x > src/build/out.txt')).kind, 'pass', 'excluded link to an outside file')
  await blockedAs(judge, 'echo x > src/core/Link.kt', 'src/core/Link.kt')
})

// Issue #148: an inline script that read a covered file and wrote somewhere
// else was refused as a write to the covered file, because every path a
// script with any write call named counted as written. Now the write calls'
// own targets count, when the script text shows them.
const FEATURE = 'src/features/login.feature'
const heredoc = (...lines: string[]) => ["python3 -I - <<'EOF'", ...lines, 'EOF'].join('\n')

test('an inline script that only reads a covered file and writes elsewhere is allowed (#148)', async () => {
  for (const read of [
    `text = open('${FEATURE}').read()`,
    `text = open('${FEATURE}', 'r').read()`,
    `text = open('${FEATURE}', 'rb').read().decode()`,
    `text = open('${FEATURE}', mode='r', encoding='utf-8').read()`,
    `text = open('${FEATURE}', encoding='utf-8', errors='replace').read()`,
    `from pathlib import Path\ntext = Path('${FEATURE}').read_text()`,
    `from pathlib import Path\nsrc = Path('${FEATURE}')\nwith src.open() as f:\n    text = f.read()`,
  ]) {
    await assertAllowed(heredoc('import json', read, "with open('/tmp/scenarios.json', 'w') as out:", '    json.dump(text.splitlines(), out)'))
  }
  await assertAllowed(heredoc(`text = open('${FEATURE}').read()`, "out = '/tmp/copy.feature'", "open(out, 'w').write(text)"))
  await assertAllowed(heredoc(`text = open('${FEATURE}').read()`, "print(text.upper(), file=open('/tmp/a.txt', 'a'))"))
  await assertAllowed(heredoc('import json, re', `text = open('${FEATURE}').read()`,
    "names = re.findall(r'Scenario: (.*)', text)", "json.dump(sorted(names), open('/tmp/names.json', 'w'), indent=2)"))
  await assertAllowed(`python3 -c "print(1)\nopen('/tmp/a', 'w').write(open('${FEATURE}').read())"`)
})

// #148 review: node and ruby scripts are never narrowed, so a script that
// reads a covered file and writes elsewhere is still refused, with the hint.
test('a node or ruby script that writes anything still counts every path it names (#148 review)', async () => {
  for (const command of [
    `node -e "const fs = require('fs'); fs.writeFileSync('/tmp/a.txt', fs.readFileSync('src/a.ts', 'utf8'))"`,
    `ruby -e "File.write('/tmp/a.txt', File.read('src/a.rb'))"`,
  ]) {
    const result = await verdict(command)
    assert.equal(result.kind, 'violation', command)
    assert.match((result as { reason: string }).reason, /Read tool/, command)
  }
})

test('each script write call to a covered file is still refused (#148)', async () => {
  const python: string[] = [
    `open('${FEATURE}', 'w').write(text)`,
    `open('${FEATURE}', 'a').write(text)`,
    `open('${FEATURE}', 'x').write(text)`,
    `open('${FEATURE}', 'r+').write(text)`,
    `open('${FEATURE}', mode='wb').write(text.encode())`,
    `import io\nio.open('${FEATURE}', 'w').write(text)`,
    `from pathlib import Path\nPath('${FEATURE}').write_text(text)`,
    `from pathlib import Path\nPath('${FEATURE}').write_bytes(text.encode())`,
    `from pathlib import Path\nwith Path('${FEATURE}').open('w') as f:\n    f.write(text)`,
    `import shutil\nshutil.copy('/tmp/new.feature', '${FEATURE}')`,
    `import shutil\nshutil.copyfile('/tmp/new.feature', '${FEATURE}')`,
    `import shutil\nshutil.move('${FEATURE}', '/tmp/old.feature')`,
    `import os\nos.replace('/tmp/new.feature', '${FEATURE}')`,
    `import os\nos.rename('${FEATURE}', '/tmp/old.feature')`,
    `import os\nos.remove('${FEATURE}')`,
    `import os\nos.unlink('${FEATURE}')`,
    `from pathlib import Path\nPath('${FEATURE}').unlink()`,
  ]
  for (const write of python) {
    await assertBlocked(heredoc("text = open('/tmp/notes.txt').read()", write), FEATURE)
  }
  for (const command of [
    `node -e "const fs = require('fs'); fs.writeFileSync('src/a.ts', fs.readFileSync('/tmp/a', 'utf8'))"`,
    `node -e "require('fs').appendFileSync('src/a.ts', 'x')"`,
    `node -e "require('fs').renameSync('src/a.ts', '/tmp/a.ts')"`,
    `node -e "require('fs').promises.writeFile('src/a.ts', 'x')"`,
    `ruby -e "File.write('src/a.ts', File.read('/tmp/a'))"`,
  ]) {
    await assertBlocked(command, 'src/a.ts')
  }
  // The command's own redirect still counts.
  await assertBlocked(heredoc(`print(open('${FEATURE}').read().upper())`).replace("- <<'EOF'", `- > ${FEATURE} <<'EOF'`), FEATURE)
  await assertBlocked(`python3 -c "print(open('/tmp/x').read())" >> src/a.ts`, 'src/a.ts')
})

test('a script that reads one covered file and writes another names only the written one (#148)', async () => {
  const result = await verdict(heredoc(`text = open('${FEATURE}').read()`, "open('src/features/copy.feature', 'w').write(text)"))
  assert.equal(result.kind, 'violation')
  const reason = (result as { reason: string }).reason
  assert.match(reason, /src\/features\/copy\.feature/)
  assert.doesNotMatch(reason, /login\.feature/)
})

test('a .feature file edited by a python heredoc is still refused (#148)', async () => {
  await assertBlocked(heredoc(
    'from pathlib import Path',
    `p = Path('${FEATURE}')`,
    "p.write_text(p.read_text().replace('Given a user', 'Given a signed-in user'))",
  ), FEATURE)
  await assertBlocked(heredoc(
    `path = '${FEATURE}'`,
    'with open(path) as f:',
    '    text = f.read()',
    "with open(path, 'w') as f:",
    "    f.write(text.replace('Scenario:', 'Scenario Outline:'))",
  ), FEATURE)
})

test('a script whose write target or mode the text does not show is still refused, naming the read route (#148)', async () => {
  for (const command of [
    heredoc(`text = open('${FEATURE}').read()`, "mode = 'w' if text else 'r'", `open('${FEATURE}', mode).write(text)`),
    heredoc('import sys', `text = open('${FEATURE}').read()`, "open(sys.argv[1], 'w').write(text)"),
    heredoc('import os', `text = open('${FEATURE}').read()`, "open(os.path.join('/tmp', 'x'), 'w').write(text)"),
    heredoc(`text = open('${FEATURE}').read()`, "out = '/tmp/a'", "out = '/tmp/b'", "open(out, 'w').write(text)"),
    heredoc(`text = open('${FEATURE}').read()`, "for out in ['/tmp/a']:", "    open(out, 'w').write(text)"),
    heredoc(`text = open('${FEATURE}').read()`, "open(f'/tmp/{text[:3]}', 'w').write(text)"),
  ]) {
    const result = await verdict(command)
    assert.equal(result.kind, 'violation', command)
    const reason = (result as { reason: string }).reason
    assert.match(reason, /login\.feature/, command)
    assert.match(reason, /Read tool/, command)
    assert.match(reason, /copy/, command)
  }
  // The #79 case: the target comes from sys.argv, so it is still found.
  assert.ok(shellWritePaths(`f=${FEATURE}\npython3 - "$f" <<'EOF'\nimport sys\np = sys.argv[1]\nopen(p, 'w').write('x')\nEOF`, ROOT)
    .includes(`${ROOT}/${FEATURE}`))
})

test('a write the screen could read from the script does not carry the read-route hint (#148)', async () => {
  const result = await verdict(heredoc(`open('${FEATURE}', 'w').write('x')`))
  assert.equal(result.kind, 'violation')
  assert.doesNotMatch((result as { reason: string }).reason, /Read tool/)
})

// The #148 review's confirmed bypasses of 5b6ec74: each script holds one
// write the old table recognised (W), which made the table trust the rest.
// Each must be refused. F is the covered file.
const F = FEATURE
const W = "open('/tmp/o', 'w').write('')"
const py = (...lines: string[]) => heredoc(W, ...lines)

test('#148 review: a write through a link the script makes is refused', async () => {
  await assertBlocked(py('import os', `os.symlink('${F}', '/tmp/l')`, "open('/tmp/l', 'w').write('x')"), F)
  await assertBlocked(py('import os', `os.link('${F}', '/tmp/l')`, "open('/tmp/l', 'w').write('x')"), F)
  await assertBlocked(`node -e "const fs = require('fs'); fs.symlinkSync('src/a.ts', '/tmp/l'); fs.writeFileSync('/tmp/l', 'x')"`, 'src/a.ts')
})

test('#148 review: writes the old table did not list are refused next to a known write', async () => {
  for (const lines of [
    ['import subprocess', `subprocess.run(['sed', '-i', '', 's/a/b/', '${F}'])`],
    ['from os import replace', `replace('/tmp/t', '${F}')`],
    ['from os import remove', `remove('${F}')`],
    ['from shutil import copy', `copy('/tmp/t', '${F}')`],
    ['import os as o', `o.replace('/tmp/t', '${F}')`],
    ['import os', `getattr(os, 'replace')('/tmp/t', '${F}')`],
    ['import os', `os . replace('/tmp/t', '${F}')`],
    ['import builtins', `getattr(builtins, 'open')('${F}', 'w').write('x')`],
    [`__import__('builtins').__dict__['open']('${F}', 'w').write('x')`],
    ['import io', `io.FileIO('${F}', 'w').write(b'x')`],
    ['from pathlib import Path', `Path('${F}').touch()`],
    ['import os', `os.truncate('${F}', 0)`],
    ['from pathlib import Path', `Path('/tmp/x').replace('${F}')`],
    [`exec("op" + "en('${F}', 'w').write('x')")`],
    ['from fileinput import input as fi', `for line in fi('${F}', inplace=True):`, '    print(line)'],
  ]) {
    await assertBlocked(py(...lines), F)
  }
  await assertBlocked(`node -e "const fs = require('fs'); fs.writeFileSync('/tmp/o', ''); fs.cpSync('/tmp/o', 'src/a.ts')"`, 'src/a.ts')
})

test('#148 review: an alias of a write is refused', async () => {
  await assertBlocked(py('f = open', `f('${F}', 'w').write('x')`), F)
  await assertBlocked(py('from pathlib import Path', `w = Path('${F}').write_text`, "w('x')"), F)
  await assertBlocked(py('from pathlib import Path', `sorted(['x'], key=Path('${F}').write_text)`), F)
})

test('#148 review: a backslash continuation is refused', async () => {
  await assertBlocked(py('open\\', `('${F}', 'w').write('x')`), F)
  await assertBlocked(py('import os', 'os.remove\\', `('${F}')`), F)
})

test('#148 review: a name reassigned in any form is not resolved', async () => {
  for (const reassign of [
    `q = p = '${F}'`,
    `if 1: p = '${F}'`,
    `x = 1; p = '${F}'`,
    `(p) = '${F}'`,
    `[p] = ['${F}']`,
    `p: str = '${F}'`,
    `globals()['p'] = '${F}'`,
    `exec("p='${F}'")`,
  ]) {
    await assertBlocked(heredoc("p = '/tmp/o'", reassign, "open(p, 'w').write('x')"), F)
  }
  await assertBlocked(`node -e "let p = '/tmp/o'; [p] = ['src/a.ts']; require('fs').writeFileSync(p, 'x')"`, 'src/a.ts')
  await assertBlocked(`node -e "var p = '/tmp/o'; globalThis.p = 'src/a.ts'; require('fs').writeFileSync(p, 'x')"`, 'src/a.ts')
  await assertBlocked(`ruby -e "p = '/tmp/o'; p.replace('src/a.rb'); File.write(p, 'x')"`, 'src/a.rb')
})

// #148 review 2: three bypasses of 87b59b5's allowlist, each next to an
// ordinary write W that trips the gate.
const wide = (text: string) => [...text].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)).join('')

test('#148 review 2: full-width identifiers, which Python normalises to ASCII, are refused', async () => {
  await assertBlocked(py(`f = ${wide('open')}('${F}', 'w')`, "f.write('x')"), F)
  await assertBlocked(heredoc("p = '/tmp/o'", `${wide('p')} = '${F}'`, "open(p, 'w').write('x')"), F)
  await assertBlocked(py('import os', `${wide('os')}.${wide('remove')}('${F}')`), F)
  await assertBlocked(py(`${wide('exec')}("open('${F}', 'w').write('x')")`), F)
})

test('#148 review 2: a script with an encoding declaration or a BOM is refused', async () => {
  const utf7 = `#+AAo-open(+ACI-${F}+ACI-,+ACI-w+ACI-).write(+ACI-x+ACI-)`
  await assertBlocked(heredoc('# coding: utf-7', W, utf7), F)
  await assertBlocked(heredoc('#!/usr/bin/env python3', '# -*- coding: utf-7 -*-', W, utf7), F)
  await assertBlocked(heredoc('# vim: set fileencoding=unicode_escape :', W, `#\\x0aopen(\\x22${F}\\x22, \\x22w\\x22).write(\\x22x\\x22)`), F)
  await assertBlocked(heredoc(`\ufeff${W}`, `open('${F}', 'w').write('x')`), F)
})

test('#148 review 2: a script the shell expands before python runs is refused', async () => {
  const payload = `$(printf 'open("%s", "w").write("x")' ${F})`
  await assertBlocked(['python3 - <<EOF', W, payload, 'EOF'].join('\n'), F)
  await assertBlocked(['python3 - <<EOF', W, `\`printf 'open("%s", "w").write("x")' ${F}\``, 'EOF'].join('\n'), F)
  await assertBlocked(`python3 - <<< "${W}\n${payload}"`, F)
  await assertBlocked(`python3 - <<< "${W}\n$CODE # ${F}"`, F)
  await assertBlocked(`python3 -c "${W}\n${payload}"`, F)
})

test('#148 review 2: a quoted heredoc with a literal $ in a string is still narrowed', async () => {
  await assertAllowed(heredoc(`text = open('${FEATURE}').read()`, "open('/tmp/price.txt', 'w').write('$5 ' + text)"))
})

// #148 review 3: python ends a line at a lone carriage return too, so a
// comment the screen read to the next \n hid a call after the \r.
test('#148 review 3: a call after a lone carriage return in a comment is refused', async () => {
  await assertBlocked(heredoc(`${W} # c\ropen('${F}', 'w').write('x')`), F)
  await assertBlocked(heredoc('import os', `${W} # c\ros.remove('${F}')`), F)
  await assertBlocked(`python3 -c "${W} # c\ropen('${F}', 'w').write('x')"`, F)
})

test('#148 review 3: an encoding declaration on a line a lone carriage return starts is refused', async () => {
  const utf7 = `x = 1 #+AAo-open(+ACI-${F}+ACI-,+ACI-w+ACI-).write(+ACI-x+ACI-)`
  await assertBlocked(heredoc(`#\r# coding: utf-7\r${W}\r${utf7}`), F)
})

test('#148 review 3: CRLF line endings are not lone carriage returns', async () => {
  await assertAllowed(heredoc(`text = open('${FEATURE}').read()\r`, "open('/tmp/copy.txt', 'w').write(text)\r"))
})

// #148 review 4: python runs one source (the -c argument, else the last
// heredoc), but the screen read every heredoc and -c argument joined, so
// one source could open a ''' string that hid the real write in another.
test('#148 review 4: a script with two heredocs is refused', async () => {
  await assertBlocked(
    ["python3 - <<'A' <<'B'", "x = '''", 'A', 'import os', `os.remove('${F}') #'''`, `${W}`, 'B'].join('\n'),
    F,
  )
})

test('#148 review 4: a -c script beside a heredoc is refused', async () => {
  await assertBlocked(
    [`python3 -c "import os\nos.remove('${F}') #'''\n${W}" <<'EOF'`, "x = '''", 'EOF'].join('\n'),
    F,
  )
})

test('#148 review 4: a single-source read-only script is still narrowed', async () => {
  await assertAllowed(heredoc(`text = open('${FEATURE}').read()`, "open('/tmp/copy.txt', 'w').write(text)"))
  await assertAllowed(`python3 -c "open('/tmp/copy.txt', 'w').write(open('${FEATURE}').read())"`)
  await assertAllowed(`python3 - <<< "open('/tmp/copy.txt', 'w').write(open('${FEATURE}').read())"`)
})

// #148 review 5: narrow only text python runs. With a `<` input file, a
// pipe into python, or a script-path operand, python runs something the
// screen can't see, and the heredoc is only its stdin (or ignored).
const READ_ONLY_BODY = [`text = open('${F}').read()`, "open('/tmp/copy.txt', 'w').write(text)"]

test('#148 review 5: a heredoc python does not run as its script is not narrowed', async () => {
  for (const first of [
    "python3 - <<'EOF' < /tmp/x.py",
    "cat /tmp/x.py | python3 - <<'EOF'",
    "python3 /tmp/x.py <<'EOF'",
    "python3 -m some.module <<'EOF'",
  ]) {
    await assertBlocked([first, ...READ_ONLY_BODY, 'EOF'].join('\n'), F)
  }
})

test('#148 review 5: arguments after - or -c are the script\'s, and still narrow', async () => {
  await assertAllowed(["python3 -I - /tmp/out.txt <<'EOF'", ...READ_ONLY_BODY, 'EOF'].join('\n'))
  await assertAllowed(`python3 -W ignore -c "open('/tmp/copy.txt', 'w').write(open('${F}').read())" extra-arg`)
  await assertAllowed(["python3 <<'EOF'", ...READ_ONLY_BODY, 'EOF'].join('\n'))
})

// #266: after a denial agents had to work out that nothing in the
// command ran, that each file needs its own write call, and how to get
// text a script computes into the write tool.
async function reasonOf(command: string): Promise<string> {
  const result = await verdict(command)
  assert.equal(result.kind, 'violation', command)
  return (result as { reason: string }).reason
}
const NOTHING_RAN = /Nothing in this command ran, so any other steps in it \(a branch switch, a build, a test\) still need running, without the write\./
const PER_FILE = /one call per file/
const SCRIPT_TEXT = /A script that works out the new text can print it, or write it outside the covered paths, for the Edit or Write tool to put in\./
const words = (text: string) => text.split(/\s+/).filter(Boolean).length

test('#266: a single-file sed -i denial says nothing ran, without the per-file or script sentences', async () => {
  const reason = await reasonOf('sed -i s/a/b/ src/a.ts')
  assert.match(reason, /^This shell command writes src\/a\.ts, which Probity's content rules cover\./)
  assert.match(reason, NOTHING_RAN)
  assert.doesNotMatch(reason, PER_FILE)
  assert.doesNotMatch(reason, SCRIPT_TEXT)
  // The old text was 53 words; the brief allows about 60 more.
  assert.ok(words(reason) <= 85, `${words(reason)} words: ${reason}`)
})

test('#266: a denial that writes several covered files asks for one call per file', async () => {
  const reason = await reasonOf('sed -i s/a/b/ src/a.ts src/b.ts')
  assert.match(reason, /^This shell command writes src\/a\.ts, src\/b\.ts, which/)
  assert.match(reason, /Make the change with the Edit or Write tool \(in Kiro, the write tool\), one call per file, so the rules can judge it\./)
  assert.match(reason, NOTHING_RAN)
})

test('#266: a denied inline script is told how to hand computed text to the write tool', async () => {
  const three = heredoc(...['a', 'b', 'c'].map((name) => `open('src/${name}.ts', 'w').write(make('${name}'))`))
  const reason = await reasonOf(three)
  assert.match(reason, /^This shell command writes src\/a\.ts, src\/b\.ts, src\/c\.ts, which/)
  assert.match(reason, SCRIPT_TEXT)
  assert.match(reason, PER_FILE)
  assert.match(reason, NOTHING_RAN)
  for (const command of [
    `node -e "require('fs').writeFileSync('src/a.ts', gen())"`,
    `python3 - "src/a.ts" <<'EOF'\nimport sys\nopen(sys.argv[1], 'w').write('x')\nEOF`,
  ]) {
    const single = await reasonOf(command)
    assert.match(single, SCRIPT_TEXT, command)
    assert.doesNotMatch(single, PER_FILE, command)
  }
  // Old texts: 53 words narrowed, 100 with the guessed-paths sentence; about 60 more is allowed.
  const narrowed = await reasonOf(heredoc("open('src/a.ts', 'w').write('x')"))
  assert.match(narrowed, SCRIPT_TEXT)
  assert.ok(words(narrowed) <= 113, `${words(narrowed)} words: ${narrowed}`)
  const node = await reasonOf(`node -e "require('fs').writeFileSync('src/a.ts', gen())"`)
  assert.ok(words(node) <= 160, `${words(node)} words: ${node}`)
})

test('#266: a write that is not the script\'s own gets no script sentence', async () => {
  for (const command of [
    `python3 -c "print(1)" >> src/a.ts`,
    'git checkout -b fix && cat >> src/a.ts <<EOF\nx\nEOF',
    'cp /tmp/a.ts src/a.ts && npm test',
  ]) {
    const reason = await reasonOf(command)
    assert.doesNotMatch(reason, SCRIPT_TEXT, command)
    assert.match(reason, NOTHING_RAN, command)
  }
})
