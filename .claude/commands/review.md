---
description: Conduct a five-axis code review — correctness, readability, architecture, security, performance
disable-model-invocation: true
---

Invoke the agent-skills:code-review-and-quality skill.

Review the current changes (staged or recent commits) across all five axes:

1. **Correctness** — Does it match the spec? Edge cases handled? Tests adequate?
2. **Readability** — Clear names? Straightforward logic? Well-organized?
3. **Architecture** — Follows existing patterns? Clean boundaries? Right abstraction level?
4. **Security** — Input validated? Secrets safe? Auth checked? (Use security-and-hardening skill)
5. **Performance** — No N+1 queries? No unbounded ops? (Use performance-optimization skill)

Categorize findings as Critical, Required, Optional, Nit, or FYI.
Output a structured review with specific file:line references and fix recommendations.

End with the review record (code-review-and-quality, Step 6) for the merge commit message. Write one `Reviewed-by-agent:` trailer per reviewer considered, using `(ran, N findings[, M fixed])` or `(skipped: <reason>)`, and list a reviewer that found nothing as `0 findings`. `ran` means the reviewer ran as a separate agent (a subagent or another session); this command reviews in the current session and starts none, so unless a reviewer ran separately, list it as `Reviewed-by-agent: code-reviewer (skipped: no separate reviewer ran; this session reviewed it, see above)` and say above the trailer block what this review covered and found, and what happened to each finding. Where the router's skip policy or an obligation refuses that skip, start the reviewer as Step 6 says. A skip reason names what in this diff makes the reviewer unnecessary; one that would fit any diff ("not needed", "n/a") is not a reason, except the self-review reason above. A clean change with no findings is a valid result. For a reviewer that ran, and only then, add severity tallies (`ran, N findings: 1 required, 2 nit; M fixed`) and one `Review-finding:` line per finding not fixed, other than FYI notes, deferred to an issue or rejected with a reason. A critical finding can't be deferred: fix it, or reject it with a reason. A kebab-case class after the severity (`optional/error-handling`) names the kind of finding (pick the closest from the list in Step 6), and `<severity>/<class> fixed` classes a fixed one.
