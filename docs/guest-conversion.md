# Optional Guest-to-Account Conversion and Participation History (`#92`)

This document defines the guest-to-account conversion contract, privacy and isolation invariants, unclaimed guest retention policy, and interactions with planned personal history/deletion/export work (`#81`, `#82`, `#83`).

## Scope
No database schema migration is required for `#92`. Migration `0011_guest_participant_identity.sql` already allows the converted guest state on `transaction_participant`:
- `kind = 'guest'`
- `userId IS NOT NULL`
- `status = 'converted'`

Receipt-expense issues (`#32–#36`) and personal account issues (`#81–#83`) are still open. Conversion is implemented for `subjectType = 'proposal'` today and uses the polymorphic `(subjectType, subjectId)` shape so future receipt conversion can reuse the same contract without redefining identity semantics.

## Conversion Flow (`POST /api/guest/convert`)
Conversion is strictly optional and explicit. Guests are never required to create or sign into an account to participate in a shared transaction.

### Preconditions
All three checks must pass:
1. Valid active guest session cookie (`octo_guest_session`).
2. Valid signed-in Better Auth session cookie.
3. Strict request body `{ confirm: true }`.

Identities are **never** linked by display name, email guess, or read-only preview link.

### Security & headers
- `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on `/api/guest/convert` and `/api/account/converted-activity`.
- Mismatched `Origin` headers on non-`GET`/`HEAD` requests are rejected with `403`.
- Missing, invalid, expired, or revoked guest session OR missing Better Auth session returns `401`.
- Missing or non-`true` `confirm` returns `400`.

### Atomic transaction semantics
Inside a single PostgreSQL transaction using canonical lock order (`transaction_participant FOR UPDATE` → `guest_invitation` revocation → `guest_session FOR UPDATE` re-validation and revocation):
1. Verifies `kind = 'guest'`, matching `(subjectType, subjectId)`, and active status (`converted` returns `409 already_converted`, `removed` returns `409 participant_removed`).
2. Re-validates the active `guest_session` (`revokedAt IS NULL AND expiresAt > clock_timestamp()`).
3. Prevents participant collision: if the signed-in user already has a `transaction_participant` row for the same `(subjectType, subjectId)`, returns `409 already_participant` without merging rows.
4. Updates `transaction_participant` to `status = 'converted'`, `userId = authUserId`, `updatedAt = clock_timestamp()`, keeping the original `participantId` intact.
5. Intentionally leaves `proposal_participant.userId` and `proposal_decision.userId` as `NULL` so non-member converted guests remain recognized as guests by mixed-proposal and sandbox-funding guards (`proposals.ts`, `funding.ts`) and their Better Auth `userId` is never exposed to group members via `GET /api/proposals/:id`. Immutable `proposal_version` rows, exact integer-cent `amountCents`, and prior approval/decision attribution are preserved unchanged via stable `participantId`.
6. Revokes all active `guest_session` rows (`revokedReason = 'converted_to_account'`) and unredeemed `guest_invitation` rows (`revokedBy = authUserId`) for that `participantId`.
7. Appends an `audit_event` (`action = 'guest.converted_to_account'`, `actorId = authUserId`, `environment = 'pilot'`, `isSimulated = false`, details containing only `{ participantId, subjectType, subjectId }` with zero raw secrets or PII).
8. Clears the `octo_guest_session` cookie on success.

### Non-escalation guarantee
Conversion **never** inserts a `membership` row and **never** grants access to the organizer's group, group history, or unrelated transactions. Response payloads explicitly include `groupMembershipGranted: false`.

## Participation History (`GET /api/account/converted-activity`)
- Requires a signed-in Better Auth session (`401` otherwise).
- Returns only rows matching `tp."userId" = sessionUserId AND tp.kind = 'guest' AND tp.status = 'converted'`.
- Returns safe scoped fields only: `participantId`, `subjectType`, `subjectId`, `displayName`, `item`, `status`, `currentVersion`, `totalCents`, `yourShareCents`, `convertedAt`.
- Never exposes `groupId`, group name, other members' emails, registered user IDs, or another user's converted history.

## Unclaimed Guest Data, Retention, and Privacy
- Unconverted guests remain `kind = 'guest'`, `userId IS NULL` with no fake `user` or `membership` rows.
- Guest invitation tokens expire after 7 days; guest sessions expire after 14 days. Only SHA-256 token hashes are stored.
- Once converted, old guest invitations and sessions cannot be replayed (`401`).
- Unclaimed guest display names exist solely within the scoped transaction participant record to preserve split/decision history for transaction participants.

## Client UX (`GuestConversionCard` and `Account`)
- `GuestConversionCard` is dismissible (`Maybe later`), shown only after a guest action or natural stopping point, and clearly notes that saving is optional and does not grant group membership.
- `Account` displays a "Guest participation history" section powered by `GET /api/account/converted-activity` using `createLatestOnly()` to prevent stale out-of-order responses.

## Interactions with `#81`, `#82`, and `#83`
- **`#81` (Personal history)**: Converted guest rows appear as a separate scoped participation history section (`GET /api/account/converted-activity`) so group-backed history and single-transaction converted guest history remain clearly distinguished with exact USD integer-cent amounts.
- **`#82` (Account deletion / anonymization)**: Deleting or anonymizing a user who owns converted `transaction_participant` rows should unlink/anonymize `displayName` and clear `userId` safely (or transition to a tombstoned state while preserving transaction accounting totals and append-only `audit_event` integrity).
- **`#83` (Data export)**: Personal data export should include the user's own converted guest records from the same scoped projection (`participantId`, `subjectType`, `subjectId`, `displayName`, `item`, `status`, `currentVersion`, `totalCents`, `yourShareCents`, `convertedAt`) without including group identifiers or other participants' personal data.
