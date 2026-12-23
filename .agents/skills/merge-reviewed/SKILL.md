---
name: merge-reviewed
description: Merge a repository PR after independent approval of its exact commit and successful CI under the owner's standing authorization.
---
# Merge reviewed work

**Trigger:** A reviewed PR ready to merge to main. **Inputs:** actual independent reviewer handoff, repository/PR, exact base and candidate SHAs, current GitHub checks and protection.

The owner authorized conditional automatic merges on 2026-12-23. This permits agent-operated merges while working; it does not schedule an unattended service. Follow the previous approved policy when reviewing workflow changes; this user authorization permits the merge-policy relaxation, not weaker review or tests.

1. Read the actual fresh independent review. Require APPROVED, no unresolved findings, exact base/head, and reviewer context with no implementation role. Missing, blocked, self-authored or stale review stops the merge. A developer must never invent an approval record. Fix findings, preserve regressions, rerun checks, and obtain a new independent verdict after changes, including rebases and migration conflict resolution.
2. Merge dependencies first. Refresh dependent branches, run checks, and obtain review again. Do not merge a stacked PR into a feature branch as a substitute for main.
3. Record the real handoff as local JSON (outside version control) with `repository`, `pull_request`, `base_sha`, `head_sha`, `verdict: "APPROVED"`, `findings: []`, `independent: true`, and `reviewer` context identifier. Include commands/results and limitations in the PR body. This JSON is a record, not proof that review was independent; the agent must verify the handoff itself.
4. Run `python scripts/merge_reviewed.py --repo OWNER/REPO --pr NUMBER --review PATH` for a read-only gate. Missing, pending, skipped, cancelled or failed CI blocks the merge. Wait for active CI without busy polling. Diagnose failures; never weaken checks, bypass branch rules, force push main, use `--admin`, or set GitHub auto-merge on a branch that can acquire an unreviewed head.
5. Once ready, run the same command with `--execute`. It rechecks review/base/head/CI and uses the synchronous REST merge endpoint with `sha` matching the reviewed head. Do not substitute `gh pr merge`: it can implicitly enqueue even without `--auto`. If repository rules require a queue, stop rather than schedule a later merge. Only the head is atomically pinned; base matching is checked in snapshots, and strict required checks remain authoritative at merge time. A concurrent base advance already contained in the reviewed head may satisfy strict checks, so do not claim an atomic exact-base guarantee. Confirm the resulting merge before refreshing local main. If GitHub rejects a race, fetch current state and renew the changed candidate's review instead of forcing a merge. Stop after the workflow's three materially different unsuccessful attempts at the same blocker.

**Exit:** Confirmed merge of the reviewed head, or BLOCKED with the failed gate and evidence. No new permission prompt is needed within this standing authorization; explicit withdrawal stops merge work.

**Example:** A new head after approval fails the gate even if CI is green. Rebase, test, and get independent approval for that new base/head before retrying.
