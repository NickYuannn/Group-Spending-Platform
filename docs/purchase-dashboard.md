# Group Purchase Dashboard (#115)

The group purchase dashboard organizes existing server-backed proposals by **caller action**, **purchase lifecycle**, and **settlement status** without adding a database migration or a second accounting layer.

Implementation lives in:
- Shared classifier, filter, and sorter: `src/shared/purchaseDashboard.ts`
- Read-only API enrichment: `GET /api/groups/:id/proposals` in `src/server/proposals.ts`
- UI component and styles: `src/client/PurchaseList.tsx` and `src/client/style.css`

## Section Precedence (Non-Overlapping)

Every item is classified into **exactly one** section using strict deterministic precedence. Action required from the current viewer takes precedence over passive status buckets, while the card preserves the underlying lifecycle status badge. Empty sections are omitted.

1. **`needs_attention` (`Needs your attention`)**
   - `DRAFT` where the viewer is a participant (`Action: Edit or submit draft`)
   - `NEGOTIATING` where the viewer is a participant and has not approved (`Action: Review and approve`)
   - `APPROVED` where the viewer is the designated buyer (`Action: Open checkout`)
   - `CHECKOUT_OPENED` where the viewer is the designated buyer (`Action: Confirm purchase`)
   - `PURCHASE_RECORDED` in sandbox mode where the viewer is the designated buyer (`Action: Trigger simulated settlement`)
   - `PURCHASE_REPORTED` or `EXTERNAL_SETTLEMENT_REPORTED` where the viewer is a non-buyer participant with unreported share (`yourShareCents > yourExternalReportedCents`) (`Action: Report your reimbursement` or `Action: Report remaining reimbursement`)
2. **`in_progress` (`In progress`)**
   - `DRAFT`, `NEGOTIATING`, `CHECKOUT_OPENED`, `AWAITING_FUNDING`, or `REFUND_PENDING` when the viewer has no immediate required action
   - Safe fallback for unrecognized future statuses
3. **`ready_to_purchase` (`Ready to purchase`)**
   - `READY_FOR_CHECKOUT` (sandbox funded, labeled `Ready to purchase` + `Simulation`)
   - `APPROVED` when viewed by a non-buyer (labeled `Approved (not funded)`)
4. **`purchased_unsettled` (`Purchased · unsettled`)**
   - `PURCHASE_RECORDED` (sandbox) viewed by a non-buyer
   - `PURCHASE_REPORTED` and `EXTERNAL_SETTLEMENT_REPORTED` (pilot) whenever the viewer is not required to report more
   - Defensive guard: a `SETTLED` record with `mode === 'pilot'` stays here until buyer-confirmation exists
5. **`completed` (`Completed`)**
   - `SETTLED` in sandbox mode only (`Simulated settled`)
   - Pilot external reimbursements stay in `purchased_unsettled` until recipient confirmation (#100) lands
6. **`cancelled` (`Cancelled & closed`)**
   - `CANCELLED`, `EXPIRED`, `REFUNDED`

## Purchase Lifecycle vs. Settlement Labels

Cards render lifecycle status (`ProposalStatus`) separately from context and settlement badges, all as sibling elements outside the clickable card `<button>` so the button's accessible name stays strictly the item title:

| Badge | Value / Meaning |
| --- | --- |
| Lifecycle pill | Exact status label (`Draft`, `Negotiating`, `Approved`, `Awaiting contributions`, `Ready to buy`, `Checkout opened`, `Purchase reported`, `Reimbursement reported`, `Settled in simulation`, etc.) |
| Context pill | `Approved (not funded)` on `APPROVED`; `Ready to purchase` on `READY_FOR_CHECKOUT` |
| Settlement: `Unpaid` | `PURCHASE_RECORDED` (when `nonBuyerRequiredCents > 0`) or `PURCHASE_REPORTED` with no external reports yet |
| Settlement: `Self-reported (unverified)` | `EXTERNAL_SETTLEMENT_REPORTED` or `PURCHASE_REPORTED` with `externalReportedCents > 0` — never claims bank verification or completion |
| Settlement: `Simulated settled` | `SETTLED` in sandbox mode only |
| Mode badge: `Simulation` | Sandbox-funded or simulated records |

## Filters, Sorting, and Null Rules

- **Filters** (counts always reflect all items in the group): `all`, `needs_attention`, `awaiting_payment`, `ready_to_purchase`, `purchased_unsettled`, `completed`, `cancelled`.
  - `awaiting_payment` matches `AWAITING_FUNDING` or post-purchase statuses (`PURCHASE_RECORDED`, `PURCHASE_REPORTED`, `EXTERNAL_SETTLEMENT_REPORTED`) whose `outstandingCents` is `null` (unknown) or `> 0`.
  - Reset/Clear restores `all` and `action_recent`.
- **Sorting** (applied deterministically within each non-empty section, with codepoint `id` ascending tie-breaking and **`null` values always last**):
  - `action_recent` (default): section precedence rank -> newest `createdAt` -> `id`
  - `oldest`: oldest `createdAt` -> `id`
  - `price_desc`: highest `totalCents` -> `id`
  - `price_asc`: lowest `totalCents` -> `id`
  - `outstanding_desc`: highest `outstandingCents` -> `id`

## Server Enrichment Contract (`GET /api/groups/:id/proposals`)

Preserves all existing fields (`id`, `status`, `currentVersion`, `item`, `budgetCents`, `totalCents`, `currency`, `yourShareCents`, `isSimulated`, `imagePath`) and adds strictly server-derived authorized fields:

- `createdAt`, `mode`, `buyerId`, `isBuyer`, `isParticipant`, `yourDecisionType`
- `approvedCount` and `participantCount` (counting both registered and guest participants via `participantId`)
- `nonBuyerRequiredCents`, `externalReportedCents`, `yourExternalReportedCents`, `sandboxSettledCents`

No emails, payout handles, or guest tokens are exposed.

## Pinned area (#131)

Above the lifecycle sections, the board shows a compact pinned area split into two lists:

- **Your pins** — the viewer's own personal pins, private to them.
- **Group pins** — pins the group owner set for everyone; all members see the list, but only the owner can add, remove, or reorder it.

Each list reflects a saved display order. Members reorder their own personal list; the owner reorders the group list. Reordering uses drag-and-drop with a keyboard fallback (Move up / Move down buttons), applied optimistically and persisted via `PUT /api/groups/:id/pins/order` (`{ scope, order: [{ subjectType, subjectId }] }`). A personal reorder updates only the actor's rows; a group reorder is owner-only and runs in one transaction with the scope's rows locked `FOR UPDATE`. Order is stored in `item_pin.position`; `GET /api/groups/:id/pins` returns each scope ordered by `position, createdAt, subjectId`, and new pins append after the current maximum. Cancelled, archived, or deleted subjects are suppressed from reads and so drop out of both lists. The two lists sit side by side on wider viewports and stack on narrow/mobile widths. A pinned item still appears once in its normal lifecycle section below; the pinned area is a shortcut, not a duplicate financial card.

## Future Extensibility (M8 / M10 / M11)

`PurchaseDashboardItem` reserves optional fields so future modules can reuse the same classifier and UI contract without breaking proposals:

- `kind?: 'proposal' | 'receipt' | 'recurring'` (defaults to `'proposal'`)
- `dueAt?: string | null`
