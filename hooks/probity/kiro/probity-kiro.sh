#!/usr/bin/env bash
#
# Probity <-> Kiro PreToolUse shim.
#
# Probity (github.com/nizos/probity) ships vendor adapters for
# claude-code, codex, and github-copilot -- but not Kiro. This shim lets
# the SAME probity.config.ts enforce a consuming iOS project's workflow under Kiro
# by translating between Kiro's hook contract and the claude-code one:
#
#   1. Kiro fires `preToolUse` with an event JSON on stdin:
#        {"hook_event_name":"preToolUse","cwd":..,"tool_name":"fs_write",
#         "tool_input":{...}}
#      and BLOCKS a tool when the hook exits 2 (STDERR is returned to the LLM).
#
#   2. Probity's claude-code vendor expects a Claude-shaped payload
#        {"tool_name":"Write|Edit|Bash|..","tool_input":{..},"cwd":..,
#         "transcript_path":..}
#      and signals a block by printing a deny JSON to stdout with exit 0:
#        {"hookSpecificOutput":{"permissionDecision":"deny",
#         "permissionDecisionReason":"Probity: ..."}}
#
# The event<->payload and response<->reason translation lives in
# probity-kiro-translate.py (kept out of this script so stdin pipes
# cleanly). We attach a transduced transcript so history-based rules
# (green-gate, TDD) work, then convert a deny response into `exit 2`.
#
# Fail-safe posture: a genuine rule violation blocks (exit 2). An event the
# shim can't parse ALLOWS (exit 0), with nothing on STDERR, so a tooling bug never
# wedges the session; the commit green-gate remains the correctness backstop.
# Once a call is known to need judging, every failure blocks: a call the
# translator can't express, Probity running past the deadline, and Probity
# or the shim's run step failing without a verdict (#213).
# A HUP, INT or TERM to the shim blocks as well (exit 2, once the current
# step returns), since Kiro treats any other exit as a warning (#306).
# A missing Probity install is different: allowing would switch every rule off
# without a trace (issue #90). In a worktree without node_modules the shim
# uses the main worktree's install; when Probity is installed nowhere it
# blocks every call except the package install that fixes it.

set -u

# kiro-cli 3.x times the hook from its start, so the deadline does too.
export PROBITY_KIRO_HOOK_STARTED="$(date +%s)"
# One id for this hook call, so the wrapper's decision line and any line the
# shim writes itself carry the same one (#267). bash 5.1 has SRANDOM; macOS's
# bash 3.2 does not, and its RANDOM is a 15-bit generator with a 32-bit seed,
# so the id there is the start time, the process id and 12 random bits: two
# calls share one only in the same second with the same process id. No
# process is started for it. The shell's version decides, not whether
# SRANDOM is set: before 5.1 an exported SRANDOM is an ordinary variable.
if [ "${BASH_VERSINFO[0]:-0}" -gt 5 ] || { [ "${BASH_VERSINFO[0]:-0}" -eq 5 ] && [ "${BASH_VERSINFO[1]:-0}" -ge 1 ]; }; then
  printf -v PROBITY_HOOK_ID '%08x%08x' "$SRANDOM" "$SRANDOM"
else
  printf -v PROBITY_HOOK_ID '%08x%05x%03x' "$PROBITY_KIRO_HOOK_STARTED" "$(($$ % 1048576))" "$((RANDOM % 4096))"
fi
export PROBITY_HOOK_ID
export PROBITY_HARNESS="${PROBITY_HARNESS:-kiro}"
# When each step before Probity finishes, for the decision line's kiro.stages:
# a stall before Probity starts is then traced to a step (#200, #267). bash 5
# gives microseconds; macOS's bash 3.2 falls back to whole seconds.
STAGES=""
stage() { STAGES="${STAGES:+$STAGES }$1=${EPOCHREALTIME:-$(date +%s)}"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
BIN_DIR="$ROOT/node_modules/.bin"
# A worktree beside the main checkout (`git worktree add ../<name>`) carries
# this shim but usually no node_modules: run the main worktree's Probity, and
# let this tree's config import the main worktree's packages through
# NODE_PATH (consulted only after this tree's own node_modules).
if [ ! -x "$BIN_DIR/probity" ] && command -v git >/dev/null 2>&1; then
  MAIN_TREE="$(git -C "$ROOT" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
  if [ -n "$MAIN_TREE" ] && [ -x "$MAIN_TREE/node_modules/.bin/probity" ]; then
    BIN_DIR="$MAIN_TREE/node_modules/.bin"
    export NODE_PATH="${NODE_PATH:+$NODE_PATH:}$MAIN_TREE/node_modules"
  fi
fi
# probity-claude (from @jjchill/probity-rules) runs Probity in the worktree a
# call targets, including a shell write into another worktree by path, and
# guards edits to the config; the bare probity bin is the fallback for an
# install without it.
stage worktree
PROBITY="$BIN_DIR/probity-claude"
[ -x "$PROBITY" ] || PROBITY="$BIN_DIR/probity"
TRANSLATE="$SCRIPT_DIR/probity-kiro-translate.py"
TRANSDUCER="$SCRIPT_DIR/kiro-transcript-to-claude.py"

EVENT="$(cat)"
stage input

# Probity discovers probity.config.ts and node_modules from cwd.
cd "$ROOT" 2>/dev/null || true

# --- Transcript: transduce Kiro's session JSONL to the Anthropic shape ----
# kiro-cli 2.x keeps it at ~/.kiro/sessions/cli/$KIRO_SESSION_ID.jsonl;
# 3.x at ~/.kiro/sessions/<workspace>/sess_<id>/messages.jsonl, named by
# the event's session_id (#176). The helper finds either, and writes the
# transcript into a private directory: it creates the file there itself,
# with one exclusive open, so nothing another process puts at a temp name
# is opened, followed or waited on (#306). It stops 10 s after the hook's
# start. No session file, or one that can't be opened or is not a regular
# file, gives no transcript, as before (exit 1); every other exit of the
# step blocks the call: a refusal or a failure once the file exists (3),
# the deadline (124), a signal (128 + its number), an older helper
# without the step (64), a python3 that can't be run (126, 127) or any
# other exit. The traps are set first, so a signal at any point
# after mktemp still removes what this step made, and only that. Kiro
# blocks a call only on exit 2, so a signal to the shim exits 2, and the
# clean-up ignores the signals, so one during it can't change that.
TRANSCRIPT_DIR=""
TRANSCRIPT_ID=""
TRANSCRIPT_TMP=""
cleanup() {
  trap '' HUP INT TERM
  [ -n "$TRANSCRIPT_DIR" ] && python3 "$TRANSLATE" transcript-clean "$TRANSCRIPT_DIR" "$TRANSCRIPT_ID" </dev/null >/dev/null 2>&1
}
trap cleanup EXIT
trap 'exit 2' HUP INT TERM
if command -v python3 >/dev/null 2>&1; then
  # Trailing X's only: BSD/macOS mktemp substitutes a run of X's solely when
  # it ends the template. mktemp -d makes the directory with mode 0700.
  TRANSCRIPT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/probity-kiro-transcript.XXXXXX" 2>/dev/null)" || TRANSCRIPT_DIR=""
fi
if [ -n "$TRANSCRIPT_DIR" ]; then
  TRANSCRIPT_ID="$(printf '%s' "$EVENT" | python3 "$TRANSLATE" transcript "$TRANSCRIPT_DIR")"
  TRANSCRIBED=$?
  TRANSCRIPT_ID="${TRANSCRIPT_ID%%[!0-9:]*}"
  if [ "$TRANSCRIBED" -eq 0 ]; then
    TRANSCRIPT_TMP="$TRANSCRIPT_DIR/transcript.jsonl"
  elif [ "$TRANSCRIBED" -ne 1 ]; then
    # On 3 and 124 the step said why on stderr.
    case "$TRANSCRIBED" in
      3|124) ;;
      64) echo "Probity: the Kiro shim's transcript step ended with exit 64 and wrote no session history for Probity, so it blocks this call. The helpers beside the shim are older than it: run /probity-update." >&2 ;;
      126|127) echo "Probity: the Kiro shim could not run python3 for its transcript step (exit $TRANSCRIBED), so it blocks this call." >&2 ;;
      *) echo "Probity: the Kiro shim's transcript step ended without a result (exit $TRANSCRIBED), so it blocks this call. Retry it; if it happens again, run /probity-update." >&2 ;;
    esac
    # Probity never ran, so the shim's own decision line records the
    # block, after the verdict.
    { printf '%s' "$EVENT" | PROBITY_KIRO_STAGES="$STAGES" python3 "$TRANSLATE" note error probity-kiro:transcript infra; } </dev/null >/dev/null 2>&1 &
    exit 2
  fi
fi
export TRANSCRIPT_TMP
stage transcript

# --- Translate the Kiro event to a claude-code payload --------------------
# Empty stdout == non-mutating tool (or unparseable) -> allow, skip probity.
# A non-zero exit is a write or shell tool the translator can't express, or
# a translator failure: blocked, since allowing would skip every rule.
PAYLOAD="$(printf '%s' "$EVENT" | PROBITY_KIRO_STAGES="$STAGES" python3 "$TRANSLATE" event)"
TRANSLATED=$?
stage translate
if [ "$TRANSLATED" -ne 0 ]; then
  printf '%s\n' "${PAYLOAD:-Probity: the Kiro shim could not translate this call (exit $TRANSLATED), so it is blocked.}" >&2
  exit 2
fi
if [ -z "$PAYLOAD" ]; then
  exit 0
fi

if [ ! -x "$PROBITY" ]; then
  # The decision line for this outcome is written once the verdict is out, by
  # a background step that holds none of the hook's output, so the host
  # waits for nothing (#267).
  if printf '%s' "$PAYLOAD" | python3 "$TRANSLATE" install; then
    { printf '%s' "$PAYLOAD" | PROBITY_KIRO_STAGES="$STAGES" python3 "$TRANSLATE" note allow probity-kiro:no-probity infra; } </dev/null >/dev/null 2>&1 &
    exit 0
  fi
  echo "Probity: not installed in $ROOT, so no rule can judge this call. Run npm ci in $ROOT." >&2
  { printf '%s' "$PAYLOAD" | PROBITY_KIRO_STAGES="$STAGES" python3 "$TRANSLATE" note error probity-kiro:no-probity infra; } </dev/null >/dev/null 2>&1 &
  exit 2
fi

# --- Invoke Probity and translate its response to Kiro's exit codes -------
# kiro-cli 3.x lets a call through when its hook runs past 60 s, so on a
# 3.x event Probity gets a deadline below that and a late verdict blocks.
# Probity sees the deadline too, so kiroJudge leaves time for a fallback
# judge; the block reason names the judge the call was waiting on (#200).
# Every judged call gets a decision line (#267): the wrapper writes it, and
# the run step writes one itself only when the wrapper could not (the
# shim's deadline, its own error, the bare probity bin, a wrapper that died
# without a verdict). PROBITY_KIRO_LOG, when set to a path, still gets the
# shim's old line. The run step drops Probity's stderr but passes on its
# own, which says when that log could not be written (#268): on a block,
# Kiro returns it to the model with the reason.
DEADLINE="$(printf '%s' "$EVENT" | python3 "$TRANSLATE" deadline)"
stage deadline
RESPONSE="$(printf '%s' "$PAYLOAD" | PROBITY_KIRO_STAGES="$STAGES" python3 "$TRANSLATE" run "${DEADLINE:-0}" "$PROBITY" --agent claude-code)"
RAN=$?
if [ "$RAN" -eq 124 ]; then
  printf '%s\n' "${RESPONSE:-Probity took longer than ${DEADLINE}s to judge this call, so the shim blocks it. Retry it.}" >&2
  exit 2
fi
REASON="$(printf '%s' "$RESPONSE" | python3 "$TRANSLATE" reason)"

if [ -n "$REASON" ]; then
  printf '%s\n' "$REASON" >&2
  exit 2
fi
# Probity, or the shim's run step, failed without a verdict: allowing would
# skip every rule (#213).
if [ "$RAN" -ne 0 ]; then
  echo "Probity: Probity ended with exit $RAN and gave no verdict, so the shim blocks this call. Retry it; if this keeps happening, check the Probity install in $ROOT. The decision log records each outcome." >&2
  exit 2
fi

exit 0
