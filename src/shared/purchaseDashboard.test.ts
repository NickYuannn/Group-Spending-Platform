import { describe, expect, it } from 'vitest';
import {
  DASHBOARD_FILTERS,
  DASHBOARD_SECTIONS,
  DASHBOARD_SORTS,
  classifyDashboardItem,
  compareDashboardEntries,
  groupDashboardItems,
  isSandboxStatus,
  type PurchaseDashboardItem,
} from './purchaseDashboard.js';

function makeItem(
  id: string,
  status: string,
  overrides: Partial<PurchaseDashboardItem> = {},
): PurchaseDashboardItem {
  return {
    id,
    item: `Item ${id}`,
    status,
    currentVersion: 1,
    budgetCents: 12000,
    totalCents: 10000,
    currency: 'USD',
    createdAt: '2026-12-01T12:00:00.000Z',
    isParticipant: true,
    isBuyer: false,
    yourShareCents: 5000,
    yourDecisionType: null,
    nonBuyerRequiredCents: 5000,
    externalReportedCents: 0,
    yourExternalReportedCents: 0,
    sandboxSettledCents: 0,
    ...overrides,
  };
}

describe('purchaseDashboard constants', () => {
  it('defines non-overlapping sections in strict precedence order', () => {
    expect(DASHBOARD_SECTIONS.map(s => s.id)).toEqual([
      'looking_to_buy',
      'needs_attention',
      'in_progress',
      'ready_to_purchase',
      'purchased_unsettled',
      'completed',
      'cancelled',
    ]);
  });

  it('defines required filters and sorts', () => {
    expect(DASHBOARD_FILTERS.map(f => f.id)).toEqual([
      'all',
      'looking_to_buy',
      'needs_attention',
      'awaiting_payment',
      'ready_to_purchase',
      'purchased_unsettled',
      'completed',
      'cancelled',
      'archived',
    ]);
    expect(DASHBOARD_SORTS.map(s => s.id)).toEqual([
      'action_recent',
      'oldest',
      'price_desc',
      'price_asc',
      'outstanding_desc',
    ]);
  });
});

describe('classifyDashboardItem precedence and role matrix', () => {
  it('places a NEEDED planning item in looking_to_buy with a claim action for participants', () => {
    const need = classifyDashboardItem(makeItem('n1', 'NEEDED', { isParticipant: true }));
    expect(need.section).toBe('looking_to_buy');
    expect(need.actionLabel).toBe('Claim or propose this purchase');
    expect(need.contextLabel).toBe('Looking to buy');
    expect(need.settlementStatus).toBe('none');
    expect(need.hasOutstandingObligation).toBe(false);
  });

  it('places DRAFT in needs_attention for participants and in_progress for non-participants', () => {
    const participantDraft = classifyDashboardItem(makeItem('d1', 'DRAFT', { isParticipant: true }));
    expect(participantDraft.section).toBe('needs_attention');
    expect(participantDraft.actionLabel).toBe('Action: Edit or submit draft');
    expect(participantDraft.settlementStatus).toBe('none');

    const viewerDraft = classifyDashboardItem(makeItem('d2', 'DRAFT', { isParticipant: false, yourShareCents: null }));
    expect(viewerDraft.section).toBe('in_progress');
    expect(viewerDraft.actionLabel).toBeNull();
  });

  it('places NEGOTIATING in needs_attention only for participants who have not approved', () => {
    const needsApprove = classifyDashboardItem(makeItem('n1', 'NEGOTIATING', { yourDecisionType: null }));
    expect(needsApprove.section).toBe('needs_attention');
    expect(needsApprove.actionLabel).toBe('Action: Review and approve');

    const declined = classifyDashboardItem(makeItem('n2', 'NEGOTIATING', { yourDecisionType: 'decline' }));
    expect(declined.section).toBe('needs_attention');

    const approved = classifyDashboardItem(makeItem('n3', 'NEGOTIATING', { yourDecisionType: 'approve' }));
    expect(approved.section).toBe('in_progress');
    expect(approved.actionLabel).toBeNull();

    const nonParticipant = classifyDashboardItem(makeItem('n4', 'NEGOTIATING', { isParticipant: false, yourShareCents: null }));
    expect(nonParticipant.section).toBe('in_progress');
  });

  it('places APPROVED in needs_attention for buyer and ready_to_purchase for non-buyer, labeled Approved (not funded)', () => {
    const buyer = classifyDashboardItem(makeItem('a1', 'APPROVED', { isBuyer: true }));
    expect(buyer.section).toBe('needs_attention');
    expect(buyer.actionLabel).toBe('Action: Open checkout');
    expect(buyer.contextLabel).toBe('Approved (not funded)');
    expect(buyer.settlementStatus).toBe('none');

    const nonBuyer = classifyDashboardItem(makeItem('a2', 'APPROVED', { isBuyer: false, buyerId: 'buyer-1' }));
    expect(nonBuyer.section).toBe('ready_to_purchase');
    expect(nonBuyer.actionLabel).toBeNull();
    expect(nonBuyer.contextLabel).toBe('Approved (not funded)');
    expect(nonBuyer.settlementStatus).toBe('none');

    const viaCurrentUser = classifyDashboardItem(
      makeItem('a3', 'APPROVED', { isBuyer: undefined, buyerId: 'user-b' }),
      'user-b',
    );
    expect(viaCurrentUser.section).toBe('needs_attention');
    expect(viaCurrentUser.actionLabel).toBe('Action: Open checkout');
  });

  it('handles sandbox AWAITING_FUNDING, READY_FOR_CHECKOUT, REFUND_PENDING', () => {
    const awaiting = classifyDashboardItem(makeItem('f1', 'AWAITING_FUNDING', { mode: 'sandbox', isSimulated: true }));
    expect(awaiting.section).toBe('in_progress');
    expect(awaiting.isSimulated).toBe(true);
    expect(awaiting.awaitingPayment).toBe(true);
    expect(awaiting.outstandingCents).toBeNull();
    expect(awaiting.settlementStatus).toBe('none');

    const ready = classifyDashboardItem(makeItem('f2', 'READY_FOR_CHECKOUT', { mode: 'sandbox', isSimulated: true, isBuyer: true }));
    expect(ready.section).toBe('ready_to_purchase');
    expect(ready.contextLabel).toBe('Ready to purchase');
    expect(ready.isSimulated).toBe(true);
    expect(ready.awaitingPayment).toBe(false);

    const refundPending = classifyDashboardItem(makeItem('f3', 'REFUND_PENDING', { mode: 'sandbox', isSimulated: true }));
    expect(refundPending.section).toBe('in_progress');
    expect(refundPending.isSimulated).toBe(true);
  });

  it('handles CHECKOUT_OPENED by buyer role', () => {
    const buyer = classifyDashboardItem(makeItem('c1', 'CHECKOUT_OPENED', { mode: 'pilot', isBuyer: true }));
    expect(buyer.section).toBe('needs_attention');
    expect(buyer.actionLabel).toBe('Action: Confirm purchase');

    const nonBuyer = classifyDashboardItem(makeItem('c2', 'CHECKOUT_OPENED', { mode: 'pilot', isBuyer: false }));
    expect(nonBuyer.section).toBe('in_progress');
    expect(nonBuyer.actionLabel).toBeNull();
  });

  it('handles sandbox PURCHASE_RECORDED and SETTLED', () => {
    const buyerRecorded = classifyDashboardItem(
      makeItem('p1', 'PURCHASE_RECORDED', { mode: 'sandbox', isSimulated: true, isBuyer: true }),
    );
    expect(buyerRecorded.section).toBe('needs_attention');
    expect(buyerRecorded.actionLabel).toBe('Action: Trigger simulated settlement');
    expect(buyerRecorded.settlementStatus).toBe('unpaid');
    expect(buyerRecorded.isSimulated).toBe(true);
    expect(buyerRecorded.outstandingCents).toBe(5000);
    expect(buyerRecorded.awaitingPayment).toBe(true);

    const memberRecorded = classifyDashboardItem(
      makeItem('p2', 'PURCHASE_RECORDED', { mode: 'sandbox', isSimulated: true, isBuyer: false }),
    );
    expect(memberRecorded.section).toBe('purchased_unsettled');
    expect(memberRecorded.settlementStatus).toBe('unpaid');

    const zeroDueRecorded = classifyDashboardItem(
      makeItem('p3', 'PURCHASE_RECORDED', {
        mode: 'sandbox',
        isSimulated: true,
        isBuyer: true,
        nonBuyerRequiredCents: 0,
      }),
    );
    expect(zeroDueRecorded.settlementStatus).toBe('none');
    expect(zeroDueRecorded.outstandingCents).toBe(0);
    expect(zeroDueRecorded.awaitingPayment).toBe(false);

    const settled = classifyDashboardItem(
      makeItem('s1', 'SETTLED', { mode: 'sandbox', isSimulated: true, sandboxSettledCents: 5000 }),
    );
    expect(settled.section).toBe('completed');
    expect(settled.settlementStatus).toBe('simulated_settled');
    expect(settled.settlementLabel).toBe('Simulated settled');
    expect(settled.outstandingCents).toBe(0);
    expect(settled.awaitingPayment).toBe(false);

    // Defensive check: a pilot record should never display as completed/simulated_settled.
    const defensivePilotSettled = classifyDashboardItem(
      makeItem('s2', 'SETTLED', { mode: 'pilot', isSimulated: false }),
    );
    expect(defensivePilotSettled.section).toBe('purchased_unsettled');
    expect(defensivePilotSettled.settlementStatus).toBe('unpaid');
  });

  it('never marks pilot PURCHASE_REPORTED or EXTERNAL_SETTLEMENT_REPORTED as completed', () => {
    const unreportedNonBuyer = classifyDashboardItem(
      makeItem('r1', 'PURCHASE_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isBuyer: false,
        yourShareCents: 5000,
        yourExternalReportedCents: 0,
        externalReportedCents: 0,
        nonBuyerRequiredCents: 5000,
      }),
    );
    expect(unreportedNonBuyer.section).toBe('needs_attention');
    expect(unreportedNonBuyer.actionLabel).toBe('Action: Report your reimbursement');
    expect(unreportedNonBuyer.settlementStatus).toBe('unpaid');
    expect(unreportedNonBuyer.yourRemainingToReportCents).toBe(5000);
    expect(unreportedNonBuyer.outstandingCents).toBe(5000);
    expect(unreportedNonBuyer.awaitingPayment).toBe(true);

    const partialNonBuyer = classifyDashboardItem(
      makeItem('r2', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isBuyer: false,
        yourShareCents: 5000,
        yourExternalReportedCents: 2000,
        externalReportedCents: 2000,
        nonBuyerRequiredCents: 5000,
      }),
    );
    expect(partialNonBuyer.section).toBe('needs_attention');
    expect(partialNonBuyer.actionLabel).toBe('Action: Report remaining reimbursement');
    expect(partialNonBuyer.settlementStatus).toBe('self_reported_unverified');
    expect(partialNonBuyer.settlementLabel).toBe('Self-reported (unverified)');
    expect(partialNonBuyer.yourRemainingToReportCents).toBe(3000);
    expect(partialNonBuyer.outstandingCents).toBe(3000);
    expect(partialNonBuyer.awaitingPayment).toBe(true);

    const fullyReportedNonBuyer = classifyDashboardItem(
      makeItem('r3', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isBuyer: false,
        yourShareCents: 5000,
        yourExternalReportedCents: 5000,
        externalReportedCents: 5000,
        nonBuyerRequiredCents: 5000,
      }),
    );
    expect(fullyReportedNonBuyer.section).toBe('purchased_unsettled');
    expect(fullyReportedNonBuyer.settlementStatus).toBe('self_reported_unverified');
    expect(fullyReportedNonBuyer.outstandingCents).toBe(0);
    expect(fullyReportedNonBuyer.awaitingPayment).toBe(false);

    const buyerViewing = classifyDashboardItem(
      makeItem('r4', 'EXTERNAL_SETTLEMENT_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isBuyer: true,
        externalReportedCents: 5000,
        nonBuyerRequiredCents: 5000,
      }),
    );
    expect(buyerViewing.section).toBe('purchased_unsettled');
    expect(buyerViewing.settlementStatus).toBe('self_reported_unverified');

    const nonParticipantViewing = classifyDashboardItem(
      makeItem('r5', 'PURCHASE_REPORTED', {
        mode: 'pilot',
        isSimulated: false,
        isParticipant: false,
        yourShareCents: null,
        externalReportedCents: 1000,
        nonBuyerRequiredCents: 5000,
      }),
    );
    expect(nonParticipantViewing.section).toBe('purchased_unsettled');
    expect(nonParticipantViewing.settlementStatus).toBe('self_reported_unverified');
    expect(nonParticipantViewing.outstandingCents).toBe(4000);
  });

  it('places CANCELLED, EXPIRED, and REFUNDED in cancelled even for participants/buyers', () => {
    for (const status of ['CANCELLED', 'EXPIRED', 'REFUNDED']) {
      const entry = classifyDashboardItem(makeItem(status, status, { isBuyer: true, isParticipant: true }));
      expect(entry.section, status).toBe('cancelled');
      expect(entry.actionLabel, status).toBeNull();
      expect(entry.settlementStatus, status).toBe('none');
      expect(entry.awaitingPayment, status).toBe(false);
    }
  });

  it('falls back safely to in_progress for unknown future statuses', () => {
    const unknown = classifyDashboardItem(makeItem('u1', 'FUTURE_STATE'));
    expect(unknown.section).toBe('in_progress');
    expect(unknown.settlementStatus).toBe('none');
    expect(unknown.kind).toBe('proposal');
  });

  it('preserves extensible kind and dueAt fields', () => {
    const receipt = classifyDashboardItem(
      makeItem('rc1', 'PURCHASE_REPORTED', { kind: 'receipt', dueAt: '2026-12-31T00:00:00.000Z' }),
    );
    expect(receipt.kind).toBe('receipt');
    expect(receipt.item.dueAt).toBe('2026-12-31T00:00:00.000Z');
  });
});

describe('sorting, null handling, filtering, and non-overlapping grouping', () => {
  it('assigns every item to exactly one section with zero duplicates', () => {
    const items = [
      makeItem('1', 'DRAFT'),
      makeItem('2', 'NEGOTIATING', { yourDecisionType: 'approve' }),
      makeItem('3', 'APPROVED', { isBuyer: false }),
      makeItem('4', 'READY_FOR_CHECKOUT', { mode: 'sandbox', isSimulated: true }),
      makeItem('5', 'PURCHASE_REPORTED', { mode: 'pilot', isBuyer: true }),
      makeItem('6', 'EXTERNAL_SETTLEMENT_REPORTED', { mode: 'pilot', isBuyer: true, externalReportedCents: 5000 }),
      makeItem('7', 'SETTLED', { mode: 'sandbox', isSimulated: true }),
      makeItem('8', 'CANCELLED'),
      makeItem('9', 'AWAITING_FUNDING', { mode: 'sandbox', isSimulated: true }),
    ];

    const grouped = groupDashboardItems(items);
    const seenIds = grouped.sections.flatMap(section => section.items.map(entry => entry.item.id));
    expect(seenIds).toHaveLength(items.length);
    expect(new Set(seenIds).size).toBe(items.length);
    expect(grouped.sections.map(s => s.id)).toEqual([
      'needs_attention',
      'in_progress',
      'ready_to_purchase',
      'purchased_unsettled',
      'completed',
      'cancelled',
    ]);
    expect(grouped.counts).toEqual({
      all: 9,
      looking_to_buy: 0,
      needs_attention: 1,
      awaiting_payment: 2, // #9 AWAITING_FUNDING and #5 PURCHASE_REPORTED (outstanding 5000)
      ready_to_purchase: 2,
      purchased_unsettled: 2,
      completed: 1,
      cancelled: 1,
      archived: 0,
    });
  });

  it('omits empty sections and handles empty lists cleanly', () => {
    const empty = groupDashboardItems([]);
    expect(empty.sections).toEqual([]);
    expect(empty.visibleCount).toBe(0);
    expect(empty.counts.all).toBe(0);

    const onlyCancelled = groupDashboardItems([makeItem('c1', 'CANCELLED')]);
    expect(onlyCancelled.sections.map(s => s.id)).toEqual(['cancelled']);
  });

  it('sorts nulls last deterministically with id tie-breaking across all sort modes', () => {
    const a = classifyDashboardItem(makeItem('b', 'NEGOTIATING', { totalCents: null, createdAt: null }));
    const b = classifyDashboardItem(makeItem('a', 'NEGOTIATING', { totalCents: null, createdAt: null }));
    const c = classifyDashboardItem(makeItem('c', 'NEGOTIATING', { totalCents: 2500, createdAt: '2026-12-01T00:00:00.000Z' }));
    const d = classifyDashboardItem(makeItem('d', 'NEGOTIATING', { totalCents: 5000, createdAt: '2026-12-02T00:00:00.000Z' }));

    expect([a, b, c, d].sort((x, y) => compareDashboardEntries(x, y, 'action_recent')).map(e => e.item.id))
      .toEqual(['d', 'c', 'a', 'b']);
    expect([a, b, c, d].sort((x, y) => compareDashboardEntries(x, y, 'oldest')).map(e => e.item.id))
      .toEqual(['c', 'd', 'a', 'b']);
    expect([a, b, c, d].sort((x, y) => compareDashboardEntries(x, y, 'price_desc')).map(e => e.item.id))
      .toEqual(['d', 'c', 'a', 'b']);
    expect([a, b, c, d].sort((x, y) => compareDashboardEntries(x, y, 'price_asc')).map(e => e.item.id))
      .toEqual(['c', 'd', 'a', 'b']);

    const o1 = classifyDashboardItem(makeItem('o1', 'PURCHASE_REPORTED', { nonBuyerRequiredCents: 1000, externalReportedCents: 0 }));
    const o2 = classifyDashboardItem(makeItem('o2', 'PURCHASE_REPORTED', { nonBuyerRequiredCents: 5000, externalReportedCents: 2000 }));
    const oNull = classifyDashboardItem(makeItem('o0', 'PURCHASE_REPORTED', { nonBuyerRequiredCents: null }));
    const oNull2 = classifyDashboardItem(makeItem('o3', 'PURCHASE_REPORTED', { nonBuyerRequiredCents: null }));
    expect([oNull2, o1, oNull, o2].sort((x, y) => compareDashboardEntries(x, y, 'outstanding_desc')).map(e => e.item.id))
      .toEqual(['o2', 'o1', 'o0', 'o3']);
  });

  it('keeps filter counts global while filtering visible sections', () => {
    const items = [
      makeItem('1', 'DRAFT'),
      makeItem('2', 'AWAITING_FUNDING', { mode: 'sandbox', isSimulated: true }),
      makeItem('3', 'SETTLED', { mode: 'sandbox', isSimulated: true }),
    ];
    const filtered = groupDashboardItems(items, { filter: 'awaiting_payment' });
    expect(filtered.counts.all).toBe(3);
    expect(filtered.counts.awaiting_payment).toBe(1);
    expect(filtered.visibleCount).toBe(1);
    expect(filtered.sections.map(s => s.id)).toEqual(['in_progress']);
    expect(filtered.sections[0].items.map(e => e.item.id)).toEqual(['2']);
  });

  it('identifies sandbox statuses consistently', () => {
    for (const status of ['AWAITING_FUNDING', 'READY_FOR_CHECKOUT', 'REFUND_PENDING', 'REFUNDED']) {
      expect(isSandboxStatus(status), status).toBe(true);
    }
    for (const status of ['DRAFT', 'NEGOTIATING', 'APPROVED', 'PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED', 'SETTLED']) {
      expect(isSandboxStatus(status), status).toBe(false);
    }
  });

  it('hides archived settled/cancelled items from active filters while keeping outstanding obligations visible', () => {
    const items: PurchaseDashboardItem[] = [
      makeItem('settled-arch', 'SETTLED', { mode: 'sandbox', isSimulated: true, archivedAt: '2026-12-01T00:00:00Z' }),
      makeItem('cancelled-arch', 'CANCELLED', { archivedAt: '2026-12-01T00:00:00Z' }),
      makeItem('unsettled-arch', 'PURCHASE_REPORTED', {
        mode: 'pilot',
        buyerId: 'buyer',
        isParticipant: true,
        yourShareCents: 1000,
        nonBuyerRequiredCents: 1000,
        externalReportedCents: 0,
        yourExternalReportedCents: 0,
        archivedAt: '2026-12-01T00:00:00Z',
      }),
      makeItem('active', 'NEGOTIATING', { isParticipant: true, yourDecisionType: null }),
    ];

    const active = groupDashboardItems(items, { filter: 'all', currentUserId: 'u1' });
    expect(active.counts.all).toBe(2);
    expect(active.counts.archived).toBe(3);
    expect(active.counts.completed).toBe(0);
    expect(active.counts.cancelled).toBe(0);
    expect(active.sections.flatMap(s => s.items.map(i => i.item.id)).sort()).toEqual(['active', 'unsettled-arch']);

    const archived = groupDashboardItems(items, { filter: 'archived', currentUserId: 'u1' });
    expect(archived.sections.flatMap(s => s.items.map(i => i.item.id)).sort()).toEqual([
      'cancelled-arch',
      'settled-arch',
      'unsettled-arch',
    ]);
  });
});
