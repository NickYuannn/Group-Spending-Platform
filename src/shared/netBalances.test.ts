import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deriveGroupNetBalances,
  netBalancesQuerySchema,
  sha256Hex,
  type NetBalanceObligationInput,
} from './netBalances.js';

const members = [
  { userId: 'alice', displayName: 'Alice' },
  { userId: 'bob', displayName: 'Bob' },
  { userId: 'carol', displayName: 'Carol' },
];

function obligation(overrides: Partial<NetBalanceObligationInput> & Pick<NetBalanceObligationInput, 'id' | 'fromUserId' | 'toUserId' | 'owedCents'>): NetBalanceObligationInput {
  return {
    kind: 'purchase',
    groupId: 'group-1',
    currency: 'USD',
    mode: 'reported',
    isDemo: false,
    isGuest: false,
    title: 'Shared expense',
    date: '2026-12-01',
    version: 1,
    events: [],
    ...overrides,
  };
}

describe('netBalancesQuerySchema', () => {
  it('defaults mode to reported and rejects unknown params', () => {
    expect(netBalancesQuerySchema.parse({})).toEqual({ mode: 'reported' });
    expect(netBalancesQuerySchema.parse({ mode: 'sandbox' })).toEqual({ mode: 'sandbox' });
    expect(netBalancesQuerySchema.safeParse({ mode: 'pilot' }).success).toBe(false);
    expect(netBalancesQuerySchema.safeParse({ extra: '1' }).success).toBe(false);
  });
});

describe('sha256Hex', () => {
  it('matches node:crypto SHA-256 exactly', () => {
    for (const sample of ['', 'abc', 'group-net-balances-v1', 'a'.repeat(200), 'héllo · — …']) {
      expect(sha256Hex(sample)).toBe(createHash('sha256').update(sample, 'utf8').digest('hex'));
    }
  });
});

describe('deriveGroupNetBalances', () => {
  it('computes the bilateral rent/internet offset with totals conservation', () => {
    const result = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        // Alice fronted rent so Bob owes Alice $500.00
        obligation({ id: 'rent-1', kind: 'purchase', title: 'Rent', fromUserId: 'bob', toUserId: 'alice', owedCents: 50000 }),
        // Bob paid internet so Alice owes Bob $40.00
        obligation({ id: 'net-1', kind: 'receipt', title: 'Internet', fromUserId: 'alice', toUserId: 'bob', owedCents: 4000 }),
      ],
    });

    expect(result.currency).toBe('USD');
    expect(result.bankVerified).toBe(false);
    expect(result.isSimulated).toBe(false);
    expect(result.offsetsDeferred).toBe(true);
    expect(result.totals).toEqual({
      grossOwedCents: 54000,
      grossReceivableCents: 54000,
      netSumCents: 0,
      selfReportedPendingCents: 0,
      disputedCents: 0,
    });

    const alice = result.members.find(m => m.userId === 'alice')!;
    const bob = result.members.find(m => m.userId === 'bob')!;
    expect(alice).toMatchObject({ grossOwedCents: 4000, grossReceivableCents: 50000, netCents: 46000 });
    expect(bob).toMatchObject({ grossOwedCents: 50000, grossReceivableCents: 4000, netCents: -46000 });

    expect(result.bilateralSuggestions).toHaveLength(1);
    const suggestion = result.bilateralSuggestions[0];
    expect(suggestion).toMatchObject({
      suggestionOnly: true,
      userAId: 'alice',
      userBId: 'bob',
      grossAToBCents: 4000,
      grossBToACents: 50000,
      offsetCents: 4000,
      netFromUserId: 'bob',
      netToUserId: 'alice',
      netAmountCents: 46000,
    });
    expect(suggestion.obligationIds.map(o => o.id).sort()).toEqual(['net-1', 'rent-1']);
    expect(suggestion.snapshotFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('handles equal bilateral balances with zero residual net payment', () => {
    const result = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({ id: 'o1', fromUserId: 'alice', toUserId: 'bob', owedCents: 2500 }),
        obligation({ id: 'o2', fromUserId: 'bob', toUserId: 'alice', owedCents: 2500 }),
      ],
    });
    expect(result.bilateralSuggestions[0]).toMatchObject({
      suggestionOnly: true,
      offsetCents: 2500,
      netFromUserId: null,
      netToUserId: null,
      netAmountCents: 0,
    });
    expect(result.totals.netSumCents).toBe(0);
  });

  it('handles asymmetric custom cents accurately across multiple cycles', () => {
    const result = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({ id: 'a1', date: '2026-10-01', fromUserId: 'alice', toUserId: 'bob', owedCents: 334 }),
        obligation({ id: 'a2', date: '2026-11-01', fromUserId: 'alice', toUserId: 'bob', owedCents: 667 }),
        obligation({ id: 'b1', date: '2026-11-15', fromUserId: 'bob', toUserId: 'alice', owedCents: 334 }),
      ],
    });
    expect(result.totals.grossOwedCents).toBe(result.totals.grossReceivableCents);
    expect(result.totals.netSumCents).toBe(0);
    expect(result.bilateralSuggestions).toHaveLength(1);
    expect(result.bilateralSuggestions[0]).toMatchObject({
      grossAToBCents: 1001,
      grossBToACents: 334,
      offsetCents: 334,
      netFromUserId: 'alice',
      netToUserId: 'bob',
      netAmountCents: 667,
    });
    expect(result.bilateralSuggestions[0].obligationIds).toHaveLength(3);
  });

  it('separates partial confirmed, self-reported pending, disputed, and refunded events and invalidates fingerprints', () => {
    const base = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({ id: 'rent', fromUserId: 'bob', toUserId: 'alice', owedCents: 10000 }),
        obligation({ id: 'net', kind: 'receipt', fromUserId: 'alice', toUserId: 'bob', owedCents: 4000 }),
      ],
    });
    const baseFp = base.bilateralSuggestions[0].snapshotFingerprint;

    // Partial confirmed payment reduces remaining & changes fingerprint
    const partial = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({
          id: 'rent',
          fromUserId: 'bob',
          toUserId: 'alice',
          owedCents: 10000,
          events: [{ seq: 1, eventType: 'confirmed', direction: 'credit', amountCents: 3000, note: null, createdAt: '2026-12-02T00:00:00.000Z' }],
        }),
        obligation({ id: 'net', kind: 'receipt', fromUserId: 'alice', toUserId: 'bob', owedCents: 4000 }),
      ],
    });
    expect(partial.bilateralSuggestions[0]).toMatchObject({
      grossAToBCents: 4000,
      grossBToACents: 7000,
      offsetCents: 4000,
      netAmountCents: 3000,
    });
    expect(partial.bilateralSuggestions[0].snapshotFingerprint).not.toBe(baseFp);

    // Self-reported pending payment is excluded from bilateral nettable amount
    const reported = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({
          id: 'rent',
          fromUserId: 'bob',
          toUserId: 'alice',
          owedCents: 10000,
          events: [{ seq: 2, eventType: 'reported', direction: 'memo', amountCents: 8000, note: null, createdAt: '2026-12-03T00:00:00.000Z' }],
        }),
        obligation({ id: 'net', kind: 'receipt', fromUserId: 'alice', toUserId: 'bob', owedCents: 4000 }),
      ],
    });
    expect(reported.totals.selfReportedPendingCents).toBe(8000);
    expect(reported.bilateralSuggestions[0]).toMatchObject({
      grossAToBCents: 4000,
      grossBToACents: 2000,
      offsetCents: 2000,
      netFromUserId: 'alice',
      netToUserId: 'bob',
      netAmountCents: 2000,
    });

    // Disputed payment is excluded from bilateral netting completely when covering full remaining
    const disputed = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({
          id: 'rent',
          fromUserId: 'bob',
          toUserId: 'alice',
          owedCents: 10000,
          events: [
            { seq: 1, eventType: 'reported', direction: 'memo', amountCents: 10000, note: null, createdAt: '2026-12-02T00:00:00.000Z' },
            { seq: 2, eventType: 'disputed', direction: 'memo', amountCents: 10000, note: null, createdAt: '2026-12-03T00:00:00.000Z' },
          ],
        }),
        obligation({ id: 'net', kind: 'receipt', fromUserId: 'alice', toUserId: 'bob', owedCents: 4000 }),
      ],
    });
    expect(disputed.totals.disputedCents).toBe(10000);
    expect(disputed.bilateralSuggestions).toEqual([]);

    // Full confirm followed by manual refund reopens confirmedRemainingCents and enables suggestion again
    const refunded = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({
          id: 'rent',
          fromUserId: 'bob',
          toUserId: 'alice',
          owedCents: 10000,
          events: [
            { seq: 1, eventType: 'confirmed', direction: 'credit', amountCents: 10000, note: null, createdAt: '2026-12-02T00:00:00.000Z' },
            { seq: 2, eventType: 'refunded', direction: 'debit', amountCents: 2500, note: null, createdAt: '2026-12-03T00:00:00.000Z' },
          ],
        }),
        obligation({ id: 'net', kind: 'receipt', fromUserId: 'alice', toUserId: 'bob', owedCents: 4000 }),
      ],
    });
    expect(refunded.bilateralSuggestions[0]).toMatchObject({
      grossAToBCents: 4000,
      grossBToACents: 2500,
      offsetCents: 2500,
      netFromUserId: 'alice',
      netToUserId: 'bob',
      netAmountCents: 1500,
    });
  });

  it('invalidates snapshotFingerprint when version or lastEventSeq changes', () => {
    const v1 = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({ id: 'o1', version: 1, fromUserId: 'alice', toUserId: 'bob', owedCents: 2000 }),
        obligation({ id: 'o2', version: 1, fromUserId: 'bob', toUserId: 'alice', owedCents: 1000 }),
      ],
    });
    const v2 = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({ id: 'o1', version: 2, fromUserId: 'alice', toUserId: 'bob', owedCents: 2000 }),
        obligation({ id: 'o2', version: 1, fromUserId: 'bob', toUserId: 'alice', owedCents: 1000 }),
      ],
    });
    const seqChanged = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        obligation({
          id: 'o1',
          version: 1,
          fromUserId: 'alice',
          toUserId: 'bob',
          owedCents: 2000,
          events: [{ seq: 5, eventType: 'corrected', direction: 'credit', amountCents: 0, note: null, createdAt: '2026-12-03T00:00:00.000Z' }],
        }),
        obligation({ id: 'o2', version: 1, fromUserId: 'bob', toUserId: 'alice', owedCents: 1000 }),
      ],
    });

    expect(v2.snapshotFingerprint).not.toBe(v1.snapshotFingerprint);
    expect(v2.bilateralSuggestions[0].snapshotFingerprint).not.toBe(v1.bilateralSuggestions[0].snapshotFingerprint);
    expect(seqChanged.snapshotFingerprint).not.toBe(v1.snapshotFingerprint);
  });

  it('produces zero multi-party suggestions for a 3-way A->B->C->A cycle', () => {
    const result = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members,
      obligations: [
        obligation({ id: 'ab', fromUserId: 'alice', toUserId: 'bob', owedCents: 3000 }),
        obligation({ id: 'bc', fromUserId: 'bob', toUserId: 'carol', owedCents: 3000 }),
        obligation({ id: 'ca', fromUserId: 'carol', toUserId: 'alice', owedCents: 3000 }),
      ],
    });
    expect(result.bilateralSuggestions).toEqual([]);
    expect(result.totals).toMatchObject({
      grossOwedCents: 9000,
      grossReceivableCents: 9000,
      netSumCents: 0,
    });
    expect(result.members.every(m => m.netCents === 0)).toBe(true);
  });

  it('strictly isolates groupId, currency, mode, demo offers, pending commitments, and guest obligations', () => {
    const result = deriveGroupNetBalances({
      groupId: 'group-1',
      mode: 'reported',
      members: members.slice(0, 2),
      obligations: [
        // Matching pair in reported USD
        obligation({ id: 'ok1', fromUserId: 'alice', toUserId: 'bob', owedCents: 1000 }),
        obligation({ id: 'ok2', fromUserId: 'bob', toUserId: 'alice', owedCents: 400 }),
        // Excluded: wrong group
        obligation({ id: 'other-group', groupId: 'group-2', fromUserId: 'bob', toUserId: 'alice', owedCents: 5000 }),
        // Excluded: non-USD currency
        obligation({ id: 'eur', currency: 'EUR', fromUserId: 'bob', toUserId: 'alice', owedCents: 5000 }),
        // Excluded: sandbox mode
        obligation({ id: 'sbx', mode: 'sandbox', fromUserId: 'bob', toUserId: 'alice', owedCents: 5000 }),
        // Excluded: demo offer in reported mode
        obligation({ id: 'demo', isDemo: true, fromUserId: 'bob', toUserId: 'alice', owedCents: 5000 }),
        // Isolated guest obligation
        obligation({ id: 'guest-1', isGuest: true, fromUserId: null, toUserId: 'alice', owedCents: 2200 }),
      ],
      pendingCommitments: [
        { kind: 'purchase', id: 'p1', groupId: 'group-1', currency: 'USD', mode: 'reported', amountCents: 9900 },
        { kind: 'purchase', id: 'p2', groupId: 'group-1', currency: 'USD', mode: 'sandbox', amountCents: 7700 },
        { kind: 'purchase', id: 'p3', groupId: 'group-2', currency: 'USD', mode: 'reported', amountCents: 6600 },
      ],
    });

    expect(result.obligations.map(o => o.id).sort()).toEqual(['ok1', 'ok2']);
    expect(result.bilateralSuggestions[0]).toMatchObject({
      grossAToBCents: 1000,
      grossBToACents: 400,
      offsetCents: 400,
      netAmountCents: 600,
    });
    expect(result.guestObligations).toEqual({
      count: 1,
      confirmedRemainingCents: 2200,
      selfReportedPendingCents: 0,
      disputedCents: 0,
    });
    expect(result.pendingCommitments).toEqual({ count: 1, totalCents: 9900 });
    expect(result.totals.netSumCents).toBe(0);
  });
});
