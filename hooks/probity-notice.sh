#!/bin/bash
# agent-skills Probity notice (SessionStart)
#
# Probity (hooks/PROBITY.md) only enforces the config of the project
# Claude Code was opened on: its PreToolUse hook lives in that
# project's .claude/settings.json and finds probity.config.* by
# searching upward from $CLAUDE_PROJECT_DIR. A session opened on a
# parent folder of several repositories loads none of their hooks; the
# plugin's router (probity-route.mjs) then judges each call with the
# owning repository's config. This hook lists those repositories when
# configs exist below the project but not at it, and names any whose
# packages are missing.
#
# When the project has a config at its root, with .git or .claude
# beside it as for configs below, the hook states the
# shell-write rule (forbidShellWritesToScopedFiles) in about 50 words,
# so each context pays that once. Claude Code runs SessionStart hooks
# on startup, resume, clear and after a compaction, and the denial
# repeated once per context: in one project over nine weeks, 74 of 105
# context windows met at least one, and 69 of 91 repeat denials came
# after a compaction (#266). A config whose text holds
# `shellWriteScreen: false` and does not name withShellWriteScreen gets
# nothing, nor does a project with no config anywhere.
#
# When it prints, the output is the standard SessionStart envelope
#   {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "..."}}

dir="${CLAUDE_PROJECT_DIR:-$PWD}"

emit() {
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg notice "$1" \
      '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $notice}}'
  else
    node -e 'process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: process.argv[1]}}))' "$1" 2>/dev/null || true
  fi
}

for ext in ts mts js mjs; do
  config="$dir/probity.config.$ext"
  [ -f "$config" ] || continue
  # The same test as for configs below: without .git or .claude beside
  # it, the config is a template (a package's own), not a live config.
  [ -e "$dir/.git" ] || [ -d "$dir/.claude" ] || continue
  # A text check, not a load of the config, so it can be wrong both
  # ways. A screen turned off some other way (a quoted key, a variable,
  # a spread) still gets the notice, which costs about 50 words. The
  # text `shellWriteScreen: false` in a comment or a string hides the
  # notice while the screen is on, which brings back the per-context
  # denials; that is the direction that matters more. So a config that
  # also names withShellWriteScreen (the documented way to screen custom
  # blocks, with the preset's own screen off) still gets the notice.
  if grep -Eq 'shellWriteScreen[[:space:]]*:[[:space:]]*false' "$config" 2>/dev/null &&
    ! grep -q 'withShellWriteScreen' "$config" 2>/dev/null; then
    exit 0
  fi
  emit "agent-skills: Probity is on in this project. It denies shell commands that write files its rules cover (a redirect, sed -i, tee, cp/mv, a patch, or a python/node script). Change those files with the Edit or Write tool, one call per file. A denied command runs none of its steps."
  exit 0
done

# Only configs at a repository root (.git or .claude beside them)
# count: template configs inside a package are not live configs.
list=""
while IFS= read -r config; do
  [ -n "$config" ] || continue
  repo="${config%/*}"
  if [ -e "$repo/.git" ] || [ -d "$repo/.claude" ]; then
    rel="${repo#"$dir"/}"
    missing=""
    [ -x "$repo/node_modules/.bin/probity-claude" ] ||
      missing=" (packages not installed: run npm ci in $rel)"
    list="$list
  - ${config#"$dir"/}$missing"
  fi
done <<FOUND
$(find "$dir" -mindepth 2 -maxdepth 3 \
    \( -name node_modules -o -name .git -o -name build -o -name dist \) -prune -o \
    -type f \( -name probity.config.ts -o -name probity.config.mts \
    -o -name probity.config.js -o -name probity.config.mjs \) -print 2>/dev/null)
FOUND
[ -n "$list" ] || exit 0

emit "agent-skills: Probity configs exist below this project but not at its root ($dir):$list
Each call inside one of these repositories is judged by that repository's own config (the plugin's Probity router). A repository whose packages are not installed denies every call inside it until npm ci runs there. Its other hooks (formatting, setup) don't run from here."
