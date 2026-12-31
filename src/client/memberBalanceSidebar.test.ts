import { describe, expect, it } from 'vitest';
import type { NetBalancesResponse } from '../shared/netBalances.js';
import { bilateralBalancesByMember } from './ContextSidebar.js';
import { memberNetSummary } from './MemberBalanceDetail.js';

const VIEWER = 'u-viewer';

function balances(obligations: Partial<NetBalancesResponse['obligations'][number]>[]): NetBalancesResponse {
  return {
    groupId: 'g1', mode: 'reported', currency: 'USD', bankVerified: false, isSimulated: false,
    offsetsDeferred: true, disclaimer: '', groupName: 'G', archivedAt: null,
    totals: { grossOwedCents: 0, grossReceivableCents: 0, netSumCents: 0, selfReportedPendingCents: 0, disputedCents: 0 },
    members: [], bilateralSuggestions: [],
    pendingCommitments: { count: 0, totalCents: 0 },
    guestObligations: { count: 0, confirmedRemainingCents: 0, selfReportedPendingCents: 0, disputedCents: 0 },
    snapshotFingerprint: 'fp',
    obligations: obligations.map((ob, i) => ({
      kind: 'purchase', id: `o${i}`, title: 'T', date: '2027-03-01', version: 1,
      fromUserId: 'x', toUserId: 'y', owedCents: 0, confirmedRemainingCents: 0,
      selfReportedPendingCents: 0, disputedCents: 0, status: 'UNPAID', lastEventSeq: 0, ...ob,
    })),
  };
}

describe('bilateralBalancesByMember', () => {
  it('derives viewer-perspective outstanding net per member from confirmed-remaining', () => {
    const result = bilateralBalancesByMember(balances([
      { fromUserId: 'u-bob', toUserId: VIEWER, confirmedRemainingCents: 4_500 },
      { fromUserId: VIEWER, toUserId: 'u-bob', confirmedRemainingCents: 3_000 },
      { fromUserId: 'u-carol', toUserId: VIEWER, confirmedRemainingCents: 1_000 },
    ]), VIEWER);
    expect(result.get('u-bob')).toMatchObject({
      memberOwesViewerCents: 4_500, viewerOwesMemberCents: 3_000, netCents: 1_500,
      netDirection: 'member_owes_viewer', settled: false,
    });
    expect(result.get('u-carol')).toMatchObject({ netCents: 1_000, netDirection: 'member_owes_viewer' });
  });

  it('reports equal nonzero gross as net zero but not settled', () => {
    const result = bilateralBalancesByMember(balances([
      { fromUserId: 'u-bob', toUserId: VIEWER, confirmedRemainingCents: 2_000 },
      { fromUserId: VIEWER, toUserId: 'u-bob', confirmedRemainingCents: 2_000 },
    ]), VIEWER);
    expect(result.get('u-bob')).toMatchObject({ netCents: 0, netDirection: 'even', settled: false });
  });

  it('ignores obligations that do not involve the viewer and zero-remaining items', () => {
    const result = bilateralBalancesByMember(balances([
      { fromUserId: 'u-bob', toUserId: 'u-carol', confirmedRemainingCents: 5_000 },
      { fromUserId: VIEWER, toUserId: 'u-bob', confirmedRemainingCents: 0 },
    ]), VIEWER);
    expect(result.has('u-carol')).toBe(false);
    expect(result.get('u-bob')).toBeUndefined();
  });

  it('returns an empty map when balances are null', () => {
    expect(bilateralBalancesByMember(null, VIEWER).size).toBe(0);
  });
});

describe('memberNetSummary', () => {
  const base = { viewerOwesOutstandingCents: 0, memberOwesOutstandingCents: 0 };
  it('phrases each direction from the viewer perspective', () => {
    expect(memberNetSummary({ ...base, netCents: 1_500, netDirection: 'member_owes_viewer', settled: false, memberOwesOutstandingCents: 1_500 }, 'Alex'))
      .toBe('Alex owes you $15.00 net');
    expect(memberNetSummary({ ...base, netCents: -1_500, netDirection: 'viewer_owes_member', settled: false, viewerOwesOutstandingCents: 1_500 }, 'Alex'))
      .toBe('You owe Alex $15.00 net');
    expect(memberNetSummary({ ...base, netCents: 0, netDirection: 'even', settled: false, viewerOwesOutstandingCents: 2_000, memberOwesOutstandingCents: 2_000 }, 'Alex'))
      .toBe('Net $0 · gross outstanding both ways');
    expect(memberNetSummary({ ...base, netCents: 0, netDirection: 'even', settled: true }, 'Alex')).toBe('Settled');
  });
});
