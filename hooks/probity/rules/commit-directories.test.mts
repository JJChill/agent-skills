// Issue #419: a `cd` counts wherever the command has it, so a commit is
// judged in the tree it is made in.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import * as target from './commit-target.ts'

const FROM = '/repo/main'
const WT = '/repo/wt'

/** Checks each directory a command may commit in: null for one its text doesn't show. */
function commitsIn(...shapes: [command: string, dirs: (string | null)[]][]) {
  const read = (target as Record<string, unknown>).commitDirectories as undefined | ((command: string, from: string) => (string | null)[])
  assert.equal(typeof read, 'function', 'commitDirectories is not exported')
  assert.deepEqual(shapes.map(([command]) => [command, read!(command, FROM)]), shapes)
}

test('git -C and --work-tree place that one commit (#419)', () => {
  commitsIn(
    [`git -C ${WT} commit -m x`, [WT]],
    [`git -C ${WT} log -1; git commit -m x`, [FROM]],
    ['cd /repo && git -c a=b -C wt commit -m x', [WT]],
    [`git --git-dir=${WT}/.git --work-tree=${WT} commit -m x`, [WT]],
    [`git --git-dir ${WT}/.git commit -m x`, [null]],
    [`GIT_WORK_TREE=${WT} git commit -m x`, [null]],
  )
})

test('a cd in a subshell ends with it after a shell keyword too (#388)', () => {
  commitsIn(
    [`{ (cd ${WT}); }; git commit -m x`, [FROM]],
    [`for d in a; do (cd ${WT} && ls); done; git commit -m x`, [FROM]],
    [`if (cd ${WT}); then git commit -m x; fi`, [FROM]],
    [`{ (cd ${WT} && git commit -m x); }`, [WT]],
  )
})

test('a cd target is read through the variables the command sets, else unknown (#419)', () => {
  const home = process.env.HOME!
  commitsIn(
    [`W=${WT}; cd "$W" && git commit -m x`, [WT]],
    [`export W=${WT}; cd "\${W}/a" && git commit -m x`, [`${WT}/a`]],
    ['cd "$PWD/a" && cd "$PWD/b" && git commit -m x', [`${FROM}/a/b`]],
    ['cd && git commit -m x', [home]],
    ['cd "$HOME/a" && git commit -m x', [`${home}/a`]],
    ['cd ~/a && git commit -m x', [`${home}/a`]],
    ['cd "$W" && git commit -m x', [null]],
    ['cd "$(pick)" && git commit -m x', [null]],
    ['cd `pick` && cd sub && git commit -m x', [null]],
    ['git -C "$W" commit -m x', [null]],
    [`cd "$W"; cd ${WT} && git commit -m x`, [WT]],
    [`cd "$W"; git -C ${WT} commit -m x`, [WT]],
    [`for d in /a ${WT}; do cd $d && git commit -m x; done`, ['/a', WT]],
  )
})

test('a cd that may not run leaves both directories, and an empty list none known (#419)', () => {
  commitsIn(
    [`cd /a || cd ${WT}; git commit -m x`, ['/a', WT]],
    [`if [ -d ${WT} ]; then cd ${WT} && git commit -m x; fi; git commit -m y`, [WT, FROM]],
    [`if ls; then cd /a; else cd ${WT}; fi; git commit -m x`, [WT, '/a']],
    ['for d in; do cd $d; git commit -m x; done', [null]],
  )
})

test('pushd, popd and cd - go back to where the shell was (#419)', () => {
  commitsIn(
    [`pushd ${WT} && git commit -m x`, [WT]],
    [`pushd ${WT}; popd; git commit -m x`, [FROM]],
    [`cd ${WT}; cd -; git commit -m x`, [FROM]],
    ['popd; git commit -m x', [null]],
    ['cd -; git commit -m x', [null]],
  )
})

test('$(git rev-parse --show-toplevel) is read, and what else can hide the directory is unknown (#419)', () => {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim()
  commitsIn(
    [`cd ${import.meta.dirname} && cd "$(git rev-parse --show-toplevel)" && git commit -m x`, [top]],
    [`cd ${import.meta.dirname}; T=$(git rev-parse --show-toplevel); cd "$T/a" && git commit -m x`, [`${top}/a`]],
    [`pushd ${WT}; pushd; git commit -m x`, [null]], // swaps the top two
    [`export GIT_DIR=${WT}/.git; git commit -m x`, [null]],
    [`env -C ${WT} git commit -m x`, [null]],
    [`eval "cd ${WT}"; git commit -m x`, [null]],
  )
})

test('a git commit in the arguments of another program is placed by its own options (#419)', () => {
  commitsIn(
    [`curl -d "$(cat <<'EOF'\nthen git commit it\nEOF\n)" http://x`, [FROM]],
    ['node s.js "$(git commit -m x)"', [FROM]],
    ['if [[ "$(git commit -m x 2>&1)" == *ok* ]]; then ls; fi', [FROM]],
    [`cd ${WT} && node s.js "$(node t.js "$(node u.js "$(node v.js "$(node w.js "$(node x.js "$(git commit)")")")")")"`, [WT]],
    [`timeout 60 git -C ${WT} commit -m x`, [WT]],
    [`sudo -u me git -C ${WT} commit -m x`, [WT]],
    [`echo x | xargs git -C ${WT} commit -m`, [WT]],
    [`echo git -C ${WT} commit | sh`, [WT]],
    [`env -i --chdir=${WT} git commit -m x`, [null]],
  )
})

test('a step that may not run leaves what was before it possible once its && list ends (#419)', () => {
  commitsIn(
    [`[ -d ${WT} ] && cd ${WT}; git commit -m x`, [WT, FROM]],
    [`[ -d ${WT} ] && cd ${WT} && git commit -m x`, [WT]],
    [`git worktree add ${WT} && cd ${WT} && git add . && git commit -m x; git push`, [WT]],
    [`[ -d ${WT} ] &&\n  cd ${WT} || exit 1; git commit -m x`, [WT]],
    [`([ -d ${WT} ] && cd ${WT}); git commit -m x`, [FROM]],
    [`export A=b && cd ${WT}; git commit -m x`, [WT]],
    [`W=/a; ls && W=${WT}; cd $W; git commit -m x`, [WT, '/a']],
  )
})

test('each arm of a case and each branch of an if starts afresh, and either may have run: directory and variables (#419)', () => {
  commitsIn(
    [`if ls; then W=/a; else W=${WT}; fi; cd $W; git commit -m x`, [WT, '/a']],
    [`case $x in a) cd /a;; (b) cd ${WT} && git commit -m x;; esac; git commit -m y`, [WT, FROM, '/a']],
    [`(cd ${WT}; case $x in a) ls;; esac; git commit -m x)`, [WT]],
  )
})

test('a glob, a changed variable or too many values are unknown, and the usual spellings are read (#419)', () => {
  commitsIn(
    ['cd ../w* && git commit -m x', [null]],
    ['for d in ../w?; do git -C $d commit -m x; done', [null]],
    ['cd ../{a,b} && git commit -m x', [null]],
    ['cd "app/[id]" && git commit -m x', [`${FROM}/app/[id]`]],
    ['W=/a; W+=/b; cd $W; git commit -m x', [null]],
    ['W=/a; read -r W < f; cd $W; git commit -m x', [null]],
    ['W=/a; unset W; cd $W; git commit -m x', [null]],
    [`W=/a; declare -r W=${WT}; cd $W && git commit -m x`, [WT]],
    [`f() { local W=${WT}; cd $W && git commit -m x; }; f`, [WT]],
    ['export GIT_DIR=x; unset GIT_DIR; git commit -m x', [FROM]],
    [`function f { cd ${WT}; }; f; git commit -m x`, [null]],
    ['cd "$(pwd)/a" && git commit -m x', [`${FROM}/a`]],
    ['git --git-dir=.git commit -m x', [FROM]],
  )
})

test('an assignment that may not run, and a loop that may not, leave what was before (#419)', () => {
  commitsIn(
    [`W=/a; ls || W=${WT}; cd $W; git commit -m x`, ['/a', WT]],
    [`[ "$1" = x ] && W=/a || W=${WT}; cd $W; git commit -m x`, ['/a', WT]],
    [`if ls; then W=${WT}; fi; cd $W; git commit -m x`, [WT, null]],
    [`while ls; do cd ${WT}; done; git commit -m x`, [WT, FROM]],
    [`for d in /a; do cd ${WT} && git commit -m x; done; git commit -m y`, [WT, FROM]],
  )
})

test('a step after || starts where any step before it may have failed (#419)', () => {
  commitsIn(
    [`git fetch && cd ${WT} && git diff --quiet || git commit -am x`, [FROM, WT]],
    [`cd ${WT} && git diff --quiet || git commit -am x`, [WT]],
    [`ls && cd ${WT} || (git commit -m x)`, [FROM]],
    [`ls && cd /a && ls && cd ${WT}; git commit -m x`, [WT, FROM, '/a']],
  )
})

test('brackets that do not balance inside a substitution end the reading, not the hook (#419)', () => {
  commitsIn(
    [`curl http://x -d "$(cat <<'EOF'\nthen git commit it (see below\nEOF\n)"`, [FROM]],
    [`timeout 60 git -C ${WT} commit -m "$(cat <<'EOF'\nfix: git commit (a\nEOF\n)"`, [WT]],
    [`node s.js "$(git commit -m 'fix: x (y')"`, [FROM]],
    ['node s.js "`git commit"', [FROM]],
    [`cd ${WT} && ${'foo "$('.repeat(20)}git commit${')" | sh'.repeat(20)}`, [WT]],
  )
})

test('past 64 possible directories, none is known (#419)', () => {
  const words = Array.from({ length: 70 }, (_, k) => `w${k}`).join(' ')
  commitsIn(
    [`for d in ${words}; do cd $d; git commit -m x; done`, [null]],
    ['for d in a b c d e; do cd $d; cd $d; cd $d; git commit -m x; done', [null]],
    [`W=/ab; ${'W=$W$W; '.repeat(12)} cd $W; git commit -m x`, [null]], // longer than a path can be
  )
})

test('a commit is placed exactly where the text settles it (#419)', () => {
  commitsIn(
    // A substitution is cut out whole, not wherever its text recurs.
    [`bash -c "cd /r/update-date && git commit -m \\"$(date)\\""`, ['/r/update-date']],
    ['sh -c "cd $(pwd)/../wt && git commit -m x"', [WT]],
    // Inside a subshell or a \`then\`, the steps before it did work.
    [`npm test && (cd ${WT}; git commit -m x)`, [WT]],
    [`if [ -d ${WT} ] && cd ${WT}; then git commit -m x; fi`, [WT]],
    ['case $x in\\n (a) cd /a;;\\n (b) cd /b;;\\nesac; git commit -m x'.replaceAll('\\n', '\n'), ['/b', FROM, '/a']],
    ['function f { echo hi; }; git commit -m x', [FROM]],
    // A new temporary directory is no worktree of this repository.
    ['T=$(mktemp -d) && cd "$T" && git init && git commit -m x', ['/dev/null/mktemp']],
  )
})

test('text that another program runs starts where that program does (#419)', () => {
  commitsIn(
    [`bash -c "cd ${WT} && git commit -m x"`, [WT]],
    [`cd ${WT} && sh -c "git commit -m x"`, [WT]],
    [`cat <<'EOF' | sh\ncd ${WT}\ngit commit -m x\nEOF`, [WT]],
    [`echo "$(cd ${WT} && git commit -m x)"; git commit -m y`, [WT, FROM]],
    [`cd ${WT} && echo x | xargs git commit -m`, [WT]],
  )
})

test('a cd in a subshell moves only what runs in it (#419)', () => {
  commitsIn(
    [`(cd ${WT} && git commit -m x) | tail -1`, [WT]],
    [`(cd ${WT} && ls); git commit -m x`, [FROM]],
    [`(cd ${WT}; (cd /a; ls); git commit -m x)`, [WT]],
    [`f() { ls; }; (cd ${WT}); git commit -m x`, [FROM]],
    [`ls (a|b); cd ${WT}; git commit -m x`, [WT]],
  )
})

test('a commit is in the directory of the cd before it, wherever that cd is (#419)', () => {
  commitsIn(
    ['git status', []],
    ['git commit -m x', [FROM]],
    [`cd ../wt && git add . && git commit -m x`, [WT]],
    [`export A=b; cd ${WT} && git commit -m x`, [WT]],
    [`A=b cd -P -- "${WT}"\ngit commit -m x`, [WT]],
    [`git commit -m "x; cd /elsewhere && y"; cd ${WT}`, [FROM]],
  )
})
