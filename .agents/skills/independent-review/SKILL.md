---
name: independent-review
description: Independently review the exact candidate commit using risk-aware depth before any PR is created.
---
# Independent review

**Trigger:** Every candidate before PR creation and every changed candidate after a finding or base change. **Inputs:** issue, targeted PRD sections, base SHA, full candidate SHA, baseline, developer checks, and `scripts/route_review.py --diff-range BASE..HEAD` output.

1. Use a fresh context and a reviewer with no implementation role. Confirm risk level via `scripts/route_review.py` (`Level 1` docs/cosmetic, `Level 2` standard feature/API/UI, `Level 3` critical auth/authorization/money/migrations/deps/policy; unknown/ambiguous escalates). Reviewer may escalate; developer cannot downgrade. Load this skill plus only the router's selected domain skills; record selected and unavailable skills.
2. Read the issue, applicable policy, and actual diff from base to candidate:
   - **Level 1:** Verify factual accuracy, links, and zero unintended policy or behavior edits.
   - **Level 2:** Verify acceptance criteria, edge cases, regressions, accessibility/UI or API behavior, and relevant tests.
   - **Level 3:** Deeply verify security, financial/ledger invariants, concurrency/locking, migrations, dependencies, and failure paths. For workflow/policy changes, review strictly against the **previously approved policy** and flag any relaxation for human approval.
3. On corrected candidates, use **focused re-review** of the fix and affected behavior while still re-evaluating full candidate scope, verifying exact base/head SHAs, and rerunning relevant checks. Never reuse stale approval or skip required CI.
4. Return **APPROVED**, **CHANGES_REQUIRED**, or **BLOCKED**, with exact base and full candidate SHAs, risk level, findings with `file:line`, commands/results, selected skills, and limitations. Approve only when acceptance criteria and relevant checks pass.

**Exit:** SHA-bound written verdict. Any code, test, skill, or base change invalidates approval. **Example:** A `src/server/auth.ts` edit routes to Level 3 with `auth-security`; a typo fix in `README.md` routes to Level 1 while still requiring independent review and CI.
