import { describe, expect, it } from 'vitest';
import { checkoutModeWarning } from '../shared/checkout.js';
import {
  canShowCheckoutPanel,
  canShowPurchaseConfirmForm,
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

    expect(checkoutModeLabel(null, true)).toBe('Choose checkout mode');
    expect(checkoutModeLabel(null, false)).toBe('Pilot · Unverified funds');
    expect(checkoutModeLabel('sandbox', false)).toMatch(/Simulated/i);
    expect(checkoutModeWarning(null, false)).not.toMatch(/sandbox/i);
    expect(checkoutModeWarning(null, false)).toMatch(/NOT verified/i);
    expect(checkoutModeWarning('sandbox', false)).toMatch(/Sandbox simulation/i);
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

  it('blocks sandbox purchase confirmation when sandbox is disabled while keeping pilot confirmation', () => {
    expect(canShowPurchaseConfirmForm({ mode: 'sandbox', status: 'READY_FOR_CHECKOUT' }, true, false, true)).toBe(true);
    expect(canShowPurchaseConfirmForm({ mode: 'sandbox', status: 'READY_FOR_CHECKOUT' }, true, false, false)).toBe(false);
    expect(canShowPurchaseConfirmForm({ mode: 'sandbox', status: 'CHECKOUT_OPENED' }, true, false, false)).toBe(false);
    expect(canShowPurchaseConfirmForm({ mode: 'pilot', status: 'CHECKOUT_OPENED' }, true, false, false)).toBe(true);
    expect(canShowPurchaseConfirmForm({ mode: 'pilot', status: 'CHECKOUT_OPENED' }, true, true, false)).toBe(false);
    expect(canShowPurchaseConfirmForm({ mode: 'pilot', status: 'CHECKOUT_OPENED' }, false, false, false)).toBe(false);
  });
});
