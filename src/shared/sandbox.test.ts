import { describe, expect, it } from 'vitest';
import {
  cancelFundingSchema,
  completeRefundsSchema,
  contributionParamsSchema,
  deriveFundingSummary,
  idempotencyKeySchema,
  isFundingLockedStatus,
  requiredPrefundingCents,
  settlePendingSchema,
  simulateContributionSchema,
  startFundingSchema,
  type FundingEventRecord,
  type LedgerEntryRecord,
} from './sandbox.js';

const PROPOSAL_ID = '11111111-1111-4111-8111-111111111111';
const VERSION_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_VERSION_ID = '33333333-3333-4333-8333-333333333333';
const BUYER = 'user-buyer';
const ALICE = 'user-alice';
const BOB = 'user-bob';
const CAROL = 'user-carol';

function makeEventAndEntry(opts: {
  id: string;
  contributionId: string;
  userId: string;
  eventType: FundingEventRecord['eventType'];
  amountCents: number;
  createdAt: string;
  proposalId?: string;
  versionId?: string;
  reason?: string | null;
}): { event: FundingEventRecord; entry: LedgerEntryRecord } {
  const proposalId = opts.proposalId ?? PROPOSAL_ID;
  const versionId = opts.versionId ?? VERSION_ID;
  const mapping: Record<
    FundingEventRecord['eventType'],
    { entryKind: LedgerEntryRecord['entryKind']; direction: LedgerEntryRecord['direction'] }
  > = {
    pending: { entryKind: 'deposit_pending', direction: 'memo' },
    succeeded: { entryKind: 'deposit_succeeded', direction: 'credit' },
    failed: { entryKind: 'deposit_failed', direction: 'memo' },
    refund_pending: { entryKind: 'refund_pending', direction: 'memo' },
    refunded: { entryKind: 'refund_succeeded', direction: 'debit' },
  };
  const { entryKind, direction } = mapping[opts.eventType];
  return {
    event: {
      id: opts.id,
      proposalId,
      versionId,
      contributionId: opts.contributionId,
      userId: opts.userId,
      providerRef: `sim_ref_${opts.id}`,
      eventType: opts.eventType,
      amountCents: opts.amountCents,
      currency: 'USD',
      environment: 'sandbox',
      isSimulated: true,
      reason: opts.reason ?? null,
      createdBy: opts.userId,
      createdAt: opts.createdAt,
    },
    entry: {
      id: `le-${opts.id}`,
      proposalId,
      versionId,
      contributionId: opts.contributionId,
      eventId: opts.id,
      userId: opts.userId,
      entryKind,
      direction,
      amountCents: opts.amountCents,
      currency: 'USD',
      environment: 'sandbox',
      isSimulated: true,
      createdAt: opts.createdAt,
    },
  };
}

const canonicalShares = [
  { userId: BUYER, amountCents: 3000 },
  { userId: ALICE, amountCents: 3000 },
  { userId: BOB, amountCents: 2500 },
  { userId: CAROL, amountCents: 1500 },
];

function baseInput(overrides: Partial<Parameters<typeof deriveFundingSummary>[0]> = {}) {
  return {
    proposalId: PROPOSAL_ID,
    versionId: VERSION_ID,
    version: 2,
    status: 'AWAITING_FUNDING',
    totalCents: 10000,
    buyerId: BUYER,
    shares: canonicalShares,
    fundingStartedAt: '2026-12-23T12:00:00.000Z',
    fundingExpiresAt: '2026-12-26T12:00:00.000Z',
    cancelledAt: null,
    expiredAt: null,
    events: [] as FundingEventRecord[],
    ledgerEntries: [] as LedgerEntryRecord[],
    ...overrides,
  };
}

describe('requiredPrefundingCents', () => {
  it('computes total minus buyer share for normal, zero, and full buyer shares', () => {
    expect(requiredPrefundingCents(10000, 3000)).toBe(7000);
    expect(requiredPrefundingCents(10000, 0)).toBe(10000);
    expect(requiredPrefundingCents(10000, 10000)).toBe(0);
    expect(requiredPrefundingCents(0, 0)).toBe(0);
  });

  it('rejects buyer share exceeding total and negative or fractional amounts', () => {
    expect(() => requiredPrefundingCents(5000, 5001)).toThrow('Buyer share cannot exceed approved total');
    expect(() => requiredPrefundingCents(-1, 0)).toThrow();
    expect(() => requiredPrefundingCents(100, -1)).toThrow();
    expect(() => requiredPrefundingCents(100.5, 50)).toThrow();
    expect(() => requiredPrefundingCents(100, 50.25)).toThrow();
  });
});

describe('isFundingLockedStatus', () => {
  it.each([
    'AWAITING_FUNDING',
    'READY_FOR_CHECKOUT',
    'REFUND_PENDING',
    'CANCELLED',
    'EXPIRED',
    'REFUNDED',
  ])('returns true for locked status %s', status => {
    expect(isFundingLockedStatus(status)).toBe(true);
  });

  it.each(['DRAFT', 'NEGOTIATING', 'APPROVED', 'UNKNOWN', ''])('returns false for unlocked status %s', status => {
    expect(isFundingLockedStatus(status)).toBe(false);
  });
});

describe('deriveFundingSummary', () => {
  it('exempts designated buyer and computes required amount for partial funding', () => {
    const alice = makeEventAndEntry({
      id: 'ev-1',
      contributionId: 'c-alice-1',
      userId: ALICE,
      eventType: 'succeeded',
      amountCents: 3000,
      createdAt: '2026-12-23T12:01:00.000Z',
    });

    const summary = deriveFundingSummary(
      baseInput({ events: [alice.event], ledgerEntries: [alice.entry] }),
    );

    expect(summary.environment).toBe('sandbox');
    expect(summary.isSimulated).toBe(true);
    expect(summary.currency).toBe('USD');
    expect(summary.requiredCents).toBe(7000);
    expect(summary.availableCents).toBe(3000);
    expect(summary.pendingCents).toBe(0);
    expect(summary.remainingCents).toBe(4000);
    expect(summary.checkoutEligible).toBe(false);
    expect(summary.checkoutBlockReason).toContain('$40.00');

    const buyerRow = summary.members.find(m => m.userId === BUYER)!;
    expect(buyerRow).toMatchObject({
      isBuyer: true,
      shareCents: 3000,
      requiredCents: 0,
      availableCents: 0,
      state: 'buyer_exempt',
    });
    expect(summary.members.find(m => m.userId === ALICE)?.state).toBe('succeeded');
    expect(summary.members.find(m => m.userId === BOB)?.state).toBe('not_started');
  });

  it('excludes pending and failed contributions from availableCents', () => {
    const alicePending = makeEventAndEntry({
      id: 'ev-1',
      contributionId: 'c-alice-1',
      userId: ALICE,
      eventType: 'pending',
      amountCents: 3000,
      createdAt: '2026-12-23T12:01:00.000Z',
      reason: 'Pending clearance',
    });
    const bobFailed = makeEventAndEntry({
      id: 'ev-2',
      contributionId: 'c-bob-1',
      userId: BOB,
      eventType: 'failed',
      amountCents: 2500,
      createdAt: '2026-12-23T12:02:00.000Z',
      reason: 'Simulated decline',
    });

    const summary = deriveFundingSummary(
      baseInput({
        events: [alicePending.event, bobFailed.event],
        ledgerEntries: [alicePending.entry, bobFailed.entry],
      }),
    );

    expect(summary.availableCents).toBe(0);
    expect(summary.pendingCents).toBe(3000);
    expect(summary.remainingCents).toBe(7000);
    expect(summary.checkoutEligible).toBe(false);
    expect(summary.members.find(m => m.userId === ALICE)).toMatchObject({
      state: 'pending',
      pendingCents: 3000,
      activeContributionId: 'c-alice-1',
    });
    expect(summary.members.find(m => m.userId === BOB)).toMatchObject({
      state: 'failed',
      availableCents: 0,
      pendingCents: 0,
      lastReason: 'Simulated decline',
    });
  });

  it('counts pending once settled to succeeded and handles retry after failure', () => {
    const alicePending = makeEventAndEntry({
      id: 'ev-1',
      contributionId: 'c-alice-1',
      userId: ALICE,
      eventType: 'pending',
      amountCents: 3000,
      createdAt: '2026-12-23T12:01:00.000Z',
    });
    const aliceSettled = makeEventAndEntry({
      id: 'ev-2',
      contributionId: 'c-alice-1',
      userId: ALICE,
      eventType: 'succeeded',
      amountCents: 3000,
      createdAt: '2026-12-23T12:02:00.000Z',
    });
    const bobFailed = makeEventAndEntry({
      id: 'ev-3',
      contributionId: 'c-bob-1',
      userId: BOB,
      eventType: 'failed',
      amountCents: 2500,
      createdAt: '2026-12-23T12:03:00.000Z',
    });
    const bobRetry = makeEventAndEntry({
      id: 'ev-4',
      contributionId: 'c-bob-2',
      userId: BOB,
      eventType: 'succeeded',
      amountCents: 2500,
      createdAt: '2026-12-23T12:04:00.000Z',
    });
    const carol = makeEventAndEntry({
      id: 'ev-5',
      contributionId: 'c-carol-1',
      userId: CAROL,
      eventType: 'succeeded',
      amountCents: 1500,
      createdAt: '2026-12-23T12:05:00.000Z',
    });

    const summary = deriveFundingSummary(
      baseInput({
        status: 'READY_FOR_CHECKOUT',
        events: [alicePending.event, aliceSettled.event, bobFailed.event, bobRetry.event, carol.event],
        ledgerEntries: [alicePending.entry, aliceSettled.entry, bobFailed.entry, bobRetry.entry, carol.entry],
      }),
    );

    expect(summary.availableCents).toBe(7000);
    expect(summary.pendingCents).toBe(0);
    expect(summary.remainingCents).toBe(0);
    expect(summary.checkoutEligible).toBe(true);
    expect(summary.checkoutBlockReason).toBeNull();
    expect(summary.members.find(m => m.userId === ALICE)?.activeContributionId).toBeNull();
    expect(summary.members.find(m => m.userId === BOB)?.state).toBe('succeeded');
  });

  it('subtracts refunded debits from availableCents and tracks refund_pending state', () => {
    const alicePaid = makeEventAndEntry({
      id: 'ev-1',
      contributionId: 'c-alice-1',
      userId: ALICE,
      eventType: 'succeeded',
      amountCents: 3000,
      createdAt: '2026-12-23T12:01:00.000Z',
    });
    const aliceRefundPending = makeEventAndEntry({
      id: 'ev-2',
      contributionId: 'c-alice-1',
      userId: ALICE,
      eventType: 'refund_pending',
      amountCents: 3000,
      createdAt: '2026-12-23T12:02:00.000Z',
    });
    const bobPaid = makeEventAndEntry({
      id: 'ev-3',
      contributionId: 'c-bob-1',
      userId: BOB,
      eventType: 'succeeded',
      amountCents: 2500,
      createdAt: '2026-12-23T12:01:00.000Z',
    });
    const bobRefunded = makeEventAndEntry({
      id: 'ev-4',
      contributionId: 'c-bob-1',
      userId: BOB,
      eventType: 'refunded',
      amountCents: 2500,
      createdAt: '2026-12-23T12:03:00.000Z',
    });

    const summary = deriveFundingSummary(
      baseInput({
        status: 'REFUND_PENDING',
        events: [alicePaid.event, aliceRefundPending.event, bobPaid.event, bobRefunded.event],
        ledgerEntries: [alicePaid.entry, aliceRefundPending.entry, bobPaid.entry, bobRefunded.entry],
      }),
    );

    expect(summary.availableCents).toBe(3000);
    expect(summary.refundedCents).toBe(2500);
    expect(summary.checkoutEligible).toBe(false);
    expect(summary.members.find(m => m.userId === ALICE)?.state).toBe('refund_pending');
    expect(summary.members.find(m => m.userId === BOB)).toMatchObject({
      availableCents: 0,
      refundedCents: 2500,
      state: 'refunded',
    });
  });

  it('supports $0 required prefunding when buyer covers 100% of total', () => {
    const summary = deriveFundingSummary(
      baseInput({
        status: 'READY_FOR_CHECKOUT',
        totalCents: 5000,
        shares: [
          { userId: BUYER, amountCents: 5000 },
          { userId: ALICE, amountCents: 0 },
        ],
      }),
    );

    expect(summary.requiredCents).toBe(0);
    expect(summary.availableCents).toBe(0);
    expect(summary.remainingCents).toBe(0);
    expect(summary.checkoutEligible).toBe(true);
    expect(summary.members.find(m => m.userId === ALICE)?.state).toBe('succeeded');
  });

  it('ignores events and ledger entries belonging to other proposals or versions', () => {
    const staleVersion = makeEventAndEntry({
      id: 'ev-stale',
      contributionId: 'c-stale',
      userId: ALICE,
      eventType: 'succeeded',
      amountCents: 3000,
      versionId: OTHER_VERSION_ID,
      createdAt: '2026-12-23T12:00:00.000Z',
    });
    const otherProposal = makeEventAndEntry({
      id: 'ev-other',
      contributionId: 'c-other',
      userId: BOB,
      eventType: 'succeeded',
      amountCents: 2500,
      proposalId: '44444444-4444-4444-8444-444444444444',
      createdAt: '2026-12-23T12:00:00.000Z',
    });

    const summary = deriveFundingSummary(
      baseInput({
        events: [staleVersion.event, otherProposal.event],
        ledgerEntries: [staleVersion.entry, otherProposal.entry],
      }),
    );

    expect(summary.availableCents).toBe(0);
    expect(summary.events).toHaveLength(0);
    expect(summary.ledgerEntries).toHaveLength(0);
  });

  it('requires exact equality between availableCents and requiredCents for checkout eligibility', () => {
    const a = makeEventAndEntry({
      id: 'ev-1',
      contributionId: 'c-a',
      userId: ALICE,
      eventType: 'succeeded',
      amountCents: 3000,
      createdAt: '2026-12-23T12:01:00.000Z',
    });
    const b = makeEventAndEntry({
      id: 'ev-2',
      contributionId: 'c-b',
      userId: BOB,
      eventType: 'succeeded',
      amountCents: 2500,
      createdAt: '2026-12-23T12:02:00.000Z',
    });
    const cShort = makeEventAndEntry({
      id: 'ev-3',
      contributionId: 'c-c1',
      userId: CAROL,
      eventType: 'succeeded',
      amountCents: 1499,
      createdAt: '2026-12-23T12:03:00.000Z',
    });

    const shortSummary = deriveFundingSummary(
      baseInput({
        status: 'READY_FOR_CHECKOUT',
        events: [a.event, b.event, cShort.event],
        ledgerEntries: [a.entry, b.entry, cShort.entry],
      }),
    );
    expect(shortSummary.checkoutEligible).toBe(false);

    const cOver = makeEventAndEntry({
      id: 'ev-4',
      contributionId: 'c-c2',
      userId: CAROL,
      eventType: 'succeeded',
      amountCents: 2,
      createdAt: '2026-12-23T12:04:00.000Z',
    });
    const overSummary = deriveFundingSummary(
      baseInput({
        status: 'READY_FOR_CHECKOUT',
        events: [a.event, b.event, cShort.event, cOver.event],
        ledgerEntries: [a.entry, b.entry, cShort.entry, cOver.entry],
      }),
    );
    expect(overSummary.availableCents).toBe(7001);
    expect(overSummary.checkoutEligible).toBe(false);

    const approvedSummary = deriveFundingSummary(baseInput({ status: 'APPROVED' }));
    expect(approvedSummary.checkoutEligible).toBe(false);
  });
});

describe('strict sandbox Zod schemas', () => {
  const validKey = 'idem_key:abc-123';

  it('accepts valid payloads and valid UUID params', () => {
    expect(startFundingSchema.safeParse({ expectedVersion: 1, idempotencyKey: validKey }).success).toBe(true);
    expect(
      simulateContributionSchema.safeParse({ expectedVersion: 1, outcome: 'succeeded', idempotencyKey: validKey })
        .success,
    ).toBe(true);
    expect(
      settlePendingSchema.safeParse({ expectedVersion: 1, outcome: 'failed', idempotencyKey: validKey }).success,
    ).toBe(true);
    expect(
      cancelFundingSchema.safeParse({ expectedVersion: 1, idempotencyKey: validKey, simulateDelayedRefund: true })
        .success,
    ).toBe(true);
    expect(completeRefundsSchema.safeParse({ expectedVersion: 1, idempotencyKey: validKey }).success).toBe(true);
    expect(
      contributionParamsSchema.safeParse({ id: PROPOSAL_ID, contributionId: VERSION_ID }).success,
    ).toBe(true);
  });

  it('rejects spoofed balance, status, simulation flags, and raw card data', () => {
    expect(
      simulateContributionSchema.safeParse({
        expectedVersion: 1,
        outcome: 'succeeded',
        idempotencyKey: validKey,
        isSimulated: false,
      }).success,
    ).toBe(false);
    expect(
      simulateContributionSchema.safeParse({
        expectedVersion: 1,
        outcome: 'succeeded',
        idempotencyKey: validKey,
        balanceCents: 99999,
      }).success,
    ).toBe(false);
    expect(
      startFundingSchema.safeParse({
        expectedVersion: 1,
        idempotencyKey: validKey,
        status: 'READY_FOR_CHECKOUT',
      }).success,
    ).toBe(false);
    expect(
      simulateContributionSchema.safeParse({
        expectedVersion: 1,
        outcome: 'succeeded',
        idempotencyKey: validKey,
        cardNumber: '4242424242424242',
      }).success,
    ).toBe(false);
  });

  it.each(['short', '', 'bad key with spaces', 'bad$key!chars', 'a'.repeat(129)])(
    'rejects invalid idempotency key %j',
    key => {
      expect(idempotencyKeySchema.safeParse(key).success).toBe(false);
    },
  );
});
