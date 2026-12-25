---
name: continuous-improvement
description: Turn verified lessons into focused, durable safeguards.
---
# Continuous improvement

**Trigger:** Each issue and any meaningful failure. **Inputs:** failure evidence, root cause, existing safeguards, and domain skills.

1. Identify the root cause and search existing safeguards. Also evaluate significant, evidence-backed workflow inefficiencies, such as repeated context loading, unnecessary reasoning or tool calls, and duplicated work. Prefer deterministic safeguards that reduce this overhead without weakening correctness, coverage, security, or independent review. Prefer executable enforcement in order: (a) type/database constraints, (b) regression tests, (c) lint rules or deterministic scripts, (d) an existing focused domain skill, (e) a new focused skill, (f) universal rule in `AGENTS.md` only for cross-cutting necessities.
2. Avoid overlap and catch-all bloat inside core skills (`development`, `independent-review`). Give any new skill clear frontmatter, `Trigger`, `Inputs`, checks, `Exit`, and `Example`.
3. Verify the safeguard with fail-before/pass-after evidence where applicable. Record issue, tags, failure, root cause, safeguard, verification, and skill in `docs/lessons.md` without credentials or sensitive data. If no safeguard is warranted, state why in the PR.
4. Submit skill and workflow changes to independent review under the previously approved policy. Human approval is required for policy relaxation.
5. Restrict only a verified failing practice in its relevant context; never disable tests, hide errors, weaken security policy, or force an env setting just to turn a check green.

**Exit:** Verified safeguard and tagged lesson entry, or explicit rationale for none. **Example:** Transaction-tied timestamps breaking ledger order becomes a monotonic `seq` column, a single-transaction regression test, and one line in `database-migrations`.
