# Developer workflow and onboarding

Read `AGENTS.md`, the issue, PRD, relevant contracts and `docs/lessons.md`. Confirm issue dependencies and baseline checks, and work on a dedicated branch or worktree. Record actual baseline commands and failures on each issue.

## Skill discovery

`.agents/skills/<name>/SKILL.md` is the single canonical source. Codex supports this repository skill location; invoke by name when listed or explicitly instruct the agent to read the file. In the bootstrap session these newly created skills were not listed, including in a fresh reviewer context, so automatic discovery of these files has not been verified. Restart the session and check the available skill list before relying on discovery; explicit file reads are the verified handoff fallback. Other coding agents may not discover this directory; instruct them to read `AGENTS.md` and the relevant canonical files explicitly. No other agent's automatic discovery is claimed or duplicate skill copies maintained.

Start with `development`; load `regression-testing` for reproducible defects and `continuous-improvement` for lessons. Before every PR, an independent reviewer loads `independent-review` and applicable specialized skills if available. Skills are instructions, not executable enforcement. Human approval is required to relax policy; skill and workflow changes are reviewed against the previously approved policy. Issue #21 defines the initial bootstrap policy.

## Handoff and PR evidence

Send a fresh reviewer with no implementation role: issue link and acceptance criteria, base and full candidate commit SHAs, PRD and relevant contract locations, baseline failures, commands and results, and known limitations. The reviewer reads the actual diff and runs relevant checks independently. They return a verdict, full candidate SHA, findings with locations, commands/results, skills used and limitations. Fix findings, commit a new candidate, rerun checks and obtain a new review. If independent review is unavailable or blocked, report BLOCKED and do not create a PR.

Include in the PR: issue link; behavior and scope; baseline and test commands/results; reviewer identity/context, verdict and exact SHA; skills used; lessons and safeguard verification (or why none is warranted); and known limitations. Verify the reviewed SHA is the PR head at creation. Later code, test or skill changes require another review before merge. A human authorizes merge.

## Verification and enforcement

Run `python scripts/verify_workflow.py` for a structural check and a small regression/review-loop demonstration. The demonstration verifies its intentionally broken behavior fails, its corrected behavior passes, and a changed SHA invalidates approval; it does not prove that human or agent instructions are followed. Review, human authorization and policy gates are currently instruction-only. No CI or branch protection is asserted active.

For #1, add CI to run the actual lint, type, unit, integration and relevant workflow checks on PRs; configure branch protection or rulesets to require successful checks and human review, prevent bypass and direct merges as appropriate, and validate these settings with an authorized repository administrator. Design a machine-verifiable SHA-bound independent-review gate before claiming it is enforced. Until verified, report these as planned controls.

### Proposed SHA-bound review gate

A future trusted GitHub App could record a reviewer verdict against the repository, PR number, base SHA, and exact head SHA after checking that the reviewer is authorized and distinct from the author. It would publish a required check for that head SHA only after an approval; a new head or changed base would require a new verdict. The app's identity, permissions and signing keys must be protected, and ordinary PR authors must not be able to forge its check or change its policy. The required check and human review must be enforced by a repository rule that prevents unauthorized bypass. Independently test invalidation on a new commit, author self-approval, unauthorized reviewers and rule bypass before claiming this gate is active. This is a design, not an implemented or verified enforcement mechanism; use only an approved zero-cost solution.
