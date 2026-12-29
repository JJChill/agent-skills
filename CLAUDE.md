# agent-skills

This is the agent-skills project — a collection of production-grade engineering skills for AI coding agents — in the [`JJChill/agent-skills`](https://github.com/JJChill/agent-skills) fork, which is the repository of record. It carries the upstream skill catalog plus the Probity enforcement layer (`hooks/`, the `@jjchill/probity-rules` package).

> **Scope:** This file configures agents working on this repository itself, not other projects. Don't copy it into another project or a global agent configuration; the reusable assets are the skills in `skills/`.

## Where this repo sits

This repo is one project in the owner's private workspace repository ("the workspace" below). The code, skills, Probity package, CI and code-level issues stay here. The workspace holds the project's card (`projects/agent-skills/PROJECT.md`), its run log, a map of this repo (`projects/agent-skills/references/map.md`) and the owner's decisions about direction.

- **When a session here ends**, update the card's "Next step" and "Last session" lines and append one line to its `log.md` (format in the workspace's `_core/run-log.md`), on a workspace branch if it is checked out. If it isn't, say so in the final report.
- **Boundary: public.** This repo is public, so nothing from the workspace comes in: no names of consuming projects (refer to "a consuming project"), no data, transcripts, judge logs or workspace notes. Findings flow the other way, as issues here.
- **No personal information.** No names of people the work is for (say "the owner"), email addresses, paths from a real machine (write `/Users/me/…` or `~/…`), device names, or links to private repositories, issues or project threads (the opaque `Claude-Session:` trailer is fine). This covers files, commit messages, branch names, issues, pull requests and comments, so leave any "Requested by" line out of pull request descriptions here. `scripts/validate-neutral-names.js` checks tracked files in CI; nothing checks the rest, so read issue and pull request text for these before posting it. Commits use a GitHub `noreply` address.
- **Sessions opened on the workspace** may work here through a clone at `projects/agent-skills/repo/` (its `scripts/repos.sh clone`). The clone's edits and commands are judged by this repo's own Probity config (below), once its root `npm ci` has run.

## Probity on this repo

`probity.config.ts` at the root runs the published `@jjchill/probity-rules` (pinned in the root `package.json`, not the checkout, so a half-finished rule never judges the writes that finish it). It enforces TDD on the JS/TS source and tests under `hooks/probity/` (rules, presets, internal, scripts, `index.ts`), `hooks/*.mjs` and `scripts/**/*.js`, with a model call per judged write; no mocks of this repo's own modules; and a green root `npm test` before any commit that stages code there. Skills, agents, references, docs, evals and shell scripts are not judged: CI's validators, evals and hook tests are their gate.

- Setup: `npm ci` at the root and `npm --prefix hooks/probity ci`. Until the root install runs, Probity denies every call in the repo except that install, in a call of its own.
- After a probity-rules release, bump the root dependency to it in its own PR.
- After changing the config's globs, run `npx probity-scope-report --config probity.config.ts --strict`.

## Project Structure

```
skills/       → Core skills (SKILL.md per directory)
agents/       → Reusable agent personas (code-reviewer, test-engineer, security-auditor, web-performance-auditor, design-conformance-reviewer, observability-coverage-auditor, domain-expert-proxy, product-owner-proxy, accessibility-auditor)
hooks/        → Session lifecycle hooks
.claude/commands/ → Slash commands (/spec, /plan, /build, /test, /review, /code-simplify, /ship; plus the /webperf and /a11y specialist audits)
references/   → Supplementary checklists (testing, performance, security, accessibility, observability)
evals/        → Skill eval cases + framework (see evals/README.md)
docs/         → Setup guides for different tools
```

## Upstreams

This fork tracks two upstream projects. Both are sources to pull updates from, not targets: work is not sent back to them. Check both when looking for updates to carry in:

- [`addyosmani/agent-skills`](https://github.com/addyosmani/agent-skills) — the parent repository for the skill catalog itself. The clone has no remote for it; fetch it by URL (`git fetch https://github.com/addyosmani/agent-skills main`) or add one locally when carrying changes in.
- [`nizos/probity`](https://github.com/nizos/probity) — the PreToolUse rule engine that `hooks/PROBITY.md` and the `hooks/probity/` enforcement templates build on. Its releases can change rule behavior the templates depend on.

## Skills by Phase

**Define:** interview-me, idea-refine, event-storming, user-stories, story-mapping, specification-by-example, spec-driven-development, ubiquitous-language
**Plan:** planning-and-task-breakdown
**Build:** incremental-implementation, test-driven-development, context-engineering, source-driven-development, doubt-driven-development, frontend-ui-engineering, ios-development, api-and-interface-design, ports-and-adapters
**Verify:** acceptance-testing, browser-testing-with-devtools, debugging-and-error-recovery
**Review:** code-review-and-quality, code-simplification, security-and-hardening, performance-optimization, accessibility-engineering
**Ship:** git-workflow-and-versioning, ci-cd-and-automation, deprecation-and-migration, documentation-and-adrs, observability-and-instrumentation, shipping-and-launch

## Conventions

- Every skill lives in `skills/<name>/SKILL.md`
- YAML frontmatter with `name` and `description` fields
- Description starts with what the skill does (third person), followed by trigger conditions ("Use when...")
- Every skill has: Overview, When to Use, Process, Common Rationalizations, Red Flags, Verification
- Shared references are in the root `references/` directory; the emerging convention for self-contained, distributable skills keeps a skill's own references inside `skills/<name>/references/`
- Supporting files only created when content exceeds 100 lines

## Contributing

Before adding a new skill or significantly reworking an existing one, run the pre-flight checks in [CONTRIBUTING.md](CONTRIBUTING.md#before-proposing-a-new-skill): search the catalog, check open PRs, confirm the idea fits [docs/skill-anatomy.md](docs/skill-anatomy.md), and justify the gap. Prefer extending an existing skill over adding a near-duplicate. CONTRIBUTING.md is the single source of truth for this workflow; do not restate its checklist here or elsewhere, link to it.

## Commands

- Validate: `node scripts/validate-skills.js` (SKILL.md frontmatter and anatomy) and `node scripts/validate-reference-links.js`
- Evals: `node scripts/run-evals.js` — trigger/routing evals for every skill (CI); `--behavioral <skill>` for graded runs
- Probity package (`cd hooks/probity`, `npm install` once): `npm run typecheck`, `npm test`, `npm run test:kiro`, `npm run eval` (the scripted workflow eval). Before a release that changes a judge, `npm run eval:judge` replays the labelled judge set (model calls; see `hooks/probity/README.md`, "Releasing")

## Pull Requests

PRs target `main` on [`JJChill/agent-skills`](https://github.com/JJChill/agent-skills) (remote `origin`). Nothing is proposed to `addyosmani/agent-skills`.

- Before opening a PR, search this repository's open PRs and issues for work that touches the same files or rules. If any overlaps, coordinate (build on it, align your rules with it, or rebase after it merges) instead of opening a conflicting PR.
- Prefer small, focused PRs over large refactors of widely shared files (for example, files under `scripts/`), which are more likely to collide with in-flight work.
- Every merge into `main` that changes anything outside `docs/` and root-level Markdown carries a review record: `Reviewed-by-agent: code-reviewer (ran, N findings[, M fixed])` or `(skipped: <reason>)` in the last paragraph of the merge message, with any `Co-Authored-By:` or `Claude-Session:` lines in that same block (no blank line between). Each finding left unfixed (N − M, FYI notes left out of N) also needs a `Review-finding: <agent> <severity> deferred #<issue>` or `Review-finding: <agent> <severity> rejected: <reason>` line in that block ([dispositions](hooks/probity/docs/options.md#severities-and-dispositions)). The `Review record` workflow checks each push to `main` (settings in the `review` export of `probity.config.ts`, which also gates an agent's `git merge` into `main`). GitHub's merge button writes no record, so merge from a terminal with `git merge --no-ff -m`, or through the REST API with the record in `commit_message`.

## Boundaries

- Always: Run the CONTRIBUTING.md pre-flight checks before creating a new skill directory
- Always: Follow the skill-anatomy.md format for new skills
- Always: Check this repo's open PRs and issues for overlap before opening a new PR
- Never: Add skills that are vague advice instead of actionable processes
- Never: Duplicate content between skills — reference other skills instead. The one exception: the copies in `skills/<name>/references/shared/` are generated from the root `references/` by `node scripts/sync-shared-references.js` and are never edited or deleted by hand
