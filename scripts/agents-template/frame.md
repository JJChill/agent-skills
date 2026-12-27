# AGENTS.md

<!-- Fill in the sections above the agent-skills block. /probity-update replaces only the text between the agent-skills markers. -->

## Project

One or two sentences: what this project is and who uses it.

## Commands

The exact commands that build, test and lint, and which test run proves a change.

## Layout

Where the core, the adapters, the tests, the specs and the glossary live.

<!-- agent-skills:begin -->
## Always-on rules from agent-skills

Generated from the agent-skills skills; don't edit between the markers. Each list repeats rules its skill states; load the skill for the procedure behind them.

- Probity denies a shell command (a redirect, `sed -i`, a heredoc script) that writes a file its rules cover. Make the change with the Edit or Write tool (in Kiro, the write tool), one call per file. A denied command runs none of its steps.

{{always-on-rules}}
<!-- agent-skills:end -->
