# Shopping discovery

Discover opens the purchase launchpad by default. The optional catalog uses the authenticated shopping provider from issue #8 and the same immutable `product_offer` snapshots as other proposals.

## Selected source and permission

The first source is an **operator-supplied local catalog**, not a live merchant search service. No scraping, paid API, account, billing activation, or network fetch is used. Without a configured catalog, search returns `unconfigured` with no offers and manual entry remains available. Live product coverage still depends on obtaining a permitted catalog from a merchant or another rights holder. Do not import or commit scraped or unlicensed major-retailer data.

For local testing and demos, an **opt-in** synthetic catalog is provided at `docs/examples/demo-catalog.example.json` using fictional `.example` URLs. In Docker development, enable it in your private `.env.docker` and restart the app:

```env
DISCOVERY_CATALOG_PATH=/app/docs/examples/demo-catalog.example.json
VITE_ENABLE_DISCOVERY=true
```

Remove or blank that line to verify the honest `unconfigured` fallback. To use a private permitted catalog in Docker, bind-mount the file into the `app` container (outside version control) and point `DISCOVERY_CATALOG_PATH` to the mounted path.

### Deterministic synthetic catalog seed

The catalog is operator-loaded JSON, not a shared product database; `product_offer` stores proposal history and is not an inventory table. Generate the local demonstration catalog with:

```sh
npm run catalog:seed -- --target development
```

The command requires an explicit `development` or `test` target and refuses to run when `NODE_ENV=production`. It writes only `public/catalog/synthetic/catalog.json` and its 300 original local SVG placeholders. A manifest records generated-file hashes; repeated runs reproduce the same data and refuse to replace edited, missing, or unrelated files. This command does not connect to or modify a database.

Set `VITE_ENABLE_DISCOVERY=true` for the web app and `DISCOVERY_CATALOG_PATH=public/catalog/synthetic/catalog.json` for the API (or `/app/public/catalog/synthetic/catalog.json` in Docker). The generated catalog contains 50 fictional products in each of six categories and two to four fictional `.example` retailer offers per product. The seed supplies illustrative USD prices, fees, availability, and a fixed observation timestamp. It generates original local SVG placeholders.

Open **Discover** after restarting the API. You can browse without a search, narrow by category or simulated availability, and sort by name or lowest matching item price. Open a product to compare the simulated offers, including shipping and any known tax. **Send to group** starts a proposal with the selected demo offer. Demo offers use reserved merchant domains, have no merchant links in the app, and can be used with the existing sandbox workflow. Without the generated catalog, Discover keeps the standard offer search and manual entry.

The seed is opt-in and does not load automatically. To reset it, remove only `public/catalog/synthetic` and run the command again. If a generated file was edited, the command stops rather than overwriting that edit; move or remove that generated directory before recreating it.

Set `DISCOVERY_CATALOG_PATH` to a UTF-8 JSON file before starting the API. Relative paths resolve from the API process working directory. Restart after changing the catalog. An invalid or unreadable configured catalog fails startup. Keep private catalogs outside version control. The operator must confirm the right to use and display each entry; the permission declaration records this decision and does not itself grant rights. Do not import scraped or unlicensed merchant data.

The file format is defined by `catalogSchema` in `src/shared/discovery.ts`:

- `sourceName`: the human-readable catalog name.
- `permission`: `basis` is `owned`, `licensed`, or `permission-granted`; `reference` identifies the applicable permission or license. Do not put credentials or personal data here.
- `offers`: an array, initially empty, with unique `id`, `title`, `merchant`, `url`, `sourceUrl`, `observedAt`, `priceCents`, `currency`, `shipping`, and `tax` on each entry.

Synthetic catalog entries may also include a fictional product description, category, specifications, local placeholder image path, list price, explicit discount percentage, and simulated availability. Discounts are validated against list and offer prices. These fields remain catalog metadata; proposal offer snapshots persist only the existing validated price, retailer, link, shipping, and tax fields.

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
## Purchase launchpad and link import

Discover opens the group proposal editor. **Import a link** focuses the product or booking link field. **Add purchase** opens the same editor for manual entry. Category shortcuts prefill the editable requirements field. The group, participants, split preview, and approval flow use the existing proposal workflow.

Paste a public HTTPS link and choose **Import**. Pasting a complete, supported HTTPS product or booking link also auto-initiates a single import after a short debounce, so you do not have to click **Import** yourself; typing a link character by character never triggers an automatic import, and a link that still carries query parameters (for example a variant selector) waits for an explicit **Import**. The explicit **Import** button remains available as a retry. Automatic import runs once per pasted link: re-pasting the same link does not re-fetch it, a newer pasted or edited link supersedes an earlier in-flight import, and a slow or stale response never overwrites fields you have edited or a link you have since changed. If the source is unavailable, enter the title, cost and other terms yourself. Imported item prices are unverified USD observations. Check fees and enter an all-in estimate for the split. For bookings, enter the full cost for your dates and guest count and confirm it includes fees and taxes. Confirm the current total again when editing a saved booking or reopening checkout for a changed booking price. Imported estimates with a price retain the observation time and source URL in the saved snapshot.

Automatic retrieval is disabled until an operator sets `LINK_IMPORT_SOURCES_PATH` to a UTF-8 JSON file and restarts the API. Before adding a source, verify that its terms, robots rules and reuse permission allow the configured path, and record that permission in `permissionReference`. There are no preapproved live sources. Use a separate entry for each approved product or booking path prefix. An example shape using a reserved hostname follows.

### Supported sources and live-source status (issue #169)

The auto-on-paste autofill flow is fully implemented and tested against **local fixtures and mocked network responses** (`src/client/ProposalForm.test.ts`, `e2e/launchpad.e2e.ts`, `src/server/linkImport.test.ts`, `src/server/discovery.test.ts`, `src/server/proposals.integration.test.ts`). These exercise supported `.example` product and booking hosts end to end without any paid service, account, or outbound request in CI.

**No real live merchant or booking source is enabled or signed off.** Enabling one requires a human to confirm, for each exact host and path prefix, that the site's terms, robots rules, and metadata-reuse permission allow the configured path, and to record that permission in `permissionReference`. Under the repository's zero-cost rule, agents must not activate paid services, enable billing, consume paid API credits, or fabricate permission for a source. Obtaining real-source sign-off therefore stays **BLOCKED pending a human decision**; until then only operator-configured, permission-verified sources (including local `.example` fixtures) are supported, and every other link falls back to manual entry.

Images are never auto-retrieved: the importer omits all remote image URLs rather than fetching or embedding them, so no reviewed image policy currently permits an imported image. This preserves the #134 control against arbitrary server-side image retrieval.

```json
[
  {
    "host": "shop.example",
    "pathPrefix": "/products/",
    "kind": "product",
    "merchant": "Example merchant",
    "permissionReference": "Reference to the permission for this exact path and metadata reuse"
  }
]
```

Only the exact configured host and path prefix are fetched. The longest matching prefix determines the source for nested paths. Links with remaining query parameters stay usable for manual entry. The importer strips fragments and common tracking parameters, rejects redirects, accepts bounded HTML responses within four seconds, and sends no session credentials. It reads Product/Offer JSON-LD, Open Graph metadata, and the document title. Conflicting or variant prices, non-USD prices, and booking rates require manual entry. Remote images and unavailable fee amounts are omitted. Keep private booking account and recovery URLs out of proposals.

For a hosted release, build with `npm run build` and deploy the generated web assets with the API set to the matching app origin. Keep `VITE_ENABLE_DISCOVERY` off for the ordinary release. Run `npm run test:discovery-build` to build both modes, verify the demo catalog and images appear only in the opt-in artifact, and print the measured sizes.
