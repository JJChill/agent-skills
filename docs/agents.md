# Agent Personas

Specialist personas that play a single role with a single perspective. Each persona is a Markdown file consumed as a system prompt by your harness (Claude Code, Cursor, Copilot, etc.).

| Persona | Role | Best for |
|---------|------|----------|
| [code-reviewer](../agents/code-reviewer.md) | Senior Staff Engineer | Five-axis review before merge |
| [design-conformance-reviewer](../agents/design-conformance-reviewer.md) | Design Systems Engineer | UI changes checked against the design source, tokens and screenshots |
| [domain-expert-proxy](../agents/domain-expert-proxy.md) | Domain Expert Stand-in | Source-cited domain rulings when no human expert is available; domain seat in three-amigos sessions |
| [observability-coverage-auditor](../agents/observability-coverage-auditor.md) | Observability Engineer | Whether a change keeps integration points diagnosable: telemetry gaps and field hygiene (no secrets/PII) |
| [product-owner-proxy](../agents/product-owner-proxy.md) | Product Owner Stand-in | Source-cited value/priority/scope rulings when no human owner is available; product seat in event storming and release slicing |
| [security-auditor](../agents/security-auditor.md) | Security Engineer | Vulnerability detection, OWASP-style audit |
| [test-engineer](../agents/test-engineer.md) | QA Engineer | Writing and designing tests, coverage analysis on request, Prove-It tests for bugs; testing seat in three-amigos sessions |
| [web-performance-auditor](../agents/web-performance-auditor.md) | Web Performance Engineer | Core Web Vitals audit, loading/rendering/network analysis |
| [accessibility-auditor](../agents/accessibility-auditor.md) | Accessibility Engineer | WCAG 2.2 AA conformance audit, keyboard and screen reader review, contrast |

## Reviewers and stand-ins

Six personas are reviewers: `code-reviewer`, `security-auditor`, `design-conformance-reviewer`, `observability-coverage-auditor`, `web-performance-auditor` and `accessibility-auditor`. They examine a change before merge, and each one appears in the review record (`code-review-and-quality`, Step 6) as ran or skipped with a reason. When a project has no review router, whoever writes the record decides from the diff which of them to consider; the **Invoke directly when** line in each reviewer's Composition block says when it runs.

`test-engineer` is not a reviewer. It writes and designs tests when asked and takes the testing seat in the three-amigos sessions of `specification-by-example`. Test gaps in a change are `code-reviewer`'s to find: it reviews the tests first (`code-review-and-quality`, Step 2) and reports missing tests, weak tests and untested edge cases. `test-engineer` is never listed in a review record.

The two proxies, `domain-expert-proxy` and `product-owner-proxy`, are not reviewers. They stand in for people who are absent during discovery and specification, mostly before code exists:

- `domain-expert-proxy` takes the domain seat in an `event-storming` working group and in the three-amigos example sessions of `specification-by-example`.
- `product-owner-proxy` takes the product seat in an `event-storming` working group and rules on ordering and release slices in `story-mapping`.

They never appear in a review record, so their absence from one is expected and does not mean they went unused.

## How personas relate to skills and commands

Three layers, each with a distinct job:

| Layer | What it is | Example | Composition role |
|-------|-----------|---------|------------------|
| **Skill** | A workflow with steps and exit criteria | `code-review-and-quality` | The *how* — invoked from inside a persona or command |
| **Persona** | A role with a perspective and an output format | `code-reviewer` | The *who* — adopts a viewpoint, produces a report |
| **Command** | A user-facing entry point | `/review`, `/ship` | The *when* — composes personas and skills |

The user (or a slash command) is the orchestrator. **Personas do not call other personas.** Skills are mandatory hops inside a persona's workflow.

## When to use each

### Direct persona invocation
Pick this when you want one perspective on the current change and the user is in the loop.

- "Review this PR" → invoke `code-reviewer` directly
- "Are there security issues in `auth.ts`?" → invoke `security-auditor` directly
- "What tests are missing for the checkout flow?" → invoke `test-engineer` directly
- "Audit Core Web Vitals on the product page" → invoke `web-performance-auditor` directly
- "Is this page usable with a screen reader?" → invoke `accessibility-auditor` directly

### Slash command (single persona behind it)
Pick this when there's a repeatable workflow you'd otherwise re-explain every time.

- `/webperf` → wraps `web-performance-auditor` for performance-focused audits on web apps
- `/a11y` → wraps `accessibility-auditor` for WCAG 2.2 AA audits

`/review` and `/test` are not persona wrappers. They run the `code-review-and-quality` and `test-driven-development` skills in the main session, where the conversation's context is. To get `code-reviewer` in a fresh context, invoke it directly or run `/ship`. To get `test-engineer` in a fresh context, invoke it directly.

### Slash command (orchestrator — fan-out)
Pick this only when **independent** investigations can run in parallel and produce reports that a single agent then merges.

- `/ship` → fans out to `code-reviewer` + `security-auditor` in parallel, then synthesizes their reports into a go/no-go decision. `code-reviewer`'s report covers the tests
- A three-amigos example session (see the `specification-by-example` skill) → fans out to `domain-expert-proxy` + `code-reviewer` + `test-engineer`, each reviewing the candidate examples independently, then merges rulings, probes, and open questions
- An event-storming working group (see the `event-storming` skill) → fans out to `domain-expert-proxy` + `product-owner-proxy` + `code-reviewer` over the emerging map; persona output stays candidate until humans confirm

This is the only orchestration pattern this repo endorses. See [references/orchestration-patterns.md](../references/orchestration-patterns.md) for the full pattern catalog and anti-patterns.

## Decision matrix

```
Is the work a single perspective on a single artifact?
├── Yes → Direct persona invocation
└── No  → Are the sub-tasks independent (no shared mutable state, no ordering)?
         ├── Yes → Slash command with parallel fan-out (e.g. /ship)
         └── No  → Sequential slash commands run by the user (/spec → /plan → /build → /test → /review)
```

## Worked example: valid orchestration

`/ship` is the canonical fan-out orchestrator in this repo:

```
/ship
  ├── (parallel) code-reviewer    → review report (tests first, then five axes)
  └── (parallel) security-auditor → audit report
                  ↓
        merge phase (main agent)
                  ↓
        go/no-go decision + rollback plan
```

Why this works:
- Each sub-agent operates on the same diff but produces a **different perspective**
- They have no dependencies on each other → genuine parallelism, real wall-clock savings
- Each runs in a fresh context window → main session stays uncluttered
- The merge step is small and benefits from full context, so it stays in the main agent

## Worked example: invalid orchestration (do not build this)

A `meta-orchestrator` persona whose job is "decide which other persona to call":

```
/work-on-pr → meta-orchestrator
                  ↓ (decides "this needs a review")
              code-reviewer
                  ↓ (returns)
              meta-orchestrator (paraphrases result)
                  ↓
              user
```

Why this fails:
- Pure routing layer with no domain value
- Adds two paraphrasing hops → information loss + 2× token cost
- The user already knows they want a review; let them call `/review` directly
- Replicates work that slash commands and `AGENTS.md` intent-mapping already do

## Rules for personas

1. A persona is a single role with a single output format. If you find yourself adding a second role, create a second persona.
2. **Personas do not invoke other personas.** Composition is the job of slash commands or the user. On Claude Code this is also a hard platform constraint — *"subagents cannot spawn other subagents"* — so the rule is enforced for you.
3. A persona may invoke skills (the *how*).
4. Every persona file ends with a "Composition" block stating where it fits.

## Claude Code interop

The personas in this repo are designed to work as Claude Code subagents and as Agent Teams teammates without modification:

- **As subagents:** auto-discovered when this plugin is enabled (no path config needed). Use the Agent tool with `subagent_type: code-reviewer` (or `security-auditor`, `test-engineer`). `/ship` is the canonical example.
- **As Agent Teams teammates** (experimental, requires `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`): reference the same persona name when spawning a teammate. The persona's body is **appended to** the teammate's system prompt as additional instructions (not a replacement), so your persona text sits on top of the team-coordination instructions the lead installs (SendMessage, task-list tools, etc.).

Subagents only report results back to the main agent. Agent Teams let teammates message each other directly. Use subagents when reports are enough; use Agent Teams when sub-agents need to challenge each other's findings (e.g. competing-hypothesis debugging). See [references/orchestration-patterns.md](../references/orchestration-patterns.md) for the full mapping.

Plugin agents do not support `hooks`, `mcpServers`, or `permissionMode` frontmatter — those fields are silently ignored. Avoid relying on them when authoring new personas here.

## Adding a new persona

1. Create `agents/<role>.md` with the same frontmatter format used by existing personas.
2. Define the role, scope, output format, and rules.
3. Add a **Composition** block at the bottom (Invoke directly when / Invoke via / Do not invoke from another persona).
4. Add the persona to the table at the top of this file.
5. If the persona enables a new orchestration pattern, document it in `references/orchestration-patterns.md` rather than inventing the pattern in the persona file itself.
