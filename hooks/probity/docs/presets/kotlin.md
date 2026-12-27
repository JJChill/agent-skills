# Kotlin and KMP presets

Two Kotlin presets ship, differing in layout and test-double policy:

| Preset | Template | Factory | Calibrated for |
|---|---|---|---|
| Kotlin / JVM / Android | [`probity.config.kotlin.ts`](../../probity.config.kotlin.ts) | `kotlinRuleEntries(root, options?)` ([`presets/kotlin.ts`](../../presets/kotlin.ts)) | A classic multi-module Gradle codebase: `src/main/java\|kotlin`, a `*-core`/`*-ui` module split, a mocking library present but its monkey-patching APIs blocked |
| Kotlin Multiplatform | [`probity.config.kmp.ts`](../../probity.config.kmp.ts) | `kmpRuleEntries(root, options?)` ([`presets/kmp.ts`](../../presets/kmp.ts)) | Per-feature hexagonal packages, KMP source sets (`src/*Main/kotlin`), fakes only, Markdown specs in `docs/specs/` |

The Kotlin-specific rules are in [`rules/kotlin.ts`](../../rules/kotlin.ts).

Back to the [overview](../../../PROBITY.md). Other presets: [JS/TS](js.md), [Swift](swift.md).

## What the Kotlin layer replaces

Probity's engine and the AI-validated rules are language-agnostic: they judge writes, not test runners. The deterministic screens are ecosystem-specific, so this preset swaps that layer.

- **Imports.** A Kotlin `import` screen replaces the ESM one: AWS, Amplify, Apollo, Firebase, OkHttp, Retrofit, Room, JDBC, Ktor, Spring and more (`KOTLIN_INFRASTRUCTURE_IMPORTS`). The KMP preset includes Koin in it.
- **Mocks.** `forbidStaticMocks()` replaces the jest/vi mock blocker. It blocks Mockito `mockStatic`, MockK's `mockkStatic`/`mockkObject`/`mockkConstructor` and PowerMock, the JVM's monkey-patching equivalents, which are always seam violations.
  - Plain `mock<T>()` is left to the AI rule, since only it can tell a port from an internal class.
  - The KMP preset goes further, with no mocking library at all (`MOCKING_LIBRARY_IMPORTS`) for fakes-only conventions.
- **Ambient effects.** `forbidNewAmbientEffects()` blocks net-new `Instant.now()`, `System.currentTimeMillis()`, `Date()`, `UUID.randomUUID()`, `Random()` and `System.getenv` in core code. `seamHint` points the agent at your canonical port.
- **Boundary judge.** `enforcePortsBoundary` gets a Kotlin/Android addendum (`KOTLIN_BOUNDARY_ADDENDUM`): DI modules are composition roots, and Robolectric in core tests is a smell. The KMP idioms it knows:
  - `expect`/`actual` platform source sets are adapters;
  - a function-typed constructor parameter (`nowEpochMillis: () -> Long`) is a valid port, unless its default calls the real OS inside common code.
- **Commit gate.** Commits are gated on Gradle verification tasks; see [`requireGreenTestRun()`](../rules.md#requiregreentestrun) for the accepted tasks, spoofing rejections and the Kiro exit-status allowance.
- **Core scope (KMP).** Core purity covers the `domain`, `port`, `usecase` and `presentation` packages.
- **Acceptance language (KMP).** The checks cover Markdown `*.feature.md` specs, and leave out Robot, DSL and driver classes (`*Robot.kt`, `*Dsl.kt`, `*Driver.kt`).
- **Delta-based.** The Kotlin deterministic rules block only occurrences a write *introduces*, so a brownfield codebase with hundreds of existing direct clock calls migrates incrementally instead of having those files frozen.

Both presets also wire the language-neutral layers:
- [spec↔test traceability](../options.md#spectest-traceability): the full set in the KMP preset; only the write-time `Covers:` gate (`requireSpecBackedAcceptanceTest`) in the classic Kotlin preset;
- the [glossary](../options.md#ubiquitous-language), [fixed-wait screening](../options.md#no-fixed-waits-in-acceptance-code-fixedwaitglobs) and the [shell-write screen](../options.md#shell-writes-to-scoped-files-shellwritescreen);
- the [mutation-probe](../rules.md#withmutationprobe--enforceprobereversion) and [characterization](../rules.md#withcharacterizationtest--enforcecharacterizationresolution) round-trips around the TDD gate; a mutation probe also skips the architecture judges.

## The Kotlin TDD gate

The preset ships `withKotlinFastPath(enforceKotlinTdd())`, because Probity's built-in single-new-test fast path doesn't cover Kotlin.

**The deterministic fast path.** A write under a classic or KMP Kotlin test source set that adds exactly one runnable, structurally annotated `@Test` function passes without an AI call. It parses with ast-grep and the `tree-sitter-kotlin` grammar.

- **Existing files.** An existing file must keep every prior source byte and test function, and make one contiguous insertion containing only the test (plus comments and whitespace), or a separate test class with no other functions.
- **New files.** A brand-new file may also include imports and property fixtures.
- **Parser packages.** They ship as exact-version optional dependencies and install automatically on supported platforms; `npm install --omit=optional` disables the path. When parser support is missing or fails, the write goes to the AI judge with an explicit diagnostic.
- **Always judged instead:**
  - test deletion, disabling or weakening, and newly introduced disable controls;
  - changes to existing test-container headers;
  - declarations that shadow identifiers existing tests use;
  - writes adding several tests;
  - all production-source paths.
- **Trade-off.** Like Probity's built-in fast paths, a deterministic pass skips the AI judge's green→red refactor-readiness check for that write.
- **Why a write was judged.** When the fast path could read the write (a `.kt` or `.kts` file in a test source set, the parser loaded, the current file known) but didn't pass it, the judge's pass gains a `kotlin-fast-path-declined:<reason>` trace note naming the first check the write failed; a deny is left as the judge wrote it. The reasons, in the order they're checked, are exported as `KOTLIN_FAST_PATH_DECLINE_REASONS` from `rules/kotlin`:
  - `not-insert-only`: the write inserts nothing, or changes or removes existing text instead of only inserting one contiguous span;
  - `existing-test-changed`: an existing test's text is different afterwards;
  - `no-new-test` and `several-new-tests`: the write adds no test, or more than one;
  - `duplicates-existing-test`: the new test is a copy of an existing one;
  - `new-test-outside-insertion`: the new test isn't wholly inside the inserted text, for example an annotation that turns existing code into a test;
  - `disabling-control-added`: the file holds more `@Ignore`, `@Disabled` or `enabled = false` than before, counted anywhere in its text, comments and strings included;
  - `test-container-header-changed`: the header of a class or object holding existing tests changes;
  - `shadows-existing-test-identifier`: a new import, a new declaration at top level or in a class that holds existing tests, or the new test class's name, is a name an existing test uses;
  - `test-not-in-top-level-class` and `test-class-disabled`: the new test isn't a member of a top-level class, or that class is disabled;
  - `new-file-not-one-class` and `new-file-extra-functions`: a new file holds other than one class, or functions besides the test;
  - `new-test-class-extra-members`: an inserted new test class holds functions besides the test;
  - `new-class-placement-ambiguous`: the inserted text is a whole new test class, but it can be placed in the file in more than one way and the first way starts or ends inside neighbouring text. A class added directly above another class does this, because the inserted text ends with the `class ` that follows it; the same class added at the end of the file takes the fast path;
  - `insertion-has-other-code`: an insertion into an existing file holds code besides the test, comments and whitespace, and isn't a whole new class on its own. A new class with a comment or KDoc before it is counted here too.

  The `kotlin-fast-path-unavailable` note, for a missing parser, an unknown current file or a failed parse, is unchanged and never comes with a decline note.

**Writes that can't add behaviour.** `withMechanicalEditFastPath` passes, with a `mechanical-edit` trace note and no AI call, a `.kt` or `.kts` write that changes nothing the TDD rules judge. It reads the whole file before and after twice: with the same parser as the fast path above, and with a small lexical scanner written from the Kotlin specification that shares no code with it. Both readings must agree, so a place where the grammar and the compiler read a file differently can't let a write through on its own.

- **Comments and whitespace.** Every token, string literal and import stays the same and in order, and so does the code the grammar keeps out of its tree (a nullable type's `?`, a semicolon, an unsigned literal's suffix). A line break may not appear or go away between two tokens, because Kotlin ends a statement at a line break; a line break inside a block comment doesn't count, as in Kotlin. Text inside a string, raw string, template or character literal counts as code, and block comments nest.
- **Imports no code refers to.** Reordering imports, or adding or removing an explicit import whose name appears nowhere in the file's code, strings included. For an alias import that means both the alias and the name it renames, which Kotlin hides from the file's star and default imports. An explicit import outranks same-package, star and default imports, so an import of a name the code uses can change what that code calls; those go to the judge, as do star imports and imports of operator and other convention names (`plus`, `get`, `invoke`, `getValue`, `componentN` and the like), which code uses without naming them.
- **Always judged instead:**
  - a new file, a file it can't read or over 1 MiB, and source either reading can't follow (for example a multi-dollar string, an unterminated literal, a character literal Kotlin rejects such as `'ab'`, or a regular string holding a line break or an escape Kotlin doesn't have);
  - a file holding a lone carriage return, which Kotlin reads as a line break but the grammar runs a line comment past, or a raw string with a backslash before a quote or dollar sign, where the grammar reads an escape Kotlin doesn't;
  - text that isn't safe to hand to the parser (`isSafeToParseKotlin`). A file holding more than 1,000 `${`, nested or side by side, goes to the judge and does not get the single-test fast path either: past 1,024 open strings the parser's process aborts, its error recovery can leave strings open without nesting them, and the count is the only bound that does not depend on that recovery. A block comment left open, which makes parsing slow, goes to the judge too; the guard asks the lexical scanner, so closed comments, however many, still parse. Where the scanner can't follow a file, a `/*` count times length of at most 25 million decides. The single-test fast path uses the same guard;
  - any write that adds, removes or edits a `probity:` marker, which the round-trip wrappers outside it check first;
  - any deletion, since removing a line can regroup the code that is left (an `else` line gone, a continuation line joined to another statement);
  - any added or changed code line, however small.

**The judge's window.** The delegated judge keeps 20 recent events, each clipped at 6,000 characters, so nearby Gradle reds survive normal source inspection while prompt growth stays bounded.

**Extraction under green.** Because of that clip, the judge can't see most of a large file the session read, so the preset also wraps it in `withExtractionUnderGreen`. When a write creates a new production file and the latest Gradle build or test run was green, a separate judge gets the full on-disk content of the production files the session read or edited.

- **Passes** if every behaviour in the write is already there: an extract-and-move refactor, including an interface plus its implementation, with the original still in place.
- **Blocks by name** a move with new behaviour added, since under green no failing test justifies it.
- **An unsure answer** falls through to the TDD judge.
- **Skipped for scaffolding:** a new file that declares a class, interface or object which a Gradle run after that green reported unresolved (`Unresolved reference`, for example from `compileTestKotlinJvm`) goes straight to the TDD judge, which allows a `TODO()` placeholder after a compile red.

**What counts as red.**

- **`TODO()` reds.** A targeted relevant test executing `TODO()` or `kotlin.NotImplementedError` is a clean red without a second assertion-failure run. This is an explicit Kotlin exception to the generic placeholder guidance. Implementation stays bounded by assertions in the relevant test source visible in recent history.
- **Compile, import and signature failures** authorize scaffolding only.
- **One cohesive green write** may span all the methods or branches those visible assertions require, without artificial reruns in between.
- **Git staging and index state** are ignored.

**The Language Test on acceptance files.** Both presets wrap the language judge in `withNoWordingChangeFastPath`, outside the single-test fast path above, so a Gherkin write that changes only tag, comment or blank lines, or an acceptance test write that changes only comments or whitespace (by the same two readings as `withMechanicalEditFastPath`), passes with a `no-wording-change` note and no AI call. An added tag or comment naming a mechanism is judged, and so is any feature file with a doc string. Details in [`enforceAcceptanceLanguage()`](../rules.md#enforceacceptancelanguage).

**The architecture judges.** Both presets put `withMechanicalEditFastPath` in front of the thin-driving-adapter, adapter-observability and ports-boundary judges too, so a `.kt` or `.kts` write that changes no code passes with a `mechanical-edit` note and no AI call. The first two skip the same writes as the TDD gate: comments or whitespace only, or imports no code refers to. The ports-boundary judge decides on imports, so it gets `{ judgeImportChanges: true }` and skips comment and whitespace changes only; any import added, removed or reordered is judged. A deletion, a `probity:` marker change and a new or unreadable file are judged by all three, except that a write carrying a [mutation-probe](../rules.md#withmutationprobe--enforceprobereversion) marker skips them. The write that removes the last such marker is compared with the last commit. The discriminant screen and the telemetry fast path still see every write. Each rule's name now contains `mechanicalEditFastPath(`, and its judging task stays the same.

## KMP options

`kmpRuleEntries(root, options?)` takes `KmpPresetOptions`, a superset of the factory's original `{ driverScopes, defaultScopes }` shape, so callers passing that shape keep working. Every path in the preset is an option, each defaulting to the reference layout:

| Option | Default |
|---|---|
| `specsDir` | `docs/specs` |
| `specGlobs` | `docs/specs/**/*.feature.md` |
| `glossaryPath` | `docs/GLOSSARY.md` |
| `coreGlobs` | the `domain`, `port`, `usecase`, `presentation` packages under `src/commonMain` |
| `acceptanceTestGlobs` | `**/acceptance/**/*Spec.kt`, `**/acceptance/**/*Test.kt` |
| `testRoots`, `testFilePattern`, `testDeclarationPattern`, `baselinePath` | the reference layout's |
| `driverScopes`, `defaultScopes` | none |

`kotlinRuleEntries`'s `KotlinPresetOptions` follows the same style. Both presets also take `harnessGlobs`, `vendorAdapterGlobs`, `drivingAdapterGlobs` and the other options in the [options reference](../options.md). The full list, with every default, is at the top of each preset module.
