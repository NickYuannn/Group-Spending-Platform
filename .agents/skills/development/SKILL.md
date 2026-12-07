---
name: development
description: Carry an issue from baseline through tested candidate and independent review.
---
# Development

**Trigger:** Any repository issue. **Inputs:** issue, PRD, relevant contracts, lessons and current repository state.

1. Read inputs, verify dependencies and baseline, and create a dedicated branch or worktree. Record baseline failures.
2. Implement acceptance criteria with appropriate tests and edge cases. Invoke regression-testing for reproducible defects. Run focused checks, then relevant broader checks. Do not bypass or weaken gates.
3. After three unsuccessful materially different attempts at the same blocker, stop and report attempts, evidence and options. Diagnose environmental failures directly.
4. Invoke continuous-improvement; report lessons or why no new safeguard is warranted.
5. Commit the candidate. Request an independent reviewer with no implementation role, handing off the issue, base and exact candidate SHA, relevant commands, baseline and limitations. Invoke independent-review. Resolve findings and repeat checks and review on a new candidate SHA.
6. Only after approval of that exact SHA, create a PR with the evidence in `docs/workflow.md`. Human authorization is required to merge.

**Exit:** Tested candidate and SHA-bound approval, or BLOCKED with evidence; no PR when review is unavailable.

**Example:** For a rounding defect, reproduce the incorrect allocation with a failing test, fix it, run allocation and broader checks, and request review of the committed result.

When services share configurable connection settings, verify that the client or development proxy uses the same validated settings as the service, including a non-default configuration. For dependency overrides, run the affected integration path and a full dependency audit; document the reason and removal condition.
For migration tooling, exercise generation and repeated application against a disposable real database, and check path handling on the supported local platform.
Place transient integration fixtures outside linted and built source paths, and validate that concurrent checks do not scan files while they are being removed.
For authentication handlers, exercise state-changing requests from an untrusted origin before and after a session exists; do not assume the provider enforces every endpoint's origin policy.
For expiring records, test lock contention and evaluate expiry after the lock using an appropriate wall clock. For asynchronous selection views, test out-of-order successes and failures so stale responses cannot overwrite the current selection.
