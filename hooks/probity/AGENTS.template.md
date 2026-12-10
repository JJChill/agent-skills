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

- Probity denies a shell command (a redirect, `sed -i`, a heredoc script) that writes a file its rules cover. Make the change with the Edit or Write tool (in Kiro, the write tool), one call per file.

### ubiquitous-language

- Name domain concepts in core code, ports, events, fields, specs and story titles with the glossary's terms exactly: one term per concept, one concept per term.
- A domain term with no glossary entry gets one in the same change, with a definition in domain language and its rejected synonyms (`NOT: ...`).
- Use the glossary term in your own output, and correct a synonym when you see one; never let a new synonym coexist with an established term.
- Keep vendor and technical vocabulary in adapters and translate to glossary terms at the boundary; it never leaks into the core.
- When a term changes, update the glossary, the code and the specs together in one change.
<!-- agent-skills:end -->
