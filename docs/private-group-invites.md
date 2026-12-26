# Private Group Invite Links, Joining Codes, and Approval

This document covers Issue #99: private group-scoped guest admission links with optional 6-digit joining codes and optional organizer approval.

## Separation from `#90` Transaction-Scoped Guest Identity and Account Invites

Three admission models are intentionally kept completely separate:

| Model | Route / Fragment | Tables | Cookie | Scope |
| --- | --- | --- | --- | --- |
| Account-only group invites (existing) | `/api/groups/:id/invitations`, `/api/invitations/*`, `/#invite=<token>` | `invitation`, `membership` | `better-auth.session_token` | Full group member account |
| Transaction-only guest links (`#90`) | `/api/proposals/:id/guests`, `/api/guest/*`, `/#guest=<token>` | `transaction_participant`, `guest_invitation`, `guest_session` | `octo_guest_session` (`Path=/api/guest`) | Single shared proposal/receipt |
| Private group guest invites (`#99`) | `/api/groups/:id/private-invites`, `/api/groups/:id/guest-members`, `/api/group-guest/*`, `/#group-guest=<token>` | `private_group_invite`, `group_guest_member`, `group_invite_attempt` | `octo_group_guest_session` (`Path=/api/group-guest`) | Minimal group guest admission only |

`octo_group_guest_session` is rejected (`401`) on `/api/me`, `/api/groups/*`, `/api/proposals/*`, and `/api/guest/*`. It never grants access to member directories, historical expenses, or organizer actions.

## Invite Modes

Organizers (`group.ownerId === userId`) choose one of four modes when creating a private invite:

1. `link_only`: 256-bit link token only; joins immediately as `active`.
2. `code_required`: 256-bit link token + separate 6-digit joining code; joins as `active`.
3. `approval_required`: 256-bit link token only; joins as `pending_approval` until the organizer approves or rejects.
4. `code_and_approval`: 256-bit link token + separate 6-digit joining code; joins as `pending_approval` until the organizer approves or rejects.

The 6-digit joining code is **never** a standalone credential. Join requests always require the 256-bit link token as well.

## Cryptographic Storage & Secret Handling

- **Link tokens**: `crypto.randomBytes(32).toString('base64url')` (43 chars, 256-bit entropy). Stored solely as SHA-256 hex digest in `private_group_invite.tokenHash`.
- **Joining codes**: `crypto.randomInt(0, 1_000_000).toString().padStart(6, '0')`. Stored solely as `HMAC-SHA-256(codeSalt, code)` in `private_group_invite.codeHash` with a random 32-byte per-invite `codeSalt`. Returned once on creation and never exposed in list/read endpoints.
- **Session tokens**: `crypto.randomBytes(32).toString('base64url')`. Stored solely as SHA-256 hex digest in `group_guest_member.sessionTokenHash`.
- **Client IP hashes**: `SHA-256(inviteId + '\0' + request.ip)`. Raw IP addresses are never stored or logged, and per-invite prefixing prevents correlating IPs across invites.
- **Comparisons**: All token and code hash comparisons use `crypto.timingSafeEqual` with length checks.
- **Headers & origins**: All `/api/group-guest/*`, `/api/groups/:id/private-invites*`, and `/api/groups/:id/guest-members*` responses set `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Non-`GET`/`HEAD` requests with a mismatched `Origin` header return `403`.
- **No secret logging**: Request URLs and headers are disabled in Fastify logger configuration; tokens, codes, and raw IPs are never logged.

## Throttling & Cooldown

Inside the `FOR UPDATE` row lock on `private_group_invite`:

- Max **5** failed attempts per `(inviteId, clientIpHash)` in a **15-minute** window.
- Max **20** failed attempts per `inviteId` in a **15-minute** window.
- Once either limit is reached, `POST /api/group-guest/join` returns `429` with `Retry-After: 900` before verifying the code.
- Failed code attempts are committed to `group_invite_attempt` so throttling persists across requests and under concurrency.
- Unknown tokens and wrong/missing codes return the same generic `403` error message without revealing whether the token or code failed.
- Expired, revoked, and exhausted (`useCount >= maxUses`) invites return a generic `409` error message without leaking member data.

## Atomic Redemption & Repeat Visits

- All expiry checks compare `expiresAt` (`timestamptz`) against PostgreSQL `clock_timestamp()` after acquiring `FOR UPDATE` on the invite row (lesson #3 / #6 / #28).
- `useCount` is incremented atomically inside the lock, bounded by a database `CHECK` constraint (`maxUses IS NULL OR useCount <= maxUses`).
- The joining code is required on **admission only**. Repeat visits carrying a valid `octo_group_guest_session` cookie resume cleanly via `GET /api/group-guest/session` (and via `POST /api/group-guest/join` for the same invite) without re-entering the code or consuming another `maxUses` slot.

## Revocation Distinction

- **Revoking future admissions** (`DELETE /api/groups/:id/private-invites/:inviteId`) sets `revokedAt` and `revokedBy` on the invite. New previews and joins fail with `409`, while **existing `group_guest_member` records and their active sessions remain intact**.
- **Removing an existing group guest** (`DELETE /api/groups/:id/guest-members/:guestMemberId`) transitions the guest to `removed` and sets `sessionRevokedAt` immediately so their cookie is rejected (`401`). Historical database rows (and any associated transaction records) are preserved rather than deleted.
- **Rejecting a pending guest** (`POST /api/groups/:id/guest-members/:guestMemberId/reject`) transitions `pending_approval` → `rejected` and revokes their session immediately.
- **Approving a pending guest** (`POST /api/groups/:id/guest-members/:guestMemberId/approve`) transitions `pending_approval` → `active` and records `approvedBy` / `approvedAt`.

## UI Follow-Up

This issue ships the complete schema, Drizzle migration (`0014_private_group_invites.sql`), shared Zod contracts, Fastify API routes, tests, and documentation. Frontend panel wiring in `src/client/Groups.tsx` and `/#group-guest=<token>` handling in `src/client/main.tsx` are intentionally kept separate to avoid merge conflicts with concurrent UI branches.
