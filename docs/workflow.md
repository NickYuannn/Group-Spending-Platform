# Developer workflow and onboarding

Read `AGENTS.md`, the issue, PRD, relevant contracts and `docs/lessons.md`. Confirm issue dependencies and baseline checks, and work on a dedicated branch or worktree. Record actual baseline commands and failures on each issue.

## Skill discovery

`.agents/skills/<name>/SKILL.md` is the single canonical source. Codex supports this repository skill location; invoke by name when listed or explicitly instruct the agent to read the file. In the bootstrap session these newly created skills were not listed, including in a fresh reviewer context, so automatic discovery of these files has not been verified. Restart the session and check the available skill list before relying on discovery; explicit file reads are the verified handoff fallback. Other coding agents may not discover this directory; instruct them to read `AGENTS.md` and the relevant canonical files explicitly. No other agent's automatic discovery is claimed or duplicate skill copies maintained.

Start with `development`; load `regression-testing` for reproducible defects and `continuous-improvement` for lessons. Before every PR, an independent reviewer loads `independent-review` and applicable specialized skills if available. Use `merge-reviewed` after exact-commit approval and successful CI. Skills are instructions, not executable enforcement. Human approval is required to relax policy; skill and workflow changes are reviewed against the previously approved policy. Issue #21 defines the initial bootstrap policy. On 2026-12-23 the owner explicitly authorized automatic merges to main conditional on independent review finding no issues and CI passing; #29 records that authorization and its implementation.

## Handoff and PR evidence

### Low-usage session handoff

When the user reports low usage remaining or the agent knows a usage limit is near, prepare a concise handoff before the session ends. Do not assume access to a usage meter or claim an exact remaining allowance unless it is actually available. Give the handoff to the user and, when useful for resuming repository work, save it in a clearly named local untracked file; do not commit transient status or include credentials, tokens, passwords, personal data, or other secrets. Identify any local file and whether it is untracked so the next agent can find it.

Include the user's goal and priorities; completed and outstanding work; current issue and PR links; relevant branch, worktree, base and candidate SHA; uncommitted changes and their ownership where known; tests and review/CI results with commands and limitations; blockers and pending approvals; and ordered next steps. Distinguish verified facts from assumptions, report unknowns explicitly, and recheck live status when resuming. Do not imply a candidate is reviewed, merged or passing without evidence. Preserve all existing review and merge gates; the handoff is not an approval.

### Reviewer handoff and PR evidence

Send a fresh reviewer with no implementation role: issue link and acceptance criteria, base and full candidate commit SHAs, PRD and relevant contract locations, baseline failures, commands and results, and known limitations. The reviewer reads the actual diff and runs relevant checks independently. They return a verdict, full candidate SHA, findings with locations, commands/results, skills used and limitations. Fix findings, commit a new candidate, rerun checks and obtain a new review. If independent review is unavailable or blocked, report BLOCKED and do not create a PR.

Include in the PR: issue link; behavior and scope; baseline and test commands/results; reviewer identity/context, verdict and exact base/head SHAs; skills used; lessons and safeguard verification (or why none is warranted); and known limitations. Verify the reviewed SHA is the PR head at creation. Later code, test or skill changes, rebases or a changed base require another review before merge. The owner's standing authorization permits the agent to merge once these conditions and CI are satisfied; no repeated approval prompt is needed.

## Verification and enforcement

Run `python scripts/verify_workflow.py` for a structural check and a small regression/review-loop demonstration. The demonstration verifies its intentionally broken behavior fails, its corrected behavior passes, and a changed SHA invalidates approval; it does not prove that human or agent instructions are followed. Run `python -m unittest discover -s scripts -p "test_*.py"` for behavioral merge-gate tests; CI runs both commands.

The issue #1 CI runs lint, type, unit, integration and workflow checks on PRs. Main branch protection requires the GitHub Actions check, applies to administrators and disables force pushes and deletion. The solo developer explicitly approved removing GitHub's required approving-review and last-pusher-approval settings; GitHub no longer enforces a separate approving review. Independent agent review of the exact candidate remains required by the workflow. Verify repository settings and checks rather than assuming they remain active.

### Agent-operated conditional merge

`python scripts/merge_reviewed.py --repo OWNER/REPO --pr NUMBER --review PATH` reads a local JSON record of the actual fresh reviewer handoff and checks the live PR, exact base/head, all reported and required CI checks, and strict main protection including administrators. It is read-only by default; add `--execute` to merge after the gate passes. The merge request uses the reviewed head SHA and never bypasses repository rules. It does not queue GitHub auto-merge, which could later follow an unreviewed head. Dependencies must be merged first; refresh affected branches and repeat tests/review before retrying.

The local JSON fields are `repository`, `pull_request`, `base_sha`, `head_sha`, `verdict`, `findings`, `independent` and `reviewer`. Copy the real verdict and reviewer context, not a developer's assertion of approval; use `APPROVED`, empty findings and `independent: true` only after that handoff actually occurs. Store the record outside version control. Missing, stale or blocked review, absent/pending/skipped/failed checks, conflicts or changed base/head observed by the gate stop the merge. If a race is rejected, inspect current GitHub state rather than retrying blindly. A confirmed merge is required before reporting success.

Mutation uses the synchronous REST merge endpoint with its expected-head `sha` field. Do not substitute `gh pr merge`: it can implicitly enqueue or enable auto-merge when queue rules apply, even without `--auto`. Queue requirements must produce a blocked merge instead. Only the head is guarded atomically. The base is checked in snapshots; strict checks reject most concurrent base advances, but a base advancing to an ancestor already contained in the reviewed head can still merge. This helper does not promise atomic exact-base comparison.

This is automation performed by the working agent under the owner's standing authorization. It does not install an unattended service, prove reviewer independence, authenticate local review JSON, or enforce an independent-review check on GitHub. The agent must read the actual independent handoff; a forged JSON file is not approval. GitHub enforces its required CI and branch rules at merge time; review provenance remains a procedural gate until a protected trusted reviewer service exists. The owner can withdraw standing authorization at any time.

### Proposed SHA-bound review gate

A future trusted GitHub App could record a reviewer verdict against the repository, PR number, base SHA, and exact head SHA after checking that the reviewer is authorized and distinct from the author. It would publish a required check for that head SHA only after an approval; a new head or changed base would require a new verdict. The app's identity, permissions and signing keys must be protected, and ordinary PR authors must not be able to forge its check or change its policy. The required check and human review must be enforced by a repository rule that prevents unauthorized bypass. Independently test invalidation on a new commit, author self-approval, unauthorized reviewers and rule bypass before claiming this gate is active. This is a design, not an implemented or verified enforcement mechanism; use only an approved zero-cost solution.
