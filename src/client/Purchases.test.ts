import { describe, expect, it } from 'vitest';
import { buildManualOfferPayload, describeOfferTotal, formatFee, statusMessage } from './DiscoveryPanel.js';
import { cents, customShareTotalError, productLinkLabel } from './Purchases.js';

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
  it('formats product link labels with the hostname and falls back safely', () => {
    expect(productLinkLabel('https://www.merchant.example/item/123')).toBe('View product on merchant.example');
    expect(productLinkLabel('not-a-url')).toBe('View product');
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
