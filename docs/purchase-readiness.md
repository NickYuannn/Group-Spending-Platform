# Manual Purchase Readiness, Outstanding Balances & Payment Reminders (#101)

## Scope & Zero-Cost Design

This feature builds directly on the existing `#13` / `#14` / `#98` / `#100` lifecycle, `deriveObligationState`, and `readRecipientSnapshot` helpers with zero competing payment model and zero ongoing cost:

- **No bank verification:** Every screen and API response explicitly reports `bankVerified: false` and states that readiness reflects participant reports and manual buyer confirmations only.
- **No paid email/SMS/cron infrastructure:** Reminders are generated lazily on read of `GET /api/proposals/:id/readiness` and `GET /api/notifications`, using PostgreSQL `clock_timestamp()` and a unique `dedupeKey` (`ON CONFLICT DO NOTHING`) so repeated reads never create duplicate rows.
- **Strict sandbox isolation:** Proposals with `mode = 'sandbox'` never leak into manual purchase readiness, early-purchase acknowledgements, or reminders (`sandboxIsolated: true`, `isReadyToPurchase: false`).

## Schema & Migration (`0017_purchase_readiness_reminders.sql`)

- `in_app_notification`: user-scoped payment activity notifications and deduplicated unreviewed-report reminders (`CHECK` on 6 event types, unique `dedupeKey`, `timestamptz` timestamps).
- `purchase_early_ack`: append-only table with monotonic `seq`, `idempotencyKey` + `requestHash`, non-negative count/cent `CHECK` constraints, and `reject_append_only_mutation()` triggers blocking `UPDATE`, `DELETE`, and `TRUNCATE`.
- `notification_preference`: per-user opt-in/out settings (`paymentActivityEnabled`, `reminderEnabled`, `reminderAfterHours` constrained to `1..168`).

## API Endpoints

All routes set `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, validate exact `Origin` on mutating methods (`403`), require authentication (`401`), and hide cross-group/outsider proposals (`404`):

- `GET /api/proposals/:id/readiness` — derives integer-cent balances per participant (excluding the buyer's own share), flags `isReadyToPurchase` only when unanimously approved and every non-buyer obligation is recipient-confirmed, flags `needsEarlyPurchaseAck`, surfaces price/version/destination-snapshot reconciliation notices without erasing prior events, and lazily generates due buyer reminders.
- `POST /api/proposals/:id/readiness/acknowledge-early` — buyer-only (`403`), requires `expectedVersion` (`409`), enforces unanimous approval (`409` if unapproved/revised or sandbox), idempotent via `idempotencyKey` + `requestHash` (`200` replay / `409` mismatch), records an immutable `purchase_early_ack` row and `audit_event`, and never closes or erases outstanding debts.
- `GET /api/notifications` — lazily syncs deduplicated payment activity notifications and due reminders across the caller's active pilot proposals.
- `POST /api/notifications/:id/read` — marks a notification owned by the caller as read (`404` otherwise).
- `GET /api/account/notification-preferences` & `PATCH /api/account/notification-preferences` — reads/updates per-user notification opt-in/out and reminder threshold (`1..168` hours).

## Checkout Compatibility

`src/server/checkout.ts` attaches optional `earlyPurchaseAck` metadata (the latest `purchase_early_ack` row for the current proposal version, or `null`) in `buildCheckoutSummary` without modifying existing checkout contracts or tests.

## Privacy & Security

- Notification titles and bodies never include payout handles, invite tokens, guest session tokens, or email addresses.
- Participant user lookups strictly read `proposal_participant.userId` (never `transaction_participant.userId`) to preserve the `guestConversion.ts` privacy invariant.

## Client Component

`src/client/ReadinessAndNotificationsPanel.tsx` is exported standalone (using `createLatestOnly()`, sibling metadata badges outside `<button>`, and `min-w-0` responsive layout) for wiring into the purchase view once parallel branches merge.
