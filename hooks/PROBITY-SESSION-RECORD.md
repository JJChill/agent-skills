# Probity session record hook

Gives Probity's history rules a session history where Claude Code keeps no transcript in the machine the hooks run on (#338).

## Why

Probity's history rules read the session transcript named by the hook payload's `transcript_path`: the green-test commit gate (`requireGreenTestRun`), the TDD judge, the characterization marker, the review-record checks. A claude.ai cloud *project thread* keeps that transcript in the host. The path names a file that never exists in the container, so the rules saw an empty session, and the commit gate denied every commit, even right after a green run.

## What it does

The plugin registers `hooks/probity-session-record.mjs` (via `hooks/hooks.json`) on `PostToolUse` (every tool), `PostToolUseFailure` and `UserPromptSubmit`. In a cloud session (`CLAUDE_CODE_REMOTE` is `true`, which Claude Code sets there), when the payload's transcript file is missing, it appends the call to a substitute transcript, in the transcript's own format:

- a tool call: one `tool_use` line (tool name and input) and one `tool_result` line (Bash stdout and stderr, a read file's content, or the response as JSON; a failed call's error, marked `is_error`). Outputs over 64 KB keep their first 16 KB and their last 48 KB, where test summaries are.
- a prompt: one user `text` line.

`probity-claude` (probity-rules 0.4.78 and later) reads the record when the transcript is missing, so the rules see the session's runs. From 0.4.84 it does so only in a cloud session too, and never under Kiro. When the transcript exists, or outside a cloud session, the hook writes nothing and `probity-claude` reads the transcript as before. The gates are unchanged: a commit still needs a green matching run after the last change, and a failed run after a green one still counts as red.

## Where it goes

`$PROBITY_SESSION_RECORD_DIR` when set to an absolute path, else `<claude config>/probity/session-record/`, where `<claude config>` is `$CLAUDE_CONFIG_DIR` (absolute) or `~/.claude`. One file per session, `<session_id>.jsonl`, and one per sub-agent, `<session_id>.agent-<agent_id>.jsonl`. The directory is kept `0700` and each file `0600`. Nothing is sent anywhere.

- **Trust.** The record is written by your own user, as a local transcript is, so an agent with a free-form shell could write to it. In a cloud session the rules give it the same trust they give a transcript. From 0.4.84 `probity-claude` ignores the record outside a cloud session, and one that is not a regular `0600` file with one link, owned by the user the hook runs as.
- **Size.** Nothing trims the file. `probity-claude` reads only the newest 32 MiB of one over 100 MiB, as it does a transcript.
- **Old local files.** Before plugin 0.6.51 the hook also wrote outside cloud sessions, and left the first prompt of a new session there, because Claude Code creates the transcript file after that prompt (#383). From probity-rules 0.4.84 nothing reads those files on a local machine, so you can delete the `session-record` directory.
- **A container of your own** with no transcript: set `CLAUDE_CODE_REMOTE=true` in the environment Claude Code starts in, so both this hook and `probity-claude` see it. Setting it on the `probity-claude` command alone is no longer enough. Any other tool that reads the variable will also treat the session as a cloud one.
- **Off.** `PROBITY_SESSION_RECORD=off` in the environment turns the hook off.

It prints nothing, never blocks a call or a prompt, and always exits 0.

## Test

```bash
node --test hooks/probity-session-record.test.mjs
```

The wrapper side is tested in `hooks/probity/scripts/probity-claude.test.mjs`, which also checks that both name the same file.
