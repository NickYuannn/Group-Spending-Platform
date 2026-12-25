# Scoped Guest Participant Identity and Sessions (`#90`)

This document describes the transaction-participant identity model, session security boundary, migration strategy, and receipt-ready interface contract introduced for `#90`.

## Scope and receipt-expense compatibility
Receipt-expense issues (`#32`, `#34`, `#35`, `#36`, `#37`) are not merged yet. Every table and helper introduced by `#90` uses a polymorphic transaction reference:
- `subjectType`: `'proposal' | 'receipt'`
- `subjectId`: transaction ID (`proposal.id` today; future receipt ID once `#32` lands)

No placeholder receipt tables are created. When `#32–#36` land, receipt endpoints can call `ensureRegisteredParticipant`, `createGuestParticipantSlot`, `issueGuestInvitation`, and `getAuthenticatedGuest` directly without redefining identity or session semantics.

## Data model
1. **`transaction_participant`**: stable per-transaction participant identity for both registered users (`kind = 'registered'`, `userId NOT NULL`) and guests (`kind = 'guest'`, `userId NULL`, except after explicit future `#92` conversion when `status = 'converted'` and `userId NOT NULL`).
   - Guests never create fake `user` rows and never receive `membership` rows.
   - Partial unique index enforces at most one row per `(subjectType, subjectId, userId)` when `userId IS NOT NULL`.
2. **`guest_invitation`**: participant-scoped 256-bit `base64url` secret stored **only** as a SHA-256 hex `tokenHash` (`UNIQUE`), with `purpose IN ('initial', 'recovery')`, `timestamptz` instants, and a partial unique index ensuring at most one active (unredeemed, unrevoked) invite per `participantId`.
3. **`guest_session`**: completely separate from Better Auth's `session` table. Stores SHA-256 hex `tokenHash` (`UNIQUE`), `timestamptz` expiry/activity instants, revocation reason, and a partial unique index enforcing **at most one active (unrevoked) guest session per `participantId`**.
4. **Additive `proposal_participant` / `proposal_decision` columns**: `participantId` FK (`NOT NULL`) added alongside nullable `userId`. Existing IDs, exact-cent `amountCents`, versioned approvals, ledger rows, purchase records, and settlements are preserved untouched.

## Migration (`drizzle/0011_guest_participant_identity.sql`)
1. Creates `transaction_participant`, `guest_invitation`, and `guest_session`.
2. Adds nullable `participantId` to `proposal_participant` and `proposal_decision`.
3. Backfills one `registered` `transaction_participant` row per distinct `(proposalId, userId)` referenced in `proposal_participant` or `proposal_decision` (falling back to `'Participant'` if a legacy user name is blank).
4. Updates `proposal_participant.participantId` and `proposal_decision.participantId` to reference the backfilled stable IDs.
5. Sets `participantId NOT NULL`, drops `NOT NULL` on `userId`, and adds `CHECK (userId IS NOT NULL OR participantId IS NOT NULL)` and `UNIQUE (versionId, participantId)`.

All existing registered-user IDs, `proposal_version` rows, `amountCents`, and `proposal_decision` rows remain unchanged.

## Security invariants
- **High-entropy secrets, hash-only storage**: 32-byte `crypto.randomBytes` encoded as 43-character `base64url`; only SHA-256 digests are persisted; verified with `crypto.timingSafeEqual`.
- **Separate scoped cookie**: `octo_guest_session` (`HttpOnly`, `SameSite=Lax`, `Path=/api/guest`, `Secure` when `baseURL` uses HTTPS). Because `Path=/api/guest`, browsers never send the guest cookie to `/api/me`, `/api/groups`, `/api/proposals`, or `/api/auth`.
- **Origin/CSRF protection**: All non-`GET`/`HEAD` requests under `/api/guest/*` and `/api/proposals/:id/guests*` reject mismatched `Origin` headers with `403` both before and after a session exists.
- **No secret leakage**: Fastify request logging is disabled; responses set `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; tokens are returned once in the URL fragment (`/#guest=<token>`) and never persisted or logged.
- **Strict isolation**:
  - Guest cookies cannot authenticate `/api/me`, `/api/groups`, `/api/proposals`, or group invitation endpoints (`401`).
  - Better Auth cookies cannot authenticate `/api/guest/*` endpoints (`401`).
  - `/api/guest/transactions/:subjectType/:id` returns `404` for any `(subjectType, id)` other than the guest session's bound transaction.
  - `/api/guest/transaction` ignores any client-supplied `participantId` header/field and omits `groupId`, emails, and registered `userId` values.
- **Organizer authorization**: Only the group owner or proposal creator can create guest slots, issue recovery invitations, or revoke invitations/sessions (`401` unauthenticated, `404` non-member, `403` non-organizer member).

## Lifecycle policy
- **Expiry**: Invitations default to 7 days (`GUEST_INVITE_TTL_HOURS = 168`); guest sessions default to 14 days (`GUEST_SESSION_TTL_HOURS = 336`). All expiry checks lock rows first (`FOR UPDATE`) and evaluate `expiresAt <= clock_timestamp()` using `timestamptz`.
- **Repeat visits (same device)**: Re-submitting an already-redeemed, non-revoked, unexpired invitation from the browser carrying the matching active `octo_guest_session` cookie re-validates `revokedAt IS NULL AND expiresAt > clock_timestamp()` inside the locked transaction and returns `200` with `resumed: true` without creating a duplicate identity or session (otherwise `409`).
- **Forwarded / replayed link (other device)**: Rejected with `409`.
- **Concurrent redemption and lock order**: Both redemption and recovery-invitation issuance acquire row locks in canonical order (`transaction_participant` `FOR UPDATE` → `guest_invitation` `FOR UPDATE` → `guest_session`) to prevent AB/BA deadlocks, and re-read current invitation state after waiting. First redemption succeeds (`200`); concurrent contenders receive `409`.
- **Lost-device recovery**: The organizer issues a `recovery` invitation via `POST /api/proposals/:id/guests/:participantId/invitations`, which immediately revokes any unredeemed invite and any active `guest_session` (`revokedReason = 'superseded_by_recovery_invite'`). Redeeming the recovery link creates a single new active session.
- **Signed-in user / guest conflict**: A browser holding both a Better Auth session cookie and a guest cookie receives `conflictWithSignedInUser: true` on `/api/guest/redeem` and `/api/guest/session`. Identities are never silently merged, linked, or escalated; explicit conversion is deferred to `#92`.
- **Account-only group invitations**: Existing `/api/groups/:id/invitations` and `/api/invitations/*` flows are untouched.

## Shareable invitation and preview links (`#91`)
- Migration `0012_guest_preview_links.sql` adds `transaction_preview_link` for optional minimal read-only previews (`/#preview=<token>`). Preview tokens are token-hashed, expiring, revocable, and strictly separate from `guest_invitation` (they can never redeem or authorize a participant slot).
- `POST /api/proposals/:id/guests` rejects terminal/settled proposal statuses (`CANCELLED`, `EXPIRED`, `PURCHASE_RECORDED`, `PURCHASE_REPORTED`, `EXTERNAL_SETTLEMENT_REPORTED`, `SETTLED`) with `409`.
- `GET /api/proposals/:id/guests` returns organizer-only guest slot metadata (no raw tokens or hashes).
- `POST /api/guest/invite-preview` returns pre-redemption state (`valid`, `resumable`, `already_redeemed`, `revoked`, `expired`, `invalid`) without exposing group IDs, emails, registered user IDs, or merchant/payment references.
- `index.html` sets `<meta name="referrer" content="no-referrer" />`, and `src/client/GuestInvitePage.tsx` / `src/client/main.tsx` scrub `#guest=<token>` / `#preview=<token>` from `window.location.hash` on preview load, invalid/expired/revoked error, redemption exchange, and explicit dismissal (`Back to my groups` / header home / `Go to sign in`). The token remains in memory while parked on the unredeemed invitation form so an accidental refresh before joining works.
- `src/client/GuestInvitesPanel.tsx` gives organizers create/copy/revoke/recovery controls inside proposal detail.

## Guest actions and shared external settlement (`#93`)
- Migration `0013_guest_actions_settlement.sql` additively adds nullable `payerParticipantId` and `createdByParticipantId` on `settlement` (and nullable `createdBy` with `settlement_creator_chk`) plus nullable `actorParticipantId` on `audit_event` (and nullable `actorId` with `audit_event_actor_chk`), without mutating existing append-only rows.
- `src/server/guestActions.ts` reuses the shared `#14` `settlement` table (`status = 'self_reported_unverified'`, `isSimulated = false`, `verified = false`, `idempotencyKey`) rather than introducing a duplicate payment state machine, keeping `#93` compatible with `#100` (`UNPAID -> REPORTED -> CONFIRMED | DISPUTED`) and `#98` (immutable recipient snapshots).
- Unanimous approval checks in both `src/server/proposals.ts` and `src/server/guestActions.ts` join on `participantId` so every included participant (registered and guest) must approve the exact current version.
- Planned-purchase guest actions (`approve`, `respond` counteroffer/decline, `claim` remaining unallocated balance, `settlement/external`) enforce strict session re-validation under lock, `expectedVersion` checks, and `Origin` validation. Receipt item-claiming/consent (`subjectType: 'receipt'`) remains deferred to `#34–#37`.
- Per updated `#93` guidance, `#103` external payment links/copy fallbacks layer on top of this interface and `#99` group admission remains strictly separate.
