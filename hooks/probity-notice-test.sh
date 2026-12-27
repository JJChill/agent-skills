#!/bin/bash
# probity-notice-test.sh - Tests for the Probity SessionStart notice

set -euo pipefail

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

# Fixture: a parent folder holding one repository with a live config
# and one package with a template config, plus an unrelated folder, and
# a repository whose config turns the shell-write screen off.
parent="$tmp_dir/parent"
mkdir -p "$tmp_dir/empty" "$parent/repo-a/.git" "$parent/pkg/templates" "$tmp_dir/screen-off/.git"
touch "$parent/repo-a/probity.config.ts" "$parent/pkg/templates/probity.config.ts"
printf 'export default defineConfig({ rules: kmpRuleEntries(ROOT, { shellWriteScreen:  false }) })\n' \
  > "$tmp_dir/screen-off/probity.config.mjs"

# The "custom blocks" example from hooks/probity/docs/options.md: the
# preset's screen is off, but withShellWriteScreen wraps the whole list,
# so the screen is on and the notice must print.
mkdir -p "$tmp_dir/custom-blocks/.git"
cat > "$tmp_dir/custom-blocks/probity.config.ts" <<'CONFIG'
import { withShellWriteScreen } from '@jjchill/probity-rules'

export default defineConfig({
  rules: withShellWriteScreen(
    [...kmpRuleEntries(ROOT, { shellWriteScreen: false }), ...projectBlocks],
    { root: ROOT },
  ),
})
CONFIG

# A root .mjs config with the screen on and a repository below it: the
# root notice only, in exactly one envelope.
mkdir -p "$tmp_dir/screen-on/.git" "$tmp_dir/screen-on/sub/.git"
printf 'export default defineConfig({ rules: jsRuleEntries({ shellWriteScreen: true }) })\n' \
  > "$tmp_dir/screen-on/probity.config.mjs"
touch "$tmp_dir/screen-on/sub/probity.config.ts"

CLAUDE_PROJECT_DIR="$tmp_dir/empty" bash hooks/probity-notice.sh > "$tmp_dir/empty.out"
CLAUDE_PROJECT_DIR="$parent/pkg/templates" bash hooks/probity-notice.sh > "$tmp_dir/template.out"
CLAUDE_PROJECT_DIR="$tmp_dir/custom-blocks" bash hooks/probity-notice.sh > "$tmp_dir/custom-blocks.out"
CLAUDE_PROJECT_DIR="$tmp_dir/screen-on" bash hooks/probity-notice.sh > "$tmp_dir/screen-on.out"
CLAUDE_PROJECT_DIR="$parent" bash hooks/probity-notice.sh > "$tmp_dir/parent.out"
CLAUDE_PROJECT_DIR="$parent/repo-a" bash hooks/probity-notice.sh > "$tmp_dir/repo.out"
CLAUDE_PROJECT_DIR="$tmp_dir/screen-off" bash hooks/probity-notice.sh > "$tmp_dir/screen-off.out"

TMP_DIR="$tmp_dir" node <<'NODE'
const fs = require('fs');
const path = require('path');
const read = (name) => fs.readFileSync(path.join(process.env.TMP_DIR, name), 'utf8');
const envelope = (name) => {
  const out = JSON.parse(read(name)).hookSpecificOutput;
  if (!out || out.hookEventName !== 'SessionStart') {
    throw new Error(`${name}: notice must use the SessionStart envelope`);
  }
  return out.additionalContext;
};

if (read('empty.out') !== '') {
  throw new Error('no output expected without any config');
}
if (read('screen-off.out') !== '') {
  throw new Error('a config with shellWriteScreen: false should get no notice');
}
// A root config with neither .git nor .claude beside it is a template,
// not a live config: no claim that Probity is on.
if (read('template.out') !== '') {
  throw new Error('a root config with neither .git nor .claude beside it should get no notice');
}

// A config at the root: the shell-write rule, said once per context (#266).
const rule = envelope('repo.out');
for (const part of ['Probity is on in this project', 'sed -i', 'Edit or Write tool', 'one call per file', 'runs none of its steps']) {
  if (!rule.includes(part)) throw new Error(`root-config notice should say "${part}": ${rule}`);
}
const words = rule.split(/\s+/).filter(Boolean).length;
if (words > 50) throw new Error(`root-config notice is ${words} words; at most 50`);
if (rule.includes('NOT enforced')) throw new Error('root-config notice must not say rules are not enforced');

if (read('custom-blocks.out') === '') {
  throw new Error('a config that wraps its list in withShellWriteScreen should get the notice');
}
if (envelope('custom-blocks.out') !== rule) {
  throw new Error('the withShellWriteScreen config should get the same rule notice');
}

const screenOn = read('screen-on.out');
if (screenOn === '') {
  throw new Error('a root .mjs config holding shellWriteScreen: true should get the rule notice, got no output');
}
if (screenOn.trim().split('\n').length !== 1) {
  throw new Error(`a root config with configs below should print exactly one envelope: ${screenOn}`);
}
if (envelope('screen-on.out') !== rule) {
  throw new Error('a root .mjs config holding shellWriteScreen: true should get the rule notice');
}

const text = envelope('parent.out');
if (!text.includes("judged by that repository's own config")) {
  throw new Error(`parent folder should say each repository's config judges calls inside it: ${text}`);
}
if (text.includes('NOT enforced')) {
  throw new Error('parent folder notice must not say rules are not enforced: the plugin routes them');
}
if (!text.includes('  - repo-a/probity.config.ts (packages not installed: run npm ci in repo-a)')) {
  throw new Error(`notice should name a repository whose packages are missing: ${text}`);
}
if (!text.includes('  - repo-a/probity.config.ts')) {
  throw new Error('notice should list the repository config');
}
if (text.includes('pkg/templates')) {
  throw new Error('template configs outside a repository root must not be listed');
}

console.log('probity notice OK');
NODE
