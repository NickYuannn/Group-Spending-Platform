import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { catalogProductSchema, type CatalogBrowseQuery, type CatalogBrowseResult } from '../shared/discovery.js';
import { formatDollars, OfferSummary } from './OfferSummary.js';
import type { SelectedOfferDraft } from './DiscoveryPanel.js';

const categoryLabels: Record<NonNullable<CatalogBrowseQuery['category']>, string> = {
  electronics: 'Electronics',
  'kitchen-appliances': 'Kitchen appliances',
  furniture: 'Furniture',
  'household-essentials': 'Household essentials',
  gaming: 'Gaming',
  'outdoor-equipment': 'Outdoor equipment',
};

export function CatalogBrowser({ fallback, actionLabel, onSelectOffer }: {
  fallback: ReactNode;
  actionLabel: string;
  onSelectOffer: (offer: SelectedOfferDraft) => void;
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
        if (!controller.signal.aborted) setResponse({ key, data });
      } catch {
        if (!controller.signal.aborted) setResponse({ key });
      }
    }
    void load();
    return () => controller.abort();
  }, [key, url]);

  function changeFilters(change: Partial<CatalogBrowseQuery>) {
    setSelectedId(null);
    setFilters(current => ({ ...current, page: 1, ...change }));
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    changeFilters({ q: query.trim() });
  }

  const loaded = response?.key === key;
  const data = loaded ? response.data : undefined;
  if (data === null) return fallback;
  const selected = data?.products.find(entry => entry.product.id === selectedId);

  return <section aria-label="Demo catalog" className="catalog-browser">
    <p className="offer-provenance">Demo catalog · Simulated prices and availability</p>
    {selected ? <>
      <button type="button" className="text-button catalog-back" onClick={() => setSelectedId(null)}>← Back to catalog</button>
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
      <section aria-label="Compare simulated offers" className="catalog-browser">
        <h4 className="discovery-heading">Compare simulated offers</h4>
        <div className="catalog-grid">
          {selected.offers.map(offer => <article key={offer.id} className="offer-list-item catalog-offer">
            <OfferSummary offer={offer} />
            <button type="button" className="ink-button-small" onClick={() => onSelectOffer({
              selection: { source: 'catalog', offerId: offer.id }, preview: offer,
            })}>{actionLabel}</button>
          </article>)}
        </div>
      </section>
    </> : <>
      <form className="discovery-search-form flex flex-wrap gap-2" onSubmit={search}>
        <input aria-label="Search products" value={query} onChange={event => setQuery(event.target.value)}
          placeholder="Search demo products" maxLength={200} className="min-w-0 flex-1" />
        <button type="submit" className="ink-button">Search</button>
      </form>
      <div className="catalog-filters">
        <div>
          <label htmlFor={filterId + '-category'}>Category</label>
          <select id={filterId + '-category'} value={filters.category ?? ''} onChange={event => changeFilters({
            category: event.target.value as CatalogBrowseQuery['category'] || undefined,
          })}>
            <option value="">All categories</option>
            {catalogProductSchema.shape.category.options.map(category => <option key={category} value={category}>{categoryLabels[category]}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={filterId + '-availability'}>Simulated availability</label>
          <select id={filterId + '-availability'} value={filters.availability ?? ''} onChange={event => changeFilters({
            availability: event.target.value as CatalogBrowseQuery['availability'] || undefined,
          })}>
            <option value="">Any availability</option>
            <option value="in-stock">In stock</option>
            <option value="limited">Limited stock</option>
            <option value="backorder">Backorder</option>
          </select>
        </div>
        <div>
          <label htmlFor={filterId + '-sort'}>Sort by</label>
          <select id={filterId + '-sort'} value={filters.sort} onChange={event => changeFilters({ sort: event.target.value as CatalogBrowseQuery['sort'] })}>
            <option value="name">Product name</option>
            <option value="price-low">Lowest demo price</option>
            <option value="price-high">Highest demo price</option>
          </select>
        </div>
      </div>
      {!loaded && <p role="status">Loading demo products…</p>}
      {loaded && !data && <div role="alert">Could not load the demo catalog. <button type="button" className="text-button" onClick={() => setRetry(value => value + 1)}>Try again</button></div>}
      {data && (data.total === 0 ? <div>
        <p role="status">No demo products match these filters.</p>
        <button type="button" className="text-button" onClick={() => {
          setQuery('');
          changeFilters({ q: '', category: undefined, availability: undefined, sort: 'name' });
        }}>Clear filters</button>
      </div> : <>
        <p className="prompt-muted" role="status">{data.total} demo products · Page {data.page} of {data.pageCount}</p>
        <ul className="catalog-grid">
          {data.products.map(({ product, title, fromPriceCents }) => <li className="catalog-product" key={product.id}>
            <img src={product.imagePath} alt="" width={320} height={240} loading="lazy" />
            <div className="catalog-product-copy">
              <p className="offer-meta">{categoryLabels[product.category]} · {product.brand}</p>
              <h3><button type="button" className="catalog-product-title" onClick={() => setSelectedId(product.id)}>{title}</button></h3>
              <p className="offer-price">Demo from ${formatDollars(fromPriceCents)}</p>
            </div>
          </li>)}
        </ul>
        {data.pageCount > 1 && <nav className="row-actions" aria-label="Catalog pages">
          <button type="button" className="ghost-button" disabled={data.page <= 1} onClick={() => changeFilters({ page: data.page - 1 })}>Previous</button>
          <button type="button" className="ghost-button" disabled={data.page >= data.pageCount} onClick={() => changeFilters({ page: data.page + 1 })}>Next</button>
        </nav>}
      </>)}
    </>}
  </section>;
}
