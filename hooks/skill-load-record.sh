#!/bin/bash
# agent-skills skill-load record (PostToolUse on Skill, UserPromptSubmit)
#
# Appends one JSON line per skill load to a local file, so a project can
# see which skills its sessions actually load. Two ways a skill reaches
# a Claude Code session are recorded:
#   - the agent calls the Skill tool        -> "via": "skill-tool"
#   - the user types a slash command first  -> "via": "typed-command"
#
# It prints nothing (UserPromptSubmit stdout would enter the context),
# never blocks, and always exits 0: a hook that exits 2 on
# UserPromptSubmit would erase the prompt. See hooks/SKILL-LOAD-RECORD.md.

trap 'exit 0' EXIT
# The lines hold project paths and session ids: directory 0700, file 0600.
umask 077

# On unless AGENT_SKILLS_SKILL_LOADS=off; unset or empty means the
# default. To make recording opt-in, change "on" to "off" here;
# AGENT_SKILLS_SKILL_LOADS=on then enables it.
default_state=on
[ "${AGENT_SKILLS_SKILL_LOADS:-$default_state}" = "on" ] || exit 0

command -v jq >/dev/null 2>&1 || exit 0

input=$(cat) || exit 0

load=$(printf '%s' "$input" | jq -c '
  if .hook_event_name == "PostToolUse" and .tool_name == "Skill"
     and ((.tool_input.skill // "") | type == "string"
          and test("^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$")) then
    {skill: .tool_input.skill, via: "skill-tool"}
  elif .hook_event_name == "UserPromptSubmit"
     and ((.prompt // "") | type == "string" and test("^/[A-Za-z0-9][A-Za-z0-9:._-]*(\\s|$)")) then
    {skill: (.prompt | capture("^/(?<n>[^\\s]+)").n), via: "typed-command"}
  else empty end' 2>/dev/null) || exit 0
[ -n "$load" ] || exit 0

# A typed command counts only when it is one of this plugin's commands or
# skills, so "/tmp is full" or "/model" is not recorded. It is stored with
# the plugin prefix to line up with Skill-tool records.
if [ "$(printf '%s' "$load" | jq -r '.via')" = "typed-command" ]; then
  root="$(cd "$(dirname "$0")/.." && pwd)" || exit 0
  plugin=$(jq -r '.name // empty' "$root/.claude-plugin/plugin.json" 2>/dev/null)
  [ -n "$plugin" ] || plugin=agent-skills
  name=$(printf '%s' "$load" | jq -r '.skill')
  name="${name#"$plugin":}"
  case "$name" in
    '' | *[!A-Za-z0-9_-]*) exit 0 ;;
  esac
  [ -f "$root/.claude/commands/$name.md" ] || [ -f "$root/commands/$name.md" ] \
    || [ -f "$root/skills/$name/SKILL.md" ] || exit 0
  load=$(jq -cn --arg skill "$plugin:$name" '{skill: $skill, via: "typed-command"}') || exit 0
fi

session=$(printf '%s' "$input" | jq -r '.session_id // ""' 2>/dev/null)
cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null)
[ -n "$cwd" ] || cwd="${CLAUDE_PROJECT_DIR:-$PWD}"
worktree=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || worktree="$cwd"

line=$(printf '%s' "$load" | jq -c \
  --arg time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg session "$session" \
  --arg worktree "$worktree" \
  '{time: $time, harness: "claude-code", session: $session, worktree: $worktree} + .' 2>/dev/null) || exit 0

# AGENT_SKILLS_LOAD_DIR, when absolute, names a directory that outlives
# the session (a cloud project's shared folder). Each session gets its own
# file there, so threads writing at once never share one file. The
# directory is created but never its parent, and it is not required to be
# ours: a shared mount such as rclone reports another owner and ignores
# chmod. A relative value is ignored, as XDG_STATE_HOME's is below.
load_dir="${AGENT_SKILLS_LOAD_DIR:-}"
case "$load_dir" in
  /*)
    load_dir="${load_dir%/}"
    [ -L "$load_dir" ] && exit 0
    [ -d "$(dirname "$load_dir")" ] || exit 0
    [ -d "$load_dir" ] || mkdir "$load_dir" 2>/dev/null || exit 0
    [ -d "$load_dir" ] && [ ! -L "$load_dir" ] || exit 0
    chmod 700 "$load_dir" 2>/dev/null
    case "$session" in
      '' | *[!A-Za-z0-9_-]*) name=unknown-session ;;
      *) name="$session" ;;
    esac
    file="$load_dir/$name.jsonl"
    if [ -e "$file" ] || [ -L "$file" ]; then
      [ -f "$file" ] && [ ! -L "$file" ] || exit 0
    fi
    printf '%s\n' "$line" >> "$file" 2>/dev/null
    chmod 600 "$file" 2>/dev/null
    exit 0
    ;;
esac

# The XDG spec says to ignore a relative XDG_STATE_HOME; honouring it
# would put the record inside the project, where it could be committed.
state="${XDG_STATE_HOME:-}"
case "$state" in
  /*) ;;
  *) [ -n "${HOME:-}" ] || exit 0; state="$HOME/.local/state" ;;
esac
dir="$state/agent-skills"
file="$dir/skill-loads.jsonl"
[ -L "$dir" ] && exit 0
mkdir -p "$dir" 2>/dev/null || exit 0
[ -O "$dir" ] || exit 0
chmod 700 "$dir" 2>/dev/null || exit 0
# Append only to a regular file that is not a symlink and is ours:
# opening a FIFO for writing would block until a reader appeared.
if [ -e "$file" ] || [ -L "$file" ]; then
  [ -f "$file" ] && [ ! -L "$file" ] && [ -O "$file" ] || exit 0
fi

printf '%s\n' "$line" >> "$file" 2>/dev/null
chmod 600 "$file" 2>/dev/null
exit 0
