# Private Group Invite Links, Joining Codes, and Approval

Private group admission links are reusable until their use limit, expiry, or revocation. Organizers can require a six-digit joining code, approval, or both.

## Join and return as a guest

1. Open the organizer's link. Enter a display name, a username, and a password of at least 12 characters. Enter the joining code if the form asks for it.
2. Save the group ID and the recovery key shown after signup. Usernames are case-insensitive and unique within that group. The group ID is a locator you can share with other admitted guests. Keep your password and recovery key private.
3. If the organizer requires approval, use **Refresh guest access** after they approve you.
4. On this device or a different one, choose **Guest sign-in** on the Pools home page. Use your group ID, username, and password. You can sign in after the original invitation expires or is revoked.

Signing in replaces the previous guest session. The new session lasts up to 14 days and can be ended through **Sign out as group guest**. Removal or rejection ends existing access and prevents new sessions.

## Recover a password

Choose **Use a recovery key** on the guest sign-in screen. Enter your group ID, username, saved key, and a new password. Save the replacement key before leaving the screen. The previous key is spent and the old session is revoked. If you lose both your password and your key, the organizer can offer a new admission under a separate identity. Prior obligations keep their original attribution.

## Access and privacy

A group guest can save a proposal draft for the organizer to review. The organizer can add an active guest to a proposal created on or after their admission, including a draft that the guest created. Adding access does not assign a share. Guests can respond to or approve their own assigned share and report their own payment under the same proposal rules as other participants. Purchase evidence and activity require participation in the current version. Earlier versions of activity require participation in those versions. Guests see recurring agreements and instances that explicitly include them. Buyer actions, group-wide balances, member directories, and account-wide tools require regular-account permissions.

A guest admission gives access to one group. It does not make the guest a regular member or automatically add them to a proposal, receipt, or recurring agreement. Removing a guest ends their access and preserves prior obligations and audit records under the group lifecycle rules. The guest workspace has no account-wide export. Existing transaction-specific links remain scoped to their individual proposal or receipt.

## Join with a regular account

Choose **Use an existing account** on the same private link. The joining code, approval policy, and use limit apply to both account types. After approval, the regular account gets the group's standard member access. The organizer can approve or reject these requests in **Private guest access**.

## Link guest history to a regular account

While signed in as a guest, choose **Link to a regular account**. Sign in to an existing account or create one, then confirm the move. The old guest credentials end. Your regular account can find linked proposals and recurring agreements under **Guest participation history**. The link preserves participant IDs, shares, and payment reports. It does not grant regular group membership. Applicants who want regular membership can use the group's invitation flow.

Linking is blocked if the destination already controls a guest identity for that group or participates under a different identity in the same proposal or current recurring agreement. Regular account export and deletion follow the [privacy and data retention guide](privacy-and-data-retention.md). Deletion ends access from that account and shared obligations retain their original participant attribution.

## Separation from `#90` Transaction-Scoped Guest Identity and Account Invites

Three admission models are intentionally kept completely separate:

| Model | Route / Fragment | Tables | Cookie | Scope |
| --- | --- | --- | --- | --- |
| Account-only group invites (existing) | `/api/groups/:id/invitations`, `/api/invitations/*`, `/#invite=<token>` | `invitation`, `membership` | `better-auth.session_token` | Full group member account |
| Transaction-only guest links (`#90`) | `/api/proposals/:id/guests`, `/api/guest/*`, `/#guest=<token>` | `transaction_participant`, `guest_invitation`, `guest_session` | `octo_guest_session` (`Path=/api/guest`) | Single shared proposal/receipt |
| Private group invites | `/api/groups/:id/private-invites`, `/api/groups/:id/guest-members`, `/api/group-guest/*`, `/#group-guest=<token>` | `private_group_invite`, `group_guest_member`, `private_group_account_request`, `group_invite_attempt`, `group_guest_throttle` | `octo_group_guest_session` for guests, `better-auth.session_token` for regular accounts | Group-local proposal and agreement access for guests, standard group membership for admitted regular accounts |

`octo_group_guest_session` is rejected (`401`) on `/api/me`, `/api/groups/*`, `/api/proposals/*`, and `/api/guest/*`. It never grants access to member directories, historical expenses, or organizer actions.

## Invite Modes

Open **Group settings** and expand **Private guest access** to create a link, set an optional use limit, review pending guests, or revoke an invitation.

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
- **Guest credentials** use Better Auth's password hashing implementation and the same password length policy as regular accounts. The separate, one-time recovery key contains 256 bits of randomness. PostgreSQL stores only its SHA-256 digest.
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
- All join requests share a per-client limit of 24 attempts per 15 minutes. Preview and persistent signup have additional per-client limits. Sign-in and recovery have per-client and per-identity limits that apply to unknown and inactive identities as well.
- A reverse proxy should replace caller-supplied forwarding headers with values from its incoming connection. Set `TRUST_PROXY_ADDRESSES` to the comma-separated IP addresses of those proxies. Direct API connections use the socket address by default. Local Docker Compose trusts its loopback Vite proxy, which replaces `X-Forwarded-For` with the client address and removes the other incoming forwarding headers.

## Atomic Redemption & Repeat Visits

- All expiry checks compare `expiresAt` (`timestamptz`) against PostgreSQL `clock_timestamp()` after acquiring `FOR UPDATE` on the invite row (lesson #3 / #6 / #28).
- `useCount` is incremented atomically inside the lock, bounded by a database `CHECK` constraint (`maxUses IS NULL OR useCount <= maxUses`).
- The joining code is required on **admission only**. Repeat visits carrying a valid `octo_group_guest_session` cookie resume cleanly via `GET /api/group-guest/session` (and via `POST /api/group-guest/join` for the same invite) without re-entering the code or consuming another `maxUses` slot.

## Revocation Distinction

- **Revoking future admissions** (`DELETE /api/groups/:id/private-invites/:inviteId`) sets `revokedAt` and `revokedBy` on the invite. New previews and joins fail with `409`, while **existing `group_guest_member` records and their active sessions remain intact**.
- **Removing an existing group guest** (`DELETE /api/groups/:id/guest-members/:guestMemberId`) transitions the guest to `removed` and sets `sessionRevokedAt` immediately so their cookie is rejected (`401`). Historical database rows (and any associated transaction records) are preserved rather than deleted.
- **Rejecting a pending guest** (`POST /api/groups/:id/guest-members/:guestMemberId/reject`) transitions `pending_approval` → `rejected` and revokes their session immediately.
- **Approving a pending guest** (`POST /api/groups/:id/guest-members/:guestMemberId/approve`) transitions `pending_approval` → `active` and records `approvedBy` / `approvedAt`.
