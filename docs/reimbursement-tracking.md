# External reimbursement tracking (#100)

Extends pilot (`mode = 'pilot'`) reimbursement tracking on top of the shared `settlement` table without moving money, storing bank/card credentials, or claiming bank verification. Sandbox (`mode = 'sandbox'`) stays strictly isolated.

## Data model

Migration `drizzle/0016_external_reimbursement_tracking.sql` adds the append-only `settlement_event` table:

- Monotonic `seq` ordering and `reject_append_only_mutation()` triggers blocking `UPDATE`, `DELETE`, and `TRUNCATE`.
- DB `CHECK` constraints enforce `mode = 'pilot'`, `currency = 'USD'`, `isSimulated = false`, `bankVerified = false`, nonnegative integer cents, bounded `reference` (<= 200 chars) and `note` (<= 500 chars), allowed payment methods (`venmo`, `paypal`, `cashapp`, `zelle`, `paypal_pool`, `cash`, `other`), and actor/attribution consistency.
- `subjectType` supports `'proposal' | 'receipt'` so future receipt-splitting work can reuse the same event ledger.
- `recipientSnapshotId` preserves the immutable `payment_recipient_snapshot.id` returned by `readRecipientSnapshot(...)` at event time.
- Existing `#14` / `#93` `settlement` rows remain unmodified and are synthesized as `REPORTED` (`isLegacyBackfill: true`) when no linked `settlement_event` row exists.

## Obligations & accounting

- Obligations are derived per non-buyer `transaction_participant.id` (registered or guest) from the accepted immutable `proposal_version`. The buyer's own share is never an external transfer obligation.
- `reportedCents` is tracked independently of confirmed/adjusted/refunded cents.
- `confirmedCents = confirmedEvents + recipientRecordedCents + adjustmentCents` (where `adjustmentCents` is credit corrections minus debit corrections).
- `netConfirmedCents = confirmedCents - refundedCents`, `outstandingCents = Math.max(0, owedCents - netConfirmedCents)`, and `overpaidCents = Math.max(0, netConfirmedCents - owedCents)`.
- Per-obligation status transitions: `UNPAID -> REPORTED -> CONFIRMED | DISPUTED -> REPORTED | CONFIRMED`, plus `PARTIAL`, `REFUND_REQUESTED`, and `REFUNDED`. An obligation is `CONFIRMED` only when `netConfirmedCents >= owedCents`.
- Overall pilot proposal status is labeled `self-reported` or `recipient-confirmed` — never bank-verified. Opening a payment link never marks a payment complete.

## Endpoints

Preserved `#14` / `#93` endpoints:
- `GET /api/proposals/:id/settlement` (enriched with `subjectType`, `bankVerified`, `overallStatus`, `confirmationLabel`, `recipientSnapshot`, `totals`, `obligations`, `events`)
- `POST /api/proposals/:id/settlement/sandbox` (isolated sandbox settlement)
- `POST /api/proposals/:id/settlement/external`
- `POST /api/guest/settlement/external`
- `GET /api/guest/proposal` (enriched strictly with the guest's own `yourObligation` and public `recipientSnapshot` — never other participants' details or `userId`s)

New M7 endpoints (all enforce `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, exact `Origin` check, `FOR UPDATE` locking, `expectedVersion` `409`, and `idempotencyKey` + `requestHash` replay/mismatch checks):
- `POST /api/proposals/:id/settlement/report` (owning non-buyer participant)
- `POST /api/proposals/:id/settlement/confirm` (designated buyer only)
- `POST /api/proposals/:id/settlement/dispute` (designated buyer only; requires bounded `note`)
- `POST /api/proposals/:id/settlement/record` (designated buyer only; attributed as `recipient_recorded`, never fabricates a participant report)
- `POST /api/proposals/:id/settlement/correct` (designated buyer only; append-only `credit`/`debit` adjustment with underflow guard)
- `POST /api/proposals/:id/settlement/refund-request` (owning participant or designated buyer)
- `POST /api/proposals/:id/settlement/refund` (designated buyer only; manual refund bounded by `netConfirmedCents`)
- `POST /api/guest/settlement/report` (active guest session, own obligation only)
- `POST /api/guest/settlement/refund-request` (active guest session, own obligation only)

Audit logs omit raw references, notes, handles, and tokens. Converted guest `userId`s are never exposed on `GET /api/proposals/:id/settlement`.
