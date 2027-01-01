# Product Requirements Document — Collaborative Group Purchasing

**Version:** 0.1 · **Status:** Proposed · **Date:** December 7, 2026

## 1. Vision and problem

Make buying together easier than paying each other back. Shared purchases currently require disconnected product research, messaging, negotiation, checkout and reimbursement. One person may front the entire cost without knowing whether others will pay. The long-term product combines group decisions, verified prefunding and a merchant purchase using a consenting member's existing credit card, preserving eligible rewards.

The MVP tests shopping and coordination demand without taking custody of funds. It does not promise secured real-world reimbursement.

## 2. Target users and hypotheses

Primary: college students and roommates who share household supplies, appliances and furniture. Secondary (later): friends planning trips, families buying gifts, clubs and teams.

Hypotheses: groups prefer a shared purchase workflow to chat plus reimbursement apps; sourced deal recommendations reduce research time; negotiating before checkout reduces disputes; persistent groups create repeat use; users value prefunding enough to adopt a future regulated payment flow.

## 3. MVP scope and priorities

P0 is required for the first usable pilot. P1 follows once the core flow is stable. P2 is explicitly outside the MVP.

| ID | Priority | Requirement | Acceptance criteria |
|---|---|---|---|
| R1 | P0 | Accounts and groups | Users authenticate, create named groups, invite others using expiring links, accept membership and view only authorized groups. |
| R2 | P0 | Purchase proposals | Members specify item, budget, requirements, participants, product link and estimated all-in price in USD; proposals can be drafted and submitted. |
| R3 | P0 | Shopping discovery | In private beta, Discover opens a purchase proposal with an optional, editable public HTTPS link or with requirements prefilled from a category shortcut. The editor suggests an editable merchant and item name from the URL when possible, without network access. Metadata retrieval is off by default. An opt-in can fill additional proposal details from approved sources. Observations are unverified, unknown fees remain unknown, and bookings require confirmation of the full USD total. The synthetic catalog is an explicitly enabled demo. |
| R4 | P0 | Contribution split | Equal and custom amounts are supported; integer cents sum exactly to approved total; rounding is deterministic; negative amounts are rejected. |
| R5 | P0 | Negotiation | A participant can counteroffer their share or decline; a revised proposal redistributes any gap explicitly and requires new approvals; no participant is charged or enrolled without consent. An eligible group member can request to join an unlocked proposal. Acceptance adds a participant in a new revision with a complete split and fresh approvals. |
| R6 | P0 | Approval | Each participant approves the exact version of the offer, total, split and buyer; revisions invalidate stale approvals; checkout eligibility requires unanimous approval from included participants. |
| R7 | P0 | Sandbox funding | Simulated contribution events support pending, succeeded, failed and refunded states; full funding is derived server-side; duplicate events cannot inflate the balance. Every funding screen is labeled simulated. |
| R8 | P0 | Checkout | Designated buyer opens the merchant link manually; sandbox checkout is gated by simulated funding, whereas pilot checkout explicitly has no verified funding guarantee. No automated purchase or card collection. |
| R9 | P0 | Confirmation and settlement | Buyer records final total and receipt/reference; price increases require renewed approval; mock reimbursement is idempotent; external reimbursements are self-reported and labeled unverified. |
| R10 | P0 | History and recovery | Members can see purchase status, versions and contribution history; cancellation/expiry releases simulated reservations; failed operations are retryable without duplicate settlement. |
| R11 | P0 | Pilot analytics | Capture group activation, proposal creation, approvals, checkout clicks, self-reported completion and repeat use without collecting financial credentials. |
| R12 | P1 | Notifications | In-app or email notices for proposals, counteroffers, approval and expiry; deduplicate delivery and permit opt-out where appropriate. |
| R13 | P1 | Affiliate referrals | Clearly disclose commercial relationships; use approved links when eligible; ranking must not favor higher commissions; track clicks and confirmed commissions separately. |
| R14 | P1 | Receipt attachment | Optional private receipt uploads with access controls, size limits and deletion; warn users to redact unnecessary personal data. |
| R15 | P2 | Live financial and merchant integrations | Requires regulated partner approval, legal/security review and a validated business case before implementation. |
| R16 | P1 | Persistent group-only guests | A reusable private invite admits guests with group-local usernames and individual passwords. Guests return with the group ID and their credentials, recover through a one-time key, and participate only in purchases and agreements they are authorized to access. Removal revokes access while preserving shared financial history. Upgrading requires control of both accounts and explicit consent. |

M8 receipt expenses (P1) extend R14 for purchases someone already paid. Group members can record a manual USD receipt with an original payer and proposed participants. Corrections append immutable revisions. Reconciliation flags discrepancies in entered line amounts or totals. Drafts create no obligations. Receipt images are private to the group, deletable by the creator, and expire after 30 days. The planned-purchase pilot can proceed independently of the receipt pilot. Receipt participants can claim available units and invite others to share a claim. Pending shared claims reserve units, and all invited participants must agree before the claim has item shares. Unclaiming or declining releases units for someone else to claim. A receipt correction starts a new revision with claims cleared. A split preview requires all quantities and shares to be resolved and receipt arithmetic to reconcile. Receipt discounts are proportional to claimed line amounts. Tax, fees, and tip use the item balances after receipt discounts. Every adjustment reconciles in cents, including any explicitly entered split overrides. A preview creates no reimbursement obligations. Reimbursements become available only after each participant confirms the same receipt revision and the original payer accepts that role. Changes before reimbursement activity require fresh confirmations. Reports and recipient corrections preserve an unverified reimbursement history.

## 4. Canonical user journey

1. Four roommates join a persistent group.
2. One requests a microwave under $120; the assistant returns sourced alternatives.
3. The group selects a $100 all-in offer and assigns $25 to each member.
4. One member proposes $15. The proposal is revised, e.g. $30/$30/$25/$15; all four must approve the new version.
5. The group selects a consenting buyer (one of the $30 contributors). In sandbox, the other three simulate deposits totaling $70. The buyer covers their own $30 via the eventual card purchase; no duplicate deposit is required.
6. When the latest approved version has $70 in successful, available simulated contributions, sandbox checkout unlocks. The buyer simulates a $100 purchase and $70 reimbursement. The buyer's net cost is $30.
7. In a real shopping pilot, the buyer instead checks out manually and records any external payments; the app cannot certify funds or reimburse automatically. This mode is distinct from sandbox.
8. The group sees a shared history and can initiate another purchase.

## 5. Business rules and state model

Purchase lifecycle: DRAFT → NEGOTIATING → APPROVED → AWAITING_FUNDING → READY_FOR_CHECKOUT → PURCHASE_RECORDED → SETTLED (sandbox). Terminal/exception states: CANCELLED, EXPIRED, REFUND_PENDING, REFUNDED; failed funding is retryable. Pilot mode uses APPROVED → CHECKOUT_OPENED → PURCHASE_REPORTED → EXTERNAL_SETTLEMENT_REPORTED, with no verified-funds claim.

- Approved versions are immutable; amendments create a new version, reset approvals and invalidate checkout eligibility.
- Use a single currency (USD) and integer cents; total equals all shares. Required prefunding equals total minus designated buyer's share. Buyer must explicitly accept role and share.
- Funding is derived from successful available ledger entries for the current approved version, less reversals/reservations; pending or failed deposits do not count.
- Once simulated funding starts, cancel/refund or reverse reservations before changing participant list, buyer or split. A member leaving a group cannot silently remove their obligations/history.
- Proposal creators and group owners may permanently delete only unsubmitted `DRAFT` proposals with no protected history (`checkProposalDeletable`). Submitted (`NEGOTIATING` / unpaid `APPROVED`) proposals can be cancelled (`CANCELLED`), preserving historical consents and audit logs, closing pending join requests, and revoking unused guest invites while preserving active guest read access; financially active proposals must use funding cancellation, refund, or reimbursement reconciliation flows. Settled, purchased, or closed proposals may be archived (`archivedAt` set) to hide them from active views while keeping any outstanding obligations visible.
- Group owners may permanently delete a group only when every proposal is an unsubmitted `DRAFT` with no decisions, funding, checkout, purchase, settlement, early-ack, audit, or payment-recipient history and every receipt has no split confirmations, reimbursement events, or recipient snapshots. Deletion removes dependent drafts, memberships, and invites inside a locked transaction while preserving other groups, accounts, and detached analytics. Groups with protected records or outstanding obligations can only be archived (`archivedAt` set), which pauses new proposals, receipts, invitations, and admissions while keeping existing participant access and obligations intact until restored.
- If price changes, stop and obtain renewed agreement; do not charge a higher amount. Handle lower prices by explicit revised split and simulated release/refund.
- One settlement per purchase version; repeated requests and concurrent approvals must be safe. No client-supplied balance or status is authoritative.
- Merchant links may expire; recheck source/price before checkout when possible. AI cannot trigger financial actions.

Recurring agreements capture the monthly day, group time zone, effective dates, payer, included participants, exact allocation, amount or variable cap, and optional payout destination in an immutable revision. Each participant explicitly accepts the revision, including the payer. Editing or pausing requires renewed approval before new generation. Replaced membership and changed payout details invalidate consent. Group guests can accept assigned agreements through a current group-scoped session. Transaction guests cannot consent to group agreements. Pending agreement terms create no obligations or payment links.

Monthly recurring expense generation creates at most one `recurring_instance` per `(templateId, billingPeriod)` in the agreement's time zone using idempotent, locked transactions (registered group members only; templates with group guests do not generate `receipt_expense` records). Fixed agreements lock on schedule into ordinary `receipt_expense` records for history, stats, and manual reimbursement tracking. Variable agreements start in `NEEDS_AMOUNT` with no obligations or payment links until the designated payer records the actual USD total and optional bill evidence; amounts within `capCents` lock immediately when terms and enrollment remain valid, while amounts above `capCents` or uncapped agreements remain in `NEEDS_APPROVAL` (creating no `receipt_expense` or obligations) until all participants approve (`LOCKED`) or someone declines (`DECLINED`). Prior missed periods after the latest activation are surfaced as `MISSED_REVIEW` for explicit generation or skipping rather than silent historical backfills, and archived groups block all future generation and instance transitions.

Pilot purchase evidence separates purchase completion from reimbursement settlement. The buyer may record the actual merchant and upload a private, redacted merchant screenshot. Active purchase participants can download the screenshot for up to 30 days. The buyer can remove it without changing purchase or reimbursement records. The shareable app-generated confirmation contains the reported purchase total and contribution status and omits private evidence and participant details by default.

Purchase activity preserves actor attribution and proposal version, and records new events with the underlying change in the same transaction. Reimbursement activity omits raw notes, payout details and references. Guest access remains scoped to the invited purchase and the guest's own payment events. Activity records are protected group history. Media can be deleted independently of that history, and account retention and redaction rules must account for both when implementing #82.

## 6. Proposed system design

React/TypeScript/Tailwind responsive web client; Fastify API; PostgreSQL/Drizzle; Supabase Auth; shopping provider and payment provider interfaces. Technology choices remain provisional until foundation work.

Core entities: User, Group, Membership, Invitation, PurchaseProposal, ProposalVersion, ProductOffer, ContributionAllocation, Counteroffer, Approval, FundingEvent, LedgerEntry, PurchaseRecord, Settlement, AuditEvent. Store currency, timestamps, version IDs and actor IDs. Separate sandbox and pilot environments/data and label all simulated records.

Service boundaries: identity/membership, proposal and negotiation, discovery, deterministic allocation/approval, sandbox ledger, checkout/history, analytics. Shopping provider returns structured sourced offers; mock payment provider supports simulate contribution, status, settlement and refund. No production payment adapter in MVP.

## 7. Security, privacy and reliability

Server-side authorization on every group and purchase operation; expiring revocable invite tokens; input validation; rate limits; secure session handling; secrets only on server; audit trails for financial-state changes; transactional database updates and idempotency keys. Treat merchant/AI content as untrusted; validate links, do not fetch arbitrary URLs without SSRF protections, and never expose credentials to the model. No raw card or bank data, no live money, no financial guarantees. Keep logs free of secrets and unnecessary personal data. Support account deletion and define retention before public pilot.

Tests: unit tests for cent allocation, negotiation, version invalidation, state transitions and funding arithmetic; integration tests for permissions, duplicate events, cancellation/refunds and concurrency; browser E2E tests for four distinct accounts through happy path and failed/changed-price paths. Test cross-group access denial and sandbox/pilot separation. CI should run lint, types and tests before merge.

Personal history shows the viewer's latest eligible proposal or receipt revision across groups, their role and share, and the full group amount. Date, group, status and activity type filters use authenticated personal data. Former members retain their personally authorized history without seeing current group names, invitations, other participants' private data or current detail links. Personal history requires an active session. Account export, anonymization and retained shared records follow the planned #82 retention policy.

Personal spending statistics (`GET /api/account/personal-stats`, #83) derive user-scoped integer-cent USD totals server-side from authoritative purchase, receipt, and settlement tables — never from product telemetry. Personal spending includes only the user's own share of completed/reported purchases and unanimously confirmed non-cancelled receipt splits, excluding drafts, pending approvals, expired, cancelled, and refunded items. Reported (`user-reported, not bank-verified`) and sandbox (`simulated`) modes are strictly isolated. Full group value, buyer/payer fronted totals, pending commitments, and open reimbursements (`You owe` / `Owed to you` with remaining, self-reported pending, and disputed amounts) are displayed separately from personal spending without double-counting. Former group members retain their personal totals with `groupId: null` and `groupName: "Former group"`, and category breakdowns report `Uncategorized` until category metadata exists.

Group-wide net balance summaries (`GET /api/groups/:id/net-balances?mode=reported|sandbox`, #113) ship in **read-only** mode with no database migration. They aggregate eligible open USD obligations in integer cents per group and mode (`reported` vs `sandbox` strictly isolated; demo offers excluded from `reported`; recurring templates never queried directly), keep self-reported pending, disputed, pending commitments, and guest obligations separate, and present strictly **same-two-party bilateral offset suggestions** (`suggestionOnly: true`) with deterministic SHA-256 `snapshotFingerprint`s. Zero multi-party rerouting, cross-group netting, cross-currency netting, or automatic debt reassignment occurs. Optional consensual offset mutations are deferred to a follow-up issue so settlement accounting stays safe and explicit.

## 8. Validation and success criteria

Recruit 10–20 roommate groups for an initial pilot. Proposed decision thresholds (not forecasts): at least 60% of created groups invite and onboard two or more members; at least 50% of activated groups create a proposal; at least 50% of submitted proposals receive unanimous approval; at least 30% of approved proposals report a real purchase; at least 30% of purchasing groups initiate another proposal within 30 days. Track denominators and cohort dates; small sample results are directional. Interview users about negotiation friction, deal quality and willingness to prefund. Sandbox completion does not count as a real purchase or evidence that people will deposit funds.

## 9. Monetization and economics

Start with affiliate referrals where program terms allow the workflow. Clearly disclose commissions, prioritize consumer value and validate attributed purchases. Model revenue as qualifying purchase volume × effective commission rate. Subtract shopping/AI costs, transfer costs (future), fraud, support and infrastructure. A hypothetical $100 qualifying sale at 3% produces $3 gross revenue, not profit. Future options: merchant partnerships, exclusive discounts, B2B group checkout API and optional premium tools. No assumption of guaranteed affiliate eligibility or commission rates.

## 10. Delivery milestones and release gates

M1 Foundation: accounts, groups, invitations, permission tests. M2 Coordination: proposals, split, negotiation, versioned unanimous approval. M3 Discovery: sourced offers and manual fallback. M4 Sandbox: ledger, lifecycle, failure/reversal tests. M5 Pilot: manual checkout, history, analytics, clear mode boundaries. M6 Evaluation: usability interviews, retention and unit economics; decide whether to pursue financial integrations. M7 Guest participation & receipts: scoped transaction-participant identity and sessions (`docs/guest-identity.md`, #90) support registered users and guests on planned purchases today with receipt-ready `subjectType` interfaces for #32 through #36. M8 Receipt expenses adds a separate registered-member workflow for purchases already made: manual or reviewed local OCR entry, correction, item claims, shared-claim consent, unanimous split confirmation, and self-reported reimbursement tracking. Its optional pilot has its own release gate and does not block the planned-purchase pilot. Each milestone requires passing relevant tests and documented manual verification.

Receipt pilot release gate: first verify the four-person restaurant flow with line items, shared appetizer, printed discount, tax and tip in integer cents; test missing OCR fields, correction invalidation, retries, duplicate events, and group authorization; then collect mobile and accessibility feedback. Keep payment reports explicitly unverified and never infer that an external payment occurred. Record sample size, observed usability issues, and decision before expanding receipt access. Receipt analytics use only event types and group/receipt references and exclude receipt text, images, item names, payment references, and notes.

## 11. Long-term vision and open decisions

Potential future features: regulated prefunding and reimbursement, authorized personal-card checkout, rewards optimization, recurring shared budgets, price monitoring, merchant integrations and a group-checkout API. No bank charter is assumed. Live money requires partner and legal review, custody/transfer model, identity checks as applicable, fraud/returns/dispute handling, reconciliation, security and explicit authorization. A saved payment token does not imply ability to purchase at arbitrary merchants.

Open decisions: product name, hosting, shopping data provider and licensing, affiliate eligibility, invitation design, receipt verification, pilot recruitment, financial partner feasibility and eventual checkout integration. Do not implement P2 or select a live payment provider until approved by the product owner.
