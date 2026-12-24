---
name: financial-invariants
description: Invariants for integer-cent USD math, approvals, immutable sandbox ledgers, and zero-cost MVP boundaries.
---
# Financial and ledger invariants

**Trigger:** Changes touching allocation, pricing, proposals/approvals, sandbox funding, ledgers, settlements, receipts, or checkout gating. **Inputs:** diff, `docs/PRD.md` §3–§5 & §7, and relevant unit/integration tests.

1. Single currency (`USD`) and nonnegative integer cents only; reject negative, fractional, or overflowing amounts. Shares must sum exactly to the approved total with deterministic rounding.
2. Required prefunding equals approved `totalCents - buyerShareCents`; buyer explicitly accepts role and share and does not make a duplicate deposit.
3. Derive funding availability strictly server-side from successful available ledger entries minus reversals/refunds for the current approved version; `pending` and `failed` deposits never count. No client-supplied balance or status is authoritative.
4. Once funding starts, block revisions, declines, and participant/buyer/split edits until cancelled/refunded. Cancellation/expiry must reverse/refund simulated deposits atomically.
5. Enforce append-only immutability on ledger/event/audit records (DB triggers + `CHECK` constraints for `USD`, `amountCents > 0`, `environment = 'sandbox'`, `isSimulated = true`), idempotency keys (replay identical, `409` on mismatch), and monotonic sequence ordering (`seq`).
6. Label every simulated funding/settlement screen and record clearly; never imply real money is secured, and never introduce live financial credentials, raw card/bank data, or paid API consumption.

**Exit:** Exact cent arithmetic, idempotency, concurrency, immutability, and stale-version rejection tests pass, or documented blocker. **Example:** Three concurrent identical deposit requests create exactly one `funding_event`, one `ledger_entry`, and one `audit_event`, returning `201/200/200` without inflating availability.
