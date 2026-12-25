---
name: frontend-concurrency
description: Checks for stale async UI updates, hash navigation, accessible names, and local dev server reloads.
---
# Frontend concurrency and UI checks

**Trigger:** Changes under `src/client/` or `e2e/`. **Inputs:** diff, affected components, and relevant unit/E2E tests.

1. Guard asynchronous selection/refresh views (e.g., `createLatestOnly()`) so slower out-of-order responses or failures cannot overwrite the currently selected group, proposal, or funding view (evidence: lesson #3).
2. Listen for `hashchange` (not only mount) when signed-in views consume URL fragment state such as invitation links (evidence: lesson #7).
3. Keep metadata badges (roles, status pills, sandbox labels) as **sibling elements outside `<button>`** so HTML accessible-name computation does not alter exact-name controls or tests (evidence: lesson M3).
4. Ensure horizontally scrollable tab bars inside CSS grid parents have `min-width: 0` on the grid ancestor chain so mobile viewports (`390x844`) do not overflow horizontally.
5. In Playwright config, pass `--bypass-lock` to Vite 8's `dev:web` command so tests coexist with a running dev server (evidence: lesson M3). On Windows bind mounts, restart the Docker `app` container before capturing live visual screenshots if Vite did not reload a stylesheet change (evidence: lesson #50).
6. Begin every E2E spec that registers accounts with the shared `await new Promise(resolve => setTimeout(resolve, 11_000))` guard so the serialized single-IP suite is order-independent and does not trip Better Auth's three-sign-ups-per-IP-per-ten-seconds limit (HTTP 429) (evidence: lesson #79).

**Exit:** Unit tests for stale-response/helper logic and relevant mobile (`390x844`) E2E checks pass, or documented blocker. **Example:** Switching groups rapidly ignores an earlier slower response and keeps the newly selected group's members displayed.
