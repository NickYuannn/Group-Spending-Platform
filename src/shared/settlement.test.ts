import { describe, expect, it } from 'vitest';
import {
  externalSettlementSchema,
  nonBuyerReimbursementCents,
  sandboxSettleSchema,
  settlementWarning,
} from './settlement.js';

describe('settlement contracts and invariants (#14)', () => {
  it('computes exact non-buyer reimbursement in integer cents', () => {
    expect(nonBuyerReimbursementCents(10000, 3000)).toBe(7000);
    expect(nonBuyerReimbursementCents(5000, 5000)).toBe(0);
    expect(nonBuyerReimbursementCents(0, 0)).toBe(0);
    expect(() => nonBuyerReimbursementCents(5000, 6000)).toThrow();
    expect(() => nonBuyerReimbursementCents(10000, -1)).toThrow();
  });

  it('rejects spoofed flags and invalid external amounts', () => {
    expect(
      sandboxSettleSchema.safeParse({
        expectedVersion: 3,
        idempotencyKey: 'settle-12345678',
        amountCents: 99999,
      }).success,
    ).toBe(false);

    expect(
      externalSettlementSchema.safeParse({
        expectedVersion: 3,
        amountCents: 0,
        reference: 'Venmo #1',
        idempotencyKey: 'ext-12345678',
      }).success,
    ).toBe(false);

    expect(
      externalSettlementSchema.safeParse({
        expectedVersion: 3,
        amountCents: 2500,
        reference: 'Venmo #1',
        idempotencyKey: 'ext-12345678',
        verified: true,
      }).success,
    ).toBe(false);

    expect(settlementWarning('sandbox')).toMatch(/no real reimbursement/i);
    expect(settlementWarning('pilot')).toMatch(/UNVERIFIED/i);
  });
});
