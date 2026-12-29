# Roommate pilot runbook

The local rehearsal uses four test accounts, a disposable PostgreSQL database, and fictional purchase and payment references. Issues [#19](https://github.com/NickYuannn/Group-Spending-Platform/issues/19) and [#20](https://github.com/NickYuannn/Group-Spending-Platform/issues/20) stay open until real groups can participate.

## Rehearse locally

1. Follow the [local setup](../README.md#getting-started) or [Docker development setup](../README.md#docker-development). For a manual walkthrough, open the app in four isolated browser profiles and create one test account in each. Use addresses under `example.test` and space out account creation if signup is rate-limited.
2. Have Alice create a group and issue a fresh invitation for each roommate. Enter a $100 microwave proposal with `https://merchant.example/microwave` as the product link. Let Bob counteroffer $15. Revise with Alice as buyer and shares of $30, $15, $30, and $25. Have everyone approve the revised version.
3. In pilot checkout, check the merchant destination and the unverified-funds label. Leave the sample link unopened. Report the $100 purchase with `M6-SAMPLE-ORDER`. Have Bob, Carol, and Dana each report their share with a distinct sample reference. Refresh Alice’s view and check that all three reports are marked unverified. On a separate proposal, enter a different final total and verify that reporting stops until the group approves the new version.
4. Create and approve a separate sandbox proposal. Simulate a failed contribution and retry it. Verify that only successful contributions unlock checkout. Record a simulated purchase and reimbursement. The duplicate-request integration test verifies that the settlement summary shows one receipt and that a second settlement with a different key is rejected. Use a separate proposal to rehearse cancellation and refunds.
5. Create a follow-up proposal after the pilot purchase. From a signed-in profile, open `/api/analytics/summary` on the same local origin. Check activation, proposal and approval counts, one reported pilot purchase, repeat use, and separate sandbox checkout and settlement counts. A fresh account outside the group should see none of the group’s events. The [analytics integration test](../src/server/analytics.integration.test.ts) checks the corresponding totals and denominators with deterministic fixtures.

## Release verification for #18

Verified on Windows with a disposable PostgreSQL 17 container and local Chromium. Database migrations and `python scripts/verify_checks.py --steps lint typecheck test test:integration test:e2e build workflow unittest audit` passed with the standard browser configuration.

| Scenario | Evidence |
| --- | --- |
| Four-account pilot | The [coordination browser test](../e2e/coordination.e2e.ts) goes from separate signups and one-time invitations through counteroffer, unanimous approval, a sample purchase report, and three unverified reimbursements in shared history. |
| Version and price changes | The [proposal integration tests](../src/server/proposals.integration.test.ts) exercise stale versions and approval resets. The [checkout browser test](../e2e/checkout.e2e.ts) reopens a changed total for renewed approval before reporting the purchase. |
| Sandbox funding and settlement | The [funding browser test](../e2e/sandbox.e2e.ts) covers failed and pending contributions, retries, checkout gating and refunds. The [settlement integration tests](../src/server/settlement.integration.test.ts) verify concurrent duplicate requests and one recorded sandbox settlement. |
| Access and mode isolation | Checkout, settlement, and analytics integration tests verify access denial and pilot/sandbox boundaries. A source and dependency review found that funding uses the mock provider, merchant checkout uses an external link, and pilot payment records come from participant reports. |
| Analytics | The [analytics integration test](../src/server/analytics.integration.test.ts) checks activation through repeat use, deduplication, separate mode counts, and outsider visibility. |

Manual visual review of the successful checkout trace at 390 × 844 confirmed that pilot checkout displays the unverified-funds label beside the manual merchant flow, that a changed total prompts renewed approval, and that external reports are marked unverified. The sandbox screens label recorded purchases, funding history, and settlement controls as simulated. An additional four-account run with tracing enabled timed out during Chromium context creation. The trace was optional and the standard browser run passed.

## Before inviting real groups

| Area | Evidence to record |
| --- | --- |
| Hosting | Document the selected zero-cost host, build and start commands, PostgreSQL access, migrations, backups and restore, and rollback. Verify HTTPS, same-origin frontend and API routing, production auth configuration, and the health check on the intended host. |
| Secrets and accounts | Keep the database URL and auth secret server-side. Test production email ownership verification, password recovery, sign-out, and group isolation. Verify that logs omit secrets and unnecessary personal data. |
| Deletion and retention | Record the operator, deletion request and identity-verification process, data retained for shared history, and retention periods for records, logs, and backups. Verify deletion or de-identification against representative data, including append-only history. Publish the resulting policy before collecting participant data. |
| Consent and support | Explain what the pilot stores, why it is collected, who can see it, how to withdraw, and whom to contact. Ask participants to leave out card, banking, and unnecessary personal information from reference fields and feedback. |

## Participant briefing and feedback

> Use this app to agree on a purchase and split. In the sandbox, contributions, refunds, and reimbursements are simulated. In the shopping pilot, the designated buyer checks out on the merchant’s site. Any reimbursement happens outside the app. Purchase and reimbursement reports are self-reported, and the app does not verify or guarantee funds.

After a walkthrough or reported purchase, ask what the group used before, where anyone hesitated, how useful the offer and split were, whether everyone understood who would pay, and whether they would use the app for another purchase. Ask what they would need before considering prefunding. Record de-identified feedback and actual cohort dates and denominators. Sandbox activity and fictional purchase reports are rehearsal data. Use actual reported purchases and confirmed referral commissions for the pilot evaluation. See [PRD validation and economics](PRD.md#8-validation-and-success-criteria).
