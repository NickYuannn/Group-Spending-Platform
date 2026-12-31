import { z } from 'zod';
import { groupSpendingModes } from './groupSpending.js';
import {
  deriveObligationState,
  type MinimalReimbursementEvent,
} from './settlement.js';

/**
 * Shared, pure bilateral balance derivation for the interactive member balance detail (#140).
 *
 * Given the obligations strictly between the viewer and one other member (already scoped and
 * loaded by the server using the authoritative #113 selectors), this computes the viewer's
 * perspective: gross outstanding each way, net with direction, and historical recipient-confirmed
 * cash flow sent and received. It performs no I/O and derives every amount from the same
 * `deriveObligationState` used by settlement, so it never introduces a second source of truth.
 *
 * Outstanding stock (what is still owed now) is kept strictly separate from historical cash flow
 * (confirmed payments already made). Reported-but-unconfirmed and disputed amounts never count as
 * cash flow; only recipient-confirmed inflow and confirmed refunds do.
 */

export const memberBalanceQuerySchema = z.strictObject({
  mode: z.enum(groupSpendingModes).default('reported'),
});
export type MemberBalanceQuery = z.infer<typeof memberBalanceQuerySchema>;

/** One obligation strictly between the viewer and the selected member. */
export type BilateralObligation = {
  kind: 'purchase' | 'receipt';
  id: string;
  title: string;
  date: string;
  version: number;
  /** Debtor user id (bare, not a participant key). */
  fromUserId: string;
  /** Creditor user id (bare). */
  toUserId: string;
  owedCents: number;
  events: readonly MinimalReimbursementEvent[];
};

export type MemberBalanceResult = {
  viewerId: string;
  memberId: string;
  currency: 'USD';
  bankVerified: false;
  /** Outstanding stock: confirmed-remaining the viewer owes the member. */
  viewerOwesOutstandingCents: number;
  /** Outstanding stock: confirmed-remaining the member owes the viewer. */
  memberOwesOutstandingCents: number;
  /** Self-reported-but-unconfirmed amounts, kept out of outstanding and net. */
  viewerOwesPendingCents: number;
  memberOwesPendingCents: number;
  /** Disputed amounts, kept separate. */
  viewerOwesDisputedCents: number;
  memberOwesDisputedCents: number;
  /** Net = memberOwes - viewerOwes (positive: member owes viewer; negative: viewer owes member). */
  netCents: number;
  netDirection: 'member_owes_viewer' | 'viewer_owes_member' | 'even';
  /**
   * Settled only when both gross outstanding sides are zero. Equal nonzero gross on both sides is
   * net zero but NOT settled.
   */
  settled: boolean;
  /** Historical cash flow: recipient-confirmed payments the viewer sent to the member. */
  confirmedSentCents: number;
  /** Historical cash flow: recipient-confirmed payments the viewer received from the member. */
  confirmedReceivedCents: number;
  /** Confirmed refunds returned to the viewer (on obligations the viewer owed the member). */
  refundedToViewerCents: number;
  /** Confirmed refunds the viewer returned (on obligations the member owed the viewer). */
  refundedByViewerCents: number;
};

/** Wire shape returned by `GET /api/groups/:id/members/:memberId/balance`. */
export type MemberBalanceResponse = MemberBalanceResult & {
  memberName: string;
  mode: MemberBalanceQuery['mode'];
  isSimulated: boolean;
  disclaimer: string;
};

/**
 * Aggregate the viewer's bilateral balance with one member from obligations strictly between the
 * two. Obligations not involving exactly this pair, or self-referential ones, are ignored.
 */
export function deriveMemberBalance(input: {
  viewerId: string;
  memberId: string;
  obligations: readonly BilateralObligation[];
}): MemberBalanceResult {
  const { viewerId, memberId } = input;

  let viewerOwesOutstandingCents = 0;
  let memberOwesOutstandingCents = 0;
  let viewerOwesPendingCents = 0;
  let memberOwesPendingCents = 0;
  let viewerOwesDisputedCents = 0;
  let memberOwesDisputedCents = 0;
  let confirmedSentCents = 0;
  let confirmedReceivedCents = 0;
  let refundedToViewerCents = 0;
  let refundedByViewerCents = 0;

  for (const obligation of input.obligations) {
    const viewerIsDebtor = obligation.fromUserId === viewerId && obligation.toUserId === memberId;
    const memberIsDebtor = obligation.fromUserId === memberId && obligation.toUserId === viewerId;
    if (!viewerIsDebtor && !memberIsDebtor) continue;

    const owed = Math.max(0, Math.trunc(obligation.owedCents));
    const metrics = deriveObligationState(owed, obligation.events);
    const outstanding = metrics.outstandingCents;
    const pending = Math.max(0, metrics.reportedCents - metrics.confirmedCents);
    const disputed = metrics.status === 'DISPUTED' ? Math.max(0, outstanding) : 0;
    const confirmed = Math.max(0, metrics.confirmedCents);
    const refunded = Math.max(0, metrics.refundedCents);

    if (viewerIsDebtor) {
      viewerOwesOutstandingCents += outstanding;
      viewerOwesPendingCents += pending;
      viewerOwesDisputedCents += disputed;
      // The viewer paid the member: confirmed inflow to the member is money the viewer sent.
      confirmedSentCents += confirmed;
      // A refund on an obligation the viewer owed returns money to the viewer.
      refundedToViewerCents += refunded;
    } else {
      memberOwesOutstandingCents += outstanding;
      memberOwesPendingCents += pending;
      memberOwesDisputedCents += disputed;
      // The member paid the viewer: confirmed inflow to the viewer is money the viewer received.
      confirmedReceivedCents += confirmed;
      refundedByViewerCents += refunded;
    }
  }

  const netCents = memberOwesOutstandingCents - viewerOwesOutstandingCents;
  const netDirection = netCents > 0
    ? 'member_owes_viewer'
    : netCents < 0
      ? 'viewer_owes_member'
      : 'even';
  const settled = viewerOwesOutstandingCents === 0 && memberOwesOutstandingCents === 0;

  return {
    viewerId,
    memberId,
    currency: 'USD',
    bankVerified: false,
    viewerOwesOutstandingCents,
    memberOwesOutstandingCents,
    viewerOwesPendingCents,
    memberOwesPendingCents,
    viewerOwesDisputedCents,
    memberOwesDisputedCents,
    netCents,
    netDirection,
    settled,
    confirmedSentCents,
    confirmedReceivedCents,
    refundedToViewerCents,
    refundedByViewerCents,
  };
}
