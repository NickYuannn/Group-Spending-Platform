import { describe, expect, it } from 'vitest';
import { reviseProposalSchema } from '../shared/contracts.js';
import { MAX_CENTS } from '../shared/allocation.js';
import {
  autoImportHref,
  computeEstimatedTotalCents,
  computeSplitPreview,
  computeTaxCentsFromRate,
  formatTaxRateFromCents,
  parseTaxRateThousandths,
  reconcileGroupMembers,
  validateProductUrl,
  type ProposalFormMember,
} from './ProposalForm.js';

const members: ProposalFormMember[] = [
  { id: 'c-carol', name: 'Carol' },
  { id: 'a-alice', name: 'Alice' },
  { id: 'b-bob', name: 'Bob' },
];

describe('computeEstimatedTotalCents', () => {
  it('returns null when all breakdown fields are empty', () => {
    expect(computeEstimatedTotalCents('', ' ', '')).toEqual({
      totalCents: null,
      priceCents: null,
      shippingCents: null,
      taxCents: null,
      hasAnyPart: false,
      valid: true,
      error: null,
    });
  });

  it('sums item price, shipping, and tax in exact integer cents without float drift', () => {
    expect(computeEstimatedTotalCents('0.10', '0.20', '0.07')).toEqual({
      totalCents: 37,
      priceCents: 10,
      shippingCents: 20,
      taxCents: 7,
      hasAnyPart: true,
      valid: true,
      error: null,
    });
    expect(computeEstimatedTotalCents('89.99', '5.01', '7.20')).toEqual({
      totalCents: 10220,
      priceCents: 8999,
      shippingCents: 501,
      taxCents: 720,
      hasAnyPart: true,
      valid: true,
      error: null,
    });
    expect(computeEstimatedTotalCents('25.5', '', '')).toMatchObject({
      totalCents: 2550,
      priceCents: 2550,
      shippingCents: null,
      taxCents: null,
      valid: true,
      error: null,
    });
  });

  it('rejects negative, fractional-cent, malformed, and overflowing inputs', () => {
    expect(computeEstimatedTotalCents('-5.00', '0', '0')).toMatchObject({
      totalCents: null,
      valid: false,
      error: expect.stringContaining('Item price:'),
    });
    expect(computeEstimatedTotalCents('10.00', '1.234', '0')).toMatchObject({
      totalCents: null,
      valid: false,
      error: expect.stringContaining('Shipping:'),
    });
    expect(computeEstimatedTotalCents('10.00', '0', '1e2')).toMatchObject({
      totalCents: null,
      valid: false,
      error: expect.stringContaining('Tax:'),
    });
    expect(computeEstimatedTotalCents(String(MAX_CENTS / 100), '0.01', '0')).toMatchObject({
      totalCents: null,
      valid: false,
      error: expect.stringContaining('exceeds the maximum'),
    });
  });
});

describe('computeSplitPreview', () => {
  it('allocates uneven equal splits with remainder cent indicators in canonical ID order', () => {
    const preview = computeSplitPreview({
      totalText: '100.00',
      mode: 'equal',
      customUnit: 'amount',
      participants: members,
      shareValues: {},
      percentValues: {},
    });
    expect(preview.status).toBe('ready');
    expect(preview.totalCents).toBe(10000);
    expect(preview.remainderCents).toBe(1);
    expect(preview.shares).toEqual([
      { userId: 'a-alice', name: 'Alice', amountCents: 3334, hasRemainderCent: true },
      { userId: 'b-bob', name: 'Bob', amountCents: 3333, hasRemainderCent: false },
      { userId: 'c-carol', name: 'Carol', amountCents: 3333, hasRemainderCent: false },
    ]);
    expect(preview.message).toContain('1¢ remainder');
  });

  it('flags empty totals, zero totals, invalid totals, and zero selected participants', () => {
    expect(computeSplitPreview({
      totalText: '',
      mode: 'equal',
      customUnit: 'amount',
      participants: members,
      shareValues: {},
      percentValues: {},
    }).status).toBe('empty-total');

    const zeroPreview = computeSplitPreview({
      totalText: '0.00',
      mode: 'equal',
      customUnit: 'amount',
      participants: members,
      shareValues: {},
      percentValues: {},
    });
    expect(zeroPreview.status).toBe('zero-total');
    expect(zeroPreview.shares.every(share => share.amountCents === 0)).toBe(true);

    expect(computeSplitPreview({
      totalText: '-12.00',
      mode: 'equal',
      customUnit: 'amount',
      participants: members,
      shareValues: {},
      percentValues: {},
    }).status).toBe('invalid-total');

    expect(computeSplitPreview({
      totalText: '10.00',
      mode: 'equal',
      customUnit: 'amount',
      participants: [],
      shareValues: {},
      percentValues: {},
    })).toMatchObject({
      status: 'no-participants',
      unallocatedCents: 1000,
    });

    expect(computeSplitPreview({
      totalText: '50.00',
      mode: 'equal',
      customUnit: 'amount',
      participants: members,
      shareValues: {},
      percentValues: {},
      breakdownError: 'Shipping: Enter a nonnegative dollar amount with at most two decimal places.',
    })).toMatchObject({
      status: 'invalid-total',
      message: expect.stringContaining('Shipping:'),
    });
  });

  it('reports under-allocated, over-allocated, balanced, and invalid custom splits', () => {
    const under = computeSplitPreview({
      totalText: '100.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': '30.00', 'b-bob': '30.00', 'c-carol': '25.00' },
      percentValues: {},
    });
    expect(under).toMatchObject({
      status: 'under-allocated',
      allocatedCents: 8500,
      unallocatedCents: 1500,
      message: expect.stringContaining('$15.00 remaining'),
    });

    const over = computeSplitPreview({
      totalText: '100.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': '40.00', 'b-bob': '40.00', 'c-carol': '30.00' },
      percentValues: {},
    });
    expect(over).toMatchObject({
      status: 'over-allocated',
      allocatedCents: 11000,
      unallocatedCents: -1000,
      message: expect.stringContaining('exceed total by $10.00'),
    });

    const balanced = computeSplitPreview({
      totalText: '100.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': '33.34', 'b-bob': '33.33', 'c-carol': '33.33' },
      percentValues: {},
    });
    expect(balanced).toMatchObject({
      status: 'ready',
      allocatedCents: 10000,
      unallocatedCents: 0,
    });

    const badPercent = computeSplitPreview({
      totalText: '100.00',
      mode: 'custom',
      customUnit: 'percent',
      participants: members,
      shareValues: { 'a-alice': '30.00', 'b-bob': '30.00', 'c-carol': '30.00' },
      percentValues: { 'a-alice': '30', 'b-bob': '30', 'c-carol': '30' },
    });
    expect(badPercent).toMatchObject({
      status: 'invalid-custom',
      message: expect.stringContaining('90%'),
    });

    const missingShare = computeSplitPreview({
      totalText: '100.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': '50.00', 'b-bob': '50.00', 'c-carol': '' },
      percentValues: {},
    });
    expect(missingShare.status).toBe('invalid-custom');
  });
});

describe('reconcileGroupMembers', () => {
  it('resets selected participants on group switch so members from another group never carry over', () => {
    const nextGroupMembers = [
      { id: 'x-dana', name: 'Dana' },
      { id: 'y-eli', name: 'Eli' },
    ];
    expect(reconcileGroupMembers('group-1', 'group-2', ['a-alice', 'b-bob'], nextGroupMembers))
      .toEqual(['x-dana', 'y-eli']);
  });

  it('removes departed members within the same group without re-adding intentionally unchecked ones', () => {
    const remainingMembers = [
      { id: 'a-alice', name: 'Alice' },
      { id: 'c-carol', name: 'Carol' },
    ];
    expect(reconcileGroupMembers('group-1', 'group-1', ['a-alice', 'b-bob'], remainingMembers))
      .toEqual(['a-alice']);
    expect(reconcileGroupMembers('group-1', 'group-1', [], remainingMembers)).toEqual([]);
  });
});

describe('validateProductUrl', () => {
  it('allows empty optional links and rejects empty links when required for revision', () => {
    expect(validateProductUrl('')).toBeNull();
    expect(validateProductUrl('   ', false)).toBeNull();
    expect(validateProductUrl('', true)).toContain('required');
  });

  it('accepts valid http and https product links', () => {
    expect(validateProductUrl('https://merchant.example/item/123')).toBeNull();
    expect(validateProductUrl('http://merchant.example/item/123')).toBeNull();
  });

  it('rejects non-HTTP(S) schemes, credentials, malformed URLs, and oversized links', () => {
    expect(validateProductUrl('javascript:alert(1)')).toContain('http:// or https://');
    expect(validateProductUrl('ftp://merchant.example/item')).toContain('http:// or https://');
    expect(validateProductUrl('https://user:pass@merchant.example/item')).toContain('credentials');
    expect(validateProductUrl('not-a-url')).toContain('valid HTTP(S)');
    expect(validateProductUrl(`https://merchant.example/${'a'.repeat(2050)}`)).toContain('2048');
  });
});

describe('computeSplitPreview zero-total custom validation', () => {
  it('validates custom shares even when estimated total is $0.00', () => {
    const members = [
      { id: 'a-alice', name: 'Alice' },
      { id: 'b-bob', name: 'Bob' },
    ];
    const invalid = computeSplitPreview({
      totalText: '0.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': '5.00', 'b-bob': '0.00' },
      percentValues: {},
    });
    expect(invalid.status).toBe('over-allocated');

    const badText = computeSplitPreview({
      totalText: '0.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': 'abc', 'b-bob': '0.00' },
      percentValues: {},
    });
    expect(badText.status).toBe('invalid-custom');

    const balancedZero = computeSplitPreview({
      totalText: '0.00',
      mode: 'custom',
      customUnit: 'amount',
      participants: members,
      shareValues: { 'a-alice': '0.00', 'b-bob': '0.00' },
      percentValues: {},
    });
    expect(balancedZero.status).toBe('ready');
  });
});

describe('autoImportHref (auto-on-paste trigger decision)', () => {
  const productUrl = 'https://vendor.example/products/kettle';

  it('returns the normalized href for a single complete HTTPS link not yet auto-imported', () => {
    expect(autoImportHref(productUrl, null)).toBe(productUrl);
    expect(autoImportHref('  ' + productUrl + '  ', null)).toBe(productUrl);
  });

  it('strips tracking params but keeps a clean href importable on paste', () => {
    expect(autoImportHref(productUrl + '?utm_medium=test', null)).toBe(productUrl);
  });

  it('keeps non-tracking query parameters for authorized provider routing', () => {
    // The server decides whether this exact query is supported by an authorized provider.
    expect(autoImportHref(productUrl + '?variant=large', null)).toBe(productUrl + '?variant=large');
  });

  it('rejects incomplete, non-HTTPS, credential-bearing, or multi-token pastes', () => {
    expect(autoImportHref('vendor.example/products/kettle', null)).toBeNull();
    expect(autoImportHref('http://vendor.example/products/kettle', null)).toBeNull();
    expect(autoImportHref('https://user:pass@vendor.example/products/kettle', null)).toBeNull();
    expect(autoImportHref('see https://vendor.example/products/kettle now', null)).toBeNull();
    expect(autoImportHref('', null)).toBeNull();
    expect(autoImportHref('not a url', null)).toBeNull();
  });

  it('de-duplicates: skips a link that was already auto-imported (same link pasted twice)', () => {
    expect(autoImportHref(productUrl, productUrl)).toBeNull();
    // A different link still imports even if another was imported before.
    expect(autoImportHref('https://vendor.example/products/mug', productUrl))
      .toBe('https://vendor.example/products/mug');
  });
});

describe('reviseProposalSchema optional productUrl', () => {
  const base = {
    expectedVersion: 2,
    item: 'Uber to airport',
    budgetCents: 6000,
    requirements: 'Terminal 2 pickup',
    totalCents: 4800,
    participantIds: ['u1', 'u2'],
    buyerId: 'u1',
    allocation: { mode: 'equal' as const },
  };

  it('accepts null productUrl for linkless shared plans', () => {
    expect(reviseProposalSchema.safeParse({ ...base, productUrl: null }).success).toBe(true);
  });

  it('still rejects invalid non-HTTP(S) URLs when a link is provided', () => {
    expect(reviseProposalSchema.safeParse({ ...base, productUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(reviseProposalSchema.safeParse({ ...base, productUrl: 'not-a-url' }).success).toBe(false);
  });
});

describe('percentage tax helpers', () => {
  it('parses tax percentages into exact thousandths and rejects invalid inputs', () => {
    expect(parseTaxRateThousandths('')).toBeNull();
    expect(parseTaxRateThousandths('8.875')).toBe(8875);
    expect(parseTaxRateThousandths('8.25%')).toBe(8250);
    expect(parseTaxRateThousandths('8.25 %')).toBe(8250);
    expect(parseTaxRateThousandths('0')).toBe(0);
    expect(parseTaxRateThousandths('100')).toBe(100_000);
    expect(() => parseTaxRateThousandths('%')).toThrow();
    expect(() => parseTaxRateThousandths('8.25%%')).toThrow();
    expect(() => parseTaxRateThousandths('-1')).toThrow();
    expect(() => parseTaxRateThousandths('100.001')).toThrow();
    expect(() => parseTaxRateThousandths('8.1234')).toThrow();
    expect(() => parseTaxRateThousandths('abc')).toThrow();
  });

  it('computes deterministic half-up integer tax cents and formats rates cleanly', () => {
    expect(computeTaxCentsFromRate(10000, 8875)).toBe(888);
    expect(computeTaxCentsFromRate(1000, 8250)).toBe(83);
    expect(computeTaxCentsFromRate(10000, 0)).toBe(0);
    expect(formatTaxRateFromCents(10000, 825)).toBe('8.25');
    expect(formatTaxRateFromCents(10000, 800)).toBe('8');
    expect(formatTaxRateFromCents(0, 500)).toBe('');
    expect(formatTaxRateFromCents(100, 200)).toBe('');
  });

  it('computes estimated totals with percentage tax and flags missing base amounts', () => {
    const withShipping = computeEstimatedTotalCents('100.00', '10.00', '8.25', 'percent', true);
    expect(withShipping).toMatchObject({ valid: true, priceCents: 10000, shippingCents: 1000, taxCents: 908, totalCents: 11908 });
    const withoutShipping = computeEstimatedTotalCents('100.00', '10.00', '8.25', 'percent', false);
    expect(withoutShipping).toMatchObject({ valid: true, priceCents: 10000, shippingCents: 1000, taxCents: 825, totalCents: 11825 });
    const shippingOnlyUntaxed = computeEstimatedTotalCents('', '10.00', '8.25', 'percent', false);
    expect(shippingOnlyUntaxed.valid).toBe(false);
    expect(shippingOnlyUntaxed.error).toMatch(/item price/i);
    const noBase = computeEstimatedTotalCents('', '', '8.25', 'percent');
    expect(noBase.valid).toBe(false);
    expect(noBase.error).toMatch(/item price or shipping/i);
    const badRate = computeEstimatedTotalCents('50.00', '', '150', 'percent');
    expect(badRate.valid).toBe(false);
    expect(badRate.error).toMatch(/between 0% and 100%/i);
    const blankRate = computeEstimatedTotalCents('50.00', '', '', 'percent');
    expect(blankRate).toMatchObject({ valid: true, priceCents: 5000, taxCents: null, totalCents: 5000 });
  });
});
