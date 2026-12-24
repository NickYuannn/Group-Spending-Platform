---
name: environment-troubleshooting
description: Verified local Windows, sandbox, proxy configuration, and dependency override safeguards.
---
# Environment and dependency safeguards

**Trigger:** Windows/sandbox command failures, shared service port/proxy changes, or dependency/override edits (`package.json`, `package-lock.json`). **Inputs:** exact diagnostic output, `package.json`, and `src/shared/env.ts`.

1. On dubious-ownership git errors in sandbox, use command-scoped `git -c safe.directory=<absolute-worktree>`; do not modify global git config (evidence: lesson #21).
2. On Windows PowerShell where `npm.ps1` is blocked, invoke `npm.cmd`; do not alter machine execution policy (evidence: lesson #29).
3. On sandbox setup-refresh startup failures, retain the diagnostic and retry important commands via the permitted escalation path; never fabricate passing checks (evidence: lesson #29).
4. When services share configurable settings (e.g., API port and Vite proxy), derive both from the same validated environment schema and test a non-default port (evidence: lesson #1).
5. For any dependency override, run affected integration paths plus `npm audit --audit-level=moderate`, and document the reason and removal condition (e.g., esbuild override for Drizzle Kit; evidence: `README.md`, CI).

**Exit:** Verified command output or documented blocker with attempts and options. **Example:** Changing `PORT` to `3456` updates both server config and proxy target in `src/client/proxy.test.ts`.
