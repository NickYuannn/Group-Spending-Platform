# Payout Methods & Immutable Recipient Snapshots (#98)

This document describes how buyer payout methods and immutable payment recipient snapshots work in the MVP.

## Non-Verification & Credential Boundaries

- **Not verified by provider · No bank/card credentials stored.**
- Payout methods are user-supplied external handles or links so group members and guests know where to send external reimbursements manually.
- The app does **not** verify ownership with Venmo, PayPal, Cash App, or Zelle, does **not** execute bank/card transfers, and does **not** connect to paid provider APIs.
- **PayPal Pool links** are explicitly labeled as **user-provided links**.
- No bank account numbers, routing numbers, payment card numbers, CVVs, or API keys are accepted or stored.

## Supported Formats & Normalization

Validation and normalization live in [`src/shared/payout.ts`](../src/shared/payout.ts) and are enforced on both client and server.

| Provider (`method`) | Accepted input | Normalized stored `handle` | Display format |
| --- | --- | --- | --- |
| `venmo` | `[A-Za-z0-9_-]{5,30}` with optional leading `@` | Bare username (leading `@` stripped) | `@username` |
| `paypal` | `[A-Za-z0-9]{1,20}` or `https://(www.)paypal.me/<handle>` | Bare handle | `paypal.me/<handle>` |
| `cashapp` | `[A-Za-z][A-Za-z0-9]{0,19}` with optional leading `$` | Bare cashtag (leading `$` stripped) | `$cashtag` |
| `zelle` | Valid email address (max 254 chars) or 10-digit / `1`+10-digit US phone | Lowercased email or 10-digit US phone | Email or `(555) 123-4567` |
| `paypal_pool` | Strict HTTPS URL on exact host `paypal.com` or `www.paypal.com` with `/pools/<segment>` path (no userinfo, port, query, fragment, or encoded path chars) | `https://<host>/pools/...` (trailing slash stripped) | Full HTTPS URL |

### Rejected Inputs

- Control characters (`\u0000-\u001F`, `\u007F-\u009F`) and HTML/quote characters (`<`, `>`, `"`, `'`, `` ` ``)
- Unsafe URL schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `ftp:`, and `http:` URLs)
- Unsupported hosts or lookalike domains (e.g., `paypal.com.evil.com`, `evil.com/paypal.me/...`)
- API key / secret patterns (e.g., `sk_live_`, `pk_live_`, `AKIA...`, `AIza...`, `ghp_`, `xox...`, `Bearer ...`)
- Bank routing, account, or card numbers:
  - 13–19 digit sequences anywhere in handles or labels
  - Pure numeric strings of 8+ digits in `venmo`, `paypal`, and labels
  - Non-US-phone lengths (e.g., 9-digit routing numbers, 12–19 digit account/card numbers) or all-identical-digit numbers in `zelle`
  - Note: a 10-digit bank account number is structurally indistinguishable from a 10-digit US phone number without external provider lookup, which is why the UI explicitly disclaims verification and forbids entering bank credentials.

## Database Tables & Snapshot Immutability

Defined in [`src/server/db/schema.ts`](../src/server/db/schema.ts) and migrated in [`drizzle/0015_payout_methods.sql`](../drizzle/0015_payout_methods.sql).

### `user_payout_method`

- Mutable profile entries belonging to a single user (`userId` FK -> `user.id`).
- `method` CHECK IN `('venmo', 'paypal', 'cashapp', 'zelle', 'paypal_pool')`.
- `label` nullable, max 80 chars.
- Partial unique index enforces at most one active `isDefault = true` method per user (`deletedAt IS NULL AND isDefault = true`).
- Soft-deleted via `deletedAt` so historical references remain auditable and snapshots never break.

### `payment_recipient_snapshot`

- **Strictly immutable** append-only table protected by PostgreSQL triggers reusing `reject_append_only_mutation()` from `0008_sandbox_ledger.sql` (`BEFORE UPDATE OR DELETE` row trigger and `BEFORE TRUNCATE` statement trigger).
- Bound to `(subjectType, subjectId, versionId)` with a partial unique index when `versionId IS NOT NULL`.
- Stores `recipientUserId`, `recipientDisplayName`, and `methodsJson` (canonicalized JSON array of `{ method, handle, label }`).
- Editing or soft-deleting a `user_payout_method` row **never** modifies an existing snapshot.
- Attempting to save a different recipient or method set onto a proposal version that already has a snapshot returns `409 Conflict`: a new proposal revision and reapproval are required before changing payout destinations.
- Identical replay returns `200 OK` with `replayed: true`.

## API Endpoints & Authorization

All routes in [`src/server/payouts.ts`](../src/server/payouts.ts) send `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and enforce exact `Origin` matching (`403`) on non-GET/HEAD requests. Payout handles and labels are never written to server logs or `audit_event.details` (only `snapshotId`, `version`, `methodCount`, and `methodTypes` are recorded in audit metadata).

| Method & Path | Auth | Behavior |
| --- | --- | --- |
| `GET /api/account/payout-methods` | Session (`401`) | Lists caller's active (`deletedAt IS NULL`) methods and non-verification notice. |
| `POST /api/account/payout-methods` | Session (`401`) | Adds a normalized payout method (`201`). Serializes default toggle per user. |
| `PATCH /api/account/payout-methods/:id` | Session (`401`), owner (`404`) | Updates method/handle/label/default. Never mutates existing snapshots. |
| `DELETE /api/account/payout-methods/:id` | Session (`401`), owner (`404`) | Soft-deletes method (`deletedAt = clock_timestamp()`, clears `isDefault`), returns `204`. |
| `POST /api/proposals/:id/recipient-snapshot` | Session (`401`), member (`404`), current buyer (`403`) | Captures immutable snapshot for `expectedVersion` (`409` on stale version, closed/locked/settled proposal, or conflicting existing snapshot; `200` on identical replay; `201` on create). Accepts saved `methodIds` and/or validated `overrideMethods`. |
| `GET /api/proposals/:id/recipient-snapshot` | Session (`401`), member (`404`) | Returns current version's immutable snapshot (`snapshot: null` if unset). No unauthenticated or preview-link exposure. |
| `GET /api/guest/recipient-snapshot` | Active `octo_guest_session` (`401`), `subjectType === 'proposal'`, participant in current version (`403`) | Returns only `{ id, recipientDisplayName, methods, createdAt }` for the guest's bound proposal version. Never exposes `recipientUserId`, `createdBy`, emails, group info, or other transactions. |

## Deletion & Retention (#82)

- User removal of a payout method performs a soft delete (`deletedAt = clock_timestamp()`) in `user_payout_method`, immediately hiding it from profile lists and preventing selection for future snapshots while leaving past `payment_recipient_snapshot` rows intact.
- Because `payment_recipient_snapshot` is append-only under normal operation (and references `user.id`), future account deletion workflows (#82) must define an explicit retention/anonymization policy (e.g., tombstone user record or controlled administrative redaction window) rather than cascading hard deletes that would destroy historical reimbursement records.

## Integration Contract (#100 & #103)

Downstream payout/reimbursement UI and settlement workflows should import the shared server helper from [`src/server/payouts.ts`](../src/server/payouts.ts):

```ts
export async function readRecipientSnapshot(
  poolOrClient: Pool | PoolClient | QueryableClient,
  subjectType: 'proposal' | 'receipt',
  subjectId: string,
  versionId: string | null,
): Promise<PaymentRecipientSnapshotView | null>
```

- Always display `PAYOUT_NOT_VERIFIED_NOTICE` alongside any rendered payout handle or link.
- For guest views, strip `recipientUserId` and `createdBy` (matching `GuestRecipientSnapshotView` in `src/shared/payout.ts`).
- When rendering PayPal Pool links, clearly label them as user-provided links and keep `rel="noopener noreferrer"` on any external anchor.
