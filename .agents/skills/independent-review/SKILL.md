---
name: independent-review
description: Independently review the exact candidate commit before any PR is created.
---
# Independent review

**Trigger:** Every candidate before PR creation and every changed candidate after a finding. **Inputs:** issue, PRD, relevant contracts and lessons, base SHA, candidate SHA, baseline and developer's checks.

1. Use a fresh context and a reviewer with no implementation role. Load this skill and select applicable specialized review skills, such as security, financial invariants, database concurrency or UI/accessibility, if available. Record selected skills and unavailable relevant skills.
2. Independently read the issue, PRD, applicable policy and actual diff from base to candidate. For workflow or skill changes use the previously approved policy; proposed changes cannot authorize themselves. For bootstrap #21 use its issue requirements. Flag policy relaxation for human approval.
3. Independently run relevant checks against the exact candidate and inspect acceptance criteria, edge cases, regressions, security and product invariants as applicable. Report baseline/environment limitations and evidence. Do not rely solely on the developer's summary.
4. Return **APPROVED**, **CHANGES_REQUIRED**, or **BLOCKED**, with candidate SHA, findings and locations, commands/results, selected skills and limitations. Approve only when requirements and relevant checks are satisfied. If review cannot be independent or checks cannot establish confidence, report BLOCKED.

**Exit:** A written verdict tied to the base and candidate SHA. Any subsequent code, test or skill change or changed base invalidates approval; review the new candidate again. No PR before approval. The owner authorizes automatic merge only after independent approval with no unresolved findings and passing CI; merge-reviewed checks the handoff and current GitHub state.

**Example:** A reviewer checks the committed diff and runs the workflow validator, then reports `APPROVED`, the full SHA, command results and any limitations. A missing required check yields BLOCKED, not approval.
