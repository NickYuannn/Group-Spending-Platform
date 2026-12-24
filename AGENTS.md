# Repository agent workflow

Read the issue and load **only** relevant context: use `python scripts/route_review.py --paths <files>` (or `--diff-range BASE..HEAD`) to identify risk level, required domain skills, relevant `docs/PRD.md` sections, and matching `docs/lessons.md` tags. Always load applicable global product, security, and financial invariants, and expand context whenever ambiguity or cross-component impact warrants it. Canonical skills live in `.agents/skills`; see `docs/workflow.md` for discovery behavior, section index, and onboarding.

When the user reports low usage remaining, or a usage limit is otherwise known to be near, prepare a session handoff as described in `docs/workflow.md` while there is time to do so.

Use `development` for each issue and load `regression-testing` and `continuous-improvement` when applicable. Preserve acceptance and regression coverage, run focused and broader checks (prefer `python scripts/verify_checks.py` for concise pass output), and never weaken tests, hide failures, hardcode results, or bypass gates. Diagnose environment failures rather than manufacturing unit tests. Stop after three unsuccessful materially different attempts at the same blocker; report evidence and options.

Before creating any PR, obtain an independent review of the exact candidate commit using `independent-review` plus the router's selected domain skills. Fix findings and repeat checks and review for every subsequent code, test, or skill change. If independent review is unavailable, report BLOCKED and do not create a PR. The owner explicitly authorizes agents to merge to main after an independent reviewer approves that exact candidate with no unresolved findings and all required CI passes. Use `merge-reviewed`; do not bypass branch protection or queue merges that can follow an unreviewed head. A changed candidate or base requires renewed checks and review. This standing authorization ends if the owner withdraws it.

Workflow and skill changes are reviewed under the previously approved policy, not by the proposed changes themselves. Human approval is required to relax policy. Never store credentials or sensitive data in lessons, metrics, or evidence.

Agents must prioritize free, open-source, and local development tools. The MVP must incur no costs: do not activate paid services, enable billing, purchase subscriptions, or consume paid API credits without explicit human approval. All external integrations must support local or mocked testing at no cost.
