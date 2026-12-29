import { useEffect, useId, useRef, useState } from 'react';
import { isDemoOffer, knownOfferSubtotalCents, type Fee, type ManualOffer, type ProductOffer } from '../shared/discovery.js';
import { ProductPageLink } from './ProductPageLink.js';
import { bookingOfferSourceName } from '../shared/linkImport.js';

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
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsRef = useRef<HTMLDivElement>(null);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const detailsPanelId = useId();

  useEffect(() => {
    if (!detailsOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !detailsRef.current?.contains(event.target)) setDetailsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDetailsOpen(false);
        detailsTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [detailsOpen]);

  return <div className={compact ? 'offer-card offer-card-compact' : 'offer-card'}>
    <div className="offer-card-header">
      <div className="offer-title-wrap"><p className="offer-title">{offer.title}</p>{!demo && <ProductPageLink url={offer.url} />}{demo && showDemoBadge && <span className="demo-offer-badge">Demo</span>}</div>
      <p className="offer-price">${formatDollars(offer.priceCents)}</p>
    </div>
    <p className="offer-meta">{offer.merchant} · {formatFee('Shipping', offer.shipping)} · {formatFee('Tax', offer.tax)}</p>
    <p className="offer-estimate">{offer.provenance.kind === 'manual' && offer.provenance.sourceName === bookingOfferSourceName
      ? `Reviewed booking total: $${formatDollars(offer.priceCents)}`
      : describeOfferTotal(offer)}</p>
    <div ref={detailsRef} className={`offer-details${detailsOpen ? ' is-open' : ''}`}>
      <button
        ref={detailsTriggerRef}
        type="button"
        className="offer-details-trigger"
        aria-expanded={detailsOpen}
        aria-controls={detailsPanelId}
        onClick={() => setDetailsOpen(open => !open)}
      >Offer details</button>
      {detailsOpen && <div id={detailsPanelId} className="offer-details-copy" role="region" aria-label="Offer details">
        {demo && <p>This is a fictional demo offer. Price and availability are simulated.</p>}
        <p>{kindLabel} · Unverified · Source: {offer.provenance.sourceName}</p>
        {availability && <p>Availability: {availability}{offer.discountPercent ? ` · ${offer.discountPercent}% off the listed demo price` : ''}</p>}
        <p>
          Observed: <time dateTime={offer.observedAt}>{offerTimeFormat.format(new Date(offer.observedAt))}</time>
          {' · Retrieved: '}<time dateTime={offer.retrievedAt}>{offerTimeFormat.format(new Date(offer.retrievedAt))}</time>
        </p>
      </div>}
    </div>
  </div>;
}
