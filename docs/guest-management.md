# Organizer Guest Management, Revocation, and Recovery (`#94`)

This document describes the organizer-facing guest management endpoints, lifecycle and removal policy, audit attribution rules, anti-impersonation boundary, and coordination notes with future receipt (`#32`–`#36`) and payment-report (`#53`) issues.

## Scope
Issue `#94` covers **planned-purchase proposals** (`subjectType = 'proposal'`) using the existing schema from migrations `0011_guest_participant_identity.sql` and `0012_guest_preview_links.sql`. No schema migration is required.

## Endpoints (`src/server/guestManagement.ts`)
All endpoints enforce:
- Authentication: `401` unauthenticated.
- Anti-enumeration: `404` for non-existent proposals, invalid UUIDs, or callers who are not members of the proposal's group.
- Organizer authorization: `403` for group members who are neither the group owner (`group.ownerId`) nor the proposal creator (`proposal.createdBy`).
- Origin protection: `403` on non-`GET`/`HEAD` requests with a mismatched `Origin` header.
- Privacy headers: `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- Secret hygiene: zero raw invitation/session tokens or SHA-256 `tokenHash` values are ever returned or written to `audit_event`.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/proposals/:id/guests/manage` | Full read-only organizer view of each guest slot: invitation state & stats, active session metadata & stats, current-version split allocation, read-only approval/decision history across versions, converted-user settlement/payment reports, `canEditDisplayName`, `removal` eligibility, active preview link, and recent guest-management `audit_event` rows. Keeps `GET /api/proposals/:id/guests` intact. |
| `PATCH /api/proposals/:id/guests/:participantId` | Updates only `{ displayName }` (strict Zod). Blocked with `409` if the proposal is locked (`isProposalLockedStatus`), the guest is `removed`, or the guest is `converted`. Records a `guest_display_name_updated` `audit_event` explicitly attributed to the organizer. Historical approvals and decisions are never modified. |
| `DELETE /api/proposals/:id/guests/:participantId` | Removes an uncommitted guest slot (optional strict `expectedVersion` in query or body for optimistic concurrency control). Follows the safe lifecycle policy below, revokes all unredeemed invites and active sessions immediately, and records a `guest_removed` `audit_event`. |

## Safe Lifecycle and Removal Policy
Guest removal (`DELETE`) is **blocked with HTTP `409`** when any of the following hold:
1. Proposal status is locked (`isProposalLockedStatus`: `AWAITING_FUNDING`, `READY_FOR_CHECKOUT`, `REFUND_PENDING`, `CANCELLED`, `EXPIRED`, `REFUNDED`, `CHECKOUT_OPENED`, `PURCHASE_RECORDED`, `PURCHASE_REPORTED`, `EXTERNAL_SETTLEMENT_REPORTED`, `SETTLED`).
2. Guest slot is already `removed` or `converted` (converted guests control their own registered account profile).
3. Guest has **any** `proposal_decision` (approval, counteroffer, or decline) across any version of the proposal.
4. Any `settlement` or `purchase_record` exists for the proposal.
5. Any `funding_event` or `ledger_entry` exists for the current `proposal_version`.
6. Removing the guest would leave fewer than 1 participant in the current `proposal_version`.

When removal is permitted:
- **Invited-only slot (not in current `proposal_version`)**: marks `transaction_participant.status = 'removed'`, revokes all unredeemed `guest_invitation` rows and active `guest_session` rows (`revokedReason = 'guest_removed_by_organizer'`), and records a `guest_removed` `audit_event`. Existing proposal versions and approvals are untouched.
- **Included in current `proposal_version` (uncommitted)**: creates a **new immutable `proposal_version`** excluding the removed guest (re-allocating remaining participants equally by deterministic `participantId` code-point order when `totalCents !== null`, preserving `buyerId` only if still included), sets proposal status back to `'NEGOTIATING'` (unless `'DRAFT'`) so remaining participants must re-consent, preserves all historical versions and decisions untouched, marks `transaction_participant.status = 'removed'`, revokes all invites and active sessions immediately, and records a `guest_removed` `audit_event`.

## Concurrency and Canonical Lock Order
To prevent deadlocks with `src/server/guests.ts` (redemption, revocation, and recovery invitation issuance), all mutating guest-management transactions acquire row locks in strict canonical order:
1. `proposal` (`FOR UPDATE OF p`)
2. `membership` (`FOR SHARE`)
3. `transaction_participant` (`FOR UPDATE`)
4. `guest_invitation` (via `revokeUnredeemedGuestInvitations`)
5. `guest_session` (via `revokeActiveGuestSessions`)

Concurrent removal vs. redemption or recovery issuance resolves deterministically without deadlocks or orphaned active sessions.

## Anti-Impersonation Boundary
- Organizers **cannot** approve, counteroffer, decline, report payments, or act on behalf of a guest.
- No organizer impersonation or proxy-action endpoints exist (`/approve`, `/respond`, `/impersonate`, `/mark-paid` under `/api/proposals/:id/guests/:participantId/*` do not exist and return `404`).
- Standard participant routes (`/api/proposals/:id/approve`, `/respond`) strictly validate registered membership and reject forged `participantId` payloads (`400`).

## Audit Attribution
All organizer guest mutations call `recordAuditEvent` (`src/server/ledger.ts`):
- `actorId`: the authenticated organizer's `user.id`.
- `environment` / `isSimulated`: `'sandbox'` / `true` when `proposal.mode === 'sandbox'`; `'pilot'` / `false` otherwise (matching the `audit_event` DB check constraints).
- `details`: JSON containing `"attributedTo": "organizer"`, `organizerId`, `participantId`, and before/after metadata (`previousDisplayName`, `displayName`, `createdRevision`, `previousVersion`, `newVersion`, `revokedInvitations`, `revokedSessions`). No tokens or token hashes are ever stored.
- Because `audit_event` is append-only (enforced by database triggers), historical attribution records cannot be mutated or deleted.

## UI (`src/client/GuestInvitesPanel.tsx`)
- Loads `GET /api/proposals/:id/guests/manage` guarded by `createLatestOnly()` and resets editing/confirm state whenever `proposalId` changes.
- Displays invite/session status, approval state, current-version share, and payment-report badges as sibling elements outside `<button>` controls.
- Provides inline display-name editing (`PATCH`) and accessible inline remove confirmation/cancellation (`DELETE` with `expectedVersion`; no `window.confirm`).
- Displays the organizer action notice and clear inline error/block reasons when removal is disallowed.

## Limitations and Coordination (`#32`–`#36`, `#53`, `#92`)
- **Receipt-expense splits (`#32`–`#36`)**: Not yet merged. When receipt tables land, receipt organizer management should mirror this endpoint shape, lock order, and removal guards using `subjectType = 'receipt'`.
- **Guest payment reports (`#93`, `#53`)**: `#93` (`drizzle/0013_guest_actions_settlement.sql`) adds `payerParticipantId` and `createdByParticipantId` on `settlement` and `actorParticipantId` on `audit_event`. `GET /api/proposals/:id/guests/manage` surfaces `paymentReports` matched by payer attribution (`payerParticipantId` or `payerId` for converted guests), while proposal-level `settlement`/`purchase_record` checks defensively guard all guest removals. Group deletion (`#53`) remains open.
- **Account conversion (`#92`)**: Once a guest converts (`status = 'converted'`), the organizer can no longer rename or remove that slot through guest management because the participant controls their own registered account.
- **Equal re-allocation on removal**: When removing an uncommitted guest from a version with `totalCents !== null`, the new revision intentionally uses deterministic equal splitting across remaining participants and returns the proposal to `'NEGOTIATING'`; custom splits can be adjusted via a subsequent proposal revision before re-consent.
