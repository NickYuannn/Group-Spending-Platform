# Collaborative Group Purchasing

> Find the best deal. Agree on the split. Buy together.

An AI-assisted group shopping and shared-expense platform for roommates, friends, and families. Instead of buying first and chasing reimbursements later, groups decide what to buy, negotiate contributions, and approve a shared purchase before checkout—and can also split existing receipts, manage recurring shared bills, and track reported reimbursements.

**Live app:** [group-spending-platform.vercel.app](https://group-spending-platform.vercel.app/)

## Status

Active local MVP development (milestones M1–M5, M7 guest access, M8 receipt expenses, account management, recurring costs, and net balances are implemented in this repository). **Live pilot validation has not yet run**, and the following remain explicitly unimplemented:

- No live payment processing, bank accounts, card storage, or automated merchant checkout.
- No email ownership verification or password recovery (do not expose this auth setup to a public pilot until those are designed and verified).
- No AI-driven spending approval, contribution editing, or fund movement.
- Uses free, open-source, and local development tools only; no paid services are required.

The product is named **Pools** (`index.html` title and the in-app brand use "Pools"). Some older policy docs may still refer to "Buy Together" or "Group purchasing"; those are the former working names.

## Example

Four roommates need a microwave. One creates a proposal with a budget. Discovery opens a purchase proposal from a link import, manual entry, or an opt-in local catalog. The group selects a $100 option and agrees to $25 each (or negotiates a custom split). In **sandbox mode**, each member simulates funding their contribution against an append-only PostgreSQL ledger, and once funding rules pass, the designated buyer simulates checkout and settlement. In a **real-shopping pilot**, the buyer purchases externally at the merchant and participants arrange reimbursement outside the app; reported purchases and payments stay clearly labeled as user-reported and unverified.

## MVP scope

- **Real:** email/password accounts, personal settings/history/stats/export/deletion, persistent groups (with archiving and safe deletion), direct/link/private-code invitations, friends, scoped guest participation and optional conversion, purchase proposals, link import and optional catalog discovery, equal/custom splits (with nonbinding negotiation drafts), counteroffers, join requests, versioned unanimous approvals, buyer payout methods, external payment links, purchase readiness & in-app notifications, purchase activity & private redacted merchant evidence, recurring monthly agreements and bill generation, read-only net balances and bilateral suggestions, and opt-in existing-receipt expenses (with item claiming, split preview, unanimous confirmation, reported reimbursements, private PNG attachments, and optional local OCR).
- **Manual:** buyer selection, merchant checkout, receipt confirmation, and external reimbursement reporting.
- **Sandbox only:** simulated deposits, funding verification, pending/failed transfers, retries, settlement, and refunds.
- **Later:** regulated money movement, bank-verified purchase/payment checks, personal-card rewards optimization, authorized automated checkout, and merchant integrations.

## Architecture and invariants

- **Frontend:** React 19, TypeScript, Tailwind CSS v4, Vite 8 (`src/client/`).
- **API:** Node.js 22.13+, Fastify 5, Zod (`src/server/`), with shared deterministic contracts and math (`src/shared/`).
- **Database:** PostgreSQL 17 and Drizzle ORM (`src/server/db/`, migrations `drizzle/0000`–`0030`).
- **Auth:** self-hosted Better Auth with PostgreSQL-backed HTTP-only sessions (7-day expiry, 12-character minimum password, rate limiting). Separate cookie-scoped sessions isolate transaction guests (`/api/guest`) and group guests from registered routes.
- **Testing:** Vitest unit and PostgreSQL integration tests, Playwright mobile/desktop E2E tests (`e2e/`), custom ESLint rules (`eslint-rules/`), and Python workflow/routing checks (`scripts/`).

Core invariants enforced on the server and in PostgreSQL:

- All USD monetary values use **integer cents** (capped at `2,147,483,647` to match PostgreSQL integers).
- Approval, pricing arithmetic, permissions, funding eligibility, and balance derivation stay deterministic on the server. AI may recommend products later, but cannot approve spending, change contributions, or move funds.
- **Reported vs. sandbox isolation:** `reported` mode (`user-reported, not bank-verified`) and `sandbox` mode (`simulated`) are strictly separated across stats, checkout, settlement, and net balances.
- **Append-only history & concurrency safety:** funding events, ledger entries, audit events, and purchase records are append-only in PostgreSQL with triggers blocking `UPDATE`/`DELETE`/`TRUNCATE` and `FOR UPDATE` row locking on state transitions.
- **No sensitive financial credentials:** never store raw card numbers, bank credentials, or real secrets in code, `.env.example`, docs, or telemetry.
- **UTC instants:** all auth and expiry timestamps use PostgreSQL `timestamptz` (enforced by `local/require-timestamptz`).

## Implemented features

Most feature-specific API contracts and edge cases live in dedicated docs under [`docs/`](#documentation).

### Accounts, privacy, and social
- **Authentication:** email/password sign-up and sign-in via Better Auth (`GET /api/me`, `/api/auth/*`). Sessions are verified against PostgreSQL and revoked on sign-out. Legacy migration `0003_auth_timestamp_instants` converted auth timestamps to `timestamptz`, clearing pre-existing sessions, verification rows, and provider tokens while preserving accounts and password hashes.
- **Account page (`/account`):** displays your profile, **Account settings** (display name, password change via `/api/auth/change-password`, sign out other devices, and in-app notification preferences), **Personal history** (filterable across groups, receipts, statuses, dates, and converted guest activity), **Spending & reimbursements** (`GET /api/account/personal-stats` with separate `reported` and `sandbox` modes), **Payout methods**, and **Data export & account deletion** (`/api/account/deletion-status`, `/api/account/export`, `/api/account/delete`, `/api/groups/:id/transfer-ownership`). Deleting an account anonymizes identifiers to a non-identifying `Deleted user` tombstone while preserving shared financial history; see [privacy-and-data-retention.md](docs/privacy-and-data-retention.md).
- **People & friends:** friend requests and direct group invitations (`src/server/social.ts`).

### Groups and invitations
- **Groups & lifecycle:** authenticated members see only their own groups (`GET /api/groups`, passing `?includeArchived=true` to view archived groups). Owners can check deletion eligibility (`GET /api/groups/:id/deletion-status`), archive or restore a group, or permanently delete an unused group (`DELETE /api/groups/:id` with exact `{ confirmName }`). Archiving blocks new proposals, receipts, invites, previews, and admissions (`409`) without cancelling existing obligations (`src/server/deletionGuards.ts`).
- **One-time invite links:** creators can generate and revoke 7-day single-use invite links (token kept in the URL fragment, hash stored in DB; `POST /api/invitations/accept`).
- **Private group invites & join codes:** reusable group-scoped admission links with optional 6-digit joining codes and organizer approval. Guests can create a group-only username and password, then return through **Guest sign-in** using their group ID. See the [private group invite guide](docs/private-group-invites.md).

### Proposals, splits, negotiation, and approvals
- **Lifecycle:** group members create drafts (`POST /api/groups/:id/proposals`), edit with `expectedVersion` (`PUT /api/proposals/:id/draft`), submit into negotiation (`POST /api/proposals/:id/submit`), revise with a designated `buyerId` (`PUT /api/proposals/:id/revision`), approve (`POST /api/proposals/:id/approve`), counteroffer or decline (`POST /api/proposals/:id/respond`), accept a counteroffer (`POST /api/proposals/:id/accept-counteroffer`), or claim remaining unallocated balance (`POST /api/proposals/:id/claim`). Stale versions return HTTP `409`.
- **Safe deletion, cancellation & archiving:** unsubmitted drafts with no history can be deleted (`DELETE /api/proposals/:id`); submitted negotiating or unpaid approved proposals can be cancelled while preserving consents and logs (`POST /api/proposals/:id/cancel`); settled/purchased/closed proposals can be archived or unarchived (`POST /api/proposals/:id/archive`, `/unarchive`) without hiding outstanding obligations.
- **Equal and custom splits:** equal splits sort participant IDs by Unicode code point and distribute leftover cents in canonical order. During negotiation, custom shares may temporarily under- or over-allocate relative to `totalCents`, but **approval requires a designated buyer, a known total, exact allocation (`unallocatedCents === 0`), and unanimous approval of the current version**. Revising creates a new version and resets approvals.
- **Join requests:** group members outside a negotiating or approved purchase can request to join and withdraw while pending; acceptance recalculates equal shares (or accepts explicit revised custom shares) on a new version requiring fresh approvals.
- **Looking to Buy (#109):** a lightweight shared list of things the group wants before choosing a product, price, or buyer, shown at the top of the group purchase board (`src/client/LookingToBuyPanel.tsx`, `looking_to_buy` dashboard section). A need is the same logical proposal in a `NEEDED` planning status, created title-only with optional notes and a single optional rough budget (`POST /api/groups/:id/needs`), edited in place (`PUT /api/proposals/:id/need`), or removed while uncommitted (`DELETE /api/proposals/:id`). Needs carry no participants, price, buyer, or obligation. **Claiming** (`POST /api/proposals/:id/claim-need`) makes the claimer the buyer candidate and transitions `NEEDED -> DRAFT`, handing off to the normal negotiation, allocation, and unanimous-approval flow with no duplicate item; `POST /api/proposals/:id/release-need` returns an unsubmitted claimed draft to `NEEDED`. One active claim per need. Migration `0031_proposal_claimed_by.sql` adds a nullable `claimedBy`; existing purchase records remain valid.

- **Pinning (#131):** group members can pin eligible proposals and receipt expenses to keep them visible as activity accumulates. Personal pins are private to the actor; the group owner can pin an item for everyone. A compact **Pinned** area renders at the top of the group board (keeping "Needs your attention" prominent below) without duplicating the item's lifecycle card or changing any financial status. Pins persist against the stable logical item id (not a revision), survive reload and version updates, and are suppressed automatically when the item is cancelled, archived, or deleted, or the group is archived. Endpoints: `GET/POST/DELETE /api/groups/:id/pins` (`src/server/pins.ts`, migration `0032_item_pins.sql`); server-side membership and owner-for-group-pins authorization, idempotent toggles, and a personal unpin never removes a group pin.

### Discovery, link import, and affiliate links
- **Purchase launchpad:** `Discover` is the signed-in home page and opens proposals via link import, manual entry, or category shortcuts. The default production web build excludes the demo catalog and its static assets; opt in with `VITE_ENABLE_DISCOVERY=true` and optional `DISCOVERY_CATALOG_PATH`. Continue or paste suggests the merchant and a descriptive item name from the link without network access. Set `VITE_ENABLE_LINK_AUTOFILL=true` to enable optional generic previews. Live retrieval requires an operator-approved `LINK_IMPORT_SOURCES_PATH` entry. See [discovery.md](docs/discovery.md).
- **Affiliate links:** ordinary merchant links work with no configuration. Point `AFFILIATE_PROGRAMS_PATH` at a server-side JSON allowlist to tag eligible merchant links with commission disclosures during pilot checkout and record referral clicks. Operators with database access record and inspect confirmed statement commissions via:
  ```sh
  npx tsx src/server/affiliateOperator.ts record entry.json
  npx tsx src/server/affiliateOperator.ts summary
  ```
  Keep affiliate configuration and statement files outside version control.

### Sandbox funding and immutable ledger (M4)
- Local `MockSandboxPaymentProvider` (`src/server/sandboxProvider.ts`), shared contracts (`src/shared/sandbox.ts`), and append-only PostgreSQL tables (`funding_event`, `ledger_entry`, `audit_event`; migration `0008_sandbox_ledger.sql`).
- Supports idempotent funding start, simulated contributions (pending, available, failed/retry), cancellation and refunds (including optional delayed `REFUND_PENDING`), and server-derived checkout eligibility (`GET /api/proposals/:id/checkout-eligibility`).
- Pending funds are displayed separately and never counted as available. Revisions, approvals, and declines are blocked while sandbox funding is locked.

### Pilot checkout, settlement, evidence, and readiness (M5+)
- **Strict mode split:** `sandbox` (`READY_FOR_CHECKOUT -> PURCHASE_RECORDED`, `isSimulated: true`, `verifiedFunds: true`) vs. `pilot` (`APPROVED -> CHECKOUT_OPENED -> PURCHASE_REPORTED`, `isSimulated: false`, `verifiedFunds: false`). Final totals differing from the approved total return HTTP `409` (`code: 'price_changed'`) and require reopening for renewed approval.
- **Settlement & external reimbursement tracking:** `GET /api/proposals/:id/settlement` plus sandbox settlement (`POST /api/proposals/:id/settlement/sandbox`) and external reporting, confirmation, dispute, correction, and refund flows; see [reimbursement-tracking.md](docs/reimbursement-tracking.md).
- **Payout methods & payment links:** saved buyer payout destinations with immutable recipient snapshots ([payout-methods.md](docs/payout-methods.md)) and client-side external payment deep links with copy fallbacks ([payment-links.md](docs/payment-links.md)).
- **Readiness, activity & evidence:** readiness checks and in-app notifications ([purchase-readiness.md](docs/purchase-readiness.md)), chronological purchase activity (`GET /api/proposals/:id/purchase-activity`), redacted private PNG merchant evidence (max 1 MiB, 30-day availability, split participants including authorized guests), and shareable aggregate confirmation previews without personal details.
- **Pilot analytics:** `GET /api/analytics/summary` records privacy-scoped lifecycle event counts (no receipts, user profiles, payment details, or free text) for the signed-in user's groups.

### Scoped guest participation (M7)
- Polymorphic `transaction_participant`, token-hashed `guest_invitation`, and `guest_session` tables support guests without creating fake `user` accounts or group memberships.
- **Invite & preview links:** organizer-managed guest links (`/#guest=<token>`) and minimal read-only preview links (`/#preview=<token>`) with `no-referrer` and hash scrubbing; see [guest-identity.md](docs/guest-identity.md).
- **Guest actions, management & conversion:** scoped guest proposals, join-request decisions, claims, approvals/responses, external reimbursement reports, organizer rename/revoke/remove/recovery controls, and optional guest-to-account conversion preserving history; see [guest-management.md](docs/guest-management.md) and [guest-conversion.md](docs/guest-conversion.md).

### Recurring costs and net balances
- **Recurring costs:** each group has a **Recurring costs** section for fixed (equal or custom split) or variable (equal split, optional cap) monthly agreements billed on days 1–28 in an IANA time zone. Agreements require unanimous consent per revision and generate at most one `recurring_instance` per `(templateId, billingPeriod)`. Fixed bills lock into `receipt_expense` records automatically; variable bills start in `NEEDS_AMOUNT` and lock if within cap and unchanged, or require `NEEDS_APPROVAL` otherwise. Missed periods surface explicitly as `MISSED_REVIEW`. Generation runs on demand when viewing recurring costs, via a lightweight in-process check, or via `npm run recurring:generate` (`scripts/run_recurring_generation.ts`).
- **Net balances & bilateral suggestions:** read-only `GET /api/groups/:id/net-balances?mode=reported|sandbox` (`src/client/NetBalancesPanel.tsx`) summarizes open USD obligations and suggests same-two-party offsets (`suggestionOnly: true`, exact provenance, SHA-256 `snapshotFingerprint`) with no multi-party rerouting, cross-group netting, or automatic debt reassignment. Requires no separate migration.
- **Spending overview & member balances (#140):** each group shows a read-only **Spending overview** (`src/client/GroupSpendingOverview.tsx`, `GET /api/groups/:id/spending?mode=&period=&from=&to=`) with actual total spent, your own allocated share, planned/pending shown separately, gross owed/receivable, and a category breakdown (`Uncategorized` fallback); the "what counts as spent" rules live in one shared selector (`src/shared/groupSpending.ts`) reused by personal statistics (#83). The contextual sidebar shows a viewer-perspective bilateral net per member (equal nonzero gross = net $0 but not Settled), with an accessible keyboard/tap detail (`src/client/MemberBalanceDetail.tsx`, `GET /api/groups/:id/members/:memberId/balance`) separating outstanding stock from historical recipient-confirmed cash flow. A displayed net is informational only; no payment mutations; `401`/`404` enforce group and member scope with no payment handles, bank data, or outside-group activity exposed.

### Existing receipt expenses (opt-in pilot)
- Separate from planned-purchase proposals and **off by default in the UI** (`VITE_RECEIPT_PILOT=true` enables the browser panel; authenticated API endpoints enforce group membership).
- Supports manual itemized receipts, revision corrections (`PUT /api/receipt-expenses/:id/revision`), private redacted PNG attachments (non-interlaced 8-bit RGB/grayscale, ≤ 1 MiB, ≤ 4096 px per side, ≤ 4,194,304 pixels, metadata stripped, 30-day retention with hourly cleanup), item claiming/shared-claim consent (up to 400 active claims), split preview with proportional discount/tax/fee/tip apportionment and explicit overrides, unanimous confirmation, self-reported partial reimbursements with payer confirm/dispute, cancellation before reimbursement activity, and privacy-scoped receipt pilot analytics.
- **Optional local OCR:** install Tesseract 5 with English language data and set `RECEIPT_OCR_TESSERACT_PATH` to the absolute executable path. `POST /api/groups/:id/receipt-expenses/extract` processes the PNG via stdin, discards the image and raw OCR text, creates no DB row, and returns editable USD suggestions and warnings. Leaving the variable unset keeps manual entry working.

### Workspace UI
- Header links to **Discover** (default home), **Groups**, **People**, and **Account**.
- Group **Purchases** dashboard organizes proposals by caller action, lifecycle, and settlement status ([purchase-dashboard.md](docs/purchase-dashboard.md)).
- Responsive contextual right sidebar adapts to the active tab ([context-sidebar.md](docs/context-sidebar.md)); styling follows [visual-direction.md](docs/visual-direction.md).

## Getting started

### Option 1: Local Node.js and PostgreSQL

Prerequisites: **Node.js 22.13+** and a local **PostgreSQL** server (CI uses PostgreSQL 17).

1. Copy `.env.example` to `.env`, set `DATABASE_URL` (for example, pointing to a local `group_purchasing` database), and generate a unique random `AUTH_SECRET` (minimum 32 characters):
   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
2. Keep `AUTH_BASE_URL=http://localhost:5173` for local Vite development.
3. Install dependencies, apply migrations, and start both the API (port `3000`) and Vite dev server (proxies `/api` to the API):
   ```sh
   npm ci
   npm run db:migrate
   npm run dev
   ```
4. Verify the API at `http://localhost:3000/api/health` (or through the Vite proxy at `http://localhost:5173/api/health`).

When running in production, set `NODE_ENV=production`, serve over an HTTPS `AUTH_BASE_URL`, and keep `AUTH_SECRET` private and high entropy.

### Option 2: Docker Compose

Prerequisites: Docker Engine with Compose (or Docker Desktop). No local Node or PostgreSQL installation is required.

1. Copy `.env.docker.example` to `.env.docker` and set `AUTH_SECRET` to a unique random value of at least 32 characters. The database password in `compose.yaml` is a fixed local development credential—do not use it in any deployed environment.
2. Start the stack:
   ```sh
   docker compose --env-file .env.docker up
   ```
   Compose starts PostgreSQL 17, waits until healthy, runs `npm ci` and `npm run db:migrate`, and starts the API and Vite on `http://127.0.0.1:5173` (source changes are mounted into the container).
3. Common commands:
   ```sh
   # Apply new migrations without restarting
   docker compose --env-file .env.docker exec app npm run db:migrate

   # Stop containers (keep volumes and DB data)
   docker compose --env-file .env.docker down

   # Stop and erase local database & node_modules volumes (irreversible)
   docker compose --env-file .env.docker down --volumes
   ```

## Environment variables

| Variable | Where | Default / required | Purpose |
|---|---|---|---|
| `DATABASE_URL` | API / Drizzle / tests | Required (`postgres://` or `postgresql://`) | PostgreSQL connection URL. Tests require a disposable migrated database. |
| `AUTH_SECRET` | API | Required (min 32 chars) | Better Auth signing secret (and link-import secret material). Never commit real values. |
| `AUTH_BASE_URL` | API | Required (HTTP/HTTPS) | Browser-facing origin (must be HTTPS when `NODE_ENV=production`). |
| `NODE_ENV` | API | `development` | `development`, `test`, or `production`. |
| `HOST` | API / Vite proxy | `127.0.0.1` | API bind host (`0.0.0.0` in Docker Compose). |
| `PORT` | API / Vite proxy | `3000` | API port (`3019` during Playwright E2E). |
| `VITE_ENABLE_DISCOVERY` | Web build / dev | `false` | Set `true` to opt into the demo storefront and its static `public/catalog` assets. |
| `DISCOVERY_CATALOG_PATH` | API | Unset | Optional UTF-8 local JSON catalog path (use only permitted product data). |
| `LINK_IMPORT_SOURCES_PATH` | API | Unset | Optional operator-reviewed JSON allowlist for link metadata import. |
| `AFFILIATE_PROGRAMS_PATH` | API / operator CLI | Unset | Optional server-side JSON array of approved affiliate programs for pilot link tagging. |
| `VITE_RECEIPT_PILOT` | Web build / dev | `false` | Set `true` to enable the existing-receipt browser panel. |
| `RECEIPT_OCR_TESSERACT_PATH` | API | Unset | Optional absolute path to Tesseract 5 executable with English language data (`TESSDATA_PREFIX` is also honored if set for Tesseract). |

Note: `.env.docker.example` omits `VITE_RECEIPT_PILOT` and `RECEIPT_OCR_TESSERACT_PATH`; `compose.yaml` passes `VITE_RECEIPT_PILOT` (defaulting to `false`) from `.env.docker`.

## Scripts, testing, and CI

| Command | Purpose |
|---|---|
| `npm run dev` | Run API (`dev:api`) and Vite web server (`dev:web`) together. |
| `npm run build` | Build web client (`vite build`) and compile server (`tsc -p tsconfig.server.json`). |
| `npm run lint` | Run ESLint including custom rules in `eslint-rules/`. |
| `npm run typecheck` | Run `tsc --noEmit`. |
| `npm test` | Run Vitest unit, ESLint rule, and PostgreSQL integration tests (requires migrated disposable `DATABASE_URL`). |
| `npm run test:integration` | Run migration generation and idempotent re-application checks (`scripts/verify_migrations.mjs`) against `DATABASE_URL`. |
| `npm run test:e2e` | Run Playwright E2E specs via `scripts/verify_checks.py` on ports `3019`/`5179`. Starts and cleans up a disposable Postgres 17 Docker container when `DATABASE_URL` is unset; requires migrated disposable DB when set. Run one spec with `npm run test:e2e -- e2e/checkout.e2e.ts`. Install Chromium once with `npx playwright install chromium`. |
| `npm run test:e2e:browser` | Run `playwright test` directly without the Python wrapper. |
| `npm run test:discovery-build` | Verify production web build excludes demo catalog assets (`scripts/verify_discovery_build.mjs`). |
| `npm run db:generate` | Generate a new Drizzle SQL migration from schema changes. |
| `npm run db:migrate` | Apply pending Drizzle migrations to `DATABASE_URL`. |
| `npm run catalog:seed` | Seed the optional synthetic catalog (`scripts/seed_synthetic_catalog.ts`). |
| `npm run recurring:generate` | Run monthly recurring expense generation (`scripts/run_recurring_generation.ts`). |

**Concise verification and CI scripts:**
- `python scripts/verify_checks.py --steps lint typecheck test build workflow unittest` prints one `[PASS]` line per passing step and full output on failure.
- `python scripts/route_review.py --paths <files>` (or `--diff-range BASE..HEAD`) classifies change risk (`Level 1`–`3`) and required review skills.
- `python scripts/verify_workflow.py` and `python -m unittest discover -s scripts -p "test_*.py"` verify workflow skills, routing, and script logic.
- `python scripts/merge_reviewed.py` gates PR merges on CI checks and recorded independent review approval.

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm audit --audit-level=moderate`, `lint`, `typecheck`, `db:migrate`, `npm test`, `test:integration`, Playwright E2E (default discovery-enabled suite plus `e2e/launchpad.e2e.ts` with `VITE_ENABLE_DISCOVERY=false`), `build`, `test:discovery-build`, `scripts/verify_workflow.py`, and Python unit tests against PostgreSQL 17 on Node 22.

> **Dependency override note:** `package.json` includes a scoped npm override upgrading `@esbuild-kit/core-utils`'s `esbuild` dependency to `^0.25.0` (addressing `GHSA-67mh-4wv8-2f99`) until `drizzle-kit` updates its dependency.

### Custom ESLint rules

Project-specific ESLint rules enforcing verified safeguards from [docs/lessons.md](docs/lessons.md) live in [`eslint-rules/`](eslint-rules/) (`index.js`), are enabled in `eslint.config.js`, and have co-located `RuleTester` tests (`*.test.ts`) run by `npm test` (run alone with `npm test -- --run eslint-rules`).

| Rule | Safeguard / lesson | Prohibited pattern |
|---|---|---|
| `local/require-timestamptz` | Lesson #28 — auth/expiry instants must be stored as PostgreSQL `timestamptz`, or offsets are silently dropped and expiry shifts on a non-UTC host, accepting expired sessions. | A Drizzle `timestamp('col')` column declared without `{ withTimezone: true }` (no options object, missing `withTimezone`, or `withTimezone: false`). Scoped to `src/server/db/schema.ts`. |
| `local/require-signup-ratelimit-guard` | Lesson #79 — a Playwright E2E spec that registers accounts must begin with the shared rate-limit guard, or the serialized single-IP suite trips Better Auth's three-sign-ups-per-IP-per-ten-seconds limit (HTTP 429) depending on run order. | A spec file that registers accounts (the `Create an account` sign-up button appears anywhere in the file, inline or via a module-scope helper) whose first `test(...)`/`test.beforeEach/beforeAll(...)` callback does not begin with `await new Promise(resolve => setTimeout(resolve, 11_000))`. Scoped to `e2e/**/*.e2e.ts`. |

## Documentation

| Document | Contents |
|---|---|
| [docs/PRD.md](docs/PRD.md) | Product requirements, acceptance criteria, lifecycle, validation, and roadmap. |
| [docs/workflow.md](docs/workflow.md) | Risk-aware review routing, canonical skills, PR evidence, and merge gate workflow. |
| [docs/lessons.md](docs/lessons.md) | Verified engineering lessons and safeguards. |
| [docs/metrics-baseline.md](docs/metrics-baseline.md) | Context-size proxy measurements for selective skill routing. |
| [docs/pilot-runbook.md](docs/pilot-runbook.md) | Roommate pilot rehearsal, launch prerequisites, and feedback collection. |
| [docs/discovery.md](docs/discovery.md) | Purchase launchpad, link import, source permissions, opt-in demo catalog, and build checks. |
| [docs/guest-identity.md](docs/guest-identity.md) | Scoped guest participant identity, sessions, invite/preview links, and security invariants. |
| [docs/guest-management.md](docs/guest-management.md) | Organizer guest management, revocation, removal, and recovery links. |
| [docs/guest-conversion.md](docs/guest-conversion.md) | Optional guest-to-account conversion and participation history. |
| [docs/private-group-invites.md](docs/private-group-invites.md) | Private group invite links, 6-digit joining codes, and organizer approval. |
| [docs/payout-methods.md](docs/payout-methods.md) | Buyer payout methods and immutable recipient snapshots. |
| [docs/payment-links.md](docs/payment-links.md) | External payment deep links and copy fallbacks. |
| [docs/reimbursement-tracking.md](docs/reimbursement-tracking.md) | External reimbursement reporting, confirmation, disputes, and refunds. |
| [docs/purchase-readiness.md](docs/purchase-readiness.md) | Purchase readiness checks, outstanding balances, and in-app notifications. |
| [docs/purchase-dashboard.md](docs/purchase-dashboard.md) | Group purchase dashboard grouping by action, lifecycle, and settlement status. |
| [docs/context-sidebar.md](docs/context-sidebar.md) | Responsive contextual right sidebar behavior across tabs. |
| [docs/privacy-and-data-retention.md](docs/privacy-and-data-retention.md) | Personal data export, account deletion tombstones, and retention rules. |
| [docs/visual-direction.md](docs/visual-direction.md) | Visual design direction and workspace layout conventions. |

## Development workflow

Developers and coding agents should start with [AGENTS.md](AGENTS.md) and [docs/workflow.md](docs/workflow.md). Changes are routed by risk (`Level 1`–`3`) via `scripts/route_review.py`, require an independent review of the exact candidate commit before PR creation, and are checked by GitHub Actions CI. Main branch protection enforces required CI checks; independent review provenance is procedural (GitHub's separate approving-review setting is currently disabled under owner authorization), and conditional agent merges run through `scripts/merge_reviewed.py`.

## Roadmap

**Implemented locally:**
1. Foundation: authentication, groups, invitations, friends, archiving, and safe deletion.
2. Purchase proposals, equal/custom splits, negotiation, join requests, and versioned approvals.
3. Purchase launchpad, link import, optional discovery catalog, and affiliate referral tagging.
4. Sandbox funding provider, append-only ledger, and settlement state machine.
5. Manual pilot checkout, external reimbursement tracking, payout/payment links, readiness, evidence, activity, history, stats, and pilot analytics.
6. Scoped guest identity, invite/preview links, guest actions, management, conversion, and private group invites.
7. Existing receipt expenses (opt-in UI), item claiming, split preview, unanimous confirmation, reported reimbursements, and optional local OCR.
8. Recurring cost agreements, monthly bill generation, and read-only group net balances.

**Remaining / next:**
- Email ownership verification and password recovery before any public pilot.
- Live roommate pilot validation (planned purchases and opt-in receipt pilot) and documented results.
- Consensual bilateral offset mutations (currently suggestions only).
- Regulated payment partners, bank-verified funding/purchase checks, rewards optimization, and authorized automated checkout only if pilot results justify them.

## Business model

Planned to test disclosed affiliate commissions from qualifying retailer referrals, with merchant partnerships and group-checkout APIs evaluated later. Affiliate eligibility, payment-provider approval, and unit economics remain unvalidated.
