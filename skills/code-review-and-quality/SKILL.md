---
name: code-review-and-quality
description: Conducts multi-axis code review. Use before merging any change. Use when reviewing code written by yourself, another agent, or a human. Use when you need to assess code quality across multiple dimensions before it enters the main branch. Use when asked to review a diff, a branch, or a pull request, even when the diff is pasted inline and the review looks quick to do from reading it, or you could read the changes with git yourself.
---

# Code Review and Quality

## Overview

Multi-dimensional code review with quality gates. Every change gets reviewed before merge — no exceptions. Review covers five axes: correctness, readability, architecture, security, and performance.

**The approval standard:** Approve a change when it definitely improves overall code health, even if it isn't perfect. Perfect code doesn't exist — the goal is continuous improvement. Don't block a change because it isn't exactly how you would have written it. If it improves the codebase and follows the project's conventions, approve it.

## Always-On Rules

- Every change is reviewed before merge, on five axes: correctness, readability, architecture, security and performance.
- Review the tests first: they exist and test behaviour rather than implementation.
- Label findings Critical (blocks merge), Required (no prefix), Optional, Nit or FYI, and lead with correctness and security. Don't rubber-stamp, and don't soften a real issue.
- A new synonym for a glossary term, a domain term with no glossary entry, or a new call from core code to an unowned dependency without a port is a Required finding.
- Keep a change to one self-contained thing with its tests; split one nearing 1000 changed lines, and submit refactoring apart from new behaviour.
- Close every review with a review record: git trailers in the last paragraph of the merge commit message, one line per reviewer considered, ran or skipped with a reason. `ran` means a separate agent ran; a review you did yourself lists the persona as skipped. Merge with the project's command, always creating a commit.
- Ask before deleting code a change left unused.
- Prefer the standard library and existing utilities over a new dependency.

## When to Use

- Before merging any PR or change
- After completing a feature implementation
- When another agent or model produced code you need to evaluate
- When refactoring existing code
- After any bug fix (review both the fix and the regression test)

## The Five-Axis Review

Every review evaluates code across these dimensions:

### 1. Correctness

Does the code do what it claims to do?

- Does it match the spec or task requirements?
- Are edge cases handled (null, empty, boundary values)?
- Are error paths handled (not just the happy path)?
- Does it pass all tests? Are the tests actually testing the right things?
- Are there off-by-one errors, race conditions, or state inconsistencies?

### 2. Readability & Simplicity

Can another engineer (or agent) understand this code without the author explaining it?

- Are names descriptive and consistent with project conventions? (No `temp`, `data`, `result` without context)
- Do domain concepts use the glossary's terms exactly (see `ubiquitous-language`)? A new synonym for an established term, or a new domain term with no glossary entry in the same change, is a Required finding
- Is the control flow straightforward (avoid nested ternaries, deep callbacks)?
- Is the code organized logically (related code grouped, clear module boundaries)?
- Are there any "clever" tricks that should be simplified?
- **Could this be done in fewer lines?** (1000 lines where 100 suffice is a failure)
- **Are abstractions earning their complexity?** (Don't generalize until the third use case)
- Would comments help clarify non-obvious intent? (But don't comment obvious code.)
- Are there dead code artifacts: no-op variables (`_unused`), backwards-compat shims, or `// removed` comments?
- **Is a new conditional bolted onto an unrelated flow?** That's a design smell, not a nit — push the logic into its own helper, state, or policy instead of tangling an existing path.
- **Do repeated conditionals on the same shape appear?** They signal a missing model or dispatcher. A "temporary" branch is usually permanent debt.

### 3. Architecture

Does the change fit the system's design?

- Does it follow existing patterns or introduce a new one? If new, is it justified?
- Does it maintain clean module boundaries?
- Is there code duplication that should be shared?
- Are dependencies flowing in the right direction (no circular dependencies)?
- Is the abstraction level appropriate (not over-engineered, not too coupled)?
- **Does this refactor reduce complexity or just relocate it?** Count the concepts a reader must hold to follow the change. If a "cleaner" version leaves that count unchanged, it isn't cleaner — prefer the restructuring that makes whole branches, modes, or layers disappear over one that re-centralizes the same logic. Prefer deleting an abstraction to polishing it.
- **Is feature-specific logic leaking into a shared or general-purpose module?** Keep logic in its owning layer, reuse the existing canonical helper instead of a near-duplicate, and don't normalize architectural drift.
- **Are type boundaries explicit?** Question gratuitous `any`/`unknown`/optional/casts and silent fallbacks that paper over an unclear invariant — making the boundary explicit often makes the surrounding control flow simpler.
- **Is every unowned or separately-deployed dependency behind a port?** (See `ports-and-adapters` for the full rule.) A new call to a third-party API, SDK, database, framework type, or OS facility (`Date.now()`, `fs`, `process.env`, randomness) from core/business code is a boundary violation, not a style preference — flag it as Required.
- **Are adapters still thin?** An adapter that grew a business conditional, retry/fallback decision, caching policy, or validation rule is hiding logic where fakes silently skip it. Propose moving the decision into the core behind the port.

### 4. Security

For detailed security guidance, see `security-and-hardening`. Does the change introduce vulnerabilities?

- Is user input validated and sanitized?
- Are secrets kept out of code, logs, and version control?
- Is authentication/authorization checked where needed?
- Are SQL queries parameterized (no string concatenation)?
- Are outputs encoded to prevent XSS?
- Are dependencies from trusted sources with no known vulnerabilities?
- Is data from external sources (APIs, logs, user content, config files) treated as untrusted?
- Are external data flows validated at system boundaries before use in logic or rendering?

### 5. Performance

For detailed profiling and optimization, see `performance-optimization`. Does the change introduce performance problems?

- Any N+1 query patterns?
- Any unbounded loops or unconstrained data fetching?
- Any synchronous operations that should be async?
- Any unnecessary re-renders in UI components?
- Any missing pagination on list endpoints?
- Any large objects created in hot paths?

## Structural Remedies

When you flag a structural problem, propose the move — not just the problem. A review that only says "this is complex" leaves the author guessing. Reach for a named restructuring:

- **Replace a chain of conditionals** with a typed model or an explicit dispatcher.
- **Collapse duplicate branches** into a single clearer flow.
- **Separate orchestration from business logic** so each reads on its own.
- **Move feature-specific logic** out of a shared module into the package that owns the concept.
- **Reuse the canonical helper** instead of a bespoke near-duplicate.
- **Make a type boundary explicit** so downstream branching disappears.
- **Delete a pass-through wrapper** that adds indirection without clarifying the API.
- **Extract a helper, or split a large file** into focused modules.

Prefer the remedy that removes moving pieces over one that spreads the same complexity around.

## Change Sizing

Small, focused changes are easier to review, faster to merge, and safer to deploy. Target these sizes:

```
~100 lines changed   → Good. Reviewable in one sitting.
~300 lines changed   → Acceptable if it's a single logical change.
~1000 lines changed  → Too large. Split it.
```

**Watch file size, not just diff size.** A small diff can still push a file past a healthy boundary — around 1000 *total* lines in a single file (distinct from the ~1000 *changed*-lines threshold above) is a common inspection signal, not a hard cap. When a change materially grows an already-large file, ask whether to extract helpers, subcomponents, or modules *first*, before piling more on. Decompose, then add.

**What counts as "one change":** A single self-contained modification that addresses one thing, includes related tests, and keeps the system functional after submission. One part of a feature — not the whole feature.

**Splitting strategies when a change is too large:**

| Strategy | How | When |
|----------|-----|------|
| **Stack** | Submit a small change, start the next one based on it | Sequential dependencies |
| **By file group** | Separate changes for groups needing different reviewers | Cross-cutting concerns |
| **Horizontal** | Create shared code/stubs first, then consumers | Layered architecture |
| **Vertical** | Break into smaller full-stack slices of the feature | Feature work |

**When large changes are acceptable:** Complete file deletions and automated refactoring where the reviewer only needs to verify intent, not every line.

**Separate refactoring from feature work.** A change that refactors existing code and adds new behavior is two changes — submit them separately. Small cleanups (variable renaming) can be included at reviewer discretion.

## Change Descriptions

Every change needs a description that stands alone in version control history.

**First line:** Short, imperative, standalone. "Delete the FizzBuzz RPC" not "Deleting the FizzBuzz RPC." Must be informative enough that someone searching history can understand the change without reading the diff.

**Body:** What is changing and why. Include context, decisions, and reasoning not visible in the code itself. Link to bug numbers, benchmark results, or design docs where relevant. Acknowledge approach shortcomings when they exist.

**Anti-patterns:** "Fix bug," "Fix build," "Add patch," "Moving code from A to B," "Phase 1," "Add convenience functions."

## Review Process

### Step 1: Understand the Context

Before looking at code, understand the intent:

```
- What is this change trying to accomplish?
- What spec or task does it implement?
- What is the expected behavior change?
```

### Step 2: Review the Tests First

Tests reveal intent and coverage:

```
- Do tests exist for the change?
- Do they test behavior (not implementation details)?
- Are edge cases covered?
- Do tests have descriptive names?
- Would the tests catch a regression if the code changed?
- Are test doubles substituted only at ports? Module mocking, patching
  internals, or spying on private methods is a Required finding — the
  fake belongs at the architectural boundary (see ports-and-adapters).
- For a user story: does every acceptance criterion have an executable
  specification, written in domain language with no implementation
  detail (see acceptance-testing)?
```

Answer the last question by experiment, not by reading. Invert one condition the change adds (drop a negation, swap `&&` for `||`), run the suite, then restore the file from a copy. A mutation that stays green is a finding: name the test case that is missing.

### Step 3: Review the Implementation

Walk through the code with the five axes in mind:

```
For each file changed:
1. Correctness: Does this code do what the test says it should?
2. Readability: Can I understand this without help?
3. Architecture: Does this fit the system?
4. Security: Any vulnerabilities?
5. Performance: Any bottlenecks?
```

### Step 4: Categorize Findings

Before reporting a finding, check it against the callers, guards and tests that reach the changed code, and drop it if they rule it out. Label defects that already exist in the base separately from regressions this change introduces. Zero findings is a valid result; do not invent one.

Label every comment with its severity so the author knows what's required vs optional:

| Prefix | Meaning | Author Action | In the record (Step 6) |
|--------|---------|---------------|------------------------|
| *(no prefix)* | Required change | Must address before merge | `required` |
| **Critical:** | Blocks merge | Security vulnerability, data loss, broken functionality | `critical` |
| **Nit:** | Minor, optional | Author may ignore — formatting, style preferences | `nit` |
| **Optional:** / **Consider:** | Suggestion | Worth considering but not required | `optional` |
| **FYI** | Informational only | No action needed — context for future reference | `fyi` |

This prevents authors from treating all feedback as mandatory and wasting time on optional suggestions.

**Lead with what matters.** Order findings by leverage: correctness and security first, then structural regressions and missed simplifications, then everything else. Don't bury a real issue under cosmetic nits — a few high-conviction comments beat a long list. If you have one structural problem and ten nits, the structural problem *is* the review.

### Step 5: Verify the Verification

Check the author's verification story:

```
- What tests were run?
- Did the build pass?
- Was the change tested manually?
- Are there screenshots for UI changes, at phone and desktop widths, in each key state? (frontend-ui-engineering, Visual Verification Checkpoint)
- Is there a before/after comparison?
```

Before you run tests or probes yourself, confirm the checkout is clean and on the reviewed ref (`git status --short` is empty and `git rev-parse HEAD` matches the PR head), and name that ref in the review. A working copy can hold uncommitted edits from another session, so evidence from it may describe code that is not in the change.

### Step 6: Write the Review Record

A merge with no review fixes looks the same whether the code was reviewed and found clean or never reviewed. Close every review with a record: git trailers in the **last paragraph** of the merge commit message, one line per reviewer you considered.

```
Merge feat/notes-sync: sync notes offline

Reviewed-by-agent: code-reviewer (ran, 5 findings: 1 required, 3 optional, 1 nit; 3 fixed)
Reviewed-by-agent: security-auditor (ran, 0 findings)
Reviewed-by-agent: design-conformance-reviewer (skipped: offline banner reuses the existing Banner component; no token, layout or golden changed)
Review-finding: code-reviewer required/missing-test fixed
Review-finding: code-reviewer optional/error-handling deferred #412
Review-finding: code-reviewer nit rejected: matches the formatter the project already runs
Review-obligation: thin-rendering (addressed by code-reviewer)
Visual-check: ran (390w webkit, 1280w chromium; states: loading, empty, error, populated)
```

A session that reviewed the change itself, with no separate reviewer:

```
Merge fix/fee-rounding: round fees half-even

Review by this session: read the diff and its tests; 1 required finding (no test for a zero fee), fixed.

Reviewed-by-agent: code-reviewer (skipped: no separate reviewer ran; this session reviewed it, see above)
```

- `Reviewed-by-agent: <agent> (ran, <N> findings[: <count> <severity>, …][; <M> fixed])` or `(skipped: <reason>)`. List a reviewer that found nothing as `0 findings`. Don't leave it out. A skip without a reason is invalid. A skip reason names what in this diff makes the reviewer unnecessary, and is true of this diff; a reason that would fit any diff ("not needed", "n/a") is not a reason. The one reason that fits any diff is a review this session did itself (next bullet). The tallies use the Step 4 labels in lower case (`critical`, `required`, `optional`, `nit`, `fyi`) and sum to N; without tallies the form is `, <M> fixed`.
- `ran` means the reviewer ran as a separate agent, so a trace of it exists: a subagent started for the review (for example an Agent or Task tool call), or another session given that persona's file or a brief that asks for its review. The session that writes the record reading the diff itself is not a run, however carefully it reviewed and even when it followed the persona's checklist. In that case list the persona as skipped, `Reviewed-by-agent: code-reviewer (skipped: no separate reviewer ran; this session reviewed it, see above)`, and say in the body of the message, above the trailer block, what your own review covered and found. Your review's findings go in that text, not in `Review-finding:` lines, which belong to reviewers that ran; a critical finding still blocks the merge. Where the router's skip policy (`|skip: never`, or keys that are not true of this diff) or an obligation refuses that skip, start the reviewer as a subagent or another session; don't pick a skip key to get past it.
- `Review-finding: <agent> <severity> deferred <issue>` or `Review-finding: <agent> <severity> rejected: <reason>`: one line for each finding not fixed, so the record says what happened to all N, not only the M fixed. The issue is `#123`, `group/repo#123`, `group/repo!123`, `PROJ-123` or a URL. FYI notes need no line. A critical finding can't be deferred, because it blocks the merge: fix it, or reject it with a reason if the reviewer was wrong.
- A class after the severity names the kind of finding in one kebab-case word (`optional/error-handling`), so a report over many merges can show which kinds recur and deserve a rule. It is optional. `Review-finding: <agent> <severity>/<class> fixed` classes a fixed finding; it needs the class and is optional too.
- The report counts classes by exact name, and each review starts with no memory of the names earlier reviews used, so pick the closest class from this list:
  - `missing-test`: behaviour changed with no test for it
  - `weak-test`: a test that would not fail if the behaviour broke
  - `edge-case`: an unhandled boundary, empty or null input
  - `error-handling`: a failure path that is swallowed, wrong or missing
  - `input-validation`: untrusted input used without a check
  - `naming`: a name that misleads or breaks the project's vocabulary
  - `dead-code`: unused or unreachable code left behind
  - `duplication`: a near copy of something that already exists
  - `complexity`: more branches, layers or concepts than the job needs
  - `boundary-violation`: a dependency reached without going through its port, or logic placed in the wrong layer
  - `dependency`: a new or upgraded dependency that is unneeded or unvetted
  - `docs-mismatch`: docs, comments or messages that disagree with the code
  - `security`: a vulnerability not covered by a narrower class
  - `performance`: avoidable cost on a hot or unbounded path
  - `concurrency`: a race, ordering or shared-state problem

  Coin a new kebab-case class only when none fits, and name the kind of problem, not the specific bug: `error-handling`, not `retry-loop-swallows-timeout`. A project can keep its own additions in its agent instructions. A class not on the list is still valid.
- `Review-obligation: <id> (addressed by <agent>)`: one line for each review obligation the diff incurred (a TDD exemption that requires a reviewer).
- When `probity-review-route` prints a third field for a reviewer, it is that route's skip policy. `|skip: never`: run the reviewer. `|skip: <key>, …`: run it, or record `(skipped: <key>)` or `(skipped: <key>: <explanation>)` with one of those keys and one space after the colon; any other reason is refused at the merge.
- `Visual-check:` records what the visual verification checkpoint captured, or `skipped: <reason>`.
- `Device-check: ran (<what and where>)` or `Device-check: skipped: <reason>` records whether the change was tried on a real device or against the live service. A project can require it for the paths it names (`record.deviceCheck`), and can limit the skip reasons. Write `ran` only for a run that covered this change, and name the device or environment and what was exercised.
- Keep the record and any other trailers (`Co-Authored-By`, `Signed-off-by`) in **one** final block, with no blank line between them. A trailer paragraph after the record hides it from git and from the gate.
- The merge has to create a commit whose message holds the record, so don't land the change as a fast-forward. Use the merge command the project's agent instructions name, and pass the record as the merge message: for example `glab mr merge <iid> -m "…"` on GitLab, or `gh pr merge <number> --merge --body "…"` on GitHub. When they name none, use `git merge --no-ff <branch> -m "…"`. On GitLab, a project set to fast-forward merges creates no merge commit whatever the message says; report that instead of merging without a record.

If the project configures a review router (`probity-review-route`), run every agent it selects, or list it as skipped with a reason. Don't drop a reviewer silently. When the router selects no agents, the record still needs a line, because a merge with no record looks unreviewed: `Reviewed-by-agent: code-reviewer (skipped: router selected no agents)`. Without a router, decide from the diff which reviewers to consider: a change to UI source or page assets that has a design source considers `design-conformance-reviewer`, a change to what a user sees or operates considers `accessibility-auditor`, and a new or reshaped integration point considers `observability-coverage-auditor`. The Composition block at the end of each file in `agents/` says when that persona runs. The proxy personas (`domain-expert-proxy`, `product-owner-proxy`) are not reviewers: they stand in for people during discovery and specification, and are never listed in a review record. Agent names are the persona file names in `agents/`. A plugin prefix (`agent-skills:code-reviewer`) is accepted and matched as the bare name. The record states what happened. It does not claim the review was enough: a skip with an honest reason beats a reviewer listed as ran when it never did. A session's own review recorded as a persona that ran is that case, which is why it goes in the message body with the persona skipped. A project can enforce the record at merge time and in CI, and can require the tallies and `Review-finding:` lines with `record.requireFindingDispositions`. See `requireReviewRecord` and `probity-review-record` in [the Probity options reference](../../hooks/probity/docs/options.md#review-record-requirereviewrecord); `probity-review-report` summarizes the records over a branch's history.

## Multi-Model Review Pattern

Use different models for different review perspectives:

```
Model A writes the code
    │
    ▼
Model B reviews for correctness and architecture
    │
    ▼
Model A addresses the feedback
    │
    ▼
Human makes the final call
```

This catches issues that a single model might miss — different models have different blind spots.

**Example prompt for a review agent:**
```
Review this code change for correctness, security, and adherence to
our project conventions. The spec says [X]. The change should [Y].
Flag any issues as Critical, Required, Optional, Nit, or FYI.
```

## Dead Code Hygiene

After any refactoring or implementation change, check for orphaned code:

1. Identify code that is now unreachable or unused
2. List it explicitly
3. **Ask before deleting:** "Should I remove these now-unused elements: [list]?"

Don't leave dead code lying around — it confuses future readers and agents. But don't silently delete things you're not sure about. When in doubt, ask.

```
DEAD CODE IDENTIFIED:
- formatLegacyDate() in src/utils/date.ts — replaced by formatDate()
- OldTaskCard component in src/components/ — replaced by TaskCard
- LEGACY_API_URL constant in src/config.ts — no remaining references
→ Safe to remove these?
```

## Review Speed

Slow reviews block entire teams. The cost of context-switching to review is less than the waiting cost imposed on others.

- **Respond within one business day** — this is the maximum, not the target
- **Ideal cadence:** Respond shortly after a review request arrives, unless deep in focused coding. A typical change should complete multiple review rounds in a single day
- **Prioritize fast individual responses** over quick final approval. Quick feedback reduces frustration even if multiple rounds are needed
- **Large changes:** Ask the author to split them rather than reviewing one massive changeset

## Handling Disagreements

When resolving review disputes, apply this hierarchy:

1. **Technical facts and data** override opinions and preferences
2. **Style guides** are the absolute authority on style matters
3. **Software design** must be evaluated on engineering principles, not personal preference
4. **Codebase consistency** is acceptable if it doesn't degrade overall health

**Don't accept "I'll clean it up later."** Experience shows deferred cleanup rarely happens. Require cleanup before submission unless it's a genuine emergency. If surrounding issues can't be addressed in this change, require filing a bug with self-assignment.

## Honesty in Review

When reviewing code — whether written by you, another agent, or a human:

- **Don't rubber-stamp.** "LGTM" without evidence of review helps no one.
- **Don't soften real issues.** "This might be a minor concern" when it's a bug that will hit production is dishonest.
- **Quantify problems when possible.** "This N+1 query will add ~50ms per item in the list" is better than "this could be slow."
- **Push back on approaches with clear problems.** Sycophancy is a failure mode in reviews. If the implementation has issues, say so directly and propose alternatives.
- **Accept override gracefully.** If the author has full context and disagrees, defer to their judgment. Comment on code, not people — reframe personal critiques to focus on the code itself.

## Dependency Discipline

Part of code review is dependency review:

**Before adding any dependency:**
1. Does the existing stack solve this? (Often it does.)
2. How large is the dependency? (Check bundle impact.)
3. Is it actively maintained? (Check last commit, open issues.)
4. Does it have known vulnerabilities? (`npm audit`)
5. What's the license? (Must be compatible with the project.)

**Rule:** Prefer standard library and existing utilities over new dependencies. Every dependency is a liability.

**Upgrading an existing dependency** is a code change like any other, and the riskiest upgrades are the ones merged in bulk with a message like "bump deps." Review them with the same discipline:

1. **Read the changelog, not just the version number.** Semver is a promise the maintainer may not have kept — a "patch" can carry a behavioral change. For a major bump, read the migration notes and find what breaks.
2. **One dependency per change.** Upgrade and merge them individually (or in small related groups). When a bulk bump breaks the build, you've lost which package did it; a single-package change makes the cause obvious and the revert clean.
3. **Let the tests decide.** The upgrade is verified by a green suite before *and* after, not by "it installed." If coverage around the dependency's behavior is thin, that gap is the real finding — add a test first.
4. **Mind the transitive graph.** Most installed packages are ones nobody chose directly. Review the lockfile diff, not just `package.json`; a single direct bump can pull in dozens of indirect changes.
5. **Keep the lockfile honest.** Commit it, review its diff, and never hand-edit it. The lockfile is the thing that actually pins what ships.

For triaging `npm audit` findings and supply-chain risk (typosquatting, compromised maintainers), follow the `security-and-hardening` skill — this section covers the upgrade *workflow*, that one covers the security verdict.

## The Review Checklist

```markdown
## Review: [PR/Change title]

### Context
- [ ] I understand what this change does and why

### Correctness
- [ ] Change matches spec/task requirements
- [ ] Edge cases handled
- [ ] Error paths handled
- [ ] Tests cover the change adequately

### Readability
- [ ] Names are clear and consistent
- [ ] Logic is straightforward
- [ ] No unnecessary complexity

### Architecture
- [ ] Follows existing patterns
- [ ] No unnecessary coupling or dependencies
- [ ] Appropriate abstraction level
- [ ] Refactors reduce complexity rather than relocate it
- [ ] No feature logic in shared modules; file stays within a healthy size
- [ ] Unowned/separately-deployed dependencies (incl. UI, frameworks, OS clock/fs/env) reached only through ports; adapters are translation-only
- [ ] Test doubles substituted at ports only — no internal mocking or module patching
- [ ] Acceptance-level tests state behavior in domain language, free of UI/endpoint detail

### Security
- [ ] No secrets in code
- [ ] Input validated at boundaries
- [ ] No injection vulnerabilities
- [ ] Auth checks in place
- [ ] External data sources treated as untrusted

### Performance
- [ ] No N+1 patterns
- [ ] No unbounded operations
- [ ] Pagination on list endpoints

### Verification
- [ ] Tests pass
- [ ] Build succeeds
- [ ] Manual verification done (if applicable)

### Verdict
- [ ] **Approve** — Ready to merge
- [ ] **Request changes** — Issues must be addressed
```
## See Also

- For detailed security review guidance, see `references/shared/security-checklist.md`
- For performance review checks, see `references/shared/performance-checklist.md`
- For the dependency-boundary rules enforced in the Architecture axis, see `ports-and-adapters`
- For what makes an acceptance test reviewable as a specification, see `acceptance-testing`

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "It works, that's good enough" | Working code that's unreadable, insecure, or architecturally wrong creates debt that compounds. |
| "I wrote it, so I know it's correct" | Authors are blind to their own assumptions. Every change benefits from another set of eyes. |
| "We'll clean it up later" | Later never comes. The review is the quality gate — use it. Require cleanup before merge, not after. |
| "AI-generated code is probably fine" | AI code needs more scrutiny, not less. It's confident and plausible, even when wrong. |
| "The tests pass, so it's good" | Tests are necessary but not sufficient. They don't catch architecture problems, security issues, or readability concerns. |
| "The refactor makes it cleaner" | Relocating complexity isn't reducing it. If the reader still holds the same number of concepts, the structure didn't improve — look for the version where branches disappear. |
| "It's only a small addition to this file" | Small diffs still push files past a healthy size and bolt branches onto unrelated flows. Judge the resulting structure, not the diff size. |
| "It's just a version bump" | A bump is a behavior change you didn't write. Read the changelog; semver doesn't guarantee no breakage. |
| "I'll upgrade everything in one PR to save time" | A bulk bump that breaks the build hides which package did it. One dependency per change keeps the cause and the revert clean. |
| "It's one direct call to the SDK/clock, a port is overkill" | One direct call is how the boundary erodes — the next reviewer cites this one as precedent. The port already has a second implementation waiting: the test fake. |
| "The test mocks our internal class, but it's green" | Green while welded to today's structure. Doubles swapped anywhere but a port shrink the real code under test and break on refactor. |
| "I did the review the persona would do, so it ran" | A `ran` line tells the merge reader a separate agent looked at the change, and no gate can check it. Your own pass is still one session's view: list the persona as skipped and describe your review above the trailers (Step 6). |

## Red Flags

- PRs merged without any review
- A merge into the main branch with no review record, or one that lists only the reviewers who found something
- A reviewer recorded as `ran` when no separate agent ran it: no subagent call (such as Agent or Task) in the session, and no other session given its brief
- Review that only checks if tests pass (ignoring other axes)
- "LGTM" without evidence of actual review
- Security-sensitive changes without security-focused review
- Large PRs that are "too big to review properly" (split them)
- No regression tests with bug fix PRs
- Review comments without severity labels — makes it unclear what's required vs optional
- Accepting "I'll fix it later" — it never happens
- A refactor that moves code around without reducing the number of concepts a reader must hold
- A change that grows an already-large file instead of decomposing it
- New conditionals scattered into unrelated code paths (a missing abstraction)
- A bespoke helper that duplicates an existing canonical one, or feature logic placed in a shared module
- A diff introducing a second name for an existing domain concept, or new domain vocabulary with no glossary update
- Core/business code newly importing a framework, vendor SDK, ORM, or OS facility directly instead of a port
- An adapter diff adding conditionals on domain concepts, retries with fallback decisions, or validation
- Tests added or changed to mock internal modules/classes rather than substitute a fake at a port
- Acceptance/E2E tests in the diff scripted against pages, buttons, selectors, or endpoints instead of stating behavior
- A bulk "bump dependencies" PR with no changelog review and no per-package isolation
- A lockfile change that's hand-edited, uncommitted, or merged without reviewing its diff

## Verification

After review is complete:

- [ ] All Critical issues are resolved
- [ ] All Required (no-prefix) changes are resolved or explicitly deferred with justification
- [ ] Tests pass
- [ ] Build succeeds
- [ ] The verification story is documented (what changed, how it was verified)
- [ ] The merge message ends with a review record that lists every reviewer considered, ran or skipped with a reason, with `ran` only for a reviewer that ran as a separate agent
- [ ] Dependency upgrades were reviewed against their changelog, isolated per package, and verified by a green suite with the lockfile diff reviewed

**Presumptive blockers:** surface and propose the simpler design for each of these; escalate to Required only when the change actively makes structure worse: a refactor that relocates complexity instead of reducing it; a change that pushes a file past the size boundary with no decomposition; feature logic added to a shared module; a near-duplicate of an existing canonical helper; a silent fallback that hides an unclear invariant.
