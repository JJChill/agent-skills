# Kiro CLI enforcement assets

Run this framework under **Kiro CLI** with the same Probity guardrail the
Claude Code integration gets. Probity has no native Kiro vendor, so these
files translate between Kiro's hook contract and Probity's `claude-code`
contract.

| File | Role |
|------|------|
| `probity-kiro.sh` | preToolUse shim (event translation + deny→exit 2) |
| `probity-kiro-translate.py` | `event` / `reason` translation helpers, `install` check |
| `probity-kiro-decision-log.py` | writes the decision-log lines the shim writes itself |
| `kiro-transcript-to-claude.py` | Kiro session JSONL → Anthropic JSONL (for history rules) |
| `skill-activation-forced-eval.sh` | userPromptSubmit skill-activation hook |
| `kiro-agent.template.json` | agent config template (skills, permission rules, both hooks) |

The shim asks the judge the config's `ai` sets. The templates set
`claudeJudge({ model: 'claude-opus-5-5' })`, which runs on the Claude login. To judge
on kiro-cli as well, set `ai: judgeChain([kiroJudge(), claudeJudge({ model: 'claude-opus-5-5' })])` in
`probity.config.ts` (see `hooks/PROBITY.md`, "Choosing the AI judge"). The
judge runs a no-tool, no-hook agent, so it never triggers this shim.

In a worktree beside the main checkout (`git worktree add ../<name>`) with
no `node_modules` of its own, the shim runs the main worktree's Probity on
this worktree's config, which loads the main worktree's packages through
`NODE_PATH`. When Probity is installed nowhere, the shim blocks every call
with "Run npm ci in <tree>", except that install command. Up to 0.4.21 it
allowed every call in that case, so the rules were off without a trace.

From 0.4.23 the shim runs `probity-claude` (the bare `probity` bin when an
older install lacks it), so Kiro gets the same worktree handling as Claude
Code: a call is judged in the worktree it targets, including a shell write
into another worktree by path, and an edit that would break the config is
blocked before it lands.

**Background jobs.** kiro-cli 3.x turns a shell call that runs past 60
seconds into a background job. From 0.4.87 the shim reads the job's result
from the session event Kiro writes when it ends, so a long test run counts
for the commit gate and for releasing a marker. Until then it counts as
neither green nor red. A process started with `control_bash_process` never
counts, so run tests with the shell tool. A job counts from when the command started, so rerun
the tests if you changed code while they ran.

Kiro keeps each job's output under `~/.kiro/sessions/`, outside the
workspace, and gives the agent the result in a notification. The template
doesn't allow reading those files. To allow it, add this to the agent's
`permissions.rules`. It covers the output of every session, in any project.
Kiro's docs show `~/` in a pattern but don't say how it expands, so try it
first:

```json
{ "capability": "fs_read", "match": ["~/.kiro/sessions/**/tool-outputs/**"], "effect": "allow" }
```

**The decision log.** `probity-claude` writes one decision-log line per
judged call. For the outcomes it never sees (the shim's own timeout, a call
the shim can't translate, an edit to a file that never appeared, Probity
installed nowhere, the bare `probity` bin), the shim writes the line
itself through `probity-kiro-decision-log.py`, after the verdict, in a
process it does not wait for. The shim exports one `PROBITY_HOOK_ID` per
call, so both lines share an `id`, and `PROBITY_HARNESS=kiro` unless the
hook command sets it. Without `probity-kiro-decision-log.py` the shim
writes no lines of its own and nothing else changes. See
[Lines the Kiro shim writes](../docs/options.md#lines-the-kiro-shim-writes).

**The shim's old log.** `PROBITY_KIRO_LOG` is deprecated. Set to a path,
it still gets one line per judged call. Unset, nothing is written: the
shim no longer writes `<tmpdir>/probity-kiro-judge/shim-log.jsonl`. The
log is written after Probity's deadline, and
kiro-cli 3.x lets a call through once its hook has run 60 s, so a write
that blocks would turn a deny into an allow (#268). The shim therefore
writes it only when the directory is a real directory you own that no
group or other user can write (so not `/tmp` itself), and the file is a
regular file of yours with one link. It opens the file without following
a symlink or waiting on a named pipe, and stops the write after 0.5 s.
Anything else drops the record, and the shim says why on stderr, which
Kiro shows the model when the call is blocked. An agent with a free-form
shell can still delete or fill the log, so deny that agent's shell the log
directory (see [`docs/kiro-setup.md`](../../../docs/kiro-setup.md#the-shims-old-log)).

**The debug log.** Probity's debug log is turned on with
`PROBITY_DEBUG=.probity/debug.jsonl` in front of the two `preToolUse`
hook commands in the project's agent file, not by editing the copied
`probity-kiro.sh`, which `/probity-update` replaces. The shim passes the
variable on to `probity-claude`, which writes the log under the project
root. See [`docs/kiro-setup.md`](../../../docs/kiro-setup.md#the-debug-log),
which also covers the decision log's `harness` label under Kiro.

**Setup:** see [`docs/kiro-setup.md`](../../../docs/kiro-setup.md).

These are copy-in artifacts (like the `probity.config.*.ts` presets): install
them into a project's `.kiro/`. This directory is the single source of truth —
fix Kiro-integration issues here, then re-copy.
