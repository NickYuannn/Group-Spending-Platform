---
name: continuous-improvement
description: Turn verified lessons into focused, durable safeguards.
---
# Continuous improvement

**Trigger:** Each issue and any meaningful failure. **Inputs:** failure evidence, root cause, existing safeguards and skills.

1. Identify the root cause and search existing tests, checks, documentation and skills. Prefer an executable test, lint rule or validation where practical.
2. If reusable procedural knowledge remains, extend an appropriate existing skill first; otherwise create a focused skill with trigger, checks, evidence, exit criteria and a validation example. Avoid overlap and broad catch-all skills.
3. Verify the safeguard. Record issue, failure, root cause, safeguard, verification and relevant skill in `docs/lessons.md`, without sensitive data. If no new safeguard is warranted, say why in the issue or PR evidence.
4. Submit skill and workflow changes to independent review under the previously approved policy. Human approval is required for policy relaxation.
5. Restrict only a verified failing practice and its relevant context. Do not ban a tool because one command failed, hide an error, disable a test, change machine security policy, or force an environment setting merely to obtain a green result. Prefer a regression that proves the root cause is fixed; retire a restriction if later evidence invalidates it.

**Exit:** Verified safeguard and log entry, or explicit rationale for none. **Example:** A recurring missing migration check leads to a verified CI check and a focused addition to an existing database skill.
