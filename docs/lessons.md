# Lessons

Record only verified, reusable lessons. Do not include credentials or sensitive data.

| Issue | Failure | Root cause | Safeguard | Verification | Skill |
|---|---|---|---|---|---|
| #21 | Git operations initially failed in the sandbox with dubious ownership. | The sandbox account differs from the repository owner. | Use a command-scoped `git -c safe.directory=<absolute-worktree>` when this specific diagnostic occurs; do not change global trust. | `git -c safe.directory=D:/projects/animated-octo-guacamole status --short --branch` succeeded. | development |
| #21 | The first demonstration checked the inverse of a broken result rather than running a failing regression. | The example did not exercise the same assertion before and after the fix. | Run the same regression against both implementations and verify the intended failure message. | `python scripts/verify_workflow.py` demonstrates failure before and pass after. | regression-testing |
| #1 | The frontend proxy ignored a changed API port. | The proxy hardcoded a separate value instead of using the server's validated configuration. | Derive both from the same environment schema and test a non-default port. | `npm test -- src/client/proxy.test.ts` failed with port 3000 before the fix and passes with port 3456. | development, regression-testing |
| #1 | Drizzle failed to locate a Windows migration fixture. | Its schema glob treated native backslashes differently from forward slashes. | Normalize the fixture schema path and exercise migration generation and application on PostgreSQL. | `npm run test:integration` generated and applied the fixture twice against local PostgreSQL 17.7. | development |
| #1 | Lint raced with cleanup of a temporary migration fixture. | The fixture was created inside the linted source tree. | Create it in the ignored dependency directory and assert ESLint ignores it. | The PostgreSQL integration check validates the ignore rule; lint and the check also pass concurrently. | development |
