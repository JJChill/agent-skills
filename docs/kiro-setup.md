# Kiro Setup

This guide explains how to run the Agent Skills framework under **Kiro CLI**
with the same mechanical enforcement the Claude Code integration gets from
[Probity](https://github.com/nizos/probity): spec-first acceptance tests,
no fixed sleeps, TDD on production writes, and a commit gate that blocks an
unverified tree.

Kiro already supports skills (`.kiro/skills/`) and `AGENTS.md`. What it does
*not* get out of the box is the Probity guardrail, because Probity ships
vendor adapters for `claude-code`, `codex`, and `github-copilot` — but not
Kiro. This integration closes that gap with a thin translation shim, so one
`probity.config.ts` enforces both agents.

Assets live in [`hooks/probity/kiro/`](../hooks/probity/kiro/):

| File | Role |
|------|------|
| `probity-kiro.sh` | preToolUse shim: translates a Kiro tool event to Probity's claude-code contract and back |
| `probity-kiro-translate.py` | `event` (Kiro event → claude payload) and `reason` (deny → reason) helpers |
| `probity-kiro-decision-log.py` | writes the decision-log lines the shim writes itself (see [the decision log](../hooks/probity/docs/options.md#lines-the-kiro-shim-writes)) |
| `kiro-transcript-to-claude.py` | transduces Kiro's session JSONL to the Anthropic shape Probity's history rules read |
| `skill-activation-forced-eval.sh` | userPromptSubmit hook that forces explicit skill evaluation each turn |
| `kiro-agent.template.json` | agent config template wiring the skills, permission rules and both hooks |

---

## How it works (and why a shim)

The two agents disagree on the hook contract in three ways the shim reconciles:

1. **No Kiro vendor in Probity.** Rather than fork Probity, the shim maps
   Kiro's tool events onto the `claude-code` payload Probity already
   understands. Non-mutating tools (reads) are allowed immediately without
   paying Node startup.
   - **kiro-cli 3.x** (V3 engine, from 0.4.62; #176):
     - `fs_write` {path, text} → `Write`.
     - `str_replace` → `Edit`.
     - `fs_append` → `Write` of the file on disk plus the text, with the
       newline Kiro adds.
     - `delete_file` → `Bash` `rm -- <file>`.
     - `execute_bash`, `execute_pwsh`, `run_command`, and a
       `control_*_process` `start` → `Bash`, judged in the call's own `cwd`.
     - Any other tool Kiro files as a write (`edit_code`, `semantic_rename`,
       `smart_relocate`, `create_hook`) is **blocked**, since the shim can't
       express it to Probity. A translator failure is blocked too.
   - **kiro-cli 2.x:**
     - `fs_write` (create / strReplace / insert) → `Write` / `Edit`.
     - `shell` → `Bash`.

2. **Block signalling is inverted.** Probity's `claude-code` path signals a
   block by printing a deny JSON to stdout and exiting **0**. Kiro blocks a
   tool when the hook exits **2**, returning stderr to the model. The shim
   converts the former into the latter.

3. **History lives in a different place.** Probity's stateful rules (the
   commit green-gate, the TDD RED-before-GREEN judge) reconstruct
   conversation history from a transcript. Claude Code passes a
   `transcript_path`; Kiro persists a differently-shaped JSONL of its own:
   - **kiro-cli 3.x:** `~/.kiro/sessions/<workspace>/sess_<id>/messages.jsonl`,
     found from the hook event's `session_id`.
   - **kiro-cli 2.x:** `~/.kiro/sessions/cli/<id>.jsonl`, found from
     `KIRO_SESSION_ID`.

   The transducer rewrites either into the Anthropic message shape Probity's
   reader expects, and the shim passes it as `transcript_path`. It maps
   shell calls to `Bash`, so the green-gate can see `xcodebuild … test`
   output. It also rewrites a 3.x shell result ("…\n\nExit Code: N") into
   2.x's exit-status envelope.

**Fail-safe posture:** a genuine rule violation blocks (exit 2). An
unparseable event is *allowed* (exit 0) with nothing on stderr, so a tooling bug never
wedges a session — the commit green-gate remains the correctness backstop.
A missing Probity install does not allow: in a worktree without
`node_modules` the shim uses the main worktree's install, and when Probity is
installed nowhere it blocks every call except the `npm ci` that fixes it
(from 0.4.22).

**Alternative considered — a native Kiro vendor in Probity.** Cleaner
long-term, but it lives in a third-party package (`@nizos/probity`) and would
need upstreaming. The shim keeps the integration in this framework, which is
also where the `probity.config.*.ts` presets and rules already live, so a fix
made here when the dev cycle exposes a gap stays in one place.

---

## Prerequisites

- Kiro CLI installed.
- The project already uses this framework's Probity setup for Claude Code:
  `@nizos/probity` and `@jjchill/probity-rules` installed (`npm install`), and
  a `probity.config.ts` created from one of the package's preset templates.
  The Kiro shim reuses that exact config — it does not add a second rule set.
- `python3` on PATH (used by the shim and transducer).

---

## Installation

Run from the project root.

### 1. Make the skills discoverable

Kiro loads skills from `.kiro/skills/`. Copy this framework's `skills/`
directory in and keep the copy out of git. Run this from the project's root
directory, with `SRC` set to the `skills/` directory of your checkout of this
repository or of the plugin:

```bash
SRC=/path/to/agent-skills/skills
DEST=.kiro/skills
while [ "${DEST%/}" != "$DEST" ]; do DEST=${DEST%/}; done  # never rm a link's target
if [ ! -f "$SRC/test-driven-development/SKILL.md" ]; then
  echo "SRC is not this framework's skills/ directory; nothing changed." >&2
elif [ "$(git rev-parse --show-toplevel 2>/dev/null)" != "$(pwd -P)" ]; then
  echo "Run this from the project's root directory; nothing changed." >&2
elif case "$DEST" in .kiro/?*) false ;; *) true ;; esac || [ "${DEST#*..}" != "$DEST" ]; then
  echo "DEST must be a directory under .kiro/; nothing changed." >&2
elif [ -d "$DEST" ] && [ ! -L "$DEST" ] && [ ! -f "$DEST/.agent-skills-copy" ]; then
  echo "$DEST holds other skills; set DEST to another directory. Nothing changed." >&2
elif mkdir -p .kiro && rm -rf "$DEST.new" && cp -RL "$SRC" "$DEST.new" \
     && touch "$DEST.new/.agent-skills-copy"; then
  rm -rf "$DEST" && mv "$DEST.new" "$DEST"
  entry="${DEST#.kiro/}/"
  if ! grep -qxF "$entry" .kiro/.gitignore 2>/dev/null; then
    [ -s .kiro/.gitignore ] && [ -n "$(tail -c 1 .kiro/.gitignore)" ] && echo >> .kiro/.gitignore
    printf '%s\n' "$entry" >> .kiro/.gitignore
  fi
else
  rm -rf "$DEST.new"
  echo "Copy failed; $DEST unchanged." >&2
fi
```

The command changes nothing unless `SRC` is this framework's `skills/`
directory, the current directory is the root of a git repository, and
`DEST` is a directory under `.kiro/`. It copies into `$DEST.new` first
(`cp -RL`, so a `SRC` that is itself a link is copied as files) and
replaces `$DEST` only once that copy is complete, and only when `$DEST` is
missing, a symlink, or a copy this command made (it leaves a
`.agent-skills-copy` marker). It strips trailing slashes from `DEST`:
`rm -rf .kiro/skills/` on an old symlink would delete the directory the
link points to, not the link. Run it again to refresh the copy after
updating this framework. Each worktree needs its own copy, since an ignored
directory is not checked out into a new one.

If `.kiro/skills` already holds the project's own skills, the command
stops. Set `DEST=.kiro/agent-skills` instead and add
`skill://.kiro/agent-skills/*/SKILL.md` to each agent's `resources`, next
to the entry for the project's own skills.

Don't use a symlink to a directory outside the project. In headless runs on
kiro-cli 3.10.1, a skill loads through such a link, but reading any other
file through it is refused (`Blocked by a permission rule (deny filesystem
matching "**") … Source: kiro-scope:workspace-escape`), so a skill's
`references/` can't be opened. Interactive sessions were not tested and may
ask instead. A copy of `skills/` carries each skill's `references/shared/`
with it. A few skills also link to `../../agents/` or `../../hooks/`, which
a copy doesn't include; those links point at this repository's personas and
Probity docs.

### 2. Install the hooks

Copy the shim files from the installed `@jjchill/probity-rules` package's `kiro/` directory:

```bash
mkdir -p .kiro/hooks
cp node_modules/@jjchill/probity-rules/kiro/probity-kiro.sh            .kiro/hooks/
cp node_modules/@jjchill/probity-rules/kiro/probity-kiro-translate.py  .kiro/hooks/
cp node_modules/@jjchill/probity-rules/kiro/probity-kiro-decision-log.py .kiro/hooks/
cp node_modules/@jjchill/probity-rules/kiro/kiro-transcript-to-claude.py .kiro/hooks/
cp node_modules/@jjchill/probity-rules/kiro/skill-activation-forced-eval.sh .kiro/hooks/
chmod +x .kiro/hooks/*.sh .kiro/hooks/*.py
```

The shim resolves the repo root from its own location (`.kiro/hooks/../..`)
and runs `node_modules/.bin/probity-claude` (or `node_modules/.bin/probity` on an
install without it), so no path edits are needed.
Once these are installed, `/probity-update` refreshes them automatically whenever
the package ships changes — you don't need to repeat this step by hand.
Replace the shim files together, never one at a time. An older
`probity-kiro.sh` beside a newer `probity-kiro-translate.py` still gives
the same verdicts, but it exports no hook id, so the shim's own
decision-log lines and the wrapper's no longer share an `id`, its
not-installed path writes no line, and its "gave no verdict" message
still says the shim log records each outcome, which is no longer true.
Without `probity-kiro-decision-log.py` the shim works as before and
writes no decision-log lines of its own.

### 3. Add the agent

Copy the template and fill in the placeholders:

```bash
mkdir -p .kiro/agents
cp node_modules/@jjchill/probity-rules/kiro/kiro-agent.template.json \
   .kiro/agents/<agent-name>.json
```

Then edit `.kiro/agents/<agent-name>.json`:

- **`name`** — replace `REPLACE_WITH_AGENT_NAME`. To *override* a global
  default agent, use the **same name** as the global one (a local
  `.kiro/agents/<name>.json` takes precedence over `~/.kiro/agents/<name>.json`).
  Otherwise pick any name and select it with `/agent`.
- **`description`** — replace the `REPLACE:` text.
- **`resources`** — `docs/GLOSSARY.md` is optional; remove it if the project
  has none. Keep `file://AGENTS.md` and `skill://.kiro/skills/*/SKILL.md`.
- **`prompt`** — optionally name the specific skills that govern the project's
  workflow, so the per-turn evaluation has a strong prior.
- **`permissions`** — keep these rules as they are. Checked in headless
  runs on kiro-cli 3.10.1:
  - **`skill` allow.** Loading a skill is a `load_resource` call, which a
    non-interactive run (`kiro-cli chat --no-interactive`) refuses unless a
    `skill` rule allows it. The rule allows only ids in Kiro's resource
    catalogue (`skill::<name>`); a file path given as an id is refused.
    Interactive sessions were not tested and may ask instead.
  - **`fs_read` and `fs_write`.** They mirror `toolsSettings`. kiro-cli
    converts `toolsSettings` into such rules only for an agent file with no
    `permissions`, so without them a headless run refuses reads in the
    workspace. If you change `toolsSettings`, change the rules to match.
  - **Deny rules.** Writes are denied to `.kiro/` (at the root and in any
    subdirectory), `.git`, and `probity.config.*`, so an agent that reads
    hostile text can't rewrite the hooks that judge it, its own agent file,
    git hooks or the Probity config; reads of `.env` files are denied. A
    mixed-case path such as `.KIRO/` was refused as well. The matching
    `toolsSettings` `deniedPaths` keep kiro-cli 2.x to the same limits (not
    tested on 2.x).

Nothing else needs changing: the `userPromptSubmit` and `preToolUse` hook
commands already point at the scripts you copied in step 2.

---

## Verification

1. Start Kiro in the project and run `/hooks`. You should see one
   `userPromptSubmit` entry and two `preToolUse` entries, with matchers
   `write` and `shell`. These work on both versions:
   - **kiro-cli 3.x** matches a hook by a tool's capability tag. `write`
     covers every write tool (`fs_write`, `str_replace`, `fs_append`,
     `delete_file`, …) and `shell` covers every shell tool.
   - **Don't add per-tool matchers next to these.** A 3.x write would
     match both entries and be judged twice.
   - **kiro-cli 3.x ignores `timeout_ms`** in an agent file. A hook gets
     60 s, and one that runs longer **lets the call through**. On a 3.x
     event the shim gives Probity 55 s (`PROBITY_KIRO_TIMEOUT_S`, keep it
     below 60) and blocks a call it hasn't judged by then. A judge that
     often takes longer, such as Opus at high effort on big prompts,
     shows up as those blocks.
2. Confirm the deterministic wall blocks. Feed a synthetic event straight to
   the shim (this needs no model call):

   ```bash
   ROOT="$PWD"
   printf '%s' "{\"hook_event_name\":\"preToolUse\",\"cwd\":\"$ROOT\",\"tool_name\":\"fs_write\",\"tool_input\":{\"command\":\"create\",\"path\":\"$ROOT/<your-acceptance-dir>/Probe.swift\",\"content\":\"Thread.sleep(forTimeInterval: 1)\"}}" \
     | bash .kiro/hooks/probity-kiro.sh; echo "exit=$?"
   ```

   Expect `exit=2` and the fixed-waits reason on stderr. A read event, or a
   write no rule matches, should print nothing and `exit=0`.
3. Confirm every Kiro agent in `.kiro/agents/` can load this framework's
   skills. For each agent file, check that:
   - one of its `skill://` resources reaches a copy of this framework's
     skills, such as `.kiro/skills/test-driven-development/SKILL.md`. A glob
     that reaches only the project's own skills loads none of these.
   - its `permissions.rules` include `{"capability": "skill", "match":
     ["*"], "effect": "allow"}`. Without it, headless runs load no skill.

   `/probity-update` checks the same two things for each agent that lists
   a `skill://` resource or runs this framework's hooks, and also warns
   about a `.kiro/skills` symlink to a directory outside the project.
4. Confirm the transducer emits valid JSONL against a real session:

   ```bash
   python3 .kiro/hooks/kiro-transcript-to-claude.py \
     ~/.kiro/sessions/<workspace>/sess_<id>/messages.jsonl | head   # 3.x
   python3 .kiro/hooks/kiro-transcript-to-claude.py \
     ~/.kiro/sessions/cli/<some-session-id>.jsonl | head           # 2.x
   ```

---

## The session transcript

On each call the shim makes a private directory with `mktemp -d`
(`$TMPDIR/probity-kiro-transcript.XXXXXX`, mode 700). The helper creates
`transcript.jsonl` in it with one exclusive open and writes the transduced
session through that descriptor, so nothing another process puts at the
name is opened, followed or waited on. Probity reads the file by its path,
and the shim removes it and the directory when the hook ends. It removes
the file only if it is still the one it created and the directory only if
it is empty, and never follows a symlink at the directory's name.

The helper opens the session file without blocking and uses it only when
it is a regular file, as the old shim's `[ -f ]` check did: a named pipe,
a device or a directory there gives no transcript, at once. A session line
over 16 MiB is skipped as malformed, so the step never holds more than that
of one line. So is a line the helper can't read (nested too deeply, or a
field of an unexpected type): it is left out, and the lines around it are
kept. The transcript is not cut: it holds the whole transduced session, as
before. A long session is handled as before too: with `probity-claude`,
Probity is given the newest 32 MiB of whole lines, and with the bare
`probity` bin a transcript over 100 MiB is refused with the "start a new
session" block.

The shim blocks the call, before Probity runs, when:

- **the directory** is a symlink, not a directory, belongs to another
  user, or can be opened by anyone else;
- **something is already at the file's name** (a named pipe, a symlink,
  a hard link to another file);
- **the file or the directory was replaced** while the transcript was
  written, since Probity would then read something else. A change to the
  file's contents after the write, through the same file, is not
  detected;
- **the write failed once the file existed**, for example on a full temp
  volume;
- **the step is still running 10 s after the hook started**, for example
  because something holds the session file. Probity's deadline (55 s by
  default) is counted from the same start, so the block still lands well
  inside kiro-cli 3.x's 60 s. On a long session the deadline is what
  bounds the step: it took about 2.2 s on a 50 MB session on a loaded
  machine, so a session over roughly 200 MB can pass 10 s, which blocks
  the call with this reason;
- **the step ended any other way**: killed by a signal, a `python3` that
  can't be run, or an older `probity-kiro-translate.py` beside the shim
  that has no transcript step (run `/probity-update`).

The agent sees one line on stderr that says which of these happened. The
line names neither the call's input nor a path. The decision log records
the block with `by` `probity-kiro:transcript`. Only another process
changing the shim's temp files or holding the session file, a write error
on the temp volume or the step dying without a result, a session too large
to transduce in 10 s, a signal, a `python3` that can't be run, or
mismatched helper files causes these blocks; a session line the helper
can't read is skipped, not blocked on. The racing processes are the same
ones that [the shim's old log](#the-shims-old-log) section describes.

A `SIGHUP`, `SIGINT` or `SIGTERM` to the shim blocks the call too: the
shim exits 2 once the step it is running returns, and the clean-up runs
then. The clean-up ignores those signals, so one that arrives during it
can't turn a block into another exit, which Kiro would treat as a warning
and let the call through. A signal to the transcript step alone stops its
child, and the shim blocks on the step's exit.

No session file, or one that can't be opened or is not a regular file,
gives no transcript, as before. Probity then judges the call without
history (see [Limitations](#limitations) for what each rule does then).

---

## The shim's old log

`PROBITY_KIRO_LOG` is deprecated. The
[decision log](../hooks/probity/docs/options.md#decision-log) now records
every judged call under Kiro, including the outcomes only the
shim sees, such as its own timeout (see
[Lines the Kiro shim writes](../hooks/probity/docs/options.md#lines-the-kiro-shim-writes)).

Set to a path, `PROBITY_KIRO_LOG` still gets the shim's old line there,
one JSON line per judged call, and it rolls over to `.1` at 5 MB. Unset,
empty or `off`, nothing is written: the shim no longer writes
`<tmpdir>/probity-kiro-judge/shim-log.jsonl`. A folder an older release
left there is not touched. You can remove the old `shim-log.jsonl` by
hand; `kiroJudge` still keeps its working directory and `judge-chain.json`
in that folder. A line in the old log can quote the code being judged, so
keep a named log outside the repository.

The log is written after Probity's deadline, and kiro-cli 3.x lets a call
through once its hook has run 60 s, so a log write that blocked would turn
a deny into an allow. The shim refuses the log, and drops the record,
when:

- **the directory** is a symlink, is not a directory, belongs to another
  user, or is group- or world-writable. That includes `/tmp` itself, which
  is world-writable with the sticky bit: put the log in a directory of
  your own, such as one under the project with mode 755. The shim never
  changes a directory you chose.
- **the file** is not a regular file (a named pipe, a device), belongs to
  another user, or has more than one link. The shim opens it without
  following a symlink and without waiting for a named pipe's reader, and
  stops the write after 0.5 s. Rotation renames the log only when it
  passes the same checks. A rename that fails (a directory at `.1`) is
  reported on stderr, and the record is still appended.

When it drops a record, the shim says so on stderr, with the log's path
and the reason (never the call's input). Kiro returns a hook's stderr to
the model when the hook exits 2, so the model sees the notice when the
call is blocked. What kiro-cli does with the stderr of a hook that exits
0 is not established here, so don't count on anyone seeing the notice
for an allowed call. The verdict is unaffected either way.

**Keep agents out of the log directory.** The agent being judged runs as
you, so these checks stop it redirecting a log but not deleting or
filling it. An agent held to a shell allowlist can't reach the directory.
For any agent with a free-form shell and a deny list, add the directory
of your `PROBITY_KIRO_LOG`, if you set one, to that agent's denied shell
commands. A deny list on a free-form shell can be worked around, so treat
it as a stopgap. The template in step 3 has no shell rules, so it has
nothing to add.

The log directory is not the only way in. An agent that can start a
process that outlives its shell call (a background job, `nohup`, a
detached process) can stall any hook from outside it: by stopping the
hook's process with `SIGSTOP`, or by racing files the hook creates in
`$TMPDIR`. kiro-cli 3.x lets a call through once its hook has run 60 s,
so a stalled hook fails open. No check inside the hook prevents that.
Only a shell allowlist that leaves out such commands does (or kiro-cli
failing closed on a slow hook, which 3.x does not do).

## The debug log

Probity's debug log appends one line per judged call with the payload,
the response and each rule's trace. `probity-judge-report` reads it, and
also reads the decision log, which needs no setting (see
[the judge time report](../hooks/probity/docs/options.md#judge-time-report-probity-judge-report)).
Under Kiro, turn it on with `PROBITY_DEBUG` in front of both `preToolUse`
hook commands in the project's agent file, `.kiro/agents/<agent-name>.json`:

```json
{
  "matcher": "write",
  "command": "PROBITY_DEBUG=.probity/debug.jsonl bash \"$( (git rev-parse --show-toplevel 2>/dev/null || echo \"$PWD\") )/.kiro/hooks/probity-kiro.sh\"",
  "timeout_ms": 300000
}
```

Do the same for the `shell` entry. The hook command runs in a shell (it
uses `$(...)`), so the variable reaches the shim, and the shim passes its
environment on to `probity-claude`, which writes the log. A relative path
is kept in the project root. Its folder must exist, so run `mkdir -p
.probity`, and add `.probity/debug.jsonl` to `.gitignore`, since the log
holds the code being written. The agent file is the project's own, so
`/probity-update` leaves the setting alone. Don't edit the copied
`probity-kiro.sh` for this: `/probity-update` replaces the copy whenever
the package's file changes.

`probity-claude` writes each entry itself. The file must be a regular
file you own with one link; a symlink, a hard link, a named pipe or a
directory there is refused, and the verdict is unchanged. The wrapper
says so on stderr, but the shim drops the wrapper's stderr, so under Kiro
a refused debug log shows nothing: if the log stays empty, check the
path with `ls -l`. A new file is created with
mode 600. Claude Code and Kiro sessions can share one file.

**The decision log.** `probity-claude` also writes one line per call to
the decision log, which is on by default (see
[the decision log](../hooks/probity/docs/options.md#decision-log)). The
shim exports `PROBITY_HARNESS=kiro`, unless the hook command already sets
`PROBITY_HARNESS`, and its start time as `PROBITY_KIRO_HOOK_STARTED`, which
the wrapper also takes as the mark of a Kiro call, so the hook commands
need no setting for the label. The shim also exports one `PROBITY_HOOK_ID`
per call, so the line the wrapper writes and any line the shim writes
itself share an `id`. With the `kiro` label a line keeps the first 500
characters of a deny reason by default; put
`PROBITY_DECISION_LOG_REASONS=0` in front of the hook commands to keep
none. The shim's own lines never keep reason text.
`PROBITY_DECISION_LOG=off` turns the decision log off for the wrapper and
the shim.

---

## Limitations

- **History rules need a session transcript.** When the shim finds no session
  file (no `session_id` in the event or `KIRO_SESSION_ID`, or the file is
  missing, can't be opened or is not a regular file), it omits
  `transcript_path`, and Probity's history-based rules see no history,
  exactly as Probity does for Claude Code without a transcript. The commit
  green-gate and the characterization check then block (they find no run
  to allow the call with). The extraction check falls back to the TDD
  judge. The TDD judge is asked without the session, so its refactor-phase
  check, which needs the previous green step, cannot fire, and whether it
  reads an empty session as "no failing test yet" is up to the model. The
  deterministic rules (sleeps, UI-mechanics location, spec-backed test,
  glossary/parity gates) are unaffected.
- **Tool-name coverage is scoped to the mutating tools.** The `write` and
  `shell` matchers gate every write and shell tool on both versions. MCP
  tools and other built-ins are allowed. Widen the matchers if
  a project needs more.
- **Parity, not replacement.** Keep the Claude Code `.claude/settings.json`
  hook if you use both agents; they share the one `probity.config.ts`.
