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

### test-driven-development

- Use this repository's own test commands (its checked-in wrapper, focused and full-suite); never assume a default like `npm test`.
- Write a failing test before the code that makes it pass, and see it fail; a test that passes on its first run proves nothing.
- Write the minimum code that makes the test pass, then refactor with the tests green, running them after each step.
- For a bug, write a test that reproduces it, failing for the reported reason, before you try a fix.
- If the green run shows the test's expectation was wrong, don't edit the assertion to what the code produces: revert both, rewrite the test, see it fail against the unchanged code, then reapply the change.
- Assert on outcomes, not on which methods were called, and substitute test doubles only at ports.
- Before finishing, run the full suite; never skip or disable a test to make it pass.

### ports-and-adapters

- Reach every dependency you don't own, or that isn't deployed with your code, only through a port the core defines: frameworks, databases, third-party APIs and SDKs, other teams' services, and the OS clock, filesystem, environment and randomness.
- Name ports for the domain and give them core types only; a vendor or framework type in a port signature means the boundary has leaked.
- Core code imports nothing from adapters, frameworks, vendors or OS I/O.
- Keep adapters to translation: no conditional that expresses a business rule, and no retry policy, fallback decision, caching rule or validation. Move those into the core.
- A driving adapter (UI component, route handler, CLI command) calls one use case per user intent and asks the domain for every decision.
- Substitute fakes, stubs and mocks at ports and nowhere else; never mock your own modules or internal classes.
- Run a port's contract tests against both its fake and its real adapter, so the fake can't drift.

### acceptance-testing

- Write the scenario in a feature file before any test code; the test then transcribes it and names it in a `Covers:` tag.
- Write specifications in the domain's language, glossary terms verbatim, with no pages, buttons, URLs, endpoints, JSON or tables. Each asserts a single outcome.
- Test cases talk only to the DSL; only protocol drivers reach the system under test, and Gherkin step definitions only parse.
- Every test creates its own synthetic data through the system's own functions, with names aliased by the DSL: no shared writable data and no cleanup step.
- Establish every Given in the test, with a fixture, a programmed stub or a substituted port; never inherit it from the environment.
- No sleeps and no automatic retries: drivers poll for the concluding event with a timeout, and an intermittent failure is investigated as a bug.
- Fake everything beyond the deployable unit at its ports, pinned by contract tests; the suite never drives third-party systems.
- A spec retrofitted onto existing behaviour is mutation-checked: break the behaviour, see the spec go red, restore it.

### ubiquitous-language

- Name domain concepts in core code, ports, events, fields, specs and story titles with the glossary's terms exactly: one term per concept, one concept per term.
- A domain term with no glossary entry gets one in the same change, with a definition in domain language and its rejected synonyms (`NOT: ...`).
- Use the glossary term in your own output, and correct a synonym when you see one; never let a new synonym coexist with an established term.
- Keep vendor and technical vocabulary in adapters and translate to glossary terms at the boundary; it never leaks into the core.
- When a term changes, update the glossary, the code and the specs together in one change.

### code-review-and-quality

- Every change is reviewed before merge, on five axes: correctness, readability, architecture, security and performance.
- Review the tests first: they exist and test behaviour rather than implementation.
- Label findings Critical (blocks merge), Required (no prefix), Optional, Nit or FYI, and lead with correctness and security. Don't rubber-stamp, and don't soften a real issue.
- A new synonym for a glossary term, a domain term with no glossary entry, or a new call from core code to an unowned dependency without a port is a Required finding.
- Keep a change to one self-contained thing with its tests; split one nearing 1000 changed lines, and submit refactoring apart from new behaviour.
- Close every review with a review record: git trailers in the last paragraph of the merge commit message, one line per reviewer considered, ran or skipped with a reason. `ran` means a separate agent ran; a review you did yourself lists the persona as skipped. Merge with the project's command, always creating a commit.
- Ask before deleting code a change left unused.
- Prefer the standard library and existing utilities over a new dependency.
<!-- agent-skills:end -->
