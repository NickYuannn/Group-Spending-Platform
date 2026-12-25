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

export function OfferSummary({ offer, compact = false }: { offer: ProductOffer; compact?: boolean }) {
  const demo = isDemoOffer(offer);
  const availability = offer.availability ? { 'in-stock': 'In stock', limited: 'Limited stock', backorder: 'Backorder' }[offer.availability] : null;
  const kindLabel = offer.provenance.kind === 'catalog' ? 'Catalog' : 'User-entered estimate';
  return <div className={compact ? 'offer-card offer-card-compact' : 'offer-card'}>
    <div className="offer-card-header">
      <p className="offer-title">{offer.title}</p>
      <p className="offer-price">{demo && 'Demo price '}${formatDollars(offer.priceCents)}</p>
    </div>
    <p className="offer-meta">{offer.merchant} · {formatFee('Shipping', offer.shipping)} · {formatFee('Tax', offer.tax)}</p>
    <p className="offer-meta">{describeOfferTotal(offer)}</p>
    {demo && <p className="offer-provenance">Simulated offer{availability ? ` \u00b7 Simulated availability: ${availability}` : ''}
      {offer.discountPercent ? ` \u00b7 ${offer.discountPercent}% off demo list price` : ''}</p>}
    <p className="offer-provenance">{kindLabel} · Unverified · Source: {offer.provenance.sourceName}</p>
    <p className="offer-meta">Observed: {new Date(offer.observedAt).toLocaleString()} · Retrieved: {new Date(offer.retrievedAt).toLocaleString()}</p>
    {!demo && <a className="offer-link underline" href={offer.url} target="_blank" rel="noreferrer">Open merchant page</a>}
  </div>;
}
