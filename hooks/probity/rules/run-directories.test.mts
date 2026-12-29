// Issue #421: a test run in one worktree counted for a commit in another
// unless its command started with an absolute `cd`.
import assert from 'node:assert/strict'
import test from 'node:test'

import { runDirectories, type Known } from './commit-target.ts'

const FROM = '/repo/main'
const WT = '/repo/wt'
const runs = (text: string) => /\b(?:npm|gradlew)\b.*\btest\b/.test(text)
const runsIn = (...rows: [string, Known[][]][]) => {
  assert.deepEqual(
    rows.map(([command]) => [command, runDirectories(command, [FROM], runs)]),
    rows,
  )
}

test('a test run is placed by every step before it (#421)', () => {
  runsIn(
    ['npm test', [[FROM]]],
    [`export CI=1; cd ${WT} && npm test 2>&1 | tail -5`, [[WT]]],
    ['cd ../wt && npm test', [[WT]]],
    [`(cd ${WT} && npm test); npm test`, [[WT], [FROM]]],
    [`[ -d ${WT} ] && cd ${WT}; npm test`, [[WT, FROM]]],
    ['cd "$DIR" && npm test', [[null]]],
    ['ls', []],
  )
})

test('a run inside a substitution or another shell is placed there, and text that is only data is no run (#421)', () => {
  runsIn(
    [`out=$(cd ${WT} && npm test); echo "$out"`, [[WT]]],
    [`bash -c "cd ${WT} && npm test"`, [[WT]]],
    [`echo "cd ${WT}; npm test" | sh`, [[WT]]],
    [`cat <<'E' | sh\ncd ${WT}; npm test\nE`, [[WT]]],
    [`cat <<E\n$(cd ${WT}; npm test)\nE`, [[WT]]],
    [`notify "$(cd ${WT} && npm test)"`, [[WT]]],
    ['T="npm test"', [[null]]],
    [`cd ${WT}; echo "npm test"; cd ${FROM}; npm test`, [[FROM]]],
    // Read as a run only as a whole: wherever its steps are.
    [`cd ${WT} && npm run x; cd ${FROM}; ls test`, [[WT, FROM]]],
  )
})

test('each runner the presets know is placed by its own option (#421)', () => {
  const commands = [
    `pnpm --dir ${WT} test`, `pnpm -C ${WT} test`, `yarn --cwd ${WT} test`, `bun --cwd ${WT} test`,
    `npx vitest --root ${WT}`, `npx jest --rootDir=${WT}`, `gradle -p ${WT} test`, `gradle --project-dir ${WT} test`,
    `swift test --package-path ${WT}`, `xcodebuild test -project ${WT}`, `xcodebuild test -workspace ${WT}`,
    `make -C ${WT} test`, `make --directory=${WT} test`,
    // A value attached to a short option, and options read by the runner under a package manager.
    `gradle -p${WT} test`, `make -C${WT} test`, `npx vitest -r ${WT}`, `npx vitest --dir ${WT}`, `npx jest -c ${WT}`,
    `npx --prefix ${WT} vitest`, `npm test -- --root ${WT}`,
    // The project's root wins over a folder of tests or a config file, which may be inline.
    `npx vitest --dir sub --root ${WT}`, `npx jest -c /tmp/jest.json --rootDir ${WT}`, `npx jest --config ${WT}`,
    `cd ${WT} && npx jest -c '{"testEnvironment":"node","verbose":true}'`,
  ]
  const anyRun = (text: string) => /test|vitest|jest/.test(text)
  assert.deepEqual(
    commands.map((command) => [command, runDirectories(command, [FROM], anyRun)]),
    commands.map((command) => [command, [[WT]]]),
  )
})

test("a runner's own directory option places its run (#421)", () => {
  runsIn(
    [`npm --prefix ${WT} test`, [[WT]]],
    ['npm test --prefix=../wt', [[WT]]],
    [`CI=1 timeout 60 npm -C ${WT} test`, [[WT]]],
    ['npm test -- --prefix /x', [[FROM]]],
    ['./gradlew -p ../wt test', [[WT]]],
    ['../wt/gradlew --project-dir "$DIR" test', [[null]]],
    [`env -C ${WT} npm test`, [[null]]],
  )
})
