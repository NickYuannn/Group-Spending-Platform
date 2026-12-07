# Lessons

Record only verified, reusable lessons. Do not include credentials or sensitive data.

| Issue | Failure | Root cause | Safeguard | Verification | Skill |
|---|---|---|---|---|---|
| #21 | Git operations initially failed in the sandbox with dubious ownership. | The sandbox account differs from the repository owner. | Use a command-scoped `git -c safe.directory=<absolute-worktree>` when this specific diagnostic occurs; do not change global trust. | `git -c safe.directory=D:/projects/animated-octo-guacamole status --short --branch` succeeded. | development |
| #21 | The first demonstration checked the inverse of a broken result rather than running a failing regression. | The example did not exercise the same assertion before and after the fix. | Run the same regression against both implementations and verify the intended failure message. | `python scripts/verify_workflow.py` demonstrates failure before and pass after. | regression-testing |
