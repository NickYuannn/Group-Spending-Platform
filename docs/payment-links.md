# External Payment Links & Copy Fallbacks (#103)

This document describes the pure payment link builder (`src/shared/paymentLinks.ts`) and UI panel (`src/client/PaymentLinksPanel.tsx`) used for external, user-initiated reimbursements during pilot checkout.

## Zero-cost and Non-verification Boundary

- **No live money movement or paid APIs:** Payment links are static client-side HTTPS URLs built from the immutable recipient snapshot attached to the proposal. No payment processor SDKs, bank links, webhooks, or paid verification APIs are used.
- **No automatic completion or reporting:** External anchors use `target="_blank" rel="noopener noreferrer"` and trigger zero API calls, state changes, or auto-reporting on click. Participants must return manually and submit **Report payment** so the recipient can confirm receipt.
- **Not bank-verified:** All external reimbursements remain unverified (`bankVerified: false`). Opening a link does **not** verify or complete payment.

## Verified Provider Formats & Caveats

All handles are re-validated through `normalizePayoutHandle` (`src/shared/payout.ts`) before any URL is constructed, and every generated URL is verified against `verifyAllowedPaymentUrl` (`protocol === 'https:'`, exact hostname allowlist, no userinfo, no explicit/non-default port, no fragment, no control characters, allowlisted query parameters only).

| Provider | Format | Prefill / Device Caveats |
| --- | --- | --- |
| **Venmo** | `https://venmo.com/<encodedHandle>?txn=pay&amount=<dollars>` (plus `&note=<encodedMemo>` when sanitized memo is non-empty) | Provider web and app prefill depends on device, browser, and Venmo client version. |
| **PayPal.Me** | `https://www.paypal.com/paypalme/<encodedHandle>/<dollars>USD` | Path-based format only (no unverified query params). App handoff and prefill depend on device and PayPal client. |
| **Cash App** | `https://cash.app/$<encodedHandle>/<dollars>` | Web/app handoff and amount prefill depend on device and Cash App client version. |
| **PayPal Pool** | Exact user-provided `https://(www.)paypal.com/pools/<segment...>` (no query params appended) | Explicitly labeled **"User-provided link"**. Amount cannot be prefilled; copy-amount fallback is always shown. |
| **Zelle** | **No payment URL** (`href: null`, `copyOnly: true`) | Copy-only fallback with recipient handle, exact USD amount, and manual banking-app instructions. |

## Integer-Cent Math & Memo Sanitization

- Amounts are derived strictly from nonnegative safe integer `amountCents` in `USD` using pure string slicing (`formatCentsDecimal`) — **never floating-point division**.
- `amountCents <= 0` returns a disabled, no-`href` result (`reason: 'non_positive_amount'`).
- Memos are sanitized (`sanitizePaymentMemo`) by stripping control characters, HTML tags/angle brackets (including `<script>` / `<style>` blocks), URLs/unsafe schemes, invite/session tokens (`#guest=`, `#group-guest=`, `#invite=`, `*token=`, `octo_*`), emails, phone numbers, long numeric runs, and quotes, then truncating cleanly to `<= 80` characters. When empty, Venmo omits the `note` query parameter and the copy-details fallback uses `"Group purchase share"`.

## Eligibility Gate

`canShowPaymentLinks` permits active links **only** when all of the following hold:

- Immutable recipient snapshot exists with at least one method (`hasRecipientSnapshot: true`).
- View is not stale (`!isStaleVersion`) and link/session is not revoked (`!isRevoked`).
- Proposal status is `PURCHASE_REPORTED` or `EXTERNAL_SETTLEMENT_REPORTED` (hidden for `DRAFT`, `NEGOTIATING`, `APPROVED`, `AWAITING_FUNDING`, `READY_FOR_CHECKOUT`, `CHECKOUT_OPENED`, `PURCHASE_RECORDED`, `SETTLED`, `CANCELLED`, `EXPIRED`).
- Server-derived `outstandingCents` is a positive safe integer (`> 0`).
- Obligation status is neither `CONFIRMED` nor `REFUNDED`.

In `GuestActionControls`, active links additionally require `view.permissions.canReportExternal === true`.

## Copy Fallbacks & Mobile Layout

Every method renders tri-state copy buttons (**Copy recipient**, **Copy amount**, **Copy details**) with accessible names, `Copied!` confirmation, and `Copy failed — select manually` fallback revealing a selectable read-only `<input>` when clipboard access is unavailable or denied. All containers use `min-w-0 max-w-full flex-wrap break-words break-all` so long handles and pool URLs do not overflow horizontally at `390x844`.
