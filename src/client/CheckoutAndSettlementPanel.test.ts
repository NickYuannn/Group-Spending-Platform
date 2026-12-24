import { describe, expect, it } from 'vitest';
import {
  canShowCheckoutPanel,
  checkoutModeLabel,
  settlementStatusLabel,
} from './CheckoutAndSettlementPanel.js';

describe('CheckoutAndSettlementPanel helpers (#15)', () => {
  it('clearly distinguishes sandbox simulated mode from unverified pilot mode', () => {
    expect(checkoutModeLabel('sandbox')).toMatch(/Simulated/i);
    expect(checkoutModeLabel('pilot')).toMatch(/Unverified/i);
    expect(checkoutModeLabel('pilot')).not.toMatch(/\b(?:Verified|Simulated)\b/i);

    expect(settlementStatusLabel('settled')).toMatch(/Simulated/i);
    expect(settlementStatusLabel('self_reported_unverified')).toMatch(/UNVERIFIED/i);
  });

  it('shows panel only for approved, checkout, and settlement lifecycle statuses', () => {
    for (const status of [
      'APPROVED',
      'READY_FOR_CHECKOUT',
      'CHECKOUT_OPENED',
      'PURCHASE_RECORDED',
      'PURCHASE_REPORTED',
      'SETTLED',
      'EXTERNAL_SETTLEMENT_REPORTED',
    ]) {
      expect(canShowCheckoutPanel(status), status).toBe(true);
    }
    for (const status of ['DRAFT', 'NEGOTIATING', 'AWAITING_FUNDING', 'CANCELLED', 'EXPIRED']) {
      expect(canShowCheckoutPanel(status), status).toBe(false);
    }
  });
});
