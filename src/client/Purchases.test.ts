import { describe, expect, it } from 'vitest';
import { buildManualOfferPayload, describeOfferTotal, formatFee, statusMessage } from './DiscoveryPanel.js';
import { allocateByBasisPoints, cents, customShareTotalError, formatBasisPoints, formatSharePercent, parsePercentBasisPoints } from './Purchases.js';
import { productPageTooltip } from './ProductPageLink.js';

describe('purchase amount entry', () => {
  it('converts decimal dollars to exact cents and permits an unknown optional total', () => {
    expect(cents('0.01')).toBe(1);
    expect(cents('10.5')).toBe(1050);
    expect(cents('21474836.47')).toBe(2147483647);
    expect(cents('', true)).toBeNull();
  });
  it('rejects invalid, negative, fractional-cent and oversized amounts', () => {
    for (const value of ['', '-1', '0.001', '1e2', '21474836.48']) expect(() => cents(value)).toThrow();
  });
  it('requires custom participant shares to equal the estimated total in exact cents', () => {
    expect(customShareTotalError('10.00', ['3.33', '3.33', '3.34'])).toBeNull();
    expect(customShareTotalError('10.00', ['3.33', '3.33', '3.33'])).toContain('shares total $9.99');
    expect(customShareTotalError('10.00', ['3.33', '3.33', '3.35'])).toContain('shares total $10.01');
    expect(customShareTotalError('', ['', ''])).toBeNull();
    expect(() => customShareTotalError('10.00', ['5.00', ''])).toThrow();
  });
  it('formats product page tooltips with the hostname and falls back safely', () => {
    expect(productPageTooltip('https://www.merchant.example/item/123')).toBe('View on merchant.example');
    expect(productPageTooltip('not-a-url')).toBe('View on merchant');
  });
  it('parses percentage basis points strictly and allocates exact integer cents', () => {
    expect(parsePercentBasisPoints('')).toBeNull();
    expect(parsePercentBasisPoints('25')).toBe(2500);
    expect(parsePercentBasisPoints('33.33')).toBe(3333);
    expect(parsePercentBasisPoints('100.00')).toBe(10000);
    for (const bad of ['-1', '100.01', '12.345', '1e2', 'abc']) {
      expect(() => parsePercentBasisPoints(bad)).toThrow();
    }
    expect(formatBasisPoints(2500)).toBe('25');
    expect(formatBasisPoints(3333)).toBe('33.33');
    expect(formatBasisPoints(1250)).toBe('12.5');
    expect(formatSharePercent(3000, 10000)).toBe('30.0%');
    expect(formatSharePercent(333, 1000)).toBe('33.3%');
    expect(formatSharePercent(15, 10000)).toBe('0.2%');
    expect(formatSharePercent(115, 10000)).toBe('1.2%');
    expect(formatSharePercent(145, 10000)).toBe('1.5%');
    expect(formatSharePercent(0, 0)).toBe('—');
    expect(() => allocateByBasisPoints(2147483648, [{ userId: 'a', bps: 10000 }])).toThrow();
    expect(() => allocateByBasisPoints(1000, [{ userId: 'a', bps: 10001 }])).toThrow();
    expect(() => allocateByBasisPoints(1000, [{ userId: 'a', bps: 50.5 }])).toThrow();
    expect(allocateByBasisPoints(1000, [
      { userId: 'a', bps: 3333 },
      { userId: 'b', bps: 3333 },
      { userId: 'c', bps: 3334 },
    ])).toEqual([
      { userId: 'a', amountCents: 333 },
      { userId: 'b', amountCents: 333 },
      { userId: 'c', amountCents: 334 },
    ]);
    // Unbalanced percentages never silently invent cents to reach totalCents.
    expect(allocateByBasisPoints(10000, [
      { userId: 'a', bps: 3333 },
      { userId: 'b', bps: 3333 },
      { userId: 'c', bps: 3333 },
    ]).reduce((sum, s) => sum + s.amountCents, 0)).toBe(9999);
    // Max-cent totals do not overflow safe integer math when multiplying by basis points.
    const maxTotal = allocateByBasisPoints(2147483647, [
      { userId: 'a', bps: 5000 },
      { userId: 'b', bps: 5000 },
    ]);
    expect(maxTotal.reduce((sum, s) => sum + s.amountCents, 0)).toBe(2147483647);
  });
});

describe('discovery UI helpers', () => {
  it('labels unknown fees explicitly and never reports an all-in total when any fee is unknown', () => {
    expect(formatFee('Shipping', { status: 'known', cents: 500 })).toBe('Shipping: $5.00');
    expect(formatFee('Tax', { status: 'unknown' })).toBe('Tax: Unknown');
    expect(describeOfferTotal({ priceCents: 10000, shipping: { status: 'known', cents: 500 }, tax: { status: 'known', cents: 800 } }))
      .toBe('Estimated all-in: $113.00');
    expect(describeOfferTotal({ priceCents: 10000, shipping: { status: 'known', cents: 500 }, tax: { status: 'unknown' } }))
      .toBe('Known subtotal: $105.00 (not an all-in total — includes unknown fees)');
  });
  it('builds manual offer payloads preserving unknown vs known fees', () => {
    const form = new FormData();
    form.set('manualTitle', '  Compact microwave  ');
    form.set('manualMerchant', 'Example Shop');
    form.set('manualUrl', 'https://shop.example/microwave');
    form.set('manualPrice', '89.50');
    form.set('manualShippingStatus', 'known');
    form.set('manualShippingCents', '0');
    form.set('manualTaxStatus', 'unknown');
    expect(buildManualOfferPayload(form)).toEqual({
      title: 'Compact microwave',
      merchant: 'Example Shop',
      url: 'https://shop.example/microwave',
      priceCents: 8950,
      currency: 'USD',
      shipping: { status: 'known', cents: 0 },
      tax: { status: 'unknown' },
    });
  });
  it('produces honest fallback messages for non-ok and empty discovery states', () => {
    expect(statusMessage({ status: 'ok', offers: [], manualFallback: true })).toContain('No catalog matches');
    expect(statusMessage({ status: 'unconfigured', offers: [], manualFallback: true })).toContain('No product catalog');
    expect(statusMessage({ status: 'timeout', offers: [], manualFallback: true })).toContain('timed out');
    expect(statusMessage({ status: 'rate_limited', offers: [], manualFallback: true, retryAfterSeconds: 42 })).toContain('42 seconds');
    expect(statusMessage({ status: 'unavailable', offers: [], manualFallback: true })).toContain('temporarily unavailable');
  });
});
