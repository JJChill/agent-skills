# Rule catalogue

Every rule the presets wire, the skill it enforces, and how. The rules ship in the [`@jjchill/probity-rules`](https://www.npmjs.com/package/@jjchill/probity-rules) package: presets under [`presets/`](../presets/), rule modules under [`rules/`](../rules/). Language-neutral gates live in [`rules/gates.ts`](../rules/gates.ts) and take every language-shaped decision (test-command shape, ambient-call shape) as a pattern option; the Kotlin preset re-exports them with JVM/Gradle defaults.

Back to the [overview](../../PROBITY.md).

| Rule | Skill it enforces | Kind |
|---|---|---|
| [`enforceTdd()`](#enforcetdd) | test-driven-development | AI |
| [`forbidContentPattern(KNOWN_INFRASTRUCTURE_IMPORTS)`](#forbidcontentpatternknown_infrastructure_imports) | ports-and-adapters | Deterministic |
| [`enforcePortsBoundary()`](#enforceportsboundary) | ports-and-adapters | AI |
| [`enforceAdapterObservability()`](#enforceadapterobservability) | ports-and-adapters, observability-and-instrumentation | AI |
| [`enforceThinDrivingAdapter()` + `forbidNewDomainDiscriminantChecks()`](#enforcethindrivingadapter--forbidnewdomaindiscriminantchecks) | ports-and-adapters, frontend-ui-engineering | AI + deterministic screen |
| [`forbidInternalModuleMocks()`](#forbidinternalmodulemocks) | ports-and-adapters | Deterministic |
| [`enforceLayeredImports()`](#enforcelayeredimports) | ports-and-adapters, frontend-ui-engineering | Deterministic, opt-in |
| [`enforceAcceptanceLanguage()`](#enforceacceptancelanguage) | acceptance-testing, ubiquitous-language | AI |
| [`requireSpecBackedAcceptanceTest()`](#requirespecbackedacceptancetest) | acceptance-testing, specification-by-example | Deterministic |
| [`requireGreenTestRun()`](#requiregreentestrun) | test-driven-development, `/build`, `/ship` | Deterministic |
| [`forbidNewAmbientEffects()`](#forbidnewambienteffects) | ports-and-adapters | Deterministic |
| [`surfaceRemovedStringUsage()`](#surfaceremovedstringusage) | frontend-ui-engineering, acceptance-testing | Deterministic |
| [`withMutationProbe()` + `enforceProbeReversion()`](#withmutationprobe--enforceprobereversion) | acceptance-testing (mutation checks) | Deterministic |
| [`enforceControlledPreconditions()`](#enforcecontrolledpreconditions) | acceptance-testing (controlled preconditions) | AI |
| [`withInverseScenarioGuidance()`](#withinversescenarioguidance) | test-driven-development, acceptance-testing | Deterministic wrapper |
| [`withCharacterizationTest()` + `enforceCharacterizationResolution()`](#withcharacterizationtest--enforcecharacterizationresolution) | test-driven-development, acceptance-testing | Deterministic |
| [`withJudgeFailureDiagnostics()`](#withjudgefailurediagnostics) | test-driven-development | Deterministic wrapper |

Rules documented with their options elsewhere: the [spec↔test traceability](options.md#spectest-traceability) rules, [review record and routing](options.md#review-record-requirereviewrecord), the [shell-write screen](options.md#shell-writes-to-scoped-files-shellwritescreen), and the [forwarding-only adapter](options.md#vendor-adapters-only-a-live-session-can-exercise-vendoradapterglobs) judge.

## `enforceTdd()`

Probity's built-in; `enforceJsTdd()` in the JS preset, `enforceKotlinTdd()` in the Kotlin presets.

- **AI-validated:** every production write must address an observed failing test, minimally.
- Refactor debts block the next red.
- The Kotlin specifics (fast paths, extraction under green, `TODO()` reds) are in the [Kotlin presets page](presets/kotlin.md#the-kotlin-tdd-gate).
- **Trace notes on a judged Kotlin test write.** When the single-test fast path reads a Kotlin test write but sends it to the judge, a passing verdict carries `kotlin-fast-path-declined:<reason>`, naming the first check it failed (the [list](presets/kotlin.md#the-kotlin-tdd-gate)), or `kotlin-fast-path-unavailable` when the fast path couldn't read it.

## `forbidContentPattern(KNOWN_INFRASTRUCTURE_IMPORTS)`

Deterministic: known framework, vendor and OS-I/O imports never enter core code. Caught free, before any AI call.

- **Every load form:** `from '<x>'` (imports and re-exports), a side-effect `import '<x>'`, a dynamic `import('<x>')` and `require('<x>')`. A method with one of those names (`loader.import('fs')`, `x.require('fs')`) doesn't count.
- **Subpaths count:** `fs/promises`, `node:fs/promises`, `node:child_process`, `express/lib/router`. A look-alike package (`fs-extra`) or a relative path (`./fs`) doesn't match.
- **What's listed:** Node's `fs`, `os`, `child_process`, `http` and `https` (with or without `node:`) and `node:net` and `node:process`; server frameworks; database clients; HTTP and WebSocket clients (`ws`); cloud SDKs; and the browser storage wrappers `idb`, `dexie` and `localforage`. `path` is left out: joining paths is computation, not I/O.
- **Comments and strings count.** The screen reads the raw file, so a commented-out import or an import statement quoted in a string blocks too.
- **Not screened:** a module named in a template literal (``import(`fs`)``, ``require(`node:fs`)``) or built at runtime. The boundary judge is the backstop.
- **Not delta-based:** any write to a core file holding one of these imports blocks, so move the import behind a port. Replace the list with the JS preset's `infrastructureImports` option.

## `enforcePortsBoundary()`

AI-validated: the Dependency Rule, thin adapters (no business conditionals), and vendor types kept out of port signatures.

- **Writes that change no code.** In the Kotlin and KMP presets, a `.kt` or `.kts` write that changes only comments or whitespace passes with a `mechanical-edit` note and no AI call ([`withMechanicalEditFastPath`](presets/kotlin.md#the-kotlin-tdd-gate) with `judgeImportChanges: true`). Any import change, a reordering included, is judged, since imports are what this rule decides on.

## `enforceAdapterObservability()`

AI-validated, scoped to adapter paths: a new adapter path doing external I/O must carry boundary observability, either a structured event, a port-tap or recording decorator, or a span. Thin, not blind.

- **Delta-based.** Pure mappers, wiring and tests pass.
- **`conventionHint`** names your telemetry convention.
- **Presence only.** It guarantees telemetry is there, never that its fields are safe; sensitive-field discipline stays with review.
- **Order.** It runs after the TDD gate (the first violation wins), so on brand-new behaviour TDD answers first. Its deny text tells the agent to assert the event in the failing test, so both gates ask for the same thing.
- **`withTelemetryFastPath`** makes telemetry-only additions free on both sides: a write whose whole delta is complete single-line telemetry calls passes without a judge.
- **Writes that change no code.** In the Kotlin and KMP presets, a `.kt` or `.kts` write that changes only comments or whitespace, or only imports no code refers to, passes with a `mechanical-edit` note and no AI call, as in the TDD gate ([`withMechanicalEditFastPath`](presets/kotlin.md#the-kotlin-tdd-gate)).

## `enforceThinDrivingAdapter()` + `forbidNewDomainDiscriminantChecks()`

JS, Kotlin, KMP and Swift presets. The opposite direction from the core-purity rules: business logic must not leak *out* of the core into driving adapters (UI components, pages, route handlers).

- **Blocks** a write that adds a decision in domain terms, coordinates more than one port or use-case call, re-implements a rule the core exports, or files a framework-free use case under a UI path. The deny names the extraction target (a domain function or a use case).
- **Passes** rendering, display formatting, local view state, one call per user intent, and display conditions over the rows already shown (empty, single item, first or last row) unless they repeat a rule the core enforces.
- **Delta-based.** It runs before the TDD gate, which can't catch these: a component test makes the logic "tested".
- **Scope.** The JS preset wires it by default through `drivingAdapterGlobs` (`src/ui/**`, `src/components/**`, `src/**/*.tsx`, minus tests and stories; `[]` switches it off). The Kotlin, KMP and Swift presets wire it only when `drivingAdapterGlobs` is set; see [Driving adapters by project layout](options.md#driving-adapters-by-project-layout-drivingadapterglobs).
- **`coreExportsInJudge: true`** gives the judge the export names under `coreGlobs`, so copies of existing rules are named. `coreApiPaths` reads binary-compatibility-validator dumps (Kotlin) or `.swiftinterface` files (Swift) for a repo with no core source.
- **The deterministic screen** is opt-in through `domainDiscriminants` (e.g. `['role', 'plan']`): net-new literal comparisons on those fields block free, before the AI call. There's no default list, because `status === 'loading'` is ordinary view state. In Kotlin the screen also matches enum entries, `when (x.role)` subjects and `is` checks; in Swift, enum cases, `switch` subjects and `if case`.
- The Kotlin judge gets an addendum for CLI commands and Compose screens.
- **Writes that change no code.** In the Kotlin and KMP presets, a `.kt` or `.kts` write that changes only comments or whitespace, or only imports no code refers to, passes with a `mechanical-edit` note and no AI call ([`withMechanicalEditFastPath`](presets/kotlin.md#the-kotlin-tdd-gate)). JS, TS and Swift files are judged as before. Android resource and manifest XML holds no code: leave it out of `drivingAdapterGlobs` with `'!**/*.xml'`.

## `forbidInternalModuleMocks()`

Deterministic: blocks newly introduced `jest.mock()` / `vi.mock()` of the team's own modules ("Ports Are the Only Test Seam"). Existing mocks don't re-trigger, so suites migrate incrementally. The Kotlin presets use `forbidStaticMocks()` instead; see the [Kotlin presets page](presets/kotlin.md).

## `enforceLayeredImports()`

Deterministic, delta-based, opt-in: an ordered set of layers (atomic design levels, presentation over data), lowest first. Blocks a write that adds a reference to a layer above, or to a sibling at the same rank. Reads Kotlin references, Swift `import` lines, and JS/TS import specifiers (`import`, `export … from`, `import()`, `require()`). The JS/TS preset wires it with its `layers` option. Configuration is in [Layered imports](options.md#layered-imports-enforcelayeredimports).

## `enforceAcceptanceLanguage()`

AI-validated: the Language Test on spec-layer files.

- No UI, protocol or persistence mechanics, and a single outcome per spec.
- Glossary terms verbatim when `glossaryPath` is set; see [Ubiquitous language](options.md#ubiquitous-language).
- **One standard across artifacts.** Wording that violates in a test step ("the backend rejects creation") violates in the Markdown scenario too: the spec is judged as the source tests transcribe.
- **Settled wording.** With `specsDir` (wired by every preset), the judge is shown which of the write's new steps other specifications already use word for word, and doesn't block on them, so a step gets the same verdict in every feature file.
- **Writes that change no wording.** In the Kotlin and KMP presets, `withNoWordingChangeFastPath` passes, with a `no-wording-change` trace note and no AI call, a Gherkin `.feature` write that changes only tag, comment or blank lines (removing `@wip`, say) and a Kotlin acceptance test write that changes only comments or whitespace. It reads the whole file before and after. Titles, steps, descriptions, table rows and the `# language:` header must be the same lines in the same order; line kinds follow the reference Gherkin parser, and a line that could be read two ways counts as wording, as does a line led by a space other than a space or tab. A feature file with a doc string anywhere, before or after the write, is always judged. An added tag or comment naming a mechanism, a code deletion, a new or unreadable file and Markdown specs still go to the judge. Scenario fidelity has no such pass: a `@wip` removal is what puts a scenario against its claiming tests.
- **The mechanism screen.** Both fast paths (this one and the single-`@Test` Kotlin fast path) first check the text the write adds for implementation words: `api`, `rest`, `db`, `server`, `database`, `ui`, `button`, `webhook` and the like. A word is a run of ASCII letters, and any other character ends one, digits and non-ASCII letters included, so `@api_v2`, `v2api` and `用户通过api查询订单` all hold `api`. A run is also cut at case changes (`rest|Endpoint`, `HTTP|Server`), adjacent parts are read joined (`gRPCClient`, `myGraphQL`), and a run of capitals may be two listed words (`RESTAPI`). A word matches a listed word exactly or as its plural (`@APIs`, `headers`). The stems `click`, `mock`, `queue` and `server`, and words written joined such as `http`, `json`, `sql` and `url`, also match as the start of a word (`clickable`, `mocked`, `serverless`, `httpclient`); `sql` and `click` also match as the end (`mysql`, `onclick`). `rest` counts only where it names the protocol: in capitals (`REST`, `RESTful`), inside an identifier (`restApi`), touching a digit or `_` (`rest2`, `rest_api`), joined by `-`, `.`, `/` or `:` to a letter or digit (`@rest/endpoint`, `rest:smoke`), or after `@` anywhere in the text (`@rest`, `// @rest`); "the rest of the order" passes. Words that only contain a listed word, such as `restore`, `capital`, `apiary` or `observer`, do not match. A hit never blocks: it only sends the write to the judge.
- **Glossary size.** The glossary is included up to 32,000 characters (`maxGlossaryChars`); beyond that the judge is told the rest isn't shown.

## `requireSpecBackedAcceptanceTest()`

Deterministic, write-time: a write adding a new acceptance test case must also add a `Covers:` tag naming a scenario that already exists in the specs directory. The feature file is written before the test that claims it. This closes the tagless-suite gap the commit-time parity gate can't see. Details in [Spec↔test traceability](options.md#spectest-traceability).

## `requireGreenTestRun()`

All presets (`gates.ts`). Deterministic: `git commit` is blocked unless the test suite ran after the last write **and its recorded output was green**. Probity's `requireCommand` checks only that a run was recorded, and would pass a transcript whose latest run failed.

- **Options.** A command regex plus success and failure patterns. Two additive hooks, unused by default: `commandPredicate` narrows which regex-matched commands count, and `extraSuccessPredicate`/`extraFailurePredicate` add command-aware signals beside the text patterns.
- **JS/TS.** The default command counts a run only when one of its top-level commands starts the suite: `npm`/`pnpm`/`yarn`/`bun` `test` or `run test[:…]`, or `vitest`/`jest`, directly or through `npx` (the exported `isJsTestInvocation`). So `echo vitest`, or an issue body that mentions jest, isn't a run. A custom `commitCommand` is used as given, so anchor it.
- **Kotlin (Gradle).** Applied only when the caller passes the exported `GRADLE_TEST_COMMAND` unchanged.
  - Accepted tasks: `test` (flavored or module-qualified `test…Test`), `allTests`, `jvmTest`, `build` and `check`, recognised inside piped or compound strings.
  - Rejected: `--dry-run`, `-x`/`--exclude-task`, flag or redirect-value spoofing, and lookalike tasks that run nothing.
  - Green means Gradle's `BUILD SUCCESSFUL` banner, or under Kiro, when the last simple command is itself a Gradle verification run, a structured `exit_status` of zero.
  - Any other regex, or Swift's `xcodebuild` command, gets none of this.
- **Deny text.**
  - A run with no failure but no summary line (output cut by `| grep`, `| head`, `| tail`) gets its own deny naming the summary pattern.
  - A red-run deny ends with `Judged run:` and the command it judged, so a surprising deny shows which invocation was taken as the last run.
  - `options.reason` is appended on either path.
- **Several worktrees.** When the repository has more than one worktree, a green run counts only for the tree it ran in ([#421](https://github.com/JJChill/agent-skills/issues/421)).
  - **Where it ran** comes from the folder the session was in when the call started, as the transcript records it, and from the command: `cd`, subshells and variables, as for commits, and the runner's own option (`npm --prefix`, `pnpm --dir`, `yarn --cwd`, `gradlew -p`, `vitest --root`, `jest --rootDir`, `swift test --package-path`, `xcodebuild -project`, `make -C`). An `xcresulttool` readback is placed by its `--path` when the bundle lies in one of the worktrees, else by the folder it runs in.
  - **When the text doesn't settle it** (`cd "$DIR" && npm test`, `[ -d x ] && cd x; npm test`), a green run doesn't count and the deny asks for `cd <path> && <test command>`. A red one still does.
  - **Not followed:** a directory that a script or an interpreter changes to. A loop that tests several worktrees (`for d in a b; do cd $d; npm test; done`) counts for none of them, so test each in a command of its own. Without a transcript that records folders (a cloud project thread), a run is taken to have started in the session's current folder.
- **`enforceForPaths`** scopes the demand to commits touching matching files.
  - **Only a flat command is read.** A flat command is simple commands joined by `&&`, `;` or newlines, optionally piped into a read-only command such as `tail`. `#` comments, quoted text, heredocs with a plain delimiter, and the `"$(cat <<'EOF' … EOF)"` commit-message form are fine. Anything more complex than a flat list enforces the gate: a subshell or `{ … }` group, any other `$(…)` or backticks, `${…}`, a background `&`, `||`, a pipe into anything else, a loop, `if`/`case`, a function, `eval`, `trap`, `xargs`, `pushd`/`popd`, `CDPATH` (in the command or the environment), brace expansion, a here-string, or a heredoc whose delimiter isn't a plain word.
  - For a flat command, the commit's files are the staged set, plus unstaged tracked changes for `git commit -a`, plus whatever the command stages or names: `git add`/`git stage`/`git rm`/`git mv` operands (`git add x && git commit`) and pathspecs after `git commit` (`git commit -m … x`, after `--`, `-o`, `-i`). The hook runs before any of the command does, so the index alone would miss those.
  - The command starts in the session's working directory (`PROBITY_SESSION_CWD`, which `probity-claude` passes) and follows each relative or absolute `cd` and `git -C`. The commit's own directory picks the tree (a nested worktree included) whose staged set is read and against whose top every path is matched.
  - A pathspec resolves through git to the files git may stage under it, so `git add docs && git commit` still skips the gate when `docs/` holds no matching file. `-A`, `.`, a directory or a glob covers changed and untracked files; `-u` and a commit pathspec cover only changed tracked files; `-f` adds ignored ones; `git rm`/`git mv` cover every tracked file. `git add -p`/`-i`/`-e` and `git commit -p`/`--interactive` with no pathspec cover the whole tree. A directory operand also counts as itself with a trailing `/`. Long options are read from any prefix, as git does (`--upd`).
  - A flat command still enforces the gate when it:
    - names a path, `cd` target, git command or subcommand with `$`, a backtick or a leading `~`, or uses `--pathspec-from-file`, `--git-dir`, `--work-tree`, `git -c alias.…`, `git -c core.hooksPath=…` or `cd -`;
    - runs a git subcommand that isn't a known built-in (an alias, whether defined in the command or already in config, or an extension), or writes git config (`git config --get`/`--list` are fine);
    - writes into `.git/` or the repository's hooks directory (a redirect, `cp`, `mv`, `chmod`, `tee` there), since a hook written there runs inside the commit;
    - hands a staging git command to another program (`sh -c '…'`, `python -c`);
    - writes the index another way: `git apply --cached`/`--index`, `update-index`, `read-tree`, `restore`, `checkout … -- path`, `reset`, `stash` (other than `list`/`show`), `merge`, `pull`, `am`, `cherry-pick -n`, `revert -n`;
    - stages a wide pathspec (`-A`, `-u`, `.`, a directory, a glob, pathspec magic) after an earlier command that may have changed the tree. Read-only commands (`echo`, `ls`, `git status`, `git diff`) and the gate's own test command don't count, but a write redirect does;
    - stages in a different repository from the commit's, or git can't list the files.
  - When the files can't be read and no run is recorded, the deny says so: `Couldn't tell which files this commit records (<why>)`, then names the flat form (`git add <paths> && git commit -m …` in its own call) that lets the path scope apply ([#345](https://github.com/JJChill/agent-skills/issues/345)). A readable commit that touches scoped code keeps the plain "run the test suite" reason.
  - `git switch -c|-C|--create|--force-create <name>` and `git checkout -b|-B <name>`, with nothing else, make a branch at HEAD and don't count as changing the tree, so `git switch -c x && git add docs && git commit` is still read. A start point or any other flag does count.
- **Code from another commit or a patch** ([#258](https://github.com/JJChill/agent-skills/issues/258)). No run in the session has tested it, so a green run beforehand isn't enough.
  - `git cherry-pick`, `git revert` and `git am` are refused when they commit directly. The route: `git cherry-pick --no-commit <commit>` (or `git revert --no-commit`, or `git apply --index <patch>` for `git am`), run the suite, then `git commit`. Take several commits one at a time. `git commit -C <commit>` keeps a cherry-picked commit's author and message; for a mailed patch, give them with `--author` and `-m`.
  - A run from before the change came in doesn't count for the commit. A run later in the same command does. `git apply` counts as bringing a change in, except when it only checks or reports (`--check`, `--stat`, `--numstat`, `--summary`).
  - Bringing a change in and committing it in one command is refused, since no run on it can be recorded yet.
  - `--continue` and `--skip` are refused too. After a conflict, stage the resolution, run the suite and `git commit`; for the commits left in a sequence, run `--quit` and pick them again. `--abort`, `--quit` and `git am --show-current-patch` pass.
  - With `enforceForPaths`, a direct one passes when the commits or patch files it names touch no matching file. An option the gate doesn't know, a patch on stdin or one that moves a file, a commit git can't read, a directory or repository the hook can't resolve (`cd "$DIR"`, `--git-dir`), or any step but `cd` earlier in the command counts as touching one. Not seen: a file git finds under a new name when it picks the commit, because the path read is the one in the commit.
- **Worktrees.** With several worktrees of one repository in a session, the gate judges only the commit's own worktree: a write under another worktree, and a run starting with `cd <absolute path>` into one, are left out. A run with no leading `cd`, or a relative one, counts for every worktree, since the transcript doesn't record where it ran.
- **Limits.**
  - Runs outside the session transcript (another terminal, CI) are invisible.
  - "Writes since the last run" counts only write-tool events. A file changed by a shell command after a green run (`cat > file <<EOF`) doesn't reset it, so the commit goes through. The shell-write screen denies such commands only for files a rule scopes, and only when it can parse them. Edits made by another session, or by a sub-agent (whose events go to its own transcript), don't reset it either.
  - Not covered: staging done by a script (python, a Makefile target), by hooks the repository already has (husky, `lint-staged` in a pre-commit hook), an alternate index exported in an earlier call (one named in the commit command enforces), a git alias reached through another program or a substitution (`bash -c 'git ci'`), defined earlier in the same command, or completed by the command's own words (`alias.run=!git`, then `git run commit`), an alias found only in a repository named with `--git-dir`, behind more than five others or in a config that takes over 2 s to read, and commits made by `git merge` and `git rebase`, or by `git cherry-pick`, `git revert` or `git am` through an alias or another program, which never reach the gate.
  - The gate matches recorded output, so an echoed success banner or a re-read of a stale `.xcresult` satisfies it. Anchoring it to result-bundle freshness (the `.xcresult` timestamp against source mtimes) is the known upstream improvement.

## `forbidNewAmbientEffects()`

JS, Kotlin and KMP presets (`gates.ts`). Deterministic, delta-based: net-new direct clock, randomness and environment reads, and in JS/TS browser I/O globals, are blocked in core code. `JS_AMBIENT_EFFECT_PATTERNS` covers:

- **Clock and randomness:** `Date.now()`, argument-less `new Date()`, `Math.random()`, `performance.now()`, `randomUUID()` and `crypto.getRandomValues()`, plus uncalled references such as `const now = Date.now` (also `Math.random`, `performance.now`, and `globalThis.fetch` or `window.fetch`). `typeof Date.now` in a type doesn't count.
- **Environment:** `process.env`.
- **Browser I/O globals:** `fetch(…)` (also `fetch?.(…)` and `fetch!(…)`), `indexedDB`, `localStorage`, `sessionStorage`, `new WebSocket(…)`, `new XMLHttpRequest(…)`, and any `navigator.`, `document.` or `window.` member access. A `globalThis.`, `window.` or `self.` prefix counts as the global.

What doesn't count:

- A property or method with the same name: `client.fetch(…)`, `this.document`, `fetchUser(…)`, or a method defined as `fetch(id) { … }` or declared as `fetch(id): Item`.
- A full stop ending prose: `'Could not find the document.'`.
- A storage name used as a string, an object key or type member, or an imported name: `'localStorage'`, `{ localStorage: true }`, `import { localStorage } from '../ports/storage'`. A ternary's colon isn't a key colon, so `ok ? localStorage : memory` counts.
- A `typeof` operand: `typeof localStorage`, `typeof window.location`.
- `navigator.`, `document.` or `window.` in a file whose code binds that name itself: a `const`, `let` or `var` (including `for (const window of …)` and destructuring), a parameter, or `catch (document)`.

How the binding exemption works:

- **No screening through a bound name.** A file that really binds `window`, `document` or `navigator` gets no screening of DOM or navigation access through that name. One binding exempts the whole file, since this is a heuristic, not scope analysis. Storage and `fetch` are still screened in that file, and so is the other two names' access.
- **What isn't a binding:**
  - a name in a comment, a string, a template (nested templates and `${…}` included) or a regex literal. Whether a `/` starts a regex or divides is decided from the code before it, the usual heuristic;
  - a parameter in a type-only declaration (`interface`, `type X = …`, `declare …`);
  - a local that only aliases the global (`const document = globalThis.document`, `const { navigator } = globalThis`).
- **A write can't exempt itself.** The exemption holds only when the file bound the name before the write too, or when it didn't use the global before (a new file, or one adopting a domain `window`). Adding `const document = …` to a file that already used the global `document.` doesn't hide its new uses. Removing the binding doesn't make the existing uses count as new; added ones block.

Any other local that shadows a global (`const fetch = …`) is flagged, and the deny text says to rename it.

**Not screened:**

- bracket access (`document["cookie"]`, `window[key]`);
- a global reached through another local (`const d = globalThis.document; d.cookie`);
- a parameter in a function type inside a real parameter list (`(cb: (window: W) => void)`), which counts as a binding.

**Aliases the binding check can't see.** Only `const document = globalThis.document` (or `window.` / `self.`) and `const { document } = globalThis` (or `window` / `self`) are recognised as aliases. These still count as real bindings and exempt the file:

- `const document = globalThis['document']`;
- `const document = (globalThis).document`;
- a default parameter, `function f(document = globalThis.document)`;
- an alias through another name, `const g = globalThis; const document = g.document`.

The deny text, shared with the Kotlin and KMP presets, names "clock, randomness, environment, and I/O globals". The Kotlin re-export covers the JVM equivalents. Clock, randomness, configuration and I/O are ports, and `seamHint` names your canonical one. Existing call sites don't block; only what a write introduces.

## `surfaceRemovedStringUsage()`

`gates.ts`. Deterministic, delta-based: a UI-code write that removes a string literal still referenced verbatim by E2E or smoke specs (which select by visible text or accessible name, and usually don't run in the quick local loop) is blocked with the list of dependent spec files. "Renamed a button, broke the deploy gate" is caught at write time instead of in CI.

## `withMutationProbe()` + `enforceProbeReversion()`

[`round-trips.ts`](../rules/round-trips.ts); wired in the Kotlin, KMP and Swift presets, with `withProbeExemption()` around the architecture judges. All deterministic:

- A production write marked `// probity: mutation-probe` (a deliberate break proving a retrofitted test bites) bypasses the TDD gate.
- The same write also skips the AI judges of architecture (ports boundary, thin driving adapter, forwarding-only adapter, adapter observability), since the break that best proves a test is often a misplaced rule. Deterministic screens, such as forbidden imports, still apply.
- `git commit` is blocked while any probe marker is still on disk, or in the staged version of a file the commit would record. A staged marker doesn't block a commit that takes the restored file from disk: `git commit -a`, `git commit <path>`, or `git add` joined to the commit with `&&`. When the gate can't tell, it blocks, and `git add <file>` in a command of its own clears it. Folders named `build`, `out` or `dist` are skipped as build output unless they are below a `src` or `Sources` folder; a marker in a skipped folder doesn't skip the architecture judges.

The result is an enforced mark → red → revert → commit round-trip instead of an override. The marker works on any file the TDD block covers, including a test-support stub or fake in a `src/main` source set (judged as production code). An unmarked write denied for lacking a red gets a deny-text note naming the marker.

The revert takes two edits: restore the original code with the marker left in place, which passes as the probe did, run the tests and watch them pass, then delete the marker comment. Removing only the marker first is the wrong order: the TDD gate sees only a deleted comment and may let the break through, and once the marker is gone the commit gate can't see the break either. The architecture judges compare the write that removes the last marker with the last commit instead of the file on disk, so they do see a break left behind (after an uncommitted `git mv`, they compare with the file at its old path), but they judge only where code belongs, not whether it is correct. The probe deny texts offer `git checkout -- <file>` only for a file with no other uncommitted work, since it reverts the whole file.

## `enforceControlledPreconditions()`

AI-validated, scoped to the driver and test-control layers (the opposite scoping from `enforceAcceptanceLanguage`). A driver method named for a precondition must establish it (a fixture key, launch environment, or programmed fake), and control wiring is never deleted just because the scenario passes without it. See [Brownfield seam gaps](#brownfield-seam-gaps-preconditions-are-controlled-not-observed).

## `withInverseScenarioGuidance()`

[`round-trips.ts`](../rules/round-trips.ts). A deterministic wrapper over the TDD gate. Verdicts are unchanged, but a violation on the test-control layer (acceptance composition root, fixtures) gains the guidance that applies:

- the inverse-scenario escape route on missing-red or content-removing denials, so "observe a red first" never reads as "delete the control";
- an atomic-fixture hint on undefined-symbol denials: a fake, its fixture key and its enum value are one unit, landed piecewise.

Other denials pass through untouched.

## `withCharacterizationTest()` + `enforceCharacterizationResolution()`

[`round-trips.ts`](../rules/round-trips.ts); wired in the Kotlin, KMP and Swift presets. A deterministic pair sanctioning the *first* test for existing behaviour, which is born green, so no red can precede it:

1. A test-layer write marked `// probity: characterization` bypasses the TDD gate. Production writes can't borrow the marker.
2. The marker comes off only through a proof-checked removal: the transcript must record that test failing under a mutation probe.
3. `git commit` is blocked while any marker is on disk or in a staged version the commit would record, as for the mutation probe.

That makes an enforced write → probe → red → revert → prove → commit round-trip.

- An unmarked test-layer write denied for lacking a red gets a deny-text note naming the marker. An agent pinning existing behaviour (say, a branch a mutation review found untested) finds the sanctioned route instead of breaking production to manufacture a red.
- A test-layer write denied as retrofitting a red test to the code gets a restart-the-cycle note instead: revert the production change and the test with the edit tool (`git checkout` only for a file with no other uncommitted work), rewrite the test with the corrected expectation, watch it fail, and reapply. Neither marker is offered.

## `withJudgeFailureDiagnostics()`

`gates.ts`; wraps the TDD judge in every preset. When the judge returns no verdict (a spend-limit or auth notice, empty or non-JSON output), the write stays blocked, but the deny text says it was *not* judged, names the judge, says whether the provider reported itself unavailable, and lists the writes that never call the judge. Probity's raw `could not parse verdict from validator output: …` reads like a policy rejection and sends agents into futile rewording. Genuine verdicts pass through untouched.

## Brownfield seam gaps: preconditions are controlled, not observed

A failure mode from a real iOS trial, worth designing against. The scenario was "new user whose sign-in fails is told, and offered support." In the simulator the real sign-in path genuinely fails (no reachable backend), so the test went green **without** the control fixture the agent had written, and the TDD gate, correctly demanding a red before fixture code, appeared to "refuse" the fixture. The agent resolved the tension the wrong way: it deleted the fixture and let the environment own the scenario's Given. Two costs follow:

- The test can't tell the failure it asked for from the failure the machine produced. On a connected machine the precondition silently inverts.
- The *success* path becomes unspecifiable: nothing can make sign-in succeed until the port is controlled.

The principle, in the `acceptance-testing` skill's Test Isolation section: **every Given is established by the test (fixture, programmed stub, substituted port), never inherited from the environment.** When a control fixture can't get a red, the legitimate red is the **inverse scenario** on the same port ("a new user who signs in successfully is taken into the app"). It genuinely fails until the port is controllable; its red drives the fixture, and the original scenario then adopts the explicit fixture as a refactor under green.

Pieces that enforce this:

- **[`enforceControlledPreconditions()`](../rules/acceptance-language.ts)**, AI-validated, scoped to protocol drivers and the acceptance composition root. It blocks the *no-op precondition driver* (a method named "…WhoseSignInWillFail" whose body only navigates and asserts, setting no fixture, stub or launch state, especially with a comment admitting the environment covers it). It also blocks deleting control wiring because the scenario is green without it, naming the inverse-scenario route. Scope it to the layers `enforceAcceptanceLanguage` excludes (e.g. `AcceptanceTests/Drivers/**` plus the acceptance assembly).
- **[`withInverseScenarioGuidance()`](#withinversescenarioguidance)** wraps the TDD gate; on test-control paths its deny text gains the escape route, because the deny message is what the agent reads at the decision point.
- **The [characterization round-trip](#withcharacterizationtest--enforcecharacterizationresolution)** handles the sibling trap from the same trial: the behaviour already exists, so its first test is born green, and a mutation probe can't help yet because a probe only fails tests that already exist.
- **Reason before verdict.** The same trial surfaced a denial whose reason concluded "…Re-evaluating: this is minimal green for the observed failing test. Passing." but came back as a violation. The response shape put `kind` before `reason`, and a model emits fields in order, so it commits to the verdict before its analysis. This package's own rules ask for `{"reason":…,"kind":…}` (conclude, then label). Probity's built-in `enforceTdd` still asks for the verdict first and its format isn't configurable. Until upstream changes that, patch the installed package (the calibration projects carry a `patch-package` patch reordering the fields).
- **Stop and ask.** When a scenario can't be honestly driven at all because the seam itself is missing (no port to substitute, no composition root to substitute it in), mark it `## Scenario (wip):`, which the parity gate exempts, or, with a shared spec repository, add a wip-file line naming the missing seam. Then surface the seam gap to the user as a design decision. Reshaping the scenario, weakening its Given, or letting the environment stand in is never the agent's call alone.
