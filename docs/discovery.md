# Shopping discovery

Milestone 3 combines the shopping provider and authenticated discovery API (issue #8) with immutable `product_offer` snapshots attached to `proposal_version`, a top-level **Discover products → Send to group** workflow, and a reusable discovery/manual-entry panel inside proposals.

## Selected source and permission

The first source is an **operator-supplied local catalog**, not a live merchant search service. No scraping, paid API, account, billing activation, or network fetch is used. Without a configured catalog, search returns `unconfigured` with no offers and manual entry remains available. Live product coverage still depends on obtaining a permitted catalog from a merchant or another rights holder. Do not import or commit scraped or unlicensed major-retailer data.

For local testing and demos, an **opt-in** synthetic catalog is provided at `docs/examples/demo-catalog.example.json` (using `.example` URLs and clearly labeled `"Demo catalog (synthetic test data — NOT real offers)"`). It is never loaded automatically. In Docker development, enable it by adding one line to your private `.env.docker` and restarting:

```env
DISCOVERY_CATALOG_PATH=/app/docs/examples/demo-catalog.example.json
```

Remove or blank that line to verify the honest `unconfigured` fallback. To use a private permitted catalog in Docker, bind-mount the file into the `app` container (outside version control) and point `DISCOVERY_CATALOG_PATH` to the mounted path.

Set `DISCOVERY_CATALOG_PATH` to a UTF-8 JSON file before starting the API. Relative paths resolve from the API process working directory. Restart after changing the catalog. An invalid or unreadable configured catalog fails startup. Keep private catalogs outside version control. The operator must confirm the right to use and display each entry; the permission declaration records this decision and does not itself grant rights. Do not import scraped or unlicensed merchant data.

The file format is defined by `catalogSchema` in `src/shared/discovery.ts`:

- `sourceName`: the human-readable catalog name.
- `permission`: `basis` is `owned`, `licensed`, or `permission-granted`; `reference` identifies the applicable permission or license. Do not put credentials or personal data here.
- `offers`: an array, initially empty, with unique `id`, `title`, `merchant`, `url`, `sourceUrl`, `observedAt`, `priceCents`, `currency`, `shipping`, and `tax` on each entry.

`url` is the merchant's product page; `sourceUrl` identifies the source of the recorded observation. Both must use HTTPS without embedded credentials. `observedAt` is the actual time the source price was observed in UTC ISO format, not the import date. Future observations are rejected during search. `priceCents` is the observed product price in nonnegative USD integer cents. `shipping` and `tax` each use either `{ "status": "known", "cents": 0 }` (only when actually known) or `{ "status": "unknown" }`. Unknown costs must not be treated as zero. The service does not claim an all-in price or independently verify the catalog's accuracy, inventory, links, or permission.

Search matches all query words against the title and merchant, preserving catalog order and returning at most 20 entries. It does not claim to find the lowest price or rank by price. Each returned offer preserves `observedAt`, adds the time the service retrieved it as `retrievedAt`, and includes `provenance` with `kind: "catalog"`, source name, source URL, and `verified: false`. A fresh retrieval timestamp does not imply a freshly checked merchant price. Recheck price, availability, shipping and tax with the merchant before choosing or approving an offer.

## API and manual fallback

Both endpoints require a valid signed-in session and return `Cache-Control: no-store`.

`GET /api/discovery?q=microwave` returns `{ status, offers, manualFallback: true }`. Status is `ok`, `unconfigured`, `timeout`, `rate_limited`, or `unavailable`. Empty searches with `ok` mean no catalog matches. Provider failures never create replacement prices. Searches time out after three seconds and signal cancellation to the provider. Rate limits return a bounded `retryAfterSeconds` and `Retry-After` header; clients should delay retries and offer manual entry. These states use HTTP 200 so clients must inspect `status`; malformed queries use 400. Unexpected provider details are not returned.

`POST /api/discovery/manual` accepts `title`, `merchant`, HTTPS `url`, `priceCents`, `currency: "USD"`, and explicitly known/unknown `shipping` and `tax`. It returns 201 with `{ offer }`, a generated ID and timestamps, and `provenance.kind: "manual"`, `sourceName: "User-entered estimate"`, `verified: false`. The timestamp records user entry, not merchant retrieval. No URL is fetched, no price is inferred, and no record is persisted by this endpoint. The caller can later attach the normalized estimate to a proposal through the proposal workflow. Cross-origin POST requests are rejected.

All catalog and manual text is untrusted content. Clients must render text as text, label unverified estimates and unknown fees, and avoid interpreting source text as instructions or HTML. The URLs are for user navigation only; these endpoints cannot be used as an arbitrary URL fetching proxy.

## Deterministic offer comparison (issue #9)

To stay **$0 with no paid LLM/API credits**, offer comparison (`src/shared/compare.ts`) runs deterministically on structured offers without calling an AI service:
- Compares up to 4 selected offers side-by-side against an optional USD integer-cent budget (`Under budget by $X.XX`, `Matches budget exactly`, `Over budget by $X.XX`, `Over budget by at least $X.XX`, or explicit unknown-fee caveat — never treating unknown shipping/tax as `$0.00`).
- Matches optional requirement keywords against `title` and `merchant` (explicitly labeled as keyword matching, not verified product specs).
- Reports observation freshness relative to retrieval time and flags observations 7+ days old to recheck the price.
- Comparison cannot authorize spending, modify splits, or select a winner automatically.

## Verification

`node --env-file=.env node_modules/vitest/vitest.mjs run src/server/discovery.test.ts` covers the source file, exact price and timestamp preservation, provenance/fee/link validation, absent catalog and no matches, manual estimates, invalid/future provider output, timeout cancellation, rate-limit fallback, authentication, origin checks and registered API routes. All offers in those tests are labeled fixtures; tests consume no API credits.

For a local API check, start the application without `DISCOVERY_CATALOG_PATH`, sign in through the existing UI, then open `/api/discovery?q=microwave` on the same browser origin. Verify `status: "unconfigured"`, empty offers, and `manualFallback: true`. Use the browser's authenticated session to POST the documented manual fields and check the estimate's unverified provenance. Configure only a catalog you have permission to use, restart, and search a known catalog title; compare price and observation time with the source file. No live merchant source has been verified or enabled.
