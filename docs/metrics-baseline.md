# Context-size proxy baseline (#56)

Exact runtime token counts are **not exposed** in this CLI environment, so `token_usage` is recorded as `null` rather than estimated. The table below measures **mandatory static context bytes** on disk (`os.stat().st_size`) before vs. after issue #56. It is a **context-size proxy**, not measured token billing.

| Scenario | Before `#56` (bytes) | After `#56` base skill load (bytes) | Byte delta | Notes |
|---|---:|---:|---:|---|
| Level 1 (`README.md`) | 27,997 | 4,754 | −83.0% | `AGENTS.md` + `independent-review`; no blanket PRD/lessons/domain reads. |
| Level 2 (`src/client/PurchaseList.tsx`) | 27,997 | 8,393 | −70.0% | Adds `development` + `frontend-concurrency` only; load targeted PRD/lesson rows as needed. |
| Level 3 (`src/server/ledger.ts` + `drizzle/0008_sandbox_ledger.sql`) | 27,997 | 10,659 | −61.9% | Adds `development` + `financial-invariants` + `database-migrations`; always expand with PRD §5/§7 invariants. |

### Individual document sizes
- `AGENTS.md`: 2,541 → 2,528 bytes
- `.agents/skills/development/SKILL.md`: 3,466 → 2,028 bytes (−41.5%)
- `docs/workflow.md`: 8,413 → 7,346 bytes (−12.7%)
- `docs/PRD.md`: 11,896 bytes (unchanged; now indexed in `docs/workflow.md` for selective section reads)
- `docs/lessons.md`: 7,978 → 8,719 bytes (all existing rows preserved; tag index added for selective reads)

### Measurement limits
- Sizes reflect Windows CRLF working-tree bytes (`os.stat().st_size`); Linux LF sizes are slightly smaller with comparable ratios.
- Does not measure actual model tokenizer counts, cached prefix hits, or tool-call round trips.
- Task-specific targeted excerpts (e.g., reading `docs/PRD.md` §5 for a financial issue or matching `docs/lessons.md` rows) add bytes above the base skill load above.
- Output suppression savings from `scripts/verify_checks.py` vary per run and are logged as `raw_output_bytes` when `--metrics-file` is passed.
