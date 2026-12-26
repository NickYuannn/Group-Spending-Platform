import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { compareOfferToCriteria, formatBudgetFit } from '../shared/compare.js';
import { isDemoOffer, type CatalogBrowseResult, type Fee, type ManualOffer, type OfferSelection, type ProductOffer } from '../shared/discovery.js';
import { CatalogBrowser } from './CatalogBrowser.js';
import { formatDollars, formatFee, OfferSummary } from './OfferSummary.js';
import { createLatestOnly } from './latest.js';

export { describeOfferTotal, formatDollars, formatFee, OfferSummary } from './OfferSummary.js';

export type DiscoveryResponse = {
  status: 'ok' | 'unconfigured' | 'timeout' | 'rate_limited' | 'unavailable';
  offers: ProductOffer[];
  manualFallback: true;
  retryAfterSeconds?: number;
};

export function parseDollarCents(value: FormDataEntryValue | null, optional = false): number | null {
  const text = String(value ?? '').trim();
  if (!text && optional) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new Error('Enter a nonnegative dollar amount with at most two decimal places.');
  const [whole, fraction = ''] = text.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(amount) || amount > 2147483647) throw new Error('Amount is too large.');
  return amount;
}

export function buildManualOfferPayload(form: FormData): ManualOffer {
  const shippingStatus = form.get('manualShippingStatus') === 'known' ? 'known' : 'unknown';
  const taxStatus = form.get('manualTaxStatus') === 'known' ? 'known' : 'unknown';
  const priceCents = parseDollarCents(form.get('manualPrice'));
  if (priceCents === null) throw new Error('Enter an item price.');
  const shipping: Fee = shippingStatus === 'known'
    ? { status: 'known', cents: parseDollarCents(form.get('manualShippingCents'))! }
    : { status: 'unknown' };
  const tax: Fee = taxStatus === 'known'
    ? { status: 'known', cents: parseDollarCents(form.get('manualTaxCents'))! }
    : { status: 'unknown' };
  return {
    title: String(form.get('manualTitle') ?? '').trim(),
    merchant: String(form.get('manualMerchant') ?? '').trim(),
    url: String(form.get('manualUrl') ?? '').trim(),
    priceCents,
    currency: 'USD',
    shipping,
    tax,
  };
}

export function statusMessage(result: DiscoveryResponse): string | null {
  switch (result.status) {
    case 'ok':
      return result.offers.length === 0 ? 'No catalog matches found for this search. Try different keywords or enter an offer manually below.' : null;
    case 'unconfigured':
      return 'No product catalog is connected yet. Enter an offer manually below.';
    case 'timeout':
      return 'Search timed out. Try again or enter an offer manually below.';
    case 'rate_limited':
      return `Search is rate limited. Wait about ${result.retryAfterSeconds ?? 60} seconds before retrying, or enter an offer manually below.`;
    case 'unavailable':
      return 'Search is temporarily unavailable. Enter an offer manually below.';
  }
}

export type SelectedOfferDraft = { selection: OfferSelection; preview: ProductOffer };

export function DiscoveryPanel({
  heading,
  headingLevel = 3,
  browseCatalog = false,
  actionLabel = 'Use this offer',
  onSelectOffer,
  defaultManualOpen = false,
  initialManual,
  onDemoCatalog,
  onSelectionChange,
  onOfferViewed,
  clearSelectionNonce = 0,
}: {
  heading?: string;
  headingLevel?: 2 | 3;
  browseCatalog?: boolean;
  actionLabel?: string;
  onSelectOffer: (chosen: SelectedOfferDraft) => void;
  defaultManualOpen?: boolean;
  initialManual?: ManualOffer | null;
  onDemoCatalog?: (configured: boolean) => void;
  onSelectionChange?: (chosen: SelectedOfferDraft | null) => void;
  onOfferViewed?: (chosen: SelectedOfferDraft) => void;
  clearSelectionNonce?: number;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<DiscoveryResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [manualOpen, setManualOpen] = useState(defaultManualOpen || !!initialManual);
  const [manualBusy, setManualBusy] = useState(false);
  const [shippingStatus, setShippingStatus] = useState<'unknown' | 'known'>(initialManual?.shipping.status ?? 'unknown');
  const [taxStatus, setTaxStatus] = useState<'unknown' | 'known'>(initialManual?.tax.status ?? 'unknown');
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareBudget, setCompareBudget] = useState('');
  const [compareRequirements, setCompareRequirements] = useState('');
  const [error, setError] = useState('');
  const searchInputId = useId();
  const latest = useRef(createLatestOnly());
  const latestCatalogProduct = useRef(createLatestOnly());
  const searchGen = useRef(0);

  useEffect(() => {
    if (clearSelectionNonce > 0) latestCatalogProduct.current.invalidate();
  }, [clearSelectionNonce]);

  function reportOffer(chosen: SelectedOfferDraft) {
    onSelectionChange?.(chosen);
    onOfferViewed?.(chosen);
  }

  function handleCatalogClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (!onSelectionChange && !onOfferViewed) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target) return;
    if (target.closest('.catalog-back')) {
      latestCatalogProduct.current.invalidate();
      onSelectionChange?.(null);
      return;
    }
    const titleButton = target.closest<HTMLButtonElement>('.catalog-product-title');
    if (!titleButton) return;
    const title = titleButton.textContent?.trim();
    if (!title) return;
    latestCatalogProduct.current(async () => {
      const response = await fetch(`/api/discovery/catalog?q=${encodeURIComponent(title)}&sort=price-low&page=1`);
      if (!response.ok) return null;
      const body = await response.json() as { catalog: CatalogBrowseResult | null };
      if (!body.catalog) return null;
      const match = body.catalog.products.find(entry => entry.title === title) ?? body.catalog.products[0];
      if (!match || match.offers.length === 0) return null;
      const lowest = match.offers.find(item => item.priceCents === match.fromPriceCents) ?? match.offers[0];
      return { selection: { source: 'catalog', offerId: lowest.id }, preview: lowest } satisfies SelectedOfferDraft;
    }).then(chosen => {
      if (chosen) reportOffer(chosen);
    }).catch(() => {});
  }

  function toggleCompare(offerId: string) {
    setCompareIds(ids => ids.includes(offerId) ? ids.filter(id => id !== offerId) : ids.length >= 4 ? ids : [...ids, offerId]);
    const offer = result?.offers.find(entry => entry.id === offerId);
    if (offer) reportOffer({ selection: { source: 'catalog', offerId: offer.id }, preview: offer });
  }

  async function search(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) { setError('Enter a search query.'); return; }
    const gen = ++searchGen.current;
    setSearching(true); setError('');
    try {
      const data = await latest.current(async () => {
        const response = await fetch(`/api/discovery?q=${encodeURIComponent(trimmed)}`);
        if (!response.ok) throw new Error(response.status === 400 ? 'Enter a search query of 1–200 characters.' : 'Could not search offers. Try again or enter one manually.');
        return await response.json() as DiscoveryResponse;
      });
      if (!data) return;
      setResult(data);
      setCompareIds([]);
      if (!browseCatalog && (data.status !== 'ok' || data.offers.length === 0)) setManualOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not search offers.');
      if (!browseCatalog) setManualOpen(true);
    } finally {
      if (searchGen.current === gen) setSearching(false);
    }
  }

  async function submitManual(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    setManualBusy(true); setError('');
    try {
      const payload = buildManualOfferPayload(new FormData(formElement));
      const response = await fetch('/api/discovery/manual', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error('Check your title, merchant, HTTPS URL, price, and known fees.');
      const data = await response.json() as { offer: ProductOffer };
      onSelectOffer({ selection: { source: 'manual', offer: payload }, preview: data.offer });
      formElement.reset();
      setShippingStatus('unknown');
      setTaxStatus('unknown');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the manual offer.');
    } finally {
      setManualBusy(false);
    }
  }

  const notice = result ? statusMessage(result) : null;
  const comparedOffers = result ? result.offers.filter(offer => compareIds.includes(offer.id)) : [];
  let parsedCompareBudget: number | null = null;
  let compareBudgetInvalid = false;
  if (compareBudget.trim()) {
    try { parsedCompareBudget = parseDollarCents(compareBudget); }
    catch { compareBudgetInvalid = true; }
  }

  const searchResults = <>
    <form className="discovery-search-form flex flex-wrap gap-2" onSubmit={search}>
      <label className="sr-only" htmlFor={searchInputId}>Search products</label>
      <input
        id={searchInputId}
        className="min-w-0 flex-1 rounded border p-2"
        value={query}
        onChange={event => setQuery(event.target.value)}
        placeholder="Search catalog (e.g. microwave, toaster)"
        maxLength={200}
      />
      <button type="submit" className="ink-button" disabled={searching}>
        {searching ? 'Searching…' : 'Search'}
      </button>
    </form>

    {notice && <p className="status-banner" role="status">{notice}</p>}

    {result && result.offers.length > 0 && (
      <ul className="offer-list space-y-3">
        {result.offers.map(offer => (
          <li
            key={offer.id}
            className="offer-list-item"
            onClick={() => reportOffer({ selection: { source: 'catalog', offerId: offer.id }, preview: offer })}
          >
            <OfferSummary offer={offer} />
            <div className="offer-actions row-actions">
              <button
                type="button"
                className={browseCatalog ? 'catalog-primary-button' : 'ink-button-small'}
                onClick={() => onSelectOffer({ selection: { source: 'catalog', offerId: offer.id }, preview: offer })}
              >
                {actionLabel}
              </button>
              {result.offers.length >= 2 && (
                <button
                  type="button"
                  className={compareIds.includes(offer.id) ? 'ghost-button ghost-button-active' : 'ghost-button'}
                  aria-pressed={compareIds.includes(offer.id)}
                  disabled={!compareIds.includes(offer.id) && compareIds.length >= 4}
                  onClick={() => toggleCompare(offer.id)}
                >
                  {compareIds.includes(offer.id) ? 'In compare' : 'Compare'}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    )}

    {comparedOffers.length >= 2 && (
      <section className="compare-panel space-y-4" aria-labelledby={`${searchInputId}-compare-heading`}>
        <div className="discovery-header">
          <h4 id={`${searchInputId}-compare-heading`} className="discovery-heading">Side-by-side comparison ({comparedOffers.length})</h4>
          <button type="button" className="text-button" onClick={() => setCompareIds([])}>Clear comparison</button>
        </div>
        <p className="prompt-muted">Deterministic budget and keyword check only — no AI, not verified specs, and cannot approve spending.{compareIds.length >= 4 ? ' Maximum of 4 offers selected.' : ''}</p>
        <div className="fee-row">
          <label className="block">
            Comparison budget ($)
            <input inputMode="decimal" value={compareBudget} onChange={event => setCompareBudget(event.target.value)} placeholder="105.00" />
          </label>
          <label className="block">
            Requirements keywords
            <input value={compareRequirements} onChange={event => setCompareRequirements(event.target.value)} placeholder="compact stainless 0.7" maxLength={200} />
          </label>
        </div>
        {compareBudgetInvalid && <p className="error-text" role="alert">Enter a nonnegative dollar budget with at most two decimal places.</p>}
        <div className="compare-grid">
          {comparedOffers.map(offer => {
            const cmp = compareOfferToCriteria(offer, compareBudgetInvalid ? null : parsedCompareBudget, compareRequirements);
            return <div key={offer.id} className="compare-column space-y-2">
              <p className="offer-title">{offer.title}</p>
              <p className="offer-meta">{offer.merchant}</p>
              <p className="offer-price">{isDemoOffer(offer) && 'Demo price '}${formatDollars(offer.priceCents)}</p>
              <p className="offer-meta">{formatFee('Shipping', offer.shipping)} · {formatFee('Tax', offer.tax)}</p>
              <p className="compare-fit">{formatBudgetFit(cmp.budgetFit)}</p>
              <p className={cmp.freshness.stale ? 'offer-provenance' : 'offer-meta'}>{cmp.freshness.label}</p>
              {(cmp.requirements.matched.length > 0 || cmp.requirements.unmatched.length > 0) && (
                <p className="offer-meta">
                  Keyword match: {cmp.requirements.matched.length > 0 ? cmp.requirements.matched.join(', ') : 'none'}
                  {cmp.requirements.unmatched.length > 0 ? ` · Not in title/merchant: ${cmp.requirements.unmatched.join(', ')}` : ''}
                </p>
              )}
              <button
                type="button"
                className={browseCatalog ? 'catalog-primary-button' : 'ink-button-small'}
                onClick={() => onSelectOffer({ selection: { source: 'catalog', offerId: offer.id }, preview: offer })}
              >
                {actionLabel}
              </button>
            </div>;
          })}
        </div>
      </section>
    )}

    {result?.offers.some(offer => !isDemoOffer(offer)) && (
      <p className="prompt-muted">Recheck price, availability, shipping, and tax with the merchant before approving.</p>
    )}

  </>;

  return <div className={`discovery-panel${browseCatalog ? ' discovery-panel-catalog' : ''}`}>
    <div className="discovery-toolbar">
      {heading && (headingLevel === 2 ? <h2 className="editorial-heading">{heading}</h2> : <h3 className="discovery-heading">{heading}</h3>)}
      {browseCatalog ? (
        <div className="discovery-mode-switch" role="group" aria-label="Offer source">
          <button type="button" aria-pressed={!manualOpen} className={!manualOpen ? 'mode-tab is-active' : 'mode-tab'} onClick={() => setManualOpen(false)}>Browse products</button>
          <button type="button" aria-pressed={manualOpen} className={manualOpen ? 'mode-tab is-active' : 'mode-tab'} onClick={() => { setManualOpen(true); latestCatalogProduct.current.invalidate(); onSelectionChange?.(null); }}>Add manually</button>
        </div>
      ) : (
        <button type="button" className="text-button" onClick={() => setManualOpen(open => !open)}>
          {manualOpen ? 'Hide manual entry' : 'Enter offer manually'}
        </button>
      )}
    </div>

    {browseCatalog && !manualOpen ? (
      <div onClickCapture={handleCatalogClickCapture}>
        <CatalogBrowser fallback={searchResults} onSelectOffer={onSelectOffer} onDemoCatalog={onDemoCatalog}
          actionLabel={actionLabel} />
      </div>
    ) : !browseCatalog ? searchResults : null}

    {manualOpen && (
      <form className="manual-offer-form" onSubmit={submitManual}>
        <h3 className="discovery-heading">{browseCatalog ? 'Add an offer' : 'Enter an offer manually (unverified estimate)'}</h3>
        <p className="prompt-muted">Add a price and retailer link. We can’t verify this estimate.</p>
        <label className="block">Title<input name="manualTitle" required maxLength={200} defaultValue={initialManual?.title ?? ''} placeholder="Compact microwave" /></label>
        <label className="block">Merchant<input name="manualMerchant" required maxLength={100} defaultValue={initialManual?.merchant ?? ''} placeholder="Store name" /></label>
        <label className="block">HTTPS product URL<input name="manualUrl" type="url" required maxLength={2048} defaultValue={initialManual?.url ?? ''} placeholder="https://merchant.example/item" /></label>
        <label className="block">Item price ($)<input name="manualPrice" inputMode="decimal" required defaultValue={formatDollars(initialManual?.priceCents)} placeholder="99.99" /></label>
        <div className="fee-row">
          <label className="block">
            Shipping
            <select name="manualShippingStatus" value={shippingStatus} onChange={event => setShippingStatus(event.target.value as 'unknown' | 'known')}>
              <option value="unknown">Unknown</option>
              <option value="known">Known amount</option>
            </select>
          </label>
          {shippingStatus === 'known' && (
            <label className="block">Shipping ($)<input name="manualShippingCents" inputMode="decimal" required defaultValue={initialManual?.shipping.status === 'known' ? formatDollars(initialManual.shipping.cents) : ''} placeholder="0.00" /></label>
          )}
        </div>
        <div className="fee-row">
          <label className="block">
            Tax
            <select name="manualTaxStatus" value={taxStatus} onChange={event => setTaxStatus(event.target.value as 'unknown' | 'known')}>
              <option value="unknown">Unknown</option>
              <option value="known">Known amount</option>
            </select>
          </label>
          {taxStatus === 'known' && (
            <label className="block">Tax ($)<input name="manualTaxCents" inputMode="decimal" required defaultValue={initialManual?.tax.status === 'known' ? formatDollars(initialManual.tax.cents) : ''} placeholder="0.00" /></label>
          )}
        </div>
        <button type="submit" className={browseCatalog ? 'catalog-primary-button' : 'ink-button'} disabled={manualBusy}>
          {manualBusy ? 'Checking…' : actionLabel}
        </button>
      </form>
    )}

    {error && <p className="text-red-700" role="alert">{error}</p>}
  </div>;
}
