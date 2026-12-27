import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { catalogProductSchema, type CatalogBrowseQuery, type CatalogBrowseResult } from '../shared/discovery.js';
import { formatDollars, formatFee, OfferSummary } from './OfferSummary.js';
import type { SelectedOfferDraft } from './DiscoveryPanel.js';

const categoryLabels: Record<NonNullable<CatalogBrowseQuery['category']>, string> = {
  electronics: 'Electronics',
  'kitchen-appliances': 'Kitchen appliances',
  furniture: 'Furniture',
  'household-essentials': 'Household essentials',
  gaming: 'Gaming',
  'outdoor-equipment': 'Outdoor equipment',
};

export function CatalogBrowser({ fallback, actionLabel, onSelectOffer, onDemoCatalog, onViewOffer }: {
  fallback: ReactNode;
  actionLabel: string;
  onSelectOffer: (offer: SelectedOfferDraft) => void;
  onDemoCatalog?: (configured: boolean) => void;
  onViewOffer?: (offer: SelectedOfferDraft | null) => void;
}) {
  const filterId = useId();
  const focusTitle = useCallback((node: HTMLHeadingElement | null) => node?.focus(), []);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<CatalogBrowseQuery>({ q: '', sort: 'name', page: 1 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [response, setResponse] = useState<{ key: string; data?: CatalogBrowseResult | null }>();
  const params = new URLSearchParams({ q: filters.q, sort: filters.sort, page: String(filters.page) });
  if (filters.category) params.set('category', filters.category);
  if (filters.availability) params.set('availability', filters.availability);
  const url = '/api/discovery/catalog?' + params.toString();
  const key = url + '#' + retry;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const result = await fetch(url, { signal: controller.signal });
        if (!result.ok) throw new Error('Could not load catalog');
        const { catalog: data } = await result.json() as { catalog: CatalogBrowseResult | null };
        if (!controller.signal.aborted) {
          setResponse({ key, data });
          onDemoCatalog?.(data !== null);
        }
      } catch {
        if (!controller.signal.aborted) setResponse({ key });
      }
    }
    void load();
    return () => controller.abort();
  }, [key, onDemoCatalog, url]);

  function clearSelection() {
    setSelectedId(null);
    onViewOffer?.(null);
  }

  function changeFilters(change: Partial<CatalogBrowseQuery>) {
    clearSelection();
    setFilters(current => ({ ...current, page: 1, ...change }));
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    changeFilters({ q: query.trim() });
  }

  const loaded = response?.key === key;
  const data = loaded ? response.data : undefined;
  if (data === null) return <section aria-label="Product catalog" className="catalog-browser">
    {fallback}
  </section>;
  const selected = data?.products.find(entry => entry.product.id === selectedId);

  return <section aria-label="Product catalog" className="catalog-browser">
    {selected ? <>
      <button type="button" className="text-button catalog-back" onClick={clearSelection}>← Back to catalog</button>
      <div className="catalog-detail">
        <img src={selected.product.imagePath} alt="" width={320} height={240} />
        <div>
          <p className="offer-meta">{categoryLabels[selected.product.category]} · {selected.product.brand}</p>
          <h3 className="purchase-heading" tabIndex={-1} ref={focusTitle}>{selected.title}</h3>
          <p>{selected.product.description}</p>
          <dl className="catalog-specs">
            {Object.entries(selected.product.specifications).map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        </div>
      </div>
      <section aria-label="Available offers" className="catalog-browser">
        <h4 className="discovery-heading">Available offers</h4>
        <div className="catalog-grid">
          {selected.offers.map(offer => <article key={offer.id} className="catalog-offer">
            <OfferSummary offer={offer} showDemoBadge={false} />
            <button type="button" className="catalog-primary-button" onClick={() => onSelectOffer({
              selection: { source: 'catalog', offerId: offer.id }, preview: offer,
            })}>{actionLabel}</button>
          </article>)}
        </div>
      </section>
    </> : <>
      <form className="discovery-search-form catalog-search" onSubmit={search}>
        <input aria-label="Search products" value={query} onChange={event => setQuery(event.target.value)}
          placeholder="Search products" maxLength={200} className="catalog-search-input" />
        <button type="submit" className="catalog-search-submit" aria-label="Search">
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="9" cy="9" r="5.5" />
            <path d="m13.5 13.5 3.5 3.5" />
          </svg>
        </button>
      </form>
      <div className="catalog-filters">
        <div className="catalog-filter">
          <label className="sr-only" htmlFor={filterId + '-category'}>Category</label>
          <select id={filterId + '-category'} value={filters.category ?? ''} onChange={event => changeFilters({
            category: event.target.value as CatalogBrowseQuery['category'] || undefined,
          })}>
            <option value="">All categories</option>
            {catalogProductSchema.shape.category.options.map(category => <option key={category} value={category}>{categoryLabels[category]}</option>)}
          </select>
        </div>
        <div className="catalog-filter">
          <label className="sr-only" htmlFor={filterId + '-availability'}>Availability</label>
          <select id={filterId + '-availability'} value={filters.availability ?? ''} onChange={event => changeFilters({
            availability: event.target.value as CatalogBrowseQuery['availability'] || undefined,
          })}>
            <option value="">Any availability</option>
            <option value="in-stock">In stock</option>
            <option value="limited">Limited stock</option>
            <option value="backorder">Backorder</option>
          </select>
        </div>
      </div>
      {!loaded && <p className="catalog-loading" role="status">Loading products…</p>}
      {loaded && !data && <div className="catalog-message" role="alert">
        <h3>Catalog unavailable</h3>
        <p>We could not load products. Check your connection and try again.</p>
        <button type="button" className="ghost-button" onClick={() => setRetry(value => value + 1)}>Try again</button>
      </div>}
      {data && (data.total === 0 ? <div className="catalog-message">
        <p role="status">No products found. Try another search or clear the filters.</p>
        <button type="button" className="text-button" onClick={() => {
          setQuery('');
          changeFilters({ q: '', category: undefined, availability: undefined, sort: 'name' });
        }}>Clear filters</button>
      </div> : <>
        <div className="catalog-results-bar">
          <p className="prompt-muted" role="status">{data.total} products · Page {data.page} of {data.pageCount}</p>
          <div className="catalog-sort">
            <label className="sr-only" htmlFor={filterId + '-sort'}>Sort by</label>
            <select id={filterId + '-sort'} value={filters.sort} onChange={event => changeFilters({ sort: event.target.value as CatalogBrowseQuery['sort'] })}>
              <option value="name">Sort: Product name</option>
              <option value="price-low">Sort: Lowest price</option>
              <option value="price-high">Sort: Highest price</option>
            </select>
          </div>
        </div>
        <ul className="catalog-grid">
          {data.products.map(({ product, title, fromPriceCents, offers }) => {
            const lowest = offers.find(offer => offer.priceCents === fromPriceCents);
            const showBrand = !title.toLowerCase().startsWith(product.brand.toLowerCase());
            return <li className="catalog-product" key={product.id}>
              <img src={product.imagePath} alt="" width={320} height={240} loading="lazy" />
              <div className="catalog-product-copy">
                <p className="offer-meta catalog-product-eyebrow">
                  {showBrand ? `${categoryLabels[product.category]} · ${product.brand}` : categoryLabels[product.category]}
                </p>
                <h3><button type="button" className="catalog-product-title" onClick={() => {
                  setSelectedId(product.id);
                  const offer = lowest ?? offers[0];
                  onViewOffer?.(offer ? { selection: { source: 'catalog', offerId: offer.id }, preview: offer } : null);
                }}>{title}</button></h3>
                <div className="catalog-product-price">
                  <p className="offer-price">From ${formatDollars(fromPriceCents)}</p>
                  {lowest && <p className="catalog-product-fees">{formatFee('Shipping', lowest.shipping)} · {formatFee('Tax', lowest.tax)}</p>}
                </div>
              </div>
            </li>;
          })}
        </ul>
        {data.pageCount > 1 && <nav className="row-actions catalog-pages" aria-label="Catalog pages">
          <button type="button" className="ghost-button" disabled={data.page <= 1} onClick={() => changeFilters({ page: 1 })}>First</button>
          <button type="button" className="ghost-button" disabled={data.page <= 1} onClick={() => changeFilters({ page: data.page - 1 })}>Previous</button>
          <button type="button" className="ghost-button" disabled={data.page >= data.pageCount} onClick={() => changeFilters({ page: data.page + 1 })}>Next</button>
          <button type="button" className="ghost-button" disabled={data.page >= data.pageCount} onClick={() => changeFilters({ page: data.pageCount })}>Last</button>
        </nav>}
      </>)}
    </>}
  </section>;
}
