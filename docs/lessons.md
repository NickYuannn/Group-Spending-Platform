# Lessons

Record only verified, reusable lessons. Do not include credentials or sensitive data.

| Issue | Failure | Root cause | Safeguard | Verification | Skill |
|---|---|---|---|---|---|
| #21 | Git operations initially failed in the sandbox with dubious ownership. | The sandbox account differs from the repository owner. | Use a command-scoped `git -c safe.directory=<absolute-worktree>` when this specific diagnostic occurs; do not change global trust. | `git -c safe.directory=D:/projects/animated-octo-guacamole status --short --branch` succeeded. | development |
