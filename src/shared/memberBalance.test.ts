import { describe, expect, it } from 'vitest';
import type { MinimalReimbursementEvent } from './settlement.js';
import { deriveMemberBalance, type BilateralObligation } from './memberBalance.js';

const VIEWER = 'u-viewer';
const MEMBER = 'u-member';

const ev = (
  eventType: MinimalReimbursementEvent['eventType'],
  amountCents: number,
  seq: number,
): MinimalReimbursementEvent => ({
  eventType,
  direction: 'credit',
  amountCents,
  note: null,
  createdAt: `2027-03-${String(seq).padStart(2, '0')}T00:00:00.000Z`,
});

const obligation = (overrides: Partial<BilateralObligation> = {}): BilateralObligation => ({
  kind: 'purchase',
  id: 'p1',
  title: 'Groceries',
  date: '2027-03-01',
  version: 1,
  fromUserId: VIEWER,
  toUserId: MEMBER,
  owedCents: 3_000,
  events: [],
  ...overrides,
});

describe('deriveMemberBalance', () => {
  it('nets owed $30 against receivable $45 to $15 receivable by the viewer', () => {
    const result = deriveMemberBalance({
      viewerId: VIEWER,
      memberId: MEMBER,
      obligations: [
        obligation({ id: 'owe', fromUserId: VIEWER, toUserId: MEMBER, owedCents: 3_000 }),
        obligation({ id: 'recv', fromUserId: MEMBER, toUserId: VIEWER, owedCents: 4_500 }),
      ],
    });
    expect(result.viewerOwesOutstandingCents).toBe(3_000);
    expect(result.memberOwesOutstandingCents).toBe(4_500);
    expect(result.netCents).toBe(1_500);
    expect(result.netDirection).toBe('member_owes_viewer');
    expect(result.settled).toBe(false);
  });

  it('reports equal nonzero gross as net zero but NOT settled', () => {
    const result = deriveMemberBalance({
      viewerId: VIEWER,
      memberId: MEMBER,
      obligations: [
        obligation({ id: 'a', fromUserId: VIEWER, toUserId: MEMBER, owedCents: 2_000 }),
        obligation({ id: 'b', fromUserId: MEMBER, toUserId: VIEWER, owedCents: 2_000 }),
      ],
    });
    expect(result.netCents).toBe(0);
    expect(result.netDirection).toBe('even');
    expect(result.settled).toBe(false);
    expect(result.viewerOwesOutstandingCents).toBe(2_000);
    expect(result.memberOwesOutstandingCents).toBe(2_000);
  });

  it('is settled only when both gross outstanding sides are zero', () => {
    const result = deriveMemberBalance({
      viewerId: VIEWER,
      memberId: MEMBER,
      obligations: [
        obligation({ id: 'paid', fromUserId: VIEWER, toUserId: MEMBER, owedCents: 3_000, events: [ev('confirmed', 3_000, 1)] }),
      ],
    });
    expect(result.viewerOwesOutstandingCents).toBe(0);
    expect(result.settled).toBe(true);
    expect(result.confirmedSentCents).toBe(3_000);
  });

  it('counts only recipient-confirmed inflow as cash flow, not reported or disputed', () => {
    const result = deriveMemberBalance({
      viewerId: VIEWER,
      memberId: MEMBER,
      obligations: [
        // Viewer owes member: a reported-but-unconfirmed payment stays pending, not sent.
        obligation({ id: 'reported', fromUserId: VIEWER, toUserId: MEMBER, owedCents: 3_000, events: [ev('reported', 3_000, 1)] }),
        // Member owes viewer: confirmed $20 of $50 is received cash flow; remainder outstanding.
        obligation({ id: 'partial', fromUserId: MEMBER, toUserId: VIEWER, owedCents: 5_000, events: [ev('confirmed', 2_000, 2)] }),
        // Member owes viewer: disputed stays out of cash flow and nets as outstanding.
        obligation({ id: 'disputed', fromUserId: MEMBER, toUserId: VIEWER, owedCents: 1_000, events: [ev('reported', 1_000, 3), ev('disputed', 0, 4)] }),
      ],
    });
    expect(result.confirmedSentCents).toBe(0);
    expect(result.viewerOwesPendingCents).toBe(3_000);
    expect(result.viewerOwesOutstandingCents).toBe(3_000);
    expect(result.confirmedReceivedCents).toBe(2_000);
    expect(result.memberOwesOutstandingCents).toBe(3_000 + 1_000);
    expect(result.memberOwesDisputedCents).toBe(1_000);
  });

  it('accounts for a confirmed refund returned to the viewer', () => {
    const result = deriveMemberBalance({
      viewerId: VIEWER,
      memberId: MEMBER,
      obligations: [
        obligation({
          id: 'refunded', fromUserId: VIEWER, toUserId: MEMBER, owedCents: 3_000,
          events: [ev('confirmed', 3_000, 1), ev('refunded', 3_000, 2)],
        }),
      ],
    });
    expect(result.confirmedSentCents).toBe(3_000);
    expect(result.refundedToViewerCents).toBe(3_000);
    // Net confirmed is zero after refund, so the obligation is outstanding again.
    expect(result.viewerOwesOutstandingCents).toBe(3_000);
    expect(result.settled).toBe(false);
  });

  it('ignores obligations that do not involve exactly this pair', () => {
    const result = deriveMemberBalance({
      viewerId: VIEWER,
      memberId: MEMBER,
      obligations: [
        obligation({ id: 'other', fromUserId: VIEWER, toUserId: 'u-third', owedCents: 9_999 }),
        obligation({ id: 'self', fromUserId: VIEWER, toUserId: VIEWER, owedCents: 9_999 }),
        obligation({ id: 'mine', fromUserId: VIEWER, toUserId: MEMBER, owedCents: 1_000 }),
      ],
    });
    expect(result.viewerOwesOutstandingCents).toBe(1_000);
    expect(result.memberOwesOutstandingCents).toBe(0);
  });
});
