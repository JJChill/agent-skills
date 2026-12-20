#!/bin/bash
# skill-load-record-test.sh - Tests for the skill-load record hook

set -euo pipefail

# The hook reads these from the environment. A caller that has them set
# (cloud project threads set AGENT_SKILLS_LOAD_DIR and
# AGENT_SKILLS_DECISION_DIR) would send records to its own folder instead
# of the fixtures below, failing the test and polluting that folder.
unset AGENT_SKILLS_LOAD_DIR AGENT_SKILLS_DECISION_DIR AGENT_SKILLS_SKILL_LOADS

script="$PWD/hooks/skill-load-record.sh"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

state="$tmp_dir/state"
record="$state/agent-skills/skill-loads.jsonl"
repo="$tmp_dir/repo"
mkdir -p "$repo/sub"
git -C "$repo" init -q

fail() { echo "FAIL: $1" >&2; exit 1; }

# Runs the hook with $1 as stdin; fails on any stdout or a non-zero exit.
run() {
  local out
  out=$(printf '%s' "$1" | (umask 022; XDG_STATE_HOME="$state" bash "$script")) || fail "hook exited non-zero for: $1"
  [ -z "$out" ] || fail "hook printed output: $out"
}

# GNU form first: GNU stat takes -f as "file system" and prints that before failing.
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

lines() { if [ -f "$record" ]; then wc -l < "$record" | tr -d ' '; else echo 0; fi; }

skill_payload="{\"hook_event_name\":\"PostToolUse\",\"session_id\":\"s1\",\"cwd\":\"$repo/sub\",\"tool_name\":\"Skill\",\"tool_input\":{\"skill\":\"agent-skills:test-driven-development\",\"args\":\"\"}}"
typed_payload="{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"s2\",\"cwd\":\"$repo\",\"prompt\":\"/agent-skills:spec a login page\"}"

# A Skill tool call is recorded with its name and the git top level.
run "$skill_payload"
[ "$(lines)" = 1 ] || fail "Skill call not recorded"
jq -e --arg wt "$(git -C "$repo" rev-parse --show-toplevel)" '
  .skill == "agent-skills:test-driven-development" and .via == "skill-tool"
  and .harness == "claude-code" and .session == "s1" and .worktree == $wt
  and (.time | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T"))' "$record" >/dev/null \
  || fail "Skill record fields wrong: $(cat "$record")"

# A typed slash command is recorded as a typed command.
run "$typed_payload"
[ "$(lines)" = 2 ] || fail "typed command not recorded"
tail -n 1 "$record" | jq -e '.skill == "agent-skills:spec" and .via == "typed-command" and .session == "s2"' >/dev/null \
  || fail "typed command record wrong: $(tail -n 1 "$record")"

# Created as 0700 / 0600 even under a permissive umask (the runs above use 022).
[ "$(mode "$state/agent-skills")" = 700 ] \
  || fail "record directory is not 0700"
[ "$(mode "$record")" = 600 ] \
  || fail "record file is not 0600"

# A plugin command or skill typed without the prefix is stored with it.
prompt() { printf '{"hook_event_name":"UserPromptSubmit","session_id":"s3","cwd":"/","prompt":"%s"}' "$1"; }
run "$(prompt '/spec a login page')"
run "$(prompt '/test-driven-development')"
[ "$(lines)" = 4 ] || fail "unprefixed plugin command or skill not recorded"
tail -n 2 "$record" | jq -se '.[0].skill == "agent-skills:spec" and .[1].skill == "agent-skills:test-driven-development"
  and all(.[]; .via == "typed-command")' >/dev/null || fail "unprefixed names not stored with the prefix: $(tail -n 2 "$record")"

# Slash words that are not this plugin's commands or skills.
run "$(prompt '/tmp is full, why?')"
run "$(prompt '/model')"
run "$(prompt '/agent-skills:no-such-skill')"
run "$(prompt '/other-plugin:spec')"
run "$(prompt '/agent-skills:..')"
run "$(prompt '/hooks')"
[ "$(lines)" = 4 ] || fail "a slash word that is not a plugin command was recorded: $(tail -n 1 "$record")"

# Not skill loads: another tool, a plain prompt, a prompt that starts
# with a path, malformed input, an empty skill name.
run '{"hook_event_name":"PostToolUse","session_id":"s","cwd":"/","tool_name":"Bash","tool_input":{"command":"ls"}}'
run '{"hook_event_name":"UserPromptSubmit","session_id":"s","cwd":"/","prompt":"please run /agent-skills:spec"}'
run '{"hook_event_name":"UserPromptSubmit","session_id":"s","cwd":"/","prompt":"/Users/me/file.txt is broken"}'
run '{"hook_event_name":"PostToolUse","tool_name":"Skill","tool_input":{"skill":""}}'
run 'not json'
run ''
[ "$(lines)" = 4 ] || fail "a non-load was recorded: $(cat "$record")"

# AGENT_SKILLS_SKILL_LOADS=off turns recording off.
out=$(printf '%s' "$skill_payload" | AGENT_SKILLS_SKILL_LOADS=off XDG_STATE_HOME="$state" bash "$script")
[ -z "$out" ] && [ "$(lines)" = 4 ] || fail "recording not turned off"

# Without jq the hook records nothing and still exits 0 silently.
nojq="$tmp_dir/nojq-bin"
mkdir -p "$nojq"
for tool in cat git date mkdir; do ln -s "$(command -v "$tool")" "$nojq/$tool"; done
out=$(printf '%s' "$skill_payload" | PATH="$nojq" XDG_STATE_HOME="$state" "$(command -v bash)" "$script") \
  || fail "hook exited non-zero without jq"
[ -z "$out" ] && [ "$(lines)" = 4 ] || fail "hook recorded or printed without jq"

# A symlink at the record path is not followed.
other="$tmp_dir/other-state"
mkdir -p "$other/agent-skills"
target="$tmp_dir/target.txt"
: > "$target"
ln -s "$target" "$other/agent-skills/skill-loads.jsonl"
out=$(printf '%s' "$skill_payload" | XDG_STATE_HOME="$other" bash "$script") || fail "hook failed on symlink"
[ -z "$out" ] && [ ! -s "$target" ] || fail "hook wrote through a symlink"

# A FIFO at the record path neither blocks the hook nor receives a line.
fifo_state="$tmp_dir/fifo-state"
mkdir -p "$fifo_state/agent-skills"
mkfifo "$fifo_state/agent-skills/skill-loads.jsonl"
printf '%s' "$skill_payload" | XDG_STATE_HOME="$fifo_state" bash "$script" &
pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.1
done
if kill -0 "$pid" 2>/dev/null; then
  kill "$pid" 2>/dev/null || true
  fail "hook blocked on a FIFO at the record path"
fi
wait "$pid" || fail "hook exited non-zero on a FIFO"

# A wider mode on an existing directory or file is corrected.
wide="$tmp_dir/wide-state"
mkdir -p "$wide/agent-skills"
chmod 755 "$wide/agent-skills"
: > "$wide/agent-skills/skill-loads.jsonl"
chmod 644 "$wide/agent-skills/skill-loads.jsonl"
printf '%s' "$skill_payload" | XDG_STATE_HOME="$wide" bash "$script"
[ "$(mode "$wide/agent-skills")" = 700 ] || fail "existing directory mode not corrected"
[ "$(mode "$wide/agent-skills/skill-loads.jsonl")" = 600 ] || fail "existing file mode not corrected"
[ "$(wc -l < "$wide/agent-skills/skill-loads.jsonl" | tr -d ' ')" = 1 ] || fail "no line after correcting modes"

# A Skill-tool name is stored only when it looks like a skill name.
names="$tmp_dir/names-state"
skill_named() { printf '{"hook_event_name":"PostToolUse","session_id":"s","cwd":"/","tool_name":"Skill","tool_input":{"skill":%s}}' "$1"; }
for bad in '"has space"' '"line\nbreak"' '"esc\u001b[31m"' '"-leading-dash"' "\"$(printf 'a%.0s' $(seq 1 129))\"" '42'; do
  printf '%s' "$(skill_named "$bad")" | XDG_STATE_HOME="$names" bash "$script" || fail "hook failed on $bad"
done
[ ! -s "$names/agent-skills/skill-loads.jsonl" ] || fail "a malformed skill name was stored: $(cat "$names/agent-skills/skill-loads.jsonl")"
printf '%s' "$(skill_named "\"other-plugin:$(printf 'b%.0s' $(seq 1 114))\"")" | XDG_STATE_HOME="$names" bash "$script"
[ "$(wc -l < "$names/agent-skills/skill-loads.jsonl" | tr -d ' ')" = 1 ] || fail "a 128-character prefixed name was not stored"

# A relative XDG_STATE_HOME is ignored: the record goes under HOME.
home="$tmp_dir/home"
mkdir -p "$home" "$tmp_dir/project"
(cd "$tmp_dir/project" && printf '%s' "$skill_payload" | HOME="$home" XDG_STATE_HOME="relative-state" bash "$script")
[ ! -e "$tmp_dir/project/relative-state" ] || fail "relative XDG_STATE_HOME was used"
[ -s "$home/.local/state/agent-skills/skill-loads.jsonl" ] || fail "record not written under HOME"

# AGENT_SKILLS_LOAD_DIR writes one file per session in that directory,
# for a shared folder that outlives the session (cloud project threads).
# Nothing goes to the default record.
shared="$tmp_dir/shared"
mkdir -p "$shared"
load_dir="$shared/skill-loads"
default_state="$tmp_dir/default-state"
in_dir() { printf '%s' "$2" | AGENT_SKILLS_LOAD_DIR="$1" XDG_STATE_HOME="$default_state" bash "$script"; }
out=$(in_dir "$load_dir" "$skill_payload") || fail "hook failed with AGENT_SKILLS_LOAD_DIR"
[ -z "$out" ] || fail "hook printed output with AGENT_SKILLS_LOAD_DIR: $out"
in_dir "$load_dir" "$skill_payload"
in_dir "$load_dir" "$typed_payload"
[ "$(wc -l < "$load_dir/s1.jsonl" | tr -d ' ')" = 2 ] || fail "session s1 not recorded in its own file"
[ "$(wc -l < "$load_dir/s2.jsonl" | tr -d ' ')" = 1 ] || fail "session s2 not recorded in its own file"
jq -e '.skill == "agent-skills:spec" and .session == "s2"' "$load_dir/s2.jsonl" >/dev/null \
  || fail "per-session record wrong: $(cat "$load_dir/s2.jsonl")"
[ ! -e "$default_state/agent-skills" ] || fail "AGENT_SKILLS_LOAD_DIR also wrote the default record"

# A shared mount may report another owner and ignore chmod (rclone does):
# the configured directory is the user's choice, so ownership is not required.
# Simulating another owner needs root (cloud sessions run as root).
if [ "$(id -u)" = 0 ] && id nobody >/dev/null 2>&1; then
  foreign="$shared/foreign"
  mkdir -p "$foreign"
  printf '%s\n' '{"skill":"earlier"}' > "$foreign/s1.jsonl"
  chown nobody "$foreign" "$foreign/s1.jsonl"
  in_dir "$foreign" "$skill_payload"
  [ "$(wc -l < "$foreign/s1.jsonl" | tr -d ' ')" = 2 ] || fail "a load directory owned by another user was not written"
fi

# A session id that is not a plain name is not used as a file name.
in_dir "$load_dir" '{"hook_event_name":"PostToolUse","session_id":"../escape","cwd":"/","tool_name":"Skill","tool_input":{"skill":"x"}}'
in_dir "$load_dir" '{"hook_event_name":"PostToolUse","cwd":"/","tool_name":"Skill","tool_input":{"skill":"y"}}'
[ ! -e "$shared/escape.jsonl" ] || fail "session id escaped the load directory"
[ "$(cat "$load_dir"/unknown-session.jsonl | wc -l | tr -d ' ')" = 2 ] \
  || fail "unusable session ids not recorded under unknown-session"

# The directory itself is created, but never its parent: a path set for
# project threads must not invent the shared folder elsewhere.
in_dir "$tmp_dir/missing-parent/skill-loads" "$skill_payload"
[ ! -e "$tmp_dir/missing-parent" ] || fail "parent of AGENT_SKILLS_LOAD_DIR was created"

# A relative AGENT_SKILLS_LOAD_DIR is ignored; the default record is used.
(cd "$tmp_dir/project" && printf '%s' "$skill_payload" | AGENT_SKILLS_LOAD_DIR="rel-loads" XDG_STATE_HOME="$default_state" bash "$script")
[ ! -e "$tmp_dir/project/rel-loads" ] || fail "relative AGENT_SKILLS_LOAD_DIR was used"
[ -s "$default_state/agent-skills/skill-loads.jsonl" ] || fail "relative AGENT_SKILLS_LOAD_DIR did not fall back to the default"

# A symlinked load directory is not followed.
ln -s "$tmp_dir/target-dir" "$shared/linked"
mkdir -p "$tmp_dir/target-dir"
in_dir "$shared/linked" "$skill_payload"
[ -z "$(ls -A "$tmp_dir/target-dir")" ] || fail "hook wrote through a symlinked load directory"

echo "skill-load record OK"
