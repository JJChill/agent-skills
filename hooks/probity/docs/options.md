# Options reference

The options the presets take beyond the per-preset layout globs, what each one switches on, and the rules behind them. Every preset's options and defaults are also documented at the top of its module in [`presets/`](../presets/). Per-preset options are on the preset pages: [JS/TS](presets/js.md), [Kotlin and KMP](presets/kotlin.md), [Swift](presets/swift.md).

Back to the [overview](../../PROBITY.md).

- [Excluding paths from every rule (`excludeGlobs`)](#excluding-paths-from-every-rule-excludeglobs)
- [Adapters only an app can exercise (`harnessGlobs`)](#adapters-only-an-app-can-exercise-harnessglobs)
- [Vendor adapters only a live session can exercise (`vendorAdapterGlobs`)](#vendor-adapters-only-a-live-session-can-exercise-vendoradapterglobs)
- [Review record (`requireReviewRecord`)](#review-record-requirereviewrecord)
- [Review report (`probity-review-report`)](#review-report-probity-review-report)
- [Review routing (`probity-review-route`)](#review-routing-probity-review-route)
- [Review obligations (TDD exemptions that name a reviewer)](#review-obligations-tdd-exemptions-that-name-a-reviewer)
- [Driving adapters by project layout (`drivingAdapterGlobs`)](#driving-adapters-by-project-layout-drivingadapterglobs)
- [No fixed waits in acceptance code (`fixedWaitGlobs`)](#no-fixed-waits-in-acceptance-code-fixedwaitglobs)
- [Test isolation in the acceptance DSL (`dslIsolationGlobs`)](#test-isolation-in-the-acceptance-dsl-dslisolationglobs)
- [Shell writes to scoped files (`shellWriteScreen`)](#shell-writes-to-scoped-files-shellwritescreen)
- [Layered imports (`enforceLayeredImports`)](#layered-imports-enforcelayeredimports)
- [Spec↔test traceability](#spectest-traceability)
- [Ubiquitous language](#ubiquitous-language)
- [Choosing the AI judge (`ai`)](#choosing-the-ai-judge-ai)
- [Judge prompt size (`compactJudgeFiles`)](#judge-prompt-size-compactjudgefiles)
- [Judges started together (`concurrentJudges`)](#judges-started-together-concurrentjudges)
- [Decision log](#decision-log)
- [Judge time report (`probity-judge-report`)](#judge-time-report-probity-judge-report)

## Excluding paths from every rule (`excludeGlobs`)

A `{ files, rules }` block's `files` list accepts `!`-prefixed globs as negations (picomatch's `ignore` option) beside the includes; see [`rules/scoping.ts`](../rules/scoping.ts).

The KMP, Kotlin and JS presets take `excludeGlobs` (default `['spikes/**', '**/build/**']`), which appends a `!` negation for each glob to *every* files-scoped block the preset wires. A throwaway spike or generated build output is then never claimed by the TDD gate, the boundary rules or any other write-scoped rule, without hand-editing each block. It doesn't affect flat rules that aren't files-scoped (the commit gates). `excludeGlobs: []` turns it off.

A path is matched where a write to it really lands: through a symlink (or a chain of them, or a symlinked directory), the file it points at, when that is inside the project. A link at an excluded path that points at an in-scope file is judged as that file, by the shell-write screen and, for Edit and Write calls through `probity-claude` (Claude Code and the Kiro shim), by every rule. A link that lands outside the project is matched as written, unless it lands in a worktree or a [linked repository](claude-code-hook.md#worktrees-are-judged-by-their-own-config) with its own config, which then judges the file at its path there.

## Adapters only an app can exercise (`harnessGlobs`)

Some adapters can't be tested in a plain test process. The iOS Keychain, for one, refuses an unsigned Kotlin/Native simulator test (errSecNotAvailable), so a Keychain adapter's real behaviour only shows inside a signed app. A project then runs a shared contract in a device harness app that logs the names of the checks that fail ([#94](https://github.com/JJChill/agent-skills/issues/94)). The KMP and Kotlin presets support that loop:

- **`harnessGlobs`** (e.g. `['harness/**']`) takes the harness's own code out of the TDD block. A check-runner that can only run in the app could never be green under the TDD gate, because its Gradle test reaches only the failure path. The paths stay under every other block: core boundary, adapter observability, the shell-write screen.
- **The TDD judge counts a harness run as a red.** When the session shows the app's output naming failing checks, and the checks' source, each named check is an observed failing test for the adapter it exercises, and authorizes the behaviour it asserts. A Gradle test that can only reach the adapter's refusal path doesn't narrow that.
- **Boundary events are part of the minimum green.** The event the observability rule requires at each external call a red covers (one per call or outcome, static fields) goes in with that call's green, instead of needing a red of its own. Anything else the contract doesn't assert, such as an item's accessibility attribute, still needs its own red: write a harness check for it, run it in the app, then implement.

```ts
rules: kmpRuleEntries(ROOT, { harnessGlobs: ['harness/**'] }),
```

## Vendor adapters only a live session can exercise (`vendorAdapterGlobs`)

Some adapter code can't go red in any offline test. A vendor SDK such as Twilio Voice or Video calls `onConnected`, `onParticipantDisconnected` or a call invite's listener only during a live call, with a valid access token or a real push. Host tests reach the decisions behind the port with fakes, and device tests can reach the failure path (Twilio rejects a bad token), but the success callbacks never fire offline, so the TDD gate can never authorize them ([#102](https://github.com/JJChill/agent-skills/issues/102)).

The KMP, Kotlin and Swift presets take `vendorAdapterGlobs`, off by default. The files it names leave the TDD block and are held to **`enforceForwardingOnlyAdapter`** instead, an AI judge for adapters that hold nothing worth testing:

- **Passes:**
  - one-to-one forwarding of a vendor callback to a port method, and of a port call to the SDK (`leave()` → `room.disconnect()`);
  - reading what the vendor objects hold and converting it to the port's types (ids, error codes, a plain enum mapping, the size of the room's participant list);
  - holding and releasing the vendor objects the forwarding needs (invites keyed by call SID);
  - listeners, wiring and boundary telemetry.
- **Blocks:**
  - a decision (a branch on state, a value or a vendor error code);
  - state beyond the held vendor objects (counters, sets, timers);
  - policy (retries, backoff, de-duplication, sequencing several calls);
  - computation the adapter works out itself.

  The deny says to move it behind the port, where a host test with a fake drives it red first.

Adapter observability and the shell-write screen still cover these files. Name only the vendor-facing files, and keep tests out:

```ts
rules: kmpRuleEntries(ROOT, { vendorAdapterGlobs: ['**/src/androidMain/kotlin/**/adapter/Twilio*.kt'] }),
```

If your project *can* get credentials into a session, a device test against the real service is still the stronger evidence: its failing run is an ordinary red for the TDD gate, and the file needs no `vendorAdapterGlobs`.

## Review record (`requireReviewRecord`)

`requireGreenTestRun` proves the tests ran; nothing proved a review ran ([#178](https://github.com/JJChill/agent-skills/issues/178)). A merge into a protected branch can be required to carry the review record from code-review-and-quality (Step 6): `Reviewed-by-agent:` trailers in the last paragraph of the merge message. The record lists every reviewer considered, with `(ran, N findings[, M fixed])` or `(skipped: <reason>)`, optionally with severity tallies and a `Review-finding:` line for each finding not fixed (see [Severities and dispositions](#severities-and-dispositions)). `ran` means the reviewer ran as a separate agent; a session that reviewed the change itself lists the persona as skipped and describes its own review in the message body, above the trailers. Neither the gate nor `probity-review-record` can tell the two apart, so that rule rests on the agent. Where a route's skip policy (`skip: 'never'`, or keys that are not true of the diff) or a review obligation refuses that skip, the agent starts the reviewer as a subagent or another session ([code-review-and-quality, Step 6](../../../skills/code-review-and-quality/SKILL.md#step-6-write-the-review-record), [#275](https://github.com/JJChill/agent-skills/issues/275)).

Settings live in a named `review` export next to the default one, because Probity's `Config` only takes `rules` and `ai`:

```ts
import { probityConfig, requireReviewRecord, reviewConfig } from '@jjchill/probity-rules'

// One regex for "code a gate cares about", shared with requireGreenTestRun's enforceForPaths.
const CODE = /^(src|app)\//

export const review = reviewConfig({
  record: { enforceForPaths: CODE, protectedBranches: ['main'] },
})

export default probityConfig({
  rules: [...kotlinRuleEntries(ROOT), requireReviewRecord(review)],
})
```

**In the templates ([#264](https://github.com/JJChill/agent-skills/issues/264)).** Every shipped template adds `requireReviewRecord(review)` after its preset's entries, so a new project's merges need a record from the start. Its `review` export sets:

```ts
const NOT_DOCS = /^(?!docs\/)(?!.*\.(md|mdx|txt|rst|adoc)$)/

export const review = reviewConfig({
  routes: [...presetReviewRoutes('<preset>', OPTIONS)],
  always: ['agent-skills:code-reviewer'],
  record: { enforceForPaths: NOT_DOCS },
})
```

- **`enforceForPaths: NOT_DOCS`:** a merge that changes only Markdown, plain text or files under `docs/` needs no record; any other file needs one. The presets' own source globs differ by layout (the Swift preset's name app folders), so a docs-only exclusion is the one default that holds for every project. A project that wants records only for source changes can set its own regex.
- **`protectedBranches` unset:** the default, `main` and `master`, covers the usual default branches. A project that merges into another branch sets it.
- **`requireRoutedAgents` unset:** on, because the export has routes, so the record must name every routed reviewer, ran or skipped with a reason its route accepts ([Review routing](#review-routing-probity-review-route)).
- **`obligationsFrom` not passed:** the templates leave `requireObligations` off, which is the only option that reads it.
- **To loosen it:** add `requireRoutedAgents: false` to `record` to keep the record without the routed check, or drop `requireReviewRecord(review)` from the rules to turn the gate off (the `review` export still powers `probity-review-route`, and the [CI job](../../PROBITY.md#ci) still checks records unless it is removed too).

**The gate (PreToolUse)** denies `git merge` into a protected branch when the merge brings in a file matching `enforceForPaths` and its `-m`/`-F` message has no valid record.

- **Finding the merge.** It finds the merge after a `cd` and with `git -C`. A `cd` inside `( … )` holds only there. It judges the merge against the branch that a `git switch` or `git checkout` earlier in the same command moves to (`git switch main && git merge …`), not the branch the session was on. It reads a `-m "$(cat <<'EOF' … EOF)"` heredoc.
- **Fast-forwards.** A merge that would fast-forward is denied, because no commit would hold the record; use `--no-ff`.
- **File checkouts and fetches in the same command ([#388](https://github.com/JJChill/agent-skills/issues/388)).** `git checkout <file>` doesn't count as moving to a branch: like git, the gate takes the name for a commit first, then for tracked files, then for a remote's branch. A merge after a checkout of any other name is denied, unless the command itself made that branch. That includes a new branch the same command fetches, so check it out in a command of its own. After a `git fetch`, `git pull` or `git remote update` in the same command, a merge into a protected branch is denied when it names something that step can move: `FETCH_HEAD`, a remote-tracking branch (`origin/feature`), or a local branch it pulls or fetches into (`git fetch origin x:x`). The gate runs before the fetch and reads the old refs. Run the fetch on its own.
- **Switches that can fail, and branches the command moves ([#388](https://github.com/JJChill/agent-skills/issues/388)).** Unless `&&` joins every step from a `git switch` or `git checkout` to the merge, the merge also runs when the switch fails, so it has to pass on the branch checked out before as well. The gate reads only `&&` here: `git switch x || exit 1`, `if git switch x; then …` and `set -e` are held to both branches too. A branch the gate can't name (`"$BRANCH"`, `-`, `@{-1}`) counts as protected. When the same command moves a branch (`git checkout -B`, `git switch -C`, `git branch -f`) or deletes, renames or copies onto it, merging that name into a protected branch is denied, in any repository the command touches: the gate reads the branch before the command runs. Move it in a command of its own. Other ways to move a branch in the same command (`git update-ref`, `git reset`, `git worktree add -B`, a commit or a merge on it) aren't seen. Nor is a switch made from another directory of the same checkout (`cd sub && git switch main && cd .. && git merge …`), by an earlier pass of a loop, or one that fails behind a `!` before a group or pipeline (`! (git switch x) && git merge …`). A `|` followed by a newline or a parenthesis ends the `&&` chain for the gate, so the merge is held to both branches.
- **Merges it can't read ([#385](https://github.com/JJChill/agent-skills/issues/385)).** A `git merge` into a protected branch is denied when git or the shell could take a branch from text the gate can't follow: `-`, grouped or abbreviated options (`-qm`, `--mess`), an unknown option, or an unquoted expansion (`*`, `{a,b}`, `$VAR`, `$(…)`). Name the branch, write each option on its own (`-q -m "…"`), and quote the message.
- **Catching up with the upstream ([#227](https://github.com/JJChill/agent-skills/issues/227)).** A shared main checkout that nobody pulls drifts behind `origin/main`. `git -C <dir> merge --ff-only origin/main`, with `main` checked out in `<dir>`, passes when `main` is on the upstream's first-parent line and every incoming first-parent commit that touches `enforceForPaths` is a merge with a valid record. On by default; there is no option.
  - **The one accepted shape:** `git -C <dir> merge --ff-only <upstream>`, or `cd <dir> && git merge --ff-only <upstream>`, naming the branch's own remote-tracking upstream (`origin/main` or `refs/remotes/origin/main`) and an unquoted absolute path that has no `..`. The directory is required: the hook runs in the project, and an earlier `cd` can have left the shell in another repository. `2>&1` and a pipe into `head` or `tail` may follow. The gate matches the whole command text, because git and the shell can read a branch out of other forms that the gate would miss (`-`, `-qm`, a brace expansion).
  - **Run on their own:** `git fetch` and `git switch`. Either could change what the merge brings in after the gate has checked it.
  - **What the record must hold:** with `requireFindingDispositions` on, the dispositions too. Routed agents and obligations are not checked here, because today's routes would fail merges made before a route existed.
  - **Still denied:** an incoming enforced-path commit with no valid record, or with a record on a plain commit rather than a merge (an `origin/main` repointed with `git update-ref`, or a direct push); and an upstream whose first-parent line doesn't reach the branch, since a commit whose first parent is unreviewed work would bring that work in with an empty diff.
  - **Known limits, which deny:** a squash-merge project, whose records sit on single-parent commits; and a range holding an enforced-path merge from before the project adopted records or turned dispositions on.
- **`gh pr merge`.** It reads `--body`/`--body-file` and checks the PR's base branch, in the repository `-R`/`--repo` names. The body may hold only the record, since GitHub puts a subject above it.
- **Message sources.** It decodes `$'…'` quoting (`-m $'Merge\n\nReviewed-by-agent: …'`). It reads a `-F`/`--body-file` file before the command runs, so write the file in an earlier command and name it by a literal path: a file written by the same command, or named through `$VAR` or `~`, is denied with that reason.
- **`glab mr merge`** (and its `glab mr accept` alias, with or without `--auto-merge` and `-y`). It reads `-m`/`--message`, the merge commit message, and checks the MR's target branch from `glab mr view -F json`. A GitLab project set to fast-forward merges makes no merge commit to hold the record, so the gate denies those. Set **Settings → Merge requests → Merge method** to *Merge commit* or *Merge commit with semi-linear history*.
- **Wherever the merge is written.** `-R`/`--repo` may come before the subcommand (`glab -R group/repo mr merge 42`), and a merge inside `$(…)` or backticks is judged like any other. `gh pr merge` or `glab mr merge` run by `xargs` is denied, and so is `git merge` on a protected branch, because `xargs` adds arguments the gate can't see; run it on its own and name what it merges.
- **Fail safe.** If it can't list the merged files, it enforces anyway.
- **Not gated:** `--squash` and `--no-commit --no-ff` with the branch written out (not `"$BRANCH"`), `--abort`/`--continue`, `git pull`, and a merge hidden in `bash -c`, a script, a redirect's target (`> $(…)`), nested backticks, a `case` inside `$(…)`, `${ …; }`, or a subcommand that `xargs` reads from its input (`echo merge 42 | xargs glab mr`).

<a id="merge-trains"></a>**Merge trains (`record.requireMergeTrain`, default `false`).** In a GitLab project with merge trains, a merge that skips the train lands without the train's pipeline, even when its review record is valid ([#380](https://github.com/JJChill/agent-skills/issues/380)). With the option on, the gate refuses such a merge into a protected branch, whatever files it changes:

- **`glab mr merge` with auto-merge off:** `--auto-merge=false`, or the older `--when-pipeline-succeeds=false`. Leave the flag out: `glab` turns auto-merge on by default.
- **`glab mr merge` before the merge request has a pipeline.** `glab` then leaves auto-merge out, and GitLab merges at once. Run it again once the pipeline has started. It is also refused when the gate can't look the pipeline up.
- **`glab api` with `PUT …/merge_requests/<iid>/merge`,** unless it passes `auto_merge=true`, no `skip_merge_train`, and no `--input` body, which the gate doesn't read. The gate can't look up the target branch when the project is a numeric id or on another host, and then treats it as protected. The review record isn't checked on an API merge, so use `glab mr merge`.

```ts
export const review = reviewConfig({ record: { enforceForPaths: CODE, requireMergeTrain: true } })
```

It needs GitLab 19.1 or later, where [`auto_merge` sends the merge request to the train](https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request); before that, such a request could merge directly. The gate sees only an agent's commands, not GraphQL, `curl` or the web interface. It also misses a flag held in a variable (`glab mr merge 42 $FLAGS`), an endpoint whose `/merge` ending is in one, and an endpoint that `xargs` adds. To stop all of those, set [merge train enforcement](https://docs.gitlab.com/ci/pipelines/merge_trains/) in the GitLab project (GitLab 19.3 or later).

<a id="paired-specs"></a>**Specs in their own repository (`record.pairedSpecs`, off by default).** Some projects keep their executable specifications in a second repository, as a submodule of the code. If a new scenario reaches specs main before the code that covers it, the spec parity check fails on every branch cut from specs main in between ([#390](https://github.com/JJChill/agent-skills/issues/390)). This option makes the code go first:

```ts
export const review = reviewConfig({
  record: {
    pairedSpecs: {
      specsProject: 'group/specs',
      codeProject: 'group/code',
      submodulePath: 'specs', // where the code project has the submodule
      // codeBranch: 'main',  // the default
    },
  },
})
```

- **What it holds.** `glab mr merge` into a protected branch of `specsProject`, run from either checkout, is refused until the submodule on the code project's `codeBranch` points at a commit that contains the specs merge request's head. It compares commits, so branch names don't matter. The code merge request can merge first because CI fetches the submodule by commit, which only has to exist on a pushed specs branch.
- **Squash and rebase are refused,** including squashing set on the merge request, because they land a different commit from the one the code points at. Keep the specs project's merge method on a merge commit.
- **A specs change that needs no code,** such as a wording fix, says so on its own line of the merge message: `Paired-code: none (<reason>)`. The gate takes the reason as given. The same line, or a code merge request that moves the submodule to the new head, is needed when specs main was merged into the specs branch after its code landed, because the head is then a newer commit than the one the code points at. Updating the specs branch before the code merges avoids that.
- **It applies whatever files change,** and is separate from the review record, which `enforceForPaths` still decides.
- **When a lookup fails, the merge is refused.** With the option on, every `glab mr merge` into a protected branch is looked up, to learn its project. `glab` needs read access to both projects on the same host.
- **Which project.** The gate looks the merge request up in the project glab uses: `-R`, then `GITLAB_REPO` set in front of the command or exported earlier in it, then the checkout the command runs in ([#403](https://github.com/JJChill/agent-skills/issues/403)).
- **`glab api` merges are held too,** both `PUT …/merge_requests/<iid>/merge` and `POST …/merge_trains/merge_requests/<iid>`. `squash=true` and an `--input` body are refused like `--squash`, and the `Paired-code` line is read from the `merge_commit_message` field, but not from a file (`@msg.txt`) or for a merge train, which takes no message. When the gate can't tell the project or merge request (a numeric project id, a variable in the path, another host), or `xargs` adds arguments, it refuses the call, whatever the project, and points to `glab mr merge <number> -R <group>/<project>`.
- **Not seen:** `git merge` followed by a push, GraphQL, `curl` or the web interface; an API endpoint held wholly in a variable, or an endpoint or method added by `xargs`; a host or remote chosen with a variable in the command, such as `GITLAB_HOST=…`; `GITLAB_REPO` exported with `set -a`, or changed inside a subshell, which the gate takes for the whole command (use `-R`); and a push or checkout earlier in the same command, so run the merge on its own.

**The CI backstop.** `npx probity-review-record --range <base>..HEAD` checks every first-parent merge in the range whose own diff touches `enforceForPaths`, and exits 1 naming each commit with a missing or malformed record. It is the only check that sees merges made outside an agent session (a web UI, a person at a shell).

- Start the range where you adopted the record, so earlier merges aren't judged.
- `--all-first-parent` checks direct and squashed commits on the branch too.
- CI needs full history (`fetch-depth: 0` in GitHub Actions), or the range won't resolve and the checker exits 2.
- The [CI templates](../../PROBITY.md#ci) run it on every push to the default branch.

<a id="severities-and-dispositions"></a>**Severities and dispositions (`record.requireFindingDispositions`, default `false`).** A count of fixed findings says nothing about the rest ([#263](https://github.com/JJChill/agent-skills/issues/263)). A reviewer line can carry severity tallies, and each finding not fixed can get a `Review-finding:` trailer in the same final block:

```
Reviewed-by-agent: code-reviewer (ran, 5 findings: 1 required, 3 optional, 1 nit; 3 fixed)
Reviewed-by-agent: security-auditor (ran, 0 findings)
Review-finding: code-reviewer optional deferred #412
Review-finding: code-reviewer nit rejected: matches the formatter the project already runs
```

- **Tallies** are `<count> <severity>` pairs joined by `, `, with severities `critical`, `required`, `optional`, `nit` and `fyi` (code-review-and-quality, Step 4). They must sum to the finding count. With tallies, the fixed count follows a `;`. Tallies are checked whenever a line has them, with the option on or off.
- **`Review-finding: <agent> <severity> deferred <issue>`** names an issue as `#123`, `group/repo#123` (nested groups too), a merge request `group/repo!123`, a tracker key `PROJ-123` or an `http(s)` URL, with nothing after it. **`Review-finding: <agent> <severity> rejected: <reason>`** needs a space and a reason after `rejected:`. A plugin-prefixed agent is matched by its bare name.
- **Classes.** A kebab-case class may follow the severity after a `/`, naming the kind of finding so that [`probity-review-report`](#review-report-probity-review-report) can find the kinds that recur: `Review-finding: code-reviewer optional/error-handling deferred #412`. A line without a class means what it always did. To class a finding that was fixed, write `Review-finding: <agent> <severity>/<class> fixed`, with nothing after `fixed`. A fixed line must name a class, because without one the fixed count already says everything it would. Fixed lines are optional and don't count toward the lines needed for unfixed findings. Any kebab-case name parses, but the report counts each exact name on its own, so reviewers should pick from the suggested list in [code-review-and-quality, Step 6](../../../skills/code-review-and-quality/SKILL.md#step-6-write-the-review-record) rather than name each specific bug.

  ```
  Reviewed-by-agent: code-reviewer (ran, 3 findings: 1 required, 2 optional; 2 fixed)
  Review-finding: code-reviewer required/missing-test fixed
  Review-finding: code-reviewer optional/error-handling fixed
  Review-finding: code-reviewer optional/error-handling deferred #412
  ```
- **With the option on,** the gate and `probity-review-record` refuse a record when:
  - a reviewer that ran with findings has no tallies;
  - a reviewer with N findings, M fixed and F tallied as `fyi` doesn't have exactly N − M − F well-formed deferred or rejected `Review-finding:` lines (`fixed` lines don't count), or M is more than N − F;
  - more lines of a severity, fixed and unfixed together, are listed than its tally counts;
  - a reviewer has more `fixed` lines than its fixed count M;
  - a `Review-finding:` line is malformed (a class that isn't kebab-case, a `fixed` line with no class or with text after it), names a reviewer that has no line or was skipped, has severity `fyi` (FYI notes need no disposition, and are never fixed), or defers a `critical` finding (a critical finding blocks the merge: fix it, or reject it with a reason if the reviewer was wrong).

  The message names the reviewer and the counts.
- **`requireFindingDispositions: 'unfixed'`** is the lighter form: it asks only for the `Review-finding:` lines, so a reviewer line without tallies passes (`(ran, 3 findings, 1 fixed)` plus two lines). Tallies a line does give are still checked, and every other check above still applies. Without tallies every finding counts toward the lines needed, FYI notes included, so leave FYI notes out of `<N> findings` or tally them (`(ran, 3 findings: 1 fyi, 2 optional; 1 fixed)`). Any value other than `true`, `false` or `'unfixed'` is refused when the config loads.
- **With it off** (the default), `Review-finding:` lines are not judged, so every record that was valid before stays valid.
- **In CI** the option applies to every commit in `--range`, because it reads only the record. Start the range where you turned it on.

```ts
export const review = reviewConfig({ record: { enforceForPaths: CODE, requireFindingDispositions: true } })
```

## Review report (`probity-review-report`)

How often each reviewer runs, how many findings it raises and fixes, and what happens to the rest is only visible across many merges ([#263](https://github.com/JJChill/agent-skills/issues/263)). The report reads the review records in a branch's history and prints those numbers. It needs no config file and makes no model calls.

```
npx probity-review-report [--range <base>..<head>] [--format text|json] [--min-class-count <n>] [--all-first-parent] [--root <dir>]
```

- **Which commits.** The merge commits on the first-parent line of `--range`, the same walk as `probity-review-record`, or every first-parent commit with `--all-first-parent`. With no range, the whole first-parent history of `HEAD`. A repository whose pull requests are squash-merged or rebase-merged has no merge commits on that line, so when the default walk reads none but the range has first-parent commits, a sentence under the summary line and on stderr gives that count and says to rerun with `--all-first-parent`, since the review records are on those commits. It stays quiet in a shallow clone, where cut-off history is the likelier cause and the shallow warning applies. A commit with no record, or with a malformed one, is counted and skipped; the text lists the malformed ones, up to ten, under the summary line. The report never fails on what it finds. It exits 2 on a usage or git error, with git's own message.
- **Shallow clones.** In a shallow clone the history may be cut short, so the report warns on stderr and in the text, and the JSON has `shallow: true`. Fetch full history (`fetch-depth: 0` in GitHub Actions) before reading the numbers.
- **Per reviewer and in total:** runs, skips, findings, fixed, the fix rate, and the runs with zero findings and their share of all runs. The fix rate is fixed out of findings other than tallied FYI notes, which are never fixed, and is blank when there are none.
- **Findings by severity**, from the tallies. Findings on reviewer lines without tallies go in a *no severity recorded* column, so older history is counted, not dropped.
- **Findings not fixed:** deferred, rejected, FYI (which need no line), and *no disposition recorded*, the remainder that no line accounts for. A sentence under the table gives that remainder as a share of all findings not fixed. Malformed `Review-finding:` lines in an otherwise valid record are counted there too. Without `requireFindingDispositions` a record can list more deferred or rejected lines than findings left unfixed; in each run they are counted up to the findings left after FYI notes, deferred first, so the columns always sum to *not fixed*, and a sentence gives the lines beyond that.
- **Finding classes:** each class's findings, fixed and not fixed, per reviewer, most frequent first, with the issues deferred ones went to. A classed line counts only when its reviewer ran in that record and its severity is not `fyi`, the same lines the tables count. Classes seen at least `--min-class-count` times (default 3) are listed under a heading that says they recur and may each deserve a rule. Classes are matched by exact string, so `error-handling` and `swallowed-error` count apart; a class reaches the threshold only when reviewers use the shared names in [code-review-and-quality, Step 6](../../../skills/code-review-and-quality/SKILL.md#step-6-write-the-review-record).
- **No clean run.** A reviewer with at least 20 runs (`PADDING_MIN_RUNS` in `rules/review-report.ts`) and none with zero findings is named in one sentence with its run count. A clean change is a valid review result, so a reviewer that never reports one is worth a look.
- **Skips by reviewer ([#287](https://github.com/JJChill/agent-skills/issues/287)):** how often the records list each reviewer as ran and as skipped, with its three commonest skip reasons and a count of its other skips. Reasons are free text, so they are grouped by exact text after trimming, collapsing each run of whitespace to one space, and lower-casing (`No-visual-change` and `no-visual-change` count together, as do `no visual change` and `no  visual change`; `no-visual-change: icons only` counts apart), and the table cuts each one to 40 characters (`SKIP_REASON_MAX_CHARS`). This table prints free text taken from commit messages, so the text output shows each control character in a reason (an escape sequence, say) as `�` before cutting it; `--json` keeps the control characters. This counts listings, not routing: a record says who was considered, not who the routes selected for that merge, so a reviewer left out of a record is not counted as skipped. Routed counts would need each merge's diff routed with `probity-review-route` against the `review` config in force at that merge, which the report does not do.

`--format json` prints the same numbers as one object, `version: 1`:

| Field | Holds |
|---|---|
| `range` | the `--range` given, or `null` for the whole history of `HEAD` |
| `shallow` | `true` when read from a shallow clone |
| `commits` | `{ read, withRecord, withoutRecord, malformed }` |
| `firstParentCommits` | when merge commits alone were read and there were none, outside a shallow clone, the number of commits on the range's first-parent line, so more than `0` means rerun with `--all-first-parent`; otherwise `null` |
| `malformedCommits` | `[{ commit, subject }]` for each malformed record |
| `malformedFindingLines` | malformed `Review-finding:` lines in valid records |
| `reviewers`, `total` | per reviewer, and summed: `{ agent, runs, skips, findings, fixed, fixRate, cleanRuns, cleanRunShare, bySeverity, notFixed }`. `fixRate` (fixed out of findings minus tallied FYI notes) and `cleanRunShare` are fractions, or `null` with nothing to divide by. `bySeverity` has `critical`, `required`, `optional`, `nit`, `fyi` and `unrecorded`; `notFixed` has `total`, `deferred`, `rejected`, `fyi` and `noDisposition`, which sum to `total`, and `extraLines`, the deferred or rejected lines beyond the findings left unfixed |
| `minClassCount`, `recurringClasses` | the threshold, and the classes at or above it |
| `classes` | `[{ class, findings, fixed, notFixed, byReviewer: { <agent>: { fixed, notFixed } }, deferredTo }]`, most frequent first |
| `padding` | `[{ agent, runs }]` for each reviewer with no clean run in at least 20 |
| `skipReasons` | `[{ agent, listedRan, listedSkipped, top: [{ reason, count }], otherSkips }]`, in the order of `reviewers`: `top` holds at most three reasons, trimmed, with whitespace runs collapsed and lower-cased, but not cut, most frequent first; `otherSkips` counts the skips with any other reason |

`summarizeReviewRecords` and `reviewReportText` in `rules/review-report.ts` build the same report from parsed records, for a project that reads its records another way.

## Review routing (`probity-review-route`)

Which reviewers a change gets shouldn't depend on the agent's judgement ([#181](https://github.com/JJChill/agent-skills/issues/181)). The router maps a diff to the review agents it warrants, using routes in the `review` export, with no model calls:

```ts
export const review = reviewConfig({
  ignore: ['.claude/curator/**'],
  routes: [
    { agent: 'dependency-auditor', why: 'manifest changed', paths: ['**/build.gradle.kts', '**/package.json'] },
    { agent: 'silent-failure-hunter', why: 'error handling', added: /\b(catch|runCatching)\b|getOrNull/ },
    { agent: 'architecture-conformance-reviewer', why: 'test doubles', added: /\b(mockk|Mockito)\b/, lines: 'code' },
    { agent: 'architecture-conformance-reviewer', why: 'third-party import',
      added: /^\s*import /, notAdded: /^\s*import (myapp|kotlin|kotlinx\.coroutines)\./ },
    { agent: 'agent-skills:security-auditor', why: 'secrets', added: /(password|apiKey|bearer|jwt)\b/i },
  ],
  fallback: ['code-reviewer'],
  record: { enforceForPaths: CODE, requireRoutedAgents: true },
})
```

- **A route fires** when a changed file matches `paths`, or when an added line matches `added` and that same line doesn't match `notAdded`. `lines: 'prod'` (the default) greps code files outside `testPaths`; `lines: 'code'` includes test sources too.
- **Never grepped:** files matching `nonCode` (Markdown, text, YAML, JSON, TOML, lockfiles, images), binary files, and `ignore` globs. Ignored files are left out of routing entirely.
- **When nothing fires:** `fallback` runs if a production code file changed. A docs- or config-only diff runs nothing. `always` agents run on any change.
- **Agent names** keep their configured spelling (`agent-skills:security-auditor`). An agent is listed once, with every reason it fired.
- **No `|`, line break or other control character** in printed text ([#287](https://github.com/JJChill/agent-skills/issues/287)): the text output is one `agent|why` line per agent, so a `|`, a control character (tab, line feed, carriage return, escape and the rest of C0, DEL and C1, U+0085 included) or U+2028/U+2029 would corrupt it. An agent name holding one (a route's `agent`, an `always` or `fallback` agent) is a config error naming it, raised where a bad skip policy is (when `requireReviewRecord` is built, and when either CLI loads the config, exit 2), since such a name can never match a record. A route's `why` and an obligation's `check` are display text: a config holding one there still loads, and the merge gate and `probity-review-record` work as before. `probity-review-route` refuses it in its text output, exit 2 with a message naming the route or obligation; its `--format json` output carries the text escaped.
- **Globs** in `paths` and `ignore` are relative to `root` (default: the repository root). Regex options are tested against repo-relative paths. Don't point `root` at an absolute path in one checkout: run from another worktree, nothing would match. The CLIs warn when `root` lies outside the repository they route.

**The CLI.** `npx probity-review-route [--base <ref>] [--format text|json]` prints one `agent|why` line per agent, so it can replace a hand-written router hook. An agent whose routes set a [skip policy](#skip-policy) gets a third field, `agent|why|skip: never` or `agent|why|skip: no-visual-change, no-design-source`; in JSON it gets `skip` (`"never"` or the accepted keys, an empty list when the routes' lists share none), `skipWhy` (the reasons of the routes with a policy) and `triggers` (the files that fired those routes, with `(an added line)` after a file fired by an added line; the line itself is never printed, since a content route may match a secret). Agents without a policy print as before. The text output's reasons are for reading: an agent's reasons are joined with `; `, and a reason may itself hold a `;`, so splitting them back apart can miscount. Parse `--format json`, where `why` is a list.

- The base defaults to the merge-base with `origin/<mainBranch>`.
- The diff runs from the base to the working tree, plus the index and any untracked files that aren't gitignored.
- It reads only added lines, never the `+++ b/<path>` header, so a file name can't fire a content route.

<a id="preset-review-routes"></a>**Default routes from the preset (`presetReviewRoutes`, [#264](https://github.com/JJChill/agent-skills/issues/264)).** The options that tell a preset where the UI and the adapters are also say which changes need a design check and which need an observability check. `presetReviewRoutes(preset, options)` returns those routes, for `preset` `'js'`, `'kotlin'`, `'kmp'` or `'swift'` and the same options object the preset takes. Each [shipped template](../../PROBITY.md#presets) builds its `review` export this way, sharing one `OPTIONS` object with the preset:

```ts
import { presetReviewRoutes, reviewConfig } from '@jjchill/probity-rules'
import { kotlinRuleEntries, type KotlinPresetOptions } from '@jjchill/probity-rules/presets/kotlin'

const OPTIONS: KotlinPresetOptions = { drivingAdapterGlobs: ['**/src/main/**/ui/**', '!**/*Preview*.kt'] }

export const review = reviewConfig({
  routes: [...presetReviewRoutes('kotlin', OPTIONS), ...myRoutes],
  always: ['agent-skills:code-reviewer'],
})
```

It returns up to two routes. `code-reviewer` is not one of them: put it in `always`, not `fallback`. `fallback` is decided per merge, not per file: it runs only when no route fired anywhere in the merge, so a merge that touches one resource or adapter file plus unrelated source would get only the routed reviewer. In `always` it runs on every change, docs-only ones included.

- **`agent-skills:design-conformance-reviewer`**, on the UI: for Kotlin, KMP and Swift, the preset's `designReviewGlobs` when set, else its `drivingAdapterGlobs` (with their `!` exclusions); for JS, `drivingAdapterGlobs` as in the table. Plus the platform's visual resources. Its skip policy is `['no-visual-change', 'no-design-source']`, so the record may skip it only with one of those reasons.
- **`agent-skills:observability-coverage-auditor`**, on the integration points: the adapter globs the preset holds to boundary observability, plus `vendorAdapterGlobs`. No skip policy.

| Preset | Design route globs | Observability route globs |
|---|---|---|
| `js` | `drivingAdapterGlobs` when set, else `src/ui/**` and `src/components/**` minus `*.test.*`, `*.spec.*` and `*.stories.*` (narrower than the preset's own default, which takes every `src/**/*.tsx`); plus `src/**/*.{css,scss,sass,less}` and `src/assets/**/*.{svg,png,jpg,jpeg,gif,webp,avif,ico,woff,woff2,ttf,otf}` | `adapterGlobs` (default `src/adapters/**`; read only by `presetReviewRoutes`, since the JS preset has no adapter-observability rule; `[]` drops the route) |
| `kotlin` | `designReviewGlobs`, else `drivingAdapterGlobs` (default none), `**/src/*/res/{layout,drawable,mipmap,color,font,anim,animator}*/**`, `**/src/*/res/values*/{color,dimens,styles,themes}*.xml` (so `color.xml` and `colors.xml`) | `adapterGlobs` (default `**/src/main/**/adapter/**`, `**/src/main/**/adapters/**`, `**/src/main/**/data/**`), `vendorAdapterGlobs` |
| `kmp` | `designReviewGlobs`, else `drivingAdapterGlobs` (default none), `**/src/*Main/composeResources/{drawable,font}*/**`, and the Android resource globs above | `**/src/*Main/kotlin/**/adapter/**`, `vendorAdapterGlobs` |
| `swift` | `designReviewGlobs`, else `drivingAdapterGlobs` (default none), `**/*.xcassets/**`, `**/*.storyboard`, `**/*.xib`, minus `**/Preview Content/**` | `adapterGlobs` (default `App/Sources/**/Adapters/**`, `App/Sources/**/Services/**`, `App/Sources/**/Analytics/**`), `vendorAdapterGlobs` |

- **Resources only, until you name your screens.** The Kotlin, KMP and Swift presets have no default UI source globs, so their design route fires only on resource changes until you set `designReviewGlobs` to your UI source folders, for example `['**/src/main/**/ui/**', '!**/*Preview*.kt']` or `['App/Sources/**/Views/**', 'App/Sources/**/*View.swift']`. `presetReviewRoutes` is the only thing that reads it, so a screen routed to design review is not also held to the [thin-adapter rules](#driving-adapters-by-project-layout-drivingadapterglobs); setting `drivingAdapterGlobs` does both. With neither set, `probity-scope-report` warns (exit 1 under `--strict`) and names `designReviewGlobs`. A project with no UI source (a library or a service) sets `designReviewGlobs: []`: the design route then stays on the resources and the scope report does not warn. `drivingAdapterGlobs: []` alone still warns, since it only switches the thin-adapter rules off. Strings (`values/strings.xml`) are left out: a copy change is rarely a design change.
- **Migration ([#287](https://github.com/JJChill/agent-skills/issues/287)):** `presetReviewRoutes('js')` used to return no observability route. It now routes `observability-coverage-auditor` on `adapterGlobs`, default `src/adapters/**`, so a JS project that builds its routes with the helper and has that folder needs that reviewer in the record of a merge that changes it. Set `adapterGlobs` to your adapter folders, or to `[]` to keep the old routes.
- **To drop a route,** filter it out: `presetReviewRoutes('kotlin', OPTIONS).filter((route) => route.agent !== 'agent-skills:observability-coverage-auditor')`. **To change one,** map over the list and replace its `paths`, `why` or `skip`. **To add one,** list it after the preset's.
- **Nothing is implicit.** `reviewConfig` adds no routes; a config that doesn't call the helper gets none of these.
- **Enforcement.** Two checks each require the routed reviewers in every merge's record, skip keys included: the merge gate, `requireReviewRecord(review)` in the rules (every template adds it), and the [CI job](../../PROBITY.md#ci)'s `probity-review-record --routed-range`, which judges every pushed merge. Both follow `record.requireRoutedAgents`, which is on by default for a config with `routes`, `fallback` or `always` (see below). To keep routing advisory, set `record: { requireRoutedAgents: false }`.

**Requiring the routed agents (`record.requireRoutedAgents`).** With it on, the merge gate routes what the merge brings in and denies a record that doesn't list each selected agent (ran, or skipped with a reason). A routing error denies (fail safe); the denial names the cause, suggests `git fetch --unshallow` for a shallow clone, and names the opt-out. `probity-review-record` likewise fails a commit in `--routed-range` it can't route (a root commit, say), with one line naming the cause. In CI, pass `--routed-range <before>..HEAD` (in GitHub Actions, `${{ github.event.before }}..HEAD`) to `probity-review-record`, so only newly pushed merges are judged against today's routes; re-routing old merges would fail every merge made before a route existed. An all-zero start (a new branch or a force push) skips the routed checks.

- **Default ([#264](https://github.com/JJChill/agent-skills/issues/264)):** unset, it is on when the `review` export has `routes`, `fallback` or `always`, and off when it has none of them. A config with nothing to route is never routed, unless `requireObligations` is on or [`deviceCheck`](#device-check-recorddevicecheck) is set, so a routing error can't deny its merges. `requireRoutedAgents: false` turns it off; `true` turns it on even with nothing routed (obligations can still select agents).
- **What the default changes:** only the merge gate (`requireReviewRecord`) and `probity-review-record` inside `--routed-range` read the option. A project without `requireReviewRecord` in its rules sees no change at merge time, `probity-review-route` prints the same output, and `probity-review-record` without `--routed-range` judges only presence and format, as before.
- **Migration:** a project whose `review` export has `routes`, `fallback` or `always` and doesn't set the option now has its records judged against them, by the gate and by `probity-review-record --routed-range`. That includes a project that turned on only `requireObligations`: it now also gets the routed-agent check. For these projects a routing error now denies the merge too. To keep the old behaviour, set `record: { requireRoutedAgents: false }`. To adopt it, make sure CI passes `--routed-range` (the [CI templates](../../PROBITY.md#ci) do), so merges made before the change are not judged against today's routes.

<a id="skip-policy"></a>**Skip policy (`skip` on a route, [#264](https://github.com/JJChill/agent-skills/issues/264)).** By default a routed reviewer may be recorded as `(skipped: <reason>)` with any reason. A route can make that stricter for the reviewer it selects:

| `skip` | When the route fires, the reviewer… |
|---|---|
| `'reason'` (default) | may be skipped with any reason |
| `'never'` | must run; any skip is refused |
| `['key', …]` | may be skipped only with a reason that is one of the keys, alone or followed by `: <explanation>` |

```ts
export const review = reviewConfig({
  routes: [
    { agent: 'agent-skills:design-conformance-reviewer', why: 'UI sources changed',
      paths: ['ui/**', '**/*Screen.kt'], skip: ['no-visual-change', 'no-design-source'] },
  ],
  record: { enforceForPaths: CODE, requireRoutedAgents: true },
})
```

With that route fired, `Reviewed-by-agent: design-conformance-reviewer (skipped: no-visual-change: strings moved to resources)` and `(skipped: no-design-source)` pass. `(skipped: looked fine)`, `(skipped: no-visual-changes)`, `(skipped: No-visual-change)`, `(skipped: no-visual-change:)` and `(skipped: no-visual-change because …)` are refused: the key must match exactly, in lower case, and an explanation needs a colon, exactly one space and some text (two spaces or a tab are refused). Trailing spaces after the reason are ignored. The refusal names the reviewer, the reasons of the routes with a policy that selected it (not the reasons of other routes, `always` or an obligation that also selected it), the files that fired those routes, and the accepted keys.

- **Keys** are kebab-case, each listed once. A policy that is not `'reason'`, `'never'` or a non-empty list of distinct kebab-case keys is a config error, raised when `requireReviewRecord` is built and when either CLI loads the config (exit 2).
- **Several routes selecting one reviewer** combine to the strictest policy: `'never'` wins over any list and over `'reason'`; `'reason'` adds nothing; with several lists the reason must satisfy each, so only keys in every list are accepted. Lists that share no key leave nothing to accept, so only a run passes, and the refusal says so.
- **`always` and `fallback`** agents are plain names and take no policy: they stay at `'reason'`, unless a route with a policy also selects them.
- **Only with `record.requireRoutedAgents`** (on by default for a config with routes). The gate, and `probity-review-record` inside `--routed-range`, judge the policy; with the option off, or for a route without `skip`, nothing changes. The record grammar is unchanged: the reason after `skipped: ` is still free text.

## Device check (`record.deviceCheck`)

Tests that run with fakes pass code that fails on a real device or against the live service ([#262](https://github.com/JJChill/agent-skills/issues/262)). `record.deviceCheck` makes a merge that changes such code say whether anyone tried it there. It is off unless you set it:

```ts
export const review = reviewConfig({
  record: {
    enforceForPaths: CODE,
    deviceCheck: {
      paths: ['app/**/calling/**', 'app/**/push/**', '!**/*.md'],
      skip: ['no-device-behaviour', 'covered-by-live-test'],
    },
  },
})
```

A merge into a protected branch that changes a matching file then needs one of these lines in its review record:

```
Device-check: ran (Pixel 8 and iPhone 15, call both ways)
Device-check: skipped: no-device-behaviour: log text only
```

- **`paths`:** globs relative to `root`, with `!` exclusions, minus the config's `ignore` globs. At least one must not start with `!`.
- **`skip`:** which skip reasons are accepted, with the same values and matching as a route's [skip policy](#skip-policy): `'reason'` (default, any reason), `'never'`, or a list of keys.
- **Several lines** are allowed, one per device. One `ran` line is enough, and a `skipped` line beside it may then give any reason.
- **Where it is judged:** by the merge gate and by `probity-review-record` inside `--routed-range`, so merges made before you set it are not judged. It doesn't depend on `requireRoutedAgents`. Both look only at merges that need a record at all, so a file that `enforceForPaths` leaves out needs no device check.
- **A fast-forward to the branch's own upstream** is not held to it, as with routed reviewers: the merge it brings in was judged when it was made, and CI judges it on push.
- **A malformed line** (`Device-check: yes`, or one after a typed `\n`) is refused only on a merge that needs the check.
- **Before the merge:** `probity-review-route --format json` lists the matching files under `deviceCheck`. Its text output, one line per reviewer, doesn't mention them.
- **A routing error** (a shallow clone, say) denies the merge, as it does for routed reviewers.
- **Limits:** the gate reads the line; it can't tell whether the check happened. Two kinds of change are not seen ([#431](https://github.com/JJChill/agent-skills/issues/431)): a file renamed out of a covered folder, when merged with `glab mr merge`, and a submodule bump where `.gitmodules` sets `ignore = all`.

## Review obligations (TDD exemptions that name a reviewer)

Projects carve files out of TDD where no harness can drive them red, such as `!**/*Screen.kt` for thin rendering. The carve-out is only safe while review keeps those files thin, and nothing tied the two together, so logic leaked into an exempt screen ([#181](https://github.com/JJChill/agent-skills/issues/181)). An exemption can declare its obligation on the negation itself:

```ts
const rules = kotlinRuleEntries(ROOT, {
  tddGlobs: [
    'ui/web/src/**',
    {
      glob: '!ui/web/src/commonMain/**/*Screen.kt',
      id: 'thin-rendering',
      reviewWith: 'code-reviewer',
      check: 'no branching on domain state; only renders view-model fields',
      reason: 'screens are thin rendering; logic is unit-tested in the view model',
    },
  ],
})

export const review = reviewConfig({ record: { enforceForPaths: CODE, requireObligations: true } })

export default probityConfig({
  rules: [...rules, requireReviewRecord(review, { obligationsFrom: rules })],
})
```

- **Where it's accepted.** `tddGlobs` in the Kotlin, JS and Swift presets, and `tddExemptions` in the KMP preset, whose TDD globs are fixed. For hand-written blocks, use `reviewedBlock({ files: [...], rules })`. Other glob options take strings only.
- **What the block gets.** The plain `!` negation, so TDD scoping is unchanged. The obligation travels with the block as metadata.
- **Routing.** `probity-review-route` lists each obligation a diff incurs, with its files, and routes the `reviewWith` agent with the `check` as the reason. Obligations never suppress the fallback.
- **The record.** It must carry `Review-obligation: <id> (addressed by <agent>)`, and that agent must have run, not been skipped. With `requireObligations`, the merge gate denies otherwise, and so does `probity-review-record --routed-range` in CI.
- **Setup.** `probity-scope-report` lists each obligation with the number of files it covers. It warns (exit 1 under `--strict`) about a plain `!` in `tddGlobs` that declares no obligation.
- **Paths.** Obligation globs, like route globs, are matched relative to `review.root`, which defaults to the repository root. If `probity.config.ts` isn't at the root, set `root: ROOT`.

## Driving adapters by project layout (`drivingAdapterGlobs`)

Where the driving adapters live, and where the [thin-adapter judge](rules.md#enforcethindrivingadapter--forbidnewdomaindiscriminantchecks) learns what the core already exports, depends on the layout. The JS preset wires the block by default, because React apps usually keep UI and domain together. The Kotlin, KMP and Swift presets wire it only when `drivingAdapterGlobs` is set: a core-only repo has no UI, and a default glob there would only show up as a `DEAD SCOPE` in `probity-scope-report`.

| Layout | Example | `drivingAdapterGlobs` to start from | Core exports for the judge |
|---|---|---|---|
| UI with the core | a React app; a KMP app with `composeApp/` | JS: the default. KMP: `['**/composeApp/src/**', '**/src/*Main/**/ui/**', '!**/*Preview*.kt', '!**/*.xml']` (the XML exclusion keeps resource and manifest files, which hold no code, away from the judge) | `coreExportsInJudge: true` (reads `coreGlobs` source) |
| Core-only SDK with a CLI | a KMP SDK with a `cli/` module | `['cli/src/main/**/commands/**']` (leave out the composition root and config adapters) | `coreExportsInJudge: true` |
| UI-only app on a core SDK | an Android app depending on the SDK as a library | the app's `ui/` packages | `coreApiPaths: ['path/to/sdk/api']`, the SDK's `.api`/`.klib.api` dumps |
| SwiftUI with the core (one app, or core and UI targets in one repo) | an iOS app with `App/Sources/Modules/*` | `['App/Sources/**/Views/**', 'App/Sources/**/*View.swift', 'App/Sources/**/*Screen.swift', '!**/*Tests.swift', '!AcceptanceTests/**', '!**/Previews/**']` | `coreExportsInJudge: true` (reads `coreGlobs` Swift source, views left out) |
| SwiftUI app on a core package or framework | an iOS app depending on the SDK as a Swift package or XCFramework | the app's view layer | `coreApiPaths: ['path/to/Core.xcframework']`, its `.swiftinterface` files (`.private` and `.package` ones are skipped) |

Swift specifics are on the [Swift preset page](presets/swift.md#views-and-the-thin-adapter-judge).

`drivingAdapterGlobs` also feeds the design route of [`presetReviewRoutes`](#preset-review-routes). To route screens to design review without the thin-adapter rules, set `designReviewGlobs` instead; when both are set, the design route takes `designReviewGlobs`.

## No fixed waits in acceptance code (`fixedWaitGlobs`)

The JS/TS, Kotlin and KMP presets screen the acceptance suite for new fixed waits with `forbidNewFixedWaits()` ([`rules/gates.ts`](../rules/gates.ts)), the counterpart of the Swift preset's sleep screen.

- **What it matches.** Kotlin (`KOTLIN_FIXED_WAIT_PATTERNS`): `Thread.sleep`, `TimeUnit.*.sleep`, `SystemClock.sleep` and `delay(`. JS/TS (`JS_FIXED_WAIT_PATTERNS`): `waitForTimeout`, `setTimeout`, numeric `cy.wait`, `sleep(` and `browser.pause`.
- **Why `delay(` too.** Under `runTest` it only moves virtual time, but an acceptance test should advance its test clock or wait for the concluding event, not wait a set amount.
- **Scope.** The whole suite, DSL and drivers included, through `fixedWaitGlobs` (default `['**/acceptance/**']`; `[]` turns it off).
- **Delta-based.** Waits already in a file don't block edits to it, and waits named in comments don't count.
- **The poll helper.** Drivers wait through one poll-for-concluding-event helper; exempt that helper's file with a `!` glob in `fixedWaitGlobs`.

## Test isolation in the acceptance DSL (`dslIsolationGlobs`)

Every preset can judge the acceptance DSL for test isolation with `enforceTestIsolation()` ([`rules/acceptance-language.ts`](../rules/acceptance-language.ts), [#119](https://github.com/JJChill/agent-skills/issues/119)).

- **Denies:** an entity a test creates in a shared SUT reaching it without an alias, a stub keyed on the raw name instead of the aliased one, a write to a shared fixture, and clean-up of test data.
- **Passes:** closing driver resources. A DSL that builds a fresh SUT per test passes the aliasing and clean-up checks.
- **What the judge sees.** The file's first 30 lines and the changed lines with a little context, never the whole file. It isn't called when a write adds no code.
- **Opt-in** through `dslIsolationGlobs` (for example `['**/acceptance/dsl/**']`). Every DSL write that adds code costs a model call, and in-process suites with a fresh SUT per test rarely need it. Turn it on when the suite runs against a SUT that outlives a test.

## Shell writes to scoped files (`shellWriteScreen`)

Probity's content rules judge write actions: `Write`, `Edit` and `NotebookEdit` in Claude Code, the write tool in Kiro. A file changed by a shell command (`sed -i`, `cat > file <<EOF`, `tee`, `cp`/`mv`, `git apply`, or a `python3 - <<'EOF' … open(p, 'w')` script) reaches Probity as a command, so none of those rules see it. Scripted edits are an ordinary shell idiom, which makes this an easy bypass to take by accident ([#79](https://github.com/JJChill/agent-skills/issues/79)).

Every preset puts `forbidShellWritesToScopedFiles` ([`rules/shell-writes.ts`](../rules/shell-writes.ts)) first. It reads each shell command for the files it writes and denies the command when one of them falls inside any files-scoped block the preset wires (`excludeGlobs` applied), telling the agent to make the change with the write tool. The denial also says that nothing in the command ran, so any other steps in it (a branch switch, a build, a test) still need running, without the write; when it writes more than one covered file, to use one write call per file; and when the write comes from an inline script, that a script working out the new text can print it, or write it outside the covered paths, for the write tool to put in ([#266](https://github.com/JJChill/agent-skills/issues/266)). It is deterministic and costs no AI call. It covers Claude Code's `Bash` and Kiro's `shell` (through the Kiro shim) alike.

**Saying it before the first denial.** The agent-skills plugin's SessionStart notice (`hooks/probity-notice.sh`) states this rule at the start of each Claude Code context, including after a compaction, when the project has a `probity.config.*` at its root, with `.git` or `.claude` beside it, whose text doesn't hold `shellWriteScreen: false`, or also names `withShellWriteScreen` as the custom-blocks example below does (a text check: [docs/claude-code-hook.md](claude-code-hook.md) says how it can be wrong) ([#266](https://github.com/JJChill/agent-skills/issues/266)). Without the plugin, the same line comes from the [AGENTS.md template](../AGENTS.template.md).

**What it recognises.** It reads the command text and doesn't run it.

- Redirects (`>`, `>>`, `&>`) and `tee`.
- `sed -i` and `perl -i`.
- `cp`/`mv`/`install`/`ln`/`rsync` destinations, `dd of=` and `truncate`.
- Patches from `git apply` or `patch` (a heredoc or a patch file).
- `python`/`node`/`ruby`/`perl`/`bun`/`deno`/`php` scripts given inline (`-c`, `-e`, a heredoc) that call a file-writing API. Such a script counts every scoped path it names, since it can name its target through a variable or an argument, and the denial suggests reading the file with the Read tool, or reading a copy made outside the covered paths. One exception: a python script the screen fully reads counts only the paths its write calls target, so one that reads a scoped file (`open(p)`, `'r'`, `'rb'`, `read_text()`) and writes elsewhere passes. "Fully reads" is an allowlist of reads, pure calls and writes with literal targets (see [`rules/inline-script.ts`](../rules/inline-script.ts)); an unknown call, an alias, a computed target or mode, `getattr`/`exec`, an f-string, a semicolon or a line continuation drops back to counting every path, as do non-ASCII code, a lone carriage return, more than one script source (two heredocs, or a `-c` argument beside a heredoc), a heredoc python doesn't run as its script (a `<` input file, a pipe into python, a script or `-m` operand), an encoding declaration or BOM, and a heredoc, here-string or `-c` argument the shell expands.

It follows shell variables, `for` loop variables and `cd` within the command, and resolves relative paths from the session's cwd when the hook passes it (`probity-claude` and the Kiro shim do).

**What still passes:**
- binary assets: images, fonts, audio, video and PDF (`.png`, `.webp`, `.jpg`, `.ttf`, `.woff2`, `.mp4`, `.pdf` and the like), since the write tool can't write them and no content rule can judge them ([#219](https://github.com/JJChill/agent-skills/issues/219)). Only a single file passes: a redirect to a binary-named path, or a `cp`/`mv`/`install`/`ln`/`rsync` whose sources are all binary-named regular files that already exist. A directory with a binary-looking name (`evil.png/`), one the command creates first, or a path named inside a script is screened as usual ([#223](https://github.com/JJChill/agent-skills/issues/223)). `cp` or `sips --out` into a resources folder works; SVG is text and still goes through the write tool;
- a script file named on the command line (`python3 tool.py`);
- writes through `find -exec` or `xargs`;
- paths computed at run time;
- formatters (`prettier --write`, `ktlint -F`, `swiftformat`);
- `git checkout` and `git restore`.

**Commit detection.** The commit gates (`requireGreenTestRun`, `enforceSpecTestParity`, `enforceProbeReversion`, `enforceCharacterizationResolution`) read commands with the same parser (`isGitCommit`).

- **A commit** is `git` running with `commit` as its subcommand (any global options before it), or those words reaching something that might execute them: a shell, `eval`, `xargs`, `find -exec`, an interpreter, a pipeline into one, or a `$(…)`/backtick substitution the shell expands whose own command is a commit.
- **A git alias:** `requireGreenTestRun` refuses a commit made through a git alias (`git ci`, a shell alias such as `!git commit -am wip`, `git -c alias.ci=commit ci`) and asks for plain `git commit`, whatever ran before. An alias hides from every commit gate what is committed and where ([#258](https://github.com/JJChill/agent-skills/issues/258)). The other commit gates don't look for aliases themselves.
- **Not a commit:** the same words as data. That covers a quoted heredoc written to a file with `cat`, an `echo`, a `gh` or `glab` body (including `--body "$(cat <<'EOF' … EOF)"`), a `grep` pattern, and backticks inside single quotes. `"$(git commit …)"` and backticks inside double quotes still count.
- **Fail closed.** Commands not known to treat their input as data still count.

**Turning it off, and custom blocks.** `shellWriteScreen: false` switches it off. A config that adds its own `{ files, rules }` blocks next to a preset's should screen them too: build the list with the preset's screen off and wrap the whole list.

```ts
import { withShellWriteScreen } from '@jjchill/probity-rules'

rules: withShellWriteScreen(
  [...kmpRuleEntries(ROOT, { shellWriteScreen: false }), ...projectBlocks],
  { root: ROOT },
),
```

## Layered imports (`enforceLayeredImports`)

For code organised as ordered layers, where each layer may use only the layers below it: atomic design levels in a design system (tokens, atoms, molecules, organisms, templates), or presentation over domain over data. A test that scans the sources catches an upward import after the write; this rule refuses it at write time and names the layer order. No preset turns it on by default; the JS/TS preset has a `layers` option ([below](#jsts-the-layers-option)). In the Kotlin and Swift presets, add a block for the layered code:

```ts
import { enforceLayeredImports } from '@jjchill/probity-rules'

const D = 'com.example.ui.design'
// in Config.rules, after the preset's entries:
{
  files: ['ui/design/src/**/*.kt', '!**/src/*Test/**'],
  rules: [
    enforceLayeredImports({
      layers: [
        { name: 'tokens', packages: [`${D}.tokens`] },
        { name: 'atoms', packages: [`${D}.atoms`] },
        { name: 'molecules', packages: [`${D}.molecules`] },
        { name: 'organisms', packages: [`${D}.organisms`] },
        { name: 'templates', packages: [`${D}.templates`] },
      ],
      hint: 'see ADR 0012',
    }),
  ],
}
```

- **Placing a reference.** `packages` are Kotlin package prefixes or Swift module names; the prefix matching the most segments wins. A Kotlin file is placed by its `package` line, a Swift or JS/TS file by the layer's `paths` globs. A JS/TS import is placed by `paths` too, once resolved to a path (below). A reference or file in no layer is ignored.
- **What counts.** Kotlin: `import` lines and fully-qualified names in code. Swift: `import` lines, including `@testable import` and `import struct M.T`. JS/TS: the specifier of `import … from 'x'`, `export … from 'x'`, `import 'x'`, `import('x')`, `require('x')`, `import x = require('x')` and `/// <reference path="x" />`; `import type` counts, since a type is still a dependency on its layer. Comments and other string literals are skipped, and so is text in a template literal. A dynamic `import()` or `require()` counts only when its argument is a single string, or a template literal with no `${…}`. A JSDoc type import (`/** @type {import('../adapters/db').Row} */`) is in a comment, so it isn't seen.
- **`paths` and `root`.** A relative glob in `paths` is anchored at `root`. The default is the directory of the nearest `probity.config.{ts,mts,js,mjs}` at or above the working directory, which is where Probity anchors a block's `files`. If there is no config, it's the working directory. To be explicit, pass `root: import.meta.dirname` from the config file. A glob starting with `**`, `/` or a drive (`C:/`) is used as written.
- **Swift and relative `paths`.** Before the JS/TS change, a relative Swift glob (`Sources/Atoms/**`) never matched, because a write carries an absolute path, so that layer order enforced nothing. It now matches under `root`, so new upward imports are blocked. Check your layer order before you upgrade. `**/…` globs behave as before.
- **Siblings.** A nested array is a group at one rank (`[{ name: 'home', … }, { name: 'settings', … }]`): each may use lower ranks, not the others. A `*` segment does the same for packages nobody lists: `com.x.feature.*` makes `feature.home` and `feature.settings` siblings, while `feature.home.ui` may still use `feature.home`.
- **`strict: true`.** A layer may use only the rank directly below it.
- **Delta-based.** Only references the write adds block; an existing upward import doesn't freeze its file.

### JS/TS: the `layers` option

`jsRuleEntries({ layers })` wires the rule on `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts` and `.cts` files. Give each layer `paths` globs, lowest first:

```ts
jsRuleEntries({
  layers: [
    { name: 'domain', paths: ['src/domain/**'] },
    { name: 'application', paths: ['src/application/**'] },
    { name: 'adapters', paths: ['src/adapters/**', 'src/ui/**'] },
  ],
})
```

To add path aliases, `strict` or a `hint`, pass the rule's full options instead:

```ts
jsRuleEntries({
  layers: {
    layers: [/* as above */],
    aliases: { '@/*': 'src/*' }, // copied from tsconfig "paths": { "@/*": ["src/*"] }
    root: import.meta.dirname, // optional: the directory of this config file
    hint: 'see docs/adr/0003-hexagonal.md',
  },
})
```

- **Resolving a specifier.** A relative specifier (`../adapters/db`) resolves against the importing file. A specifier starting with an `aliases` key has the key replaced by its value, read from `root`; the longest key wins. Keys and values can be written the tsconfig way (`'@/*': 'src/*'`) or as prefixes (`'@/': 'src/'`); a key with no trailing `/` or `*` (`'@db'`) matches itself and its subpaths only. A value is a single path; a tsconfig array (`['src/*', 'generated/*']`) is accepted, but only its first entry is used. tsconfig isn't read, so list the aliases you use. A bare specifier is a package and in no layer: `react` and `node:fs`, but also a `baseUrl`-style `domain/order`, unless an alias maps it (`{ 'domain/': 'src/domain/' }`). The core-purity screen (`infrastructureImports`) handles packages.
- **Extensions.** A resolved path is tried as written, with each JS/TS extension, with a `.js`-family extension swapped for the others (`'./x.js'` finds `x.ts`), and as a folder's `index` file. So `src/adapters/**/*.ts` still matches `import … from '../adapters/db'`.
- **Layer globs.** Write them relative to the project root (`src/domain/**`). The preset passes them to Probity as the block's `files` too, and Probity anchors every glob that doesn't start with `**` under the config file's directory, an absolute one included, so `/home/me/app/src/domain/**` would match nothing there. A bare directory (`src/domain`, `src/domain/`, or a group like `src/{domain,core}`) means the files under it; a directory with a dot in its name needs an explicit `/**`.
- **Scope.** The block covers the JS/TS files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) under every layer's `paths`. A glob ending in `**`, `/*` or `/`, or naming a bare directory, is narrowed to those extensions. A trailing brace group keeps only its JS/TS members (`*.{ts,vue}` becomes `*.ts`), and a glob naming only other extensions (`**/*.vue`) is dropped, so `.vue` and `.svelte` files aren't read. Negated layer globs (`!src/domain/legacy/**`) still keep files out of a layer, but they don't narrow the block, so those files are still checked as importers if another layer's glob covers them. Left out: `*.test.*`, `*.spec.*`, `*.stories.*`, and `__tests__/`, `__mocks__/`, `__fixtures__/` and `fixtures/` folders (test code may reach across layers to wire a fake), plus the preset's `excludeGlobs`. It's a free screen, so it runs before every judge, the boundary judge included.
- **JSX limits.** The lexer is not a parser. In `.tsx` and `.jsx` files, a `/` after `<` is never a regex, a `/*` straight after a word (`<p>src/*.ts</p>`) is not a comment, and a `/*` or backtick that never closes is read as text. The cost of that rule: in code, a comment written straight after a word, like ``b/* note with a ` */``, is read as code, so its backtick opens a template literal. Two backticks in element text still hide what lies between them, and an apostrophe in element text hides the rest of its line.
- **Operators before `/`.** A `/` after a name, `)`, `]`, or a postfix `!`, `++` or `--` on one of them (`n! / d`, `i++ / 2`, `a ++ / 2`) is a division. So is a `/` after a property named like a keyword (`o.in / 2`, `o?.return / 2`). After other punctuation or a keyword like `return` it starts a regex. A `++` on the line after its operand is a prefix, as JavaScript reads it.
- **Known limits.** A regex literal straight after `if (…)`, `while (…)` or `for (…)` (`if (ok) /x/.test(s)`) is read as a division, since the lexer can't tell that `)` from a call's; a quote in it can then hide the rest of its line. A directory whose name has a dot (`src/core.v2`) reads as a file in a layer glob: write `src/core.v2/**`. A brace group of directories (`src/{domain,core}`) is widened to the files under each.
- **Replacing a hand-written screen.** A project that blocked `from '../adapters/…'` with a `forbidContentPattern` regex can drop it: this one also sees aliases, `require()`, dynamic and side-effect imports.

## Spec↔test traceability

The KMP and Swift presets enforce the `acceptance-testing` skill's definition of done mechanically: every scenario in a spec is claimed by an acceptance test, and every claim resolves to a real scenario. The JS/TS preset does once `specsDir` is set ([JS/TS preset](presets/js.md#spec-first)). The classic Kotlin preset wires only the write-time gate, `requireSpecBackedAcceptanceTest`; nothing there checks parity at commit, link breakage or scenario fidelity, so add those rules yourself or run `probity-spec-parity` in CI. The link is declared, not inferred: a test carries a tag, as a comment or an annotation argument.

```kotlin
// Covers: messaging.feature.md :: Scenario: Message is delivered to a contact
```

**Spec formats.** Markdown feature files (`<name>.feature.md`, `## Scenario:` headings, `(wip)`/`[scope]` markers) and Gherkin (`<name>.feature`, `Scenario:` lines, `@wip`/`@scope` tags) are interchangeable. `Covers:` tags resolve by spec *stem*, so a tag's extension needn't match the file on disk: a suite can migrate one file at a time, or reference specs from a shared `.feature` repository (say, a `docs/specs` git submodule), with parity green throughout. In a `.feature` file, `Scenario Outline:`, `Scenario Template:` and `Example:` count like `Scenario:`, and a step's docstring is only text; a `Covers:` tag writes `Scenario:` before the title whichever keyword the file uses. In a Markdown file an `Example:` line is prose. A stem present with both extensions at once is rejected as an unfinished rename.

### The rules

Three deterministic rules in [`rules/spec-test-parity.ts`](../rules/spec-test-parity.ts) hold the invariant from both ends and enforce the *order*, and a judged rule checks the content.

- **`requireSpecBackedAcceptanceTest({ specsDir, testDeclarationPattern? })`** fires at write time on the acceptance test-case layer. A write that adds a new test case must also add a `Covers:` tag naming a scenario heading that **already exists** in `specsDir`.
  - That is spec-first made mechanical: an agent can't author acceptance tests without writing the feature file first, and the deny says what to create and where.
  - It is delta-based: edits inside existing test files pass, and `(wip)`/`(planned)` scenarios count as existing (they are what outside-in work drives against).
  - Without it a tagless suite is invisible to the commit gate. On a real iOS trial, an agent produced a whole suite with no feature file and nothing objected.
  - `testDeclarationPattern` says what counts as a test-case declaration. It defaults to Kotlin/Java `@Test` or Swift `func test…`. For JS/TS the package exports **`JS_TEST_DECLARATION`**: vitest/jest/mocha `it(`/`test(` and their `.only`/`.skip`/`.each(...)(`/`.concurrent` variants, never `describe(` or an identifier that merely ends in "it" or "test" (`split(`, `submit(`, `logger.audit(`). The JS preset passes it by default.
- **`enforceSpecTestParity()`** gates relevant `git commit` actions.
  - **Which commits.** It reads the pending commit and proceeds only when the commit records the specs path (including a git-submodule pointer), the baseline file or an acceptance-test path. Git inspection failures keep full enforcement. That scoping makes a separate specs repository genuinely spec-first: its own commit can remove `@wip` before a covering test exists in the parent, while the parent commit recording the submodule pointer or test still enforces parity.
  - **The check.** It scans `docs/specs/*.feature{,.md}` (the specs directory) for scenarios, Markdown `## Scenario:` or Gherkin `Scenario:`, and the acceptance directories for `Covers:` tags, and blocks with a two-sided report: scenarios no test claims, and tags pointing at scenarios that no longer exist.
  - **What it needs.** Parity requires the *link*, not a passing run (the claiming test may still be red or quarantined). Scenarios still being driven outside-in are exempt as `## Scenario (wip):` or with a Gherkin `@wip` tag.
- **`surfaceScenarioLinkBreakage()`** fires on spec writes. Removing or renaming a scenario heading that tests still claim blocks at once, listing the affected tests, so a rename updates its `Covers:` tags in the same change instead of rotting until commit time.
- **`enforceScenarioFidelity({ specsDir, testRoots?, testFilePattern? })`** ([`rules/scenario-fidelity.ts`](../rules/scenario-fidelity.ts), [#120](https://github.com/JJChill/agent-skills/issues/120)) is the judged half of the link. The rules above prove a tag resolves; this one checks the test says what the scenario says.
  - **On a test write.** It sends each changed claimed test, read through its DSL, to the judge beside the scenario's text. It denies a different precondition, action or outcome, or an outcome the scenario doesn't state. A test that delegates to a shared scenario body in a sibling `*Scenarios.*` file is judged with that file.
  - **On a spec write.** It does the same for each changed scenario that tests already claim.
  - **Background.** A scenario in a `.feature` file is shown with the `Background:` steps that run before it, the feature's and its own `Rule:`'s, so a test may set up what they state. A Background step the test leaves out is not reported, a test that sets up its opposite is, and changing only a Background judges nothing. Markdown specs have no Background.
  - **Changing both sides.** A scenario marked wip (`@wip`, `@planned`, `(wip)`) isn't held to its claims, so a step both sides gain, or a value or outcome that changes in both, lands in three writes. Mark the scenario wip and change its text. Update the claiming test (judged against the new text). Remove the marker, which judges every claim on the scenario again, a Gherkin tag line included. In the presets, a refusal names this route. Remove the marker before you commit: with `sharedWip: 'ignore'` the parity gate doesn't notice a leftover one, and this judge skips spec edits to that scenario while it is there. Spec writes are judged only for files the preset's spec globs cover.
  - **Cost.** It calls the model only when a write changes a claim. A write with no changed claim, a claim that resolves to nothing (left to the parity rules), and a test whose body matches another test claiming the same scenario (a second driver running a shared body) all pass for free.
  - **Wiring.** The KMP and Swift presets wire it on their acceptance tests and specs; the JS preset does once `specsDir` is set. `scenarioFidelity: false` turns it off.
  - **Tier check.** Given `appScope` (beside `driverScopes`), the same call checks each changed claim's tier ([#129](https://github.com/JJChill/agent-skills/issues/129)). It reports an untagged scenario whose own text shows the wire, wiring or a platform service decides its outcome. It never reports a tagged one as over-tiered, since walking skeletons and escaped-defect scenarios are app-tier for reasons the text can't show.

### Brownfield adoption

A spec suite that predates the gate would block every specs or acceptance commit (a KMP app it was trialled on had 454 scenarios and no tags). The rule takes a `baselinePath`. Generate the baseline once and commit it:

```bash
npx probity-spec-parity --specs docs/specs --baseline docs/specs/.parity-baseline --write-baseline
```

- Baselined scenarios are exempt from the orphan check, while every new scenario is enforced from day one. Burn the file down by deleting lines as coverage lands.
- A missing baseline file means full enforcement (the greenfield default).
- Dangling `Covers:` tags are never baselined: they are wrong, not legacy.

**The baseline is where dead coverage hides.** While it exists, the parity gate is advisory for everything in it. Mutation checks surface the cost: a mutation probe that stays green under every suite usually means the behaviour's scenario is sitting in the baseline, untested. Treat every green probe as a burn-down prompt (write the claiming test, delete the baseline line), not a reason to pick a different probe.

### Per-scenario driver scopes

The rule can check coverage per *(scenario, driver scope)*, not just per scenario. It is opt-in: the presets set no `driverScopes`.

- **Declaring scopes.** Map each named scope to its test files: `driverScopes: [{ name: 'system', filePattern: /AcceptanceTests[/\\]Specs[/\\]/ }, …]`.
- **Tagging scenarios.** Tag a scenario that needs more than the default suite: `## Scenario [system]: …`, which composes with wip as `## Scenario (wip) [system]:`. A tagged scenario must be covered by a test matching that scope's pattern, on top of the base check.
- **`defaultScopes`** names scopes every scenario must satisfy even untagged (the project's standard driver set).
- **The app tier.** Declare an app scope whose driver builds the app through its shipping composition root, with fakes only at outbound ports. Tag scenarios `[app]` by the `acceptance-testing` skill's tier rules: the wire, wiring or a platform service decides the outcome; a walking skeleton per feature that reaches an external system; and escaped defects. Everything else is claimed at the component tier ([#118](https://github.com/JJChill/agent-skills/issues/118)).
- **Floors, never ceilings.** Extra coverage in other scopes is always fine.
- **Misspelling protection.** A tag naming an undeclared scope blocks.
- **Keys and baselines.** Tags never change scenario keys, so existing `Covers:` tags and baselines are unaffected. Baselined and wip scenarios are exempt from scope checks too.

The rationale and the tag convention are in the `acceptance-testing` skill's Layer 3 section.

### Shared spec repositories

When several projects consume one spec repository (typically a `docs/specs` git submodule), not every scenario is every project's to automate: a backend-enforced rule, say, or SDK-internal behaviour an app built on that SDK doesn't re-cover ([#105](https://github.com/JJChill/agent-skills/issues/105), [#106](https://github.com/JJChill/agent-skills/issues/106), [#111](https://github.com/JJChill/agent-skills/issues/111)). Three files, three meanings:

- **Exclusions file** (`exclusionsPath`; KMP and Swift default `docs/spec-exclusions.txt`; JS `parityExclusionsPath`, no default): standing decisions, "never ours".
  - Format: one `<spec>.feature :: <title> # <reason>` per line. The reason is required and should name the owner (`# backend enforces the block list`, `# covered by the SDK 2.3`).
  - Excluded scenarios skip the orphan and scope checks. They are not debt, so they never go in the baseline, and `--write-baseline` leaves them out.
  - The gate blocks a malformed line, an exclusion matching no scenario, one for a scenario a test now claims, and one for a scenario still in the baseline.
- **Baseline:** a snapshot from adoption that only shrinks. That is a convention; nothing enforces it.
- **Wip file** (`wipPath`; KMP and Swift default `docs/spec-wip.txt`; JS `parityWipPath`, no default; CLI `--wip`): "ours, not done yet".
  - Shared `@wip` markers are controlled by whichever consumer touches the spec first, so each project lists its own here. Same line format as exclusions, with a required note on what is happening or what blocks it.
  - `sharedWip: 'ignore'` (`--shared-wip ignore`) makes the specs' own markers informational, so the wip file is the only list. The default `'honor'` keeps them.
  - The gate blocks a wip line for a claimed scenario (promoted: delete the line), an excluded one, a baselined one, or none.

How they combine:

- **Precedence:** claimed > excluded > wip > baseline.
- **`ignoreTags`:** shared tags that aren't driver scopes in this project, Gherkin `@tags` and Markdown `[tags]` alike. Unknown tags not listed there still block, and a tag listed both as a scope and as ignored blocks as a contradiction.
- **Where the files live.** Keep all three outside the shared tree. The KMP and Swift baseline default is inside `docs/specs`, so a submodule consumer should override it. A commit that changes only one of these files still runs the gate.

### Live-only coverage

Some scenarios' outcomes are produced entirely by a service the project doesn't own (the backend refuses a blocked caller), so a fake can't signal them and only a live run can ([#112](https://github.com/JJChill/agent-skills/issues/112)). A live test, opt-in and usually skipped in CI, still claims the scenario, but that coverage is weaker than a test every build runs.

- **`liveTestPattern`** (CLI `--live <regex>`) marks live test files by path, like a driver scope's `filePattern`. Their claims keep counting. The CLI reports scenarios covered only by live tests as their own group (`… covered (2 by live tests only)`, then the list). The commit gate can't warn, so the pattern alone changes nothing there.
- **`liveFloorScopes`** (CLI `--live-floor a,b`) adds a floor: a scenario tagged with one of those scopes needs a claim from a test that isn't live, and a scenario covered only by live tests blocks.
- When a live test starts claiming an excluded scenario, the exclusion is stale and fails; delete it.

### A dependency's coverage

An app built on an SDK that consumes the same specs shouldn't re-cover the SDK's internals, such as offline sync or how a key backup is sealed ([#114](https://github.com/JJChill/agent-skills/issues/114)). An exclusion naming the SDK works, but nothing checks it. Instead:

1. **The SDK writes its claims** with `spec-parity.mjs --write-claims <file> --claims-source "<name> <version>"`: one line per scenario a finished test claims, pinned to a hash of the scenario's steps (`@id:offline-sync sha=1a2b3c4d5e6f`, or the title form).
2. **The app commits that file** next to its exclusions, points `dependencyClaimsPaths` (CLI `--dependency-claims <file>`, repeatable) at it, and updates it on each SDK bump.

What a claim does:

- **Covers** a scenario the app has no finished test for, while the steps in the app's specs still hash the same.
- **Wording changes.** A reworded title keeps an id claim. Changed steps void it, and the scenario is reported uncovered with a note naming the claim's source.
- **Scopes.** It meets `defaultScopes` but never a scope tagged on the scenario, so a user-facing floor still needs the app's own test.
- **Stale lines.** An exclusion or wip line for a dependency-covered scenario blocks as stale.
- **Unknown scenarios.** Claims for scenarios the app's spec revision doesn't have are ignored.
- **Reporting.** The CLI lists dependency coverage with its source. Everything stays offline: the gate reads only the committed file, never a build cache or lockfile.

### In-progress acceptance tests

A spec that drives a feature is committed with the code while it still fails, **expected-to-fail** ([#115](https://github.com/JJChill/agent-skills/issues/115)). It runs on every build and passes only while its scenario fails, so `requireGreenTestRun` sees a green build and needs no exception, and the build goes red once the feature works.

- **Markers.** The framework's own: Jest `test.failing`, Vitest `test.fails`, Swift Testing `withKnownIssue`, XCTest `XCTExpectFailure`. For Kotlin, a project-owned `inProgress { }` helper; the acceptance-testing skill gives it, since kotlin.test has no expected-failure support and no tags.
- **Claims.** A `Covers:` tag belongs to the test it sits on (the next declaration, with only comments and annotations between) or inside. When that test carries the marker (`inProgressPattern`, CLI `--in-progress`; default `DEFAULT_IN_PROGRESS_PATTERN`), the claim is **in progress**.
- **An in-progress claim is not coverage.** A scenario claimed only by in-progress tests must be wip, or the gate blocks.
- **Promotion.** A wip scenario a finished test claims is promoted, and the gate blocks until its wip marker or line goes. The spec's own marker counts only under `sharedWip: 'honor'`.
- **Which claims count.** Scope checks count only finished claims. Dangling tags and the exclusion contradictions count all of them.
- **The TDD judges** (Kotlin, Swift, JS) are told the same. An expected-to-fail test's green run is no evidence and no red. Adding a new one is allowed. Removing the marker makes it an ordinary test, and adding the marker to an existing test disables it.

### Stable ids

Scenario titles are link keys, so renames must touch the claiming tests; the breakage rule turns that into a guided step. A scenario can instead carry a **stable id**: a Gherkin `@id:<slug>` tag, or `id:<slug>` in the Markdown bracket list (`## Scenario [system, id:<slug>]: …`). References can cite it: `// Covers: @id:<slug>`, a baseline line `@id:<slug>`, an exclusion line `@id:<slug> # <reason>`. Rewording the title then touches nothing else, which matters most with a shared spec repository.

- Ids are optional and written by the spec author.
- They are unique across `specsDir`, one per scenario; both are checked at commit and by the CLI.
- An id is never a driver scope.
- Title references keep working, so a suite migrates one reference at a time.
- The breakage rule passes a title change claimed only by id, blocks dropping an id tests still cite, and, given `specsDir` as the presets pass it, lets an id move to another spec file.
- Retired ids aren't tracked, so don't reuse one.

### The CLI

Hooks only run in agent sessions, so the same check ships as a zero-dependency CLI for CI and human commits: the package's `probity-spec-parity` bin, `npx probity-spec-parity --specs docs/specs` (exit 1 on breakage).

- **Driver scopes:** `--scope system=<path regex>` (repeatable) and `--default-scopes a,b`.
- **Shared-repository settings:** `--exclusions <file>`, `--ignore-tags a,b`, `--wip <file>` and `--shared-wip honor|ignore`.
- **Walking skeletons** ([#129](https://github.com/JJChill/agent-skills/issues/129)). `--app-scope app` (a declared scope) lists feature files with scenarios needing proof but no finished claim at that scope.
  - It is a warning by default, because the commit gate has no warning channel and not every feature file reaches an external system. `--strict-skeleton` makes it fail in CI.
  - Feature files that reach no external system go in a `--skeleton-exempt <file>`, one `<spec>.feature # <reason>` per line. A line for a feature with an app-scope claim, or for no feature, is reported as stale.

## Ubiquitous language

The glossary (`docs/GLOSSARY.md`, format in [`GLOSSARY.template.md`](../GLOSSARY.template.md): one term per `##` heading, one term per concept) is wired into the Kotlin, KMP and Swift presets, and into the JS preset through `glossaryPath`. It is enforced from three directions:

- **Usage in specs:** `enforceAcceptanceLanguage({ glossaryPath })` blocks spec content naming a recorded concept with a synonym or a conflicting term. Strict mode, `requireGlossaryEntry: true`, enforces "the glossary conversation happens first": a domain concept with *no* entry blocks until the glossary gets one. Turn it on once the glossary has real coverage, not on day one.
- **Usage in code:** `enforcePortsBoundary({ glossaryPath })` gives the boundary judge the glossary, so ports and domain types naming a recorded concept with a conflicting term are violations (`ShipmentStore` when the glossary says Parcel).
- **Drift:** `surfaceGlossaryTermBreakage()` on writes to the glossary blocks removing or renaming a term that specs, tests or code still use, listing the users. Multi-word terms are matched as identifiers too (`Delivery Window` → `DeliveryWindow`/`deliveryWindow`/`delivery_window`). Retiring a term nothing uses passes silently.

All three degrade gracefully while the glossary doesn't exist, so the wiring costs nothing before the glossary conversation starts.

The drift check applies to the one glossary file: the file `glossaryPath` names when it is set (JS: with `specsDir` also set; the JS preset adds no drift check otherwise), otherwise (Kotlin, KMP and Swift presets) `docs/GLOSSARY.md` under the config's directory. Other files with the same name elsewhere in the tree, such as a second `GLOSSARY.md` in another package of a monorepo, are not checked.

## Choosing the AI judge (`ai`)

The judged rules (the TDD gate and the other AI rules) run on whatever `ai` in `probity.config.ts` names. The templates set `claudeJudge({ model: 'claude-opus-5-5' })`. With no `ai` at all, Probity uses its own judge: the Claude Agent SDK's bundled Claude Code on the logged-in account. When that account hits its spend limit, every judged write is blocked until the limit resets. To judge on kiro-cli instead, or to fall back from one to the other:

```ts
import { claudeJudge, judgeChain, kiroJudge } from '@jjchill/probity-rules'

export default defineConfig({
  rules: kmpRuleEntries(root),
  ai: judgeChain([kiroJudge(), claudeJudge({ model: 'claude-opus-5-5' })]),
})
```

### Pin the judge's model

`claudeJudge()` with no `model` judges on the installed Claude Code's default model, so a project whose CLI defaults to Sonnet gets Sonnet verdicts. The TDD judge's rules were measured on Opus.

- In a JS/TS project whose judge ran on Sonnet, it made three kinds of mistake ([#169](https://github.com/JJChill/agent-skills/issues/169)–[#171](https://github.com/JJChill/agent-skills/issues/171)):
  - it denied with text concluding the write was allowed;
  - it counted tests already on disk, or one new test, as two new tests;
  - it refused an import sent alone before the code that uses it.
- In a KMP project, a week of shadowing Sonnet 5.5 against an Opus primary found Sonnet passed 84 of 319 writes Opus denied.

Every template therefore sets `claudeJudge({ model: 'claude-opus-5-5' })`, and `/probity-update` proposes the same for a config that leaves the Claude judge unpinned, including as a `judgeChain` fallback. Opus costs more per verdict than Sonnet. To use another model, measure it first: run a `shadowJudge` with it as a candidate, or replay the [labelled judge set](evaluating.md#the-labelled-judge-set) on it.

Deterministic shortcuts that skip the judge for such writes were tried and dropped: three reviews in a row got a test-weakening or behaviour-changing write through them.

### `kiroJudge(options?)`

Runs each verdict as one `kiro-cli chat --no-interactive` call, with the prompt on stdin.

- **Model and effort.** It defaults to `claude-opus-5.5` at `high` effort. At `medium` it let a production write with no failing test through 7 times in 25.
- **Isolation.** It uses a judge-only Kiro agent, `probity-judge`, with no tools and no hooks, written into its own working directory (`<tmpdir>/probity-kiro-judge`). A judge run can't edit files, run commands or set off the Kiro shim's hook, and Kiro's saved sessions for judge runs stay out of your project. Kiro keeps one saved session per verdict there, so clear that directory now and then.
- **Agent format.** The agent file holds the fields of both Kiro agent formats and an empty `permissions` block, so either engine loads it as it is and nothing is granted ([#433](https://github.com/JJChill/agent-skills/issues/433), checked on kiro-cli 3.14.0). Give a named `agent` of your own the same set of fields: `tools`, `allowedTools` and `resources` as `[]`, `hooks` as `{}`, and `permissions` as `{ "rules": [] }`. With only the newer format's fields, the V2 engine doesn't load it and runs `kiro_default`, which has tools. With only the older ones, the V3 engine converts it and adds a rule that allows reads in the working directory.
- **What it refuses in that directory** ([#307](https://github.com/JJChill/agent-skills/issues/307)). A process running as you, such as a background job an agent's shell started, can write there. So on each call the working directory, `.kiro` and `.kiro/agents` must each be a real directory (not a symlink) that you own and no group or other user can write, as the [decision log](#decision-log) checks its own; with a named `agent`, the working directory is checked. The agent file is used only when it is a plain file of yours with one link and no group or other permission bits, holding exactly the text `kiroJudge` writes; it is read without following a symlink or waiting on a named pipe. Anything else at that name (a symlink, a hard link, a named pipe, other text, a file an older release wrote with mode `0644`) is replaced: the new text goes to a scratch file with a random name, created only if nothing is there and never through a symlink, then renamed over it, and checked again. A directory at that name can't be replaced, so it makes the judge unavailable (`agent file: not a regular file`). A directory that fails, or an agent file that still fails after the rewrite, makes the judge unavailable for that call (`Kiro judge unavailable: judge directory .kiro: writable by others (<dir>)`, `… agent file: links (<dir>)`), so a `judgeChain` moves to the next judge, or with no other judge the write is denied. A directory a release before #268 made group-writable is refused until you run `chmod 700` on it. `owner` in a reason means another user made that directory, which can happen in a shared `/tmp`; set `TMPDIR` to a directory of yours, or set both `cwd` and the chain's `stateFile`. Only these levels are checked, not the directories above the working directory, so keep `cwd` under a directory the agent cannot write. A file system that does not keep Unix mode bits (FAT, exFAT, some network shares) usually fails these checks, so the Kiro judge is unavailable when `cwd` is on one. kiro-cli then opens the agent file by name, so a process of yours that rewrites it in the moment between the check and kiro-cli's read is not caught. The check stops an agent file planted before the call. Other files in the judge's `.kiro` folder are not examined. On Windows, where there are no user ids, the directories are only made and the agent file is checked only for being a regular file with the right text.
- **Unavailable.** When kiro-cli is missing, exits with an error, prints nothing, or takes longer than `timeoutMs` (default 60 s), the verdict is "Kiro judge unavailable".
- **Answering.** kiro-cli can stay running for many seconds after it answers. Once its output holds a complete verdict and it has been quiet for a second, the verdict is taken and kiro-cli is stopped.
- **Under the Kiro shim's deadline** (kiro-cli 3.x; see [Kiro judge timing](#kiro-judge-timing)), a run also stops `fallbackReserveMs` (default 20 s) before the deadline, so the next judge in a `judgeChain` can still answer in the same hook run. With less than 10 s left after that, kiro-cli isn't started at all. Either way the chain falls back, but doesn't skip Kiro for later writes: running out of the hook's time says nothing about kiro-cli. Set `fallbackReserveMs: 0` when `kiroJudge` is the only judge.
- **Options:** `model`, `effort`, `agent` (only an agent with no tools and no hooks), `timeoutMs`, `fallbackReserveMs`, `command`, `cwd`.

### `claudeJudge(options?)`

Probity's Claude judge, for use in a chain or as `ai` on its own.

- **Which Claude Code runs it.** The one installed on the machine, not the copy bundled with Probity's Agent SDK: the binary running the current session (`CLAUDE_CODE_EXECPATH`, which hooks inherit), else the first `claude` on `PATH`, else the bundled copy. Verdicts follow your own Claude Code updates, instead of whatever SDK version Probity pins.
- **`executable`** overrides that: `'installed'` (no fallback; with none found the verdict is "Claude judge unavailable", so a chain moves on), `'bundled'`, or a path. Probity's own judge, used when the config sets no `ai`, always runs the bundled copy.
- **`model`** picks the Claude model each verdict runs on (see [Pin the judge's model](#pin-the-judges-model)). Without it, the Claude Code that runs the judge picks its default.
- **Naming.** A judge given a model is named `claude:<model>`, so `judgeChain` remembers it apart from the default one.
- **Signing in.** The judge's Claude Code signs in as the session's does, from the same login or environment. Where it can't, such as a Claude Code cloud project thread, which keeps its sign-in in the host, set a judge-only credential in the environment: `PROBITY_JUDGE_OAUTH_TOKEN` (a token from `claude setup-token`, on a Claude subscription) or `PROBITY_JUDGE_API_KEY` (a Claude API key). The judge's Claude Code gets it as `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, and only for the judge: the session never reads it under those names. Every command in the session can still read the variable, so use a credential you can revoke.

### `judgeChain([...])`

Asks each judge in order and uses the first one that is available, so the array order is the fallback order.

- **When it moves on.** Only when a judge is unavailable: kiro-cli couldn't run, or Claude reports a spend limit, quota, rate limit or authentication failure. A real verdict, deny included, stands. The last judge in a chain is always asked.
- **Skipping a dead judge.** A judge that was just unavailable is skipped for later verdicts (`skipUnavailableMs`), so one dead judge can't use up the hook's time limit. `kiroJudge()` and `claudeJudge()` are named, and the chain keeps a named judge's "unavailable until" in a state file (`<tmpdir>/probity-kiro-judge/judge-chain.json` by default; `stateFile` moves it, `false` keeps it in memory). A hung kiro-cli therefore costs one write its `timeoutMs`, and later writes go straight to the next judge until the skip runs out.
- **The state file is advisory** ([#307](https://github.com/JJChill/agent-skills/issues/307)). Anything that can write it, a process running as you included, can mark a judge unavailable, which moves calls to the next judge for at most `skipUnavailableMs` from when the chain reads it: an entry later than that is ignored, since the chain never writes one. The last judge in the chain is always asked, so judging is never skipped. It is read only when it is a regular file of at most 64 KB, without following a symlink or waiting on a named pipe; a file that isn't, isn't JSON, or isn't an object is read as empty, and an entry is kept only when its value is a finite number. Its directory is checked as the judge's directory is, before each read and each write: when it is a symlink, someone else's, or writable by others (`/tmp` itself, for example), the file is not read or written, and a skip lasts only for that hook run. Only the state file's own directory is checked, not the directories above it, so keep `stateFile` under a directory the agent cannot write. The upper bound applies only to the read that decides which judge to ask: a write keeps every entry it does not change, so chains with different `skipUnavailableMs` can share one file. It is written as the agent file is: a scratch file with a random name, created only if nothing is there and never through a symlink, renamed over it. On Windows the read follows a symlink or junction at the file and at its directory, as the write does there, and the directory is not otherwise checked.
- **Tracing.** A verdict that came from a fallback carries `meta.fallbackFrom` in the `--debug` trace: each earlier judge and why it didn't answer.

### `shadowJudge(primary, candidates, { log })`

Measures other judges on the project's real traffic, without changing enforcement.

- **How it runs.** Every verdict is asked of the primary and each candidate in parallel. The primary's verdict is the one returned, and the prompt and all verdicts are appended to `log` (JSONL, created `0600`).
- **Failures and cost.** A candidate that throws, or hasn't answered `candidateTimeoutMs` (default 60 s) after the verdict started, is logged as such and never changes or blocks the verdict. A write waits for its slowest candidate up to that limit, and each candidate adds its own spend.
- **Prompts in the log.** Prompts contain the code being judged, so keep the log out of git. `includePrompt: false` logs only each prompt's SHA-256, at the cost of replaying later. `includePrompt: 'disagreements'` keeps the prompt only where a candidate disagreed with the primary, the cases `--show` lists, which keeps a long-running log small.
- **Why not `--debug`.** Probity's `--debug` trace records verdicts, not prompts.
- **Log size.** The report reads the log line by line, so its size isn't limited by memory.

```ts
ai: shadowJudge(claudeJudge(), [claudeJudge({ model: 'claude-haiku-5-5' })], { log: '.probity/shadow.jsonl' }),
```

After a week or so of normal work, `npx probity-shadow-report .probity/shadow.jsonl` prints, per candidate:

- **Agreement:** how often it agreed with the primary.
- **Leaks:** it passed what the primary denied, the enforcement a switch would lose, as a share of the primary's denials.
- **Friction:** it denied what the primary passed, as a share of its passes.
- **Availability:** how often it or the primary was unavailable.
- **Speed and tokens:** median latency against the primary's, and tokens per model for both.

How to read it:

- **Upper bounds.** Each rate comes with its 95% upper bound (one-sided Clopper-Pearson): no leak in 20 denials still allows a true leak rate near 14%, so a small sample can't pass for a good result.
- **`--show leaks|friction|all`** lists each disagreement with its task, both reasons and the prompt hash, which finds the full prompt in the log.
- **The primary isn't ground truth either,** so read the leaks rather than going by the agreement rate.

**By judging task.** The report also splits each candidate by judging task, so it can show a candidate is good enough for one rule and not another (say, the acceptance-language check but not the TDD gate).

- **Labels.** A judge sees only a prompt, never the rule that asked, so the presets run each rule labelled with its task: the innermost name of its wrapper chain (`characterizationTest(…(enforceTdd))` is `enforceTdd`). `shadowJudge` logs the label, and `withExtractionUnderGreen`'s own judge call is labelled `extractionUnderGreen`.
- **Your own rules.** The templates export `probityConfig({...})` in place of Probity's `defineConfig({...})`: the same config, with every rule it lists labelled, so a rule a project adds next to a preset is labelled too. With `defineConfig`, such rules are logged as `(unlabelled)` unless their list is wrapped in `withJudgeTasks([...])`. The report says how many verdicts have no task and how to label them.
- **A second question.** A rule that asks the judge a second, different question must label that call itself, with `withJudgeTask('<task>', () => ctx.agent.reason(...))`, as `withExtractionUnderGreen` does. Nothing detects a missing one.

### Kiro judge timing

The Kiro judge works when the call it judges comes from a live Kiro session (Kiro → shim → Probity → kiro-cli judge). In 7 nested sessions, 13 of 14 verdicts came from Kiro, median 15 s and at most 32.5 s. The first verdict of the first session timed out at 60 s and fell back to Claude. The judge inherits the parent session's environment (`KIRO_SESSION_ID` and the like) and still answers.

A committed config with `kiroJudge()` first still works on a checkout without kiro-cli: the chain finds kiro-cli missing in milliseconds and uses Claude.

- **Speed.** Expect Kiro verdicts to be slower: around 15 s typical and 42 s at worst, against 8 s and 12 s on Claude.
- **Hook time limits.** A write occasionally takes up to three verdicts, so leave the hook enough time: a hook that times out doesn't block, and in Claude Code the write then goes ahead unjudged.
  - Claude Code's default limit for a command hook is 10 minutes, which is enough; don't set a lower `timeout` on the Probity hook.
  - The Kiro shim template's `timeout_ms` is 300000 (5 minutes). An agent config with 120000 can be exceeded by three slow Kiro verdicts, so raise it.
  - kiro-cli 3.x ignores `timeout_ms` and lets a call through once its hook has run 60 s. The shim therefore blocks at 55 s (`PROBITY_KIRO_TIMEOUT_S`), and passes that deadline to Probity: `kiroJudge` keeps 20 s of it for the next judge, so a stalled kiro-cli falls back to Claude instead of blocking the write. A kiro-cli that fails on its own (its 60 s timeout, an error exit, no answer) is skipped for later writes; one cut short only by the deadline isn't. When the shim does block, its message names the judge the call was waiting on, says the judges had all answered and the rest of the time went to Probity's rules, or says none had been asked yet.
  - When the shim stops Probity, the kiro-cli judge it was waiting on is stopped too, instead of finishing a verdict nobody reads.
- **An edit to a file not on disk yet.** Probity judges an edit (`str_replace`, or `fs_write` with `strReplace`) by reading the file and applying it, and refuses one it can't read. Under Kiro the file can still be on its way: Kiro's write tool returns before its write reaches disk, and the hooks of calls made in one turn can run before any of them does. The shim waits up to 2 s for the file (`PROBITY_KIRO_EDIT_WAIT_S`, at most 5). If it still isn't there, the shim blocks the edit and says the file isn't on disk yet. Retry once it exists, or write the whole file with `fs_write`. Probity never ran, so only the shim records this block: its decision line has `by` `probity-kiro:edit-missing` ([Lines the Kiro shim writes](#lines-the-kiro-shim-writes)).
- **Where a Kiro block is recorded.** Kiro keeps no hook output, so a blocked call's message is lost once the agent has read it. The [decision log](#decision-log) has a line for every judged call: `probity-claude` writes it, or the shim does for the outcomes the wrapper never sees, such as the shim's own timeout. Both carry the shim's stage timings under `kiro.stages`: when each of the shim's own steps before Probity finished, `worktree` (finding the Probity install), `input` (reading Kiro's event), `transcript` (finding and converting the session history), `translate` and `deadline`. The shim's timeout line also lists the judges' events under `kiro.judges`. When the decision log is on and its module is beside the shim, the shim's timeout message ends with `Stage timings: the decision log's kiro.stages.`
- **The shim's old log is deprecated.** `PROBITY_KIRO_LOG` set to a path still gets the shim's old line there, one per judged call, with the Kiro session, tool, file, outcome, a block's reason, the stages and each judge event, and the timeout message then ends with `Timings: <path>.` instead. Unset, empty or `off`, nothing is written: the shim no longer writes `<tmpdir>/probity-kiro-judge/shim-log.jsonl`. A folder an older release left there is not touched, and you can remove it by hand once nothing else uses it (`kiroJudge` keeps its working directory and `judge-chain.json` in the same folder). The named log keeps its checks: the shim writes it only to a plain file of yours with one link, in a directory no one else can write (so not `/tmp` itself), and otherwise drops the record and says why on stderr ([docs/kiro-setup.md](../../../docs/kiro-setup.md#the-shims-old-log), [#268](https://github.com/JJChill/agent-skills/issues/268)).

## Judge prompt size (`compactJudgeFiles`)

Edits to large files reach the judge as a diff ([#168](https://github.com/JJChill/agent-skills/issues/168)). A write action carries the whole file, so a judge prompt would hold it twice, before and after, and a run of small edits to a large file would resend it every time.

**When it applies.** Every preset replaces those two sections with a unified diff, plus up to 20 unchanged lines either side of each change and the file's import and package lines wherever they are. That happens when:
- the file is at least 8,000 bytes;
- the prompt holds the exact sections (Probity's `enforceTdd` and most of this package's AI rules do);
- the result is clearly smaller.

What still goes whole:
- a file with more than 1,000 changed lines;
- a new file.

Rules still see the whole file, so deterministic checks are unchanged. A one-line edit to a 45 KB file cut the TDD prompt from 100 KB to 13 KB.

**Tuning.** Use `compactJudgeFiles: { minBytes, contextLines }`, or turn it off with `compactJudgeFiles: false`. Outside a preset, wrap rules with `withCompactJudgeFiles(entries)`.

**Checking it doesn't change verdicts**, either live or later:

- **Live.** Run a `shadowJudge` with a candidate on the primary's model wrapped in `wholeFiles(...)`. That candidate is asked the uncompacted prompt, so its disagreements are the verdicts the diff alone decided differently. The shadow log records each compacted verdict's full and sent size, and `probity-shadow-report` prints how many verdicts were compacted and each candidate's agreement on compacted and whole prompts. A live shadow doubles judge cost.
- **Later** ([#174](https://github.com/JJChill/agent-skills/issues/174)). Set `compactJudgeFiles: { record: { log, sample: 0.1 } }`. A sampled share of compacted verdicts then records the whole-file prompt that wasn't sent (built locally, no model call) and the verdict the compacted prompt got.
  - **Replaying.** `npx probity-shadow-replay <log> [--judge claude|kiro] [--model ID] [--limit N] [--repeat N] [--concurrency N] [--show leaks|friction|all]` asks a judge those prompts, one call each, and prints the same agreement, leaks and friction as the report.
  - **Which judge.** By default it replays on the judge the recorded primary ran on, so disagreements measure compaction rather than a different model. A kiro primary's model isn't in its name, so pass `--model` if it wasn't kiro's default.
  - **Privacy.** A recorded prompt is about 120 KB, and it holds code and session context: keep the log local and out of git.

## Judges started together (`concurrentJudges`)

Probity's engine runs a config's rules one after another and stops at the first violation, so a write that two or more judges look at waits for all of their calls in turn ([#265](https://github.com/JJChill/agent-skills/issues/265)). In a consuming project, 2,851 hook calls over nine weeks asked two or more judges about the same write, 17.2 hours of waiting.

**What it does.** With `concurrentJudges: true` on the Kotlin or KMP preset, the first judged rule the engine reaches for a write starts every judged rule whose files scope matches that write. Each of them, when the engine reaches it, waits for its own call. The engine still waits for the rules in order, so the decision, its reason and the rule named in it are the ones the serial run gives. The deterministic screens before the first judged rule still run first, and nothing is started for a write they deny. Commands run as before.

- **Off by default.** With the option unset or `false`, the presets return exactly the entries they did before.
- **Cancelled when not wanted.** Once a result means the engine will stop (a violation, an error, or a result off the rule contract), the calls for later rules are cancelled. A cancelled `kiroJudge` run has its process group killed, and a cancelled call writes no `judgeChain` state; any call still running when Probity exits is cancelled too. A `claudeJudge` with a model or an installed Claude Code gets the cancel through the Agent SDK's abort controller.
- **Judge state in order.** A judge chain's "unavailable" memory, written by a call started early, is held back until the engine reaches that rule, and dropped if it never does, so the next hook call reads what the serial run would have left.
- **The limit.** `concurrentJudges: { limit: 2 }` caps how many judged rules run at once; the rest wait their turn in preset order. The default is every rule that matches: in that project no write had more than three judges, and three at once saved as much as no cap. `limit: 1` gives the serial timing. The cap counts calls still wanted: a cancelled call gives up its place at once, so a judge that ignores `judgeCancelSignal()` and runs on can briefly put more processes side by side than the limit. `kiroJudge` stops when cancelled.
- **The hook deadline** (`PROBITY_HOOK_DEADLINE_MS`) applies to each judge call as before.
- **Outside a preset**, wrap the final entry list with `concurrentJudges(entries, { tasks, root, limit })` from `rules/concurrent-judges`, last, after `withJudgeTasks` and after any wrapper that hands each rule its own context object (`withCompactJudgeFiles` does): a write's calls are tied to the context the engine passed, and a wrapper outside this one that swaps it per rule makes every rule start the calls again. `tasks` lists the rules to start early by their innermost name (`taskOf`); `root` is the config's directory, so relative globs match as Probity anchors them. A judge of your own that keeps state a later hook call reads can wrap that write in `whenReached(write)`, and can stop its work on `judgeCancelSignal()`; both are in `rules/judge-call`.

**Traces.** A rule's `durationMs` is now how long the engine waited for it, so the durations of one hook call no longer add up to its wall time. The pass of a rule started before the engine reached it carries a `started-early` note whose `callMs` is that rule's own time, from when its call began (not when it was queued under a limit) to when it ended. A judge call is listed in `agentCalls` under the rule the engine was waiting for when the call ended, which for a call started early can be an earlier rule, so with the option on `agentCalls` can't give judge time per rule. When an earlier rule denies, the calls started early that ended before the deny are listed under the rule the engine was waiting for, so that hook call lists more calls than the serial run would. Read per-rule time from `callMs` where the note is, and from `durationMs` for the first judged rule of a write, which carries no note because it is not started early. A rule started early that denies carries no note, because Probity's violation result has no notes; its trace entry's `durationMs` is only the time the engine waited for it. Its own time is in its calls: every verdict from `kiroJudge` and `claudeJudge` carries `meta.task`, the judging task of the rule that asked, and `meta.judge`, so a call names its rule wherever it is listed.

**What to measure before turning it on**, for a week or so each way, from the decision log or the Probity debug log. [`probity-judge-report`](#judge-time-report-probity-judge-report) prints the first two from either, split by ISO week:

- judge durations per call and the wall time of hook calls that ran two or more judges. Each verdict from `kiroJudge` and `claudeJudge` names its judging task in `meta.task`, so per-task judge time is the calls naming that task, wherever the trace lists them (see Traces);
- how often a judge was unavailable, timed out or reported a rate limit, and how often the chain fell back. Several kiro-cli or Claude Code processes at once can slow each other or reach a provider's rate limit, which the saving above does not account for;
- extra judge calls: a write an earlier judge denies now also costs the calls started for the rules after it, about 1% more calls in that project.

Three things can still come out differently with the option on, all from timing rather than from the wrapper:

- **The hook deadline** (`PROBITY_HOOK_DEADLINE_MS`): serially, a late judged rule can find no time left before the deadline and fail closed as unavailable; started together, it begins with more time left and may be judged.
- **The Kotlin parse budget:** once one parse in a hook call takes over a second, later parses are refused and those writes go to the judge, so which rule's parse comes first can change whether a rule takes its fast path or asks the judge.
- **A judge going down mid-call:** serially, a rule after the one that found a judge down skips it and is answered by the next judge of the chain; started together, both may be answered by the first judge.

The same project's replay, with stand-in judges that take each logged call's time, gave 9.8 hours of waiting in place of 17.2, or 8.5 in place of 14.1 once the judge skips of the same release are counted.

## Decision log

`probity-claude` writes one short JSON line for each hook call to a file outside the repository: what was decided, which rule or step decided it, and how long the call took ([#267](https://github.com/JJChill/agent-skills/issues/267)). Unlike the debug log, it holds no code, and a deny reason only as a hash and a length unless its text is asked for or the call comes from Kiro (see Settings), so it can stay on in every session and be kept for months. It lets denials, their causes and their cost be counted across sessions, worktrees and harnesses. It is on by default.

The hook does not write the line itself. It hands the line to a separate program, `scripts/decision-log-writer.mjs`, in a child process it does not wait for, so a slow disk delays only that child. If a line cannot be written, the line is lost and the verdict is unchanged.

### Where it goes

By default the log is in `~/.local/state/probity/decisions/<repository key>/<year>-<month>.jsonl`, or under `$XDG_STATE_HOME` instead of `~/.local/state` when that is set to an absolute path. There is one file per UTC month, never renamed.

- **The repository key** is a readable label, a hyphen, and the first 8 hex digits of a SHA-256 of the real path of the repository's git common directory (`.git`). For a checkout in a folder named `My Repo` it looks like `My_Repo-4870f6cb`. The label comes from the name of the folder that holds `.git`, which for every worktree is the main checkout's folder, since all worktrees share its `.git`. For a bare repository, which has no such folder, it is the repository's own name without a trailing `.git`. In the label, every character outside `A-Z`, `a-z`, `0-9`, `.`, `_` and `-` is replaced by `_`, leading dots are removed, and the result is cut to 40 characters; when nothing is left, the label is `repo`. Every worktree of a repository shares the common directory, so they share one key and one log. Outside git, the key comes from the project folder's own real path. The key is found by reading files under `.git`; no `git` command runs.
- **Modes.** Each directory the writer makes is `0700` and the log file is `0600`.
- **What is refused.** The base (`~/.local/state` or `$XDG_STATE_HOME`) may be a symlink, but it must be a directory you own that no group or other user can write to. Each level below it must be a real directory, not a symlink, with the same checks. The log file must be a regular file you own with one link and no group or other permission bits. The writer never follows a symlink at the file and never waits on a FIFO. A file that fails a check is refused, not fixed. Run `--check` (below) to see why and how to fix it.

### What a line holds

Keys appear in this order, and a key with no value is left out.

| Key | What it is | Where the value comes from |
|---|---|---|
| `v` | Schema version, `1` | Fixed |
| `id` | 16 hex digits for this hook call | `PROBITY_HOOK_ID` when it is 16 lowercase hex digits, else random. The Kiro shim makes one id per hook call and exports it, so its own line and the wrapper's line for that call share it (see [Lines the Kiro shim writes](#lines-the-kiro-shim-writes)) |
| `at` | When the line was made, ISO 8601 in UTC | The clock |
| `harness` | Which agent host ran the hook | `PROBITY_HARNESS` when set to a lowercase name (`^[a-z][a-z0-9-]{0,31}$`), else `kiro` when the call comes from the Kiro shim (the shim exports its start time as `PROBITY_KIRO_HOOK_STARTED`, and a value of that form marks the call), else `claude-code` when the payload has `hook_event_name`, else `unknown`. The Kiro shim also exports `PROBITY_HARNESS=kiro` itself, unless the hook command already sets `PROBITY_HARNESS` |
| `session`, `agent` | The host's session and sub-agent ids | The payload's `session_id` and `agent_id`, when each matches `^[\w.:-]{1,128}$`. Under the Kiro shim, kiro-cli 3.x sets `KIRO_SESSION_ID` to the root conversation, and the shim copies the event's own session into the payload's `session_id`. When `KIRO_SESSION_ID` matches the same form, it is the line's `session`, and the event's session becomes `agent` when the two differ, which is the case for a call made by a sub-agent |
| `tree` | Which tree Probity judged the call in | `main` for the project's main checkout, else the worktree folder's name (also when the hook runs from inside that worktree, as under Kiro), or `(other)` when that name is outside the judge report's name form |
| `trees` | How many trees Probity ran in | Present when a Bash command writes into more than one tree |
| `tool` | The tool called | The payload's `tool_name`, or `(other)` when it is not a plain name |
| `file` | The file a Write, Edit or NotebookEdit targets | Its path relative to its tree, `(outside)` when it is in no tree. Left out when another tree's run answered |
| `writes` | For Bash, the files the command writes | Up to 5 paths found by the shell-write screen's parser, each relative to its tree or `(outside)`. Never the command |
| `decision` | `allow`, `deny`, `timeout` or `error` | The answer the host got. `timeout` and `error` are blocks given without any rule's verdict: Probity ran out of time, gave no answer or could not start, or the wrapper itself failed |
| `by` | What decided a block | The rule name of the last violation or rule error in the trace. Or a fixed step: `probity:payload` (Probity could not read the payload), `probity:config` (the config did not load), `probity:usage` (a bad command line, exit 2), one of `probity-claude:config-guard`, `commit-tree` (the command hides which worktree it commits in), `config-broken`, `deadline`, `timeout`, `no-answer`, `no-probity`, `error`, `exit` and `backstop` for the outcomes the wrapper decides, or a `probity-kiro:` step for a line the Kiro shim writes itself ([Lines the Kiro shim writes](#lines-the-kiro-shim-writes)) |
| `class` | Why it was blocked | `policy` (a rule's own verdict), `judge-unavailable`, `infra` (no verdict could be had), `rule-error`, `config`, `payload` or `timeout` |
| `reasonHash` | The deny reason's fingerprint | The first 12 hex digits of its SHA-256, so equal reasons can be counted without storing them |
| `reasonLen` | The deny reason's length | In code points |
| `reason` | The start of the deny reason | Only with `PROBITY_DECISION_LOG_REASONS`, or under the `kiro` harness |
| `ms` | How long the hook call had taken when the line was made | Milliseconds from the wrapper's start |
| `missing` | What the line could not include | `trace` (no debug entry to read), `decision-line` (the line module did not load in time) or `paths` (paths were to be hashed but the key could not be read) |
| `rules` | Each rule Probity ran | `rule` (its name), `kind` (`pass`, `violation` or `error`), `ms`, `notes` (note kinds), `callMs` (for a rule started early), and `calls`: each judge call with `judge`, `model`, `effort`, `task`, `kind`, `ms`, and `unavailable`, `fallback` (how many judges failed first), `deadlineLimited` and `together` when they apply |
| `kiro` | The Kiro shim's own timings | Only for a call from the shim. `stages`: when each of the shim's steps before Probity ended (`worktree`, `input`, `transcript`, `translate`, `deadline`), in whole milliseconds from the shim's start; only names of the judge report's name form, at most 16. A timeout line the shim writes itself also has `judges` (below). See the paragraph after the table |
| `truncated` | `true` when the line was cut | A path over 256 code points, a `kiro` object dropped to fit, or a line over the cap |

A deny from a rule in this project looks like this:

```json
{"v":1,"id":"08814c06ad12e099","at":"2026-12-14T02:23:38.457Z","harness":"claude-code","session":"s1","tree":"main","tool":"Write","file":"src/A.kt","decision":"deny","by":"probe","class":"policy","reasonHash":"576c0b7e041b","reasonLen":13,"ms":285,"rules":[{"rule":"probe","kind":"violation","ms":0}]}
```

**What a line never holds:** the tool input, file contents, the shell command, a judge's prompt or its output. A rule name, note kind, task or judge label outside the forms `probity-judge-report` prints is written as `(other)`. A path outside every tree is written as `(outside)`, so no absolute path is written. A path is cut to 256 code points, ending in `…`, and the line then has `truncated: true`. A line is at most 4,096 bytes. A longer one is cut from the end, the items of `rules` first. A line the hook makes always keeps `v`, `id`, `at`, `decision`, `by`, `class` and `ms` when it is cut. A line handed to the writer from elsewhere keeps them too, except a value over 256 bytes, which is dropped at the last cut.

**The `kiro` key** comes last, so it is the first thing a long line loses. When the line would be over 4,096 bytes with it, the hook drops `kiro` before anything else is cut and sets `truncated: true`. A line written while the line module had not loaded (`missing: ["decision-line"]`) has no `kiro`, because only that module checks the stage names. With `PROBITY_DECISION_LOG_PATHS=hash`, the hook measures the line before the writer hashes its paths, so `kiro` can be dropped from a line that would have fitted once its paths were hashed. Stage times count from the shim's start, which the shim takes from `date +%s` in whole seconds, so a figure can read up to a second longer than the step took. Under bash 5 each stage itself is timed to the microsecond (`EPOCHREALTIME`); under macOS's bash 3.2 it is timed to the second as well. `probity-judge-report` reads the decision log but not the `kiro` key, so nothing in this package reads `kiro` yet.

### Settings

Set these in the environment of the hook command, for example as a prefix: `cd "$CLAUDE_PROJECT_DIR" && PROBITY_DECISION_LOG=off ./node_modules/.bin/probity-claude`.

| Variable | Values | Default |
|---|---|---|
| `PROBITY_DECISION_LOG` | `off`, `0`, `false`, `no` or `none` (any case) turns the log off. A path ending in `.jsonl` is the log file. Any other path is a folder of monthly files. The path must be absolute or start with `~/`. A relative value writes nothing, and `--check` reports it. A file named `errors.jsonl`, or with a name ending in `.errors.jsonl`, is refused in the same way, because those names are kept for notes about lines that could not be written; `--check` says so and suggests another name | Unset: the default location |
| `PROBITY_DECISION_LOG_REASONS` | A whole number of characters of the deny reason to keep as `reason`, at most 500. `0` keeps none. A call from the Kiro shim is labelled `kiro`, so under Kiro a line keeps the first 500 characters of a deny reason unless the hook commands set `PROBITY_DECISION_LOG_REASONS=0` | `0`, or `500` when the harness is `kiro` |
| `PROBITY_DECISION_LOG_PATHS` | `hash` writes `file` and each `writes` entry as an HMAC-SHA-256 of the path, cut to 16 hex digits. The key is 32 random bytes in `.path-hash-key` (mode `0600`), made on first use in `~/.local/state/probity/decisions/`, or beside a log you named. One path hashes the same in every month and repository under one key. The marker `(outside)`, for a path outside every tree, is written as it is. A path over 256 code points is hashed as cut. When the key cannot be made or read, the paths are left out and the line has `missing: ["paths"]`. Paths are never written in plain once hashing is asked for | Unset: paths in plain |
| `PROBITY_HOOK_ID` | 16 lowercase hex digits to use as the line's `id` | A random id |
| `PROBITY_HARNESS` | The `harness` label, a lowercase name such as `kiro`. Under Kiro it is not needed: the wrapper labels a call from the shim `kiro` itself | Read from the environment and the payload (see the table above) |

### Checking it

```sh
node node_modules/@jjchill/probity-rules/scripts/decision-log-writer.mjs --check
```

Run it from the project root, or pass the project folder after `--check`. It reads the same variables the hook does, so run it with the same settings. It prints where this project's log goes and whether a line can be written there:

```text
Decision log: /home/you/.local/state/probity/decisions/My_Repo-4870f6cb/2026-12.jsonl
A line can be written there.
```

When a line cannot be written, it names the file and the reason and prints a command to fix it, quoted so that it can be pasted into a shell:

```text
A line cannot be written there: /home/you/.local/state/probity/decisions/My_Repo-4870f6cb/2026-12.jsonl: log file: open to others.
To fix it: chmod 600 '/home/you/.local/state/probity/decisions/My_Repo-4870f6cb/2026-12.jsonl'
```

The remedies are `chmod 600` for a file others can read or write, `chmod go-w` for a directory others can write to, and moving the file away for a hard link or a file that is not a regular file. When a folder fails a check, the message and the remedy name that folder, which may be one above the log's own folder, such as `$XDG_STATE_HOME` itself. A folder that is a symlink where a real directory is needed gets the remedy to move that symlink away. A path with a control character in it gets the remedy in words, with no command. With `PROBITY_DECISION_LOG_PATHS=hash` it also checks the key. A refused key is named the same way, with the remedy to remove it. Hashes made after that will not match older ones. When the key's second link is a scratch file left by a writer that was stopped, the remedy is to remove that file instead, which keeps the key.

It exits 0 when the log is off or a line can be written, and 1 otherwise. It makes the log's directories, as the next hook call would, and never a file: not the log and not the key.

### When a line is not written

The writer drops a line it cannot write safely. When the log's directory itself is usable, it appends `{"at":…,"problem":…}` to an errors file beside the log, with the same reason `--check` prints and never the line or a path. In the default location the errors file is `errors.jsonl`. Beside a log you named it takes that file's name: `mine.errors.jsonl` beside `mine.jsonl`, or `2026-12.errors.jsonl` beside a monthly file. A reader of the log skips every file named `errors.jsonl` or ending in `.errors.jsonl`. Nothing is written to stderr, and the verdict is never changed. Run `--check` to see why lines are missing.

### Lines the Kiro shim writes

Under Kiro, `probity-claude` writes the line for every call it sees. Some outcomes never reach it: the shim's own deadline, a call the shim cannot translate, an install with no Probity in it. For those, the shim (`probity-kiro.sh` and its Python helper `probity-kiro-translate.py`) writes a line itself, through `probity-kiro-decision-log.py`, a Python copy of the appender that must sit beside the shim in `.kiro/hooks/`. It finds the same log as the wrapper, with the same `PROBITY_DECISION_LOG` setting and the same checks on the folders and the file.

The shim makes one `id` per hook call, exports it as `PROBITY_HOOK_ID`, and passes it on, so a call's wrapper line and shim line carry the same `id`. Under bash 5.1 or later the id is two `SRANDOM` values. Under bash older than 5.1, such as macOS's bash 3.2, it is the start time in seconds, the process id modulo 2^20 and 12 random bits, so two calls share an id only if they start in the same second, with process ids equal modulo 2^20, and draw the same 12 bits. No process is started to make it.

| `by` | `decision` | `class` | When |
|---|---|---|---|
| `probity-kiro:translate` | `deny` | `payload` | The call uses a Kiro tool the shim cannot express as a Write, Edit or Bash call (`edit_code`, `semantic_rename`, `smart_relocate`, `create_hook`) |
| `probity-kiro:translate` | `error` | `infra` | The shim's translation step failed with an exception, so the call is blocked |
| `probity-kiro:edit-missing` | `deny` | `payload` | An edit (`str_replace`, or `fs_write` with `strReplace`) whose file was still not on disk after `PROBITY_KIRO_EDIT_WAIT_S` |
| `probity-kiro:transcript` | `error` | `infra` | The shim could not write the session transcript safely (something was at its temp file's name, its directory or file was replaced, or the write failed once the file existed), not within 10 s of the hook's start, or the transcript step ended any other way (a signal, an older helper), so the call is blocked before Probity runs ([the session transcript](../../../docs/kiro-setup.md#the-session-transcript)). The line's `tool` is Kiro's tool name |
| `probity-kiro:no-probity` | `allow` | `infra` | Probity is installed nowhere and the call is the package install that fixes it |
| `probity-kiro:no-probity` | `error` | `infra` | Probity is installed nowhere, so any other call is blocked |
| `probity-kiro:timeout` | `timeout` | `timeout` | Under kiro-cli 3.x, the shim's deadline (`PROBITY_KIRO_TIMEOUT_S`, 55 s by default) passed before Probity answered |
| `probity-kiro:error` | `error` | `infra` | The shim's step that runs Probity failed on its own |
| `probity-kiro:run` | `error` | `infra` | `probity-claude` ended with no verdict and not through one of its own exits (0 or 2), for example killed by a signal, or Node could not start it; or the bare `probity` bin ended with no verdict |
| `probity-kiro:bare-probity` | `allow` or `deny` | none | The install has the bare `probity` bin but no `probity-claude`, so no wrapper wrote a line. The line has `missing: ["trace"]` |

No line is written by the shim for an event that is not JSON or a tool that changes nothing (Probity is never asked), for every outcome `probity-claude` decided and wrote itself, and when `python3` is missing. If `probity-kiro-decision-log.py` is not beside the shim, the shim writes no lines of its own and nothing else changes.

A shim line holds no file path and no reason text. A deny reason is kept only as `reasonHash` and `reasonLen`, computed as the wrapper computes them, because the shim's own reasons can name the file. `tool` is the Claude tool name the shim translated the call to (`Write`, `Edit` or `Bash`), or Kiro's own tool name for a call it could not translate, or `(other)` when there is no name of the tool form, as when the translation failed. `session` and `agent` follow the same rule as the wrapper's. `ms` counts from the shim's start, which is in whole seconds, so it can read up to a second long. `kiro.stages` has the steps the shim had finished when it wrote the line. A timeout line also has `kiro.judges`: the last 16 events the judges reported (`ask`, `answer` or `skip`), each with the judge's name (`(other)` outside the name form), `atMs` from the shim's start, and for an answer its `kind`, `ms`, `unavailable` and `deadlineLimited`. The wrapper's own lines leave the judge events out, because the trace's `calls` already hold the same judges and times.

The shim writes its line after the verdict is out. It forks a process in a session of its own that holds none of the hook's output, and the hook does not wait for it. That process loads the module, builds the line and appends it, and the append gives up after 0.5 s. With the log off, the shim starts no line writer, except a background step on the not-installed path that finds the log off and exits.

Limits:

- **Two lines with one `id`.** In three rare cases one call leaves a wrapper line and a shim line with different decisions: the shim's deadline passes after `probity-claude` has written its line but before it exits; `probity-claude` is killed after writing its line; or the shim's step that runs Probity fails after `probity-claude` answered. In each case the host blocked the call, and the shim's line (`by` of `probity-kiro:timeout`, `probity-kiro:error` or `probity-kiro:run`) is the one that says what happened. These three steps write only `timeout` or `error`, so `probity-judge-report` takes the shim line's decision over the wrapper line's only when it is one of those two ([Reading the decision log](#reading-the-decision-log)).
- **A line not finished in 0.5 s is dropped,** and no note is written in the errors file, because the note shares the same 0.5 s. A line the checks refuse does leave a note. With many hook calls at the same moment this can happen: on one machine, 8 processes writing at once lost no line, and 64 lost about 14% of theirs.
- **A stuck writer stays.** The process that writes a shim line is detached and nobody waits for it. One stuck on a file system that never answers stays until the system ends it.
- **Cost.** With the log off, a call that ends in a shim line costs what it did before this release. With the log on it costs about 4 ms more, for the fork. A normal judged call, which writes no shim line, changed by about 1 ms.

### Cost and limits

- **Time.** In 200 interleaved runs of a 4 KB Write on one machine, the median hook call took 236 ms without this change, 232 ms with it and the log off, and 242 ms with the log on, so the log adds 6 to 10 ms.
- **The line module.** The hook loads `rules/decision-line` while it reads the payload. Once it has the answer, it writes the verdict to stdout first, then waits at most 250 ms for that load. The verdict is never changed, but the host reads the hook until it exits, so a slow load can hold the hook's exit by up to 250 ms after the verdict. A first load took 72 to 76 ms on that machine and a later one 6 ms. When the wait runs out, or the module does not load, the hook writes a shorter line with `missing: ["decision-line"]`: it has the decision, the fixed `by` and `class` of an outcome the wrapper decided, and the time, but no `rules`, `file`, `writes` or tree name other than `main`.
- **An unwritable temp folder.** The hook gives each call a private folder in the temp folder for Probity's debug entries. When that folder cannot be made, as on a full disk, the call runs as it did before this release, and its line has `missing: ["trace"]`.
- **Windows.** The file checks need user ids, so on a host without them (Windows) no line is written and no child is started. The user's debug log, from the first `--debug` path or else `PROBITY_DEBUG`, is passed to Probity as one `--debug` with the path anchored to the project, and Probity writes it itself. `--check` says the log is not supported on this platform and exits 1.
- **After `SIGKILL`.** A hook killed with `SIGKILL` cannot remove its private folder, `probity-claude-debug-XXXXXX` in the temp folder, mode `0700`. It holds each run's debug entry, which is the whole payload and the rule trace, and a Probity run still going may write its entry there after the hook is gone. No other user can read it, and no later call reuses or removes it, so remove it by hand.
- **Readers.** `probity-judge-report` reads the log: with no path it reads this repository's log, and it takes the log's files or folder as paths too ([Judge time report](#judge-time-report-probity-judge-report)). It does not read the `kiro` key.

**To turn it off,** set `PROBITY_DECISION_LOG=off` on the hook command. With the log off and no debug log asked for, the hook passes no `--debug` to Probity and starts no child, so it runs as it did before this release.

## Judge time report (`probity-judge-report`)

Where a project's judge time goes, read from its own Probity debug log or decision log, so a judge skip, `concurrentJudges` or a judge change can be measured where it runs ([#265](https://github.com/JJChill/agent-skills/issues/265), [#267](https://github.com/JJChill/agent-skills/issues/267)).

```sh
npx probity-judge-report [<log or folder>...] [--since 2026-01-05] [--until 2026-02-02] [--json]
```

What each kind of argument means:

- **A file** is read whole, whatever it holds: debug entries, decision lines, or both. It must be a regular file (a link to one is fine). A FIFO, a socket or a device is refused with `cannot read <path>: not a regular file`, before anything is opened. A file named `errors.jsonl` or ending in `.errors.jsonl`, in any letter case, is skipped and counted.
- **A folder** means every `*.jsonl` directly in it, in name order, not the folders below it. Errors files are skipped. A member that is not a regular file (a link, a FIFO, a folder) is skipped without being opened, and a member that cannot be opened (refused, gone since the folder was listed, or swapped for a link after it was looked at) is skipped too. Each kind of skip is counted on the `Read:` line. A folder that cannot be listed fails the run.
- **Several paths** are read in the order given. A file reached a second time, by the same path, inside a folder also given, or through a link, is read once and counted as already read.
- **No path** reads this repository's decision log where the hook writes it now: the file or folder `PROBITY_DECISION_LOG` names, or the default folder ([Where it goes](#where-it-goes)). The report finds it with the same `PROBITY_DECISION_LOG`, `HOME` and `XDG_STATE_HOME` the hook has, so run it from the project with the hook's settings. It creates nothing. Three cases end with one line on stderr and exit 1: the log is off (`the decision log is off (PROBITY_DECISION_LOG); give a log to read`), the setting is refused (`no decision log to read:` and the reason `--check` gives), or nothing is there yet (`no decision log yet at the configured location; run node node_modules/@jjchill/probity-rules/scripts/decision-log-writer.mjs --check to see where it is`).

An error names at most a path you typed, with every character outside printable ASCII shown as `?`, and the error's code, such as `EACCES`. The usage text follows only an error in the arguments.

- **The log.** Turn on Probity's debug log, which appends one line per hook call with the payload, the response and each rule's trace. In Claude Code, add `--debug .probity/debug.jsonl` to the hook command (`./node_modules/.bin/probity-claude --debug .probity/debug.jsonl`), or set `PROBITY_DEBUG=.probity/debug.jsonl` on it. Both work, and a non-empty flag wins when both are set. Under Kiro, put `PROBITY_DEBUG=.probity/debug.jsonl ` in front of the shim's hook command in the project's agent file (`.kiro/agents/<name>.json`); the copied shim needs no edit ([Kiro setup](../../../docs/kiro-setup.md#the-debug-log)). The log has the same shape under both hosts, since the shim passes Probity a Claude Code payload. A relative path is kept in the project directory, and its folder must exist. The shim's old log (`PROBITY_KIRO_LOG`, deprecated) has no rule trace: the report counts its lines as skipped and says how many there were.
- **Who writes it.** `probity-claude` writes each entry to the debug log itself, after Probity has run. The file must be a regular file you own with one link. A symlink, a hard link, a FIFO or a directory at that path is refused with one line on stderr (`probity-claude: the debug log <path> was not written: <reason>`), and the verdict is unchanged; under Kiro that line is not shown, since the shim drops the wrapper's stderr. An existing log keeps its mode, and a new one is created `0600`. Each entry is one append, so two sessions, or Claude Code and Kiro, can share one file: in a test of eight hook calls at once, five rounds of 1 MB entries, none of the 40 lines was broken.
- **Reading.** Line by line, so a log of hundreds of megabytes fits. Lines that aren't a hook call with a trace and a date, or a decision line ([Reading the decision log](#reading-the-decision-log)), are counted and skipped; when no line is a hook call, the report says the file may be compressed or not a debug log or decision log. `--since` and `--until` take a day (`2026-01-05`, midnight UTC) or an ISO date-time with a zone (`2026-01-05T09:00Z`, `2026-01-05T09:00+10:00`), and keep the hook calls from the first up to, not including, the second. A time without a zone or an unknown option is refused.
- **Which rule a call was for.** Each verdict from `kiroJudge` and `claudeJudge` names its judging task (`meta.task`). The report reads a hook call one judge call at a time. A call naming a task is that task's, wherever Probity listed it, and the first rule of that task takes it. A call naming no task (from a log written before verdicts named their task, or from a judge other than `kiroJudge` and `claudeJudge`, such as a project's own `ai` or a fallback to one) belongs to the rule it is listed under. A rule was judged when a call names its task, a call names a second question its rule asks (`extractionUnderGreen`, which the extraction check asks inside the TDD rule), or a call naming no task is listed under it. So a TDD write the extraction check passed or denied reads as a judged pass or a policy deny of the TDD task, and the extraction judge's time stays in the `extractionUnderGreen` row. A hook call ran together when a rule carries a `started-early` note or a verdict carries `meta.concurrent: true`, which `kiroJudge` and `claudeJudge` add to every call made inside `concurrentJudges` (the first rule's included) and to no other. One case reads as serial although it ran together: with the option on and only judges that set no `meta` (a project's own `ai`), a hook call in which no rule started early passes has neither signal. That is a hook call whose first rule denies, or whose only rule started early that the engine reached denies, since a deny carries no note. Such a judge can add `concurrent: true` to its verdict's `meta` when `inConcurrentJudges()` (from `rules/judge-call`) is true. With the option on, a call naming no task that ended while the engine waited for another rule is listed there, so its time is counted under the rule that waited; a line counts the hook calls that ran together and hold such a call. When two rules of one hook call share a task, the first takes that task's calls. A call naming a task no rule of its hook call ran under (a rule started early that the engine never reached because an earlier rule denied, or a second question of a project's own rule) counts in that task's calls and hours and in no pass or deny column; a line says how many.

What it prints:

- **Totals:** the period; what was read (`Read:` debug entries and decision lines, from how many files, and the files skipped unread by why); hook calls read, lines skipped and hook calls outside the period; hook calls that asked a judge, judge calls, judge hours and hook calls denied. When decision lines were read, three more lines: hook calls by `harness` and by decision; duplicate lines dropped and hook calls a Kiro shim line decided; and, when some lines had no rules or were cut, that the rule figures are a floor. When some hook calls in decision lines ended in `timeout` or `error`, the denied figure says how many more were blocked that way (`blockedHookCalls` in the JSON), since those are blocks with no rule's verdict and are not denies. When debug entries and decision lines were both read, a line says a hook call in both is counted twice.
- **Hook calls decided by a line the Kiro shim wrote:** per step (`by`), decision and class, how many calls, and how many of them had no wrapper line (`alone`).
- **By judging task** (the innermost rule name, `taskOf`): evaluations, then one column per outcome, which add up to the evaluations less any rule that failed: `skipped` (a pass with a skip note and no judge call), `not decided` (a pass with no note and no judge call), `judged pass`, `deny no judge` (a deny with no judge call), `deny policy` and `deny infra` (a judged deny where the judge was unavailable or gave no verdict that parsed; `isUnjudgedDeny` in `rules/gates`). Then judge calls and hours, median and 90th percentile seconds per hook call, and the pass rate of judged evaluations. The log cannot tell whether a `not decided` pass was out of scope or decided by a check that leaves no note. Tasks that never asked a judge, noted a skip or denied are summed in one line. A judged deny a decision line gives no class for (see below) is in neither deny column: a line under the table counts them, and they count as judged in the pass rate.
- **Denies with no judge call, by rule:** each rule outside the task table (it never asked a judge or noted a skip, such as the shell-write screen) that denied at least once: evaluations, denies, and denies per 1,000 hook calls read ([#266](https://github.com/JJChill/agent-skills/issues/266)). A deny lands in one table only. A deny with no judge call by a task that is in the task table (because it asked a judge or noted a skip elsewhere in the period) stays in that table's `deny no judge` column; every other deny with no judge call is in this table. Rule names go through the same name check as tasks.
- **Passes by note kind and task:** how many skipped the judge, as a share of the writes the rule decided (its skips plus its judged evaluations), and how many carried the note but were judged. Kinds that print as the same name, such as two unknown kinds that both print as `(other)`, count once for the rule that noted them.
- **Kotlin fast-path declines:** writes per `kotlin-fast-path-declined:<reason>`, with their judge hours.
- **Hook calls with two or more judged tasks:** their summed judge time (the wait one after another), the longest task per hook call summed (the wait all at once), the difference, and how many had two, three or more tasks that asked a judge. A second question counts with its rule's task here, since the rule asks the two one after the other: a TDD write the extraction judge and then the TDD judge looked at is one judged task, while the task table keeps the `extractionUnderGreen` row. Hook calls that ran together get their own row, with what the engine waited (the sum of the rules' `durationMs`). A row with no hook calls is not printed.
- **Judges,** by the label in each verdict's `meta`: `kiro:<model>(<effort>)` for `kiroJudge`, `claude` or `claude:<model>` for `claudeJudge`, `claude` for a verdict logged before `claudeJudge` named itself (it carries Probity's `models` telemetry), `(after fallback)` for a fallback answer with no label, and `(unlabelled)` otherwise. Per label: calls, hours, median and 90th percentile seconds, and how many were unavailable, answered after a fallback, or cut short by the hook deadline. A call's time is the whole chain's, so a fallback answer's time includes the failed judge's attempt.
- **By ISO week** (in UTC): judge hours, judged evaluations, skips and `denies no judge` (the denies counted in the table above, all its rules together), to compare the weeks before and after a change, such as a new wording of a deny or a notice that states a rule up front. Because a rule's table is chosen for the whole period read, a week's `denies no judge` figure can change with `--since` or `--until` for a judging task that has a deterministic deny path: in a period where it made no judge call and noted no skip, its denies count here, and otherwise they stay in the task table. A rule that never judges, such as the shell-write screen, counts the same in every period.
- **Denials by rule and ISO week, judged writes, repeat denials and the next write to a denied file,** in that order at the end: see [Denials, repeats and next writes](#denials-repeats-and-next-writes).

**What it never prints.** The debug log holds source, file paths, judge reasons and fallback messages, and anyone running as you can append to the decision log, the agent being judged included. The report prints counts, durations, percentages, dates and a few kinds of name. Note kinds and decline reasons print only when this package defines them. Judging tasks print when they match `^[A-Za-z][\w.:()-]{0,79}$`, and a rule name is reduced to its task only when it is a wrapper chain of word characters and brackets. A judge label prints when each part (judge, model, effort) is one word. From a decision line, a `harness` prints only in the form the hook writes it, `^[a-z][a-z0-9-]{0,31}$`, and a decision, a class and a shim step only when they are one of the values the hook writes. Anything else is printed as `(other)` and counted. It never prints a line's `session`, `agent`, `tool`, `file`, `writes`, `reasonHash`, `reason` or `id`, a file or folder name it read, or the repository key; a message on stderr carries an error's code and at most a path you typed. So a custom rule's name, a judge model named in the project's config and the `meta.task` a custom judge sets are printed, one word each: check them before pasting the report somewhere public. There is no option that prints a log entry. A planted line can still cost time: with paths given, a long line that does not start like a decision line is parsed, as a debug entry of any size would be, so a folder anyone can write to is safer read with no path, which skips every line over the cap unparsed.

**Left out.** The report doesn't classify a judged write by what it changed (comments only, imports only, one added test), which would find new skip candidates: that needs the whole file before the write and a Kotlin lexer.

### Reading the decision log

A line is read as a decision line when it is a JSON object with `v` of `1`, an `id` of 16 lowercase hex digits, an `at` written as the hook writes it (`2026-01-05T10:00:00.000Z`, a year from 2000 to 2999), and a `decision` that is text, and it is at most 4,095 bytes without its newline, the longest line the hook writes. A longer line that starts with `{"v":` is skipped without being parsed. With no path given, the report reads only this repository's decision log, which holds no debug entry, so any line over 4,095 bytes there is skipped without being parsed, whatever it starts with. A line with a hook `id` and a `v` other than 1 is counted as a decision line of another version and skipped. Any other line is read as a debug entry or skipped, as before.

- **One hook call per `id`.** The hook's own line (the wrapper line) and any line the Kiro shim wrote for the same call (its `by` starts with `probity-kiro:`) are one hook call. A second line of the same kind with the same `id`, from the same file read twice or from another file, is dropped and counted as a duplicate. The order of lines and files does not change any figure, with one exception: when two different wrapper lines share an `id`, which only a planted line or an id collision can cause, the first one read is used, its time included, so with `--since` or `--until` between their two times the call can fall in either period.
- **Which line decides.** The rules, judge calls and times come from the wrapper line. The decision comes from the wrapper line too, unless the shim line's `by` is `probity-kiro:timeout`, `probity-kiro:error` or `probity-kiro:run` and its decision is `timeout` or `error`: then the host blocked the call after the wrapper wrote its line ([Two lines with one `id`](#lines-the-kiro-shim-writes)), so the shim line's decision and class are used. A shim line of those steps with any other decision does not count and is reported on the duplicates line. A shim line with no wrapper line is a hook call of its own, with a decision and no rules.
- **The period.** A hook call belongs to `--since` and `--until` by its wrapper line's time when there is a wrapper line, and by its shim line's time only when there is none. So a wrapper line just before a boundary and its timeout line just after it are one hook call in the first period, decided by the timeout, and none in the second. `outside the period` counts hook calls, not lines.
- **Lines with less in them.** A line with `missing: ["trace"]` or `missing: ["decision-line"]` has no rules: it is a hook call with a decision and no rule facts. A line with `truncated: true` was cut to fit and may have lost rules from the end. The report counts both and says that the rule figures are then a floor.
- **Durations** over one hour in a decision line count as 0, so a planted figure cannot swamp a total.

### How the figures differ from a debug log's

For one hook call, the figures from its debug entry and from its decision line are the same, except:

- **Whole milliseconds.** A line keeps each rule's and judge call's time in whole milliseconds, so a total can differ by up to half a millisecond a figure.
- **The policy or infra split.** A line keeps the class of its denying rule only, the last violation or rule error, named by `by`. Another judged deny in the same hook call, or a judged deny in a call the wrapper allowed, has no class, so it is in neither `deny policy` nor `deny infra`, and a line under the task table counts such denies.
- **An unknown decline reason.** A line writes `kotlin-fast-path-declined:<reason>` with a reason this package does not define as a plain `(other)` note, so it counts as an `(other)` note kind instead of an `(other)` decline. A line has already merged unknown names into `(other)`, so the count of names printed as `(other)` can be lower.
- **The time.** A line's `at` is when the wrapper made the line; a debug entry's `datetime` is Probity's. A call near a week or period boundary can fall on different sides.
- **The decision.** A line has the answer the host got. A deny the wrapper lifted, as for a package install, reads as an allow, and `hook calls denied` counts it as one in the debug log only.
- **An old Claude verdict.** A verdict from before `claudeJudge` named itself that also has a `model` is labelled `claude:<model>` from a line and `claude` from the debug log.

Nothing in a debug entry ties it to its decision line, so a debug log and the decision log of the same period count each hook call twice. The report then says so in one line.

### Denials, repeats and next writes

Four sections end the report ([#267](https://github.com/JJChill/agent-skills/issues/267)). Each is left out when it has nothing to show, and `--json` always has its key: `denialWeeks`, `judgedWrites`, `repeatDenials` and `nextWrites`. Rules are named by task, as in the task table. The first section comes from both kinds of log. The other three need each call's session and files, which only a decision line holds, so a debug log alone leaves them empty, and when any debug entry was read a line says they come from decision lines only.

A **write** is a call by a write tool (`Write`, `Edit`, `MultiEdit` or `NotebookEdit`) that has a `file`, or a `Bash` call whose `writes` holds the paths the shell-write screen found. A read that has a `file` is no write. Under Kiro a delete reaches Probity as a shell command (`rm`), whose paths the shell-write screen does not read, so a deletion is no write in these figures: it is not a next write, and a denied deletion is counted under the next-write table.

- **Denials by rule and ISO week** (both kinds of log). A row is one ISO week and the task of the rule that denied. `denies` counts the hook calls that rule denied. A call a step denied (such as `probity:payload`) or a Kiro shim line decided is no rule's denial. The columns split the denials by how the denying rule ended: `no judge` (it asked no judge), `policy` and `infra` (a judged deny, split by the line's `class` as the task table splits it), and `rule error` (the rule failed). A line under the table counts the denials in no class column, whose lines give no class for the denying rule, as when a cut line lost its result.
- **Judged writes** (decision lines). The rows are write-tool writes, shell-command writes and the total. `judged` counts the writes for which some rule asked a judge. `denied` counts those that were denied, by any rule or step, including a rule that asked no judge, such as the shell-write screen denying a write another task judged and passed. `deny rate` is `denied` over `judged`. A call a Kiro shim line decided, such as its timeout, is counted under `shim decided` and never as denied. In the table by task, a row's `judged` counts the writes that task asked a judge about, and its `denied` only that task's own denies, so the rows need not sum to the total.
- **Repeat denials** (decision lines). A row is a task. A repeat is a denial by the same task with the same reason hash as an earlier denial for one harness, session and agent (a missing agent is the root conversation). `denials` counts the denials that carry a session and a hash, `repeats` how many of them repeat an earlier one (three equal denials are two repeats), and `sessions with a repeat` how many of those actors had at least one. Denials without a session or a hash are counted in a line under the table. The report reads nothing outside the period, so a repeat whose first denial falls before `--since` is not counted.
- **The next write to a denied file** (decision lines). A row is a task, and each of its denials counts once, in one column. The denied files are the denial's `file` and its `writes`, less `(outside)`. The next write is the earliest later write to any of them, by time and then by id, in the same harness, root session and tree, by any agent, so a sub-agent's retry counts. Reads are passed over. The columns are `tool` (allowed, by a write tool), `shell` (allowed, by a shell command), `same rule` (denied by the same task, however its rule is wrapped), `other rule` (denied by another rule), `other` (any other decision: a timeout, an error, a step's deny) and `none` (no later write in the period). The comparison uses the task the line names, before it is checked for printing, so two rules that both print as `(other)` are told apart when the line holds their names; a rule name the hook could not write is `(other)` in the line itself, and all such names count as one rule. A line under the table counts the denials that name no file or have no session. A denied shell command can be followed only when the screen found its paths, and is counted under the table otherwise. A denial near the end of the period shows `none` when its next write falls after `--until`, so widen the period to see it. A command that writes into several trees keeps each path relative to its own tree, so its next write can be missed. With `PROBITY_DECISION_LOG_PATHS=hash`, files match by their hash, which gives the same counts. A line written when the key could not be made has no paths (`missing: ["paths"]`), so its denial is counted under the table.

**The weekly denials against the task and week tables.** The weekly denials table counts hook calls, by the rule that denied each. The task table and the week table count rule results. So their figures can differ in four ways:

- (a) The week table's `denies no judge` counts only the rules in the table of denies with no judge call. The weekly table's `no judge` counts every deny by a rule that asked no judge, including a judging task's deny that needed no judge.
- (b) From a decision line, the task table counts a rule's violation even when a Kiro shim timeout overruled the call, or when the wrapper lifted the deny to an allow. The weekly table counts neither, since the call was not denied by that rule. A debug log records Probity's own answer, so from a debug log both tables count such a call.
- (c) The weekly table counts a rule error that denied the call under `rule error`. The task table has no deny for it.
- (d) When several rules of one hook call found a violation, the task table counts each of them, and the weekly table counts only the one that denied, the last.

**Planted lines.** These figures count what the log holds. The agent being judged can append lines to the decision log, so a planted line can add its own weight to a count. Nothing from a line is printed except names that pass the checks in [What it never prints](#judge-time-report-probity-judge-report).

### An example

The sections before the four above, from seven generated lines and an errors file in one folder: a line read twice, a wrapper line and the timeout line of the same call, a translate line alone, a line written without the line module, and a line of version 2.

```text
Probity judge report
Period: 2026-01-05T10:00:00.000Z to 2026-01-07T11:00:00.000Z
Read: 0 debug entries, 6 decision lines from 1 file; skipped unread: 1 errors file
Hook calls read: 4; lines skipped: 1; 1 decision line of another version
Hook calls from decision lines by harness: claude-code 2, kiro 2; by decision: deny 2, allow 1, timeout 1
Duplicate decision lines dropped: 1; hook calls decided by a Kiro shim line: 2
1 line had no rules (no trace or no line module): the rule figures are a floor
Hook calls that asked a judge: 2; judge calls: 2; judge hours: 0.01; hook calls denied: 2 (1 more was blocked by a timeout or an error)

By judging task (hours and seconds are judge time):
  task        evals  skipped  not decided  judged pass  deny no judge  deny policy  deny infra  calls  hours  p50 s  p90 s  pass rate
  enforceTdd      2        0            0            1              0            1           0      2   0.01    4.0   19.0      50.0%
  not decided: a pass with no note and no judge call, which was out of scope or decided by a check that leaves no note; the log cannot tell which

Hook calls decided by a line the Kiro shim wrote (alone: no wrapper line for the call):
  step                    decision  class    calls  alone
  probity-kiro:timeout    timeout   timeout      1      0
  probity-kiro:translate  deny      payload      1      1

Judges (by the label in each verdict):
  judge          calls  hours  p50 s  p90 s  unavailable  fallback  deadline
  kiro:m1(high)      2   0.01    4.0   19.0            0         0         0

By ISO week:
  week      judge hours  judged evals  skips  denies no judge
  2026-W02         0.01             2      0                0
```

The four sections at the end of a report, from nine generated lines in two files: two sessions, one with a sub-agent, judged and unjudged denials, a shell command's writes, a timeout, and a denial with no session.

```text
Denials by rule and ISO week (hook calls each rule denied, by the class the call ended with):
  week      task                       denies  no judge  policy  infra  rule error
  2026-W02  enforceAcceptanceLanguage       1         0       1      0           0
  2026-W02  enforceTdd                      2         0       2      0           0
  2026-W02  shellWriteScreen                1         1       0      0           0
  2026-W03  enforceTdd                      2         0       1      1           0

Judged writes (write calls that asked a judge; denied: by a rule or a step, not a Kiro shim line):
  writes         judged  denied  deny rate  shim decided
  write tool          6       5      83.3%             0
  shell command       1       0       0.0%             0
  total               7       5      71.4%             0

Judged writes by task (writes the task asked a judge about; denied: by that task):
  task                       judged  denied  deny rate
  enforceTdd                      7       4      57.1%
  enforceAcceptanceLanguage       1       1     100.0%

Repeat denials (the same rule and reason hash again, for one harness, session and agent):
  task                       denials  repeats  sessions with a repeat
  enforceTdd                       3        2                       1
  enforceAcceptanceLanguage        1        0                       0
  shellWriteScreen                 1        0                       0
  1 denial had no session or no reason hash and is not counted here

The next write to a denied file (same harness, session and tree, any agent; by time, then id):
  task                       denials  tool  shell  same rule  other rule  other  none
  enforceTdd                       3     0      0          1           1      1     0
  enforceAcceptanceLanguage        1     0      1          0           0      0     0
  shellWriteScreen                 1     1      0          0           0      0     0
  tool, shell: an allowed write, made by a write tool or by a shell command
  same rule: denied by the same task, however wrapped; other rule: denied by another
  other: another decision; none: no later write in the period
  1 denial named no file or had no session and is not counted here
```
