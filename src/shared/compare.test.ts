import { describe, expect, it } from 'vitest';
import { compareOfferToCriteria, formatBudgetFit } from './compare.js';
import type { ProductOffer } from './discovery.js';

const baseOffer: ProductOffer = {
  id: 'o1',
  title: 'Compact Countertop Microwave 0.7 cu ft',
  merchant: 'Example Appliance Co.',
  url: 'https://retailer.example/microwave',
  priceCents: 8900,
  currency: 'USD',
  shipping: { status: 'known', cents: 500 },
  tax: { status: 'known', cents: 600 },
  observedAt: '2026-12-20T12:00:00.000Z',
  retrievedAt: '2026-12-23T12:00:00.000Z',
  provenance: { kind: 'catalog', sourceName: 'Test catalog', sourceUrl: 'https://retailer.example/catalog', verified: false },
};

describe('deterministic offer comparison', () => {
  it('computes exact within, exact, and over-budget deltas in integer cents', () => {
    const within = compareOfferToCriteria(baseOffer, 10500, '');
    expect(within.budgetFit).toEqual({ status: 'within', diffCents: 500 });
    expect(formatBudgetFit(within.budgetFit)).toBe('Under budget by $5.00');

    const exact = compareOfferToCriteria(baseOffer, 10000, '');
    expect(exact.budgetFit).toEqual({ status: 'exact', diffCents: 0 });
    expect(formatBudgetFit(exact.budgetFit)).toBe('Matches budget exactly');

    const over = compareOfferToCriteria(baseOffer, 9000, '');
    expect(over.budgetFit).toEqual({ status: 'over', diffCents: 1000 });
    expect(formatBudgetFit(over.budgetFit)).toBe('Over budget by $10.00');
  });

  it('never treats unknown fees as zero when comparing against budget', () => {
    const unknownTax: ProductOffer = { ...baseOffer, priceCents: 9000, shipping: { status: 'known', cents: 0 }, tax: { status: 'unknown' } };
    const underKnown = compareOfferToCriteria(unknownTax, 10000, '');
    expect(underKnown.budgetFit).toEqual({ status: 'unknown_fees', knownCents: 9000 });
    expect(formatBudgetFit(underKnown.budgetFit)).toContain('unknown fees');

    const alreadyOver = compareOfferToCriteria(unknownTax, 8000, '');
    expect(alreadyOver.budgetFit).toEqual({ status: 'over_at_least', diffCents: 1000 });
    expect(formatBudgetFit(alreadyOver.budgetFit)).toBe('Over budget by at least $10.00 (plus unknown fees)');
  });

  it('matches requirement keywords deterministically without inventing specs', () => {
    const result = compareOfferToCriteria(baseOffer, null, 'Compact, stainless! 0.7');
    expect(result.requirements).toEqual({
      matched: ['compact', '0.7'],
      unmatched: ['stainless'],
    });
  });

  it('reports observation freshness and flags observations 7+ days old', () => {
    const fresh = compareOfferToCriteria(baseOffer, null, '', Date.parse('2026-12-23T12:00:00.000Z'));
    expect(fresh.freshness).toEqual({ ageDays: 3, stale: false, label: 'Observed 3 days ago' });

    const stale = compareOfferToCriteria(baseOffer, null, '', Date.parse('2026-12-28T12:00:00.000Z'));
    expect(stale.freshness).toEqual({ ageDays: 8, stale: true, label: 'Observed 8 days ago — recheck price' });
  });

  it('reports unsupported_amount when known fees sum above MAX_CENTS', () => {
    const huge: ProductOffer = { ...baseOffer, priceCents: 2147483647, shipping: { status: 'known', cents: 1 }, tax: { status: 'known', cents: 0 } };
    const result = compareOfferToCriteria(huge, 10000, '');
    expect(result.budgetFit).toEqual({ status: 'unsupported_amount' });

    const hugeUnknown: ProductOffer = { ...baseOffer, priceCents: Number.MAX_SAFE_INTEGER, shipping: { status: 'known', cents: 10 }, tax: { status: 'unknown' } };
    expect(compareOfferToCriteria(hugeUnknown, 10000, '').budgetFit).toEqual({ status: 'unsupported_amount' });
  });

  it('handles no_budget, equal-subtotal unknown fees, and exact freshness boundaries', () => {
    expect(compareOfferToCriteria(baseOffer, null, '').budgetFit).toEqual({ status: 'no_budget' });
    const equalKnown: ProductOffer = { ...baseOffer, priceCents: 9000, shipping: { status: 'known', cents: 0 }, tax: { status: 'unknown' } };
    expect(compareOfferToCriteria(equalKnown, 9000, '').budgetFit).toEqual({ status: 'unknown_fees', knownCents: 9000 });
    expect(compareOfferToCriteria(baseOffer, null, '', Date.parse('2026-12-20T18:00:00.000Z')).freshness.label).toBe('Observed today');
    expect(compareOfferToCriteria(baseOffer, null, '', Date.parse('2026-12-21T12:00:00.000Z')).freshness.label).toBe('Observed 1 day ago');
    expect(compareOfferToCriteria(baseOffer, null, '', Date.parse('2026-12-27T12:00:00.000Z')).freshness).toEqual({
      ageDays: 7, stale: true, label: 'Observed 7 days ago — recheck price',
    });
  });
});
