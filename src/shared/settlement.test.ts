import { describe, expect, it } from 'vitest';
import { allocate } from './allocation.js';
import {
  confirmReimbursementSchema,
  correctReimbursementSchema,
  deriveObligationState,
  deriveOverallReimbursementStatus,
  deriveReimbursementTotals,
  disputeReimbursementSchema,
  externalSettlementSchema,
  nonBuyerReimbursementCents,
  overallConfirmationLabel,
  recordObservedReimbursementSchema,
  recordRefundSchema,
  reportReimbursementSchema,
  requestRefundSchema,
  sandboxSettleSchema,
  settlementWarning,
  type MinimalReimbursementEvent,
  type ReimbursementObligationView,
} from './settlement.js';

function ev(
  eventType: MinimalReimbursementEvent['eventType'],
  amountCents: number,
  options: { direction?: MinimalReimbursementEvent['direction']; note?: string | null; createdAt?: string } = {},
): MinimalReimbursementEvent {
  const defaultDirection: Record<MinimalReimbursementEvent['eventType'], MinimalReimbursementEvent['direction']> = {
    reported: 'memo',
    confirmed: 'credit',
    recipient_recorded: 'credit',
    corrected: 'credit',
    disputed: 'memo',
    refund_requested: 'memo',
    refunded: 'debit',
  };
  return {
    eventType,
    direction: options.direction ?? defaultDirection[eventType],
    amountCents,
    note: options.note ?? null,
    createdAt: options.createdAt ?? '2026-12-26T12:00:00.000Z',
  };
}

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
    expect(settlementWarning('pilot')).toMatch(/NOT bank-verified/i);
  });
});

describe('reimbursement obligation derivation and schemas (#100)', () => {
  it('handles rounding and excludes buyer own share from required total', () => {
    const shares = allocate(10000, ['buyer', 'p1', 'p2'], { mode: 'equal' });
    expect(shares.reduce((sum, s) => sum + s.amountCents, 0)).toBe(10000);
    const buyerShare = shares.find(s => s.userId === 'buyer')!.amountCents;
    const nonBuyerTotal = nonBuyerReimbursementCents(10000, buyerShare);
    const nonBuyerSum = shares
      .filter(s => s.userId !== 'buyer')
      .reduce((sum, s) => sum + s.amountCents, 0);
    expect(nonBuyerTotal).toBe(nonBuyerSum);
  });

  it('tracks UNPAID -> REPORTED -> DISPUTED -> REPORTED -> CONFIRMED transitions', () => {
    expect(deriveObligationState(2500, []).status).toBe('UNPAID');

    const reported = deriveObligationState(2500, [ev('reported', 2500)]);
    expect(reported).toMatchObject({
      status: 'REPORTED',
      owedCents: 2500,
      reportedCents: 2500,
      confirmedCents: 0,
      netConfirmedCents: 0,
      outstandingCents: 2500,
      overpaidCents: 0,
    });

    const disputed = deriveObligationState(2500, [
      ev('reported', 2500),
      ev('disputed', 0, { note: 'Did not arrive in Venmo' }),
    ]);
    expect(disputed).toMatchObject({
      status: 'DISPUTED',
      disputeNote: 'Did not arrive in Venmo',
      netConfirmedCents: 0,
      outstandingCents: 2500,
    });

    const resubmitted = deriveObligationState(2500, [
      ev('reported', 2500),
      ev('disputed', 0, { note: 'Did not arrive in Venmo' }),
      ev('reported', 2500),
    ]);
    expect(resubmitted).toMatchObject({
      status: 'REPORTED',
      disputeNote: null,
      reportedCents: 5000,
      netConfirmedCents: 0,
      outstandingCents: 2500,
    });

    const confirmed = deriveObligationState(2500, [
      ev('reported', 2500),
      ev('disputed', 0, { note: 'Did not arrive in Venmo' }),
      ev('reported', 2500),
      ev('confirmed', 2500),
    ]);
    expect(confirmed).toMatchObject({
      status: 'CONFIRMED',
      confirmedCents: 2500,
      netConfirmedCents: 2500,
      outstandingCents: 0,
      overpaidCents: 0,
    });
  });

  it('tracks partial/underpayments and overpayments independently of reported cents', () => {
    const partial = deriveObligationState(5000, [
      ev('reported', 5000),
      ev('confirmed', 3200),
    ]);
    expect(partial).toMatchObject({
      status: 'PARTIAL',
      owedCents: 5000,
      reportedCents: 5000,
      confirmedCents: 3200,
      netConfirmedCents: 3200,
      outstandingCents: 1800,
      overpaidCents: 0,
    });

    // Recipient records payment directly without fabricating participant report
    const overpaid = deriveObligationState(5000, [
      ev('recipient_recorded', 5500),
    ]);
    expect(overpaid).toMatchObject({
      status: 'CONFIRMED',
      owedCents: 5000,
      reportedCents: 0,
      recipientRecordedCents: 5500,
      confirmedCents: 5500,
      netConfirmedCents: 5500,
      outstandingCents: 0,
      overpaidCents: 500,
    });
  });

  it('applies compensating corrections and manual refunds without double counting', () => {
    const adjusted = deriveObligationState(5000, [
      ev('confirmed', 5000),
      ev('corrected', 1000, { direction: 'debit', note: 'Typo in confirmed cents' }),
    ]);
    expect(adjusted).toMatchObject({
      status: 'PARTIAL',
      adjustmentCents: -1000,
      confirmedCents: 4000,
      netConfirmedCents: 4000,
      outstandingCents: 1000,
    });

    const refundRequested = deriveObligationState(5000, [
      ev('confirmed', 5000),
      ev('refund_requested', 5000, { note: 'Order cancelled' }),
    ]);
    expect(refundRequested).toMatchObject({
      status: 'REFUND_REQUESTED',
      pendingRefundRequestedCents: 5000,
      refundRequestNote: 'Order cancelled',
      netConfirmedCents: 5000,
    });

    const partialRefund = deriveObligationState(5000, [
      ev('confirmed', 5500),
      ev('refund_requested', 500, { note: 'Return overpayment' }),
      ev('refunded', 500),
    ]);
    expect(partialRefund).toMatchObject({
      status: 'CONFIRMED',
      confirmedCents: 5500,
      refundedCents: 500,
      netConfirmedCents: 5000,
      outstandingCents: 0,
      overpaidCents: 0,
      pendingRefundRequestedCents: 0,
      refundRequestNote: null,
    });

    const fullRefund = deriveObligationState(5000, [
      ev('confirmed', 5000),
      ev('refund_requested', 5000, { note: 'Cancelled' }),
      ev('refunded', 5000),
    ]);
    expect(fullRefund).toMatchObject({
      status: 'REFUNDED',
      confirmedCents: 5000,
      refundedCents: 5000,
      netConfirmedCents: 0,
      outstandingCents: 5000,
      overpaidCents: 0,
      pendingRefundRequestedCents: 0,
    });
  });

  it('derives aggregate totals and overall non-bank-verified status labels', () => {
    const o1: ReimbursementObligationView = {
      participantId: 'p1',
      userId: 'u1',
      displayName: 'Alice',
      kind: 'registered',
      bankVerified: false,
      ...deriveObligationState(2500, [ev('confirmed', 2500)]),
    };
    const o2: ReimbursementObligationView = {
      participantId: 'p2',
      userId: null,
      displayName: 'Guest Sam',
      kind: 'guest',
      bankVerified: false,
      ...deriveObligationState(2500, [ev('reported', 2500)]),
    };
    const totals = deriveReimbursementTotals([o1, o2]);
    expect(totals).toMatchObject({
      owedCents: 5000,
      reportedCents: 2500,
      confirmedCents: 2500,
      netConfirmedCents: 2500,
      outstandingCents: 2500,
      overpaidCents: 0,
    });

    expect(deriveOverallReimbursementStatus('pilot', 'EXTERNAL_SETTLEMENT_REPORTED', [o1, o2])).toBe('PARTIALLY_CONFIRMED');
    expect(deriveOverallReimbursementStatus('pilot', 'EXTERNAL_SETTLEMENT_REPORTED', [o1])).toBe('RECIPIENT_CONFIRMED');
    expect(deriveOverallReimbursementStatus('pilot', 'EXTERNAL_SETTLEMENT_REPORTED', [o2])).toBe('SELF_REPORTED');
    expect(deriveOverallReimbursementStatus('sandbox', 'SETTLED', [])).toBe('SIMULATED_SETTLED');
    expect(overallConfirmationLabel('RECIPIENT_CONFIRMED')).toMatch(/not bank-verified/i);
    expect(overallConfirmationLabel('SELF_REPORTED')).toMatch(/not bank-verified/i);
  });

  it('tracks open refund requests accurately across over-refunds and debit corrections', () => {
    // Earlier refund (500) exceeded earlier request (300); a later request (100) must show 100 pending, not 0.
    const afterSecondRequest = deriveObligationState(1000, [
      ev('confirmed', 1000),
      ev('refund_requested', 300, { direction: 'memo', note: 'first request' }),
      ev('refunded', 500, { direction: 'debit', note: 'larger refund' }),
      ev('refund_requested', 100, { direction: 'memo', note: 'second request' }),
    ]);
    expect(afterSecondRequest.status).toBe('REFUND_REQUESTED');
    expect(afterSecondRequest.pendingRefundRequestedCents).toBe(100);
    expect(afterSecondRequest.netConfirmedCents).toBe(500);

    // Debit correction reducing netConfirmedCents to 0 closes an open refund request cleanly.
    const afterDebitToZero = deriveObligationState(500, [
      ev('confirmed', 500),
      ev('refund_requested', 500, { direction: 'memo', note: 'cancel' }),
      ev('corrected', 500, { direction: 'debit', note: 'reversed entry' }),
    ]);
    expect(afterDebitToZero.netConfirmedCents).toBe(0);
    expect(afterDebitToZero.pendingRefundRequestedCents).toBe(0);
    expect(afterDebitToZero.status).not.toBe('REFUND_REQUESTED');
  });

  it('validates strict M7 reimbursement schemas and bounds note length', () => {
    expect(reportReimbursementSchema.safeParse({
      expectedVersion: 1,
      amountCents: 1500,
      method: 'venmo',
      idempotencyKey: 'rep-12345678',
    }).success).toBe(true);

    expect(reportReimbursementSchema.safeParse({
      expectedVersion: 1,
      amountCents: 1500,
      method: 'venmo',
      bankVerified: true,
      idempotencyKey: 'rep-12345678',
    }).success).toBe(false);

    expect(confirmReimbursementSchema.safeParse({
      expectedVersion: 1,
      payerParticipantId: 'p1',
      confirmedAmountCents: 0,
      idempotencyKey: 'cfm-12345678',
    }).success).toBe(false);

    expect(disputeReimbursementSchema.safeParse({
      expectedVersion: 1,
      payerParticipantId: 'p1',
      note: 'x'.repeat(501),
      idempotencyKey: 'dsp-12345678',
    }).success).toBe(false);

    expect(disputeReimbursementSchema.safeParse({
      expectedVersion: 1,
      payerParticipantId: 'p1',
      note: '   ',
      idempotencyKey: 'dsp-12345678',
    }).success).toBe(false);

    expect(recordObservedReimbursementSchema.safeParse({
      expectedVersion: 1,
      payerParticipantId: 'p1',
      amountCents: 2500,
      method: 'cash',
      idempotencyKey: 'rec-12345678',
    }).success).toBe(true);

    expect(correctReimbursementSchema.safeParse({
      expectedVersion: 1,
      payerParticipantId: 'p1',
      direction: 'debit',
      amountCents: 100,
      note: 'Adjusted typo',
      idempotencyKey: 'cor-12345678',
    }).success).toBe(true);

    expect(requestRefundSchema.safeParse({
      expectedVersion: 1,
      amountCents: 500,
      note: 'Overpaid',
      idempotencyKey: 'rfr-12345678',
    }).success).toBe(true);

    expect(recordRefundSchema.safeParse({
      expectedVersion: 1,
      payerParticipantId: 'p1',
      amountCents: 500,
      idempotencyKey: 'rfd-12345678',
    }).success).toBe(true);
  });
});
