# Developer workflow and onboarding

Read the issue and use `python scripts/route_review.py --paths <files>` (or `--diff-range BASE..HEAD`) to load only relevant context, skills, `docs/PRD.md` sections, and tagged `docs/lessons.md` rows. Always load applicable global product, security, and financial invariants, and expand context when ambiguity or cross-component impact warrants it.

## PRD quick-reference index (`docs/PRD.md`)
- §1–§2: Vision, problem, target users, hypotheses
- §3: MVP scope (`R1` auth/groups, `R2` proposals, `R3` discovery, `R4` split, `R5` negotiation, `R6` approval, `R7` sandbox funding, `R8` checkout, `R9` confirmation/settlement, `R10` history/recovery, `R11` analytics, `R12–R15` P1/P2)
- §4: Canonical 4-roommate user journey
- §5: Business rules & lifecycle state model (sandbox vs. pilot)
- §6: Proposed system design & entity boundaries
- §7: Security, privacy, reliability, and testing requirements
- §8–§11: Pilot metrics, monetization, milestones (`M1–M6`), open decisions

## Canonical skills and discovery

`.agents/skills/<name>/SKILL.md` is the single canonical source. Do not duplicate skill copies.

### Observed discovery status
- **Gemini / Antigravity CLI (verified 2026-12-23):** Automatically discovered `.agents/skills/*/SKILL.md` metadata (`name`, `description`, absolute path) in `<skills>` without preloading full bodies; bodies are read on demand when invoked.
- **Codex CLI (unverified in this session):** Automatic discovery was not verified during bootstrap or this session. Keep explicit file reads (`read_file` / shell read) as the verified fallback until Codex progressive disclosure is directly observed.
- **Kiro (unverified in this session):** Keep `.agents/skills/<name>/SKILL.md` as the single canonical source (no duplicated copies) and read the router-selected skill files explicitly via `AGENTS.md` and `scripts/route_review.py` until native progressive disclosure is directly verified.

### Skill catalog
- **Core skills:** `development`, `independent-review`, `regression-testing`, `continuous-improvement`, `merge-reviewed`
- **Focused domain skills:** `database-migrations`, `auth-security`, `frontend-concurrency`, `financial-invariants`, `environment-troubleshooting`
- **Selective external design skill:** `frontend-design` (vendored verbatim from `anthropics/skills` at commit `41bbe19d1a1a7eaab5e7bb9050a417e5c6cffc8f`, Apache-2.0; see `.agents/skills/frontend-design/UPSTREAM.md` and `LICENSE.txt`). Loaded selectively for significant visual, layout, or UX changes (`src/client/**/*.css`, `index.html`, `docs/visual-direction.md`, 3+ non-test `src/client/**/*.tsx` files changed together, or explicit `--design`). Existing `docs/visual-direction.md`, accessibility, security, and financial invariants take precedence; do not load it for backend tasks, tests, or minor functional UI fixes.

Skills are instructions, not executable enforcement. Human approval is required to relax policy; skill and workflow changes are reviewed against the **previously approved policy**. Issue #21 established the initial bootstrap policy; issue #29 records the owner's 2026-12-23 standing conditional automatic-merge authorization.

## Risk-aware review routing

`python scripts/route_review.py --diff-range BASE..HEAD` (or `--paths ...`) deterministically classifies every change:
- **Level 1 (`low`):** Docs/examples only (`README.md`, `docs/PRD.md`, `docs/lessons.md`, `docs/discovery.md`, `docs/metrics-baseline.md`, `docs/visual-direction.md`, `docs/examples/**`).
- **Level 2 (`standard`):** App code, API, UI, and tests not matching Level 3.
- **Level 3 (`critical`):** Auth/authorization/security, money/allocation/ledger/funding/sandbox/settlement/checkout/receipts, DB schema/migrations, dependencies/CI/env, workflow/policy/skills/scripts, and any **unknown or ambiguous** path.

Highest applicable risk wins. Reviewers may escalate with `--semantic-risk <category>`; developers cannot arbitrarily downgrade (no downgrade flag exists). Corrected candidates allow focused re-review of the fix and affected behavior while still re-evaluating full candidate scope, checking exact base/head SHAs, rerunning relevant checks, and issuing a fresh verdict.

## Concise verification and optional metrics

Run `python scripts/verify_checks.py --steps lint typecheck test build workflow unittest` (add `test:integration`, `test:e2e`, or `audit` as required). It wraps existing repository commands without duplicating runners, prints one concise `[PASS]` line per successful step, exits nonzero on failure, and prints full stdout/stderr for any failed step (pass `--verbose` for full output on demand).

Pass `--metrics-file <untracked-path>` and `--skills-loaded <names...>` to record non-sensitive run metrics (`elapsed_seconds`, `raw_output_bytes`, `skills_loaded`, and `token_usage: null` unless the runtime actually exposes measured tokens — never estimate tokens as measured data and never log secrets).

### Context-size proxy (bytes, not measured tokens)
Exact runtime token counts are not exposed in this CLI environment, so `#56` measures the **static context bytes** required to load before vs. after selective routing:
- Baseline (all tasks): `PRD.md` + `lessons.md` + core `development` + `independent-review` read in full on every task.
- After `#56`: router output (~350 bytes) + tiny core skill + only selected domain skills & relevant sections.
See `docs/metrics-baseline.md` for exact recorded byte measurements across representative Level 1, Level 2, and Level 3 tasks.

## Handoff and PR evidence

### Low-usage session handoff
When the user reports low usage remaining or a usage limit is near, prepare a concise handoff before ending (do not claim exact remaining allowance unless actually exposed). Include goal/priorities, completed/outstanding work, issue/PR links, branch/worktree/base/head SHAs, uncommitted changes, checks/review/CI results and limitations, blockers, and ordered next steps. Save in an untracked local file when useful without credentials or personal data.

### Reviewer handoff and PR evidence
Send a fresh reviewer with no implementation role: issue link and acceptance criteria, risk level (`route_review.py` output), base and full candidate SHAs, relevant PRD sections, baseline failures, commands/results, and known limitations. Fix findings, commit a new candidate, rerun checks, and obtain a fresh review. If independent review is unavailable or blocked, report BLOCKED and do not create a PR.

Include in the PR: issue link, behavior/scope, baseline and test commands/results, risk level, reviewer identity/context, verdict, exact base/head SHAs, skills used, lessons/safeguard verification (or why none is warranted), and known limitations. Later code, test, skill, or base changes require renewed checks and review before merge.

## Verification and enforcement

CI runs lint, typecheck, audit, migrations, unit/integration/E2E tests, build, `python scripts/verify_workflow.py`, and `python -m unittest discover -s scripts -p "test_*.py"`. Main branch protection requires the GitHub Actions check, applies to administrators, and disables force pushes and deletion. Note: the owner explicitly approved removing GitHub's required approving-review and last-pusher-approval settings, so GitHub does not enforce a separate approving review; verify live settings rather than assuming them active.

### Agent-operated conditional merge
`python scripts/merge_reviewed.py --repo OWNER/REPO --pr NUMBER --review PATH` reads a local untracked JSON record of the fresh independent review (`repository`, `pull_request`, `base_sha`, `head_sha`, `verdict`, `findings`, `independent`, `reviewer`) and checks live PR state, exact base/head, CI checks, and branch protection. Add `--execute` only after the read-only gate prints `READY`. Never substitute `gh pr merge` (it can implicitly enqueue auto-merge). Dependencies must merge first. Only the head SHA is pinned atomically; strict required checks guard concurrent base advances. Review provenance remains a procedural gate until a protected trusted reviewer service exists — a forged local JSON record is not approval.
