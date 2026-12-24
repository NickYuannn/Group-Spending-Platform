import { describe, expect, it } from 'vitest';
import {
  checkoutModeWarning,
  confirmPurchaseSchema,
  evaluatePriceChange,
  isProposalLockedStatus,
  isValidMerchantUrl,
  openCheckoutSchema,
  reopenPriceChangeSchema,
} from './checkout.js';

describe('checkout contracts and invariants', () => {
  it('detects exact matches, increases, and decreases in integer cents', () => {
    expect(evaluatePriceChange(10000, 10000)).toEqual({
      changed: false,
      approvedTotalCents: 10000,
      finalTotalCents: 10000,
      deltaCents: 0,
    });
    expect(evaluatePriceChange(10000, 11250)).toEqual({
      changed: true,
      approvedTotalCents: 10000,
      finalTotalCents: 11250,
      deltaCents: 1250,
      direction: 'higher',
    });
    expect(evaluatePriceChange(10000, 9500)).toEqual({
      changed: true,
      approvedTotalCents: 10000,
      finalTotalCents: 9500,
      deltaCents: -500,
      direction: 'lower',
    });
    expect(() => evaluatePriceChange(10000, -1)).toThrow();
    expect(() => evaluatePriceChange(10000, 100.5)).toThrow();
  });

  it('rejects spoofed verification/simulation fields and card data on strict schemas', () => {
    expect(
      openCheckoutSchema.safeParse({
        mode: 'pilot',
        expectedVersion: 3,
        idempotencyKey: 'open-12345678',
        verifiedFunds: true,
      }).success,
    ).toBe(false);

    expect(
      confirmPurchaseSchema.safeParse({
        mode: 'pilot',
        expectedVersion: 3,
        finalTotalCents: 10000,
        receiptReference: 'ORD-100',
        idempotencyKey: 'conf-12345678',
        isSimulated: true,
      }).success,
    ).toBe(false);

    expect(
      confirmPurchaseSchema.safeParse({
        mode: 'sandbox',
        expectedVersion: 3,
        finalTotalCents: 10000,
        receiptReference: '   ',
        idempotencyKey: 'conf-12345678',
      }).success,
    ).toBe(false);

    expect(
      reopenPriceChangeSchema.safeParse({
        expectedVersion: 3,
        newTotalCents: 11000,
        idempotencyKey: 'reopen-12345678',
      }).success,
    ).toBe(true);
  });

  it('validates HTTP(S) merchant links and explicit mode disclaimers', () => {
    expect(isValidMerchantUrl('https://merchant.example/item')).toBe(true);
    expect(isValidMerchantUrl('http://localhost:8080/item')).toBe(true);
    expect(isValidMerchantUrl('javascript:alert(1)')).toBe(false);
    expect(isValidMerchantUrl('ftp://merchant.example/item')).toBe(false);
    expect(isValidMerchantUrl(null)).toBe(false);

    expect(checkoutModeWarning('sandbox')).toMatch(/no real money/i);
    expect(checkoutModeWarning('pilot')).toMatch(/NOT verified or guaranteed/i);
    expect(checkoutModeWarning(null)).toMatch(/unverified/i);
  });

  it('locks both M4 funding and M5 checkout/settlement statuses', () => {
    for (const status of [
      'AWAITING_FUNDING',
      'READY_FOR_CHECKOUT',
      'REFUND_PENDING',
      'CANCELLED',
      'EXPIRED',
      'REFUNDED',
      'CHECKOUT_OPENED',
      'PURCHASE_RECORDED',
      'PURCHASE_REPORTED',
      'SETTLED',
      'EXTERNAL_SETTLEMENT_REPORTED',
    ]) {
      expect(isProposalLockedStatus(status), status).toBe(true);
    }
    expect(isProposalLockedStatus('DRAFT')).toBe(false);
    expect(isProposalLockedStatus('NEGOTIATING')).toBe(false);
    expect(isProposalLockedStatus('APPROVED')).toBe(false);
  });
});
