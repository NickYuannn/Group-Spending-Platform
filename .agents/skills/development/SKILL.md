---
name: development
description: Carry an issue from baseline through tested candidate and independent review.
---
# Development

**Trigger:** Any repository issue. **Inputs:** issue, targeted `docs/PRD.md` sections, tagged `docs/lessons.md` rows, and domain skills selected by `scripts/route_review.py`.

1. Check dependencies and baseline, and create a dedicated branch or worktree. Load only relevant PRD sections, lesson tags, and domain skills (`database-migrations`, `auth-security`, `frontend-concurrency`, `financial-invariants`, `environment-troubleshooting`); expand context if scope is ambiguous.
2. Implement acceptance criteria with tests and edge cases. Invoke `regression-testing` for reproducible defects. Run checks via `python scripts/verify_checks.py --steps ...` (concise pass output, full logs on failure) plus broader required checks for the change.
3. After three unsuccessful materially different attempts at the same blocker, stop and report attempts, evidence, and options. Diagnose environment failures directly.
4. Invoke `continuous-improvement`; prefer types/DB constraints, tests, lint, or scripts before focused skills. Record verified lessons or state why none are warranted.
5. Commit the candidate. Run `python scripts/route_review.py --diff-range BASE..HEAD` and hand off to a fresh reviewer (`independent-review`) with no implementation role: issue, base and full candidate SHA, risk level, selected skills, commands/results, and limitations. Fix findings, rerun checks, and re-review every changed SHA.
6. Only after approval of that exact SHA, open a PR with the evidence in `docs/workflow.md`. After required CI passes, invoke `merge-reviewed` under the owner's standing authorization.

**Exit:** Tested candidate and SHA-bound approval, or BLOCKED with evidence; no PR when review is unavailable. **Example:** For a UI card change, load `frontend-concurrency`, verify unit + mobile E2E checks, route review (Level 2), and obtain exact-SHA approval before opening a PR.
