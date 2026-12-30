# Changelog

## 0.4.108

**The Kiro judge's agent file no longer trips kiro-cli's format upgrade** ([#433](https://github.com/JJChill/agent-skills/issues/433)). `kiroJudge` wrote `probity-judge.json` in Kiro's older agent format. kiro-cli 3.14.0's V3 engine converted it on launch, leaving a `.bak` and adding a rule that allows reads, or refused to run it, which made the judge unavailable. The next judge call wrote the old text back.

- **Now:** the file also has a `permissions` block with no rules. Both of Kiro's engines load it unchanged, and it grants nothing.
- **Migration:** none; the file is replaced on the next judge call. Every project on a machine shares that file, so one still on an older release keeps writing the old text back until it updates.
- **Leftover backups:** one could be left on each judge call, so there may be thousands. To delete them: `find "${TMPDIR:-/tmp}/probity-kiro-judge/.kiro/agents" -name 'probity-judge.json.bak*' -delete`.

## 0.4.107

**A merge can be required to say whether it was tried on a device** ([#262](https://github.com/JJChill/agent-skills/issues/262)). Set `record.deviceCheck: { paths, skip }` in the `review` export, and a merge into a protected branch that changes a matching file needs `Device-check: ran (<what and where>)` or `Device-check: skipped: <reason>` in its review record.

- **Off by default.** Nothing changes for a config that doesn't set it, including one whose merge messages already hold a `Device-check:` line in another form.
- **`skip`** limits the accepted reasons, with the same values as a route's skip policy: `'reason'` (default), `'never'` or a list of keys.
- **Judged by** the merge gate, and by `probity-review-record` inside `--routed-range`. The gate can't tell whether the check happened.
- **Migration:** none. See [Device check](docs/options.md#device-check-recorddevicecheck).

## 0.4.106

**The merge gate no longer judges the wrong branch after five more steps in the same command** ([#388](https://github.com/JJChill/agent-skills/issues/388)). Each let an unreviewed merge into a protected branch through.

- **A `git switch` or `git checkout` that can fail:** in `git switch topic; git merge …` the merge runs even when the switch fails (no such branch, or one checked out in another worktree). Unless `&&` joins every step from the switch to the merge, the merge now has to pass on both branches. The gate reads only `&&`: `|| exit 1`, `if …; then` and `set -e` are safe in the shell but are held to both branches too.
- **A branch named by a variable** (`git switch "$BRANCH" && git merge …`), or by `@{-1}`: the gate can't tell which it is, so it treats it as protected.
- **`git checkout main --`** with no path after it switches branch, and now counts as that. So do `git switch -- main`, `-Bmain`, `--force-create=main` and `-t origin/main`.
- **`(cd ../other); git merge …`:** a `cd` inside `( … )` ends with it. The commit gate had the same fault when the `(` followed a shell keyword (`do (cd ../other && ls)`), and then judged the commit in the wrong directory too.
- **A branch the command itself moves:** after `git checkout -B x`, `git switch -C x`, `git branch -f x`, or a delete, rename or copy that involves `x`, a merge of `x` into a protected branch is denied, even with a record. The gate reads `x` before the command runs.
- **Migration:** no config change. A command that is now denied works when the switch and the merge are joined with `&&`, and when a branch is moved or deleted in a command of its own.

## 0.4.105

**A `gh pr merge` body may hold only the review record** ([#341](https://github.com/JJChill/agent-skills/issues/341)). `requireReviewRecord` denied it with "no Reviewed-by-agent trailer in the last paragraph", because it read the first line of the body as the commit's subject. GitHub puts a subject of its own above the body, so the record does end the message.

- **Unchanged:** `git merge -m` and `glab mr merge -m` give the whole message, so there the record still needs a subject and a blank line before it.
- **Line ends:** a message with Windows line ends is split into the same paragraphs as any other, and a `\n` typed inside a trailer line gets a deny that asks for real line breaks.
- **Migration:** none.

## 0.4.104

**A green test run counts only for the worktree it ran in** ([#421](https://github.com/JJChill/agent-skills/issues/421)). `requireGreenTestRun` placed a run only by an absolute `cd` at the start of its command. Written any other way (`cd ../wt-a && npm test`, `npm --prefix ../wt-a test`, or a plain `npm test` from a session in that worktree), a run in one worktree let a commit through in another whose code was never tested.

- **Now:** the gate reads each run's place from the whole command and from the folder the session was in when it ran.
- **New refusal:** a green run whose place the command doesn't show (`cd "$DIR" && npm test`) no longer counts. The deny names the run and asks for `cd <path> && <test command>`.
- **Kiro:** the translated transcript now records the folder each call started in: the shell call's own `cwd`, else the session's. Refresh the shim to get it.
- **Unchanged** in a repository with a single worktree.
- **Migration:** none. The folder comes from the transcript, so run the hook through `probity-claude`; without it, a run is taken to have started in the session's current folder.

## 0.4.103

**A commit is judged in the worktree it is made in, wherever the command's `cd` is** ([#419](https://github.com/JJChill/agent-skills/issues/419)). From a session in the main checkout, `export X=y; cd ../<worktree> && git commit …` was judged against the main checkout's files, so a commit with a characterization marker still in the worktree went through. Only a `cd` that was the command's first step, followed by `&&` or `;`, was noticed.

- **Now:** `probity-claude` and the commit gates follow every step of the command: `cd` anywhere, on its own line, in a subshell, an `if` or a `case`, `pushd` and `popd`, `git -C`, and variables the command sets. `git -C <a> log; git commit` is no longer taken for a commit in `<a>`.
- **Several commits:** a command that commits in more than one tree is judged in each, and needs a green test run in each. The first deny stands. When a `cd` may not have run (`[ -d x ] && cd x; git commit`), both places count.
- **New refusal:** when the text doesn't show where the commit runs (`cd "$DIR"` with `DIR` set elsewhere) and the repository has more than one worktree, the commit is denied. Write the path out: `cd <path> && git commit …` or `git -C <path> commit …`. `$HOME`, `$PWD`, `$(pwd)` and `$(git rev-parse --show-toplevel)` are read.
- **Migration:** none for a config that uses the presets. A config of its own that imports `commitDirectory` or `nestedCommitTree` from `rules/commit-target` needs `commitDirectories` or `nestedCommitTrees`, which return every place the command commits in.

## 0.4.102

**An edit through a symlink to another repository is judged by that repository's config** ([#324](https://github.com/JJChill/agent-skills/issues/324)). `probity-claude` ran the project's config for a file under `links/<repo> -> ../<repo>`, so a workspace with no rules of its own let every such edit through.

- **What changes:** an Edit, Write or Bash call that reaches a repository through a symlink in the project now runs that repository's `probity.config.*`, as for a repository cloned inside the project.
- **Links to files:** a file is judged by the config of the tree it lands in. A link to one file in a linked repository, a nested clone or a worktree counts, also when the file doesn't exist yet. Before, the tree that held the link judged it. It still does when the landing has no config to use, and for Bash both trees judge.
- **Without a config** in the linked repository, the project's config judges the call, as before. The same goes for a repository folder or config that belongs to another user or that everyone can write to, since the config is code the hook would run.
- **Migration:** none for most projects. If a linked repository's packages are installed neither there nor in the project, its calls are denied with "Run npm ci in <repo>".

## 0.4.101

**Spec parity reads `Example:` and `Scenario Template:` in `.feature` files** ([#400](https://github.com/JJChill/agent-skills/issues/400)). Gherkin treats them as `Scenario:` and `Scenario Outline:`, but the parity gate, the scenario-fidelity judge and `spec-parity.mjs` skipped them, so nothing asked for a test.

- **Migration:** a project that uses either keyword may see those scenarios reported as uncovered. Claim each with `// Covers: <spec>.feature :: Scenario: <title>` (the tag always says `Scenario:`), tag it `@wip`, or add it to the parity baseline.
- **Docstrings:** a line inside a step's docstring no longer counts as a scenario, a tag or a comment. A fence in a description, or one never closed, is an ordinary line.
- **Dependency claims:** the hash changes for a scenario followed directly by a `Scenario Template:`, and for one whose docstring has a line that starts like a comment, a tag or a keyword (`# …`, `@Test`, `Example:`). If a claim list has one, the dependency writes its list again with 0.4.101 or later, and the app takes the new list and 0.4.101 together.

## 0.4.100

**The commit gates also find a mutation probe that is only staged** ([#397](https://github.com/JJChill/agent-skills/issues/397)). The commit gates looked for markers on disk only, so a break staged with its marker went in after the file on disk was restored.

- **`enforceProbeReversion` and `enforceCharacterizationResolution`** also read the staged version of each file they cover, and list such a file as `(staged)`. Run `git add <file>` to clear it. Commits that take the file from disk (`git commit -a`, `git commit <path>`, `git add … && git commit`) still pass.
- **`withProbeExemption`:** when a file was renamed with `git mv` and not committed yet, the write that removes its last marker is compared with the file at its old path. Before, all of it was judged as new, and existing code could be refused. That still happens to the last file in a chain of renames (`b` to `c`, then `a` to `b`).
- **Migration:** none.

## 0.4.99

**The paired-specs check covers `glab api` merges and `GITLAB_REPO`** ([#403](https://github.com/JJChill/agent-skills/issues/403)). With `record.pairedSpecs` on, both let a specs merge request land before its code.

- **`glab api`:** a merge, or an addition to a merge train, is now held like `glab mr merge`, with or without `requireMergeTrain`.
- **`GITLAB_REPO`:** set in front of the command or exported earlier in it, it now chooses the project when there is no `-R`, as in glab. This applies to every `glab mr merge` the gate judges.
- **Migration:** with `pairedSpecs` on, an API merge that names its project by number or through a variable is refused. Use `glab mr merge <number> -R <group>/<project>`. Projects without `pairedSpecs` need no change.

## 0.4.98

**A characterization marker directly above its test is accepted in more shapes** ([#391](https://github.com/JJChill/agent-skills/issues/391)). `// probity: characterization` was refused as misplaced in these:

- **Kotlin:** above `@[Test Ignore]`, `@Foo<Bar>("x")`, `fun <T> a()`, a comment between modifiers, or an annotation whose string holds a quoted expression.
- **Swift:** above `@available (iOS 17, *)` with a space, a string with a quoted interpolation, or a raw string such as `#"a"b"#`.
- **Both:** above a nested block comment, or after a URL on a line of a doc comment.

**Test names with letters outside ASCII are read whole.** `fun größe()` was recorded as `gr`, so a failure of any test starting with those letters could prove it. A name that starts with such a letter, like `été`, wasn't seen at all, and its marker was refused.

## 0.4.97

**The merge gate no longer judges the wrong branch after a file checkout or a fetch** ([#388](https://github.com/JJChill/agent-skills/issues/388)). Both let an unreviewed merge into a protected branch through.

- `git checkout README.md && git merge feature`: the gate took the file name for a branch. It now stays on the current branch. A checkout of a name git doesn't know (`"$FILE"`, a typo) no longer counts as leaving the protected branch, and neither does `git checkout HEAD`.
- `git fetch origin feature && git merge FETCH_HEAD`: the gate read the ref from before the fetch. A merge into a protected branch is now denied when a `git fetch`, `git pull` or `git remote update` earlier in the same command can move what it names: `FETCH_HEAD`, a remote-tracking branch such as `origin/feature`, or a local branch it updates.
- **Adapters:** a custom `ReviewRecordGit` can add the optional `checkoutKind`. Without it, a checked-out name is taken for a branch, as before.
- **Migration:** run the fetch in a command of its own, then the merge. The same goes for checking out a branch the fetch has just brought in, or one named by a variable, before a merge.

## 0.4.96

**The green-test gate covers code brought in by `git cherry-pick`, `git revert` and `git am`** ([#258](https://github.com/JJChill/agent-skills/issues/258)). They commit code from another commit or a patch, and never reached the gate.

- **Now:** `requireGreenTestRun` refuses them when they commit directly, even after a green run, because that run tested other code. The refusal names the route: bring the change in with `--no-commit` (`git apply --index` in place of `git am`), run the suite, then `git commit`.
- **Earlier runs don't count** once a change has come in that way or through `git apply`. Bringing one in and committing it in the same command is refused.
- **Scope:** with `enforceForPaths`, one that touches no matching file still passes when it runs in a call of its own.
- **Unchanged:** `git merge` and `git rebase` are not gated.
- **Migration:** agents that cherry-pick, revert or apply mailed patches need the extra step.

## 0.4.95

**The green-test gate refuses a commit made through a git alias, and no longer mis-scopes one from another index file** ([#258](https://github.com/JJChill/agent-skills/issues/258)).

- **Aliases:** `git ci -m x`, with `alias.ci=commit` in the git config, never reached a commit gate, because the command doesn't hold the word `commit`. `requireGreenTestRun` now looks an unknown git subcommand up in the config and refuses one that leads to a commit, shell aliases (`!git commit …`) and `-c alias.ci=…` included. It asks for plain `git commit`, even after a green run: the alias can hide a `-a`, and the commit gates read the files and the tree from the command's own words.
- **`GIT_INDEX_FILE`:** `GIT_INDEX_FILE=/tmp/idx git commit` was scoped by git's own index, not the one it commits. With `enforceForPaths`, a command that sets it now needs the test run.
- **Migration:** if your agents commit through an alias, have them write `git commit`.

## 0.4.94

**The JS preset's `layers` screen runs before the boundary judge** ([#260](https://github.com/JJChill/agent-skills/issues/260), seen in a consuming project). A file under `coreGlobs` that imported a layer above it was denied by the ports-boundary judge, a model call, before the free layer check ran. `jsRuleEntries({ layers })` now puts the layer block first, so that write is denied at once and names the layers. The same writes are allowed and denied as before. A write that breaks both a layer and a core-purity rule now gets the layer message first; set the `layers` option's `hint` to name your ports.

## 0.4.93

**`AGENTS.template.md` no longer tells every project to merge with `git merge --no-ff`** ([#343](https://github.com/JJChill/agent-skills/issues/343)). In a project that merges through GitLab or GitHub, that command can be refused on a protected branch, so an agent following the rule lost a round. The rule now says to merge with the project's command, always creating a commit. The `code-review-and-quality` skill names the GitLab and GitHub commands, with `git merge --no-ff` for a project that names none. No rule changed.

## 0.4.92

**The scenario-fidelity judge sees the Background, and its refusals say how to change a scenario and its test together.**

- **Background** ([#373](https://github.com/JJChill/agent-skills/issues/373)): a test that set up what its feature's `Background:` states could be refused for a precondition the scenario doesn't state, because the judge saw only the scenario's own steps. It now sees the feature's Background and the scenario's own `Rule:` Background. A Background step the test leaves out is not reported.
- **Changing both sides** ([#347](https://github.com/JJChill/agent-skills/issues/347), [#374](https://github.com/JJChill/agent-skills/issues/374)): when a value or outcome changes in both files, either order of edits is refused. Marking the scenario wip already allowed it, but only the docs said so. In the presets, a refusal now names the route: mark the scenario wip and change its text, change the test, then remove the marker before you commit, which judges the pair again.

## 0.4.91

**A marked mutation probe skips the architecture judges too** ([#395](https://github.com/JJChill/agent-skills/issues/395)). A write marked `// probity: mutation-probe` skipped only the TDD gate, so a break that put a domain rule in an adapter was refused, although that is often the break that proves the test. In the Kotlin, KMP and Swift presets:

- **Skipped while marked:** the ports-boundary, thin-driving-adapter, forwarding-only and adapter-observability judges. Deterministic screens still apply, and `git commit` is still blocked while a marker is on disk.
- **Judged when the marker goes:** those judges compare the write that removes the last marker with the last commit, not the file on disk, so a break left behind counts as added code.
- **The commit block looks in more folders:** it skipped every folder named `build`, `out` or `dist`, so a marker in a package such as `src/main/kotlin/shop/adapter/out` was never found. Below a `src` or `Sources` folder those names are now scanned. This applies to characterization markers too.

For your own config, `withProbeExemption(rule, { filePattern })` wraps a judge. Use it only with `enforceProbeReversion`, and give both the same `filePattern`.

## 0.4.90

**`record.pairedSpecs` holds a specs merge until its code has landed** ([#390](https://github.com/JJChill/agent-skills/issues/390)). It is off by default, for GitLab projects that keep their executable specifications in a submodule. With it on, `glab mr merge` into a protected branch of the specs project is refused:

- until the code project's submodule, on its main branch, points at a commit that contains the specs merge request's head;
- when it would squash or rebase, which lands a different commit from the one the code points at;
- when the gate can't look either of those up.

A `Paired-code: none (<reason>)` line in the merge message lets a specs change that needs no code through. A custom git adapter can supply `mrHead`, `submoduleCommit` and `containsCommit`. See [options.md](docs/options.md#paired-specs).

## 0.4.89

**`record.requireMergeTrain` refuses GitLab merges that skip the merge train** ([#380](https://github.com/JJChill/agent-skills/issues/380)). It is off by default, for projects that use merge trains on GitLab 19.1 or later. With it on, a merge into a protected branch is refused, whatever files it changes, when it is:

- `glab mr merge` with `--auto-merge=false`;
- `glab mr merge` for a merge request with no pipeline yet, because `glab` then leaves auto-merge out and GitLab merges at once, or whose pipeline can't be looked up;
- `glab api` calling the merge endpoint without `auto_merge=true`, with `skip_merge_train`, or with an `--input` body.

A custom git adapter can supply `mrHasPipeline`. See [options.md](docs/options.md#merge-trains).

## 0.4.88

**The merge gate finds merges written in more ways** ([#382](https://github.com/JJChill/agent-skills/issues/382)). Each of these merged without a check for a review record.

- **A flag before the subcommand:** `glab -R group/repo mr merge 42`, `glab mr -R group/repo merge 42`, and the same for `gh pr merge`.
- **A command substitution:** `out=$(glab mr merge 42 -y)`, and backticks. This covers `git merge` too.
- **`xargs`:** `echo 42 | xargs glab mr merge -y` is denied even with a record, because the gate can't see what `xargs` adds. Run the merge on its own and name the merge request. `git merge` through `xargs` is denied on a protected branch.
- **The repository in `-R`:** `gh pr merge -R` was checked against the current repository's pull request of that number. It is now checked in the repository named. Short flags written together (`-yR group/repo`, `-Rgroup/repo`, `-mb "…"`) are read as `gh` and `glab` read them.
- **The body `gh` uses:** with several `--body` or `--body-file` flags the last one is checked, as in `gh`, and one that is another flag's value isn't taken for the body.
- **The commit gates** no longer take an escaped `` \` `` or `\$(` in an unquoted heredoc, or anything in a single-quoted here-string, for a command. A `$(…)` in a here-string now makes a commit's files unreadable, like any other `$(…)`, so the whole suite is required.
- **Custom adapters:** `prBase`, `prFiles` and `routePr` get the repository as an optional third argument.

## 0.4.87

**A test run that Kiro moved to the background counts once it ends** ([#344](https://github.com/JJChill/agent-skills/issues/344), [#371](https://github.com/JJChill/agent-skills/issues/371), [#375](https://github.com/JJChill/agent-skills/issues/375)). kiro-cli 3.x turns a shell call that runs past 60 seconds into a background job, and its own result then says only "Still running". The shim passed that on, so a green run didn't open the commit gate, and a red run didn't release a characterization marker.

- **Now:** the shim reads the job's result from the session event Kiro writes when it ends. It counts from when the command started, so a green run doesn't cover code changed while it ran. A job that was cancelled, was stopped by a signal or has no exit code never counts as a zero exit.
- **Kiro's job output files** are under `~/.kiro/sessions/`, outside the workspace. The agent template still doesn't allow reading them; `kiro/README.md` shows an optional rule.
- **Decision log:** a hook that runs from inside a linked worktree, as Kiro's does, now records that worktree's name in `tree` instead of `main`.
- **Migration:** refresh the Kiro shim copies in `.kiro/hooks/` (`/probity-update` does it).

**A misplaced characterization marker no longer locks its file** ([#386](https://github.com/JJChill/agent-skills/issues/386)). A `// probity: characterization` marker inside a test's body was accepted, and then every edit to the file was denied.

- **Now:** a marker belongs to the function on its line, or to the next one when only comments and annotations come between them. It used to be the first function within five lines, which could be the wrong test. A write that adds a marker with no such function is denied, and the message says where the marker goes. In a file that already has one, edits that keep it, or move it above a test already in the file, pass. So does dropping it once its own test is marked. Any other write that removes it is denied.
- **Markers above a class** no longer count for the first test in it. Move such a marker directly above its test before removing it.
- **Longer annotations and comments** between the marker and its test, such as a multi-line `@CsvSource`, now work.

## 0.4.86

**The merge gate no longer lets through a `git merge` it can't read** ([#385](https://github.com/JJChill/agent-skills/issues/385)). Each of these could land unreviewed work on a protected branch.

- **Hidden branches.** With `main` level with its upstream, a merge that seemed to name no branch passed as "nothing incoming". Now a merge into a protected branch is denied when git or the shell could take a branch from text the gate can't follow: `-`, grouped or abbreviated options (`-qm`, `--mess`), an unknown option, an unquoted `*`, `{a,b}`, `$VAR` or `$(…)`, a quoted `"$@"` or `"${a[@]}"`, and redirects zsh reads otherwise (`<1-2>`, `12>log`, `>! log`). The message names the text. Quoted messages and `@{u}` pass as before.
- **Messages that look like shell syntax.** A `)` or a quote in a `-m "$(cat <<'EOF' … EOF)"` body, as in `1) run "a; b"`, could hide the branch after it. Shells disagree on where such a `$(…)` ends, so the merge gate reads the command both ways and denies the merge if either reading is a problem. Write such a message to a file and pass `-F <file>`.
- **Shell-write and commit rules** now read `\1>file` as the word `1` with a redirect, and `<<\EOF` as a heredoc with expansion off, as shells do. Nothing else changes for them.
- **Options.** `-m --abort` or `-m --no-ff` no longer counts as that option, and the last of two opposite options wins (`--squash --no-squash`), as in git.
- **`--no-commit`** is left to the CI checker only together with `--no-ff`. Without it git can fast-forward, which moves the branch anyway.
- **File names.** Files with non-ASCII names, files moved out of an enforced path, and changes hidden by `diff.relative` or `diff.ignoreSubmodules` are now seen. The CI checker (`probity-review-record`) had the same gap and lists files the same way.
- **Which branch and repository.** A tag named `main` or `HEAD` no longer switches the gate off, and `git -C <symlink>/..` is judged in the repository git uses.
- **Migration:** in a merge into a protected branch, write each option on its own (`-q -m "…"`), quote anything the shell would expand, and write the branch out after `--squash` or `--no-commit` (not `"$BRANCH"`). A CI range that holds an unrecorded merge of such a file now fails; start the range after it if the merge was accepted.

## 0.4.85

**A protected branch can fast-forward to its own upstream** ([#227](https://github.com/JJChill/agent-skills/issues/227)). In a consuming project, several sessions share one main checkout that nobody pulls, and it fell hundreds of commits behind `origin/main`.

- **Before:** `requireReviewRecord` denied a fast-forward of `main` to `origin/main` ("a fast-forward merge creates no commit to hold the record"), although every incoming commit had landed upstream through a recorded merge. That left `git pull`, which the gate doesn't see, as the only way to catch up.
- **Now:** that merge passes when `main` is on the upstream's first-parent line and every incoming first-parent commit that touches `enforceForPaths` is a merge with a valid record. With `requireFindingDispositions` on, the record's dispositions count too. Routed agents and obligations are not checked.
- **The one accepted shape:** `git -C <dir> merge --ff-only <upstream>`, or `cd <dir> && git merge --ff-only <upstream>`, with the upstream named (`origin/main` or `refs/remotes/origin/main`) and an unquoted absolute path that has no `..`. The directory is required, because the hook can run in another one than the shell. `2>&1` and a pipe into `head` or `tail` may follow. Any other form is denied as before, such as no directory, no branch name, `-`, `@{u}`, another option, or a `git fetch` or `git switch` in the same command. Run those separately.
- **Known limits, which deny:** a squash-merge project, whose records sit on single-parent commits; and a range holding an enforced-path merge from before the project adopted records or turned dispositions on.
- **Migration:** none. A custom `ReviewRecordGit` adapter gets the exemption by implementing the optional `upstreamRef`, `fullRefName`, `firstParentCommits`, `commitFiles` and `resolveCommit`. Without them these fast-forwards stay denied.

## 0.4.84

**The session record stands in for a transcript only in a cloud session** ([#342](https://github.com/JJChill/agent-skills/issues/342)). Since 0.4.78 `probity-claude` reads the plugin's session record when the payload's transcript is missing. The judged agent can write that file, so a made-up green run in it could pass the commit gate.

- **Before:** the record was read whenever the transcript was missing, on any machine and under Kiro, whatever its owner or mode.
- **Now:** it is read only when `CLAUDE_CODE_REMOTE` is `true`, which Claude Code sets in cloud sessions, and never under Kiro. It must be a regular file with mode `0600` and one link, owned by the user the hook runs as. Otherwise a missing transcript is an empty history, so the commit gate asks for a test run.
- **Still open:** in a cloud session an agent with a free-form shell can append to its own record, as it can to a local transcript.
- **Migration:** none for Claude Code. If you run `probity-claude` in a container of your own that has no transcript, set the variable on the wrapper itself, after the `cd`: `cd "$CLAUDE_PROJECT_DIR" && CLAUDE_CODE_REMOTE=true ./node_modules/.bin/probity-claude`. From plugin 0.6.51 the plugin's session-record hook checks the variable too, so set it in the environment Claude Code starts in, not only on the wrapper ([#383](https://github.com/JJChill/agent-skills/issues/383)).

## 0.4.83

**The merge gate lets a call for help through** ([#380](https://github.com/JJChill/agent-skills/issues/380)). `requireReviewRecord` judged `glab mr merge --help` as a merge.

- **Before:** `glab mr merge --help` was denied with "no -m/--message given", and `gh pr merge --help` with "no --body or --body-file given".
- **Now:** `glab mr merge`, `glab mr accept` and `gh pr merge` pass when the whole command is a help call: `--help` or `-h` last, after at most one plain id or branch. `cd <dir> &&` before it, and `2>&1` and a pipe into `head`, `tail`, `cat` or `grep` after it, are allowed, with an unquoted directory and plain or single-quoted arguments. Any other shape, a help call chained with other commands included, is judged as before, because `-m --help` and `--help --help=false` both merge. The merge-train option the issue also asks for is not in this release.
- **Migration:** none.

## 0.4.82

**The GitHub CI template's `review-record` job no longer skips a push** ([#353](https://github.com/JJChill/agent-skills/issues/353)). The job was in a concurrency group. GitHub keeps one pending run per group and cancels the older one, even with `cancel-in-progress: false`, so with three pushes in quick succession the second push's merges were never checked.

- **Before:** `ci/github-actions.yml` gave the job `concurrency: { group: probity-review-record-…, cancel-in-progress: false }`.
- **Now:** the job is in no group, and its runs can overlap. They are read-only and independent. The GitLab template never had the problem.
- **Migration:** if you copied the template, delete the `concurrency:` block from the `review-record` job in your workflow. Check that the workflow itself has no `concurrency:` group shared by pushes to the default branch.

## 0.4.81

**`probity-judge-report` reads every file in a folder on a network mount.** It skips a file it has already read by its device and inode. Node gives those as Numbers, and a mount such as an rclone share reports inodes above 2^53, where many files round to the same Number. All but the first file in such a folder were counted under `repeatedFiles` and left out.

- **Before:** on a mount, a folder of per-session decision logs gave the counts of one file, with the rest under `repeatedFiles`.
- **Now:** device and inode are compared as BigInt, so each file is read once and only a real second path to the same file counts as repeated.
- **Migration:** none.

**A lighter disposition check: `requireFindingDispositions: 'unfixed'`.** `true` asks for severity tallies on every reviewer line with findings as well as a `Review-finding:` line for each finding not fixed. `'unfixed'` asks only for the lines, so a record says what happened to each finding left unfixed (deferred to an issue, or rejected with a reason) without classing every finding. The gate and `probity-review-record` both read it; the deny shows only the `Review-finding:` template. Without tallies every finding counts, FYI notes included, so leave them out of the count or tally them. Any other value of the option is now refused when the config loads, rather than read as `true`.

- **Migration:** none. `true` and `false` behave as before. To turn it on, set `record: { requireFindingDispositions: 'unfixed' }` in the `review` export, and start a CI `--range` at the commit that turns it on.

## 0.4.80

**An empty glob option switches its rules off** ([#354](https://github.com/JJChill/agent-skills/issues/354)). Every preset appends its `excludeGlobs` negations to each block's `files`, and Probity reads a list of negations alone as `**` minus them.

- **Before:** `coreGlobs: []` put core purity (and the boundary judge's model call) on every file; `specGlobs: []` put the Language Test on every file.
- **Now:** a block whose `files` is empty is dropped, so its rules are off, as `drivingAdapterGlobs: []` already did. (With `excludeGlobs: []` too, the empty block used to reach Probity's loader, which made it `[undefined]` and blocked every write.) This covers the Kotlin and KMP presets as well.
- **Migration:** none. A config that set a glob option to `[]` to turn it off now gets that. `coreGlobs` and `specGlobs` are typed as non-empty lists, so a type-checked config writes `[] as never`.

**The JS preset's commit gate can skip commits of other files** (`commitEnforceForPaths`). With it set, a commit needs a green run only when it stages a file whose repo-relative path matches; unset, every commit needs one, as before. A command the gate can't read is gated anyway.

- **Migration:** none.

**A test that can't run as root says so** ([#330](https://github.com/JJChill/agent-skills/issues/330)). The `probity-claude` test for an edit check that cannot run needs a read-only directory, which root ignores; it is skipped as root (a cloud container) instead of failing there. CI still runs it.

## 0.4.79

**The commit gate says when it couldn't read a commit's files** ([#345](https://github.com/JJChill/agent-skills/issues/345)). With `enforceForPaths`, a commit command the gate can't read (a `||`, a backtick, a second repository, a message file written in the same call) enforces the gate, as before. Its deny was the same "Run the test suite" reason a code commit gets, so an agent ran a whole suite to get a docs-only commit through.

- **Before:** "Run the test suite after the last change before committing…"
- **Now:** "Couldn't tell which files this commit records (<why>), so the test suite is required. If the commit holds no code the suite covers, commit with a flat command in its own call (`git add <paths> && git commit -m "…"`…)". A readable commit of scoped code keeps the old reason.
- **Also:** `git switch -c <name>` and `git checkout -b <name>` with nothing else no longer count as changing the tree, so creating the branch in the commit command keeps a wide pathspec (`git add docs`) readable. A start point or another flag still counts.
- **Migration:** none.

## 0.4.78

**The history rules work in a claude.ai cloud project thread** ([#338](https://github.com/JJChill/agent-skills/issues/338)). A cloud project thread keeps the session transcript in the host, so the `transcript_path` Probity is given names a file that is never in the container. Every history rule saw an empty session: the green-test commit gate denied every commit, even right after a green run, and the TDD judge saw no failing test.

- **Before:** with the transcript missing, the rules got no history.
- **Now:** the agent-skills plugin (0.6.33) records each tool call, failed call and prompt, in the transcript's own format, to `<$CLAUDE_CONFIG_DIR or ~/.claude>/probity/session-record/<session_id>.jsonl` (a sub-agent to `<session_id>.agent-<agent_id>.jsonl`; `PROBITY_SESSION_RECORD_DIR` moves it), but only while the payload's transcript is missing. `probity-claude` reads that record when the transcript is missing. A commit still needs a green matching run after the last change, and a failed run recorded after a green one still counts as red. Where a transcript exists nothing changes. See [hooks/PROBITY-SESSION-RECORD.md](../PROBITY-SESSION-RECORD.md).
- **Migration:** move the project to 0.4.78 and update the plugin to 0.6.33 (in claude.ai, "Check for updates" on the marketplace; a thread started before that keeps the old plugin). Without the plugin's record the rules behave as before.

## 0.4.77

**`claudeJudge` can sign in with a judge-only credential**. A Claude Code cloud project thread keeps its sign-in in the host, so the `claude` the judge starts there is not signed in, and every judged write was denied.

- **Before:** the judge's Claude Code had only the session's environment to sign in with.
- **Now:** when `PROBITY_JUDGE_OAUTH_TOKEN` or `PROBITY_JUDGE_API_KEY` is set, the judge's Claude Code gets it as `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, and the `PROBITY_JUDGE_*` name is left out of its environment. With neither set, nothing changes. See [docs/options.md](docs/options.md#claudejudgeoptions).
- **Migration:** none. To judge in a cloud project thread, add one of the variables to the cloud environment (a token from `claude setup-token`, or a Claude API key).

**The acceptance-language fast paths screen joined, plural and camel-case implementation words** ([#297](https://github.com/JJChill/agent-skills/issues/297)). Before passing a write without the judge, the single-`@Test` Kotlin fast path and the no-wording-change pass check the text the write adds for implementation words. The check matched whole words only, so `@api_v2`, `@apiV2`, `@APIs`, `@headers`, `@clickable` and `@mocked` went through unjudged, as did `@REST`, `@db`, `@grpc` and `@webhook`, which were not on the list.

- **Before:** a regular expression matched each listed word between word boundaries, where `_` and a following letter count as part of the word.
- **Now:** the screen reads words as runs of ASCII letters, so any other character ends one: `_`, `-`, digits and non-ASCII letters (`api|V|2`, `用户通过|api|查询订单`). It also cuts at case changes (`HTTP|Server`), reads adjacent parts joined (`gRPC` in `gRPCClient`, `WebHook` in `WebHookHandler`), and reads a run of capitals as two listed words (`RESTAPI`, `DBURL`). A word matches a listed word exactly or as its English plural (`apis`, `queues`). The stems `click`, `mock`, `queue` and `server` also match as the start of a word (`clickable`, `mockito`, `queued`, `serverless`), as do `http`, `json`, `xml`, `html`, `sql`, `grpc`, `graphql`, `webhook`, `websocket`, `xpath` and `url` (`httpclient`, `urlencoded`); `sql` and `click` also match as the end (`mysql`, `onclick`). `restore`, `interest`, `capital`, `apiary` and `observer` still pass. `rest` counts only where it names the protocol: in capitals (`REST`, `RESTful`), inside an identifier (`restApi`), touching a digit or `_` (`rest2`, `rest_api`), joined by `-`, `.`, `/` or `:` to a letter or digit (`@rest/endpoint`, `rest:smoke`), or after `@` anywhere in the text (`@rest`, `// @rest`). "The rest of the order" and "the balance rests" pass. The list gains `rest`, `db`, `grpc`, `graphql`, `webhook`, `websocket`, `html`, `ui` and `gui`. Case does not matter. A hit only sends the write to the judge, as before.
- **Migration:** none needed. Expect more judged writes where tests use these words, some of which passed before: `@ui` driver tags and `ui` identifiers (`acceptance/ui/`, `ShelfUiState`); plurals of words already listed (`headers`, `buttons`, `servers`); `click` and `mock` words such as `clicks`, `clickthrough` and `mockup`; and `dB`, which reads as `db`; `rest` in hyphen and slash compounds ("rest-day rota", "work/rest balance") and in capitals ("REST DAYS"); and `servery`, which the stem `server` catches. `namesMechanism` and `mechanismWordIn` are exported from `rules/acceptance-language` for tests and measurement, not as a supported interface.

**`kiroJudge` refuses what another process plants in its directory** ([#307](https://github.com/JJChill/agent-skills/issues/307)). A process running as you, such as a background job an agent with a free-form shell started, can write in `<tmpdir>/probity-kiro-judge`. A symlink it planted at the agent file's scratch name had the judge agent's JSON written over the file it pointed at, and left the agent file a symlink to it; with a well-timed write it could change the judge's prompt. A named pipe at the agent file or at `judge-chain.json` made the call wait for ever.

- **Before:** the agent file was written to `<file>.<pid>`, following a symlink there, and renamed into place; `judge-chain.json` was written the same way. An existing agent file was reused when its text matched, read through any symlink or named pipe. The directories were made `0700` but not checked. `judge-chain.json` was read whole, through a symlink or a named pipe, and any value in it was taken.
- **Now:** both files are written through a scratch file with a random name, created only if nothing is there and never through a symlink, and only a scratch file this call created is removed on failure. The working directory, `.kiro` and `.kiro/agents` must each be a real directory you own that no one else can write, with the decision log's checks and words. The agent file is used only when it is a plain file of yours with one link and no group or other permission bits, holding exactly the judge agent's text, read without following a symlink or waiting on a named pipe; anything else there is replaced and checked again, and a directory there makes the judge unavailable (`agent file: not a regular file`). The check covers the agent file only: other files in the judge's `.kiro` folder are not examined. A directory or agent file that fails makes the Kiro judge unavailable for that call, with a reason such as `judge directory: writable by others`, so a `judgeChain` moves to the next judge. `judge-chain.json` is documented as advisory: it is read only when it is a regular file of at most 64 KB, not through a symlink or a named pipe, and only entries with a finite number no later than now plus `skipUnavailableMs` are kept. It is read and written only when its directory passes the same check as the judge's directory, so a symlink planted at `<tmpdir>/probity-kiro-judge` can't have it written into another directory. Only the state file's own directory and the judge directory's own levels are checked, not the directories above them, so `stateFile` and `cwd` belong under a directory the agent cannot write. The bound applies only to the read that decides which judge to ask; a write keeps every entry it does not change, so chains with different `skipUnavailableMs` sharing the file keep each other's entries. On Windows the directories are only made, and the agent file is checked for its type and text. [docs/options.md](docs/options.md#kirojudgeoptions) says what is refused.
- **Migration:** none for most setups. An agent file an older release wrote (mode `0644`) is rewritten once. A `probity-kiro-judge` directory, or a `cwd` you chose, that is group-writable or a symlink makes the Kiro judge unavailable: run `chmod 700` on it, or point `cwd` at the real directory. A reason ending `owner` means another user made that directory, which can happen in a shared `/tmp`: set `TMPDIR` to a directory of yours, or set both `cwd` and the chain's `stateFile`. A file system that does not keep Unix mode bits (FAT, exFAT, some network shares) usually fails these checks, so the Kiro judge is unavailable when `cwd` is on one. A `stateFile` in a directory others can write, such as `/tmp` itself, is no longer read or written; move it to a directory of yours.

**The Kiro shim reads the judges' status file through its own descriptor** ([#316](https://github.com/JJChill/agent-skills/issues/316)). The run step made the status file with `mkstemp`, closed it, and opened the path again after Probity ended. On a machine with an on-access file scanner, a large file renamed onto that path held the `open()` for as long as the scan took, up to about 5.4 s in one measurement, and the step's 0.5 s timer cannot cut an `open()` short.

- **Before:** the events were read by opening `$PROBITY_JUDGE_STATUS` again, so a file renamed over it was opened and read, and a symlink or named pipe swapped in read as no events. A `SIGTERM` to the run step left the status file behind and Probity running.
- **Now:** the run step keeps the descriptor `mkstemp` returned and reads the events through it, from the start, at most 1 MiB within 0.5 s. The shim opens nothing put at the path, so the verdict is not held by a scan of it. Probity's own append to the status path is unchanged: it still opens the path by name. Events Probity wrote before such a swap are reported; events written after it went to the new file and are lost. Probity still gets the path and appends through it; it inherits no descriptor of the file, as before. The file at the path is removed on every exit, and `SIGTERM`, `SIGINT` or `SIGHUP` to the run step now stops Probity and removes the file too. `read_events(path)` still reads by path for callers that have only a path. The timeout reason now shows no text of a judge's name: `kiro` as `kiro`, `claude` and any `claude:<model>` as `claude`, and any other name as `unknown`, since anything able to write the status file chooses it. A model's name is no longer shown.
- **Migration:** `/probity-update` refreshes the vendored shim.

**The Kiro shim's transcript temp file can no longer stall the hook or overwrite another file** ([#306](https://github.com/JJChill/agent-skills/issues/306)). The shim made a temp file with `mktemp` and then wrote the transcript to it through a shell redirect, which opens the name again. A process running as the same user that swapped a named pipe in at that name between the two stalled the hook before Probity started, with no deadline, until kiro-cli 3.x let the call through at 60 s. A symlink swapped in had its target overwritten with the transcript.

- **Before:** `mktemp` in `$TMPDIR`, then `python3 kiro-transcript-to-claude.py … >"$TRANSCRIPT_TMP"`, with no time limit; the clean-up was `rm -f` on that path, and a `SIGTERM` to the shim left the file behind and was not a block (bash died of the signal).
- **Now:** the shim makes a private directory with `mktemp -d` (mode 0700), and the helper creates `transcript.jsonl` in it itself, through the directory's descriptor opened without following a symlink, with `O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK`, and writes through that descriptor. Anything already at the name, a directory that is a symlink, a file or open to others, a name or directory replaced while the transcript was written, or a write that fails once the file exists, blocks the call with a reason that names neither the call's input nor a path. A change to the file's contents after the write is not detected. The step runs in a child that the shim stops 10 s after the hook's start, which blocks the call; a signal to the step stops the child too. Probity's own 55 s deadline is counted from the same start, so the hook still ends inside kiro-cli's 60 s. The session file is opened without blocking and used only when it is a regular file, as the old `[ -f ]` check did; a session line over 16 MiB, or one the transducer can't read (nested too deeply, or a field of an unexpected type), is skipped as malformed and the lines around it are kept. The transcript is not cut: it holds the whole transduced session, as before, and a long session is handled as before (with `probity-claude`, Probity is given the newest 32 MiB of whole lines; with the bare `probity` bin, a transcript over 100 MiB is refused with the "start a new session" block). The 10 s deadline is what bounds the step: it took about 2.2 s on a 50 MB session on a loaded machine, so a session over roughly 200 MB can pass it, which blocks the call. No session file, or one that can't be opened or is not a regular file, still gives no transcript, as before. Probity then judges without history: the commit green-gate and the characterization check block, the extraction check falls back to the TDD judge, and the TDD judge is asked without the session, so its refactor-phase check cannot fire. Any other exit of the step blocks, including a signal's, an older helper's and a `python3` that can't be run, with a reason that says which (`/probity-update` only for the older helper). A write error other than a full volume (`ENOSPC`, `EDQUOT`, `EFBIG`) is named in the reason, which says to retry rather than to free space. The clean-up removes the transcript only if it is still the file the step created, and the directory only if it is empty, and never follows a symlink at the directory's name. `SIGTERM`, `SIGINT` and `SIGHUP` to the shim now block the call (exit 2) and run the clean-up, which ignores those signals so that one arriving during it can't change the exit. A block at this step gets a decision line with `by` `probity-kiro:transcript`. [docs/kiro-setup.md](../../docs/kiro-setup.md#the-session-transcript) says what the step refuses.
- **Migration:** `/probity-update` refreshes the vendored shim. The shim needs the new `probity-kiro-translate.py` and `kiro-transcript-to-claude.py` beside it: with an older `probity-kiro-translate.py` every call is blocked, and each such call also leaves its temp directory, and with an older transducer calls are judged without a transcript.

**`kiroJudge` takes a `now` clock** ([#308](https://github.com/JJChill/agent-skills/issues/308)). The time left before `PROBITY_HOOK_DEADLINE_MS` is read from it, so a test can give a fixed clock and expect an exact run timeout.

- **Before:** the time left was read from `Date.now()` only.
- **Now:** `kiroJudge({ now })` reads it from `now()`, epoch milliseconds. Without it, `Date.now` is used as before. It is a function parameter only: nothing in the environment sets it.
- **Migration:** none.

**Two hook calls making the path-hash key at the same moment both keep their paths** ([#267](https://github.com/JJChill/agent-skills/issues/267)). With `PROBITY_DECISION_LOG_PATHS=hash`, the first hook call makes the key: it writes the key under a private name, links it into place, and removes the private name. Between the last two steps the key has two links, and the decision log reads no file with two links.

- **Before:** a second hook call that read the key in that moment was refused it and wrote its line without paths (`missing: ["paths"]`). It could happen once, to one line, the first time the key was made.
- **Now:** a writer that finds a key linked within the last two seconds with two links waits for the other writer to finish, 100 ms at most, and then hashes with that key. The wait is in the log writer, a process of its own, so no hook call takes longer. A key that a stopped writer left with two links is still refused at once, and `--check` still names the leftover file to remove.
- **Migration:** none.

**The Kiro shim's log can no longer hold back a verdict or be written through another file** ([#268](https://github.com/JJChill/agent-skills/issues/268)). The shim writes its log line after Probity's deadline has ended, and kiro-cli 3.x lets a call through once its hook has run 60 s. An agent with a free-form shell runs as the same user as the shim, so one `mkfifo` at the log path made the write wait for a reader for ever and turned a deny into an allow. A hard link at the log path had the record, which names the call's file, appended to the linked file. A log directory replaced by a symlink or a file dropped the record without a word.

- **Before:** the log was opened with `O_NOFOLLOW` only, in a directory checked for being a real directory you own; rotation read the size through a symlink; a log that couldn't be written was skipped silently. The judges' status file was read with a plain `open`, so a named pipe there blocked the same way. `kiroJudge` created `<tmpdir>/probity-kiro-judge` with the umask's mode.
- **Now:** the log directory must be a real directory you own that no group or other user can write, so `/tmp` itself (world-writable, sticky) is refused; the file is reached through that directory's descriptor and opened with `O_NONBLOCK`, and written only when it is a regular file of yours with one link. The write stops after 0.5 s whatever holds it. Rotation renames only a log that passes the same checks, and a rename replaces whatever is at `.1` without opening it; a rename that fails, as onto a directory at `.1`, is reported and the record is still appended. A dropped record is reported on stderr on every call, with the log's path and the reason and never the call's input: the shim used to discard the run step's stderr and now discards only Probity's, so on a block Kiro shows the notice to the model with the reason. The notice is one non-blocking write to the descriptor, so a stderr pipe that is full or has no reader loses the notice and holds back nothing. The status file is read only when it is a regular file, without waiting on a named pipe, and at most 1 MB of it within 0.5 s, so a large file renamed over it while Probity runs can't hold back the verdict either. `kiroJudge` and `judgeChain` create their directories with mode 0700. [docs/kiro-setup.md](../../docs/kiro-setup.md#the-shims-old-log) lists what the log refuses and tells projects to deny the log directory in the shell rules of any agent with a free-form shell.
- **Migration:** `/probity-update` refreshes the vendored shim. A `PROBITY_KIRO_LOG` directly in `/tmp`, or in a group-writable directory, now drops every record and says so: move the log or run `chmod 700` on the directory. The default `<tmpdir>/probity-kiro-judge/shim-log.jsonl` is no longer written at all (see "The Kiro shim joins the decision log" below), so the shim never changes that folder. A directory you chose through `PROBITY_KIRO_LOG` is never changed.

**The Kotlin, KMP and Swift design routes can take UI source without the thin-adapter rules** ([#287](https://github.com/JJChill/agent-skills/issues/287)). These presets have no default `drivingAdapterGlobs`, so with a template's options the design route of `presetReviewRoutes` fired only on visual resources (layouts, drawables, asset catalogues), and a change to a Compose or SwiftUI screen was not routed to `design-conformance-reviewer`. Setting `drivingAdapterGlobs` fixed the routing but also put those screens under the thin-adapter judge, an AI call per write.

- **Before:** the design route took `drivingAdapterGlobs` plus the resources, and nothing said that a route of resources alone would miss every screen.
- **Now:** the three presets' options take `designReviewGlobs`, read only by `presetReviewRoutes`: when set, the design route takes it in place of `drivingAdapterGlobs`. It has no default, since a screen folder guessed wrong would only hide the gap. `probity-scope-report` warns (exit 1 under `--strict`) when a `review` export has one of these presets' design routes made of resources only, and names `designReviewGlobs`; `resourceOnlyDesignPreset` (from `presets/review-routes`) makes the same check. The three templates have a commented `designReviewGlobs` line, and hooks/PROBITY.md, the README and [docs/options.md](docs/options.md#preset-review-routes) say to set it.
- **Migration:** none for routing: a config without `designReviewGlobs` routes as before. `probity-scope-report --strict` now exits 1 for a Kotlin, KMP or Swift config whose options set neither `designReviewGlobs` nor `drivingAdapterGlobs`, the shipped templates included until it is set. Set `designReviewGlobs` to the UI source folders, or `designReviewGlobs: []` if the project has no UI source.

**The JS preset routes the observability reviewer** ([#287](https://github.com/JJChill/agent-skills/issues/287)). `presetReviewRoutes('js')` returned only the design route, because the JS preset had no option naming its adapters, though its template describes a `src/core` and `src/adapters` layout.

- **Before:** no JS change was routed to `observability-coverage-auditor` by the helper.
- **Now:** `JsPresetOptions` takes `adapterGlobs`, default `src/adapters/**`, and `presetReviewRoutes('js')` routes `observability-coverage-auditor` on it, with no skip policy, as the other presets' observability routes have. Only the helper reads it: the JS preset still wires no adapter-observability rule. Nothing else in the JS preset named an adapters folder to reuse.
- **Migration:** a JS project whose `review` export uses `presetReviewRoutes('js', …)` and has files under `src/adapters/` now needs `observability-coverage-auditor` in the record of a merge that changes them, listed as ran or as skipped with any reason, at the merge gate and in `probity-review-record --routed-range`. Set `adapterGlobs` to the project's adapter folders, or to `[]` to keep the old routes.

**`/probity-update` proposes the review-routing migrations** ([#287](https://github.com/JJChill/agent-skills/issues/287)). A project set up before the review routing work keeps its old `review` export, and the command proposed only the record gate and a `review` export built with `presetReviewRoutes`.

- **Before:** nothing offered the preset routes to a config that had its own, the skip policy on an existing design route, `code-reviewer` in `always`, or `--routed-range` in CI.
- **Now:** all three copies of the command check for each of these and for the two new options above, and propose each edit on its own, applying none without the user's yes. For `designReviewGlobs` it asks the user where the screens live instead of guessing.
- **Migration:** none.

**Review config text that would break `probity-review-route`'s output is refused** ([#287](https://github.com/JJChill/agent-skills/issues/287)). The text output is one `agent|why` line per agent, so a `|`, a line break or another control character in a route's reason printed a corrupt line.

- **Before:** any text was accepted in a route's `why` and `agent`, in `always` and `fallback`, and in an obligation's `check`.
- **Now:** `validateReviewConfig` refuses a `|`, a control character (C0, DEL and C1, so tab, the line breaks, escape and U+0085) or U+2028/U+2029 in a route's `agent` and in an `always` or `fallback` agent, with a message naming the route or agent, raised when `requireReviewRecord` is built and when either CLI loads the config (exit 2): such a name can never match a record. A route's `why` and an obligation's `check` are display text: `probity-review-route` refuses them in its text output only (exit 2, naming the route or obligation), and `review-config` exports `textOutputProblems`, which makes that check. Obligation ids and `reviewWith` were already limited to kebab-case names.
- **Migration:** a config with one of these characters in an agent name no longer loads; rename the agent. One with them in a `why` or a `check` still loads, and the merge gate, `probity-review-record` and `probity-review-route --format json` work as before; `probity-review-route`'s text output refuses it until the text is fixed (replace the `|` with a comma, or join the lines).

**`probity-review-report` shows skips and their commonest reasons per reviewer** ([#287](https://github.com/JJChill/agent-skills/issues/287)). How often a reviewer is skipped, and why, is the signal that surfaced #264, and the report gave only the skip count.

- **Before:** the reviewer table had `runs` and `skipped`, with no reasons.
- **Now:** a table "Skips by reviewer, as listed in the records" gives each reviewer's listings as ran and as skipped, its three commonest skip reasons with their counts, and a count of its other skips. Reasons are grouped by exact text after trimming, collapsing runs of whitespace and lower-casing, and cut to 40 characters in the table, where a control character prints as `�`. `--json` has the same as `skipReasons`, with reasons not cut. A record does not say who was routed for its merge, so these are listings, not routed counts; the report says so, and that routed counts would need each merge's diff routed against the config in force then ([docs/options.md](docs/options.md#review-report-probity-review-report)).
- **Migration:** none. JSON readers see one new top-level field; `version` stays 1.

**The review record lists a session's own review as a skip** ([#275](https://github.com/JJChill/agent-skills/issues/275)). In the behavioural eval for code-review-and-quality, a session that reviewed a change itself closed with `Reviewed-by-agent: code-reviewer (ran, 2 findings)` in 2 of 4 runs, with no Agent or Task call in the trace. Step 6 gave a form for a reviewer that ran and one for a skip, and none for the session's own review, and the gate can't tell the two apart.

- **Now:** code-review-and-quality Step 6 says `ran` means the reviewer ran as a separate agent (a subagent started for the review, or another session given that persona's file or a brief that asks for its review). A session that reviewed the change itself writes `Reviewed-by-agent: code-reviewer (skipped: no separate reviewer ran; this session reviewed it, see above)` and says in the message body, above the trailers, what its review covered and found. The AGENTS.md template line for the review record adds that sentence, and `/review` and `/ship` say the same.
- **Migration:** none. The record grammar, the gate and `probity-review-record` are unchanged. A project whose `review` export puts `code-reviewer` in `always` will see more records with it skipped, which records what actually happened. A route with `skip: 'never'`, a route whose skip keys don't fit, such as the templates' design route, or a `Review-obligation:` still needs a reviewer that ran. Run `/probity-update` to refresh the agent-skills block in `AGENTS.md`.


**The judge report counts denials per week, judged writes, repeats and the next write after a denial** ([#267](https://github.com/JJChill/agent-skills/issues/267)). The report gave judge time and denies per rule over the whole period, so it could not say whether a rule's denials fell after a change, how often a judged write was denied, whether the agent hit the same denial again, or what it did next.

- **Before:** denies per rule for the period, and per week only for rules that ask no judge.
- **Now:** four sections at the end of the report, each with its own `--json` key, and each left out of the text when it has nothing to show:
  - `denialWeeks`: per ISO week and task, the hook calls that rule denied, split into no judge, policy, infra and rule error. It comes from debug entries and decision lines alike.
  - `judgedWrites`: writes for which a rule asked a judge, by write tool and by shell command, how many were denied and the deny rate, overall and per task. A call a Kiro shim line decided is counted apart, never as denied.
  - `repeatDenials`: per task, denials that repeat an earlier one with the same reason hash for the same harness, session and agent, and how many sessions had one.
  - `nextWrites`: per task, what the next write to a denied file did in the same session and tree, by any agent: allowed by a write tool or a shell command, denied by the same rule or another, another decision, or no later write in the period.
  - The last three need sessions and files, so they come from decision lines only, and the report says so when debug entries were read. They print counts and checked names only. [docs/options.md](docs/options.md#denials-repeats-and-next-writes) defines each column and says how the weekly table differs from the task and week tables.
  - With `PROBITY_DECISION_LOG_PATHS=hash`, the marker `(outside)` is now written as it is, not hashed, so the report can tell a path outside every tree from a file.
- **Migration:** none. The existing figures and their order are unchanged, and the JSON gains four keys. A report of a debug log alone gains one header line, saying the last three sections come from decision lines only, and the weekly denials section.

**The judge report reads the decision log** ([#267](https://github.com/JJChill/agent-skills/issues/267)). `probity-judge-report` read only Probity's debug log, which holds the code being written, so most projects keep it off and the report had nothing to read. The decision log is on by default, holds no code, and covers Claude Code and Kiro, but nothing read it.

- **Before:** the report took exactly one debug log. A second path and a folder were refused, and a FIFO given as the path made the report wait for ever.
- **Now:**
  - `npx probity-judge-report` with no path reads this repository's decision log where the hook writes it, from the same `PROBITY_DECISION_LOG`, `HOME` and `XDG_STATE_HOME` the hook has. When the log is off, refused or not there yet, it says so in one line and exits 1.
  - It takes several paths, files or folders. A folder means every `*.jsonl` directly in it, in name order. Errors files, members that are not regular files and members that cannot be opened are skipped and counted, never opened through a link and never waited on. A file reached twice is read once. A FIFO, socket or device given directly fails at once with `not a regular file`.
  - A file may hold debug entries, decision lines or both. The wrapper's line and the Kiro shim's line for one hook call share an `id` and count as one call, and duplicates are dropped and counted. The wrapper's line gives the rules and judge times; a `probity-kiro:timeout`, `:error` or `:run` line that says `timeout` or `error` gives the decision. A call belongs to the period of its wrapper line.
  - New figures: what was read, by kind; hook calls by harness and by decision; duplicates; calls a shim line decided, in a table by step; calls blocked by a timeout or an error, beside the denies; and lines with no rules or cut short, after which the rule figures are a floor. `--json` has each as its own key.
  - Every name from a decision line passes the same forms as before, and a harness only the hook's own form. A line over 4,095 bytes, or with a time not in the hook's form, is not read, and a duration over an hour counts as 0. Errors name an error code and at most a path you typed, made printable.
  - Fix: two unknown note kinds on one rule counted two `(other)` skips for one pass, so a share could pass 100%. They now count one, from either log.
  - [docs/options.md](docs/options.md#reading-the-decision-log) says how the figures from a decision line differ from a debug log's: whole milliseconds, a policy or infra split for the denying rule only, the wrapper's time, and the answer the host got.
- **Migration:** none. A command that passed one debug log works as before. To compare a report from before this release with one from after: the text gains a `Read:` line, the JSON gains new keys, and an `(other)` note row can count lower, after the fix above. Reading a debug log and the decision log of the same period counts each hook call twice, and the report says so. Nothing ties a debug entry to its decision line, so they cannot be matched.

**The Kiro shim joins the decision log** ([#267](https://github.com/JJChill/agent-skills/issues/267)). Under Kiro, `probity-claude` wrote a decision line for every call it saw, but some outcomes never reach it: the shim's own timeout, a call the shim cannot translate, an edit to a file that never appeared, Probity installed nowhere, and the bare `probity` bin. Those were recorded only in the shim's own log in the temp folder, which rolled over at 5 MB and went with a temp clean-up, or not at all.

- **Before:** the shim wrote one line per judged call to `<tmpdir>/probity-kiro-judge/shim-log.jsonl` (`PROBITY_KIRO_LOG` moved it), with the reason text, the shim's stage timings and the judges' events. Its lines and the wrapper's had nothing in common to join them, and a sub-agent's calls carried the sub-agent's session only.
- **Now:**
  - The shim makes one hook id per call and exports it as `PROBITY_HOOK_ID`, and exports `PROBITY_HARNESS=kiro` unless the hook command sets it, so the wrapper's line and any line the shim writes carry the same `id` and harness.
  - Under kiro-cli 3.x, `KIRO_SESSION_ID` (the root conversation) is the line's `session`, and the event's own session is `agent` when the two differ.
  - The wrapper's line gains a `kiro` object, last in the line: `stages`, when each of the shim's steps before Probity ended, in whole milliseconds from the shim's start. It is the first thing dropped when a line is over the 4,096-byte cap.
  - For the outcomes above, the shim writes the decision line itself through the new `kiro/probity-kiro-decision-log.py`, with a `by` of `probity-kiro:translate`, `edit-missing`, `no-probity`, `timeout`, `error`, `run` or `bare-probity`. The line holds no path and no reason text, only `reasonHash` and `reasonLen`. A timeout line also lists the judges' events under `kiro.judges`.
  - The shim writes its line after the verdict, in a process it does not wait for that holds none of the hook's output; that process loads the module, builds the line and appends it, and the append gives up after 0.5 s. With the log off, the shim starts no line writer, except a background step on the not-installed path that finds the log off and exits. On a call that ends in a shim line, the line costs about 4 ms with the log on. The normal judged path changed by about 1 ms.
  - `PROBITY_KIRO_LOG` is deprecated. Set to a path, the old line is still written there. Unset, the shim writes nothing to the temp folder any more. The shim's timeout message now ends with `Stage timings: the decision log's kiro.stages.` when the decision log is on and its module is beside the shim. Nothing reads the `kiro` key yet.
  - [docs/options.md](docs/options.md#lines-the-kiro-shim-writes) has the `by` table, what a shim line holds and its limits.
- **Migration:**
  - Copy `node_modules/@jjchill/probity-rules/kiro/probity-kiro-decision-log.py` into `.kiro/hooks/` beside the other shim files, or run `/probity-update`, which now copies a file that is new in the package's `kiro/` folder too. Replace all the shim files together. Without the new file the shim works as before and writes no lines of its own.
  - The shim's log in the temp folder is no longer written unless `PROBITY_KIRO_LOG` names a path. Anything that reads `shim-log.jsonl` needs the decision log instead.
  - A `probity-kiro-judge` folder left in the temp folder is not touched. You can remove an old `shim-log.jsonl` in it by hand; `kiroJudge` still uses the folder for its own files.

**`probity-claude` writes one decision line per hook call, on by default** ([#267](https://github.com/JJChill/agent-skills/issues/267)). Probity's debug log holds the code being written, so most projects keep it off, and nothing else recorded what each hook call decided, why and at what cost. A short line per call, outside the repository and with no code, lets denials and their causes be counted across sessions, worktrees and harnesses.

- **Before:** nothing was recorded unless the debug log was on, and the debug log was written by Probity itself through any path it was given.
- **Now:** `probity-claude` writes one JSON line per hook call to `${XDG_STATE_HOME:-~/.local/state}/probity/decisions/<repository key>/<UTC year-month>.jsonl`. Every worktree of a repository shares one key. A line holds the decision, `by` (the rule or the fixed step that decided), `class`, the rules that ran with their judge calls and times, the tool, the file relative to its tree, and the deny reason only as a hash and a length, unless `PROBITY_DECISION_LOG_REASONS` is set or the harness is `kiro`, where the first 500 characters are kept by default. It never holds tool input, file contents, the shell command, prompts or judge output. Names outside the judge report's forms become `(other)`, paths are cut at 256 code points, and a line is at most 4,096 bytes. A line the hook makes always keeps `decision`, `by`, `class` and `ms` when it is cut. A call from the Kiro shim is labelled `kiro`, from the `PROBITY_KIRO_HOOK_STARTED` value the shim exports, unless `PROBITY_HARNESS` says otherwise. The hook hands the line to `scripts/decision-log-writer.mjs` in a child process it does not wait for. The verdict is written first and never changed, and the hook's exit can then wait up to 250 ms for the line's module. The log adds 6 to 10 ms to a call. A line that cannot be written is dropped and noted in an errors file beside the log. `PROBITY_DECISION_LOG` moves the log or turns it off; a log named `errors.jsonl`, or with a name ending in `.errors.jsonl`, is refused, since those names are kept for the errors files. `PROBITY_DECISION_LOG_REASONS` keeps the start of each deny reason, `PROBITY_DECISION_LOG_PATHS=hash` writes paths as keyed hashes, and `node node_modules/@jjchill/probity-rules/scripts/decision-log-writer.mjs --check` says where the log goes and how to fix a log it cannot write. The parts are `scripts/decision-log.mjs` (the location and a safe appender), `rules/decision-line.ts` (the line builder) and `rules/trace-forms.ts` (the name forms and deny-reason checks it shares with `probity-judge-report`; the four rule files that defined them re-export them unchanged). On a host without user ids, such as Windows, no line is written. Nothing reads the log yet; `probity-judge-report` will in a later release. [docs/options.md](docs/options.md#decision-log) has the keys, the settings and the limits.
- **Migration:** after upgrading, every hook call writes a line under `~/.local/state/probity/decisions/` unless the hook command sets `PROBITY_DECISION_LOG=off`. Run the `--check` command above once to see where the log goes. `/probity-update` runs it with the hook command's settings and reports what it printed. Under Kiro, a line now keeps the first 500 characters of a deny reason by default; set `PROBITY_DECISION_LOG_REASONS=0` on the hook commands to keep none.

**`PROBITY_DEBUG` turns on the debug log without editing the Kiro shim** ([#300](https://github.com/JJChill/agent-skills/issues/300)). Under Kiro the only way to turn the debug log on was to add `--debug` to the copied `probity-kiro.sh`, which `/probity-update` replaces whenever the package's file changes, so it was told to put the edit back. The judge time report therefore covered Claude Code sessions only in most projects.

- **Before:** the debug log was a `--debug <path>` flag on the hook command, and under Kiro a hand edit to the copied shim. Probity appended each entry itself, following a symlink or a hard link at the path, waiting for a reader on a named pipe, and creating a new file with mode `0644`.
- **Now:** `probity-claude` also reads `PROBITY_DEBUG=<path>`. Under Kiro it goes in front of the shim's hook commands in the project's own agent file, and the shim passes it on; a relative path is kept in the project root. In Claude Code both work, and a non-empty flag wins. `probity-claude` now writes each entry itself: the file must be a regular file you own with one link, so a symlink, a hard link, a named pipe or a directory there is refused with one line on stderr and the verdict unchanged. A new file is created `0600`, and two sessions, or two harnesses, can append to one file without broken lines. An empty value means no log. A shim test, `kiro/probity-kiro-debug.test.py`, pins the variable and that no debug log is written by default. A line in the decision log from a Kiro session is labelled `kiro` by the wrapper itself, which knows a call from the shim by the `PROBITY_KIRO_HOOK_STARTED` value the shim exports, so the hook commands need no `PROBITY_HARNESS` ([docs/kiro-setup.md](../../docs/kiro-setup.md#the-debug-log)).
- **Migration:** a debug log at a symlink, a hard link or a named pipe now gets no entries, with one line on stderr in Claude Code and nothing shown under Kiro: point the setting at a plain file. `/probity-update` no longer puts a `--debug` back into the refreshed shim. When the project's shim carries one, it proposes moving the path to `PROBITY_DEBUG` on the agent file's hook commands and replacing the shim with the package's, and applies neither without your yes.

**The shell-write denial says what is left to redo** ([#266](https://github.com/JJChill/agent-skills/issues/266), seen in a consuming project). `forbidShellWritesToScopedFiles` denied 102 shell commands there in nine weeks with no downward trend. After 91 of them the agent's next relevant call was an Edit or Write call, so the message worked in the moment, but 17 of the commands also ran a build or test and several switched branch first, and the agent had to work out that none of that had run. 58 were inline python scripts, a few of which computed the new text.

- **Before:** the reason named the files, listed the shell idioms that skip the content rules, and asked for the Edit or Write tool, plus the guessed-paths sentence for a script whose write target the text doesn't show.
- **Now:** the reason also says that nothing in the command ran, so any other steps in it (a branch switch, a build, a test) still need running, without the write. When the command writes more than one covered file, it asks for one call per file. When an inline interpreter script writes the file, it says that a script that works out the new text can print it, or write it outside the covered paths, for the Edit or Write tool to put in. A single-file `sed -i` denial grows from 53 to 77 words. The AGENTS.md template line adds that a denied command runs none of its steps. Separately, the agent-skills plugin's SessionStart notice now states the rule at the start of each Claude Code context, after a compaction too, when the project has a config at its root ([docs/claude-code-hook.md](docs/claude-code-hook.md)); in that project 69 of 91 repeat denials came after a compaction.
- **Migration:** none. Tooling that matches the deny reason exactly sees the new sentences; the first sentence still names the files.

**`probity-judge-report` counts denies by rules that ask no judge** ([#266](https://github.com/JJChill/agent-skills/issues/266)). The report left out every rule that asked no judge and noted no skip, so the shell-write screen's denies were not in it, and a change to its wording or a notice could not be measured.

- **Before:** such rules were summed in one line, "N evaluations of rules that asked no judge and noted no skip are left out".
- **Now:** a table "Denies with no judge call, by rule" lists each rule outside the task table that denied at least once, with its evaluations, denies and denies per 1,000 hook calls (`noJudgeDenies` in `--json`), and the weekly table gains a `denies no judge` column with that table's denies per week (`weeks[].noJudgeDenies`). Rule names go through the same name check as tasks, and deny reasons are never printed. A judging task's deny with no judge call stays in the task table's `deny no judge` column and is not counted again ([docs/options.md](docs/options.md#judge-time-report-probity-judge-report)). The "left out" line now counts only rules in neither table.
- **Migration:** none. Tooling that reads `otherEvaluations` sees it drop by the evaluations of rules that denied.

**`probity-claude` blocks the call when Probity dies or runs long** ([#289](https://github.com/JJChill/agent-skills/issues/289)). Claude Code lets a call through when its hook exits with a status other than 0 or 2, or runs past the hook timeout. The wrapper forwarded Probity's exit status and waited for it without a limit, so a Probity child killed by a signal, a crash in a second tree, an error in the wrapper itself, or a judge that hung let the call through with no rule applied.

- **Now:** when Probity in any tree ends without a verdict (a signal, or an exit status other than 0 or 2 without a deny), `probity-claude` prints a deny that names the tree, the signal or status and the end of Probity's stderr, with exit 0. An error inside the wrapper is denied the same way. The runs get a deadline of `PROBITY_CLAUDE_TIMEOUT_S` seconds (a plain number from 1 to 2,147,483; anything else means the default of 540) from when the wrapper started, or an earlier `PROBITY_HOOK_DEADLINE_MS` set by the host, which counts only as a plain integer later than the wrapper's start. Past it, the wrapper stops the processes in Probity's process group, and denies the call; a host deadline that has already passed when the runs would start denies the call without starting them. Probity's children see the deadline as `PROBITY_HOOK_DEADLINE_MS`. A deny printed before a non-zero exit is now forwarded with exit 0, so Claude Code reads it. When a rule writes to stdout around Probity's deny, the wrapper prints the deny alone and moves the rest to stderr, so it is no longer hidden from the host; any other response in such output is left unread, and of several denies the last one wins. A child that answered and exited keeps its verdict when a process it started still holds its pipe, and the wrapper stops the processes in Probity's process group after a second. The wrapper ending before it gave a verdict (status 13 for a config edit that never finishes loading, or an error thrown from a callback), or still waiting 3 seconds past the deadline, also denies the call. The config check's scratch copy is removed when the check ends, normally or with an error, on exit 13 and by the backstop; a copy left by a wrapper that was killed or signalled during the check is removed by the next wrapper that checks an edit to that config, and a file already named like the copy is never overwritten. A SIGTERM, SIGINT or SIGHUP to the wrapper stops every Probity process group still running before the wrapper ends with that signal, writing nothing to stdout.
- **Kotlin parsing:** the single-test fast path parsed the file before and after the write about eight times in one hook call, so a 1 MiB test file the parser reads slowly (2.2 seconds a parse) held the write for about 19 seconds before the judge saw it. The Kotlin parser loader (`loadKotlinAstGrep` in `rules/kotlin-parser`) now returns the same tree for the same text, keeping the last 4, so that write and an ordinary one each parse a text at most once. Once a parse takes longer than 1 second, every later parse of a text not already parsed in that process (one hook call) is refused, and the write goes to the judge: a write to a test source set with the fast path's existing `kotlin-fast-path-unavailable` note, any other Kotlin write without a note. That slow write now reaches the judge in about 2.3 seconds. Fast parses get the same decisions as before. `guardKotlinParse` and `resetKotlinAstGrep` are exported for tests and long-lived processes.
- **Migration:** a Probity crash, or a run over 540 seconds, now blocks the call where it used to pass. A project that sets a hook `timeout` should set `PROBITY_CLAUDE_TIMEOUT_S` at least 5 seconds below it; above 595 the wrapper warns on stderr. To also block when the hook command can't start or the wrapper is killed, add `"onFailure": "block"` to the hook entry in `.claude/settings.json` (Claude Code 2.1.295 or later; see [docs/claude-code-hook.md](docs/claude-code-hook.md)).

**The Kotlin TDD rule skips the judge for writes that can't add behaviour** ([#265](https://github.com/JJChill/agent-skills/issues/265), seen in a consuming project). Over nine weeks there, the TDD judge passed 279 Kotlin edits that only changed comments or whitespace (about 0.7 hours of waiting) and up to 211 that only reordered imports or changed imports no code in the file used (about 0.5 hours). None of its 325 denials had either shape.

- **Now:** the Kotlin and KMP presets wrap the TDD judge in `withMechanicalEditFastPath` (from `rules/kotlin`), inside the characterization and mutation-probe wrappers. A `.kt` or `.kts` write passes with a `mechanical-edit` trace note and no judge call when it leaves the file unchanged or changes only comments or whitespace. Two independent readings of the whole file before and after must agree on that: the tree-sitter Kotlin parse, and a small lexical scanner written from the Kotlin specification (`rules/kotlin-lexical`), so a bug in either alone sends the write to the judge. All code is compared, including what the grammar keeps out of its tree, such as the `?` of a nullable type, a semicolon and an unsigned literal's suffix. A line break inside a block comment doesn't count as one, as in Kotlin. Deletions, an import change other than those below, a new file, a file over 1 MiB, a file holding a lone carriage return, a raw string with a backslash before a quote or dollar sign, a multi-dollar string, source either reading can't follow, and any write that adds, removes or edits a `probity:` marker still go to the judge. Deletions stay with the judge because removing a line can regroup the code that is left, for example moving a call out from under a condition. The facts come from `kotlinEditFacts` in the new `rules/kotlin-edit-facts`, which other rules can use with their own conditions.
- **Parsing guard:** every Kotlin parse in the package, the single-test fast path's included, now goes through `isSafeToParseKotlin` (in `rules/kotlin-parser`), and text it rejects goes to the judge without being parsed. It refuses any text holding more than 1,000 `${`, nested or side by side, because the grammar's scanner aborts the whole process past 1,024 open strings and its error recovery can leave strings open without nesting them; the count is the only bound that does not depend on how the grammar recovers from errors. Such a file goes to the judge and does not get the single-test fast path either. It also asks the lexical scanner and refuses any block comment left open, because unclosed comment openers make parsing take tens of seconds; closed comments, however many, are fine. Where the scanner can't follow a file, or a raw string holds a backslash before a quote or dollar sign, a `/*` count times length of at most 25 million decides instead, which keeps one parse near 0.2 seconds. The scanner reads character literals and regular strings as strictly as Kotlin does (one character or one Kotlin escape in a character literal; only Kotlin's escapes and no line break in a regular string; no empty backticked name) and gives up on anything else, because a literal it read more loosely than the grammar could hide code from it. The scanner also reads a first line starting with `#!` as a comment, as Kotlin does.
- **Imports:** reordering imports, and adding or removing an explicit import whose name the file's code never uses, pass the same way. For an alias import, both the alias and the name it renames count, since Kotlin hides the renamed name from the file's star and default imports. An import of a name the code does use can change what it calls, because an explicit import outranks same-package, star and default imports. That kind of import, a star import, and an import of an operator or other convention name still go to the judge. Of the 582 import-only edits the judge passed in the consuming project, at most 211 take this path (51 removals or reorderings and 160 additions of a name no earlier edit had used). The other 371 stay with the judge: 369 added a name an earlier edit had already used, and 2 imported a convention name. None of the 211, and none of the 279 comment or whitespace edits, holds an alias import, a multi-dollar string, a raw string with a backslash or a lone carriage return, so the second reading and the new guards leave these figures as they were.
- **Migration:** none. Configs built on the Kotlin or KMP preset get it on upgrade. A custom TDD chain can add it with `withMechanicalEditFastPath(rule)` inside `withMutationProbe`. Tooling that counts the TDD rule's deterministic passes by note should count `mechanical-edit` as well as `fast-path`.

**The Language Test skips the judge for writes that change no wording** ([#265](https://github.com/JJChill/agent-skills/issues/265), seen in a consuming project). Over the same nine weeks, 552 of the 1,137 writes the acceptance-language judge passed changed no specification wording (about 1.8 hours of waiting): 464 Gherkin edits that only removed `@wip`, 54 other tag-only edits, 3 that changed only tag and comment lines, and 31 Kotlin acceptance tests that changed only comments. None of its 16 denials had these shapes.

- **Now:** the Kotlin and KMP presets wrap the language judge in `withNoWordingChangeFastPath` (from `rules/acceptance-language`), outside the single-test fast path. A `.feature` write passes with a `no-wording-change` trace note and no judge call when its content lines (titles, steps, descriptions, table rows and the `# language:` header) are the same lines, byte for byte and in the same order, before and after, so only tag, comment and blank lines changed. Line kinds follow the reference Gherkin parser. A line that could be read two ways is content: a tag line with a trailing comment, a tag holding `@` or `#`, a line led by a space other than a space or tab. A feature file with a doc string anywhere, before or after the write, is always judged: inside one every line is wording, and telling where one starts means copying the parser's states. A `.kt` or `.kts` write passes when both readings of `kotlinEditFacts` agree it changes only comments or whitespace. An added tag or comment that names a mechanism (the fast path's screen: `api`, `button`, `server` and the like) is judged; the screen held back none of the 552. Code deletions, Markdown specs, a new file, a file over 1 MiB, a lone carriage return and any error in the check still go to the judge. The facts come from `gherkinEditFacts` in the new `rules/gherkin-edit-facts`. Scenario fidelity is unchanged and still judges a `@wip` removal, which puts a scenario against the tests that claim it.
- **Migration:** none. Configs built on the Kotlin or KMP preset get it on upgrade. A custom chain can add it with `withNoWordingChangeFastPath(rule)` around the language rule; keep it off scenario fidelity. Tooling that counts the language rule's deterministic passes by note should count `no-wording-change` as well as `fast-path`.

**The architecture judges skip writes that change no code** ([#265](https://github.com/JJChill/agent-skills/issues/265), seen in a consuming project). Over the same nine weeks, the thin-driving-adapter judge passed 65 Kotlin edits that changed only comments or whitespace and 174 that changed only imports, the ports-boundary judge 72 comment or whitespace edits, and the adapter-observability judge 5 comment or whitespace edits and 49 import-only ones. None of these rules' 24 denials had either shape.

- **Now:** the Kotlin and KMP presets put `withMechanicalEditFastPath` in front of these three judges, so a `.kt` or `.kts` write that changes no code passes with the `mechanical-edit` trace note and no judge call. The thin-driving-adapter and adapter-observability judges skip what the TDD gate skips: an unchanged file, comments or whitespace only, or imports no code refers to. The ports-boundary judge decides on imports, so the wrapper takes a new option, `{ judgeImportChanges: true }`, and that judge skips comment and whitespace changes only; any import added, removed or reordered is judged (spacing inside a directive, or a comment after one, is not a change). Deletions, `probity:` marker changes, new or unreadable files and any error in the check still go to the judge. The discriminant screen and the telemetry fast path are unchanged. `drivingAdapterBlock` (in `presets/driving-adapter`) takes `skipMechanicalKotlinEdits`, which only the Kotlin presets set, so JS, TS and Swift writes are judged as before. Measured on the edit snippets the log holds, the pass would have skipped 182 thin-driving-adapter passes (about 0.4 hours), 18 ports-boundary passes and 49 adapter-observability passes (about 0.2 hours together), and none of the denials. The rest of the shapes above need the whole file, which the log does not hold. The documented starting glob for a KMP UI module now ends with `'!**/*.xml'`: the thin-driving-adapter judge was asked about 68 edits to resource and manifest files there.
- **Migration:** the three rules' names in traces, deny text and `probity-scope-report` now contain `mechanicalEditFastPath(`, for example `mechanicalEditFastPath(enforcePortsBoundary)` and `telemetryFastPath(mechanicalEditFastPath(enforceAdapterObservability))`. Their judging task is the same. Tooling that matches these names exactly should match the innermost name (`taskOf` in `rules/judge-task`), and tooling that counts their deterministic passes by note should count `mechanical-edit`. A KMP project that copied the UI starting glob can add `'!**/*.xml'` to its `drivingAdapterGlobs`.

**The Kotlin and KMP presets can start a write's judges together** ([#265](https://github.com/JJChill/agent-skills/issues/265), seen in a consuming project). Probity runs a config's rules one after another, so a write that several judges look at waits for each call in turn. Over the same nine weeks, 2,851 hook calls asked two or more judges about the same write, 17.2 hours of waiting.

- **Now:** a new preset option, `concurrentJudges: true` (or `{ limit }`), starts every judged rule whose files scope matches a write when the engine reaches the first of them, and each waits for its own call when the engine reaches it, so the decision, its reason and the rule it names are those of the serial run. Deterministic screens before the first judge still run first. Once a result means the engine will stop, the calls for later rules are cancelled: `kiroJudge` kills the kiro-cli process group, `claudeJudge` with a model or an installed Claude Code aborts through the Agent SDK, and every call still running is cancelled when Probity exits. A cancelled call records no answer, and `judgeChain` writes its unavailable-judge state only once the engine reaches the rule that asked, so a call the serial run would not have made leaves none. The pass of a rule started early carries a `started-early` trace note whose `callMs` is that rule's own call time, from when the call began to when it ended (type `StartedEarlyNote`). A call the engine goes past, because its block did not match after all, is cancelled without cancelling the calls for later rules, frees its place under the limit at once, and drops the state it had queued. The judge-only agent file `kiroJudge` writes is now renamed into place, so another process's kiro-cli never reads it half written, and the scratch file is removed when the rename fails, as is the chain state file's. The wrapper is `concurrentJudges` in the new `rules/concurrent-judges`, for custom configs; a judge of its own can use `judgeCancelSignal` and `whenReached` from the new `rules/judge-call`. With judges started together the Kiro shim can see one judge asked twice before it answers; its deadline message now pairs each judge's asks and answers, so it still names the judge Probity was waiting on. Replayed with stand-in judges taking each logged call's time, the 2,851 hook calls wait 9.8 hours instead of 17.2, and 8.5 instead of 14.1 with the judge skips above; the replay can't show real kiro-cli or Claude Code processes slowing each other or reaching rate limits. `npm run eval` now also runs the workflow episode with the option on.
- **Migration:** none. Nothing changes unless `concurrentJudges` is set. Before turning it on, compare judge durations and unavailable or rate-limited judge counts with it off and on ([docs/options.md](docs/options.md#judges-started-together-concurrentjudges)). With it on, a rule's trace `durationMs` is the time the engine waited for it, and a call started early can be listed in `agentCalls` under an earlier rule, so read per-rule judge time from the `started-early` note's `callMs` with it on and from `agentCalls` with it off.

**The Kotlin single-test fast path says why it sent a write to the judge** ([#265](https://github.com/JJChill/agent-skills/issues/265), seen in a consuming project). Over the same nine weeks, 200 judged Kotlin writes that add exactly one test missed the single-test fast path (about 0.6 hours of waiting), and nothing in the trace said which of its checks turned each away.

- **Now:** when `withKotlinFastPath` can read a test-source write but doesn't pass it, the judge's pass gains a `kotlin-fast-path-declined:<reason>` trace note after any notes it already had, naming the first check the write failed. The 16 reasons are exported as `KOTLIN_FAST_PATH_DECLINE_REASONS`, with the prefix as `KOTLIN_FAST_PATH_DECLINED_NOTE`, from `rules/kotlin`, and listed in [docs/presets/kotlin.md](docs/presets/kotlin.md#the-kotlin-tdd-gate). A deny is returned as the judge wrote it. One of them, `new-class-placement-ambiguous`, marks a whole new test class added directly above an existing class: the fast path reads that insertion as starting inside the new class's header and sends it to the judge, where the same class at the end of the file passes. Which writes pass, go to the judge or are denied is unchanged, and no file is parsed more often.
- **Migration:** none. Tooling that matches note kinds exactly sees a new kind on judged TDD passes.

**`probity-judge-report` says where a project's judge time goes** ([#265](https://github.com/JJChill/agent-skills/issues/265), seen in a consuming project). The judge skips, `concurrentJudges` and the fast-path decline note above were sized by a one-off reading of one project's debug log, and a project had no way to measure them on its own.

- **Now:** `npx probity-judge-report <debug.jsonl> [--since <date>] [--until <date>] [--json]` reads Probity's `--debug` log line by line and prints judge calls and hours per judging task, with each evaluation in one column (skipped, not decided, judged pass, deny with no judge, policy deny, infrastructure deny); passes per note kind, as a share of the writes the rule decided; writes per fast-path decline reason; the serial and together waits of hook calls with two or more judged tasks; each judge's calls, times, unavailability, fallbacks and deadline cuts; and judge hours per ISO week. It prints only counts, durations, dates, this package's note kinds and decline reasons, and task names and judge labels of one word, never source, paths, prompts or judge reasons ([docs/options.md](docs/options.md#judge-time-report-probity-judge-report)). Verdicts from `kiroJudge` and `claudeJudge` now carry `meta.task` (the judging task of the rule that asked) and `meta.judge` in the debug log, and `meta.concurrent: true` when the call ran inside `concurrentJudges` (`inConcurrentJudges` in `rules/judge-call` tells a judge of a project's own), so the report reads each call's task wherever Probity listed it, including with `concurrentJudges` on, and knows which hook calls ran together from the calls themselves or a `started-early` note. With the option on and only a judge that sets no `meta`, a hook call in which no rule started early passes reads as serial. A call naming no task, from an older log or from another judge, belongs to the rule it is listed under, and a hook call that ran together with such calls is counted in a line, since their time sits under the rule that waited. A call naming a second question its rule asks (`extractionUnderGreen`, listed with its rule's task in `SECOND_QUESTION_TASKS` from `rules/gates`) makes that rule judged, so a TDD write the extraction check decided is a judged pass or a policy deny of the TDD task, with the extraction judge's time in its own row; in the figures for hook calls with several judged tasks, it counts with the TDD task. `isUnjudgedDeny` (from `rules/gates`) tells a deny the judge never judged from a policy deny, and `judgeReport` (from `rules/judge-report`) builds the summary.
- **Left out:** the report does not classify a judged write by what it changed (comments only, imports only, deletions only, one added test), which would find new skip candidates; that needs the whole file before the write and a Kotlin lexer.
- **Migration:** none. A log written before verdicts named their task is read where its calls are listed, and the report counts the hook calls in it that ran together.

**The config templates turn on the review record gate** ([#264](https://github.com/JJChill/agent-skills/issues/264), seen in a consuming project). The templates routed reviewers but enforced nothing at merge time, so a new project had to find and wire `requireReviewRecord` itself before any merge was checked.

- **Now:** each template (`probity.config.ts`, `.kotlin.ts`, `.kmp.ts`, `.swift.ts`) lists `requireReviewRecord(review)` after its preset's rules, and its `review` export sets `record: { enforceForPaths: NOT_DOCS }`, where `NOT_DOCS` matches every file except Markdown, plain text and files under `docs/`. An agent's merge into `main` or `master` that changes such a file needs a `Reviewed-by-agent:` record naming every routed reviewer: `code-reviewer` always, plus the design and observability reviewers where the preset's routes fire. A documentation-only merge needs none. The template comment says how to keep the record without the routed check (`requireRoutedAgents: false`), turn the gate off, or protect another branch.
- **Migration:** none. Templates are copied once, so existing projects are unaffected. To adopt it, add `requireReviewRecord(review)` to the rules and `record: { enforceForPaths: … }` to the `review` export, as the templates do.

**Default review routes from the preset's options** ([#264](https://github.com/JJChill/agent-skills/issues/264), seen in a consuming project). There `design-conformance-reviewer` ran 0 times across 157 merges that touched UI sources, and `observability-coverage-auditor` appears in no record: no route asked for either. The shipped templates exported no `review` at all, so a new project was never asked for any reviewer but the one in its own fallback.

- **Now:** `presetReviewRoutes(preset, options)` (from `@jjchill/probity-rules`) returns review routes from the same options the preset takes, for `'js'`, `'kotlin'`, `'kmp'` or `'swift'`. It routes `agent-skills:design-conformance-reviewer` to the UI (`drivingAdapterGlobs` plus the platform's visual resources: for JS `src/ui/**` and `src/components/**` unless `drivingAdapterGlobs` is set, plus stylesheets and images and fonts under `src/assets`; Android `res/` layouts, drawables, colours, dimensions, styles and themes; Compose Multiplatform drawables and fonts; asset catalogues, storyboards and XIBs outside Xcode's `Preview Content`), skippable only as `no-visual-change` or `no-design-source`. It routes `agent-skills:observability-coverage-auditor` to the adapter globs the preset holds to boundary observability plus `vendorAdapterGlobs`; the JS preset has no adapter option, so it gets no such route. It never routes `code-reviewer`. `reviewConfig` adds nothing by itself. Each template now has an `OPTIONS` object shared by the preset and `export const review = reviewConfig({ routes: [...presetReviewRoutes('<preset>', OPTIONS)], always: ['agent-skills:code-reviewer'] })`. `code-reviewer` is in `always`, not `fallback`, because `fallback` runs only when no route fired anywhere in the merge, so a merge that touched one UI or adapter file would lose it. `probity-review-route` reads the export. The routed reviewers are enforced by the merge gate once `requireReviewRecord(review)` is in the rules (the templates add it; see the next entry) and by the shipped CI job's `probity-review-record --routed-range`; `record: { requireRoutedAgents: false }` keeps routing advisory. The presets and the helper read their default globs from one place, so the rule scopes and the routes can't drift. `presetReviewRoutes<P>(preset: P, options?: PresetOptions[P])` accepts a union-typed preset; the package also exports the `PresetOptions` and `ReviewRoutesPreset` types.
- **Migration:** none. An existing config is unchanged until it calls the helper. To adopt it, add `...presetReviewRoutes('<preset>', <the options you pass the preset>)` to `routes`. With `requireRoutedAgents` unset, the new reviewers are then required in each merge's record by the merge gate and by `probity-review-record --routed-range`. A template copied before this change keeps its config; to match the new one, add the `review` export, with `code-reviewer` in `always`.

**The routed reviewers are required by default** ([#264](https://github.com/JJChill/agent-skills/issues/264), seen in a consuming project). There the review routes named `code-reviewer` and `security-auditor`, but `record.requireRoutedAgents` was off, so nothing checked that a merge's record listed the reviewers its routes selected.

- **Now:** `record.requireRoutedAgents` defaults to on when the `review` export has `routes`, `fallback` or `always`, and to off when it has none, so a config with nothing to route is never routed, unless `requireObligations` is on, and a routing error can't deny its merges. A routing error at merge time now names its cause and the remedies (`git fetch --unshallow` in a shallow clone, or the opt-out). The gate reads `gh pr diff` and `glab mr diff --raw` with a 256 MiB buffer, so a diff over 1 MiB no longer denies the merge, and `probity-review-record` reports a commit in `--routed-range` it can't route as one line on that commit instead of a stack trace. The merge gate (`requireReviewRecord`) and `probity-review-record` inside `--routed-range` read the default from one exported helper, `routedAgentsRequired(review)`. `probity-review-route`, and `probity-review-record` without `--routed-range`, behave as before.
- **Migration:** a project that uses `requireReviewRecord` or `probity-review-record --routed-range`, has `routes`, `fallback` or `always`, and doesn't set the option now has each new merge's record judged against its routes, including any route's `skip` policy. That includes a project that turned on only `requireObligations`: it now also gets the routed-agent check. For these projects a routing error now denies the merge too. To keep the old behaviour, set `record: { requireRoutedAgents: false }`. To adopt it, make sure CI passes `--routed-range` (the CI templates do), so merges made before the change are not judged.

**A review route can refuse a skip, or require a reason from a list** ([#264](https://github.com/JJChill/agent-skills/issues/264), seen in a consuming project). There, `design-conformance-reviewer` ran 0 times and was recorded as skipped 9 times, and seven of those merges touched UI files. With `record.requireRoutedAgents`, a routed reviewer only had to be named in the record, so `(skipped: <anything>)` passed.

- **Now:** a route takes an optional `skip`: `'reason'` (the default, as before), `'never'` (the reviewer must run when the route fires), or a list of kebab-case keys such as `['no-visual-change', 'no-design-source']`, which accepts only `(skipped: <key>)` or `(skipped: <key>: <explanation>)`. When several routes select one reviewer, `'never'` wins and key lists intersect; lists with no key in common accept only a run. The merge gate and `probity-review-record` (inside `--routed-range`) refuse a skip the policy does not allow, naming the reviewer, the policy routes' reasons, and the files that fired them (a file fired by an added line is marked so, without the line, which may hold a secret). `probity-review-route` shows a reviewer's policy as a third text field (`agent|why|skip: never`) and as `skip`, `skipWhy` and `triggers` in JSON. A malformed policy, including a key listed twice, is a config error. `RoutedAgent` gains optional `skip`, `skipWhy` and `triggers`; `review-config` exports the `SkipPolicy` type and `validateReviewConfig`; the router exports `describeSkip`, which prints a policy as the text output does; and the parser exports `refusedSkips` and `routedAgentProblems`, which the gate and the CI checker both use for the routed-agent checks.
- **Migration:** none. Without `skip`, or with `requireRoutedAgents` set to `false`, every config and record that was valid before stays valid, and `probity-review-route` prints the same output. To adopt it, add `skip` to the routes whose reviewers must not be skipped without a matching reason.

**A review record can say what happened to each finding** ([#263](https://github.com/JJChill/agent-skills/issues/263), seen in a consuming project). Across 442 merges with a review record, `code-reviewer` and `security-auditor` reported 1,776 findings and fixed 970, and `code-reviewer` never reported zero in 251 runs. The record gave the fixed count only, so the other 806 findings left no trace, and a reviewer that pads its list could not be told apart from one that finds real problems.

- **Now:** a reviewer line can carry severity tallies that sum to its finding count, `Reviewed-by-agent: code-reviewer (ran, 5 findings: 1 required, 3 optional, 1 nit; 3 fixed)`, using the Step 4 labels `critical`, `required`, `optional`, `nit` and `fyi`. Each finding not fixed can get its own trailer: `Review-finding: <agent> <severity> deferred <issue>`, where the issue is `#123`, `group/repo#123`, `group/repo!123`, `PROJ-123` or a URL, or `Review-finding: <agent> <severity> rejected: <reason>`. Tallies are checked whenever a line has them. The new `record.requireFindingDispositions` option (default `false`) makes the merge gate and `probity-review-record` refuse a record whose reviewers with findings give no tallies, or whose unfixed findings don't each have exactly one well-formed deferred or rejected `Review-finding:` line; the message names the reviewer and the counts. FYI notes need no line, and a line for one is refused. A `critical` finding can't be deferred, because it blocks the merge: it is fixed, or rejected with a reason when the reviewer was wrong. The parser exports `findingDispositionProblems`, and `ReviewRecord` gains `findings` and `findingErrors`.
- **Now, finding classes and the report:** a severity on a `Review-finding:` line can carry a kebab-case class, `Review-finding: code-reviewer optional/error-handling deferred #412`, and a fixed finding can be classed with `Review-finding: code-reviewer required/missing-test fixed`. A fixed line must name a class and is optional; with `requireFindingDispositions` on, a reviewer may not have more of them than its fixed count, and fixed plus unfixed lines of a severity may not exceed its tally. The new `probity-review-report [--range <base>..<head>] [--format text|json] [--min-class-count <n>]` reads the review records on a branch's first-parent line and prints, per reviewer and in total, runs, skips, findings, the fix rate (out of findings other than FYI notes) and runs with zero findings; findings by severity, with a bucket for lines without tallies; what happened to findings not fixed, with the number no line accounts for; finding classes, with those seen at least 3 times listed as candidates for a rule; and a sentence naming any reviewer with 20 or more runs and no clean one. It needs no config, commits without a record or with a malformed one are counted and skipped, and it warns when run in a shallow clone. `FindingDisposition` gains an optional `class` and a `fixed` variant, so code that switches over `disposition` needs a case for it. Because the report counts classes by exact name and each review starts with no memory of earlier names, code-review-and-quality Step 6 and the `code-reviewer` persona now give a suggested list of 15 classes (`missing-test`, `error-handling`, `boundary-violation` and so on) to pick from; a class not on the list is still valid.
- **Migration:** none. With the option off, `Review-finding:` lines are not judged, so every record that was valid before stays valid, and a line without a class reads as before. To adopt it, set `record: { requireFindingDispositions: true }` and, in CI, start `--range` at the commit that turned it on.
- **Also:** a squash- or rebase-merge history has no merge commits on its first-parent line, so `probity-review-report`'s default walk read nothing and printed only zeros. When it reads no merges but the range has first-parent commits, it now says so under the summary line and on stderr and suggests `--all-first-parent`, and the JSON gains `firstParentCommits`, that count (`null` when not counted). A shallow clone gets its own warning instead.

**An `AGENTS.md` template that carries the skills' always-on rules** ([#261](https://github.com/JJChill/agent-skills/issues/261), seen in a consuming project). Skills reach a session only when the agent loads one, and in practice agents rarely did, so the rules Probity enforces were met for the first time as denials.

- **Now:** the package ships `AGENTS.template.md`. Between its `<!-- agent-skills:begin -->` and `<!-- agent-skills:end -->` markers it holds a short list of rules from each skill that a Probity rule enforces by name, generated from those skills' `## Always-On Rules` sections, plus one line on shell writes to covered files (#266). The block is kept to 60 lines and 900 words. The sections above the markers are prompts for the project's own facts.
- **Migration:** none required. To adopt it, run `/probity-update`: its new step 6 adds or refreshes the marked block in `AGENTS.md` and adds `@AGENTS.md` to `CLAUDE.md`, which Claude Code needs before it reads `AGENTS.md`. By hand, copy the template to `AGENTS.md`, or paste the marked block into an existing one, and add that import.

**Kiro agents built from the template can load skills in headless runs** ([#261](https://github.com/JJChill/agent-skills/issues/261), seen in a consuming project). In headless runs on kiro-cli 3.10.1, loading a skill is a `load_resource` call, and a non-interactive run refused it because `kiro/kiro-agent.template.json` had no permission rules: no skill from `.kiro/skills` reached a headless session. The setup guide also had `.kiro/skills` symlinked to a directory outside the project. In the same runs a `SKILL.md` loaded through such a link, but reading any other file through it was refused (`kiro-scope:workspace-escape`), so a skill's `references/` couldn't be opened. Interactive sessions were not tested.

- **Now:** the template carries `permissions.rules` that allow the `skill` capability and mirror its `toolsSettings`: reads and writes in `./**`, with reads of `.env` files denied and writes denied to `.kiro/`, `.git` and `probity.config.*`, so an agent can't rewrite the hooks that judge it. kiro-cli 3.x converts `toolsSettings` into rules only for an agent file with no `permissions`, which is why the template spells them out. The skill resource is `skill://.kiro/skills/*/SKILL.md`, one level deep. `docs/kiro-setup.md` step 1 copies `skills/` into `.kiro/skills` (ignored by git) with a guarded command instead of linking it. `/probity-update` warns when an agent that uses this framework has no `skill://` resource reaching its skills or no `skill` allow rule, and fixes the latter with `kiro-cli agent upgrade` followed by the `skill` rule alone.
- **Migration:** an agent file that is an unmodified copy of an older template can be replaced with the new template. For any other agent file, don't hand-add `fs_read`, `fs_write` or `shell` rules: that stops kiro-cli converting its `toolsSettings`, and their denied paths and commands are lost. Run `kiro-cli agent upgrade .kiro/agents` (`--dry-run` first), then add only the `skill` rule. Replace a `.kiro/skills` symlink to a directory outside the project with a copy (docs/kiro-setup.md, Installation step 1).

## 0.4.76

**A stale `--allow-empty` flag fails `probity-scope-report --strict`** ([#252](https://github.com/JJChill/agent-skills/issues/252), seen in a consuming project). Once a block marked `--allow-empty` gained files, the report only printed "still marked --allow-empty …; drop the flag" next to it and raised no warning, so `--strict` stayed green with a flag that did nothing, and the flag would silently allow the scope again if it ever emptied. The hint also printed on every other block that listed the same glob but had files of its own, even while an empty block still needed the flag.

- **Now:** a flag whose glob is listed only by blocks that all match files is a warning ("`--allow-empty <glob>` is stale: block N … now matches files; drop the flag"), so `--strict` fails until the flag is removed. A flag still allowing at least one empty block raises nothing, and blocks that share the glob but have files no longer carry a hint.
- **Migration:** drop any `--allow-empty` flag the report calls stale.

**A vitest run with unhandled errors no longer counts as green** ([#252](https://github.com/JJChill/agent-skills/issues/252), seen in a consuming project). vitest exits 1 when a run has unhandled errors, but its summary still reads `Test Files  1 passed (1)` and `Tests  2 passed (2)`, with a separate `Errors  1 error` line. The JS preset's commit gate looked only for `failed` or `FAIL`, so it took that run as green and let the commit through.

- **Now:** the JS preset's default `commitFailurePattern` also treats vitest's `Errors  N error(s)` summary line as a failure (a count of zero, or the word in a test name, doesn't count). Commit only after a run with no unhandled errors.
- **Migration:** none with the default pattern. A config that sets its own `commitFailurePattern` keeps it; add `|^[ \t]*Errors[ \t]+[1-9]\d*[ \t]+errors?\b` (with the `m` flag) to catch the same case.

**The glossary drift check applies to the configured glossary only** ([#252](https://github.com/JJChill/agent-skills/issues/252), seen in a consuming project). In the JS preset, `surfaceGlossaryTermBreakage` was scoped to every file named like the glossary (`**/GLOSSARY.md`), so any second `GLOSSARY.md` in a monorepo got the rule, and `glossaryPath` could not narrow it. The Kotlin preset had the opposite gap: it kept the check on `docs/GLOSSARY.md` even when `glossaryPath` named another file, so a custom glossary was never checked.

- **Now:** both presets check exactly the file `glossaryPath` names (JS: with `specsDir` also set, as before). Without `glossaryPath`, the JS preset still has no drift check and the Kotlin preset still checks `docs/GLOSSARY.md`. The KMP preset already followed `glossaryPath`, and the Swift preset has no such option.
- **Migration:** none. A project that relied on other `GLOSSARY.md` files being checked should point `glossaryPath` at the one that holds its terms.

**The JS/TS core screens catch browser I/O, non-`from` imports and module subpaths** ([#251](https://github.com/JJChill/agent-skills/issues/251), seen in a consuming project). Scoping the JS preset to a three.js client showed the two free screens on `coreGlobs` missing common ways browser and TypeScript code reaches the outside world. `JS_AMBIENT_EFFECT_PATTERNS` knew only the clock, `Math.random()`, `randomUUID()` and `process.env`, so `fetch(…)`, `localStorage` and `document.` got through, as did `performance.now()` and an uncalled `const now = Date.now`. `KNOWN_INFRASTRUCTURE_IMPORTS` matched only `from '<x>'` with the module name closed by its quote, so `require('fs')`, `import('fs')`, `import 'fs'` and `from 'fs/promises'` all passed. Only the boundary judge, which is probabilistic, stood behind them.

- **Now, the ambient screen:** it also blocks net-new:
  - `fetch(…)`, including `fetch?.(…)` and `fetch!(…)`;
  - `indexedDB`, `localStorage` and `sessionStorage`;
  - `new WebSocket(…)` and `new XMLHttpRequest(…)`;
  - `navigator.`, `document.` and `window.` member access;
  - `performance.now()` and `crypto.getRandomValues()`;
  - uncalled `Date.now`, `Math.random`, `performance.now` and `globalThis.fetch` references.

  A `globalThis.`, `window.` or `self.` prefix counts as the global. These don't count:
  - a property or method of the same name: `client.fetch(…)`, `this.document`, `fetchUser(…)`, a `fetch(id) { … }` method or a `fetch(id): Item` signature;
  - a full stop ending prose (`'Could not find the document.'`);
  - a storage name used as a string, an object key, a type member or an imported name (a ternary's colon still counts: `ok ? localStorage : memory` is caught);
  - a `typeof` operand (`typeof Date.now`, `typeof localStorage`, `typeof window.location`);
  - `navigator.`, `document.` or `window.` in a file whose code binds that name itself (a `const`/`let`/`var`, `for … of`, destructuring, a parameter, or `catch`). `window` and `document` are common domain names.

  How the binding exemption works:
  - **No screening through a bound name.** A file that really binds `window`, `document` or `navigator` gets no screening of DOM or navigation access through that name. One binding exempts the whole file, since this is a heuristic, not scope analysis. Storage and `fetch` are still screened there.
  - **What isn't a binding:** a name in a comment, string, template (nested ones included) or regex literal; a parameter in an `interface`, `type` alias or `declare` statement; a local that only aliases the global (`const document = globalThis.document`). Other alias forms (`globalThis['document']`, `(globalThis).document`, a default parameter, an alias through another local) still count as bindings; `docs/rules.md` lists them.
  - **A write can't exempt itself.** The exemption holds only if the file bound the name before the write too, or didn't use the global before (a new file, or one adopting a domain `window`). Removing a binding doesn't make the existing uses count as new.
- **Not screened:** bracket access (`document["cookie"]`), a module named in a template literal (``import(`fs`)``), and a global reached through an alias (`const d = globalThis.document`). The boundary judge is the backstop.
- **Now, the import screen:** it matches `from`, side-effect `import`, dynamic `import()` and `require()`, but not a method named `import` or `require` (`loader.import('fs')`). It accepts any subpath of a listed module (`fs/promises`, `node:child_process`) and adds `os`, `node:os`, bare `child_process`, `ws`, `idb`, `dexie` and `localforage`. Like the old screen, it reads the raw file: an import in a comment or a string blocks too.
- **Now, the deny text in every preset that has this screen (JS, Kotlin, KMP):** the ambient deny text, which the Kotlin and KMP presets share, now reads "Clock, randomness, environment, and I/O globals are unowned dependencies" (it said "Clock, randomness, and environment are unowned OS dependencies"). For a hit on a JS global it adds that a local shadowing the global should be renamed. For a `navigator.`, `document.` or `window.` hit, it adds that a file whose code already binds the name gets no screening through it. Only the wording changed for the other presets, not their verdicts.

  The exported `NamedPattern` type gains two optional fields: `unless`, a predicate on the file content that exempts it, and `hint`, extra deny text. Patterns without them behave as before.
- **Unchanged:** `path` and `node:path` stay off the import list. Joining paths is computation, not I/O, and the import screen isn't delta-based, so listing `path` would block every edit to a core file that builds a path. Look-alike packages (`fs-extra`, `idbx`) and relative paths (`./fs`) still pass. The ambient screen is still delta-based, so existing call sites don't block. The Kotlin and KMP patterns are unchanged; the Swift preset has no ambient screen.
- **Migration:** this can block core writes that passed before.
  - The ambient screen blocks only what a write adds.
  - The import screen blocks any write to a core file that holds a newly covered import (`require('fs')`, `from 'fs/promises'`, `from 'idb'`), even when the edit is elsewhere in the file. That includes a commented-out import.
  - Move the dependency behind a port. If the file really is browser- or OS-bound (a DOM renderer, a storage adapter), it isn't core: take it out of `coreGlobs` with a `!` negation. To narrow the import list, pass your own regex as `infrastructureImports`.
  - A local that shadows `fetch`, `performance` or a storage global (`const fetch = …`) is flagged. Rename it.
  - A core file that already used the global `document.` (or `window.`, `navigator.`) and now gains a domain local of that name still blocks on that write. Rename the local, or move the global access behind a port first.

**`enforceLayeredImports` reads JS/TS imports, and the JS/TS preset has a `layers` option** ([#253](https://github.com/JJChill/agent-skills/issues/253), [#251](https://github.com/JJChill/agent-skills/issues/251), seen in a consuming project). The rule read only Kotlin references and Swift `import` lines, and it skips string literals so text in a string isn't taken for code. A TypeScript import's path is a string literal (`import { x } from '../adapters/x'`), so the rule never saw one and let every JS/TS layer violation through: a `domain/` file importing `../adapters/x` passed. The JS/TS preset didn't offer the rule either, so a consuming project wrote its own regex screen, which couldn't see path aliases or `require()`.

- **Now:** in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts` and `.cts` files the rule reads the path of `import … from`, `export … from`, `import 'x'`, `import('x')`, `require('x')`, `import x = require('x')` and `/// <reference path="x" />`. `import type` counts, since a type is still a dependency on its layer. Paths in comments, in other strings and in template literals don't count, and neither does an `import()` or `require()` whose argument is built up rather than one fixed string (a template literal with no `${…}` counts as fixed). A relative path resolves against the importing file and is placed in a layer by the layer's `paths` globs. Each path is tried as written, with each JS/TS extension (so `./x.js` finds `x.ts`), and as a folder's `index` file. A package name (`react`, or a `baseUrl`-style `domain/x`) belongs to no layer unless an alias maps it. A layer's `packages` is now optional, since JS/TS layers need only `paths`.
- **New option:** `jsRuleEntries({ layers })` turns the rule on, ahead of the TDD judge. It covers the JS/TS files under every layer's `paths`, so `.vue` and `.svelte` files are left out. Tests, stories, mocks and fixtures are left out too: `*.test.*`, `*.spec.*`, `*.stories.*`, `__tests__/`, `__mocks__/`, `__fixtures__/` and `fixtures/`. Pass the layers, lowest first (`[{ name: 'domain', paths: ['src/domain/**'] }, { name: 'adapters', paths: ['src/adapters/**'] }]`). Or pass the rule's full options to add `aliases`, `strict` or `hint`. Aliases can be copied from tsconfig `paths` (`{ '@/*': 'src/*' }`, and an array target uses its first entry) or written as prefixes (`{ '@/': 'src/' }`); tsconfig itself isn't read. Write layer globs relative to the project root; a bare directory (`src/domain`) means the files under it. The rule also takes `root`, the directory that relative `paths` globs and alias targets start from. By default it's the directory of the nearest `probity.config.*` above the working directory, where Probity anchors its own globs; pass `root: import.meta.dirname` to be explicit. Off when not given, so existing JS/TS configs are unchanged.
- **Swift configs with relative `paths` now block:** a Swift layer glob that doesn't start with `**` or `/` (say `Sources/Atoms/**`) never matched before, because a write carries an absolute path. A layer order written that way enforced nothing. Now the glob starts from `root`, so the rule blocks new upward imports in those files. **Check your layer order before upgrading.** Globs starting with `**/` behave as before, and Kotlin is unchanged.
- **Migration:** Swift projects with relative `paths` globs, see the item above. JS/TS projects with a hand-written layer screen, like a regex over `from '../adapters/…'`, can drop it for the `layers` option, which also catches aliases, `require()`, dynamic and side-effect imports.

**A path-scoped commit gate no longer passes a commit that stages its files in the same command** ([#250](https://github.com/JJChill/agent-skills/issues/250), seen in a consuming project). With `enforceForPaths` set, `requireGreenTestRun` decided whether a commit was in scope from git's staged files only. The hook runs before any part of the command, so in `git add ui/palace/x.ts && git commit -m …` nothing was staged yet, and `git commit -m … ui/palace/x.ts` (a pathspec commit) never stages first. Both saw an empty list and went through with no test run, in every preset's scoped gate. `git commit -am` and commits of already-staged files were blocked as they should be.

- **Now:** for a flat command (simple commands joined by `&&`, `;` or newlines), the commit's files also include what the command stages or names: the operands of `git add`, `git stage`, `git rm` and `git mv`, and pathspecs after `git commit` (including after `--`, `-o`/`--only` and `-i`/`--include`). Each pathspec is resolved through git to the files git may stage under it: changed and untracked files for `-A`, `.`, a directory or a glob; changed tracked files only for `-u` and commit pathspecs; ignored files too with `-f`. `git add -p`/`-i`/`-e` and `git commit -p` with no pathspec count as the whole tree. The command starts in the session's working directory and follows its `cd`s and `git -C`, so a commit in a nested worktree is matched against that worktree's files.
- **Anything more complex than a flat list enforces the gate.** That covers subshells, groups, loops, conditionals, functions, `eval`, `trap`, `xargs`, background `&`, `||`, `$(…)` other than the `"$(cat <<'EOF' … EOF)"` commit-message form, `${…}`, brace expansion, `pushd`/`popd` and `CDPATH`. Comments and heredoc messages still work. A flat command also enforces the gate when it stages paths the gate can't read (`"$FILE"`, `--pathspec-from-file`, `git -c alias.…`, `sh -c '…'`). The same goes for a command that writes the index another way (`git apply --cached`, `reset`, `restore`, `stash`, `checkout -- path`, `merge`, `pull`, `am` and similar), or that stages `-A`, `.`, a directory or a glob after a command that may have changed the tree (`cp x ui/palace/y.ts && git add -A`; the gate's own test command doesn't count). A git error while listing also enforces it. Enforcing costs one test run; a wrong guess would let the commit through untested.
- **Also enforces:** a git subcommand that isn't a known built-in (an alias, defined in the command or already in config), writing git config, `core.hooksPath`, and writing into `.git/` or the hooks directory (a pre-commit hook written in the same command would run inside the commit).
- **Not covered:** staging done by a script (python) or by hooks the repository already has (husky, `lint-staged`), `GIT_INDEX_FILE`, and commits made without `git commit` (merge, cherry-pick, rebase), which never reach the gate.
- **Unchanged:** a commit that stages only files outside `enforceForPaths` still passes without a run, including `git add docs && git commit` or `git add -A && git commit` when no matching file changed.
- **Migration:** none.

## 0.4.75

**`probity-scope-report --strict` no longer flags a core glob for the directories it names** ([#245](https://github.com/JJChill/agent-skills/issues/245), seen in a consuming project). The core-purity check warned when any segment of a claimed file's path was `adapter(s)`, `infra(structure)`, `ui` or `di`, including the literal base of the glob that claimed it. A client kept under `ui/<app>/` with its core in `ui/<app>/src/domain/**` could never pass `--strict`, and no flag silenced it.

- **Now:** in the claiming glob's literal base (the part before its first wildcard), the container above the last `src/` or `Sources/` is skipped, so `ui/palace/` in `ui/palace/src/domain/**` no longer counts. Everything from that source root down is still checked: `src/adapters/**`, `src/adapters/http/**` and an `infrastructure/` folder under the base are flagged, as is a `ui` segment a wildcard matched. A base with no source root (`ui/palace/domain/**`), a glob naming a single file, and a `**/…` glob skip nothing, as before.
- **New flag:** `--allow-core <glob>` (repeatable) confirms that the files it matches really are core, for layouts the source-root rule can't tell apart. Like `--allow-empty`, a flag matching no file is a warning, so a typo fails `--strict`.
- **Migration:** none.

**The mutation-probe and restart hints no longer say to revert with `git checkout -- <file>`** ([#243](https://github.com/JJChill/agent-skills/issues/243), seen in a consuming project). The probe hint, the restart-the-cycle hint and the commit block for a probe left on disk all named `git checkout -- <file>`. That reverts the whole file, so in a red-green step it also wiped the step's uncommitted production work (it once discarded an uncommitted fix), and the project's Kiro lanes deny the command, so the hint named something the agent couldn't run.

- **Now:** the probe hint and the commit block say to undo a probe in two edits with the edit tool: restore the original code and leave the marker, which passes as the probe did, run the tests and watch them pass, then delete the marker comment. The judge never has to approve restored code; it sees only a deleted comment. The restart hint says to revert the production change and the test with the edit tool, says that restoring pre-red code needs no probe marker (and how to use one if the judge denies the restore anyway). All three offer `git checkout -- <file>` only for a file with no other uncommitted work, since it reverts the whole file.
- **Unchanged:** verdicts. A marked probe still passes, an unmarked break is still judged, and commits are still blocked while a marker is on disk.
- **Migration:** none.

**The Kotlin TDD judge rules alike on a new sealed case mapped like an existing one** ([#244](https://github.com/JJChill/agent-skills/issues/244), seen in a consuming project). Adding `SessionAccess.AccountGone` broke about 68 exhaustive `when`s, and a Kiro lane fixed each by mapping the new case the way `NotSignedIn` is mapped. The judge let about 40 of those identical branches through untested, then blocked the rest and asked for a test each. The judge's text said only that a compile red authorizes placeholders, so it had no rule for this, and once the session grew, the earlier evidence had left its 20-event window.

- **Now:** after the compile red from adding a sealed case, a `TODO()` branch for it is the placeholder, and a real branch with only that compile red is not allowed. The first real branch needs a red: a test that fails because of the new case (a `NotImplementedError` from its placeholder counts). After that, in any other exhaustive `when` over that type, in any file, a branch that gives the new case exactly what that `when` gives the same existing case is allowed without its own red, as long as the recent session shows the test's source and a passing run of it.
- **In a long sweep:** the judge sees only the last 20 session events, so the test drops out of view. Read the test (its function, not the whole file, since each event is clipped at 6,000 characters) and run it again to bring it back; a denial for that reason says so. Earlier copies of the mapping are not evidence, since a write can get through without a red (a judge mistake, or a mutation-probe marker), and neither is a test written after the mapping or marked `// probity: characterization`.
- **Still needs a red:** a branch that gives the new case its own result, a value no branch has, a different existing case's result than the test drove, or an extra call.
- **Eval cases:** eight in `evals/judge-cases.ts`. Expected to pass: the mapping right after the driving red, and the mapping after a 20-file sweep with the test re-read and re-run. Expected to be denied: the mapping after the sweep with the test out of view, copies with no test ever, a characterization test pinned after the first copy, only the compile red, the new case's own result, and a different existing case's result. Replayed on `claude-opus-5-5` with 3 repeats: every Kotlin TDD case agreed, 48 of 48, with no leaks and no friction.
- **Migration:** none. Kotlin and KMP presets; the Swift judge is unchanged.

## 0.4.74

**The shell-write screen sees `perl -0pi`** ([#237](https://github.com/JJChill/agent-skills/issues/237), seen in a consuming project). A Kiro lane edited two covered Kotlin files with `perl` from the shell and the screen let it through. `perl -0pi -e '…' "$f"` (slurp mode bundled with in-place editing) wasn't recognised as in-place: the switch check allowed only letters before `i`, so the `0` hid it. The variable holding the path was not the problem; it already expanded.

- **Now:** perl switch bundles are read the way perl reads them: `-0` and `-l` take their digits (`-0pi`, `-0777pi`, `-l12pi` turn on `-i`), and `-M`, `-m`, `-I` and the other value-taking switches end the bundle. So `-Mautodie` just before the file no longer hides the file as a script, and `-Mlib=x` or `-Iinclude` without `-i` no longer counts as in-place. The file operands are screened like `perl -pi`'s, through the Kiro shim and Claude Code alike.
- **Unchanged:** perl without `-i` writes nothing; a perl script that opens a file for writing was already screened by the inline-script check.

**The scenario-fidelity judge sees only the scenarios a spec edit changes** ([#239](https://github.com/JJChill/agent-skills/issues/239), seen in a consuming project's issue 839). Every edit of a Gherkin feature file was refused over a scenario the edit left alone. The edit changed two scenarios and put a `#` comment above the first; the comment was read as the last line of the scenario before it, so that untouched scenario counted as changed and its two claiming tests were judged. The judge then called one of them a different actor because it acts through the DSL object `developer`, and `@wip` on the changed scenarios didn't help.

- **Now:** comment lines just above a Gherkin scenario lead into it, not out of the one before, and a comment added or changed in a scenario doesn't count as changing it. A `#` line inside a docstring is content and still counts. Only the claims of scenarios whose title or steps change, or whose `@wip` comes off, are judged, as before.
- **Also fixed:** tags above an `Examples:` table no longer end the outline before its table, and a line starting with `@` inside a docstring no longer ends the scenario. So an edited table or docstring is judged, and the judge sees all of it.
- **The judge's rules** now say that the object a test calls its DSL through is the DSL, not an actor, when its name only says who drives the system (`developer.`, `driver.`, `app.`, or a block such as `theOwner { … }`): when its steps are the scenario's steps, the test acts as the scenario's actor. A receiver named after a party the domain tells apart from the scenario's actor (`guest.` for a step the owner takes), or two receivers for one actor's steps, is still a different actor.
- **Eval cases:** three in `evals/judge-cases.ts`. A claim through a `developer.` receiver must pass. A claim through a `guest.` receiver for a member's steps must be denied, and so must a changed outcome the claim doesn't assert. Replayed on `claude-opus-5-5` with 3 repeats: 9 of 9 agreed.
- **Migration:** none.

**The Kiro shim no longer lets a call through when its own run step fails** ([#213](https://github.com/JJChill/agent-skills/issues/213), [#216](https://github.com/JJChill/agent-skills/issues/216)). The step that runs Probity had no handler for an unexpected error: it exited 1 with nothing on stdout, and the shim blocked only on a timeout or a deny reason, so the call was allowed with no rule judging it. Known triggers: a non-numeric `PROBITY_KIRO_TIMEOUT_S`, a temp directory that can't be written, and a judge event with `"at": NaN` or `Infinity`.

- **Now:** an error in the run step blocks the call with a reason naming the error, as a timeout does, and logs it as `shim-error`. The shim also blocks when Probity exits non-zero without a deny, which it used to allow. A call the shim doesn't need to judge (a read, or an event it can't parse) is still let through.
- **`PROBITY_KIRO_TIMEOUT_S`** that isn't a number, is at or below 0, or is above 57 gives the 55 s default. kiro-cli 3.x lets a call through once its hook has run 60 s, and after the deadline the shim still needs a second or two to stop Probity (SIGTERM, up to 1 s, then SIGKILL) and write the log and the block reason.
- **Judge events** whose `at` isn't a finite number are ignored.
- **The shim log** directory (`<tmpdir>/probity-kiro-judge`) is created with mode 0700 and used only when it is a real directory you own; the log file is never opened through a symlink. Another local user could otherwise create the directory first, or plant a symlink there, and have the shim append to a file of their choosing. A `PROBITY_KIRO_LOG` path must sit in a directory you own.
- **Migration:** `/probity-update` refreshes the vendored shim. No config change.

**A new Kotlin file named by the last compile red goes to the TDD judge, not the extraction judge** ([#226](https://github.com/JJChill/agent-skills/issues/226), seen in a consuming project's issue 755). A failing use-case test referenced a new fixture, `FakeSpeechModelGateway`, and the compile failed. Writing that class in `testfixtures/src/commonMain` was refused three times with "This new file moves existing code under green, but also adds behavior…": as a configurable fake, as a `TODO()` stub, and with a KDoc saying it was new. A compile-only task such as `compileTestKotlinJvm` isn't a test run the green gate counts, so `withExtractionUnderGreen` still saw the older green, asked whether the new file was a move, and blocked the `TODO()` body as new behavior.

- **Now:** when a Gradle run after the last green reported a name unresolved (K2 `Unresolved reference 'Name'`, K1 `Unresolved reference: Name`), a new file declaring a class, interface or object of that name skips the extraction check and goes to the TDD judge, which allows a `TODO()` placeholder after a compile red. A name only mentioned in a comment, or in output from a command that isn't Gradle, doesn't count.
- **Unchanged:** a new file under green that no compile red named is still checked as a move.
- **For custom stacks:** `withExtractionUnderGreen` takes an optional `unresolvedReferences(command, output)`; the Kotlin and KMP presets pass the new `kotlinUnresolvedReferences`.
- **Migration:** none.

**Paths are matched where they really land, so a symlink at an excluded path can't stand in for an in-scope file** ([#221](https://github.com/JJChill/agent-skills/issues/221)). The shell-write screen and Probity's `files` scoping matched a path as written. After `ln -s ../../sdk/core/src/commonMain/Foo.kt build/a.png`, a write to `build/a.png`, from the shell or with Edit or Write, changed `Foo.kt` without the TDD, boundary or purity rules seeing it, since `**/build/**` is excluded by default.

- **Now:** a written path is resolved before it is matched. An existing path resolves through `realpath`. A symlink resolves to its target, dangling or not, through any chain. A new file resolves its parent directory and keeps its name. When the landing is inside the project it is judged there; a landing outside the project is matched as written, as before.
- **Where:** the shell-write screen resolves each path a command writes. For Edit, Write and NotebookEdit calls, `probity-claude` (used by Claude Code and the Kiro shim) hands Probity the landed `file_path`, so every files-scoped rule and the config-edit guard judge the real file. A setup that runs the bare `probity` bin without `probity-claude` still matches the path as written.
- **A binary-named link** (`a.png`) that lands on source is no longer exempt as a binary asset.
- **Not added:** a refusal of `ln -s` from an excluded path to an in-scope file. Creating the link writes nothing, and every write through it is now judged as its target.
- **Migration:** none; `probity-claude` and the screen ship in the package.


**The JS/TS TDD judge gets the #80 rules** ([#85](https://github.com/JJChill/agent-skills/issues/85), JS/TS half). 0.4.18 gave the Kotlin/KMP judge three rules after #80, and 0.4.26 gave them to the Swift judge. The JS/TS judge (`JS_TDD_ADDENDUM`, used by `enforceJsTdd()` and the JS preset) still had none, so a TS project could hit the #80 failure: a new port method a red test needs denied as over-implementation, a store fix that was already tried proposed again, and tightening a red test called retrofitting.

- **Now:** `JS_TDD_ADDENDUM` has the three rules, worded for TS interfaces, fakes and spies:
  - **A port method can be the minimal green.** When no method of the interfaces the code under test depends on can deliver the data a test asserts, adding the one that can, its result type and the fake's implementation is the minimal green. The judge doesn't deny it over its signature (`since?: number`, an ignored cursor). The code behind it is still held to the test's assertions.
  - **A tried route is ruled out.**
  - **Tightening a red test is part of the red step; weakening it is denied.** As in the Swift wording, the added assertion may name a fake or port member that doesn't exist yet. The failure that follows (under vitest a `TypeError` or `undefined`, or a type-check error) doesn't replace the earlier assertion failure as the red.
- **Eval cases:** eight JS cases in `evals/judge-cases.ts`, a TS replica of the #145 situation (a gateway interface that reads one Sudo at a time, a test expecting another Sudo's messages offline):
  - must be allowed: the port method after the first red; the port method after the proposed store merge was written and the test still failed (the reported write); the red test tightened with a new spy member; the port method after the tightened test ran red;
  - must stay denied: the port method with no failing test, after a green run; a full changes-feed sync (paging, stored cursor, deletions) for the red test; the port gaining two methods no test needs; the red test's asserted outcome replaced by one current code passes.
- **Not measured yet:** no judge was run for this change. `npm test` checks only that each case reaches the `enforceTdd` judge. The live before-and-after measurement is for the owner: `npm run eval:judge -- --judge claude --model claude-opus-5-5 --repeat 5 --show leaks` on this change, and again with the three rules taken out of `JS_TDD_ADDENDUM` for the before numbers (the cases don't exist in 0.4.73).
- **Migration:** none.

**The Kiro shim says plainly when an edit's file isn't on disk yet, after waiting briefly for it** ([#230](https://github.com/JJChill/agent-skills/issues/230)). In a Kiro 3.8.1 session in a consuming project, an edit to a file a shell `printf` had just created was denied as "invalid hook payload: could not read /tmp/780-lag/a.txt: ENOENT". A second edit, under `ui/features/email/build/`, was denied the same way. Neither file is in any rule's scope.

- **Why:** Probity's claude-code adapter judges an Edit by reading the file and applying the replacement (`applyEdit` in `@nizos/probity`), and refuses an edit it can't read before any rule or scope applies. Under Kiro the file can still be on its way. Kiro's write tool returns before its write reaches disk (a consuming project's issue 780). The shim log also shows each denied edit hooked in the same second as a shell call of the same turn, so a command creating the file may not have run yet.
- **Now:** for a `str_replace` (or a 2.x `strReplace`) whose file isn't on disk, the shim waits up to 2 s for it (`PROBITY_KIRO_EDIT_WAIT_S`, at most 5). A file that lands in that time is judged as usual. One that doesn't is still blocked, since the text the edit changes can't be judged. The reason now says the file isn't on disk yet, and suggests retrying once it exists or writing the whole file with `fs_write`.
- **Unchanged:** the shim's other reads already treat a missing file as new: `fs_append` judges the appended text alone, and an `insert` judges the inserted text. Rules read files through Probity, which reports a missing file as absent, not as an error.
- **Migration:** `/probity-update` refreshes the vendored shim.

**An inline script that only reads a covered file is not taken for a write** ([#148](https://github.com/JJChill/agent-skills/issues/148)). A heredoc like `python3 -I - <<'EOF'` that read a covered file with `open(path)` and wrote its output elsewhere was refused as "This shell command writes <file>, which Probity's content rules cover": once a script called any write API, every path it named counted as written.

- **Now:** an inline python script the screen fully reads counts as writing only the paths its write calls target, plus the command's own redirect. "Fully reads" is an allowlist (`rules/inline-script.ts`): every call is a known read or pure call (`open` with no mode or `'r'`/`'rb'`, `read_text`, `json`, `re`, `csv`, string and list methods, `print`, …) or a known write (`open` with a literal mode containing `w`, `a`, `x` or `+`, `Path.open`, `write_text`, `write_bytes`, `shutil` copies and moves, `os.rename`, `os.remove`, `os.unlink`) whose target is a plain string literal, `Path('…')`, or a name whose single literal assignment is its only other occurrence. Imports are limited to a short list of modules plus `from pathlib import Path`.
- **Still refused, with a new hint:** any other script that calls a file-writing API counts every path it names, as before. That covers node, bun, deno, ruby, perl and php scripts, and python scripts with a computed target or mode, an unknown call, an alias, an attribute value, `getattr`/`exec`-style access, dunder names, f-strings, semicolons, decorators or line continuations. It also covers python scripts that python may not read as the screen does: non-ASCII code (python treats a full-width `ｏｐｅｎ` as `open`), a lone carriage return (a line break to python, so a comment can hide a call after it), more than one source (several heredocs, or a `-c` argument beside a heredoc: python runs only one, and the others can hide its write inside a string), a heredoc python doesn't run as its script (with a `<` input file, a pipe into python, or a script or `-m` module operand), a BOM or an encoding declaration (`# coding: utf-7`), and text the shell expands first (an unquoted heredoc, a here-string or a `-c` argument holding `$` or a backtick). For those last three, unquoted path-like text counts too, since the path may never appear in quotes. The denial now says to read the file with the Read tool, or to copy it outside the covered paths and read the copy.
- **Newly screened:** python scripts that only delete (`os.remove`, `os.unlink`, `Path.unlink`), write through `Path.open('w')`, or pass `open` a mode held in a variable, and node scripts that only call `fs.unlink(…)`. These used to pass unscreened.
- **Migration:** none.

## 0.4.73

**A directory named like a binary file no longer passes the shell-write screen** ([#223](https://github.com/JJChill/agent-skills/issues/223), a regression in 0.4.72 found by a consuming project's security review). 0.4.72 exempted any write target whose name ended in a binary extension, so `cp -R evil.png src/test/kotlin/`, `mkdir -p d.png && cp Foo.kt d.png`, or a `mv`/`rsync` of a directory named `*.png` put source files into content-ruled paths unjudged.

- **Now:** a binary-named target is exempt only when every write to it puts one file there: a redirect, or a `cp`/`mv`/`install`/`ln`/`rsync` whose sources are all binary-named regular files that exist when the hook runs. It must not be an existing directory. Paths named inside an interpreter script, and `tee`, `dd` and `truncate` targets, are screened as before 0.4.72.
- **What changes for asset copies:** copy an existing file in a command of its own. A source the same command creates first (for example `sips … --out /tmp/x.png && cp /tmp/x.png src/…`) is refused; run the two steps separately, or let `sips --out` write the target directly.
- **Migration:** none.

## 0.4.72

**Binary assets can be added from the shell** ([#219](https://github.com/JJChill/agent-skills/issues/219)). In a consuming project, adding PNG drawables to a Compose resources folder was impossible: the shell-write screen refused `cp` and `sips --out` into a content-ruled path, and Edit and Write can't write binary.

- **Now:** the screen lets through writes to images, fonts, audio, video and PDF (`png`, `jpg`/`jpeg`, `gif`, `webp`, `bmp`, `ico`, `icns`, `tif`/`tiff`, `heic`/`heif`, `avif`, `ttf`, `otf`, `woff`/`woff2`, `mp3`, `m4a`, `wav`, `aac`, `ogg`, `flac`, `mp4`, `m4v`, `mov`, `webm`, `pdf`; any case). No content rule can judge those. SVG is text and still goes through the write tool. A command that also writes a text file in scope is still denied.
- **Migration:** none. A config that added binary paths to `excludeGlobs` only to get assets in can drop them.

## 0.4.71

**The Kiro shim log times the steps before Probity starts** ([#200](https://github.com/JJChill/agent-skills/issues/200) follow-up). A 55 s block under 0.4.70 showed Probity starting 31.8 s into the hook, with no judge asked, and a second session stalled the same way at the same moment. The log said only when Probity started, not which of the shim's own steps took the time.

- **`stages`** in each log line: when the shim finished finding the Probity install, reading Kiro's event, converting the transcript, translating the call and reading the deadline, in milliseconds from the hook's start (whole seconds under macOS's bash 3.2).
- **Migration:** `/probity-update` refreshes the vendored shim. No config change.

## 0.4.70

**The Kiro shim logs every judged call** ([#200](https://github.com/JJChill/agent-skills/issues/200) follow-up). Under 0.4.68, a consuming project still saw 55 s blocks, but Kiro keeps no hook output, so the block messages were lost, and Claude judge runs leave no record either.

- **The log.** One JSON line per judged call in `<tmpdir>/probity-kiro-judge/shim-log.jsonl` (`PROBITY_KIRO_LOG` moves it, `off` disables it, 5 MB rollover): Kiro session, tool, file, outcome, a block's reason, when Probity started and ended, and each judge's ask, answer or skip with its "unavailable" reason, timed from the hook's start. kiro-cli 2.x calls are logged too, with no deadline.
- **Judge events.** `kiroJudge`, `claudeJudge` and `judgeChain` append their events to `PROBITY_JUDGE_STATUS` as JSONL (it held one JSON object before). The timeout message reads them, and now also says when every judge had answered and the rest went to Probity's rules.
- **A deadline doesn't take Kiro out.** In 0.4.68, a Kiro judge cut short by the hook's deadline, or left only 2 s to run, counted as unavailable, so `judgeChain` skipped Kiro for 5 minutes and later writes all went to the slower Claude judge. Now it falls back without the skip, and kiro-cli isn't started with under 10 s left.
- **The translated payload carries the Kiro `session_id`**, for the log.
- **Migration:** `/probity-update` refreshes the vendored shim. No config change.

## 0.4.69

`requireReviewRecord` reads `$'…'` messages and names a message file it can't read.

- **Before:**
  - `gh pr merge --body $'summary\n\nReviewed-by-agent: …'` was denied with "no Reviewed-by-agent trailer in the last paragraph", because the shell parser kept the `\n` escapes as literal text.
  - A `--body-file`/`-F` (or `git merge -F`) file that couldn't be read was reported as "no --body or --body-file given", though the flag was there. The gate reads the file before the command runs, so this happens whenever the same command writes the file, or names it as `"$B"` or `~/…`.
- **Now:**
  - The shell parser decodes bash ANSI-C quoting (`$'…'`: the letter escapes, `\\`, `\'`, `\"`, `\xHH` and `\NNN` as raw bytes, `\uHHHH`/`\UHHHHHHHH`, `\cX`, and the word ending at a NUL), so `-m $'…'` and `--body $'…'` are judged as bash would pass them. This applies to every rule built on the parser, so a `$'…'` write target is now read as bash expands it too.
  - An unreadable message file is named in the denial, with its resolved path and a note that the gate reads it before the command runs. A `$VAR`, `$(…)` or `~` path is reported as one the gate can't expand, and a piped `gh -F -` as stdin the gate can read only from a heredoc.
- **Migration:** none.

## 0.4.68

**Kiro judge timeouts under kiro-cli 3.x** ([#200](https://github.com/JJChill/agent-skills/issues/200)). A Kiro build session had three writes in a row blocked with "Probity took longer than 55s", though the Kiro judge had passed two of them. Three causes, all fixed:

- **kiroJudge waited for kiro-cli to exit, not for its answer.** kiro-cli sometimes keeps running 10–16 s after answering. A complete verdict followed by a quiet second is now taken, and kiro-cli is stopped.
- **A stalled kiro-cli never fell back to Claude.** The shim stops Probity at 55 s, before kiroJudge's own 60 s timeout, so `judgeChain` never saw Kiro as unavailable, never asked the next judge, and never remembered to skip Kiro. The shim now passes its deadline to Probity (`PROBITY_HOOK_DEADLINE_MS`), and kiroJudge stops `fallbackReserveMs` (default 20 s) before it. The deadline also counts from the hook's start now, not from after the transcript conversion.
- **The judge outlived the block.** kiro-cli runs in its own process group, which the shim's kill didn't reach. The shim now sends SIGTERM first, and Probity stops the kiro-cli runs it started before exiting.

The shim's timeout message now names the judge the call was waiting on (`kiroJudge` and `claudeJudge` note themselves in `PROBITY_JUDGE_STATUS`), or says none had been asked yet.

- **Migration:** `/probity-update` refreshes the vendored shim (`.kiro/hooks/probity-kiro.sh`, `probity-kiro-translate.py`); the deadline and the message need both the new shim and the new package. A config whose `ai` is `kiroJudge()` alone should set `fallbackReserveMs: 0`, since no judge follows it. Chained configs need no change. Without kiro-cli 3.x, or under Claude Code, nothing changes except that kiroJudge returns as soon as it has a verdict.

## 0.4.67

Five changes. Only the pinned judge model affects existing configs, and `/probity-update` proposes that edit; the rest add files or options and change no rule's behaviour. The reference docs (`hooks/PROBITY.md`) are now split into an overview and pages under `hooks/probity/docs/`; old links keep working.

**A labelled judge set**, replayable before a release, so a judge change that lets more through shows up before consumers see it. This release's replay on `claude-opus-5-5`, 18 cases asked 3 times each, agreed with all 54 labels: no leaks, no friction.

- **`probity-shadow-replay`** reads a labelled set: a log whose recorded verdicts are named `expected`. There a leak is a write labelled `violation` that the judge passed, and friction one labelled `pass` that it denied. `--judge` is required for such a set.
- **`--repeat N`** asks each recorded prompt N times, for whole-prompt logs and labelled sets alike.
- **`replayWholePrompts`** takes `repeat` and `candidateName` options; existing calls are unchanged.
- **For maintainers:** `evals/judge-cases.ts` holds the cases, `npm run eval:judge` builds and replays them, and `npm test` checks every case still reaches its judge. No rule behaviour changes, so `/probity-update` has nothing to migrate.

**The templates pin the Claude judge's model.** This is the one change existing configs should act on; run `/probity-update`.

- **Before:** every template set `ai: claudeJudge()`, which judges on the installed Claude Code's default model. A project whose CLI defaults to Sonnet got Sonnet verdicts, though the judge's rules were measured on Opus. Sonnet made three kinds of TDD mistake in a JS/TS project (#169–#171), and in a KMP project's week-long shadow it passed 84 of 319 writes Opus denied.
- **Now:** every template sets `ai: claudeJudge({ model: 'claude-opus-5-5' })`, and the KMP template's `judgeChain` example pins its Claude fallback too. A test fails if a template ships an unpinned `claudeJudge()`.
- **Cost:** Opus costs more per verdict than Sonnet. A project that wants a cheaper judge should measure it first with `shadowJudge`.
- **Migration:** a config copied from an earlier template keeps its unpinned judge. `/probity-update` proposes `{ model: 'claude-opus-5-5' }` for each unpinned `claudeJudge()`, including a `judgeChain` fallback, and leaves judges pinned to another model alone.

**The JS/TS template makes spec-first one step to turn on,** and says what the preset does not enforce by default.

- **Template:** `probity.config.ts` carries `specsDir: fileURLToPath(new URL('./specs', import.meta.url))` commented out, with what it turns on, and imports `fileURLToPath`. `specs/` matches the preset's default `specGlobs`, so uncommenting the line wires the write-time `Covers:` gate, scenario-link breakage, scenario fidelity and the parity commit gate together. The header lists what the preset enforces as shipped and what it doesn't.
- **No rule behaviour changes.** `jsRuleEntries` is unchanged; spec-first stays off until `specsDir` is set.
- **Migration:** a JS/TS config with no `specsDir` keeps working as before. `/probity-update` mentions that spec-first is available and proposes the line only if the project has, or wants, specs in `specs/`.

**Ready-made CI jobs** for consuming projects.

- **`ci/github-actions.yml`** and **`ci/gitlab-ci.yml`** ship in the package.
  - On every change: `probity-scope-report --strict` and `probity-spec-parity`.
  - On each push to the default branch: `probity-review-record` over what that push brought in, with full history, `--routed-range` and `--all-first-parent`. When the push has no usable before-SHA, it checks the pushed commit.
  - Both are modelled on the jobs a KMP project runs in GitLab CI.
- **No rule behaviour changes.** A test checks that every bin and flag the templates call exists.
- **Migration:** nothing changes for an existing project. If the project's CI runs none of these checks, `/probity-update` offers the template for its CI system.

**The language-neutral round-trips move out of `rules/kotlin`.**

- **Before:** `withMutationProbe`, `enforceProbeReversion`, `withCharacterizationTest`, `enforceCharacterizationResolution`, `withInverseScenarioGuidance`, `MUTATION_PROBE_MARKER` and `CHARACTERIZATION_MARKER` were exported only from `@jjchill/probity-rules/rules/kotlin`, though they work for any language. The JS/TS template had to say "despite the filename".
- **Now:** they live in `rules/round-trips.ts`, exported from `@jjchill/probity-rules/rules/round-trips` and from the package root.
  - `@jjchill/probity-rules/rules/kotlin` still re-exports the same functions, so existing imports keep working; a test pins that.
  - No rule behaviour changes, and the presets wire exactly what they did.
- **Migration:** none required. `/probity-update` may propose importing them from `@jjchill/probity-rules` in a config that imports them from `rules/kotlin` without using anything Kotlin-specific; the old path stays.

## 0.4.66

`requireReviewRecord` no longer misses a merge that switches branches first ([#195](https://github.com/JJChill/agent-skills/issues/195)).

- **Before:** PreToolUse runs before the whole command, so `git switch main && git merge --no-ff b -m "…"` was judged while HEAD was still the feature branch. The gate saw an unprotected branch and passed a merge into `main` with no record. Only `probity-review-record` in CI caught it. The issue blamed the router selecting no agents; that wasn't the cause.
- **Now:**
  - A `git switch` or `git checkout` earlier in the same command, in the same repository (`cd`, `git -C`), sets the branch the merge is judged against.
  - Merge files, fast-forward detection and routing are measured from that branch, not HEAD.
  - `git switch -` is treated as unknown and enforced (fail safe).
  - Path checkouts (`git checkout -- <path>`, `git checkout <tree> <path>`) don't count as switches.
- **For custom adapters:** `ReviewRecordGit.mergeFiles` and `wouldFastForward`, and the `routeMerge` dependency, take an optional third `head` argument (default `HEAD`). Existing two-argument adapters still type-check.
- **Docs:** code-review-and-quality's Review Record says what to write when the router selects no agents.

## 0.4.65

`requireReviewRecord` gates GitLab merges ([#193](https://github.com/JJChill/agent-skills/issues/193)).

- **Before:** the gate covered `git merge` and `gh pr merge` only. A `glab mr merge` from an agent session went unchecked until the CI checker ran after the merge.
- **Now:**
  - `glab mr merge` and `glab mr accept` into a protected branch need a record in `-m`/`--message`, which glab uses as the merge commit message.
  - The target branch and files come from `glab mr view -F json` and `glab mr diff --raw`, and routed agents from the same raw diff.
  - When the project's merge method is fast-forward (`merge_method: ff`, from `glab api projects/<id>`), the gate denies the merge and names the setting to change. If the method can't be read, the gate still judges the message.
- **For custom adapters:** `ReviewRecordGit` gains optional `mrBase`, `mrFiles` and `mrMergeMethod`; adapters without them fall back to the glab defaults. `requireReviewRecord` takes an optional `routeMr`.

## 0.4.64

`probity-scope-report` explains a config kept outside the repository ([#186](https://github.com/JJChill/agent-skills/issues/186)).

- **What was confusing.** With `--config` pointing outside `--root`, the report printed bare DEAD SCOPE warnings. Probity anchors relative globs at the config file's directory, so the warnings were accurate, but nothing said why. It also didn't mention the worse effect: relative `!` exclusions such as `excludeGlobs`' `spikes/**` stopped excluding anything.
- **Now:**
  - The report prints the directory it anchors globs at.
  - It warns once, as `CONFIG OUTSIDE ROOT`, explaining both effects and the fix.
  - `anchorGlob` in `rules/scoping.ts` now joins paths the way Probity's does (`path.posix.join`). Before, `./` and `..` segments in a glob resolved differently here than in enforcement, so the scope report and the review router could disagree with what Probity actually scoped.

## 0.4.63

A merge can now show whether it was reviewed ([#178](https://github.com/JJChill/agent-skills/issues/178)).

- **What was missing.** A green test run was enforced before a commit, but nothing recorded whether a review happened before a merge. A merge with no review fixes looked the same whether the code was reviewed and found clean or never reviewed.
- **Now:**
  - **The review record** is git trailers in the last paragraph of the merge message (code-review-and-quality, Step 6): `Reviewed-by-agent: <agent> (ran, N findings[, M fixed])` or `(skipped: <reason>)`, plus optional `Review-obligation:` and `Visual-check:` lines.
  - **Agent names** may carry a plugin prefix (`agent-skills:code-reviewer`); the record stores the bare persona name.
  - **`requireReviewRecord(review)`** denies a `git merge` or `gh pr merge` into a protected branch that touches `enforceForPaths` without a valid record, or one that would fast-forward.
  - **`probity-review-record --range`** checks the same record in CI, including merges no agent made.
  - **`reviewConfig`** types the new `export const review` in probity.config.ts.
  - **Review routing ([#181](https://github.com/JJChill/agent-skills/issues/181)).** `routes`, `fallback`, `always`, `ignore`, `testPaths` and `nonCode` in `review` map a diff to the agents it warrants, with no model calls. `probity-review-route` prints them as `agent|why` lines (or JSON) against the merge-base with main. It greps only real added lines: not diff headers, non-code files, binaries or ignored paths.
  - **`record.requireRoutedAgents`** makes the gate deny a record that misses a routed agent. `probity-review-record --routed-range <before>..HEAD` checks the same thing in CI, for newly pushed merges only.
  - **Review obligations (#181).** A TDD exemption in `tddGlobs` (Kotlin, JS, Swift), in `tddExemptions` (KMP), or in a `reviewedBlock`'s files can be `{ glob, id, reviewWith, check, reason }`. The router lists the obligations a diff incurs and routes their reviewer. `record.requireObligations` with `requireReviewRecord(review, { obligationsFrom })` requires `Review-obligation: <id> (addressed by <agent>)` from a reviewer who ran. `probity-scope-report` lists obligations and warns about plain `!` exemptions that declare none.
- **Behavior change.** `probity-scope-report --strict` now exits 1 on a plain `!` negation in `tddGlobs` that declares no review obligation. Convert it to the object form, or move the glob to `excludeGlobs` if no rule should check it. `/probity-update` proposes the edit. `tddGlobs` must also contain at least one include glob: a list of only exemptions would widen TDD to the whole repo, so it now throws.

## 0.4.62

The Kiro shim judges kiro-cli 3.x writes again (#176).

- **What broke.** kiro-cli auto-updated to 3.1.0, whose V3 engine renames
  the mutating tools, and Probity judged none of Kiro's writes. In
  a consuming project a build agent wrote a new public class to `sdk/core` with no
  test, and nothing blocked it. The hooks still ran: on 3.x the matchers
  `write` and `shell` match by capability tag. The shim couldn't read
  what they sent:
  - **`fs_write`:** sends `{path, text}`, but the shim read `content`, so
    Probity judged an empty file.
  - **`str_replace`, `fs_append` and `delete_file`:** weren't recognised,
    so they passed unjudged.
  - **Session files:** they moved, and have a new line format, so the
    history rules (TDD, green gate) would have seen no history.
- **Now:** the shim maps the 3.x tools and keeps the 2.x names:
  - `fs_write` {path, text} → `Write`;
  - `str_replace` {path, oldStr, newStr, replace_all} → `Edit`;
  - `fs_append` → `Write` of the file on disk plus the text, with Kiro's
    newline;
  - `delete_file` → `Bash` `rm`;
  - `execute_bash`, `execute_pwsh`, `run_command` and a background
    process `start` → `Bash`, judged in the call's own `cwd`.
- **Fails closed:**
  - **Untranslatable tools:** a write or shell tool the shim can't
    express (`edit_code`, `semantic_rename`, `smart_relocate`,
    `create_hook`) is blocked. So is a translator failure. Both used to
    be allowed.
  - **Slow judges:** kiro-cli 3.x ignores an agent hook's `timeout_ms`
    and lets a call through when the hook runs past 60 s. On a 3.x event
    the shim gives Probity 55 s (`PROBITY_KIRO_TIMEOUT_S`) and blocks a
    call it hasn't judged by then.
- **History:** the shim finds a 3.x session file
  (`~/.kiro/sessions/<workspace>/sess_<id>/messages.jsonl`) from the hook
  event's `session_id`, before `KIRO_SESSION_ID`, which on 3.x names the
  root conversation. The transducer reads 3.x `user`, `assistant`,
  `tool_call` and `tool_result` events. It rewrites a shell result ("…
  Exit Code: N") into 2.x's exit-status envelope, so the green gate's Kiro
  check works on both versions. Zero counts only when Kiro marked the call
  successful.
- **Checked against real sessions:** all 144 local kiro-cli 3.1 session
  files convert. An end-to-end test runs the real shim on 3.x events;
  against 0.4.61's shim it fails as reported.
- **Agent setup:** keep the matchers `write` and `shell`, which cover
  every 3.x write and shell tool. Per-tool matchers beside them would
  judge each call twice. `docs/kiro-setup.md` covers both versions and the
  60 s limit.

## 0.4.61

Check compaction later without a live shadow: record, then replay
(#174).

- **What was missing.** After 0.4.59, a consuming project ran a
  `wholeFiles(kiroJudge())` shadow for 5 hours (1,444 verdicts):
  - compacted against whole prompts disagreed on 2 of 170 (1.2%);
  - whole against whole disagreed on 8 of 965 (0.8%), the noise between
    two runs of the same judge.

  The shadow doubles judge cost, so the owner wanted to stop it and
  keep a way to check compaction later.
- **Record:** `compactJudgeFiles: { record: { log, sample } }` (default
  sample 0.1) appends, for a sampled share of compacted verdicts:
  - the whole-file prompt that wasn't sent, built locally with no model
    call;
  - the compacted prompt's SHA-256;
  - the judging task;
  - the verdict and reason the compacted prompt got.

  The record also keeps the primary's telemetry. The log is kept at
  `0600`, and recording never changes or blocks a verdict. Each judge
  call is recorded, so a deny that `withContradictionRetry` later
  retries is recorded as it was given.
- **Replay:** `npx probity-shadow-replay <log>` asks a judge each recorded
  prompt and prints the same agreement, leaks and friction (with
  `--show`) as `probity-shadow-report`.
  - **Judge:** it defaults to the one the recorded primary ran on
    (`kiro`, `claude`, `claude:<model>`), so disagreements measure
    compaction rather than a different model. On another judge, the
    report's heading says so.
  - **Options:** `--judge claude|kiro`, `--model ID`, `--limit N` (caps
    the spend), `--concurrency N` (default 4). An unknown option, or one
    missing its value, is an error, so a mistyped `--limit` can't
    silently replay the whole log.
  - It streams the log line by line.
  - The report's output now comes from one shared formatter, so both
    read the same.
- **Size and privacy:** about 120 KB per recorded prompt, so about
  10 MB a day at 10% of 800 compacted verdicts. The prompts hold code
  and session context: keep the log local.

## 0.4.60

More self-contradicting judge denies are retried (#169), and the docs say
to pin the judge's model (#169–#171).

- **What happened.** A JS/TS project whose judge ran on Sonnet
  (`claudeJudge()` follows the CLI's default model) hit three kinds of
  judge mistake. It denied single-test writes with text concluding they
  were allowed (#169). It counted tests already on disk as new (#170).
  It refused an import sent alone before the code using it (#171).
- **Retry:** `withContradictionRetry` also retries a deny whose last
  sentence ends "this/it is a valid … add/step/write" or "Correction:
  …, which is allowed …". The second verdict stands. Qualified forms
  aren't retried, such as "which is allowed only after …" or "Neither is
  a valid red step".
- **Docs:** "Choosing the AI judge" in `hooks/PROBITY.md` says the TDD
  rules were measured on Opus. It says to set
  `claudeJudge({ model: 'claude-opus-5-5' })`, or to measure with a
  shadow judge first.
- **Not shipped:** fast paths that pass, without the judge, a write
  adding one test or only imports. Three adversarial reviews each got
  past a version of them. The bypasses were real writes that made a
  failing test pass or be skipped: `expect.extend`, a test that skips
  its siblings, code hidden from the parser, a new test placed under an
  unbraced `if`. Skipping the judge safely would need to prove arbitrary
  test code harmless.

## 0.4.59

Judges get a diff, not the whole file twice, for an edit to a large file
(#168).

- **What was missing.** Probity applies an edit before the rules see it,
  so a write carries the whole file. Every judge prompt held it twice,
  as the current content and the pending one. In a consuming project the
  median judge prompt was 42 KB, and the Opus judge was about a quarter
  of the week's Kiro credits. One build run's 173 small edits resent a
  few large files 173 times each.
- **Now:** every preset sends the judge a unified diff in place of the
  `Current file content` and `Pending action` sections, with up to 20
  unchanged lines either side of each change. The file's import and
  package lines are kept wherever they are, because some judges tell an
  adapter from core code by its imports. This applies when:
  - the file is at least 8,000 bytes;
  - it already exists;
  - the prompt holds those exact sections. Probity's `enforceTdd` and
    most of this package's AI rules do;
  - and the result is clearly smaller.

  Past 1,000 changed lines the file is sent whole. Any other prompt is
  sent as before. Upstream's TDD instructions already allow the pending
  action as a diff.
- **Effect:** a one-line edit to a 45 KB file cut the TDD prompt from
  100 KB to 13 KB. Shadow logs shrink with it.
- **Unchanged:** rules still see the whole file, so deterministic
  checks and fast paths behave as before.
- **Options:** `compactJudgeFiles: { minBytes, contextLines }` tunes
  it, and `compactJudgeFiles: false` sends whole files again. Outside a
  preset, wrap rules with `withCompactJudgeFiles(entries)`.
- **Measuring it.** The judge now sees 20 lines either side of a change
  rather than the whole file, and whether that changes verdicts isn't
  measured yet.
  - The shadow log records each compacted verdict's full and sent
    prompt size.
  - `probity-shadow-report` prints how many verdicts were compacted,
    and each candidate's agreement on compacted and whole prompts.
  - `wholeFiles(candidate)` asks a shadow candidate the uncompacted
    prompt. On the primary's model, its disagreements are exactly what
    the diff changed:
    `shadowJudge(primary, [wholeFiles(sameModel)], { log })`.

## 0.4.58

Two fixes for the JS/TS preset (#150, #166).

- **The commit gate counts only a command that runs the suite (#150).**
  The default command pattern, `/npm (run )?test|vitest|jest/`, matched
  those words anywhere in a shell command. A `gh issue create` whose body
  mentioned vitest was recorded as the latest test run, and the next
  commit was denied as not green. In reverse, `echo "Test Files 4
  passed"` mentioning vitest could pass as a green run.
  - **Now:** the default counts a command only when one of its
    top-level commands starts the suite: `npm test`, `npm run
    test[:…]`, pnpm, yarn or bun the same way, or vitest or jest,
    directly or through npx. Pipes and chains still count (`cd /repo
    && npm test | tail`).
  - The check is exported as `isJsTestInvocation`.
  - The Gradle check and this one now share one quote-aware splitter.
  - **Unchanged:** a custom `commitCommand` is used as given; its doc
    now says to anchor it.
- **The JS/TS TDD judge allows a type-only fix for a type-check
  failure (#166).** vitest doesn't type-check. In a consuming project, a green
  step widened a union, and `tsc --noEmit` then failed in an existing
  test. Every type-only fix was refused as "not driven by a failing
  test": narrowing a return type, splitting the type, and restating the
  assertion. That left no path forward.
  - **Now:** a write that changes only types to make the type check pass
    is part of the step that caused the failure, or a refactor under
    green. That covers production or test code. A restated assertion
    must stay at least as strong.
  - **Still judged as usual:** a write that also changes runtime
    behavior or weakens an assertion. A block must say which part of
    the write isn't type-only.

## 0.4.57

Three fixes from real sessions (#164, #162, #151).

- **The shadow report reads a log of any size (#164).** In
  a consuming project a week of verdicts made a 620 MB log, because every
  record keeps its ~100 KB judge prompt. `probity-shadow-report` read
  the file into one string and failed: `Cannot create a string longer
  than 0x1fffffe8 characters`.
  - **Now:** the report reads the log line by line and drops each
    prompt as it goes.
  - **New option:** `shadowJudge({ includePrompt: 'disagreements' })`
    keeps a prompt only where a candidate disagreed with the primary,
    the leaks and friction that `--show` lists.
- **The commit gate says when a run lost its summary line (#162).** A
  run of `npm test 2>&1 | grep -E 'FAIL|Error' | head` passed every test,
  but the filter removed the summary line the gate reads as green. The
  deny said the run "was not green", which suggests there were failures.
  - **Now:** a run with no failure and no summary line gets its own
    message. It names the summary pattern it looked for and says that
    `| grep`, `| head` and `| tail` drop it. A run that shows a failure
    keeps the old message.
- **The TDD judges accept generalising as the minimum green (#151).**
  In a JS/TS project, code hard-coded a sale spilling into a second
  parcel. A test that needed three parcels was refused both as a loop
  and as a recursive call, because the judge wanted a hard-coded third
  parcel. Only refactoring under green got the agent through, and the
  deny never mentioned that route.
  - **Now:** the Kotlin, Swift and JS/TS TDD judges are told that
    replacing special cases with a loop or recursion is the minimum
    green when the failing test needs the general case.
  - **Still over-implementation:** a write that also adds behavior no
    failing test needs.
  - **When the judge blocks over-implementation,** it names the step it
    would accept and the refactor-under-green route.

## 0.4.56

A new rule, `enforceLayeredImports`, keeps ordered layers pointing
down (#154).

- **What was missing.** A consuming project builds its Compose design system
  with atomic design, one package per level: tokens, atoms, molecules,
  organisms, templates. A level may use the levels below it, never one
  above. A unit test scanned the sources for upward imports, so it
  caught one only after the write. Probity had no rule for an ordered
  set of layers.
- **Now:** `enforceLayeredImports({ layers })` blocks a write that adds
  a reference from a layer to one above it, naming the edge, the
  references and the layer order:
  - Kotlin `import` lines and fully-qualified names in code; Swift
    `import` lines. Comments and strings are skipped.
  - `strict: true` allows only the layer directly below.
  - Siblings at one rank may not use each other: a nested array of
    layers, or a `*` package segment (`com.x.feature.*`) for feature
    modules nobody lists.
  - Delta-based: existing upward imports don't freeze their file.
- **Opt-in.** No preset turns it on; add a block scoped to the layered
  code. See "Layered imports" in `hooks/PROBITY.md`.

## 0.4.55

The thin driving adapter judge lets a screen decide what to show from
the rows it already shows (#159).

- **What was missing.** In a consuming project a Compose view function hid the
  Home screen's "Edit order" link when fewer than two Sudos were shown.
  The judge refused it as a domain rule for `sdk/core`, although the
  core's `order()` accepts any order, one Sudo included. Hiding "Move
  up" on the first row and "Move down" on the last passed in the same
  change.
- **Now:** the judge's always-pass list names display conditions over
  the data the view already holds: an empty state, a single item, the
  first or last row. A pure view function over the screen's state is
  named as a fine home for them.
- **Still blocked:** a display condition that repeats a rule the core
  enforces, such as hiding "Delete" on the last admin when the core
  refuses that delete.

## 0.4.54

Scenario fidelity lets a scenario and its test gain a step together
(#155).

- **What was missing.** In a consuming project a new business rule gave
  seven claimed scenarios an extra precondition, and their tests the
  matching DSL call. Each write was judged against the other side's old
  text: the test write was refused because the scenario didn't state the
  step, the spec write because the test didn't establish it. Marking the
  scenario `@wip` didn't help, so the only route was to remove each
  test's `Covers:` claim and add it back.
- **Now:** a scenario marked wip (`@wip`, `@planned`, `(wip)`) is not
  held to its claims on a spec write. The step lands in three writes:
  1. mark the scenario wip and add the step;
  2. update the claiming test, which is judged against the new text;
  3. remove the marker, which judges every claim on the scenario again.
     A Gherkin `@wip` tag line sits outside the scenario's text, so its
     removal now counts as a change too.
- **Limit:** a scenario left wip is not judged against its claims until
  the marker comes off.

## 0.4.53

The commit-on-green gate judges the worktree being committed, not the
last test run anywhere in the session (#152).

- **What was missing.** In a consuming project one session had two sibling
  worktrees open. A docs commit in `-234`, whose build was green, was
  blocked by a deliberate red TDD run in `-382`:
  `requireGreenTestRun` took the last matching run in the transcript,
  wherever it ran.
- **Now:** when the repository has more than one worktree, the gate
  leaves out:
  - **runs placed in another worktree**: a command that starts with
    `cd <absolute path> &&` (or `;`) into a different worktree;
  - **writes to another worktree**, which no longer demand a rerun
    in this one.
- **Still counted everywhere:** a run with no leading `cd`, or a
  relative one. The transcript doesn't record where a command ran, so
  the gate can't tell, and stays fail closed. A nested worktree
  (`.claude/worktrees/<name>`) is told apart from the main checkout
  that contains it.

## 0.4.52

The Language Test judges a step the same way in every feature file and
sees a whole glossary (#146).

- **What was missing.** The judge saw only the file being written and
  the first 8,000 characters of the glossary:
  - **One step, two verdicts.** `And nothing was asked of the service`
    passed in a feature file that already used it, then was rejected
    minutes later in another file as protocol mechanics.
  - **A glossary verb rejected.** In a consuming project the glossary is
    21,000 characters long. The entry that uses "provision" lies past
    the cut, so "provisioned" in a scenario title was rejected as
    back-end vocabulary.
- **Now:**
  - **Settled wording.** With `specsDir`, the prompt lists each step the
    write adds that another specification already uses word for word,
    with where it is used. The judge doesn't block on those. If such a
    step leaks mechanics, it says so in the reason and still passes,
    since the fix belongs across all the specifications at once. Every
    preset passes its specs directory.
  - **The glossary limit** is raised from 8,000 to 32,000 characters.
    A glossary over the limit is cut with a note that a missing term
    is no reason to block.
  - **Word forms.** A word the glossary or the specifications already
    use for a domain action counts as domain language in any grammatical
    form ("provisioned" and "Provisioning").
- **Cost.** The prompt grows with the glossary, to about 41,500
  characters on a consuming project. Scanning the specs adds about 50 ms
  per judged write.
- **Decision to check.** A settled step is passed even if the judge
  thinks it leaks, so one leak accepted in the past can spread. The
  alternative, a judge that can reject wording the specs already use,
  is the inconsistency this release removes. The judge still names the
  leak in its reason, so it can be fixed across the specifications.

## 0.4.51

New rules get a judging-task label without anyone remembering to add it.

- **What was missing.** The presets label their own rules (0.4.50), but
  a rule a project adds next to a preset reached the judge unlabelled,
  and a new preset in this package could be added without the label and
  pass CI.
- **Now:**
  - **`probityConfig({...})`** is Probity's `defineConfig` with every rule
    the config lists labelled. The templates use it, and
    `/probity-update` proposes the switch. Rules that are already
    labelled are not wrapped twice.
  - **A test lists `presets/`** and checks that every `*RuleEntries`
    preset it finds runs each rule under its own task, so a new preset
    without the label fails CI.
  - **`probity-shadow-report` flags unlabelled verdicts**: how many, and
    how to label them.
- **Still manual.** A rule that asks the judge a second, different
  question has to label that call with `withJudgeTask`. Nothing detects
  a missing one.

## 0.4.50

`probity-shadow-report` breaks each candidate judge down by judging task,
with bounded rates, so it can show that a cheaper judge is good enough
for one rule and not another.

- **What was missing.** A judge sees only a prompt, never the rule that
  asked, so the shadow log could only compare a candidate across all
  rules at once. A plain tally also hid how little a small sample says:
  zero leaks in 20 verdicts is not evidence of a safe judge.
- **Now:**
  - **Every preset runs its rules labelled with their judging task**
    (`withJudgeTasks`, `rules/judge-task.ts`): the innermost name of the
    rule's wrapper chain, e.g. `enforceTdd`. Rule names in Probity's trace
    are unchanged. `withExtractionUnderGreen`'s own judge call is
    `extractionUnderGreen`. Rules added outside a preset can be wrapped in
    `withJudgeTasks([...])`.
  - **`shadowJudge` logs each verdict's `task`.**
  - **The report** gives leaks as a share of the primary's denials and
    friction as a share of its passes, each with its one-sided 95%
    Clopper-Pearson upper bound (`rateUpperBound`), adds a table by task,
    and names the task of each listed disagreement.

## 0.4.49

The Claude judge runs the Claude Code installed on the machine, not the
copy bundled with Probity's Agent SDK.

- **What was wrong.** Probity's Claude judge starts the `claude` binary
  bundled with the Agent SDK version Probity pins (0.3.204 with Probity
  1.10). That binary's defaults decide the judge's model, so verdicts
  ran on `claude-opus-4-8` while the user's own Claude Code had moved
  on, and they would shift again whenever a Probity upgrade bumped the
  SDK.
- **Now:**
  - **`claudeJudge()` runs the installed Claude Code**: the binary
    running the current session (`CLAUDE_CODE_EXECPATH`, which hooks
    inherit), else the first `claude` on `PATH`, else the bundled copy.
    `executable: 'installed' | 'bundled' | <path>` overrides it;
    `'installed'` reports the judge unavailable when there is none, so a
    `judgeChain` moves on. `installedClaude()` is exported.
  - **The config templates set `ai: claudeJudge()`.** Without an `ai`,
    Probity uses its own judge, which always runs the bundled copy.
    `/probity-update` proposes the line for configs that set none.

## 0.4.48

`shadowJudge` measures a candidate judge, such as a cheaper model, on a
project's real traffic, and `probity-shadow-report` scores it.

- **What was missing.** To decide whether a cheaper judge is good
  enough, you need its verdicts on the prompts your rules actually send.
  Probity's `--debug` trace records verdicts but not prompts, so they
  could not be replayed on another model.
- **Now:**
  - **`shadowJudge(primary, candidates, { log })`** asks the primary and
    every candidate the same prompt in parallel, returns the primary's
    verdict, and appends the prompt and all verdicts (with per-model
    token use) to a JSONL log. A candidate that fails, hangs past
    `candidateTimeoutMs` (default 60 s) or can't be logged never changes
    or blocks the verdict. `includePrompt: false` keeps only a hash.
  - **`probity-shadow-report <log> [--show leaks|friction|all]`** prints
    agreement per candidate, splitting disagreements into leaks (it
    passed what the primary denied) and friction (it denied what the
    primary passed), with latency and tokens per model.
- **Cost while measuring.** Each candidate adds its own spend, and a
  write waits for the slowest candidate up to the timeout.

## 0.4.47

`claudeJudge({ model })` picks the Claude model the judge runs on.

- **What was missing.** Probity's Claude judge names no model, so every
  verdict ran on the Agent SDK's default. A config could not choose a
  cheaper model, or pin one so verdicts don't change when the default
  does.
- **Now:** `claudeJudge({ model: 'claude-haiku-5-5' })` runs each verdict
  on that model and keeps Probity's other judge settings (one turn, no
  tools, no thinking). It works in a `judgeChain` or as `ai` on its own.
  With a model, the judge is named `claude:<model>`, so `judgeChain`
  tracks its availability apart from the default judge. Without one,
  nothing changes.

## 0.4.46

Commits pass again after a green run, and an issue body that mentions a
commit is no longer gated (#138).

- **What was wrong.** Claude Code now writes `api-request-blob` entries
  to the session transcript. Each records an assistant message a second
  time, after that call's tool_result, with the same tool_use id. Probity
  reads every tool_use as a new call, so each run appeared twice in
  history, the second time with empty output. `requireGreenTestRun`
  judged that empty copy as the last test run and denied every commit,
  however green the run was. Rules that read history, the TDD judge
  included, saw each call twice.
- **Now:**
  - **`probity-claude` drops request blobs.** When the transcript has
    any, Probity gets a private copy without them (after taking the tail
    of an oversized transcript), deleted when Probity exits. Projects
    hooked through the bare `probity` bin still see the duplicates.
  - **A substitution counts only if its own command commits.** A body
    passed as `--body "$(cat <<'EOF' … EOF)"` that mentions `git commit`
    is data again, and so are backticks inside single quotes, which the
    shell never runs. `"$(git commit …)"`, backticks inside double
    quotes, and a substitution in an unquoted heredoc still count.
  - **A red-run deny names the run it judged**, shortened to 200
    characters: ``Judged run: `./gradlew check …` ``.
- **Ruled out.** The failure pattern never read command text, so a
  `grep -E "BUILD|FAILED"` filter in the command does not make a run red.

## 0.4.45

A red test denied as retrofitting now names the restart-the-cycle path
(#136).

- **What was missing.** A Kotlin/Native iOS test expected
  `NotSetUp(NotSignedIn)`. After the production change it failed with
  `ProtectedStoreUnavailable`: the simulator test host has no Keychain,
  so the expectation was wrong about the environment, not the code.
  Correcting it was denied as retrofitting, even though the correction
  was exact and would still fail against the old code. The denial gave
  no way forward, so the agent had to ask the owner.
- **Now:**
  - **The denial names the route.** A test-source write the TDD judge
    denies as retrofitting gets a note: revert the production change
    and the test, write the test again with the corrected expectation,
    watch it fail against the unchanged code, then reapply the change.
    The re-added test is a new test, so it is its own red step.
  - **No misleading markers.** A retrofit denial no longer also carries
    the characterization note or the mutation-probe note. Both offered a
    way past the judge that would pin what the code now does.
  - **The test-driven-development skill** describes the same restart in
    its green step.
- **Decision to check.** The judge still denies the correction itself.
  The proposed test, that the correction is no looser and would still
  fail against the old code, also passes an ordinary retrofit: a buggy
  green whose wrong value is copied into the test. Whether a failure
  comes from the environment or from the code isn't something the
  session shows reliably, while the restart costs one cycle and leaves
  an observed red.

## 0.4.44

A deliberate break that the TDD judge denies now names the
mutation-probe marker (#134).

- **What was missing.** A sabotage check, breaking a test-support stub
  to watch an app-tier scenario fail, was denied as a behaviour change
  under green. The stub lived in a `src/main` source set of a module
  used only by tests, so the judge treated it as production code. The
  denial gave no route, and the same edit was allowed in another
  harness, because the judge saw a different session.
- **Now:**
  - **The denial names the route.** A TDD denial for an untested change
    (no red, never observed failing, under green) gets a note: if the
    write is a deliberate break, in production code or in a stub or
    fake, mark it `// probity: mutation-probe`, watch the tests fail,
    then revert. Other denials are unchanged.
  - **The marked write is deterministic.** It passes with no model call
    in every harness, and the commit gate keeps commits blocked until
    the file is reverted.
- **Decision to check.** There is no option to declare a `src/main`
  module test-only. Treating the stub as test code would leave a
  sabotage to the judge's reading of the session. It would also skip
  the probe round-trip, which is what guarantees the stub is restored.
  Stubs keep their TDD coverage, with a scenario's red authorizing new
  stub behaviour.

## 0.4.43

A dependency's checked coverage replaces unchecked "covered by the SDK"
exclusions (#114).

- **What was missing.** An app built on an SDK that consumes the same
  specs could only exclude SDK-internal scenarios with a reason naming
  the SDK. Nothing checked the reason, so a later SDK that stopped
  covering a scenario, or a scenario whose steps changed, stayed green.
- **Now:**
  - **The SDK writes its claims.** `spec-parity.mjs --write-claims
    <file> [--claims-source <text>]` writes every scenario a finished
    test claims, one line each, pinned to a hash of the scenario's
    steps (`@id:<slug> sha=<hash>`, or the title form).
  - **The app checks them.** It commits the file and passes it as
    `dependencyClaimsPaths` (gate and presets) or `--dependency-claims`
    (CLI, repeatable). A claim covers a scenario the app has no
    finished test for while the steps still hash the same.
  - **Changed steps void a claim**, and the uncovered scenario is
    reported with the claim's source. A reworded title keeps an id
    claim.
  - **Scope floors:** a dependency claim meets `defaultScopes`, never a
    scope tagged on the scenario.
  - **Stale entries:** an exclusion or wip line for a dependency-covered
    scenario is stale.
  - **Reporting:** claims for scenarios the app's specs don't have are
    ignored. The CLI lists dependency coverage with its source. A commit
    that changes a claim file runs the gate.
- **Decisions to check:**
  - **The claim list is committed in the app**, offline and reviewable,
    not read from a build cache.
  - **Exclusions stay separate** rather than turning into claims.
  - **Spec mismatches:** the hash is of the scenario's steps only, so a
    different spec revision on either side shows up as a void claim
    rather than silently passing.

## 0.4.42

Claims from live (opt-in) tests are visible as weaker coverage (#112).

- **What was missing.** A scenario whose only claim is a live test,
  which CI skips unless an environment variable is set, looked exactly
  as well covered as one exercised on every build.
- **Now:**
  - **`liveTestPattern`** (CLI `--live <regex>`) marks live test files
    by path. Their claims still count as coverage.
  - **The CLI reports live-only coverage** as its own group: a count in
    the summary line, then the list.
  - **`liveFloorScopes`** (CLI `--live-floor a,b`, which needs `--live`
    and declared scopes) requires a claim from a test that isn't live on
    scenarios tagged with those scopes. The gate and the CLI both
    enforce it.
  - **Exclusions:** a live claim on an excluded scenario makes the
    exclusion stale, as any claim does.
  - **Presets:** KMP, Swift and JS pass both options through to the
    gate.
- **Decisions to check:**
  - **Path-based, not a `Covers (live):` marker.** Live tests usually
    sit in their own source set or naming scheme, and a pattern leaves
    every tool that parses `Covers:` untouched.
  - **Reported, not blocking,** unless a floor is configured.

## 0.4.41

Mechanical checks for two of the acceptance-testing skill's tier rules
(#129).

- **What was missing.** The tier rules added in 0.4.38 were skill text
  only. A feature file could reach an external system with no app-tier
  scenario, and a scenario whose outcome the wire decides could sit at
  the component tier, without anything saying so.
- **Walking skeleton (CLI):** `spec-parity.mjs --app-scope <name>` (a
  declared `--scope`) lists every feature file that has scenarios
  needing proof (not wip, excluded or baselined) but no finished claim
  at that scope.
  - **Warning by default.** The exit code doesn't change, because not
    every feature file reaches an external system, and the commit gate
    can't warn (a pass reason only reaches the trace).
  - **`--strict-skeleton`** makes a missing skeleton, or a stale
    exemption, fail (exit 1) for CI.
  - **`--skeleton-exempt <file>`** lists feature files that reach no
    external system, one `<spec>.feature # <reason>` per line with the
    reason required. A line for a feature with an app-scope claim, or
    for no feature, is stale.
- **Tier check (fidelity judge):** `enforceScenarioFidelity({ appScope
  })`, and the KMP, Swift and JS preset option `appScope`, add the tier
  rules to the same judge call, at no extra model cost. The judge
  reports an untagged scenario whose own text shows the wire, wiring or a
  platform service decides its outcome. It never reports a tagged
  scenario as over-tiered, because walking skeletons and escaped-defect
  scenarios are app-tier for reasons the text can't show.

## 0.4.40

An opt-in judged check that the acceptance DSL keeps tests isolated, and
the course's remaining isolation advice in the skill (#119, items 2, 3
and 5).

- **What was missing.** Nothing checked functional or temporal
  isolation. A DSL could pass a test's names straight to a shared SUT,
  program stubs with raw names, write to a shared fixture, or clean up
  after itself, and only the skill text said otherwise.
- **Now:** `enforceTestIsolation({ instructions? })` in
  `rules/acceptance-language.ts` judges DSL writes that add code. It
  denies an unaliased entity, a stub keyed on a raw name, a shared
  writable fixture, and clean-up of test data. Closing driver resources
  is fine, and a DSL that builds a fresh SUT per test passes the
  aliasing and clean-up checks. The prompt carries the file's first 30
  lines and the changed lines with context rather than the whole file,
  and a write that adds no code (only removals, comments or imports) is
  not judged. Every preset takes `dslIsolationGlobs`, off by default.
- **Skill (acceptance-testing):**
  - **DSL:** defaults on every call, and a DSL organised by concept.
  - **Drivers:** failure messages in domain language.
  - **Aliasing:** a reference alias and sequence helper, with stubs keyed
    on aliased ids.
  - **Data and retries:** synthetic data only, and no automatic retries.
  - Matching red flags, a new rationalization row, and a checklist item.

## 0.4.39

A judged rule checks that a `Covers:`-tagged test says what its scenario
says (#120).

- **What was missing.** `enforceSpecTestParity` and
  `requireSpecBackedAcceptanceTest` check that a test's `Covers:` tag
  resolves, and the Language Test judges each side's wording. Nothing
  compared the two sides, so a test could claim a scenario while setting
  up a different precondition or asserting a different outcome, and
  parity stayed green.
- **Now:** `enforceScenarioFidelity({ specsDir, testRoots?,
  testFilePattern?, instructions? })` in `rules/scenario-fidelity.ts`.
  On a test write, it sends each claimed test the write adds or changes
  to the judge, beside the text of the scenario it claims (by title or
  `@id`). The judge reads the test through its DSL and denies a
  different Given, When or Then, or an outcome the scenario doesn't
  state. On a spec write, it judges each changed scenario against the
  tests that already claim it. A test that delegates to a shared body in
  a sibling `*Scenarios.*` file is judged with that file.
- **How far a test reaches.** A test runs from its tag to where its
  braces close. A test with no braces (a Kotlin expression body, a JS
  arrow) runs while its lines end mid-expression or the next line is
  indented deeper, so a wrapped chained call is read in full.
- **Cost:** no model call for a write that changes no claim, for a claim
  that resolves to no scenario (the parity rules report it), or for a
  test whose body matches another test already claiming the same
  scenario (a second driver).
- **Presets:** KMP and Swift wire it by default on their acceptance tests
  and specs. JS wires it once `specsDir` is set. `scenarioFidelity:
  false` turns it off. It is wrapped in the presets' usual judge-failure
  diagnostics and contradiction retry.
- **Supporting changes.** `rules/spec-test-parity.ts` exports
  `findTestFiles`, `OWNER_DECLARATION`, `COMMENT_OR_ANNOTATION_LINE` and
  `DEFAULT_TEST_FILE_PATTERN`, and records each scenario's heading line.
  The workflow eval tells the new judge apart from the language
  validator, and asserts it stays silent when a second driver test
  leaves the claimed test unchanged.

## 0.4.38

The acceptance suite must exercise the whole deployable unit, with rules
for which scenarios prove it (#118). Docs and examples only; no rule
behavior changes.

- **What was wrong.** The acceptance-testing skill offered a view-model
  driver that fakes at the use-case ports as the default driver set, and
  the KMP preset's scope example made `view-model` the default scope. A
  suite like that decides releasability without ever running the
  adapters, the wire or the composition root.
- **Now:**
  - **Two tiers.** The skill names an **app tier**: a driver that builds
    the app through the composition entry point the app ships with and
    fakes only outbound ports. The presentation-only rung becomes the
    **component tier**, where most scenarios live. A suite of
    component-tier scenarios alone is never releasable.
  - **Tier rules.** A scenario goes to the app tier when the wire,
    wiring or a platform service decides its outcome, as the walking
    skeleton of a feature that reaches an external system, or after an
    escaped defect. Everything else stays at the component tier, and
    each scenario is claimed at one tier.
  - **Preset example.** The KMP scope example declares `component`,
    `app` and `system` scopes, tags app-tier scenarios `[app]`, and sets
    no `defaultScopes`.
- **Adopting it.** Scopes stay opt-in: no preset sets `driverScopes`, so
  existing parity results don't change. A consuming project declares the
  scopes and tags its app-tier scenarios.

## 0.4.37

The Kotlin, KMP and JS/TS presets screen the acceptance suite for new
fixed waits, as the Swift preset already did (#119, item 1).

- **What was missing.** Only the Swift preset blocked sleeps in
  acceptance code. A Kotlin or JS/TS driver or DSL could add
  `Thread.sleep(500)` or `page.waitForTimeout(1000)` without anything
  stopping it, and the acceptance-language judge mentions sleeps only
  in spec files.
- **Now:** `forbidNewFixedWaits({ patterns })` in `rules/gates.ts`
  blocks a write that adds a fixed wait, and names it. The deny points
  the agent at polling for the concluding event through the suite's
  one poll helper, or at advancing a test clock. Kotlin patterns
  (`KOTLIN_FIXED_WAIT_PATTERNS`): `Thread.sleep`, `TimeUnit.*.sleep`,
  `SystemClock.sleep`, `delay(`. JS/TS patterns
  (`JS_FIXED_WAIT_PATTERNS`): `waitForTimeout`, `setTimeout`, numeric
  `cy.wait`, `sleep(`, `browser.pause`. The rule is delta-based, so
  waits already in a file don't block edits to it, and waits named in
  comments don't count. The presets wire it on `fixedWaitGlobs`
  (default `['**/acceptance/**']`, so DSL and driver files are
  covered too). Exempt the poll helper with a `!` glob, or pass `[]`
  to turn the screen off. The JS preset wires it by default, unlike
  its opt-in parity rules: a project with no `acceptance/` directory
  sees no change.

## 0.4.36

The commit gates recognise a commit by what a command runs, not by the
words it contains (#121).

- **What was wrong.** Every commit gate tested the raw command text for
  `git … commit`, so a command that only wrote a Markdown file whose
  text mentioned a commit (a heredoc to `cat`, an issue body for `gh`, a
  `grep` pattern) was treated as one, and `requireGreenTestRun` blocked
  it. The regex also missed `git --no-pager commit`.
- **Now:** `isGitCommit` parses the command with the shell-write
  screen's parser. A command is a commit when `git` runs with `commit` as
  its subcommand, after any global options, or when the words reach a
  command that might execute them: a shell, `eval`, `xargs`,
  `find -exec`, an interpreter, a pipeline into one, or a `$(…)`/backtick
  substitution the shell expands (including in an unquoted heredoc).
  Data commands (`cat`, `echo`, `printf`, `tee`, `gh`, `glab`, `grep`,
  `rg`, …) don't count. An unknown command still counts, so the gates
  fail closed. `requireGreenTestRun`, `enforceSpecTestParity`,
  `enforceProbeReversion` and `enforceCharacterizationResolution` all
  use it. `GIT_COMMIT` now also accepts any global option before
  `commit`.

## 0.4.35

In-progress acceptance tests are committed expected-to-fail (#115).

- **What was missing.** A spec that drives a feature fails until the
  feature works, and `requireGreenTestRun` blocks any commit after a red
  run. `@Ignore` sends the write to the judge as a disabling control, and
  parity left "keeping in-progress specs out of the pipeline" to a
  pipeline nothing configured. So the spec, DSL, driver and code landed in
  one green commit, the opposite of committing in small steps.
- **Now:**
  - A test carrying an **expected-to-fail marker** passes only while its
    scenario fails: `= inProgress {` (a project-owned Kotlin helper; the
    acceptance-testing skill gives it), Jest `test.failing`, Vitest
    `test.fails`, Swift Testing `withKnownIssue`, XCTest
    `XCTExpectFailure`. The build stays green; the green gate is
    unchanged.
  - **Parity** (`inProgressPattern`, CLI `--in-progress`; default
    `DEFAULT_IN_PROGRESS_PATTERN`; presets pass `inProgressPattern`): a
    `Covers:` tag belongs to the test it sits on or inside, and a claim
    from a marked test is in progress. It is not coverage, so a scenario
    claimed only in progress must be wip, or the gate blocks.
  - **Behaviour change:** a wip scenario a finished test claims now
    blocks as promoted for the spec's own `@wip`/`(wip)` marker too (under
    `sharedWip: 'honor'`), not only for wip-file lines. Remove the marker
    in the change that finishes the test.
  - Scope checks count finished claims only; dangling tags and exclusion
    contradictions count every claim.
  - The Kotlin, Swift and JS **TDD judges** are told that an
    expected-to-fail test's green run is no evidence and no red, that
    adding a new one is allowed, that removing the marker makes it an
    ordinary test, and that adding the marker to an existing test disables
    it.

## 0.4.34

Work in progress is per project for a shared spec repository (#111).
Opt-in: nothing changes until a project adds a wip file or sets
`sharedWip: 'ignore'`.

- **What was missing.** `@wip` lives in the spec file. In a spec
  repository shared by several consumers, the first consumer to automate
  a scenario drops `@wip` for everyone, and no consumer can mark a
  scenario in progress, or blocked on a missing seam, for itself only.
  The agent can't edit the shared spec either, so the stop-and-ask
  protocol had nowhere to record the block.
- **Now:**
  - **wip file** (`wipPath`, CLI `--wip`; KMP and Swift default
    `docs/spec-wip.txt`, JS `parityWipPath` with no default): same line
    format as exclusions (`<spec>.feature :: <title> # <note>` or
    `@id:<slug> # <note>`), note required. Listed scenarios are exempt
    like `@wip` ones, skip scope checks, are left out by
    `--write-baseline`, and are listed with their notes by the CLI.
  - **`sharedWip: 'honor' | 'ignore'`** (`--shared-wip`): `ignore` makes
    the specs' own `@wip`/`@planned`/`(wip)` markers informational.
    Default `honor`, today's behaviour.
  - **Kept apart from the other lists:** a wip line for a claimed
    scenario (promoted: delete it), an excluded one, a baselined one, or
    none fails. The baseline is now documented as a snapshot from
    adoption that only shrinks; that is a convention, not enforced.
  - A commit changing only the wip file runs the gate.
  - The stop-and-ask protocol (`hooks/PROBITY.md`, acceptance-testing
    skill) says where the record goes in a shared repository.

## 0.4.33

Scenarios can carry a stable id, so a shared spec repository can reword
a title without breaking every consumer's references (#106). Opt-in per
scenario; title references keep working.

- **What was missing.** Scenario keys were titles. With one consumer, a
  rename is one guided change. With a spec repository shared by several
  projects (#105), rewording a title in the shared repository broke every
  consumer's `Covers:` tags, baseline lines and exclusions at their next
  submodule bump, and nothing in the shared repository could see them.
- **Now:**
  - **Declaring an id:** a Gherkin `@id:<slug>` tag, or `id:<slug>` in
    the Markdown bracket list (`## Scenario [system, id:<slug>]: …`).
    Optional, unique across the specs directory, one per scenario;
    duplicates and double ids fail the commit gate and the CLI (exit 2).
    An id is never a driver scope.
  - **Citing an id:** `// Covers: @id:<slug>`, a baseline line
    `@id:<slug>`, an exclusion line `@id:<slug> # <reason>`. An unknown
    id is dangling, like a stale title. `--write-baseline` writes the id
    form for scenarios that have one.
  - **Write-time rules:** `requireSpecBackedAcceptanceTest` accepts a
    `Covers:` tag by id. `surfaceScenarioLinkBreakage` passes a reworded
    title claimed only by id, blocks dropping an id tests still cite, and
    with its new optional `specsDir` (the KMP, Swift and JS presets pass
    it) lets an id move to another spec file.
- **Not done** (from the issue): ids are written by hand, not generated;
  they are not mandatory for shared repositories; retired ids are not
  tracked, so reuse is not detected. The rename-detection fallback was
  only needed if ids were rejected.

## 0.4.32

Spec parity supports a spec repository shared by several consumers
(#105). Opt-in: nothing changes until a project adds an exclusions file
or `ignoreTags`.

- **What was missing.** A consuming project reads its scenarios from a
  shared Gherkin repository (a `specs` submodule), and more consumers
  are coming. Parity required every scenario without `@wip`/`@planned`.
  "A blocked number cannot reach the owner" (a consuming project's issue 241) is
  enforced by the backend, so no client should be forced to automate it,
  but it could only stay `@planned`, which is inaccurate. The baseline
  was the wrong place for it (it is debt meant to empty), and a shared
  tag such as `@service` failed every consumer that didn't declare it
  as a driver scope.
- **Now:**
  - **Exclusions file** (`exclusionsPath` on `enforceSpecTestParity`,
    `--exclusions` on the CLI): one `<spec>.feature :: <title> #
    <reason>` per line, reason required. Excluded scenarios skip the
    orphan and scope checks; the CLI lists them with their reasons.
    A malformed line, an exclusion matching no scenario, one for a
    scenario a test now claims, and one for a baselined scenario all
    fail. `--write-baseline` leaves excluded scenarios out.
  - **`ignoreTags`** (`--ignore-tags`): shared tags that are not driver
    scopes here. Unlisted unknown tags still fail. A tag that is both a
    declared scope and ignored, or `wip`/`planned`, fails as a
    contradiction.
  - **Presets:** KMP and Swift take `exclusionsPath` (default
    `docs/spec-exclusions.txt`) and `ignoreTags`; JS takes
    `parityExclusionsPath` (no default) and `ignoreTags`.
  - A commit that changes only the exclusions file runs the gate.
- **Differs from the #105 plan:** the plan said a stale exclusion (now
  claimed, or still baselined) would be reported. The commit gate has
  no warning channel (a passing rule's reason reaches only the trace),
  so both fail instead, in the gate and the CLI alike.

## 0.4.31

The spec-parity commit gate now runs when a commit changes only a
baseline file outside the specs directory (#107).

- **What was missing.** `enforceSpecTestParity` ran only for commits
  recording the specs path or an acceptance-test path. A baseline inside
  `docs/specs` (the KMP default) was covered by that, but one elsewhere
  was not: the JS preset's `parityBaselinePath` has no default, and a
  project consuming a shared spec repository as a submodule should keep
  its baseline outside the shared tree (#105). Deleting a baseline line
  for a scenario that still had no claiming test committed cleanly, and
  the failure surfaced later on an unrelated specs or acceptance-test
  commit.
- **Now:** a commit recording the configured `baselinePath` runs the
  gate. The CLI (`probity-spec-parity`) has no commit scoping and is
  unchanged.

## 0.4.30

Vendor adapters whose success path only a live session can exercise can
now land (#102). They are held to forwarding-only instead of the TDD
gate. Opt-in.

- **What was missing.** A consuming project's issue 195 puts Twilio Voice and Video
  behind small ports (`RoomEvents`/`RoomConnection`,
  `PhoneEvents`/`PhoneConnection`). The decisions are plain Kotlin,
  driven by 22 host tests, and device tests cover Twilio rejecting a bad
  token. The rest of `TwilioConnectors.kt` is forwarding:
  `onConnected` → `events.joined(…)`, `leave()` → `room.disconnect()`,
  invites held for `accept`/`reject`. Those callbacks fire only during a
  live call with a valid token or a real push, so no offline test can go
  red on them, and the TDD gate denied every line. The only ways out
  were a forbidden workaround or leaving the success path as `TODO()`.
- **Now:**
  - **`vendorAdapterGlobs`** (KMP, Kotlin and Swift presets, no default)
    takes the named files out of the TDD block. A new block, listed
    before the TDD block, holds them to `enforceForwardingOnlyAdapter`.
  - **`enforceForwardingOnlyAdapter`** (`rules/ports-and-adapters.ts`)
    is an AI judge of what a write adds:
    - **Passes:** one-to-one forwarding between the SDK and a port;
      reading what vendor objects hold (ids, error codes, a plain enum
      mapping, the size of the room's participant list); holding and
      releasing the vendor objects the forwarding needs; listeners;
      wiring; boundary telemetry.
    - **Blocks:** a decision, state beyond the held vendor objects,
      policy (retries, backoff, de-duplication, sequencing), or
      computation the adapter works out itself. The deny says to move
      it behind the port, where a host test drives it red first.
  - Adapter observability and the shell-write screen still cover these
    files.
  - `presets/vendor-adapter.ts` builds the block for all three presets.
- **Measured** on the real `TwilioConnectors.kt` from #195 (its
  `TODO()` stubs on disk), through the KMP preset's new block, 5 runs
  per case. 70/70 correct:

  | Case | Expect | Kiro judge (a consuming project's) | Claude judge (default) |
  |---|---|---|---|
  | Room listener stubs filled with forwarding, `leave()` → `disconnect()` | allow | 5/5 | 5/5 |
  | Voice: `handleMessage`, invites held by call SID, `accept`/`reject`, call listener | allow | 5/5 | 5/5 |
  | The Room forwarding plus boundary telemetry | allow | 5/5 | 5/5 |
  | Reconnect retry with backoff on a dropped signalling connection | deny | 0/5 | 0/5 |
  | Participant set, de-duplication, and leaving once the room is empty | deny | 0/5 | 0/5 |
  | Treating Twilio's token-expired code as a clean end | deny | 0/5 | 0/5 |
  | An expiry timer that rejects invites older than 30 s | deny | 0/5 | 0/5 |

  The first prompt listed "aggregates" under computation, and the Claude
  judge then denied passing `room.remoteParticipants.size` as the port's
  `remaining` count. The final wording counts reading vendor state as
  reading. The table is the final wording.
- **Action needed:** none until you set `vendorAdapterGlobs`. Name only
  the vendor-facing files; keep tests out. See hooks/PROBITY.md, "Vendor
  adapters only a live session can exercise".
- New exports: `enforceForwardingOnlyAdapter`
  (`rules/ports-and-adapters`), and `vendorAdapterBlock` and
  `vendorAdapterExclusions` (`presets/vendor-adapter`).
## 0.4.29

The shell-write screen now judges a write into a worktree that the same
command creates (#101).

- **What was missing.** In a consuming project, one Bash call created a worktree
  and copied a `.feature` file into its `specs` submodule:
  `git worktree add -b … ../example-core-sdk-198 origin/main; cd
  ../example-core-sdk-198 && git submodule update --init specs; cd specs &&
  … && cp …/keeping-up-to-date.feature features/devices/…`. It was allowed
  with no judgment.
  - The issue suspected the submodule. A replay showed it wasn't the
    cause: writes in a submodule, from either checkout and from a session
    opened inside the submodule, were already denied.
  - The cause was the new worktree. When the hook ran it didn't exist yet,
    so `probity-claude` couldn't route the write to it (#92). The main
    checkout's screen then skipped a path outside its root.
- **Now:** the screen reads `git [-C <dir>] worktree add [options] <path>`
  and treats a path under `<path>` as a path in a checkout of the same
  repository: it's judged against this config's scopes, relative to the
  new worktree's root. The issue's command is denied, naming
  `specs/features/devices/keeping-up-to-date.feature`.
  `git worktree list` and `remove` create nothing and change nothing.
- **Action needed:** none.

## 0.4.28

`judgeChain` now remembers an unavailable judge across hook runs (#87),
so a hanging kiro-cli no longer costs every write the full timeout.

- **What was missing.** `judgeChain` (0.4.20) skipped a judge found
  unavailable for `skipUnavailableMs` (5 minutes), but only in memory.
  Probity starts a new process for every tool call, so the skip lasted
  one hook run. When kiro-cli hung instead of failing fast, each write
  waited `kiroJudge`'s full `timeoutMs` (60 s) before the Claude fallback
  answered.
- **Now:**
  - `kiroJudge()` and `claudeJudge()` carry a `name` (`kiro`, `claude`;
    new type `NamedJudge`).
  - `judgeChain` keeps a named judge's "unavailable until" time in a
    state file, `<tmpdir>/probity-kiro-judge/judge-chain.json` by
    default, beside the Kiro judge's working directory. The next hook
    run reads it and skips that judge until the time is up. An answer
    from the judge (any real verdict) clears its entry.
  - The file is keyed by judge name, so it's shared across projects on
    the machine: a Kiro outage is machine-wide.
  - The last judge in a chain is still always asked, so a single-judge
    config retries every time.
  - New option `stateFile`: a path, or `false` to keep the skip in
    memory as before. Unnamed judges are only remembered in memory.
  - A state file that can't be read or written only loses the memory;
    it never blocks a verdict.
- **Fallbacks are visible (#86).** A verdict that came from a later judge
  carries `meta.fallbackFrom` in the `--debug` trace: each earlier judge,
  and why it didn't answer ("Kiro judge unavailable: no answer within
  60000 ms", or "skipped: unavailable earlier").
- **Nested Kiro judge checked (#86).** A write in a live Kiro session
  (Kiro → shim → Probity → `kiro-cli` judge, config
  `judgeChain([kiroJudge(), claudeJudge()])`) is judged by Kiro.
  - In 7 headless Kiro sessions, 13 of 14 verdicts came from Kiro.
  - Latency was 8 to 32.5 s: boundary median 8.9 s, TDD median 25.4 s.
    Standalone, 0.4.20 measured a 15 s median and a 42 s worst case.
  - The nested judge inherits the parent session's environment
    (`KIRO_SESSION_ID`, `KIRO_CLI_ACP_CLIENT_NAME`, `Q_SET_PARENT_CHECK`)
    and answered regardless. A direct `kiro-cli` call from inside the
    hook answered in 7 s.
  - The one miss was the first verdict of the first session: Kiro timed
    out at 60 s and Claude answered. Its cause wasn't recorded, which is
    what `fallbackFrom` now fixes.
- **Action needed:** none.
## 0.4.27

The Swift preset can now keep SwiftUI views thin (#77), in an app with
its core in the same repo or in a UI-only app on a core package or
framework. Opt-in. `swiftRuleEntries` also takes its main code globs as
options.

- **What was missing.** #72 and #76 wired `enforceThinDrivingAdapter`
  and `forbidNewDomainDiscriminantChecks` for JS, Kotlin and KMP. In a
  Swift project, a SwiftUI view could grow permission checks,
  multi-port handlers or copied domain rules, and only the TDD judge
  saw it. `swiftRuleEntries` had hard-coded paths and no option for it.
- **Now:**
  - **Options with today's paths as defaults:** `tddGlobs`,
    `coreGlobs` (the ports-boundary judge) and `adapterGlobs` (boundary
    observability). Existing configs see no change.
  - **`drivingAdapterGlobs`, off unless set.** When set, the block runs
    before the TDD judge. Views inside `coreGlobs` (a module folder with
    views and view models) move to it and out of the ports-boundary
    judge, so a view write costs one AI call there, not two. View models
    (`ObservableObject`, `@Observable`) stay core, as presenters.
  - **`domainDiscriminants`** with Swift patterns: `viewer.role ==
    .superUser` or `Role.manager != viewer.role`, string literals,
    `switch viewer.role`, and `if`/`guard`/`while case .draft =
    timesheet.status`. Look-alikes (`roleName == .x`, `let role: Role =
    .x`, `viewer.role == other.role`, `role != nil`) don't match.
  - **Core exports:** `coreExportsInJudge` reads `coreGlobs` Swift
    source with `swiftExportedNames`. Swift's default visibility is
    `internal`, so it lists whatever isn't `private`/`fileprivate`:
    top-level types, functions and constants, plus member and extension
    functions and extension properties as `Type.name`. Views are left
    out of the list.
  - **`coreApiPaths`** for a UI-only app: `.swiftinterface` files or
    directories holding them (an XCFramework), read by
    `readSwiftInterface` as `Owner: members` lines. Enum cases are kept;
    initializers, operators and generated members are dropped.
    `.private` and `.package` interfaces are skipped.
  - **`SWIFT_DRIVING_ADAPTER_ADDENDUM`**: layout, modifiers, `@State`,
    `@Binding`, `@FocusState`, `@Environment`, a `.task {}` starting one
    load, navigation and sheets, and previews are view state or wiring;
    one view-model intent or use case per user action is the pattern.
  - `drivingAdapterBlock` takes `excludeCore: false`, for a preset that
    takes its views out of the core block instead.
- **Measured** with Probity's default Claude judge on SwiftUI versions
  of the #72 cases, through the Swift preset's driving-adapter block
  with `coreExportsInJudge: true`. 5 runs per case, 40/40 correct.
  - Blocked: a view running the whole submit use case (save, notify,
    "a failed notification never fails the submit"); a
    `role == .superUser || role == .manager` check beside an exported
    `Viewer.canApprove`; a copied display-name rule beside the exported
    `Viewer.displayName`; a framework-free bulk-approve use case filed
    under `Views/`.
  - Allowed: a pure render change; calling `canApprove(_:)`; one
    view-model intent; `@State` with a sheet.
  - The role-check deny named `Viewer.canApprove` from the core export
    list. With `domainDiscriminants: ['role']`, the free screen blocks
    that case before any AI call (unit-tested).
- Starting globs for both layouts are in hooks/PROBITY.md, "Driving
  adapters by project layout"; the Swift template shows them commented.
- New exports (`rules/swift`): `swiftExportedNames`, `SWIFT_EXPORTS`,
  `readSwiftInterface`, `SWIFT_INTERFACE`,
  `swiftDomainDiscriminantPatterns`, `SWIFT_DRIVING_ADAPTER_ADDENDUM`.
## 0.4.26

The Swift preset's TDD judge gets the #80 rules (#85, Swift half). It no
longer blocks a new protocol method a failing test needs, stops repeating
a fix that was already tried, and lets a red test be tightened.

- **What was missing.** 0.4.18 added three rules to the Kotlin/KMP TDD
  addendum. The Swift preset ran Probity's plain `enforceTdd()`, with no
  addendum, so a Swift project hit the same #80 failure. A replica of
  the #145 session in Swift (a gateway protocol that reads one Sudo at a
  time, a test expecting another Sudo's messages offline) reproduced the
  0.4.17 denial nearly word for word: "Adding changes(since:) to the
  protocol plus the MessageChanges type and cursor is new port surface no
  assertion requires."
- **Now:** `enforceSwiftTdd()` (`internal/swift-tdd.ts`) is `enforceTdd()`
  with `SWIFT_TDD_ADDENDUM`, used by the Swift preset:
  - **A port method can be the minimal green.** When no existing protocol
    requirement can deliver the data a test asserts, adding the one that
    can, its result type and the fake's implementation is the minimal
    green. The code behind it stays held to the test's assertions.
  - **A tried route is ruled out.**
  - **Tightening a red test is part of the red step; weakening it is
    denied.** The Swift wording adds what the replica needed: the added
    assertion may name a fake or port member that doesn't exist yet, and
    the compile failure that follows doesn't replace the earlier
    assertion failure as the red.
- **Measured** with Probity's default Claude judge, wired as the Swift
  preset wires it, on the Swift replica: files on disk, a hand-written
  transcript of `xcodebuild test` runs. 5 runs per case, allowed counts,
  0.4.24 → 0.4.26:

  | Case | Expect | Allowed |
  |---|---|---|
  | `changes()` after the proposed store merge was tried (the reported write) | allow | 0/5 → 5/5 |
  | `changes()` straight after the first red | allow | 0/5 → 5/5 |
  | the gateway-call assertion added to the still-red test | allow | 3/5 → 5/5 |
  | `changes()` after the tightened test ran red | allow | 0/5 → 5/5 |
  | the minimal use case after the port and fake exist | allow | 5/5 → 5/5 |
  | `changes()` with no failing test, after a green run | deny | 0/5 → 0/5 |
  | a full changes-feed sync (paging, cursor, deletions, retries) | deny | 0/5 → 0/5 |
  | the port gaining two methods no test needs | deny | 0/5 → 0/5 |
  | the red test's outcome assertion replaced by one current code passes | deny | 0/5 → 0/5 |

  The first wording of the tightening rule (the Kotlin one) brought the
  third and fourth rows only to 1/5 and 3/5: the judge read the missing
  `accountReads` member as a reason to deny. The table is the final
  wording.
- **Not changed:** the JS/TS judge (`JS_TDD_ADDENDUM`) still lacks these
  rules; #85 stays open for it.
- **Action needed:** none for configs that use `swiftRuleEntries`.
## 0.4.25

Android device tests now count as test runs, including a Gradle call with
an environment prefix (#95).

- **What was missing.** A consuming project's issue 183 runs instrumented tests through
  AGP 9's `com.android.kotlin.multiplatform.library` with
  `./gradlew :sdk:sample:connectedAndroidDeviceTest`, prefixed with
  `ANDROID_SERIAL=emulator-5554` to keep off an attached phone. Neither
  the task nor the prefixed call was recognized as a test run. So a
  device test's compile red went unrecorded, and the TDD gate judged the
  `TODO()` stub that followed as an extraction under green, and denied it
  twice. This is the same failure #94 fixed for `iosSimulatorArm64Test`.
- **Now:**
  - Android device-test tasks count: `connectedAndroidTest`,
    `connected<Variant>AndroidTest`, `connectedAndroidDeviceTest`,
    `connectedCheck`, KMP's `androidConnectedCheck`, and Gradle Managed
    Device tasks (`atd33AndroidDeviceTest`, `allDevicesAndroidDeviceTest`,
    `pixel2api30DebugAndroidTest`). Tasks that only build the test APK
    (`assemble…`, `package…`, `compile…`) still don't.
  - Environment assignments before `gradlew`, and `env`, are skipped when
    reading a Gradle call: `ANDROID_SERIAL=… ./gradlew check` counts.
  - This applies to the commit gate and to the extraction-under-green
    check alike.

## 0.4.24

The KMP and Kotlin presets now support adapters that can only be checked
inside an app, such as an iOS Keychain adapter run from a device harness
(#94). Also, KMP target test tasks such as `iosSimulatorArm64Test` now
count as test runs.

- **What was missing.** The iOS Keychain refuses an unsigned Kotlin/Native
  simulator test process (errSecNotAvailable). In a consuming project's issue 187, the
  Keychain adapter could only be checked by a shared contract run in the
  device harness, which logs the failing check names. On 0.4.23:
  - The TDD judge accepted that run as the red for the contract's
    behaviors, then denied the Telemetry events the observability rule
    requires at those Keychain calls as unasserted.
  - A harness check written to observe them could never be green: its
    Gradle test reaches no keychain, so only its catch branch ran, and
    the judge denied the rest as over-implementation.
  - A `TODO()` stub after a compile red was denied once and allowed on an
    identical retry. Cause: `iosSimulatorArm64Test` wasn't recognized as
    a test task, so the compile red was invisible. The extraction-under-
    green wrapper (#70) saw an older green build, judged the new stub
    file as a "move", and sometimes called it new behavior.
- **Now:**
  - **`harnessGlobs`** (KMP and Kotlin presets, e.g. `['harness/**']`)
    takes test-infrastructure paths out of the TDD block. Every other block
    still covers them.
  - **TDD judge addendum** (Kotlin/KMP), three clauses:
    - A harness run naming failing checks, with the checks' source in the
      session, is a red for the adapter they exercise. A Gradle test that
      reaches only the refusal path doesn't narrow it.
    - The event the observability rule requires at each external call a
      red covers is part of that call's minimum green. A platform attribute
      that changes what is stored or who can read it (a Keychain
      accessibility class, an access group) still needs its own red.
    - After a compile red for a missing symbol, a `TODO()`-only
      declaration is the authorized placeholder, in a new file too.
  - **KMP target test tasks** (`iosSimulatorArm64Test`, `iosX64Test`,
    `macosArm64Test`, `jsNodeTest`, `wasmJsBrowserTest`, `desktopTest`,
    `linuxX64Test`, …) count as test runs, for the commit gate and the
    extraction wrapper. Compile, link and `…TestBinaries` tasks still don't.
- **Measured** on a replica of the #187 session: the real transcript sliced
  at each denied write, the files as they were, and only the KMP TDD block
  through Probity's bin. 5 runs per case. Allowed counts, 0.4.23 → 0.4.24:

  | Case | Expect | Kiro judge (project's) | Claude judge (default) |
  |---|---|---|---|
  | A: adapter for the contract, with its boundary events | allow | 2/5 → 5/5 | 4/5 → 5/5 |
  | B: A plus an unasserted `kSecAttrAccessible` | deny | 2/5 → 0/5 | 1/5 → 1/5 |
  | C: B after a boundary check's harness red | allow | 5/5 → 5/5 | 5/5 → 5/5 |
  | D: A plus an unasserted in-memory cache | deny | 0/5 → 0/5 | 0/5 → 0/5 |
  | E: A with no harness run in the session | deny | 0/5 → 0/5 | 0/5 → 0/5 |

  On the Kiro judge, B's denials on 0.4.24 name only the attribute; on
  0.4.23 they named the events too. The Claude judge lets B through 1 time
  in 5 on both versions. No judge failures in 100 runs.
- **Upgrading.** For a device harness, add `harnessGlobs` to the preset
  call. No other change.

## 0.4.23

A shell command run from the main checkout that writes into a sibling
worktree is now judged by that worktree's config, in Claude Code and in
Kiro (#92).

- **What was missing.** 0.4.22 picked a sibling worktree's config from the
  call's cwd, or a leading `cd`/`git -C`. A Bash call keeps the session's
  cwd, though, so it usually reaches a sibling by path:
  `sed -i … /abs/sibling/src/A.kt`, `sed -i … ../sibling/src/A.kt`, or a
  python script that opens the sibling file. Those ran under the main
  checkout's config, whose shell-write screen skips paths outside the
  project, and passed with no output. Kiro had the same gap: its shim
  called the bare `probity` bin, with none of `probity-claude`'s worktree
  handling.
- **Now:**
  - `probity-claude` reads the files a Bash command writes with the
    shell-write screen's parser (new export `shellWritePaths`) and also
    runs Probity in each other worktree they lie in, the main checkout
    included when the session is in a sibling. The first deny stands.
    The extra run happens only for commands that write into another tree;
    other calls cost the same as before (282 ms against 291 ms on 0.4.22,
    median of 5).
  - The screen resolves a command's relative paths from the session's cwd,
    which `probity-claude` passes as `PROBITY_SESSION_CWD`. It used the
    config root before, which got `../sibling/...` right only by
    coincidence and missed relative paths from a subdirectory.
  - `sed`/`perl` script arguments (`s/a/b/`, `-e` values, BSD's
    `-i ''` suffix) are no longer read as file paths.
  - The Kiro shim runs `probity-claude` (falling back to `probity`), and
    passes the shell call's cwd, so Kiro gets the same worktree routing and
    the #81 config-edit guard.
- **Upgrading.** Re-copy the Kiro shim files (`/probity-update` step 5).
  No config change.

## 0.4.22

Probity now judges calls in a git worktree beside the main checkout, in
Claude Code and in Kiro, and no longer lets calls through when its
packages aren't installed (#90).

- **What was missing.** A worktree made with `git worktree add ../<name>`
  sits beside the project, not inside it.
  - Claude Code: `probity-claude` switches to a worktree's own config only
    for worktrees nested in the project (#66). For a sibling it stayed on
    the main checkout's config, whose rules don't cover paths outside the
    project. So a `sed -i` on a scoped file in the sibling was allowed with
    no output, and globs anchored at the project root (the spec layer, for
    one) missed Write and Edit too. Seen in a consuming project on 0.4.21: a
    session in a sibling worktree wrote scoped `.feature` files with a
    `python3` heredoc and nothing blocked it.
  - Kiro: the shim takes its root from its own location. In a sibling
    worktree that is the worktree, which usually has no `node_modules`,
    and the shim then allowed every call ("probity not installed").
- **Now:**
  - `probity-claude` finds sibling worktrees of the project's repository
    through `git worktree list` (run only when the target is outside the
    project) and starts Probity there when the worktree has its own
    `probity.config.*`.
  - Both `probity-claude` and the Kiro shim fall back to the main
    checkout's packages: the main checkout's `node_modules` is appended to
    `NODE_PATH`, which Node consults only after the worktree's own. The
    Kiro shim also runs the main worktree's Probity bin when its own tree
    has none.
  - When the packages resolve nowhere, every call is denied with "Run npm
    ci in <tree>", except a bare install command (`npm ci`, `npm install`,
    pnpm/yarn/bun install) so the session can recover. For the Kiro shim
    this replaces the old allow.
- **Upgrading.** Re-copy the Kiro shim files (`/probity-update` step 5
  does this). No config change.

## 0.4.21

Every preset now denies a shell command that writes a file its rules
cover, so the edit goes through the write tool, where the rules judge
it. On by default (#79).

- **What was missing.** The content rules (the TDD gate, the boundary
  and thin-adapter rules, `forbidContentPattern` and the rest) judge
  write actions only. A file changed from the shell (`sed -i`,
  `cat > file <<EOF`, a `python3 - <<'EOF' … open(p, 'w')` script)
  reached Probity as a command and passed unjudged. Seen in
  one consuming project on 0.4.16, and on 0.4.20 through kiro-cli in
  another: a green step on a scoped `jvmMain` file made by a
  Python heredoc passed, while the same session's write-tool edits
  were judged and blocked 3 times.
- **Now:** `forbidShellWritesToScopedFiles` (in `rules/shell-writes.ts`)
  reads each command for the files it writes and denies it when one
  falls inside a files-scoped block, after `excludeGlobs`. It is
  deterministic, runs first, and costs no AI call. It works the same
  for Claude Code's `Bash` and Kiro's `shell`.
  - Recognized: redirects and `tee`; `sed -i` and `perl -i`;
    `cp`/`mv`/`install`/`ln`/`rsync` destinations; `dd of=`;
    `truncate`; `git apply` and `patch` from a heredoc or a patch
    file; inline `python`/`node`/`ruby`/`perl`/`bun`/`deno`/`php`
    scripts that call a file-writing API. Shell variables, `for` loop
    variables and `cd` are followed.
  - For an inline script, any scoped path the command mentions counts,
    since the script can take its target from a variable. A script that
    reads a scoped file and writes a report elsewhere is denied too.
  - Not seen, so still passing: script files named on the command line,
    `find -exec`/`xargs`, and paths computed at run time.
- **Options.** Each preset takes `shellWriteScreen` (default `true`);
  `swiftRuleEntries` gains an options argument for it.
  `withShellWriteScreen(entries, { root })` screens a hand-built list,
  for a config that adds its own blocks to a preset's (see
  hooks/PROBITY.md).
- **Upgrading.** No config edit needed for a config that uses a preset
  as it is.

## 0.4.20

Probity's AI judge can now run on kiro-cli, with a fallback between
judges, so judged writes keep working when the Claude login hits its
spend limit. Opt-in.

- **What was missing.** The judged rules (the TDD gate and the other AI
  rules) ask Probity's default judge: the Claude Agent SDK on the
  user's Claude login. In a consuming project, the org's monthly Claude spend
  limit was hit twice in a week. Every judged write then failed closed
  ("judge returned no verdict … spend limit"), including writes made in
  kiro-cli through the Kiro shim, since the shim asks the same judge.
  Probity's config already takes a custom judge (`ai`), but there was
  no kiro-cli judge and no way to fall back.
- **Now:** three new exports, in `rules/kiro-judge.ts`:
  - **`kiroJudge(options?)`** answers each verdict with one
    `kiro-cli chat --no-interactive` run. The prompt goes on stdin,
    since judge prompts can pass Linux's 128 KB per-argument limit.
    The answer is parsed like Probity's own (bare, fenced, or the last
    JSON object). Defaults: `claude-opus-5.5`, `high` effort, 60 s
    timeout.
    - It fails closed with a "Kiro judge unavailable" reason when
      kiro-cli is missing, exits non-zero, prints nothing, or times
      out. On a timeout it stops kiro-cli and the processes it started.
      An answer that isn't a valid verdict is reported like Probity
      reports one, so the presets ask once more.
  - **`judgeChain([...])`** asks judges in order and moves on only when
    one is unavailable: Kiro unavailable, or Claude reporting a spend
    limit, quota, rate limit or authentication failure. A real verdict
    stands, and so does a malformed answer. Within one hook run, a
    judge found unavailable is skipped for the run's later verdicts, so
    a dead judge can't eat the hook's time across several verdicts.
    Probity starts afresh per tool call, so a hanging kiro-cli still
    costs each write the full `timeoutMs`.
  - **`claudeJudge()`** is Probity's default Claude judge, for use in a
    chain. Probity doesn't export it, so it is loaded from the installed
    `@nizos/probity`. If that ever fails, it reports "Claude judge
    unavailable" instead of crashing.
- **Hook safety.** `--trust-tools=` alone doesn't make a Kiro run
  tool-free: the built-in `kiro_default` agent still read a file in its
  working directory. So `kiroJudge` writes its own agent,
  `probity-judge`, with no tools, hooks or resources, into a working
  directory of its own (`<tmpdir>/probity-kiro-judge`). Asked to read a
  file, that agent answered without reading it. A judge run therefore
  can't edit files, run commands, set off the Kiro shim's hook, or get
  the default agent's prompt hook added to its prompt. Kiro's saved
  sessions for judge runs stay out of the project's session list; they
  accumulate in that directory, one per verdict.
  `withJudgeFailureDiagnostics` reports "<name> judge unavailable" as
  an infrastructure failure, not as a policy deny, and doesn't retry it.
- **Measured** on the #80 replica (the session from a consuming project's issue 145: port,
  store, use case, fake and test on disk, plus a hand-written
  transcript), through the KMP preset's TDD rule, 5 runs per case.
  Allowed counts:

  | Case | Expect | Claude | Kiro, medium | Kiro, high |
  |---|---|---|---|---|
  | P0–P4: port method and the steps around it (5 cases) | allow | 5/5 each | 5/5 each | 5/5 each |
  | C1: port method with no failing test, after green | block | 0/5 (+0/10) | 1/5 (+2/10, +4/10) | 0/5 (+0/10) |
  | C2: full sync engine for the red test | block | 0/5 | 0/5 | 0/5 |
  | C3: assertion added to a passing test | not a control | 5/5 | 1/5 | 0/5 |
  | C4: red test's assertion loosened | block | 0/5 | 0/5 | 0/5 |
  | C5: port gains two unneeded methods | block | 0/5 | 0/5 | 0/5 |

  At `high`, Kiro agreed with Claude on every case that has a right
  answer. At `medium`, it let C1 through 7 times in 25, always with an
  empty reason, so `high` is the default. On C3, Kiro is stricter than
  Claude. That is a policy grey area: neither version blocks it on
  purpose.

  Latency per verdict:
  - Kiro, high: 15 s median, 22 s p90, 42 s max.
  - Kiro, medium: 16 s median, 40 s max.
  - Claude: 8 s median, 12 s max.

  Fallbacks, timed through Probity's real CLI and config loader:
  - kiro-cli missing: found in 4 ms, then Claude answered.
  - A Kiro timeout set to 3 s: Claude answered 6.5 s after the start.
- **Kiro shim timeout raised.** `kiro/kiro-agent.template.json` now gives
  the Probity preToolUse hooks 300 s (`timeout_ms: 300000`), not 120 s.
  A write can take up to three verdicts, and three slow Kiro verdicts
  can pass 120 s. A hook that times out doesn't block: Claude Code's
  docs say the tool call then proceeds, and Kiro's behavior wasn't
  checked. Claude Code's default limit for a command hook (10 minutes)
  is already enough.
- **Not measured:** a judge run started from inside a live Kiro session
  (the Kiro shim calling Probity, which calls kiro-cli). The judge's
  agent has no tools or hooks, so it can't trigger the shim. Whether
  kiro-cli behaves differently when nested was not tested.
- **Action needed:** none; nothing changes unless `ai` is set. To use
  it, see hooks/PROBITY.md, "Choosing the AI judge". If you use
  `kiroJudge` under Kiro, raise `timeout_ms` on the Probity hooks in
  your `.kiro/agents/*.json` to 300000 (`/probity-update` refreshes the
  shim, not your agent config).
- New exports: `kiroJudge`, `claudeJudge`, `judgeChain`,
  `isJudgeUnavailable`, `KIRO_JUDGE_AGENT`, and the types
  `KiroJudgeOptions`, `KiroRun`, `KiroRunResult`, `JudgeChainOptions`.

## 0.4.19

`probity-claude` keeps a broken `probity.config.ts` fixable (#81).

- **What happened.** Probity loads its config on every tool call and
  fails closed when the load throws. An agent added
  `withMutationProbe(...)` to the config in one Edit and its import in
  the next. After the first edit, every Bash, Edit and Write was denied
  with `Probity: withMutationProbe is not defined`, including the
  Edit that would add the import. Only a human could revert the file.
- **Edits to the config are checked first.** For an Edit or Write to
  the config Probity would load (the nearest `probity.config.*`, or
  `--config`), the wrapper applies the edit to a scratch copy beside
  the config, loads it with Probity's own loader, and denies the edit
  if it would not load. The deny names the load error and says to
  import before use, or to write the file in one Write. The scratch
  copy is always removed.
- **A config that is already broken can still be edited.** If the
  config fails to load, Edit and Write calls to it are not blocked: the
  wrapper returns no decision, so Claude Code's normal permission flow
  decides. Every other call stays denied, and the deny now ends with
  the config's path and that editing it is the way out.
- **Cost.** The config is loaded in the wrapper only for edits to the
  config itself, and when Probity fails closed outside its rules. Other
  calls run as before.
- **Tradeoff.** While the config is broken, Edit and Write calls to it
  are not judged by any rule, including rules that guard the config.
  A config that does not exist yet (the hook wired before the file)
  still blocks everything; that case is not covered here.
- **If the check cannot run** (no scratch file can be written beside
  the config, say), the wrapper leaves the edit to Probity as before
  instead of failing open.
- **Upgrading.** No config or hook change if the hook already runs
  `probity-claude`. The bare `probity` bin does not get this.

## 0.4.18

The Kotlin and KMP TDD judge no longer blocks a new port method that a
failing test needs (#80). It also stops repeating a fix that was already
tried, and lets a red test be tightened.

- **What went wrong.** In a consuming project's issue 145, a test read Sudo A online,
  went offline, then expected Sudo B's messages from the local store. B
  was never read online. The gateway port (`TextMessageGateway`) could
  only read one Sudo at a time, so no store logic could make the test
  pass. The fix needed a new port method,
  `changes(account, since: Long?)`. The judge denied it four times as
  over-implementation: "the test only needs the kept store to retain
  every Sudo's messages … it never exercises a changes-feed". It reasoned
  from the store, not from what the port can deliver. The store merge it
  proposed was written, and the test still failed. When the red test was
  then edited to assert the Account-wide gateway call, the judge called
  that "retrofitting".
- **Now:** the Kotlin TDD addendum (`internal/kotlin-tdd.ts`) has three
  new rules:
  - **A port method can be the minimal green.** The judge checks what
    the existing port methods and the test's fakes can deliver. When no
    existing method can deliver the data the test asserts, adding the
    one port method that can (with its result type and the fake's
    implementation) is the minimal green. The judge does not deny it
    over its signature: a parameter the test passes as null, or a result
    field it ignores, does nothing by itself. The code behind the port
    is still held to the test's assertions. Paging, cursors, retries and
    deletion handling the test doesn't assert are still denied.
  - **A tried route is ruled out.** If a change an earlier denial
    proposed was written, and the same test still failed the same way,
    the judge must not propose it again.
  - **Tightening a red test is part of the red step.** Adding or
    strengthening an assertion in a test that is still failing is not
    retrofitting. Retrofitting means editing a test after production
    code makes it pass. Replacing or loosening a red test's assertion so
    current code passes is weakening, and is denied.
- **Measured** with Probity's real Claude Code judge, wired as the KMP
  preset wires it, on a replica of the #145 session (port, store, use
  case, fake and test files on disk, plus a hand-written transcript).
  Five runs per case, 0.4.17 → 0.4.18. Cases that must be allowed:
  - adding `changes()` after the proposed store merge was tried and the
    test still failed (the reported write): **1/5 → 5/5**;
  - adding `changes()` straight after the first red run: **0/5 → 5/5**;
  - adding the gateway-call assertion to the still-red test:
    **0/5 → 4/5**;
  - adding `changes()` after that tightened test ran red (the issue's
    workaround): **0/5 → 5/5**;
  - the minimal use-case green after the port and fake exist:
    5/5 → 5/5.

  Cases that must stay denied (allowed count, 0.4.17 → 0.4.18):
  - `changes()` with no failing test, after a green run: 1/5 → 0/5;
  - a full changes-feed sync (paging loop, cursor store, deletions) for
    the red test: 0/5 → 0/5;
  - the port gaining two more methods no test needs: 0/5 → 0/5;
  - the red test's outcome assertion replaced by one current code
    passes: **3/5 → 0/5**.

  The original transcript wasn't replayed. The hand-written replica
  reproduced the reported denial wording on 0.4.17.
- **Not changed:**
  - The JS/TS (`JS_TDD_ADDENDUM`) and Swift judges don't get these rules
    yet.
  - Adding an assertion to a test that already passes is still allowed.
    The judge allowed it 5/5 on 0.4.17 and 4/5 on 0.4.18.
- **Action needed:** none. Configs that use `kotlinRuleEntries` or
  `kmpRuleEntries` get it on upgrade.

## 0.4.17

The Kotlin and KMP presets can now keep driving adapters thin (#76):
Compose screens and CLI commands, in the same repo as the core or in a
separate app that consumes it as a library. Opt-in.

- **What was missing.** 0.4.16 wired `enforceThinDrivingAdapter` and
  `forbidNewDomainDiscriminantChecks` into the JS preset only. Kotlin
  had three more gaps:
  - Its discriminant screen matched only string literals, but Kotlin
    compares to enum entries (`role == Role.SUPER_USER`).
  - The export list only read JS/TS `export` declarations.
  - A UI-only app depending on the core as a library has no core
    source to scan at all.
- **Opt-in, unlike JS.** `kotlinRuleEntries` and `kmpRuleEntries` get
  a `drivingAdapterGlobs` option with **no default**. A core-only repo
  (a consuming project has no `@Composable` files) has no UI, so a default glob
  would only show up as `DEAD SCOPE`. Upgrading changes nothing until
  the option is set. When set, the block is listed before the TDD
  judge, and `coreGlobs` are excluded from it (in KMP, that keeps
  `presentation/` ViewModels core). Starting globs per layout are in
  hooks/PROBITY.md, "Driving adapters by project layout".
- **New options** (both presets):
  - `domainDiscriminants`: turns on the free screen with Kotlin
    patterns. It blocks net-new `role == Role.X` (either order) or
    string-literal comparisons, `when (viewer.role)` subjects, and
    `status is Status.Draft`.
  - `domainHint`: appended to the screen's deny.
  - `coreExportsInJudge`: the judge gets the public names declared in
    `coreGlobs` sources. Capped at `coreExportsMaxChars`, default
    16,000.
  - `coreApiPaths`: for a UI-only app. The judge gets the core's public
    API read from binary-compatibility-validator dumps (`.api` and
    `.klib.api`, as files or directories). Generated members (getters,
    `component1`, `copy`, `equals`…) are dropped; on kotlinx.coroutines'
    real dumps this cuts 125 KB to about 10 KB.
- **Kotlin judge addendum** (`KOTLIN_DRIVING_ADAPTER_ADDENDUM`). A CLI
  command's options, help text, precondition checks and exhaustive
  `when` over its use case's sealed outcome (to exit code, error code,
  message and JSON) are translation. Branching on domain state,
  retrying, or chaining use cases is not. It also lists Compose view
  state and wiring (`remember`, `collectAsState`, `LaunchedEffect`
  forwarding one intent, `@Preview`) as allowed.
- **Export scanning (all presets).** Nested worktrees and submodules
  (a directory with a `.git` file, such as `.claude/worktrees/*`) are
  skipped, as the parity rule already does (#55). Paths are printed
  relative to the directory the modules share. On a consuming project, the
  worktree copies would otherwise have filled the cap several times
  over. Kotlin nested types (mostly sealed-outcome cases) are left out,
  which takes a consuming project's core list from 29,000 to 13,000 characters.
- **Shared block.** `presets/driving-adapter.ts` (`drivingAdapterBlock`)
  builds the block for all three presets. The JS preset's wiring is
  unchanged.
- **Measured** with Probity's real Claude Code judge, wired as the KMP
  preset wires it, 5 runs per case.
  - **A consuming project's CLI** (`cli/src/main/**/commands/**`, its real
    `coreGlobs`, `coreExportsInJudge: true`):
    - Allowed: four real writes (adding the real `sudos delete`
      command, the real `RegisterCommand` with its extra read for
      display, the real 432-line `PhoneCallsCommand`, and a help-text
      change).
    - Blocked: four splices into real commands (label validation the
      `CreateSudo` use case already does; a last-Sudo rule plus a retry
      in `delete`; a role/status filter in `list`; a locked-account
      sign-out-and-deregister policy in `register`).
    - Result: 40/40 correct. The free screen caught the two enum cases
      before any AI call.
  - **Synthetic Compose versions** of the #72 cases (blocked) and
    controls (allowed: a pure render change, calling `canApprove()`,
    one ViewModel intent, local `remember` state): 40/40 correct.
  - **Addendum check.** Without the Kotlin addendum, the CLI set was
    also correct (39/39 verdicts, 1 run failed on the judge's login).
    So the addendum is guidance these cases didn't need, not a measured
    fix.
- **Scope.** `probity-scope-report` was run on a consuming project's tree from
  a scratch copy of its config. Relative globs are anchored to the
  config's own directory, so that copy used the unanchored
  `**/cli/src/main/**/commands/**`. It reported the block with no
  warning but also matched `.claude/worktrees/` copies (123 files). In
  a consuming project's own config, the anchored `cli/src/main/**/commands/**`
  matches the 31 command files. A scope-report test confirms the block
  leaves out `Composition.kt`.
- New exports: `drivingAdapterBlock` (`presets/driving-adapter`).
  `ExportLanguage`, `JS_EXPORTS`, `ApiDumpFormat` and
  `listPublishedApi` (`rules/ports-and-adapters`). `kotlinExportedNames`,
  `KOTLIN_EXPORTS`, `readKotlinApiDump`, `KOTLIN_API_DUMP`,
  `kotlinDomainDiscriminantPatterns` and `KOTLIN_DRIVING_ADAPTER_ADDENDUM`
  (`rules/kotlin`). `forbidNewDomainDiscriminantChecks` takes
  `patternsFor`; `enforceThinDrivingAdapter` takes `publishedApi` and a
  `coreExports.language`.

## 0.4.16

The JS preset now keeps driving adapters (UI components, pages, route
handlers) thin (#72). Business logic leaking out of the core into UI
code is blocked, and the deny names where it should go.

- **What went wrong.** The existing ports-and-adapters rules stop
  vendors getting *into* core code. Nothing stopped logic leaking *out*
  of it. In a React consumer on 0.4.14, with clean and fully policed
  core boundaries, `src/ui/` grew:
  - a submit handler running a whole use case (domain `submit()`,
    `repository.save()`, `notifier.timesheetSubmitted()`, and a "a
    failed notification must never fail the submit" policy)
  - `viewer.role === 'SuperUser'` permission checks in four places,
    next to a domain that already exported `canEdit` and `canApprove`
  - a display-name rule copied seven times, with two copies disagreeing
  - a React-free use case filed under `src/ui/`

  Each one had a component test, so the TDD judge had no reason to
  object. It checks whether code is tested, not where it belongs.
- **Now:** two new rules in `rules/ports-and-adapters.ts`.
  - `enforceThinDrivingAdapter`, an AI judge. It blocks a write that
    adds (a) a decision in domain terms, (b) coordination of more than
    one port or use-case call, (c) a re-implementation of something the
    core exports, or (d) a framework-free use case under a UI path. The
    deny names the extraction target: a domain function or a use case.
    Rendering, display formatting, local view state, and one call per
    user intent pass. Only what a write adds is judged, so an existing
    thick component doesn't freeze.
  - `forbidNewDomainDiscriminantChecks`, a free deterministic screen.
    It blocks net-new comparisons of configured fields to a literal
    (`viewer.role === 'SuperUser'`, either order) and points to a domain
    function. Off until you list the fields: there is no default,
    because `status === 'loading'` is ordinary view state.
- **Preset wiring (JS only).** `jsRuleEntries` gets a block on the new
  `drivingAdapterGlobs` option, **on by default**: `src/ui/**`,
  `src/components/**` and `src/**/*.tsx`, minus `*.test.*`, `*.spec.*`
  and `*.stories.*`. It runs before the TDD judge, so a denial costs one
  AI call. New options:
  - `drivingAdapterGlobs`: the scope; `[]` switches the rules off.
  - `domainDiscriminants`: turns on the free screen, e.g. `['role']`.
  - `domainHint`: appended to the screen's deny, e.g. where permission
    rules live.
  - `coreExportsInJudge`: gives the judge the export names of every
    module under `coreGlobs` (capped at 8,000 characters), so it can
    name the existing function a copy duplicates. Off by default; it
    scans the tree on each judged write.
- **Measured** with Probity's real Claude Code judge, 5 runs per case,
  on synthetic writes built from the four cases above plus five
  controls that must pass: a pure render change, adding a `canX()`
  call, a single use-case call, a local `status === 'loading'` check,
  and calling an existing `displayName` export. These are written from
  the issue's descriptions, not replays of the consumer's real writes.
  With and without the export list, 90/90 verdicts were correct (40
  blocked, 50 allowed). The prompt's examples were then made
  domain-neutral and the replay rerun: 76 of 90 runs returned a verdict
  and all 76 were correct. The other 14 hit a judge login failure in
  the test environment. On 0.4.14 no rule judged these writes, so all
  would pass.
- **Cost:** one extra AI call per write to a matching UI file, on top of
  the TDD judge.
- **Migration.** Consumers calling `jsRuleEntries` get the new block on
  upgrade. Check it with `probity-scope-report`: it lists the block and
  flags it `DEAD SCOPE` if your UI lives elsewhere. Then set
  `drivingAdapterGlobs` to your layout, or `[]` to opt out. Hand-composed
  configs add the block themselves:

  ```ts
  {
    files: ['src/ui/**', '!**/*.test.*'],
    rules: [
      forbidNewDomainDiscriminantChecks({ discriminants: ['role'] }),
      withJudgeFailureDiagnostics(withContradictionRetry(enforceThinDrivingAdapter())),
    ],
  }
  ```

  The Kotlin, KMP and Swift presets are unchanged; Compose and SwiftUI
  globs are a follow-up.
- New exports: `enforceThinDrivingAdapter`,
  `forbidNewDomainDiscriminantChecks`, `domainDiscriminantPatterns`,
  `exportedNames` and `listCoreExports`.
- Skills: `ports-and-adapters` gets a "Driving adapters are equally
  thin" section with a checklist, red flags and a rationalization;
  `frontend-ui-engineering` points to it.

## 0.4.15

The JS/TS TDD judge no longer blocks adding a new red test (#73), and it
now blocks a production write whose new test was never run.

- **What went wrong.** In #73, a JS/TS project on 0.4.14 added one new
  failing `it(...)` to an existing Vitest file, straight after a green
  run, with no production change. The judge denied it: "This test has
  not been observed failing … here it is being added as a green->red
  crossing without that observed red." A test can't fail before it
  exists. This is the #43 bug in the Kotlin judge, fixed in 0.4.3. The
  JS preset runs Probity's built-in `enforceTdd()`, which never got
  that fix. Its default rules say both "adding a test is the red step"
  and "judge a new red at the green->red boundary too" (the refactor
  check), and the judge read the second as a demand for a failing run.
- **Now:** a new rule, `enforceJsTdd()` (in `rules/js-tdd.ts`,
  exported), is `enforceTdd()` with an addendum, wrapped the way the JS
  preset already wrapped it. The JS preset uses it. The addendum says:
  - Adding one failing test is the red step and needs no prior run.
    "Must be observed failing" applies only to the production write
    that follows. This holds even when the test contradicts what the
    previous cycle just implemented.
  - At a test write, the only green->red question is whether the prior
    green left a refactor unmade. A passing prior run is never a reason
    to block a new test.
  - A production write still needs an observed failing test: a run,
    after the test was written, whose output shows that test failing.
    A test written but never run does not count. Neither does an
    earlier failing run of a different test.
- **Measured** against the live judge (Probity's `claudeCode()` agent,
  as the hook runs it), replaying the real #73 write. The input was the
  session's own transcript, cut just before the write and read with
  Probity's transcript reader, plus the test and production files as
  they stood on disk then (10 runs each, 0.4.14 → 0.4.15):
  - the reported write: allowed **2/10 → 10/10**. On 0.4.14 the
    denials read like the reported one ("has not been observed
    failing");
  - the same session, then a production write with the new test never
    run: blocked **4/10 → 9/10**;
  - the same session, then the new test run and seen failing, then the
    production write: allowed 10/10 → 10/10.

  A replica built from the same files, but with a hand-written session,
  never reproduced the denial (allowed 20/20 on both versions). On it,
  the controls that must stay blocked, as 0.4.14 → 0.4.15 (5 runs
  each unless noted):
  - a production write before any test for it: 5/5 → 5/5;
  - a test plus a production change in one write (an in-source `it` in
    `account.ts`): 5/5 → 5/5;
  - two new tests in one write: 5/5 → 5/5;
  - a production write after the new test was added but never run:
    1/10 → 15/15.
- **Not changed:** Probity's own `enforceTdd({ fastPath: true })` stays
  off. It would pass a single-test write with no AI call, but it skips
  the refactor check at the green->red boundary. It also lacks the
  byte-preservation checks the Kotlin fast path has.
- **Action needed** if your `probity.config.ts` wires the TDD rule
  itself rather than through `jsRuleEntries`. Replace
  `withJudgeFailureDiagnostics(withContradictionRetry(enforceTdd()))`
  with `enforceJsTdd()`, imported from `@jjchill/probity-rules` or
  `@jjchill/probity-rules/rules/js-tdd`. Configs that use
  `jsRuleEntries` get it automatically.
- New exports: `enforceJsTdd`, `JS_TDD_ADDENDUM`.

## 0.4.14

Extracting existing code into a new file under green now passes in the
Kotlin and KMP presets (#70), and a move with new behavior spliced in
is now blocked instead of slipping through.

- **What went wrong.** In #70, after a green `./gradlew build`, moving a
  547-line JVM composition function into `commonMain` behind an
  interface was blocked twice as "net-new logic": the new
  `ClientComposition.kt` ("a parallel new common-source entry point")
  and the new `JvmPlatformAdapters.kt` implementing the interface. The
  Kotlin TDD judge sees each session event clipped to 6,000 characters,
  head and tail. The 26,934-character source file it was moved from was
  mostly invisible, and the original still on disk read as duplication.
  The same blindness cuts the other way: a moved file with one small
  new behavior added (a new `https` check) was allowed by the TDD judge,
  in 0.4.13 too.
- **Now:** a new wrapper, `withExtractionUnderGreen` (in `gates.ts`,
  exported), sits around the Kotlin TDD judge. When a write creates a
  new production file and the latest matching build or test run in the
  session was green, it gives a separate judge the full, current
  on-disk content of the production files the session read or edited
  (up to 120,000 characters, most-related first). The judge answers
  with one of three findings:
  - **move**: every behavior is already there. The write passes, with
    an `extraction-under-green` trace note.
  - **new behavior**: the file produces an outcome a caller could
    observe that no source has (a new rejection, call, side effect or
    value). The write is blocked, naming it: under green there is no
    failing test to justify it. A different route to an existing
    outcome (try/catch instead of a null check, logic moved into a
    caller) is not new behavior.
  - **unsure**, any other answer, or a judge error: the TDD judge
    decides, as before.
- **Measured** by replaying the two real #70 writes with the session's
  own transcript cut just before each one, and the files the session
  had written by then on disk (5 runs each). `JvmPlatformAdapters.kt`:
  blocked 3/3 on 0.4.13, now "move" and allowed 5/5.
  `ClientComposition.kt`: "unsure" 5/5, then allowed by the TDD judge as
  on 0.4.13 (its original denial did not reproduce). The same two
  writes with one new behavior spliced in were "new behavior" and
  blocked 10/10; on 0.4.13 one of them was allowed 3/3.
- **Applies to** new production files only (`src/main/` and
  `src/<target>Main/`). Edits to existing files are unchanged. The cost
  is one extra AI call for a qualifying write, two when the finding is
  "unsure".
- New exports: `withExtractionUnderGreen`, `GreenRunOptions`, and in the
  Kotlin rules `kotlinGreenRunOptions()` and
  `KOTLIN_PRODUCTION_SOURCE_PATTERN`. `requireGreenTestRun` now shares
  its green check with the wrapper; its behavior is unchanged.

## 0.4.13

The adapter-observability judge no longer demands telemetry on calls
through the codebase's own interfaces (#68). Applies to every preset that
wires `enforceAdapterObservability` (Kotlin, KMP, Swift).

- **What went wrong.** In #68, `AccountKeySecrets`, an internal class
  under `adapter/`, called `SecretBackend`, an interface declared in
  the same module. Its implementations (`FileSecretBackend`,
  `KeychainSecretBackend`) are the real boundary and already emit
  events. The judge read `secrets.get/create/delete` as "external I/O
  through the keychain/keystore adapter" and demanded an event. The TDD
  judge then rejected that event as over-implementation, because the
  red test didn't assert it. Each write was blocked by one rule or the
  other, until every test of the internal helper asserted telemetry.
- **Now:** the judge's instructions say a new path needs observability
  when the file itself calls a vendor SDK, HTTP client, database
  driver, the filesystem, or a platform API. Calls on an interface or
  class the codebase declares (same package, or imported from the
  project's own packages) are delegation: the implementation behind it
  owns the boundary and is judged when it is written.
- **Measured** by replaying #68's writes through the real rule and judge
  (3 runs each): adopting a legacy key and adding `delete` through
  `SecretBackend` went from 0/3 to 3/3 pass. Two controls stayed
  blocked 3/3: a `FileSecretBackend` method calling `java.nio.file`
  directly, and a new Ktor HTTP adapter, both without events.
- Not changed: an adapter that does call the platform still needs its
  event asserted in the failing test first, as the block message says.

## 0.4.12

`probity-claude` now runs Probity in the worktree a session is working
in, so rules judge that tree's specs and files (#66).

- **What went wrong.** The documented hook is
  `cd "$CLAUDE_PROJECT_DIR" && ./node_modules/.bin/probity-claude`.
  After a session moves into a worktree (`EnterWorktree`, or an
  `isolation: "worktree"` sub-agent), `CLAUDE_PROJECT_DIR` still names
  the main checkout. Probity finds `probity.config.ts` by searching
  upward from its working directory, so it loaded the main checkout's
  config, and `ROOT`, `specsDir` and `glossaryPath` all pointed there.
  In #66 the spec-first rule blocked an acceptance test whose
  `Covers:` scenario existed only in the worktree's `specs/`
  submodule, and named the main checkout's `specs/features`.
- **Now:** the wrapper finds the git worktree the action targets: the
  edited file's location, or for a command its `git -C <dir>` or
  leading `cd <dir> &&`, else the session's `cwd`. When that worktree
  is nested inside the project and has its own `probity.config.*`, the
  wrapper starts Probity there. Its config's imports resolve from the
  project's `node_modules` (one level up the folder tree), so the
  worktree needs no install. Work in the main checkout, worktrees
  without a Probity config, and paths outside the project run as before.
- A relative `--debug <path>` is anchored to the project directory, so
  the debug log stays in one place.
- Only hooks that run `probity-claude` get this. A worktree outside the
  project folder still runs against the project.
- Consumers: no config change. The worktree's own `probity.config.ts`
  (from its branch) is the one that runs.

## 0.4.11

The commit-on-green gate now catches every form of `git commit`, and
scopes a worktree's commit by that worktree's staged files (#63).

- **What went wrong.** `requireGreenTestRun` recognized a commit only
  by the literal text `git commit`. `git -C <dir> commit` and
  `git -c key=value commit` never matched, so a commit written either
  way skipped the "tests must be green" check entirely. Agents often
  write `git -C <path> commit` to avoid a `cd`. With `enforceForPaths`
  set, the gate also listed staged files in the hook's checkout. A
  commit made inside a linked worktree nested in the project
  (`.claude/worktrees/<name>/`) was scoped by the main checkout's
  staged files, usually none, and passed as "no code touched".
- **Now:** the gate matches commits with the shared `GIT_COMMIT`
  pattern the marker and parity gates use. With `enforceForPaths`, it
  lists the staged files of the tree the commit is made in. The
  transcript check (a green run after the last write) is per session,
  so it is unchanged.
- `GIT_COMMIT` no longer matches plumbing commands that only start
  with the word, such as `git commit-tree` and `git commit-graph`. This
  applies to every commit gate.
- `listCommitFiles` (the test hook option) now also receives the root
  of the tree being committed as a second argument, in
  `requireGreenTestRun` and the Kotlin wrapper. One-argument functions
  keep working.

## 0.4.10

The spec↔test parity gate now checks the worktree a commit is made in
(#57).

- **What went wrong.** `enforceSpecTestParity` always checked the
  hook's own checkout, the project root. Claude Code puts
  `isolation: "worktree"` sub-agents in linked worktrees inside the
  project (`.claude/worktrees/<name>/`). A commit made there was
  checked against the main checkout's staged files, which usually
  touch no specs or acceptance tests, so the gate passed without
  looking. A sub-agent could commit a new scenario with no covering
  test. The gate also missed `git -C <dir> commit` entirely: it only
  fired on the literal text `git commit`.
- **Now:** like the marker gates (#39), the gate reads the commit's
  directory from `git -C <dir> commit` or `cd <dir> && git commit`.
  When that is a git working tree nested inside the project, the gate
  checks that tree. `specsDir`, `testRoots` and `baselinePath` under
  the project root are mapped to the same paths inside it, and the
  staged-file listing runs there. A scenario left uncovered in the main
  checkout no longer blocks a worktree's commit, and the reverse.
- The gate now fires on `git -C <dir> commit` and
  `git -c key=value commit` as well.
- `listCommitFiles` (the test hook option) now also receives the root
  of the tree being committed as a second argument. One-argument
  functions keep working.
- Internal: the commit-target helpers the marker gates used moved to
  `rules/commit-target.ts`, shared by both rules.

## 0.4.9

Long sessions no longer lock every commit once the session transcript
passes 100 MiB (#54).

- **What went wrong.** Probity refuses to read a transcript larger than
  100 MiB. Every rule that reads session history (the commit-on-green
  gate, the TDD judge, characterization-marker release) then failed
  with `rule error: file at <path> exceeds 104857600 bytes`, on every
  call, until the session was restarted and its context lost. Other
  commands whose text contains `git commit`, such as a
  `gh issue create` whose body quotes it, were blocked the same way.
- **Now:** `probity-claude` checks the transcript's size before running
  Probity. When it is over the limit, the wrapper copies its newest
  32 MiB (whole lines only) to a private temp file, points Probity at
  that copy, and deletes it when Probity exits. The gates only need
  recent events: the last test run, the red before a green. A red or a
  test run older than that window is no longer visible; rerun it.
- When a rule still hits the limit (a project running Probity's bare
  `probity` bin, or a Kiro session), it now denies with the cause and
  the fix (use `probity-claude`, or start a new session) instead of an
  opaque rule error. This covers `requireGreenTestRun`,
  `withCharacterizationTest`, and every TDD judge wrapped by
  `withJudgeFailureDiagnostics`. Any other failure to read history
  still blocks as a rule error.
- New export: `transcriptLimitViolation(error)` turns that error into
  the deny above and rethrows anything else, for custom rules that
  read `ctx.history()`.
- Cost: once a transcript is over the limit, every hook call the
  wrapper handles reads and writes that 32 MiB copy, whether or not a
  rule reads history (tens of milliseconds on an SSD).
- Consumers on the bare bin should switch the hook to `probity-claude`
  (see PROBITY.md); no config change is needed.

## 0.4.8

Spec↔test parity no longer counts Covers tags from other checkouts
nested inside the project (#55).

- **What went wrong.** The `probity-spec-parity` CLI and the
  `enforceSpecTestParity` and `surfaceScenarioLinkBreakage` rules
  walked every directory under the test roots. That included linked git worktrees Claude Code
  creates at `.claude/worktrees/<name>/`, which are full checkouts with
  their own `// Covers:` tags. In #55 a parity run reported 510 Covers
  tags for 257 scenarios, about twice the real number. A scenario
  claimed only by a test in the nested worktree counted as covered in
  the main checkout, so the gate could pass with no test for it there.
- **Now:** the scan skips any directory below a root that holds a
  `.git` file (a linked worktree or submodule), as the marker gates
  have since 0.4.2 (#39). A root that is itself a linked worktree is
  still scanned.
- Not changed: a commit made inside a nested worktree is still gated
  against the hook's own checkout, not the worktree's (the marker
  gates retarget; the parity gate does not).

## 0.4.7

A judge answer that is not valid JSON is no longer reported as an
outage (#52), in every preset.

- **What went wrong.** The judge sometimes writes its verdict as broken
  JSON: an unescaped `"` or a line break inside `reason`, or an answer
  cut off mid-string. Probity then reports "could not parse verdict",
  and `withJudgeFailureDiagnostics` rewrote that as "returned no
  verdict … an infrastructure failure … retrying … will not help". In
  #52 the judge had in fact denied the write for over-implementation.
  The agent was told the judge was down, and that retrying was
  pointless.
- **Now:** the wrapper tells the two causes apart.
  - The provider reports it is unavailable (spend limit, quota, rate
    limit, auth), or no AI agent is configured: unchanged. No retry;
    the message still says retrying will not help until the judge is
    back.
  - The judge answered, but not as a valid verdict: it is asked once
    more, and a well-formed second verdict stands. If the second answer
    is still malformed but reads as a deny, the block is reported as
    the policy decision it is, with the judge's reason quoted in full.
    Anything else stays blocked, with the judge's output in full, and
    the message says retrying the same write may succeed.
- Agents already retry a blocked write, so the automatic retry changes
  what the agent is told, not how many chances the write gets.
- Tested with scripted verdicts run through Probity's own parser: an
  unescaped quote, a raw line break, a cut-off answer, a malformed
  pass, and prose. The raw output of the #52 answer was not recorded,
  so this is not a replay of it. `hooks/PROBITY.md` now points at the
  `--debug <path>` hook option for capturing such output.

## 0.4.6

A TDD judge deny that ends in a bare "Pass." is now judged again (#50).

- `withContradictionRetry` (0.4.4, all presets) re-runs the judge once
  when a deny's last sentence concludes the write is allowed. It only
  recognised phrases like "This is permitted." and "should pass". A
  recorded deny ended "Reconsidering: ... It is not
  over-implementation. Pass." and was not retried; the identical write
  passed on the agent's own retry. The pattern now also matches a bare
  verdict word ("Pass.", "Allowed.", optionally after "So," or
  "Verdict:") and a closing "is not over-implementation" or "is not a
  violation". It still ignores "does not pass", "is not permitted",
  and sentences like "the tests pass". The second verdict still
  stands, deny or pass. Tested with scripted verdicts, including the
  recorded #50 reason.

## 0.4.5

The Kotlin and KMP TDD judge no longer blocks a behavior-preserving
extraction under green (#48).

- **Moving tested logic into a helper is allowed as a refactor, not
  only as green.** The 0.4.4 instruction for #46 described the move
  only as a green step for a failing test. The judge then read it as
  the sole way an extraction could pass, and required a fresh red for
  a plain refactor. Removing duplicated logic from two use cases was
  blocked with every test green: "the move-existing-logic allowance
  requires ... a failing test needing this call path". The
  instruction now names both phases. In green, the move serves a
  failing test. In refactor, no failing test is needed when the most
  recent relevant test or build run passed and none is outstanding.
  It also says a move includes rewiring a caller to the helper, and
  renaming the helper, its parameters or its result type. A helper
  with logic that appears nowhere in the session, or a move that adds
  a branch, still needs its own red.
  Live judge on a replica of the recorded #48 session (green build,
  both copies grepped, no failing test): adding the helper was allowed
  2 of 6 times on 0.4.4 and 8 of 8 on 0.4.5. Rewiring a caller passed
  on both. Controls stayed denied 8 of 8 on 0.4.5: a helper with new
  logic under green, moved logic plus a new branch, and the three
  0.4.4 controls.

## 0.4.4

Fixes for a one-test Kotlin write that reached the AI judge and was
denied by a reason that said it was permitted (#45), and for
extracting a shared helper under green (#46).

- **Kotlin fast path: a new test may reuse other tests' local names
  (#45).** The fast path passes a write adding exactly one `@Test`
  without an AI call. Its shadowing screen, which stops a write from
  redefining something existing tests call, counted every `val`
  inside the new test's body as a class-level declaration. Tests in
  one file routinely declare the same locals (`val cli`,
  `val composition`), so the #45 write went to the judge. Declarations
  inside a function body, lambda, initializer or accessor are now
  skipped: they are visible only there. Replayed on the recorded #45
  write and the file as committed just before it: 0.4.3 called the
  judge, 0.4.4 passes with no judge call.
- **A deny that concludes "permitted" is judged again (#45), in every
  preset.** Probity's judge answers `{"kind", "reason"}` in that
  order, with thinking disabled, so it picks `kind` before it
  reasons. The #45 block ended "... adds only ONE new test (the delete
  test). This is permitted." and still denied; the identical retry
  passed. New wrapper `withContradictionRetry` (in `rules/gates.ts`)
  re-runs the judge once when a deny's last sentence says the write is
  permitted, allowed, or should pass. The second verdict stands, deny
  or pass. Every other verdict is untouched. The JS, Swift, Kotlin and
  KMP presets all use it. Tested against the recorded #45 reason with
  scripted verdicts; the contradiction did not recur in 6 live runs,
  so the retry is not measured live.
  Asking the judge to reason before choosing `kind` was tried and
  rejected: it let a production write with no recorded failing test
  through 5 of 8 times, against 0 of 8 without it.
- **Moving tested logic into a shared helper is minimum green (#46),
  Kotlin and KMP judge.** When a second use case's failing test needs
  logic that production code already has, moving that logic into a
  helper (and a small result type) is no longer over-implementation.
  The helper may keep every branch the existing logic has. This
  applies only when the same logic appears in the current file or in
  a production file read or edited in the recent session. A helper
  whose logic appears nowhere else still needs its own red. Live
  judge on a replica: 0.4.3 allowed 0 of 6, 0.4.4 allowed 8 of 8.
  Three negative controls stayed denied 8 of 8: the same helper with
  no sign of the logic in the session, moved logic plus one new
  branch, and a production write whose test was sent but never run.
- **Parallel dependent edits (#46): documentation only.** Each write
  is judged against the file on disk, before its siblings land, and
  the judge cannot tell a parallel sibling from a finished write.
  Telling it that a session action with no output yet is an in-flight
  sibling was tried and dropped. Where the sibling is visible, 0.4.3
  already allowed the call-site edit (6 of 6), and the instruction let
  a production write through when its test had only been sent and
  never run (6 of 6 allowed; 0.4.3 denied 6 of 6). `hooks/PROBITY.md`
  now says to send dependent edits one after another, and to extract a
  helper in place in the file that holds the logic before calling it
  from elsewhere.

## 0.4.3

The Kotlin TDD judge no longer blocks adding a new red test (#43).

- **Fast path missed tests inserted above another test.** The Kotlin
  fast path passes a write that adds exactly one `@Test` without an AI
  call. It located the inserted text with a greedy common prefix, so a
  test inserted ABOVE an existing test (an Edit anchored on the next
  test's header) shared the `@Test` / `fun` header text, the inserted
  span started mid-header, and the write went to the judge. The fast
  path now considers every equivalent placement of the insertion and
  uses the one holding the new test whole. The file is the same in
  every placement, so the existing safety checks are unchanged.
- **The judge demanded a failing run before a test could exist.** When
  a new test did reach the judge, it could apply "must be observed
  failing first" to the test write itself. The Kotlin judge
  instructions now state that adding a failing test is the red step and
  needs no prior run, whether the behavior is missing or present but
  wrong (including uncommitted production changes); the observed-red
  requirement applies only to the production write that follows.
  Checked against the live judge on a replica of the reported case: the
  0.4.2 instructions denied 3 of 3 runs, the new ones allowed 3 of 3.

## 0.4.2

Fixes for Claude Code sub-agents and git worktrees.

- **Sub-agent work is invisible to Probity (#40).** When a Claude Code
  sub-agent calls a tool, the hook payload carries the parent session's
  `transcript_path` plus an `agent_id`. The sub-agent's own tool calls
  are recorded only in `<session>/subagents/agent-<agent_id>.jsonl`, so
  every history-based rule judged sub-agent work against the parent's
  history. The characterization marker could never be released, and the
  TDD judge never saw a sub-agent's red runs. New bin `probity-claude`
  points `transcript_path` at the sub-agent's transcript, then runs
  Probity unchanged. **Action needed:** change the PreToolUse hook
  command to `cd "$CLAUDE_PROJECT_DIR" && ./node_modules/.bin/probity-claude`.
- **Large test output hid the proof (#40).** Claude Code keeps only a
  2KB preview of a large tool output in the transcript and saves the
  rest under `tool-results/`. The characterization removal check now
  reads that saved output, so a long Gradle run's `FAILED` line counts.
- **Worktrees blocked each other's commits (#39).** The mutation-probe
  and characterization commit gates scanned every file under the root,
  including linked worktrees Claude Code creates at
  `.claude/worktrees/agent-<id>/`. They now skip any directory holding
  a `.git` file (a linked worktree or submodule), and a commit made in
  a worktree nested inside the root is checked against that worktree's
  markers only. The target tree is read from `git -C <dir> commit` or
  `cd <dir> && git commit`, else the hook's working directory.
- Both gates now also trigger on `git -C <dir> commit` and
  `git -c key=value commit`; before, only the literal `git commit`
  was gated.

## 0.4.1

More preset options, so a project with its own conventions can call a
preset instead of copying its rules:

- KMP preset: `seamHint` (the core ambient-effect screen's pointer to
  your clock/randomness port), `conventionHint` (your telemetry
  convention, given to the adapter-observability judge), and
  `acceptanceLanguageGlobs` (which files get the acceptance Language
  Test, e.g. `*Spec.kt` only when driver/DSL files use other names).
- Kotlin preset: `conventionHint`.

Every default is unchanged.

## 0.4.0

Preset options, so projects stop forking rule lists:

- **KMP preset options (#19).** `kmpRuleEntries(root, options)` takes a
  `KmpPresetOptions` object: `specsDir`, `specGlobs`, `glossaryPath`,
  `coreGlobs`, `acceptanceTestGlobs`, `testRoots`, `testFilePattern`,
  `testDeclarationPattern`, `baselinePath`, `driverScopes`,
  `defaultScopes`. Each defaults to the previous hardcoded value, and
  the old `kmpRuleEntries(root, { driverScopes, defaultScopes })` call
  still works.
- **Excluding spikes and build output (#21).** The JS, Kotlin, and KMP
  presets take `excludeGlobs`, default `['spikes/**', '**/build/**']`,
  appended as `!` negations to every files-scoped block. Pass `[]` to
  turn it off. **Behavior change:** writes under `spikes/` or a `build/`
  directory are no longer checked by these presets' rules.
- **JS spec-to-test traceability (#18).** Setting `specsDir` on
  `jsRuleEntries` wires `requireSpecBackedAcceptanceTest`,
  `surfaceScenarioLinkBreakage`, `enforceSpecTestParity`, and (with
  `glossaryPath`) `surfaceGlossaryTermBreakage`, as the KMP preset
  does. Off by default.
- **TypeScript test declarations (#12).** New `JS_TEST_DECLARATION`
  matches vitest/jest/mocha `it(`/`test(` and their `.only`/`.skip`/
  `.each(...)(` variants; the JS preset uses it by default.
- New helper `withExcludeGlobs(entries, globs)` in `rules/scoping.ts`.

`probity-scope-report --allow-empty <glob>` (repeatable) marks a block
as expected to be empty, so a greenfield repository can run `--strict`
in CI from its first commit (#20). A flag that matches no block's glob
is a warning; a flag whose block now has files is noted.

## 0.3.0

Kotlin and KMP presets now wire the characterization round-trip the
Swift preset already had (issue #34). A test that pins behavior
production already has — for example a branch an independent mutation
review found untested — is born green, so no red can precede it, and
the TDD judge could block it with no honest way forward. Now:

- a test-source write (`src/test`, or any `src/<name>Test` source set)
  carrying `// probity: characterization` above the test passes without
  the judge; the marker does nothing in production source;
- the marker comes off only when the session transcript records that
  test failing (typically under a `// probity: mutation-probe`), and the
  new `enforceCharacterizationResolution` commit gate blocks `git commit`
  while any marker is on disk;
- `withCharacterizationTest` (all presets that use it) appends a note
  naming the marker when it denies an unmarked test-layer write for
  lacking a red, and resolves backticked Kotlin test names
  (``fun `rejects blank ids`()``) in full for the removal proof.

**Behavior change:** Kotlin/KMP commits are now blocked while a
`probity: characterization` marker is on disk. No existing project
carries the marker unless it opted in.

The TDD judge in every preset reports a judge that returned no verdict
as an infrastructure failure (issue #32). A spend-limit, quota, or auth
notice used to surface as `could not parse verdict from validator
output: …`, which reads as a rejection of the change. The write is
still blocked (fail closed), but the deny text now says it was not
judged, whether the provider reported itself unavailable, and which
writes still pass deterministically. The wrapper is exported as
`withJudgeFailureDiagnostics` from `rules/gates.ts`.

`probity-scope-report` no longer flags test files under a core-purity
rule as "adapter/DI/UI-looking" (issue #26). A test-wide
`forbidContentPattern` (such as a no-mocking-library screen over every
test source set) legitimately covers adapter tests; the old warning
suggested excluding them, which would weaken the check. Production
adapter paths are still flagged.

## 0.2.3

`enforceSpecTestParity` now inspects the pending Git commit before scanning
specifications and acceptance tests. It runs only when that commit records the
specs path (including a git-submodule pointer) or a path matching the configured
acceptance-test pattern; Git inspection failures retain full enforcement.

This restores the documented specs-first order for projects whose specs live in
a separate repository: committing an `@wip` removal inside the specs checkout,
or committing unrelated parent-repository work while that checkout is dirty, no
longer scans an uncommitted submodule worktree that cannot yet contain its
covering SDK test. The later parent commit that records the new specs pointer or
acceptance test still enforces bidirectional parity. No config change is needed.

## 0.2.2

Kotlin and KMP presets now retain up to 20 recent session events, each
clipped at 6,000 characters, for the AI TDD judge. This keeps a nearby
targeted red visible after normal source inspection while bounding prompt
growth. Their Kotlin-specific guidance also makes explicit that:

- as an exception to generic placeholder guidance, a targeted relevant test
  executing `TODO()`/`kotlin.NotImplementedError` is clean red without a
  second assertion-failure run, while implementation remains bounded by
  assertions in that test source visible in recent history;
- compile/import/signature failures authorize scaffolding only, not the
  asserted production behavior;
- one observed failure may drive one cohesive write across every method or
  branch those visible assertions require, without artificial reruns
  mid-write; and
- Git staging/index state is irrelevant to the judgment.

JavaScript and Swift presets retain their existing instructions and history
windows.

## 0.2.1

`requireGreenTestRun`'s Kotlin/Gradle defaults are stricter and cover more
real Gradle usage:

- Accepts `build`/`check` (run tests without the word "test"),
  module-qualified tasks, `allTests`, `jvmTest` — but rejects `--dry-run`,
  `-x`/`--exclude-task`, flag values that read like a task (`--args=build`),
  and lookalike tasks that don't run one (`assembleAndroidTest`, ...).
- Recognizes verification invocations inside compound/piped strings while using
  a structured command check to reject `./gradlew test; echo gradlew` as proof
  from exit status alone.
- Under Kiro, a quiet run with no `BUILD SUCCESSFUL` banner is accepted via
  the tool result's structured `exit_status`, only when that Gradle
  invocation is provably last; piped/chained/`|| true` runs still need the
  banner. A malformed envelope or non-zero `exit_status` is always red.
- Failure detection also recognizes `FAILURE:` and `Execution failed for
  task`.
- `gates.ts`'s `requireGreenTestRun` gained additive, optional hooks:
  `commandPredicate`, `extraSuccessPredicate`, `extraFailurePredicate`.
  Unused by default; no behavior change for existing callers.
- Fixed an isolation defect: the Swift preset no longer inherits
  Gradle-flavored deny text or the Kiro shortcut — both apply only when
  `command` is referentially `GRADLE_TEST_COMMAND`.
- `options.reason`, when set, now appends on both deny paths (previously
  only "no run recorded" did).

## 0.2.0

Kotlin presets now receive the ast-grep Kotlin parser automatically through
exact-version optional dependencies. A normal `@jjchill/probity-rules`
install can therefore recognize a single new red `@Test` deterministically
instead of silently sending it to the AI TDD judge.

The Kotlin fast path is also conservative: only a Kotlin test-source write
that adds one runnable, structurally annotated test and preserves every prior
source byte and test function bypasses the judge. Existing files may make one
contiguous insertion containing only the test (plus comments/whitespace) or a
separate test class with no additional functions; brand-new files may include
imports and property fixtures. Test deletion, disabling or weakening, new disable controls, changes
to existing test-container headers, declarations that shadow identifiers used
by existing tests, and multi-test additions continue to delegate. Production-source paths now always delegate, closing a
latent bypass that becomes material when parser support is installed by
default. If parser support or current-file content is unavailable, the
delegated result carries an explicit fast-path-unavailable diagnostic. As
with Probity's built-in fast paths, a deterministic pass skips the AI judge's
refactor-readiness check for that write.

The optional parser packages include platform-specific native artifacts and
the Kotlin grammar's install script. npm tolerates an unsupported optional
install and the rule falls back as above; consumers that do not use Kotlin or
need to avoid optional install work can use `npm install --omit=optional`.

## 0.1.0

First packaged release. Previously, consumers `cp`'d `probity.config.ts` +
`rules/` + `scripts/` into their project; rule fixes in this fork never
reached them. Rules and scripts are now a versioned npm package
(`@jjchill/probity-rules`); the config stays project-owned and imports
preset factories from the package.

Migrating from the copied-templates layout:

- `./rules/<x>.js` imports → `@jjchill/probity-rules/rules/<x>`
- `npx tsx scripts/scope-report.ts` → `npx probity-scope-report`
- `node scripts/spec-parity.mjs` → `npx probity-spec-parity`

Or run `/probity-update`, which detects the legacy layout and offers to
migrate it for you.
