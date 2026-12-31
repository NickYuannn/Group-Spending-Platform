# Collaborative Group Purchasing

> Find the best deal. Agree on the split. Buy together.

An AI-assisted group shopping platform for roommates, friends and families. Instead of buying first and chasing reimbursements later, groups decide what to buy, negotiate contributions and approve a shared purchase before checkout.

## Status

Planning / pre-MVP. No live payment processing, bank accounts, card storage or automated merchant checkout is implemented. Product branding is undecided.

## Example

Four roommates need a microwave. One creates a request with a budget. The shopping assistant compares available products and links to retailers. The group selects a $100 option and agrees to $25 each (or negotiates a different split). In sandbox mode, each member simulates funding their contribution. Once the funding rules pass, a designated buyer can simulate checkout and settlement. In a real shopping pilot, the buyer instead visits the merchant and members arrange payment externally; the app cannot verify or guarantee those funds.

## MVP scope

- Real: accounts, persistent groups, invitations, purchase proposals, product search, equal/custom splits, counteroffers, versioned approvals and purchase history.
- Manual: buyer selection, merchant checkout, receipt confirmation and external reimbursement reporting.
- Sandbox only: deposits, funding verification, settlement, failed transfers and refunds.
- Later: regulated money movement, purchase verification, personal-card rewards optimization, authorized automated checkout and merchant integrations.

## Proposed architecture

The foundation uses React, TypeScript and Tailwind, a Node.js/Fastify API, PostgreSQL and Drizzle, and Vitest. Authentication, shopping and payment provider interfaces are planned, not yet implemented.

Keep approval, pricing arithmetic, permissions and funding rules deterministic on the server. AI recommends products; it cannot approve spending, change contributions or move funds. Never store raw card numbers or bank credentials.

## Documentation

- [Product requirements document](docs/PRD.md): requirements, acceptance criteria, lifecycle, validation and roadmap.
- [Roommate pilot runbook](docs/pilot-runbook.md): local rehearsal, launch prerequisites and participant feedback.

## Getting started

Install Node.js 22.13 or newer and PostgreSQL locally. Copy `.env.example` to `.env`, adjust the local PostgreSQL URL if needed, and generate a unique random `AUTH_SECRET` with the command in the example file. Set `AUTH_BASE_URL` to the browser-facing origin (the default is Vite's local URL). Create a `group_purchasing` database with your local PostgreSQL tools. Run `npm ci`, `npm run db:migrate`, then `npm run dev` to start the web client and API; Vite prints the client URL and proxies `/api` to the API on port 3000. `GET /api/health` reports API health.

The Drizzle configuration reads `DATABASE_URL` from `.env`. As tables change, run `npm run db:generate` to generate migrations and `npm run db:migrate` to apply them to the local database. Applying migrations requires a running PostgreSQL server and a database user with the appropriate local privileges. The initial migration creates the authentication tables.

Run `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` before submitting changes. `npm test` requires `DATABASE_URL` to point to a disposable, migrated local PostgreSQL test database. The project uses local open-source tools and does not implement live payments.

Authentication uses self-hosted Better Auth with PostgreSQL and email/password. Sessions use HTTP-only cookies and are verified against the database; sign-out revokes the server session. Production must set `NODE_ENV=production`, use an HTTPS `AUTH_BASE_URL`, and keep `AUTH_SECRET` private and high entropy. Email ownership verification and password recovery are not configured; do not use this setup for a public pilot until those are designed and verified. Never put credentials in `.env.example` or version control.

After signing in, create a named group and select it to see its members. The group creator can generate and revoke invitation links. A link expires after seven days and can be accepted by one signed-in account; invitees can sign in or create an account before accepting it. The invitation token is kept in the URL fragment and only a hash is stored in the database. Treat the link as a secret and share it privately.

The workspace header includes an **Account** entry (also reachable at `/account` and through your name chip) that opens a personal page showing your display name and account email with a sign-out control. From there, clear links return you to your shared activity: **Purchase history** (proposals and splits across your groups), **Discover** and **People**. The page shows no personal spending total or balance; a spending summary and account settings are signposted as "Coming soon" rather than presented with invented numbers. The page reads your session from `GET /api/me`, so it only ever shows your own identity, and signing out or an expired session returns you to the sign-in screen. `e2e/account.e2e.ts` verifies navigation, mobile (`390x844`) and desktop layouts, two accounts' isolation, and signed-out denial.

The server checks the session on every group endpoint and returns only groups belonging to that account. Group members can see the group and its members; only the creator can list, create or revoke invitations. `POST /api/invitations/accept` atomically consumes a valid invitation and creates membership. Expired, revoked, previously accepted, and already-member invitations cannot add a member.

Group owners can check deletion eligibility (`GET /api/groups/:id/deletion-status`), archive or restore a group (`POST /api/groups/:id/archive`, `POST /api/groups/:id/restore`), and permanently delete an unused group (`DELETE /api/groups/:id` with exact `{ confirmName }`). Shared guards in `src/server/deletionGuards.ts` enforce atomic `FOR UPDATE` / `FOR SHARE` locking and preserve any group containing submitted proposals, decisions, funding/ledger/settlement/audit history, purchase records, confirmed receipts, or outstanding obligations. `GET /api/groups` returns active groups by default and accepts `?includeArchived=true` so participants retain access to archived groups and existing obligations. Archiving blocks new proposals, receipts, invitations, previews, and admissions with HTTP 409 without cancelling debts; restoring clears `archivedAt` without reactivating expired or revoked invites.

Group members can create a purchase draft through `POST /api/groups/:id/proposals`, list drafts through `GET /api/groups/:id/proposals`, and inspect version history through `GET /api/proposals/:id`. A draft has an item, USD budget in integer cents, requirements, group-member participant IDs, and an optional HTTP(S) product link and estimated total in cents. Editing with `PUT /api/proposals/:id/draft` requires `expectedVersion` and creates a new version; concurrent or stale changes return HTTP 409. `POST /api/proposals/:id/submit` also requires the current `expectedVersion`, a product link and total, and creates a new immutable version in negotiation. Only group members can access these endpoints.

Proposal creators and group owners can also manage proposal lifecycles safely (`src/server/proposals.ts`, `src/server/deletionGuards.ts`):
- `DELETE /api/proposals/:id` (with `{ expectedVersion }`) permanently deletes an unsubmitted `DRAFT` that passes `checkProposalDeletable` (no decisions, funding, checkout, purchase, settlement, or audit history), removing draft guest invites/sessions and preview links atomically while preserving unrelated proposals and shared catalog items.
- `POST /api/proposals/:id/cancel` (with `{ expectedVersion, reason? }`) cancels a submitted `NEGOTIATING` or unpaid `APPROVED` proposal, preserves historical consents (`proposal_decision`) and audit/activity logs, notifies participants, closes pending join requests, revokes unused guest invitations and preview links while retaining active guest read access, and returns HTTP 409 when financial or purchase activity exists so funding/refund/reconciliation flows are never bypassed.
- `POST /api/proposals/:id/archive` and `POST /api/proposals/:id/unarchive` hide or restore settled, purchased, or closed proposals from the active dashboard without altering financial history; proposals with outstanding obligations remain visible in `GET /api/groups/:id/proposals` and the `PurchaseList` dashboard even when archived.

A draft with a known total accepts `allocation: { mode: "equal" }` (the default when omitted) or `allocation: { mode: "custom", shares: [{ userId, amountCents }] }`. Equal splits sort participant IDs by Unicode code point, divide integer cents evenly and assign each leftover cent to the next ID in that order. Custom shares must include each participant exactly once, contain nonnegative integer cents, and sum exactly to the total. Totals and shares are limited to 2,147,483,647 cents to match PostgreSQL integers; a zero total and zero shares are valid. A draft without a total cannot include an allocation. Proposal detail returns each version's `allocation` as `{ mode, shares }` or `null` while the total is unknown. Editing creates a new split without changing history; submission preserves the selected split. The migration backfills equal splits for existing versions with known totals. Allocation records an offered share; consent and approval follow in later issues.

Participants can counteroffer their own share or decline with `POST /api/proposals/:id/respond` using `{ expectedVersion, type: "counteroffer", amountCents }` or `{ expectedVersion, type: "decline" }`. A participant can revise a negotiating or approved proposal with `PUT /api/proposals/:id/revision`, providing the full draft fields, `expectedVersion`, an explicit allocation, and a `buyerId` included among the participants. The revision creates a new version and needs fresh approvals. Participants approve with `POST /api/proposals/:id/approve` and `{ expectedVersion }`; this includes consent to the buyer role if they are designated buyer. Status becomes `APPROVED` only when every participant approves the current version. A counteroffer or decline replaces the actor's approval and returns the status to `NEGOTIATING`. These endpoints do not move funds. Proposal detail includes each version's buyer, approvals and current participant responses.

A group member who is outside a negotiating or approved purchase can choose **Request to join** in Purchases and can withdraw while the request is pending. Current participants can open the request from a proposal notification, then accept or decline. Equal shares are recalculated on acceptance. For a custom split, the participant must enter all revised amounts and they must add up to the existing total. Acceptance creates a new version of the same purchase. Everyone, including the buyer and the new participant, must approve that version before checkout. If the request is stale, the member can review the current proposal and request again.

To manually verify the negotiation API, create two group accounts, submit a proposal, counteroffer from one account, then revise with a buyer and an explicitly redistributed split. Approve as each participant and confirm approval occurs only after the buyer also approves. Revise again and confirm old approvals remain in history but do not approve the new version; a stale `expectedVersion` must return 409.

Discover opens a group purchase proposal from **Import a link**, **Add purchase**, or a category shortcut. Paste a public HTTPS product or booking link at the top of the proposal. Enter the details manually whenever automatic import is unavailable. When metadata is available from a configured source, review the editable estimates and enter the full USD cost before submitting. Imported offers with a price are saved as immutable snapshots with unverified provenance, an observation timestamp, and explicit known or unknown fees. The default web build excludes the demo catalog and its images. For source permissions, Docker setup, the opt-in demo, and build verification, see [shopping discovery](docs/discovery.md).

Run `npm run test:integration` with `DATABASE_URL` pointing to a disposable local PostgreSQL test database. It creates a uniquely named fixture table and migration journal, verifies migration generation and repeated application, then removes those objects. CI runs this check with a PostgreSQL service.

CI also runs `npm audit --audit-level=moderate`. Drizzle Kit currently depends on an older esbuild loader; a scoped npm override upgrades its esbuild dependency to address GHSA-67mh-4wv8-2f99. The migration checks exercise the override, which should be removed once Drizzle Kit updates its dependency.

### Custom ESLint rules

Project-specific ESLint rules that enforce verified safeguards from [docs/lessons.md](docs/lessons.md) live in [`eslint-rules/`](eslint-rules/). Each rule targets a pattern that can be identified reliably from source syntax; behavioral safeguards stay in runtime and integration tests rather than lint. `eslint-rules/index.js` exports the local plugin, `eslint.config.js` enables its rules, and each rule has a co-located `*.test.ts` that runs under `npm test` (and therefore CI) using ESLint's `RuleTester`. A rule test fails if the rule is removed, misconfigured, or stops rejecting its prohibited pattern, so no behavioral or security coverage is weakened. Run just the rule tests with `npm test -- --run eslint-rules`.

| Rule | Safeguard / lesson | Prohibited pattern |
|---|---|---|
| `local/require-timestamptz` | Lesson #28 — auth/expiry instants must be stored as PostgreSQL `timestamptz`, or offsets are silently dropped and expiry shifts on a non-UTC host, accepting expired sessions. | A Drizzle `timestamp('col')` column declared without `{ withTimezone: true }` (no options object, missing `withTimezone`, or `withTimezone: false`). Scoped to `src/server/db/schema.ts`. |
| `local/require-signup-ratelimit-guard` | Lesson #79 — a Playwright E2E spec that registers accounts must begin with the shared rate-limit guard, or the serialized single-IP suite trips Better Auth's three-sign-ups-per-IP-per-ten-seconds limit (HTTP 429) depending on run order. | A spec file that registers accounts (the `Create an account` sign-up button appears anywhere in the file, inline or via a module-scope helper) whose first `test(...)`/`test.beforeEach/beforeAll(...)` callback does not begin with `await new Promise(resolve => setTimeout(resolve, 11_000))`. Scoped to `e2e/**/*.e2e.ts`. |

Developers and coding agents should start with [AGENTS.md](AGENTS.md) and the [workflow and skill onboarding guide](docs/workflow.md). Lessons are recorded in [docs/lessons.md](docs/lessons.md). The review and merge gates described there are currently instruction-only.

## Development roadmap

1. Foundation: authentication, groups and invitations.
2. Purchase proposals, splits, negotiation and approvals.
3. Shopping discovery and retailer links.
4. Sandbox funding ledger and settlement state machine.
5. Manual checkout, history and pilot analytics.
6. Pilot validation; investigate financial partners only if results justify it.

## Business model

Test disclosed affiliate commissions from qualifying retailer referrals. Evaluate merchant partnerships and group-checkout APIs later. Affiliate eligibility, payment-provider approval and unit economics remain unvalidated.

Authentication timestamps use PostgreSQL `timestamptz`, so session expiry represents the same instant regardless of the API or database timezone. Migration `0003_auth_timestamp_instants` signs out all existing sessions, removes old verification challenges, and clears any stored provider tokens while preserving accounts and password hashes. Legacy timestamps discarded their timezone, so their exact historical instants cannot be recovered reliably; the migration interprets remaining account/user metadata as UTC explicitly. New timestamps retain their actual instants. Apply this migration with the API stopped, then sign in again. Do not infer precise historical event times from legacy metadata.

### Docker development

Install Docker Engine with the Compose plugin (or a compatible Docker Desktop installation); no local PostgreSQL or Node installation is required. Docker must be running. Copy `.env.docker.example` to `.env.docker` and set `AUTH_SECRET` to a unique random value of at least 32 characters. You can generate one with `openssl rand -base64 32` or the Node command in the example. Keep this file private. The database password in Compose is a fixed, local development credential, not suitable for any deployed environment.

From the repository root run:

```sh
docker compose --env-file .env.docker up
```

Compose starts PostgreSQL, waits for it to be healthy, installs the locked Node dependencies, applies migrations, and starts the API and Vite. Open http://localhost:5173; http://localhost:5173/api/health checks the API through the frontend proxy. Source changes are mounted into the container. The first startup can take several minutes while images and packages are downloaded. Port 5173 is bound to the local machine only. To apply new migrations without restarting, run `docker compose --env-file .env.docker exec app npm run db:migrate`.

Stop with Ctrl+C, then run `docker compose --env-file .env.docker down` to remove the containers. Named volumes retain database data and container dependencies across restarts. To erase both volumes and all local database data, run `docker compose --env-file .env.docker down --volumes`; this cannot be undone. The existing local Node and PostgreSQL instructions above remain available.

## Coordination UI verification

In a selected group, use **Purchases** to create and edit a draft, choose participants, enter a product link and estimated total, and use an equal or custom split. Submit the draft to begin negotiation. Participants can counteroffer their own share or decline. To choose a buyer or redistribute shares, revise the proposal; the buyer must be an included participant and every included participant must approve the new version. Approving also accepts the buyer and the displayed split; revisions reset approvals. The UI does not move money or place orders.

For manual verification, create four accounts in separate browser profiles, invite the other three to a group, and create and submit a proposal. Have one person counteroffer, revise the total allocation and select a buyer, then have all four approve the revised version. Refresh each view to see the latest status. This is also exercised by `npm run test:e2e`, which launches local API and Vite servers on ports 3019 and 5179. If DATABASE_URL is unset, it uses Docker to start a disposable PostgreSQL 17 container, applies migrations, and removes the container at exit. If DATABASE_URL is set, it must point to a migrated disposable test database. Install the Playwright Chromium browser with `npx playwright install chromium` before the first run. To run one spec, use `npm run test:e2e -- e2e/checkout.e2e.ts`. The test uses separate browser contexts at a mobile viewport and respects the sign-up rate limit.

## Recurring costs

Each group has a dedicated **Recurring costs** section alongside purchases and net balances, for shared monthly expenses like rent and utilities. It opens directly in the group view (no separate billing ledger) and reuses the ordinary expenses and settlement system.

An **at a glance** summary shows how many agreements are active, pending approval, paused, or ended, the amount you currently owe and are owed across locked recurring bills, and the number of open bills. Each agreement lists its type (fixed or variable), payer, next occurrence, and your share. Known fixed shares are shown as exact amounts; a variable cap is shown as an estimate and an uncapped variable agreement shows that your share is set each month. Estimated and variable amounts are never added to the owed/owed-to totals or to group spending totals, so the same cost is never counted twice.

Use **Add recurring cost** to record a monthly agreement. Choose the billing day from 1 through 28, an IANA time zone, the payer and participants, and a start date. Fixed amounts support equal or custom shares. Variable amounts use equal shares. A cap defines the highest amount approved in advance. A variable agreement without a cap requires approval for each month's amount.

Every participant, including the payer, accepts the same revision. Each person can decline or withdraw. A manager can pause, resume, or end an agreement. **Resume** returns a paused agreement to active only when consent is still complete and valid; otherwise save a new revision to collect fresh consent (for example after a withdrawal or a membership change). To change terms, save a new revision and collect fresh consent. A departed member's earlier approval does not carry over when they rejoin. A change to the saved payout destination requires new consent. The designated payer can use a saved payout destination or arrange reimbursement privately. An approved group guest can open their private group invitation and review agreements assigned to their scoped session.

An agreement authorizes generating expenses under its terms. It creates no expense instance, payment link, or transfer by itself.

### Monthly recurring expense generation

Active, authorized agreements in unarchived groups generate at most one `recurring_instance` per `(templateId, billingPeriod)` (`YYYY-MM`) in the agreement's IANA time zone:

- **Fixed amounts** generate an ordinary `receipt_expense` on or after the scheduled `dayOfMonth` and lock immediately using the pre-approved split and payout snapshot (registered group members only; templates that include group guests do not generate `receipt_expense` records until guest reimbursement is supported).
- **Variable amounts** start in `NEEDS_AMOUNT` with no obligation, no receipt, and no payment links (a missing amount is never treated as zero). Once the designated payer records the actual positive USD total (with optional bill reference, already-paid flag, and redacted PNG bill attachment), amounts at or below `capCents` lock immediately into a `receipt_expense` when terms and enrollment remain unchanged; amounts above `capCents`, uncapped agreements (`capCents: null`), or changed enrollment/terms transition to `NEEDS_APPROVAL` (still creating no `receipt_expense` or obligations) and require explicit current-instance approval from all included participants before locking (or transition to `DECLINED` if declined).
- **Missed periods** (prior months after activation with no instance) are surfaced explicitly as `MISSED_REVIEW` rather than surprise historical backfills; organizers or included participants can explicitly generate or skip them.
- **Zero-cost scheduling:** Generation runs automatically on-demand when a member or guest opens **Recurring costs** (`GET /api/groups/:id/recurring-instances` / `GET /api/group-guest/recurring-instances`), via a lightweight in-process periodic check, and via `npm run recurring:generate` (`scripts/run_recurring_generation.ts`) for local Docker or free-host cron jobs without any paid scheduler.

## Personal history

Open **Account** and use **Personal history** to find your purchases and receipt expenses. Filter by group, activity type, status or inclusive dates, or search for an item, merchant or current group name. Your share is displayed separately from the full group total. A proposed share becomes agreed after your approval or receipt confirmation. The latest visible reimbursement action is displayed as recorded by the participants. Demo offers, sandbox activity and user-reported activity are labeled separately.

The history uses the newest proposal or receipt revision you participated in. Purchase history dates use the recorded purchase date when provided, otherwise the purchase record date or version date interpreted in UTC, and display the recorded merchant when provided. Receipt dates use the date entered on the receipt. Former group members retain their own historical item, share and status, with the group name and detail link hidden, and filtering by a former group ID returns no rows. Group detail access requires current membership. Saved guest participation appears under **Guest participation history**. Structured categories are unavailable for entries that have no category metadata.

### Personal spending statistics and reimbursements

`GET /api/account/personal-stats` (shown in **Account** under **Spending & reimbursements**) derives user-scoped integer-cent USD totals directly from authoritative purchase, receipt, and settlement tables — independent of product telemetry (`analytics_event`).

- **Mode isolation:** `mode=reported` (default) and `mode=sandbox` are strictly separated and never mixed. Real-world reported amounts are always labeled **user-reported, not bank-verified**; sandbox amounts are labeled **simulated**.
- **Spending inclusion rules:** Personal spending counts only the signed-in user's **own share** of completed/reported purchases (`purchase_record` on the current version, excluding `CANCELLED`, `REFUNDED`, `EXPIRED`, and `FAILED` statuses) and finalized receipt expenses (latest non-cancelled revision unanimously confirmed by all participants including the payer's role). Draft, pending, unapproved, revised, expired, cancelled, and refunded items never inflate spending.
- **Date rules:** Purchases use `purchase_record.purchasedOn` with fallback to `purchase_record.createdAt` (UTC date); finalized receipts use `receipt_revision.purchasedOn`. Period filters (`All time`, `Last 30 days`, `This year`, or inclusive custom `From`/`Through` dates) apply to spending totals, trends, and breakdowns.
- **Refunds & reimbursements:** Reimbursements (`You owe` / `Owed to you`) and approved pending commitments are reported as current open balances separately from personal spending and never double-count expense shares or buyer-fronted totals. Full group purchase value and buyer/payer fronted totals are also shown separately. Manual reimbursement `refunded` events reopen the remaining balance without altering the original purchase share.
- **Breakdowns & privacy:** Monthly trends sort chronologically. Category totals use `Uncategorized` until category metadata exists. Former group members retain their own spending totals with the group ID hidden and the label `Former group` so renamed current group names are never leaked. No PII, payment handles, raw receipts, notes, or references are returned.

### Group-wide net balances and bilateral suggestions (#113)

`GET /api/groups/:id/net-balances?mode=reported|sandbox` (shown in each group under **Net balances**, `src/client/NetBalancesPanel.tsx`) provides a **read-only**, group-scoped summary of open USD obligations in integer cents. It reuses `derivePendingAndDisputedCents()` from `src/shared/settlement.ts` and `mergeLegacySettlementEvents()` from `src/server/reimbursement.ts`, never queries `recurring_template` directly (so locked recurring expense instances appear automatically as ordinary receipts with zero double-counting), and requires **no database migration**.

- **Strict separation:** `mode=reported` (default, labeled **user-reported, not bank-verified**) and `mode=sandbox` (labeled **simulated**) are completely isolated. Demo offers are excluded from `reported` mode. Self-reported pending amounts, disputed amounts, pending unpurchased commitments, and non-registered guest obligations are kept strictly separate and excluded from registered bilateral netting.
- **Same-two-party suggestions only:** Bilateral suggestions are computed only when `A` owes `B` and `B` owes `A` on eligible confirmed-remaining USD obligations within the same group and mode (excluding self-reported pending and disputed amounts). Each suggestion carries `suggestionOnly: true`, exact gross amounts, offset amount, residual net payment, obligation provenance IDs/versions/sequences, and a deterministic SHA-256 `snapshotFingerprint` that changes whenever any underlying obligation or settlement event changes. There is zero multi-party rerouting, cross-group netting, cross-currency netting, or automatic debt reassignment.
- **Deferred mutations & privacy:** Optional consensual offset mutations are deferred to a follow-up issue; users settle individual items manually. Archived groups remain readable by existing authorized members (`401` unauthenticated, `404` non-member, `Cache-Control: private, no-store`). No emails, private notes, receipt references, payout handles, product URLs, or guest tokens are returned.

## Sandbox payment provider and immutable ledger

Milestone 4 adds a local, zero-cost `MockSandboxPaymentProvider` (`src/server/sandboxProvider.ts`), shared contracts and derivation helpers (`src/shared/sandbox.ts`), and an append-only PostgreSQL ledger (`src/server/ledger.ts`, migration `0008_sandbox_ledger.sql`). All records are tagged `environment = 'sandbox'`, `isSimulated = true`, and `currency = 'USD'` with integer cents. No live financial credentials, bank connections, or real money transfers exist.

PostgreSQL `CHECK` constraints enforce positive USD cents, valid event/ledger pairings, and sandbox-only flags. Triggers block `UPDATE`, `DELETE`, and `TRUNCATE` on `funding_event`, `ledger_entry`, and `audit_event`, and monotonic `seq` identity columns preserve exact transition order even within a single database transaction. Repeated requests with the same `idempotencyKey` and payload hash replay cleanly without duplicating rows or inflating balances; mismatched payloads return a conflict.

Sandbox funding eligibility, cancellation, and expiry endpoints (`src/server/funding.ts`) lock the proposal row (`FOR UPDATE`), evaluate expiry against `clock_timestamp()`, derive required prefunding (`totalCents - buyerShareCents`) and availability strictly server-side, block revisions/approvals/declines while funding is locked, and expose `GET /api/proposals/:id/checkout-eligibility` for M5 gating. Available routes: `GET /api/proposals/:id/funding`, `POST /api/proposals/:id/funding/start`, `POST /api/proposals/:id/funding/contributions`, `POST /api/proposals/:id/funding/contributions/:contributionId/settle-pending`, `POST /api/proposals/:id/funding/cancel`, and `POST /api/proposals/:id/funding/refunds/complete`.

In the UI (`src/client/SandboxFunding.tsx`), every approved or sandbox-funded proposal displays a persistent simulated-sandbox banner, required vs. simulated available funds (pending shown separately and never counted), per-member simulated status, failure/retry controls, inline-confirmed cancel & refund (with optional delayed `REFUND_PENDING` simulation), and a collapsible append-only ledger history. `e2e/sandbox.e2e.ts` verifies the full four-account flow at mobile viewport (`390x844`).

## Manual merchant checkout and purchase confirmation (M5)

Open a proposal under **Purchases** to see its lifecycle, buyer, shares, and prior versions. The designated buyer can open pilot checkout and follow the merchant link, or open sandbox checkout when simulated contributions are ready. A changed final total blocks confirmation and offers to reopen the proposal for renewed approval. Participants can see receipt and settlement references from the same proposal detail.

Participants can open **Purchase activity** to review recorded proposal versions, approvals, checkout, and reimbursement events. The history records actions from authoritative proposal and settlement data. Older purchases can show saved payment and checkout events and surviving decisions. Changes that predate the activity log and were overwritten are unavailable.

After a pilot purchase is reported, **Purchase summary** shows the recorded total, reported merchant and purchase date where provided, approved share and contribution status. The buyer can add a redacted PNG of up to 1 MiB in **Manage private merchant evidence**. Redact addresses, order identifiers, card details and unrelated content before uploading. Current split participants, including authorized guests, can download the private image. The buyer can replace or remove it. It stops being available after 30 days, and local cleanup removes expired image data from the active database. **Share confirmation** previews an app-generated snapshot with aggregate contributions. Copy it, use native sharing when available, or print and save as PDF. The exported snapshot omits free-text item and merchant labels, individual names and shares, private notes, handles, order references and merchant evidence. It can be forwarded by recipients. Reported purchases and payments remain unverified.

Use disposable data for browser verification with `npm run test:e2e -- e2e/checkout.e2e.ts`. The mobile walkthrough uses sample references and tests pilot reapproval, unverified external reporting, and simulated settlement. The sandbox funding test covers failed contributions, retries, and cancellation and refund history.

Members can read the current version's settlement at `GET /api/proposals/:id/settlement`. After recording a sandbox purchase, the designated buyer can submit `POST /api/proposals/:id/settlement/sandbox`. The reimbursement equals the available simulated nonbuyer shares and is applied once per version. After a pilot purchase, nonbuyer participants can submit `POST /api/proposals/:id/settlement/external` to record reimbursements as self-reported and unverified. Both writes require the approved proposal version and an idempotency key.

To verify locally, use a disposable database and test accounts. Record a sandbox purchase with a $30 buyer share and a $70 simulated contribution, then send the same settlement request twice. Expect one $70 simulated reimbursement and the same settlement summary on replay. Repeat with a $100 buyer share and $0 nonbuyer share to verify that one zero-dollar settlement receipt is recorded. For a pilot purchase, report the other participant's share using a sample payment reference and check that it appears as unverified.

Milestone 5 adds `src/shared/checkout.ts` and `src/server/checkout.ts` (migration `0009_m5_pilot_checkout.sql`), strictly separating **sandbox** (`READY_FOR_CHECKOUT -> PURCHASE_RECORDED`, `isSimulated: true`, `verifiedFunds: true`) from **real-shopping pilot** (`APPROVED -> CHECKOUT_OPENED -> PURCHASE_REPORTED`, `isSimulated: false`, `verifiedFunds: false`). Routes: `GET /api/proposals/:id/checkout`, `POST /api/proposals/:id/checkout/open`, `POST /api/proposals/:id/checkout/confirm`, and `POST /api/proposals/:id/checkout/reopen-price-change`. Any final total differing from the approved total is blocked with HTTP `409` (`code: 'price_changed'`) so renewed approval is required. Pilot mode never claims verified funds, and `purchase_record` is append-only.

## Pilot analytics (M5)

`GET /api/analytics/summary` summarizes the signed-in member's groups. The server records successful lifecycle actions in the same database transactions as the changes. A group activates when two invitees join its owner. Events use group, proposal and version identifiers, mode and timestamp. Receipts, user profiles and payment details are excluded.

The summary gives the first and last observed event dates. Activation uses visible groups as its denominator and includes groups that reached three members before analytics was installed. Proposal creation uses activated groups and counts proposals created after activation. Approval uses proposals submitted for approval, and pilot checkout initiation and reported purchase use approved proposals. The numerator uses matching groups or proposals from its denominator. Repeat use counts purchasing groups with a new proposal within 30 days of their first reported pilot purchase. Empty denominators have a null rate. These observations begin when analytics is installed and can include partially observed funnels for older proposals. Sandbox checkout and settlement have their own counts.

Verify with a group of three test accounts. Have two invitees join, approve and report a pilot purchase, then create a second proposal and settle it in sandbox. Check the mode-specific counts and repeat rate and verify an account outside the group sees none of those events.

## Affiliate links (M5)

Ordinary merchant links work without configuration. To verify tagging locally, point `AFFILIATE_PROGRAMS_PATH` at a server-side JSON array with a fake HTTPS merchant and a mock program. Each entry has `programId`, `merchant`, `allowedHosts`, `eligible`, `disclosureText`, `queryParamName` and `queryParamValue`. Confirm eligibility before enabling any real program. Eligible links show the commission disclosure next to the pilot checkout link. Sandbox checkout uses simulated purchase controls.

An affiliate link click records a referral event. To record a confirmed commission from a matched statement, a trusted operator with explicit database access can run `npx tsx src/server/affiliateOperator.ts record entry.json`. The entry includes `merchant`, `programId`, `destinationUrl`, integer `commissionCents`, an `idempotencyKey` from the confirmation, and optional `proposalId` and `offerId`. Run `npx tsx src/server/affiliateOperator.ts summary` to read aggregate clicks and confirmed commissions separately. Keep configuration and statement files outside version control.

Verify with a disposable database. Open a proposal for the fake eligible merchant and confirm that checkout shows both the disclosure and the tagged URL. Open a different merchant and confirm it uses the original link. Record a mock statement entry twice and check that the summary counts one commission and keeps referral clicks separate.

## Scoped guest participant identity (M7, #90)

Migration `0011_guest_participant_identity.sql` introduces a transaction-scoped `transaction_participant` identity table supporting registered users and guests across `subjectType IN ('proposal', 'receipt')`, plus token-hashed `guest_invitation` and `guest_session` tables. Existing registered proposal participants and decisions are backfilled automatically with stable IDs and unchanged exact-cent amounts and approvals.

Guest sessions use a separate `HttpOnly`, `SameSite=Lax`, `Path=/api/guest` cookie (`Secure` on HTTPS), origin/CSRF checks on all non-`GET`/`HEAD` requests, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`. Guests never receive fake `user` accounts or group memberships, and guest cookies cannot access registered routes (`/api/me`, `/api/groups`, `/api/proposals`). See [docs/guest-identity.md](docs/guest-identity.md) for the full lifecycle, recovery, conflict, and receipt-integration contract.

Available routes (planned-purchase scope until receipt issues `#32–#36` land):
- `POST /api/proposals/:id/guests` (group owner or proposal creator creates a guest slot and initial invite link)
- `POST /api/proposals/:id/guests/:participantId/invitations` (organizer issues a recovery link, immediately revoking prior unredeemed invites and active sessions)
- `DELETE /api/proposals/:id/guests/:participantId/invitations/:inviteId` (organizer revokes an unredeemed invite)
- `DELETE /api/proposals/:id/guests/:participantId/sessions` (organizer revokes active guest sessions)
- `POST /api/guest/redeem`, `GET /api/guest/session`, `POST /api/guest/logout`, `GET /api/guest/transaction`, `GET /api/guest/transactions/:subjectType/:id`

## Shareable guest invitation and preview links (M7, #91)

Organizers can create, copy, revoke, and rotate participant-scoped guest links (`/#guest=<token>`) and optional read-only preview links (`/#preview=<token>`) from the proposal detail view (`src/client/GuestInvitesPanel.tsx`, migration `0012_guest_preview_links.sql`). Signed-out recipients land on a mobile-friendly page (`src/client/GuestInvitePage.tsx`) with clear transaction scope, editable display name, no signup wall, `no-referrer` policy, and automatic URL hash scrubbing after exchange. Preview links expose minimal non-sensitive info only and cannot redeem or authorize a guest slot.

Verify locally with `npm run test:e2e -- e2e/guest-invites.e2e.ts`.

## Existing receipt expenses

The existing-receipt panel is separate from planned-purchase proposals. It records expenses someone already paid, lets participants claim items and consent to shared claims, and requires unanimous review of the exact split before obligations exist. Receipt corrections invalidate claims and confirmations. Reports of outside payments stay self-reported and unverified; the app does not move money. This flow is an optional receipt-specific pilot and does not gate the planned-purchase pilot.

- List the latest 100 records with `GET /api/groups/:id/receipt-expenses`. Create a manual draft with `POST` on the same endpoint. Current group members can read the receipt and its revisions.
- Read the current record with `GET /api/receipt-expenses/:id` and an older version with `GET /api/receipt-expenses/:id/revisions/:version`. The receipt creator sends `{ expectedVersion, receipt }` to `PUT /api/receipt-expenses/:id/revision` to save a correction. A concurrent correction returns `409` for the stale version.
- Enter merchant, purchase date, payer, participant IDs, and the amounts printed on the receipt. Enter each line amount after its item-level discount and enter bill-level discounts separately. Amounts use nonnegative integer USD cents. Use zero when a component is absent on the receipt. Reconciliation reports line or total mismatches without changing any entered amount.
- Before uploading, crop or redact card numbers, names, loyalty IDs, addresses, and other unnecessary personal information. The receipt creator can add or replace one private PNG using `PUT /api/receipt-expenses/:id/attachment` with `{ redacted: true, pngBase64 }`. Use a non-interlaced 8-bit RGB or grayscale PNG, with or without an alpha channel. The limits are 1 MiB, 4096 pixels per side, and 4,194,304 total pixels. The server strips metadata. Group members can download the image through the same URL. The creator can delete it there. Attachments become inaccessible after 30 days and the running API removes expired files at startup and hourly.


### Claim items on a recorded receipt

Receipt participants can use POST /api/receipt-expenses/:id/claims with the current receipt version. The claim action takes a client UUID as claimId, the zero-based lineIndex, a quantity, and a shareWith array of other receipt participant IDs. The unclaim, accept, and decline actions take the claimId. Read the latest receipt for available quantities, shares proposed for each invitation, and accepted item shares. Declining a shared claim releases all of its units for another claim. Each receipt supports up to 400 active claims. Correcting the receipt clears the claims for the new version so participants can review the corrected amounts.

Once all units are claimed, POST /api/receipt-expenses/:id/split-preview with the current expectedVersion calculates a draft split. Receipt discounts are apportioned by accepted item shares. Tax, fees, and tip are apportioned by each participant's item balance after the receipt discount. Remainder cents go to the largest fractional shares, with ties decided by participant ID. The preview accepts explicit allocations for those adjustments. Each override must include every participant and match the corresponding printed amount. The preview reports arithmetic and unclaimed items that block confirmation and creates no reimbursement obligations.


### Confirm a receipt split and report reimbursements

Use the split preview to review the item shares and adjustments for the current version. Each participant confirms that version and its split key. The original payer also confirms their role. Only a unanimously confirmed receipt creates reimbursement obligations, and the original payer owes no transfer. If someone corrects the receipt before reimbursement activity starts, everyone must confirm the new version.

Participants can report partial payments made outside the app. The original payer can confirm or dispute reports and record corrections. Browser reviews provide the latest visible reimbursement event ID. If another report arrives before the review commits, refresh and review the updated history. The activity appears as self-reported and unverified, and the app never moves money. To protect that history, receipts can be cancelled or revised only before reimbursement activity begins.

### Receipt pilot analytics and release gate

The group-scoped pilot summary counts receipt creation, completed claim sets, unanimous split confirmations, payment reports, and groups that record multiple receipts. It stores event names, group/receipt references, revisions or idempotency keys, and timestamps only; receipt text, images, item descriptions, amounts, payment references, and notes are not analytics fields. The receipt panel is off by default. Set `VITE_RECEIPT_PILOT=true` in the web build or dev environment (or in `.env.docker` for Compose) to enable it. This flag controls the browser panel. The existing authenticated receipt API still enforces group membership. Enable the receipt pilot independently after testing the restaurant receipt flow with consenting participants, verifying correction and retry behavior, and reviewing mobile/accessibility feedback. Document the pilot sample and observed results before expanding access.

Local verification used four separate browser sessions with four main dishes and one shared appetizer. The $63.72 receipt reconciled to four $15.93 shares. The test exercised unavailable and incomplete OCR, claim invalidation after correction, unanimous confirmation, a self-reported payment, payer review, and private image upload and deletion at a mobile viewport. A live receipt pilot has yet to run. Record its results before expanding access.

### Optional local receipt OCR

Install Tesseract 5 with the English language data and set `RECEIPT_OCR_TESSERACT_PATH` to its absolute executable path in the API environment. The [Tesseract installation guide](https://tesseract-ocr.github.io/tessdoc/Installation.html) covers the engine and language data. An unset or relative path leaves OCR disabled and keeps manual entry available.

POST the same redacted PNG payload to `/api/groups/:id/receipt-expenses/extract` before creating a receipt. The API decodes the image within the same bounds as attachments, passes it to the local process through standard input, and returns structured suggestions and warnings. The extraction request creates no database record. The input and raw OCR text are discarded. The worker returns English-language USD suggestions for recognized fields, including explicitly printed quantities and amounts. Missing values remain empty. Explicit foreign currencies produce a warning with no amount suggestions. Review all suggestions, resolve highlighted rows, and submit the corrected values through the manual receipt API. If OCR is unavailable, busy, or fails, enter the receipt manually.
