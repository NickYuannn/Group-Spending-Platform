import { describe, expect, it } from 'vitest';
import type { FundingSummary, MemberFundingState } from '../shared/sandbox.js';
import {
  canCancelFunding,
  canCompleteRefunds,
  canSimulateDeposit,
  canSettlePending,
  canStartFunding,
  fundingProgressPercent,
  memberFundingLabel,
  memberFundingTone,
  shouldLoadSandboxFunding,
} from './SandboxFunding.js';

function makeSummary(overrides: Partial<FundingSummary> = {}): FundingSummary {
  return {
    proposalId: '00000000-0000-4000-8000-000000000001',
    versionId: '00000000-0000-4000-8000-000000000002',
    version: 3,
    status: 'AWAITING_FUNDING',
    environment: 'sandbox',
    isSimulated: true,
    currency: 'USD',
    totalCents: 10000,
    buyerId: 'buyer',
    buyerShareCents: 3000,
    requiredCents: 7000,
    availableCents: 0,
    pendingCents: 0,
    refundedCents: 0,
    remainingCents: 7000,
    fundingStartedAt: '2026-12-23T00:00:00.000Z',
    fundingExpiresAt: '2026-12-26T00:00:00.000Z',
    cancelledAt: null,
    expiredAt: null,
    checkoutEligible: false,
    checkoutBlockReason: 'Waiting for simulated contributions.',
    members: [
      { userId: 'buyer', shareCents: 3000, isBuyer: true, requiredCents: 0, availableCents: 0, pendingCents: 0, refundedCents: 0, state: 'buyer_exempt', activeContributionId: null, lastReason: null },
      { userId: 'm1', shareCents: 3000, isBuyer: false, requiredCents: 3000, availableCents: 0, pendingCents: 0, refundedCents: 0, state: 'not_started', activeContributionId: null, lastReason: null },
      { userId: 'm2', shareCents: 2500, isBuyer: false, requiredCents: 2500, availableCents: 0, pendingCents: 2500, refundedCents: 0, state: 'pending', activeContributionId: 'c-pend', lastReason: null },
      { userId: 'm3', shareCents: 1500, isBuyer: false, requiredCents: 1500, availableCents: 1500, pendingCents: 0, refundedCents: 0, state: 'succeeded', activeContributionId: null, lastReason: null },
    ],
    events: [],
    ledgerEntries: [],
    ...overrides,
  };
}

describe('SandboxFunding UI helpers', () => {
  it('computes clamped progress percentages including zero-required funding', () => {
    expect(fundingProgressPercent(0, 0)).toBe(100);
    expect(fundingProgressPercent(0, 7000)).toBe(0);
    expect(fundingProgressPercent(3500, 7000)).toBe(50);
    expect(fundingProgressPercent(4500, 7000)).toBe(64);
    expect(fundingProgressPercent(9999, 7000)).toBe(100);
    expect(fundingProgressPercent(-10, 7000)).toBe(0);
  });

  it('uses honest simulated wording and distinct tones for every member state', () => {
    const states: MemberFundingState[] = [
      'buyer_exempt',
      'not_started',
      'pending',
      'failed',
      'succeeded',
      'refund_pending',
      'refunded',
    ];
    for (const state of states) {
      const label = memberFundingLabel(state);
      expect(label.length).toBeGreaterThan(0);
      expect(label).not.toMatch(/real money|secured|escrowed|guaranteed/i);
      expect(memberFundingTone(state)).toMatch(/^sf-pill /);
    }
    expect(memberFundingLabel('pending')).toMatch(/not counted/i);
    expect(memberFundingLabel('failed')).toMatch(/retry/i);
    expect(memberFundingLabel('succeeded')).toMatch(/simulated/i);
  });

  it('enforces action visibility across buyer, non-buyer, pending, outsider, and statuses', () => {
    expect(canStartFunding('APPROVED', true)).toBe(true);
    expect(canStartFunding('APPROVED', false)).toBe(false);
    expect(canStartFunding('AWAITING_FUNDING', true)).toBe(false);

    const active = makeSummary();
    expect(canSimulateDeposit(active, 'buyer')).toBe(false);
    expect(canSimulateDeposit(active, 'm1')).toBe(true);
    expect(canSimulateDeposit(active, 'm2')).toBe(false); // pending must be settled first
    expect(canSimulateDeposit(active, 'm3')).toBe(false); // already succeeded
    expect(canSimulateDeposit(active, 'outsider')).toBe(false);

    expect(canSettlePending(active, 'm2')).toBe(true);
    expect(canSettlePending(active, 'm1')).toBe(false);
    expect(canSettlePending(active, 'buyer')).toBe(false);

    expect(canCancelFunding(active, 'buyer')).toBe(true);
    expect(canCancelFunding(active, 'outsider')).toBe(false);
    expect(canCancelFunding(makeSummary({ status: 'READY_FOR_CHECKOUT' }), 'm1')).toBe(true);
    expect(canCancelFunding(makeSummary({ status: 'REFUNDED' }), 'm1')).toBe(false);

    expect(canCompleteRefunds(makeSummary({ status: 'REFUND_PENDING' }), 'm1')).toBe(true);
    expect(canCompleteRefunds(makeSummary({ status: 'REFUND_PENDING' }), 'outsider')).toBe(false);
    expect(canCompleteRefunds(active, 'm1')).toBe(false);
  });

  it('hides fresh APPROVED funding when sandbox is disabled while keeping existing sandbox states visible', () => {
    expect(shouldLoadSandboxFunding('APPROVED', true)).toBe(true);
    expect(shouldLoadSandboxFunding('APPROVED', false)).toBe(false);
    for (const status of ['AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'REFUND_PENDING', 'CANCELLED', 'EXPIRED', 'REFUNDED', 'PURCHASE_RECORDED', 'SETTLED']) {
      expect(shouldLoadSandboxFunding(status, false, true), status).toBe(true);
    }
    for (const status of ['CANCELLED', 'EXPIRED', 'REFUNDED']) {
      expect(shouldLoadSandboxFunding(status, false, false), status).toBe(false);
      expect(shouldLoadSandboxFunding(status, true, false), status).toBe(false);
    }
    for (const status of ['DRAFT', 'NEGOTIATING']) {
      expect(shouldLoadSandboxFunding(status, true), status).toBe(false);
      expect(shouldLoadSandboxFunding(status, false), status).toBe(false);
    }
  });
});
