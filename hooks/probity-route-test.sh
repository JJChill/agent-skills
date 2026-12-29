#!/bin/bash
# probity-route-test.sh - Tests for the plugin's Probity router (PreToolUse)

set -euo pipefail

tmp_dir="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$tmp_dir"' EXIT

# A fake probity-claude: denies with the directory it ran in and the tool it saw.
fake_probity() {
  mkdir -p "$1/node_modules/.bin"
  cat > "$1/node_modules/.bin/probity-claude" <<'FAKE'
#!/bin/bash
tool="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).tool_name))')"
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"ran in %s for %s"}}' "$PWD" "$tool"
FAKE
  chmod +x "$1/node_modules/.bin/probity-claude"
}

# Fixture: a parent folder (the opened project) holding a repository with
# Probity installed, one with a config but no install, a workspace repo
# with a code repo cloned inside it, and a repository outside the parent.
parent="$tmp_dir/parent"
repo_a="$parent/repo-a"
repo_b="$parent/repo-b"
workspace="$parent/workspace"
nested="$workspace/projects/x/repo"
outside="$tmp_dir/outside"
mkdir -p "$repo_a/.git" "$repo_a/src" "$repo_b/.git" "$workspace/.git" "$workspace/notes" "$nested/.git" "$outside/.git" "$parent/notes"
for repo in "$repo_a" "$repo_b" "$workspace" "$nested" "$outside"; do touch "$repo/probity.config.ts"; done
fake_probity "$repo_a"
fake_probity "$workspace"
fake_probity "$nested"
fake_probity "$outside"

payload() { # tool cwd key value
  node -e '
    const [tool, cwd, key, value] = process.argv.slice(1)
    process.stdout.write(JSON.stringify({ session_id: "s", transcript_path: "/tmp/t.jsonl", cwd,
      hook_event_name: "PreToolUse", tool_name: tool, tool_input: { [key]: value, content: "x" } }))
  ' "$@"
}
route() { # project tool cwd key value
  local project="$1"
  shift
  payload "$@" | CLAUDE_PROJECT_DIR="$project" bash hooks/probity-route.sh
}

fail=0
expect_ran() { # name dir output
  if [[ "$3" == *"ran in $2 "* ]]; then echo "ok   $1"; else echo "FAIL $1: expected a run in $2, got: $3"; fail=1; fi
}
expect_none() { # name output
  if [ -z "$2" ]; then echo "ok   $1"; else echo "FAIL $1: expected no output, got: $2"; fail=1; fi
}
expect_has() { # name text output
  if [[ "$3" == *"$2"* ]]; then echo "ok   $1"; else echo "FAIL $1: expected \"$2\" in: $3"; fail=1; fi
}

expect_ran "a write in a repository runs that repository's Probity" "$repo_a" \
  "$(route "$parent" Write "$parent" file_path "$repo_a/src/A.kt")"
expect_ran "a relative path resolves from the session's cwd" "$repo_a" \
  "$(route "$parent" Edit "$parent" file_path "repo-a/src/A.kt")"
expect_ran "a write in a repository cloned inside another runs the inner one's Probity" "$nested" \
  "$(route "$parent" Write "$parent" file_path "$nested/src/B.kt")"
expect_ran "a write in the outer repository runs the outer one's Probity" "$workspace" \
  "$(route "$parent" Write "$parent" file_path "$workspace/notes/n.md")"
expect_none "a write outside every repository passes" \
  "$(route "$parent" Write "$parent" file_path "$parent/notes/n.md")"
expect_none "a write outside the opened project passes" \
  "$(route "$parent" Write "$parent" file_path "$outside/src/C.kt")"
expect_none "a project with its own config is left to its own hook" \
  "$(route "$repo_a" Write "$repo_a" file_path "$repo_a/src/A.kt")"

out="$(route "$parent" Write "$parent" file_path "$repo_b/src/D.kt")"
expect_has "a repository whose Probity isn't installed is denied" '"permissionDecision":"deny"' "$out"
expect_has "that deny says how to install it" "npm ci" "$out"
expect_has "that deny names the repository" "$repo_b" "$out"
expect_none "installing that repository's packages is allowed" \
  "$(route "$parent" Bash "$parent" command "cd $repo_b && npm ci")"
# Issue #346: the space form of --prefix was denied, and the deny named no form.
expect_none "npm ci --prefix <repo> is allowed" \
  "$(route "$parent" Bash "$parent" command "npm ci --prefix $repo_b")"
expect_none "npm ci --prefix=<repo> is allowed" \
  "$(route "$parent" Bash "$parent" command "npm ci --prefix=$repo_b")"
expect_none "cd <repo> on its own is allowed" \
  "$(route "$parent" Bash "$parent" command "cd $repo_b")"
expect_has "the deny names the accepted install commands" "npm ci --prefix $repo_b" "$out"
expect_has "the deny names the cd form" "cd $repo_b && npm ci" "$out"
# Issue #328: agents shorten the output of the install the deny asks for.
for cmd in "cd $repo_b && npm ci 2>&1 | tail -5" "npm ci --prefix $repo_b | tail -n 20" "npm ci --prefix $repo_b | head" "npm ci --prefix $repo_b 2>&1"; do
  expect_none "an install whose output only goes to tail or head is allowed: $cmd" \
    "$(route "$parent" Bash "$parent" command "$cmd")"
done
for cmd in "npm ci | tee x" "npm ci | tail -5 > x" "npm ci > x" "npm ci | tail -5; touch x" "npm ci | tail -f x" "npm ci 2>&1 | tail -5 | sh" "npm ci && tail -5 x" "cd $repo_b | tail"; do
  out="$(route "$parent" Bash "$repo_b" command "$cmd")"
  expect_has "an install piped or redirected anywhere else is denied: $cmd" '"permissionDecision":"deny"' "$out"
done
# A line break starts a new command, so it is no space between words.
for cmd in $'cd\n./evil.sh' $'npm ci\n--prefix\n./evil.sh' $'npm ci --prefix\n./evil.sh' $'npm ci | tail\n-5' $'npm ci | tail -n\n5' $'npm ci\n./evil.sh | tail'; do
  out="$(route "$parent" Bash "$repo_b" command "$cmd")"
  expect_has "an install with a command on a line of its own is denied: ${cmd//$'\n'/\\n}" '"permissionDecision":"deny"' "$out"
done
long="npm ci$(printf ' --prefix%.0s' $(seq 1 45)) ;id"
out="$(payload Bash "$repo_b" command "$long" | CLAUDE_PROJECT_DIR="$parent" perl -e 'alarm 10; exec @ARGV' node hooks/probity-route.mjs || true)"
expect_has "a long install-looking command is denied without a long match" '"permissionDecision":"deny"' "$out"
for cmd in "cd a;touch x" "cd \$(touch x)" "npm ci --prefix \`id\`" "npm ci --prefix \$(id)" "npm ci --prefix >$repo_b/x" "npm ci --prefix=a;id" "cd $repo_b && npm ci --prefix=\$(id)"; do
  out="$(route "$parent" Bash "$repo_b" command "$cmd")"
  expect_has "an install-looking command with shell syntax in a value is denied: $cmd" '"permissionDecision":"deny"' "$out"
done
out="$(route "$parent" Bash "$parent" command "cd $repo_b && npm ci && git commit -m x")"
expect_has "an install chained with more work is still denied" '"permissionDecision":"deny"' "$out"

expect_ran "git -C <repo> runs in that repository" "$repo_a" \
  "$(route "$parent" Bash "$parent" command "git -C $repo_a commit -m x")"
expect_ran "a leading cd <repo> && runs in that repository" "$repo_a" \
  "$(route "$parent" Bash "$parent" command "cd repo-a && git commit -m x")"
expect_ran "a command whose cwd is inside a repository runs there" "$repo_a" \
  "$(route "$parent" Bash "$repo_a/src" command "git commit -m x")"
expect_ran "a command naming a repository's file runs that repository's Probity" "$repo_a" \
  "$(route "$parent" Bash "$parent" command "sed -i s/a/b/ repo-a/src/A.kt")"
expect_none "a command touching no repository passes" \
  "$(route "$parent" Bash "$parent" command "ls notes")"

# Issue #358: this repository's own hook runs a bin that the first install
# creates, so before that it hands the call to the router with --own. The
# command under test is the one in .claude/settings.json.
own="$tmp_dir/own"
mkdir -p "$own/.git" "$own/hooks"
touch "$own/probity.config.ts"
cp hooks/probity-route.mjs "$own/hooks/"
own_command="$(node -p 'JSON.parse(require("fs").readFileSync(".claude/settings.json", "utf8")).hooks.PreToolUse[0].hooks[0].command')"
own_hook() { # payload on stdin; prints the hook's output, then its exit status
  local status=0
  CLAUDE_PROJECT_DIR="$own" sh -c "$own_command" 2>&1 || status=$?
  echo "exit $status"
}
expect_is() { # name expected output
  if [ "$3" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1: expected \"$2\", got: $3"; fail=1; fi
}
for cmd in "npm ci" "npm ci 2>&1 | tail -5" "cd $own && npm ci"; do
  expect_is "with no packages installed, this repository's hook allows the install: $cmd" "exit 0" \
    "$(payload Bash "$own" command "$cmd" | own_hook)"
done
for cmd in "ls" "npm ci && touch x" "git commit -m x"; do
  expect_has "with no packages installed, its hook denies another command: $cmd" '"permissionDecision":"deny"' \
    "$(payload Bash "$own" command "$cmd" | own_hook)"
done
out="$(payload Write "$own" file_path "$tmp_dir/elsewhere.md" | own_hook)"
expect_has "with no packages installed, its hook denies a write anywhere" '"permissionDecision":"deny"' "$out"
expect_has "that deny names this repository's install" "cd $own && npm ci" "$out"
expect_has "with no packages installed, its hook blocks a payload it can't read" "exit 2" \
  "$(printf 'not json' | own_hook)"
expect_has "with no packages installed, its hook blocks a payload that is no object" "exit 2" \
  "$(printf 'null' | own_hook)"
expect_has "with no packages installed, its hook denies a write that carries an install command" '"permissionDecision":"deny"' \
  "$(payload Write "$own" command "npm ci" | own_hook)"
spaced="$tmp_dir/a b"
mkdir -p "$spaced/.git"
touch "$spaced/probity.config.ts"
expect_has "the deny names an install that works from a path with a space" '`npm ci` ' \
  "$(payload Bash "$spaced" command "ls" | CLAUDE_PROJECT_DIR="$spaced" node hooks/probity-route.mjs --own)"
# The bin can appear between the hook's check and the router's.
crash="$tmp_dir/crash"
mkdir -p "$crash/.git" "$crash/node_modules/.bin"
touch "$crash/probity.config.ts"
printf '#!/bin/bash\ncat > /dev/null\nexit 1\n' > "$crash/node_modules/.bin/probity-claude"
chmod +x "$crash/node_modules/.bin/probity-claude"
status=0
payload Bash "$crash" command "touch x" | CLAUDE_PROJECT_DIR="$crash" node hooks/probity-route.mjs --own || status=$?
expect_is "as a project's own hook, the router blocks the call when Probity crashes" 2 "$status"
fake_probity "$own"
expect_ran "once they are installed, its hook runs its own Probity, for an install too" "$own" \
  "$(payload Bash "$own" command "npm ci" | own_hook)"

exit "$fail"
