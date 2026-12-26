# Contextual right sidebar (#120)

The signed-in workspace displays a responsive right sidebar (`ContextSidebar`) tailored to the active tab (`Discover`, `Groups`, and `People`) while preserving the existing left navigation rail and Account view.

## Layout & responsiveness

- **Desktop (`>= 1001px`):** Three-column grid (`rail content context`) with sticky independent vertical scrolling on the right `<aside>` so browsing long lists keeps contextual actions reachable.
- **Tablet & mobile (`<= 1000px`):** The contextual `<aside>` stacks below the main content column as an accessible collapsible panel (`aria-expanded` / `aria-controls`). It starts collapsed on narrow viewports so mobile screens stay focused and free of duplicate items, while keeping every primary action available in the main view.
- **Account:** The right sidebar is hidden and the page stays single-column.

## Views

### Discover
- Clearly labels the synthetic catalog and estimated prices (or unverified manual estimates).
- **Browsing mode:** Shows the target group context and a session-local list of up to 5 recently viewed products (never persisted to storage or the backend).
- **Product selected:** Shows item price, shipping/tax status, availability, and an estimated equal share calculated via `allocate()` from `src/shared/allocation.ts` (integer cents only; unknown fees are never treated as zero). Includes **Start proposal** to reuse the existing offer-to-proposal flow.

### Groups
- Loads `GET /api/groups/:id/proposals` guarded by `createLatestOnly()` and keyed by the selected group ID so switching groups clears stale counts immediately.
- Reuses `groupDashboardItems()` from `src/shared/purchaseDashboard.ts` to show only non-zero real counts (needs your action, pending approvals, payment reports to review, ready to purchase, unsettled purchases, awaiting payment, simulated settled).
- Shows separate exact integer-cent remaining totals for sandbox (**Simulated remaining**) and pilot (**Unreported remaining**) unsettled items, only when every unsettled item in that mode provides a non-null `outstandingCents`. Never conflates simulated and pilot totals.
- Lists group members and quick actions (**View proposals**, **Invite member** for owners, **Browse offers**).

### People
- Shows real incoming friend requests and incoming group invitations with unambiguous action buttons (`Accept <name>`, `Decline <name>`, `Accept <group>`, `Decline <group>`).
- When a person is selected in the People list, shows display name, friendship status, authorized actions, and the active group only if membership is confirmed in loaded data.
- Shows pending outgoing direct group invites only for the currently selected group when the caller is its owner (`GET /api/groups/:id/direct-invites`).
- Never exposes pending outgoing friend requests (anti-enumeration), private groups, emails, contact details, or payout handles.

## Known follow-up

- `Purchases.tsx` is outside this change's file ownership, so the Groups sidebar refreshes on group switch, tab switch, manual revisit, focus revalidation, and invite/proposal reload rather than via a direct `onProposalsChange` callback from inside `Purchases.tsx`. Adding that callback is a small follow-up improvement.

## Verification

- Unit/SSR tests: `src/client/ContextSidebar.test.ts`
- End-to-end test: `e2e/context-sidebar.e2e.ts`
