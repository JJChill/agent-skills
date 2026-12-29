# Wiring the Claude Code hook

How Probity is hooked into Claude Code, and what the package's `probity-claude` bin does that Probity's own `probity` bin doesn't. For Kiro, see [`kiro/README.md`](../kiro/README.md).

Back to the [overview](../../PROBITY.md#setup).

## The hook

Wire the hook manually in `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|NotebookEdit",
        "hooks": [
          { "type": "command", "command": "cd \"$CLAUDE_PROJECT_DIR\" && ./node_modules/.bin/probity-claude", "onFailure": "block" }
        ]
      }
    ]
  }
}
```

**`"onFailure": "block"`** makes Claude Code block the call when the hook itself fails, which covers what `probity-claude` can't: the command failing to start (a missing `node_modules`, for example), the wrapper being killed, and a synchronous loop in a config while the wrapper checks an edit to it. It needs Claude Code 2.1.295 or later; see the [hooks reference](https://code.claude.com/docs/en/hooks). A wrapper signalled by the host or the user stops any Probity process groups still running, then ends by that signal without writing anything to stdout, so only `"onFailure": "block"` blocks that call.

**The plugin alternative.** Probity's plugin (`/plugin marketplace add nizos/probity`, then `/plugin install probity@probity`) is simpler to install. It runs the bare `probity` bin, though, which can't see work done inside sub-agents (below). If agents in the project use sub-agents, use the manual hook.

**Anchor it with `cd "$CLAUDE_PROJECT_DIR" &&`,** never a bare relative `./node_modules/...`.

- **Why.** Hooks aren't guaranteed to run with the repository root as their working directory: a session launched from a parent directory, a worktree, or a `cd` elsewhere all move it. A bare relative path then fails to resolve, and the hook errors **non-blocking**: every rule silently stops enforcing while work continues.
- **Config discovery.** The `cd` matters beyond finding the bin. Probity discovers `probity.config.ts` by searching upward from the working directory, so a hook run from the wrong directory finds no config, even with an absolute bin path.

**Sessions opened above the repositories.** The hook lives in the repository's `.claude/settings.json`, and Claude Code reads that file only from the folder a session was opened on. A session opened on a parent folder that holds several repositories (a workspace that clones its code repos inside it, or a cloud thread on a multi-repo project) loads none of their hooks. The agent-skills plugin covers that case: its PreToolUse router (`hooks/probity-route.mjs`, [#325](https://github.com/JJChill/agent-skills/issues/325)) acts, as the plugin's hook, only when the opened folder has no live config of its own, finds the repository that owns each call (the nearest live config above the edited file; for a command, its `git -C` or leading `cd` directory, else the session's cwd, else each repository whose path it names) and runs that repository's `node_modules/.bin/probity-claude` there. A repository with a config but no installed packages is denied, except for its install command in a call of its own (`npm ci --prefix <repo>`, `--prefix=<repo>`, or `cd <repo> && npm ci`) and a bare `cd <repo>`; the deny names those forms ([#346](https://github.com/JJChill/agent-skills/issues/346)). The agent-skills repository's own hook also runs the router, with `--own`, until its first install creates the bin: that allows the same install commands and denies every other call ([#358](https://github.com/JJChill/agent-skills/issues/358)). Only Probity is routed: a repository's other hooks (formatting, setup) still don't run. The plugin's SessionStart notice (`hooks/probity-notice.sh`) lists those repositories and names any whose packages are missing: a `probity.config.*` in a repository one or two levels below the project, but none at its root. When the root has a config and `.git` or `.claude` beside it (the same test that keeps a package's template config from counting), the notice instead states the shell-write rule in about 50 words (use the Edit or Write tool, one call per file; a denied command runs none of its steps), since Claude Code runs SessionStart again after a compaction and each new context otherwise learned the rule from its first denial ([#266](https://github.com/JJChill/agent-skills/issues/266)). A config whose text holds `shellWriteScreen: false` gets no notice, unless it also names `withShellWriteScreen`, as the [custom blocks example](options.md#shell-writes-to-scoped-files-shellwritescreen) does with the screen on. This is a text check, not a load of the config, so it can be wrong both ways: a screen turned off another way (a quoted key, a variable) still gets the notice, and the text `shellWriteScreen: false` in a comment hides it.

**Use the bin path, not `npx @nizos/probity`.** The hook runs on **every** matched tool call. npx's resolution costs about 0.6–1.6 s per call, against about 0.2 s for the bin (warm cache). A resident validator process would cut the remaining startup too, but that is engine work for Probity upstream.

## What `probity-claude` adds

`probity-claude` runs Probity unchanged (it adds `--agent claude-code` itself), after fixing up what Claude Code hands the hook.

### Sub-agents are judged against their own transcript

When a Claude Code sub-agent (the Agent tool, including `isolation: "worktree"` agents) calls a tool, the hook payload carries the *parent* session's `transcript_path` plus an `agent_id`. The sub-agent's own tool calls are recorded only in `<session>/subagents/agent-<agent_id>.jsonl`.

- **The bare bin's problem.** It judges sub-agent writes against the parent's history. The TDD judge never sees the sub-agent's red runs, and a characterization marker can never be released.
- **The fix.** `probity-claude` points `transcript_path` at the sub-agent's transcript when there is one.

### Long sessions keep working

Probity refuses a transcript over 100 MiB. Without the wrapper, every history-based rule denies from then on, until a new session starts. When the transcript passes that size, `probity-claude` hands Probity a private copy of its newest 32 MiB instead.

### Duplicate tool-call entries are dropped

Claude Code's transcript has `api-request-blob` entries, each recording a tool call a second time, after its result. Probity reads each as a second call with no output, so every test run gets an empty copy after it.

- **The effect.** `requireGreenTestRun` would judge that empty copy as the last run and deny every commit, and the TDD judge would see each run twice.
- **The fix.** `probity-claude` drops those entries. The bare `probity` bin still reads them.

### Worktrees are judged by their own config

`$CLAUDE_PROJECT_DIR` keeps naming the main checkout after a session enters a worktree.

- **Nested worktrees.** When the edited file, or a command's directory, is inside a git worktree nested in the project that has its own `probity.config.*`, `probity-claude` starts Probity there. The rules then judge that worktree's specs and files.
- **Sibling worktrees.** The same holds for a worktree beside the project (`git worktree add ../<name>`), which `probity-claude` finds through `git worktree list`.
- **Linked repositories.** The same holds for another repository reached through a symlink in the project or one of its worktrees (`links/<repo> -> ../<repo>`), when it has its own `probity.config.*` ([#324](https://github.com/JJChill/agent-skills/issues/324)). As with a repository cloned inside the project, the hook then runs that repository's config, which is code. So the repository's folder and its config must belong to you or root and not be writable by everyone; otherwise the project's config judges the call. Only a path written through the link counts. The same file named by its own path outside the project is judged by the project's config, and so is a call from a session whose working directory is that outside path.
- **Links to files.** A file goes by where it lands: a link in one tree to a file in another is judged by the other tree's config, also when the file doesn't exist yet. When no config can be used there, the tree that holds the link judges it. A Bash command that writes to the link is judged by both, since `mv` and `ln -sf` replace the link itself.
- **Packages.** Such a worktree or repository often has no `node_modules`, so its config loads the main checkout's packages: `probity-claude` adds that `node_modules` to `NODE_PATH`, which Node consults only after the worktree's own. If the packages resolve nowhere, every call is denied with "Run npm ci in <tree>", except that install command itself.
- **Commands that reach across.** A Bash call keeps the session's cwd, so it often reaches another worktree by path (`sed -i … ../<name>/src/A.kt` from the main checkout). `probity-claude` reads the files a command writes, with the shell-write screen's own parser, and also runs Probity in each other worktree they lie in. The first deny stands.
- **Commits.** A command that runs `git commit` is judged in the tree it commits in, wherever it says so: `probity-claude` follows each `cd`, `pushd`, `popd`, subshell, `if` or `case` branch and `git -C`, and the variables the command sets ([#419](https://github.com/JJChill/agent-skills/issues/419)). A command that commits, or may commit, in several trees is judged in each, and the first deny stands. A `cd` that may not have run (`[ -d x ] && cd x; git commit`) counts both ways. When the text doesn't show the directory (`cd "$DIR"` with `DIR` set elsewhere, `cd "$(some command)"`, a glob, `--git-dir`) and the repository has more than one worktree, the commit is refused with a message that asks for `cd <path> && git commit …` or `git -C <path> commit …`. Not followed: a script the command runs or sources, a directory an interpreter changes to, and the place a shell function is called from.
- **Test runs.** With more than one worktree, a green test run counts only for a commit in the tree it ran in ([#421](https://github.com/JJChill/agent-skills/issues/421)). `probity-claude` passes the transcript it hands Probity as `PROBITY_SESSION_TRANSCRIPT`, and the green gate reads from it the folder each call started in. See [`requireGreenTestRun()`](rules.md#requiregreentestrun).
- **Relative paths.** It passes the session's cwd to the screen as `PROBITY_SESSION_CWD`, so relative paths in a command resolve from where the command runs.

### A broken config stays fixable

Probity loads `probity.config.*` on every call, and blocks every call when the load throws, including the edit that would fix the config. A config edited in two steps, a use before its import, locks the agent out until a person reverts the file.

- **Edits are checked first.** For an Edit or Write to the config Probity would load, `probity-claude` loads the after-state first, from a scratch copy beside the config, and blocks the edit if it wouldn't load.
- **An already-broken config.** If the config already fails to load, edits to it aren't blocked (the normal permission flow decides), and every other deny names the file to fix.

### A crash or a long run blocks the call

Claude Code lets a call through when its hook exits with a status other than 0 or 2, or runs past its hook timeout ([hooks reference](https://code.claude.com/docs/en/hooks)). Without the wrapper, a Probity crash or a judge that hangs skips every rule; with the bare `probity` bin, `"onFailure": "block"` is the only protection.

- **No verdict.** When Probity in any tree is killed by a signal, or exits with another status without printing a deny, `probity-claude` denies the call. The reason names the tree, the signal or status, and the end of Probity's stderr, and gives the command that shows the failure. An error in the wrapper itself is denied the same way, and so is the wrapper ending before it gave a verdict, such as a config edit whose new content never finishes loading. A child that answered and exited keeps its verdict even when a process it started still holds its output pipe; the wrapper waits a second for the pipe, then stops the processes in Probity's process group.
- **Stdout noise.** When a rule writes to stdout around Probity's deny (a stray `console.log`), the host can't parse the output, so `probity-claude` finds the deny in it, prints it alone, and moves the rest to stderr. Any other response found in noise is left where it is. When the noise holds more than one deny, the last one wins, so a rule that prints hook responses to stdout (a deny-shaped debug line, say) can block a call Probity allowed.
- **A deadline.** The runs get 540 seconds from when the wrapper started, below Claude Code's 600-second default. Set `PROBITY_CLAUDE_TIMEOUT_S` to a plain number of seconds from 1 to 2,147,483 to change it; anything else means the default. Past the deadline the wrapper stops the processes in Probity's process group, and denies the call with a reason that says to retry it. A deny that one tree gave in time still stands. If anything else in the wrapper, such as the check of a config edit, is still waiting 3 seconds after the deadline, the call is denied too; a synchronous loop can't be stopped that way, and only `"onFailure": "block"` covers it.
- **A hook `timeout`.** Keep `PROBITY_CLAUDE_TIMEOUT_S` at most 595 seconds with Claude Code's default hook timeout, and at least 5 seconds below any `timeout` the project sets: stopping the process groups takes up to a second, and the backstop fires 3 seconds after the deadline. Otherwise Claude Code gives up on the hook first and lets the call through. Above 595, the wrapper writes a one-line warning to stderr on every call.
- **Judges see the deadline.** Probity's children get it as `PROBITY_HOOK_DEADLINE_MS` (epoch milliseconds), so a judge chain can leave time for a fallback. When the host has already set an earlier one, as the Kiro shim does, that one is used and left as it is. It counts only as a plain integer later than the moment the wrapper started; anything else is ignored. If it has already passed when the runs would start, the call is denied without starting them.

## Capturing what the judge said

Add `--debug <path>` to the hook command, or set `PROBITY_DEBUG=<path>` on it, to append each hook payload, response and rule trace to a file. Both work, and a non-empty flag wins when both are set. A relative path is kept in the project directory, and its folder must exist. When the judge answers in a malformed format twice, the response quotes its output in full, so the log holds what an issue report needs.

`probity-claude` writes the log itself: it gives Probity a private file for each run and appends each entry to your log after the run. An existing log must be a regular file you own with one link. A symlink, a hard link, a named pipe or a directory at that path is refused with one line on stderr, such as `probity-claude: the debug log /path/to/link.jsonl was not written: open failed: ELOOP`, and the verdict is unchanged. A new log is created with mode `0600`. Each entry is one append, so two sessions can write to one file without breaking each other's lines. An empty `--debug ""` or `PROBITY_DEBUG` means no log.

## Decision log

Apart from the debug log, `probity-claude` writes one short line per hook call to a decision log outside the repository, on by default. It holds the decision, the rule or step that made it and the time it took, never the code. `PROBITY_DECISION_LOG=off` on the hook command turns it off. See [the decision log](options.md#decision-log).
