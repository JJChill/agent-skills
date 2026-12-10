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

`${XDG_STATE_HOME:-~/.local/state}/agent-skills/skill-loads.jsonl`. The file stays on your machine; nothing is sent anywhere. It is outside any worktree, so removing a worktree keeps its history. The directory is created as 0700 and the file as 0600, since the lines hold project paths and session ids. Nothing trims the file; a line is about 150–250 bytes, depending mostly on the length of the worktree path.

```bash
jq -r '.skill' ~/.local/state/agent-skills/skill-loads.jsonl | sort | uniq -c | sort -rn
```

## Turning it off

Recording is on by default. Set `AGENT_SKILLS_SKILL_LOADS=off` in the environment Claude Code starts from to turn it off. The default is the `default_state=on` line in the script.

## Guarantees

- It prints nothing, so it adds nothing to the session's context or screen.
- It always exits 0, so it cannot block a prompt or a tool call.
- It appends only to a regular file. A symlink or a FIFO at the record path, or a symlinked `agent-skills` directory, means nothing is written.
- It needs `jq`; without it, nothing is recorded.
- One run takes about 15–35 ms on a prompt that is not a skill load and about 60–85 ms on a load.

## Unverified

- Whether a Skill call made inside a subagent reaches the hook.
- How the hook behaves in an interactive session: it was checked only in headless runs (`claude -p`).

## Kiro

Kiro loads are not recorded. On kiro-cli 3.x a skill load is a `load_resource` tool call with the id `skill::<name>`, so a `preToolUse` hook could see it; recording it is future work.

## Testing

```bash
bash hooks/skill-load-record-test.sh
```

Expected output: `skill-load record OK`.
