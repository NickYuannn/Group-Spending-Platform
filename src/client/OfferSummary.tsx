import { isDemoOffer, knownOfferSubtotalCents, type Fee, type ManualOffer, type ProductOffer } from '../shared/discovery.js';

export function formatDollars(value: number | null | undefined): string {
  return value == null ? '' : (value / 100).toFixed(2);
}

export function formatFee(label: string, fee: Fee): string {
  return fee.status === 'known' ? `${label}: $${formatDollars(fee.cents)}` : `${label}: Unknown`;
}

export function describeOfferTotal(offer: Pick<ManualOffer, 'priceCents' | 'shipping' | 'tax'>): string {
  const { knownCents, hasUnknownFees, allInCents } = knownOfferSubtotalCents(offer);
  if (allInCents !== null) return `Estimated all-in: $${formatDollars(allInCents)}`;
  if (hasUnknownFees) return `Known subtotal: $${formatDollars(knownCents)} (not an all-in total — includes unknown fees)`;
  return `Known subtotal: $${formatDollars(knownCents)} (exceeds supported USD limit)`;
}

const offerTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function OfferSummary({ offer, compact = false, showDemoBadge = true }: { offer: ProductOffer; compact?: boolean; showDemoBadge?: boolean }) {
  const demo = isDemoOffer(offer);
  const availability = offer.availability ? { 'in-stock': 'In stock', limited: 'Limited stock', backorder: 'Backorder' }[offer.availability] : null;
  const kindLabel = offer.provenance.kind === 'catalog' ? 'Catalog' : 'User-entered estimate';
  return <div className={compact ? 'offer-card offer-card-compact' : 'offer-card'}>
    <div className="offer-card-header">
      <div className="offer-title-wrap"><p className="offer-title">{offer.title}</p>{demo && showDemoBadge && <span className="demo-offer-badge">Demo</span>}</div>
      <p className="offer-price">${formatDollars(offer.priceCents)}</p>
    </div>
    <p className="offer-meta">{offer.merchant} · {formatFee('Shipping', offer.shipping)} · {formatFee('Tax', offer.tax)}</p>
    <p className="offer-estimate">{describeOfferTotal(offer)}</p>
    <details className="offer-details">
      <summary>Offer details</summary>
      <div className="offer-details-copy">
        {demo && <p>This is a fictional demo offer. Price and availability are simulated.</p>}
        <p>{kindLabel} · Unverified · Source: {offer.provenance.sourceName}</p>
        {availability && <p>Availability: {availability}{offer.discountPercent ? ` · ${offer.discountPercent}% off the listed demo price` : ''}</p>}
        <p>
          Observed: <time dateTime={offer.observedAt}>{offerTimeFormat.format(new Date(offer.observedAt))}</time>
          {' · Retrieved: '}<time dateTime={offer.retrievedAt}>{offerTimeFormat.format(new Date(offer.retrievedAt))}</time>
        </p>
      </div>
    </details>
    {!demo && <a className="offer-link" href={offer.url} target="_blank" rel="noreferrer">Merchant <span aria-hidden="true">↗</span></a>}
  </div>;
}
