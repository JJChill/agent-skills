# skill-load record hook

Records which skills a Claude Code session actually loads, one JSON line per load, in a local file. A project can then see which skills its sessions use, and later changes to how skills reach the agent can be measured against it (#261).

## What it records

The plugin registers `hooks/skill-load-record.sh` (via `hooks/hooks.json`) on two events:

- `PostToolUse` on the `Skill` tool: the agent loaded a skill. Recorded as `"via": "skill-tool"`.
- `UserPromptSubmit`: a prompt that starts with one of this plugin's commands or skills, typed with or without the prefix (`/agent-skills:spec` or `/spec`). Recorded as `"via": "typed-command"`, always with the `agent-skills:` prefix so it lines up with Skill-tool records. Other slash words (`/model`, `/tmp is full`) are not recorded. A bare name that another plugin or the project also defines is counted as this plugin's. A typed plugin command does not also call the Skill tool, so it is not counted twice.

The Skill-tool record covers every skill the agent loads, from any plugin; only the typed-command record is limited to this plugin. Only the skill name is stored, never the tool's arguments or the rest of the prompt.

Each line:

```json
{"time":"2026-12-10T11:19:07Z","harness":"claude-code","session":"<session id>","worktree":"/path/to/repo","skill":"agent-skills:idea-refine","via":"skill-tool"}
```

`worktree` is the git top level of the session's working directory, or the directory itself outside a repository.

## Where it goes

`$XDG_STATE_HOME/agent-skills/skill-loads.jsonl`, or `~/.local/state/agent-skills/skill-loads.jsonl` when `XDG_STATE_HOME` is unset, empty or relative (the XDG spec says to ignore a relative value, which would otherwise put the record inside the project). The file stays on your machine; nothing is sent anywhere. It is outside any worktree, so removing a worktree keeps its history.

- **Modes.** The lines hold project paths and session ids. Each write sets the directory to 0700 and the file to 0600, correcting a wider mode left by anything else. When they are missing, `mkdir -p` may also create `~/.local` and `~/.local/state`, as 0700.
- **Ownership.** Nothing is written when the `agent-skills` directory or the file belongs to another user.
- **Size.** Nothing trims the file; a line is about 150–250 bytes, depending mostly on the length of the worktree path.
- **Uninstalling.** The file stays when the plugin is uninstalled. Delete it with `rm -r ~/.local/state/agent-skills` (or under your `XDG_STATE_HOME`).

```bash
jq -r '.skill' ~/.local/state/agent-skills/skill-loads.jsonl | sort | uniq -c | sort -rn
```

### Cloud sessions: a directory that outlives the session

In a cloud session `~/.local/state` is on the container's disk and is gone when the session ends. Set `AGENT_SKILLS_LOAD_DIR` to an absolute path in a folder that persists, such as a Claude project's shared folder (`/mnt/project-files/skill-loads`), in the cloud environment's settings. Then:

- Each session writes its own file, `<session id>.jsonl`, in that directory, and nothing goes to the default record. A shared folder can be written by several threads at once, and one file per session means they never append to the same file. A session id that is not plain letters, digits, `_` or `-` is written as `unknown-session.jsonl`.
- The directory is created when missing, but its parent never is: in a session without the shared folder, nothing is recorded rather than a stray copy made elsewhere.
- The directory is not required to belong to the current user, and modes are set where the file system allows. A shared mount (the project folder is rclone) reports another owner and ignores `chmod`, so anyone with access to that folder can read the lines.
- A relative value is ignored, as a relative `XDG_STATE_HOME` is. A symlinked directory or a symlink or FIFO at the session's file means nothing is written.

```bash
cat /mnt/project-files/skill-loads/*.jsonl | jq -r '.skill' | sort | uniq -c | sort -rn
```

## Turning it off

Recording is on by default. Set `AGENT_SKILLS_SKILL_LOADS=off` in the environment Claude Code starts from to turn it off; unset or empty counts as on. The default is the `default_state=on` line in the script.

## Guarantees

- It prints nothing, so it adds nothing to the session's context or screen.
- It always exits 0, so it cannot block a prompt or a tool call.
- It runs only from the installed plugin (`${CLAUDE_PLUGIN_ROOT}`), never from a script in the project.
- Claude Code gives each run 5 s. A run that takes longer is stopped and the session carries on, so that load goes unrecorded (Claude Code's hook behaviour, not tested here).
- It appends only to a regular file. A symlink or a FIFO at the record path, or a symlinked `agent-skills` directory, means nothing is written.
- A Skill-tool name is stored only when it is 1–128 letters, digits, `:`, `.`, `_` or `-`, starting with a letter or digit.
- It needs `jq`; without it, nothing is recorded.
- One run takes about 15–35 ms on a prompt that is not a skill load and about 60–85 ms on a load.

## Notes

- `worktree` comes from `git rev-parse --show-toplevel` in the session's directory, which a repository's own git config (such as `core.worktree`) can change. Treat it as a label, not proof of where the session ran.

## Unverified

- Whether a Skill call made inside a subagent reaches the hook.
- How the hook behaves in an interactive session: it was checked only in headless runs (`claude -p`).

## Kiro

Kiro loads are not recorded. On kiro-cli 3.x a skill load is a `load_resource` tool call with the id `skill::<name>`, so a `preToolUse` hook could see it; recording it is future work.

## Testing

```bash
bash hooks/skill-load-record-test.sh
```

When developing the plugin from a checkout, start Claude Code with `claude --plugin-dir /path/to/agent-skills` so the hooks run from the checkout.

Expected output: `skill-load record OK`.
