# Upstream Provenance — `frontend-design`

- **Source repository:** `https://github.com/anthropics/skills`
- **Source path:** `skills/frontend-design`
- **Source URL:** `https://github.com/anthropics/skills/tree/main/skills/frontend-design`
- **Upstream commit SHA:** `41bbe19d1a1a7eaab5e7bb9050a417e5c6cffc8f`
- **License:** Apache License 2.0 (see unmodified [LICENSE.txt](./LICENSE.txt))
- **Copied files (unmodified verbatim):**
  - `SKILL.md` (9,390 bytes)
  - `LICENSE.txt` (10,174 bytes)

## Local Repository Integration Notes

This directory is the single canonical source for Antigravity, Codex, and Kiro via `AGENTS.md`, `docs/workflow.md`, and `scripts/route_review.py`.

When `frontend-design` is selected for significant visual, layout, or UX work:
- Existing repository guidance in `docs/visual-direction.md`, accessibility requirements, security rules, and financial invariants take precedence over general aesthetic suggestions.
- Do not redesign unrelated existing pages unless explicitly requested.
- Avoid loading this skill for backend tasks, unit/E2E tests, or minor functional UI fixes to minimize context consumption.
