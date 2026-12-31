import { describe, expect, it } from 'vitest';
import {
  UNCATEGORIZED,
  aggregateGroupSpending,
  groupSpendingQuerySchema,
  spendingInDateRange,
  type SpendingItem,
} from './groupSpending.js';

const item = (overrides: Partial<SpendingItem> = {}): SpendingItem => ({
  kind: 'purchase',
  day: '2027-03-15',
  fullTotalCents: 12_000,
  ownShareCents: 3_000,
  ...overrides,
});

describe('aggregateGroupSpending', () => {
  it('sums a four-person $120 purchase to group $120 and own $30', () => {
    const result = aggregateGroupSpending([item()], { from: null, to: null });
    expect(result.totalSpentCents).toBe(12_000);
    expect(result.viewerShareCents).toBe(3_000);
    expect(result.purchaseCount).toBe(1);
    expect(result.receiptCount).toBe(0);
  });

  it('counts each logical item once across multiple purchases and receipts', () => {
    const result = aggregateGroupSpending([
      item({ kind: 'purchase', fullTotalCents: 12_000, ownShareCents: 3_000 }),
      item({ kind: 'receipt', fullTotalCents: 4_500, ownShareCents: 1_500 }),
      item({ kind: 'receipt', fullTotalCents: 900, ownShareCents: 900 }),
    ], { from: null, to: null });
    expect(result.totalSpentCents).toBe(17_400);
    expect(result.viewerShareCents).toBe(5_400);
    expect(result.purchaseCount).toBe(1);
    expect(result.receiptCount).toBe(2);
  });

  it('labels missing or blank category as Uncategorized and sorts by amount then name', () => {
    const result = aggregateGroupSpending([
      item({ fullTotalCents: 1_000, category: 'Groceries' }),
      item({ fullTotalCents: 3_000, category: '  ' }),
      item({ fullTotalCents: 3_000, category: null }),
      item({ fullTotalCents: 5_000, category: 'Travel' }),
    ], { from: null, to: null });
    expect(result.byCategory).toEqual([
      { category: UNCATEGORIZED, spendingCents: 6_000, count: 2 },
      { category: 'Travel', spendingCents: 5_000, count: 1 },
      { category: 'Groceries', spendingCents: 1_000, count: 1 },
    ]);
  });

  it('applies the inclusive date range at exact boundaries', () => {
    const items = [
      item({ day: '2027-03-01', fullTotalCents: 1_000, ownShareCents: 1_000 }),
      item({ day: '2027-03-15', fullTotalCents: 2_000, ownShareCents: 2_000 }),
      item({ day: '2027-03-31', fullTotalCents: 4_000, ownShareCents: 4_000 }),
    ];
    const result = aggregateGroupSpending(items, { from: '2027-03-01', to: '2027-03-15' });
    expect(result.totalSpentCents).toBe(3_000);
    expect(result.purchaseCount).toBe(2);
  });

  it('treats a zero-share viewer as group spending without personal share', () => {
    const result = aggregateGroupSpending([item({ ownShareCents: 0 })], { from: null, to: null });
    expect(result.totalSpentCents).toBe(12_000);
    expect(result.viewerShareCents).toBe(0);
  });
});

describe('spendingInDateRange', () => {
  it('is inclusive of both ends and open when unbounded', () => {
    expect(spendingInDateRange('2027-03-15', '2027-03-15', '2027-03-15')).toBe(true);
    expect(spendingInDateRange('2027-02-28', '2027-03-01', null)).toBe(false);
    expect(spendingInDateRange('2027-04-01', null, '2027-03-31')).toBe(false);
    expect(spendingInDateRange('2027-03-15', null, null)).toBe(true);
  });
});

describe('groupSpendingQuerySchema', () => {
  it('defaults mode to reported and accepts presets', () => {
    expect(groupSpendingQuerySchema.parse({}).mode).toBe('reported');
    expect(groupSpendingQuerySchema.parse({ period: 'last_30_days' }).period).toBe('last_30_days');
  });

  it('rejects inverted and conflicting ranges', () => {
    expect(groupSpendingQuerySchema.safeParse({ from: '2027-03-31', to: '2027-03-01' }).success).toBe(false);
    expect(groupSpendingQuerySchema.safeParse({ period: 'this_year', from: '2027-01-01' }).success).toBe(false);
    expect(groupSpendingQuerySchema.safeParse({ period: 'custom' }).success).toBe(false);
  });
});
