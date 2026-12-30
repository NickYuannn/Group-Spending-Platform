# Account Deletion & Personal Data Retention Policy

This document specifies how **Buy Together** handles personal data export, account deletion, anonymization, and retention of shared financial records for issue `#82`.

## Guiding Principles

1. **Privacy without corrupting shared records.** Deleting an account must never erase another member's purchase history, split amounts, approvals, or outstanding reimbursement claims.
2. **Non-identifying tombstones for append-only history.** Because financial, ledger, audit, and receipt-revision tables carry append-only PostgreSQL triggers and non-cascading foreign keys, account deletion replaces personal identifiers on the `"user"` row with a non-identifying tombstone rather than hard-deleting the referenced primary key.
3. **No hidden settlement.** Account deletion never marks an unpaid share as paid, waived, or refunded. Unresolved obligations remain visible to counterparties against `Deleted user`.
4. **Honest retention claims.** Backups and external copies forwarded by other users (such as printed confirmations) are not claimed to be erased immediately unless automated backup purging is separately configured and verified.

## Data Classification & Action on Account Deletion

### 1. Deleted Immediately (within the deletion transaction)

| Table / Record | Action | Notes |
| --- | --- | --- |
| `session` | Deleted | All active sessions revoked immediately; cookies cleared. |
| `account` | Deleted | Credential password hash and provider tokens removed; sign-in is no longer possible. |
| `verification` | Deleted | Matching email identifier rows purged. |
| `in_app_notification` | Deleted | User's private notification inbox removed. |
| `notification_preference` | Deleted | Private preference row removed. |
| `friendship` | Deleted | All friendships and pending requests involving the user removed. |
| `direct_group_invite` | Deleted | Sent and received direct group invitations removed. |
| `proposal_join_request` | Deleted (requester rows) | Pending/past join requests submitted by the user removed. |
| `user_payout_method` | Deleted | Saved payout handles and labels removed from the user's profile. |
| `membership` | Deleted (non-owned groups) | Removes active access to other members' groups; recurring templates pause automatically when enrollment changes. |

### 2. Anonymized (replaced with non-identifying tombstone)

| Table / Field | Replacement | Notes |
| --- | --- | --- |
| `user.name` | `'Deleted user'` | Removes display name from all live JOINs. |
| `user.email` | `'deleted+<userId>@deleted.invalid'` | Non-routable RFC 2606 `.invalid` placeholder; prevents collision with future sign-ups and stops friend lookup matches. |
| `user.emailVerified` | `false` | Cleared. |
| `user.image` | `NULL` | Cleared. |
| `user.deletedAt` | `clock_timestamp()` | Explicit tombstone marker used for idempotency and active-account guards. |
| `transaction_participant.displayName` | `'Deleted user'` | Updated for the user's registered and converted-guest participant rows so group views and receipts show `Deleted user`. |

### 3. Retained for Shared Integrity (append-only / shared records)

- `proposal`, `proposal_version`, `proposal_participant`, `proposal_decision`, `product_offer`
- `funding_event`, `ledger_entry`, `audit_event`
- `purchase_record`, `purchase_activity`, `purchase_early_ack`
- `settlement`, `settlement_event`
- `receipt_expense`, `receipt_revision`, `receipt_split_confirmation`
- `recurring_template`, `recurring_revision`, `recurring_consent`, `recurring_instance`, `recurring_instance_approval`
- `analytics_event` (contains no `userId`; only group/proposal/receipt references)

All references in these tables point to the tombstoned `"user".id` whose name/email/image/credentials have been removed or replaced.

> **Historical payout snapshot caveat:** `payment_recipient_snapshot` is protected by an append-only database trigger (`payment_recipient_snapshot_append_only`) because counterparties rely on the exact recipient snapshot captured when a payment instruction was issued. Historical snapshots remain retained as transaction evidence; newly created proposals and groups will no longer see deleted `user_payout_method` rows.

### 4. Invitations & Group Ownership

- **Owned groups with other members (`COUNT(membership) >= 2`):** Account deletion is blocked with HTTP `409` until the owner explicitly transfers ownership (`POST /api/groups/:id/transfer-ownership`) to another active member or safely closes the group.
- **Solo owned groups (`COUNT(membership) = 1`):**
  - If eligible for hard deletion (`evaluateGroupDeletionStatus().canDelete === true`), the group and its unused contents are deleted.
  - Otherwise (protected shared/financial history exists), the group is archived (`archivedAt = clock_timestamp()`), active invitations created by the user in that group are revoked, and `group.ownerId` continues referencing the tombstoned user row.
- **Active invitations in other contexts:** Unused `invitation`, `private_group_invite`, and `transaction_preview_link` rows created by the user in archived solo groups are revoked during deletion.

### 5. Binary Attachments

`receipt_attachment`, `purchase_attachment`, and `recurring_instance_attachment` belong to the shared expense/purchase (not solely to one user) and contain no `userId` column. Existing 30-day automatic expiration and local cleanup continue to remove expired image bytes from the active database.

## Personal Data Export (`POST /api/account/export`)

- Requires an active authenticated session, trusted same-origin header, and **current password reauthentication**.
- Returned with `cache-control: no-store`, `referrer-policy: no-referrer`, and `content-disposition: attachment; filename="account-export-YYYY-MM-DD.json"`.
- Includes the caller's own profile, group memberships/roles, payout methods, notification preferences and inbox, accepted friendships and incoming requests (never outgoing pending friend requests), direct group invites, proposals/versions/decisions/join requests involving the caller, receipts/confirmations, funding/ledger/purchase/settlement records, saved guest participation, and recurring templates/consents involving the caller.
- Excludes password hashes, session tokens, invite token hashes/codes/salts, other users' emails/payout handles, and raw binary PNG bytes (metadata only where applicable).

## Recovery, Idempotency & Backups

- Account deletion executes inside a single PostgreSQL transaction with canonical lock ordering (`"user" FOR UPDATE`, then owned `"group"` rows ordered by `id FOR UPDATE`).
- If deletion fails midway, PostgreSQL rolls back the entire transaction so no partial anonymization occurs.
- Retrying after completion returns an idempotent `deleted: true` response and never affects unrelated accounts.
- Database backups managed outside the live PostgreSQL instance are governed by operator retention schedules and are **not** erased immediately by in-app deletion.
