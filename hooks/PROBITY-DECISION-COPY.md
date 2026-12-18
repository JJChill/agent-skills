# Probity decision copy hook

Keeps a cloud session's Probity decision lines after the session ends, so denials from cloud threads can be counted with the rest (hq#33).

## Why

`probity-claude` writes one short line per hook call to its [decision log](probity/docs/options.md#decision-log), under `~/.local/state/probity/decisions/<repository key>/`. In a cloud session that folder is on the container's disk and is deleted with the session, so a weekly review only ever saw the Mac's denials. The log itself can't be pointed at a claude.ai project's shared folder: that folder is an rclone mount that reports another owner and ignores `chmod`, and the decision log refuses a folder it does not own.

## What it does

The plugin registers `hooks/probity-decision-copy.mjs` (via `hooks/hooks.json`) on `Stop` (the end of each turn) and `SessionEnd`. When `AGENT_SKILLS_DECISION_DIR` is an absolute path, it reads this session's lines from every repository's log in the default location and writes them to:

```
$AGENT_SKILLS_DECISION_DIR/<repository>/<session id>.jsonl
```

- **Rewritten, not appended.** Each run writes the session's whole set to a scratch file and renames it over the copy, so the copy holds each line once and a turn's end is never half-written. One file per session means two threads never write the same file.
- **`<repository>`** is the lower-cased name of the origin remote of the checkout the log belongs to, found among the git checkouts up to four levels under `$CLAUDE_PROJECT_DIR` (the name HQ's Mac evidence export uses). Two checkouts of one repository share a file. A log it can't match is named by its own label, lower-cased.
- **No paths, no reason text.** `reason` is dropped. `file` and each `writes` entry become `h:` and 12 hex digits of a SHA-256 over the session id and the path, so the report can still match a denied file with the next write to it inside the session, and nothing matches across sessions. The rest of the line is as the decision log wrote it: no code, no command, a deny reason only as `reasonHash` and `reasonLen`.
- **Safe defaults.** Unset or relative, nothing is copied. The folder is created when missing, but its parent never is, so a session without the shared folder writes nothing. A symlinked folder is refused. Only the default log location is read (`$XDG_STATE_HOME` or `~/.local/state`); a `PROBITY_DECISION_LOG` set elsewhere is not copied.

It prints nothing, never blocks, and always exits 0. Claude Code gives each run 10 s.

## Setting it up

In the cloud environment's settings, set:

```
AGENT_SKILLS_DECISION_DIR=/mnt/project-files/probity-decisions
```

## Reading it

From any checkout with `@jjchill/probity-rules` installed:

```bash
npx probity-judge-report /mnt/project-files/probity-decisions/<repository> --json --since <date>
```

It gives the same report as the decision log on a Mac.

## Test

```bash
node --test hooks/probity-decision-copy.test.mjs
```
