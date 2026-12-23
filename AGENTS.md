# Repository agent workflow

Read the issue, `docs/PRD.md`, relevant contracts, and `docs/lessons.md` before work. Verify dependencies and baseline, then use a dedicated branch or worktree. Follow the canonical skills in `.agents/skills`; see `docs/workflow.md` for invocation and discovery.

When the user reports low usage remaining, or a usage limit is otherwise known to be near, prepare a session handoff as described in `docs/workflow.md` while there is time to do so.

Use the development skill for each issue and load regression-testing and continuous-improvement when applicable. Preserve acceptance and regression coverage, run focused and broader checks, and never weaken tests, hide failures, hardcode results, or bypass gates. Diagnose environment failures rather than manufacturing unit tests. Stop after three unsuccessful materially different attempts at the same blocker; report evidence and options.

Before creating any PR, obtain an independent review of the exact candidate commit using the independent-review skill. Fix findings and repeat checks and review for every subsequent code, test, or skill change. If independent review is unavailable, report BLOCKED and do not create a PR. The owner explicitly authorizes agents to merge to main after an independent reviewer approves that exact candidate with no unresolved findings and all required CI passes. Use the merge-reviewed skill; do not bypass branch protection or queue merges that can follow an unreviewed head. A changed candidate or base requires renewed checks and review. This standing authorization ends if the owner withdraws it.

Workflow and skill changes are reviewed under the previously approved policy, not by the proposed changes themselves. Human approval is required to relax policy. The bootstrap policy for issue #21 is the issue's stated requirements. Never store credentials or sensitive data in lessons or evidence.

Agents must prioritize free, open-source and local development tools. Agents must not activate paid services, enable paid billing, purchase subscriptions or introduce unavoidable recurring costs without explicit human approval. All external integrations must support mocked testing without consuming paid API credits.

The MVP must incur no costs. Use free, open-source, local tools and free services only when they require no payment or billing activation. Do not introduce paid usage, subscriptions, recurring charges, or paid API consumption; integrations must support local or mocked testing at no cost.
