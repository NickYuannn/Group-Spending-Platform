import { z } from 'zod';
import { centsSchema, type Share } from './allocation.js';

export const SANDBOX_ENVIRONMENT = 'sandbox' as const;
export const FUNDING_CURRENCY = 'USD' as const;
export const DEFAULT_FUNDING_TTL_MS = 72 * 60 * 60 * 1000;

export const ACTIVE_FUNDING_STATUSES = [
  'AWAITING_FUNDING',
  'READY_FOR_CHECKOUT',
  'REFUND_PENDING',
] as const;

export const TERMINAL_FUNDING_STATUSES = [
  'CANCELLED',
  'EXPIRED',
  'REFUNDED',
] as const;

export const FUNDING_LOCKED_STATUSES = [
  ...ACTIVE_FUNDING_STATUSES,
  ...TERMINAL_FUNDING_STATUSES,
] as const;

export function isFundingLockedStatus(status: string): boolean {
  return (FUNDING_LOCKED_STATUSES as readonly string[]).includes(status);
}

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9:_-]+$/, 'Invalid idempotency key');

export const fundingEventTypeSchema = z.enum([
  'pending',
  'succeeded',
  'failed',
  'refund_pending',
  'refunded',
]);
export type FundingEventType = z.infer<typeof fundingEventTypeSchema>;

export const ledgerEntryKindSchema = z.enum([
  'deposit_pending',
  'deposit_succeeded',
  'deposit_failed',
  'refund_pending',
  'refund_succeeded',
]);
export type LedgerEntryKind = z.infer<typeof ledgerEntryKindSchema>;

export const ledgerDirectionSchema = z.enum(['credit', 'debit', 'memo']);
export type LedgerDirection = z.infer<typeof ledgerDirectionSchema>;

export const memberFundingStateSchema = z.enum([
  'buyer_exempt',
  'not_started',
  'pending',
  'failed',
  'succeeded',
  'refund_pending',
  'refunded',
]);
export type MemberFundingState = z.infer<typeof memberFundingStateSchema>;

export const simulatedOutcomeSchema = z.enum(['succeeded', 'pending', 'failed']);
export type SimulatedOutcome = z.infer<typeof simulatedOutcomeSchema>;

export const expectedVersionSchema = z.number().int().min(1).max(2147483646);

export const startFundingSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const simulateContributionSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    outcome: simulatedOutcomeSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const settlePendingSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    outcome: z.enum(['succeeded', 'failed']),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const cancelFundingSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
    simulateDelayedRefund: z.boolean().optional(),
  })
  .strict();

export const completeRefundsSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const contributionParamsSchema = z.object({
  id: z.uuid(),
  contributionId: z.uuid(),
});

export type FundingEventRecord = {
  id: string;
  proposalId: string;
  versionId: string;
  contributionId: string;
  userId: string;
  providerRef: string;
  eventType: FundingEventType;
  amountCents: number;
  currency: 'USD';
  environment: 'sandbox';
  isSimulated: true;
  reason: string | null;
  createdBy: string;
  createdAt: string;
};

export type LedgerEntryRecord = {
  id: string;
  proposalId: string;
  versionId: string;
  contributionId: string;
  eventId: string;
  userId: string;
  entryKind: LedgerEntryKind;
  direction: LedgerDirection;
  amountCents: number;
  currency: 'USD';
  environment: 'sandbox';
  isSimulated: true;
  createdAt: string;
};

export type MemberFundingStatus = {
  userId: string;
  shareCents: number;
  isBuyer: boolean;
  requiredCents: number;
  availableCents: number;
  pendingCents: number;
  refundedCents: number;
  state: MemberFundingState;
  activeContributionId: string | null;
  lastReason: string | null;
};

export type CheckoutEligibility = {
  eligible: boolean;
  reason: string;
  environment: 'sandbox';
  isSimulated: true;
  version: number;
  requiredCents: number;
  availableCents: number;
  pendingCents: number;
};

export type FundingSummary = {
  proposalId: string;
  versionId: string;
  version: number;
  status: string;
  environment: 'sandbox';
  isSimulated: true;
  currency: 'USD';
  totalCents: number;
  buyerId: string;
  buyerShareCents: number;
  requiredCents: number;
  availableCents: number;
  pendingCents: number;
  refundedCents: number;
  remainingCents: number;
  fundingStartedAt: string | null;
  fundingExpiresAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  checkoutEligible: boolean;
  checkoutBlockReason: string | null;
  members: MemberFundingStatus[];
  events: FundingEventRecord[];
  ledgerEntries: LedgerEntryRecord[];
};

export function requiredPrefundingCents(totalCents: number, buyerShareCents: number): number {
  const total = centsSchema.parse(totalCents);
  const buyerShare = centsSchema.parse(buyerShareCents);
  if (buyerShare > total) {
    throw new Error('Buyer share cannot exceed approved total');
  }
  return total - buyerShare;
}

export type DeriveFundingInput = {
  proposalId: string;
  versionId: string;
  version: number;
  status: string;
  totalCents: number;
  buyerId: string;
  shares: Share[];
  fundingStartedAt: string | null;
  fundingExpiresAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  events: FundingEventRecord[];
  ledgerEntries: LedgerEntryRecord[];
};

/**
 * Pure server-authoritative derivation of simulated funding availability.
 * Pending and failed events never contribute to availableCents.
 */
export function deriveFundingSummary(input: DeriveFundingInput): FundingSummary {
  const totalCents = centsSchema.parse(input.totalCents);
  const shareByUser = new Map(input.shares.map(share => [share.userId, centsSchema.parse(share.amountCents)]));
  if (shareByUser.size !== input.shares.length) {
    throw new Error('Allocation shares must not contain duplicate participants');
  }
  const shareSum = input.shares.reduce((sum, share) => sum + share.amountCents, 0);
  if (shareSum !== totalCents) {
    throw new Error('Allocation shares must sum exactly to approved total');
  }
  const buyerShareCents = shareByUser.get(input.buyerId);
  if (buyerShareCents === undefined) {
    throw new Error('Designated buyer must be an included participant');
  }

  const requiredCents = requiredPrefundingCents(totalCents, buyerShareCents);
  const versionEvents = input.events.filter(
    event => event.proposalId === input.proposalId && event.versionId === input.versionId,
  );
  const versionEntries = input.ledgerEntries.filter(
    entry => entry.proposalId === input.proposalId && entry.versionId === input.versionId,
  );

  const memberIds = Array.from(shareByUser.keys()).sort((a, b) => {
    const left = Array.from(a, ch => ch.codePointAt(0)!);
    const right = Array.from(b, ch => ch.codePointAt(0)!);
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    return left.length - right.length;
  });

  const members: MemberFundingStatus[] = memberIds.map(userId => {
    const shareCents = shareByUser.get(userId)!;
    const isBuyer = userId === input.buyerId;
    if (isBuyer) {
      return {
        userId,
        shareCents,
        isBuyer: true,
        requiredCents: 0,
        availableCents: 0,
        pendingCents: 0,
        refundedCents: 0,
        state: 'buyer_exempt',
        activeContributionId: null,
        lastReason: null,
      };
    }

    const userEntries = versionEntries.filter(entry => entry.userId === userId);
    const userEvents = versionEvents.filter(event => event.userId === userId);

    const grossSucceeded = userEntries
      .filter(entry => entry.entryKind === 'deposit_succeeded' && entry.direction === 'credit')
      .reduce((sum, entry) => sum + entry.amountCents, 0);
    const refundedCents = userEntries
      .filter(entry => entry.entryKind === 'refund_succeeded' && entry.direction === 'debit')
      .reduce((sum, entry) => sum + entry.amountCents, 0);
    const availableCents = Math.max(0, grossSucceeded - refundedCents);

    const latestByContribution = new Map<string, FundingEventRecord>();
    for (const event of userEvents) {
      latestByContribution.set(event.contributionId, event);
    }

    let pendingCents = 0;
    let pendingContributionId: string | null = null;
    let hasRefundPending = false;
    let hasRefunded = false;
    for (const event of latestByContribution.values()) {
      if (event.eventType === 'pending') {
        pendingCents += event.amountCents;
        pendingContributionId = event.contributionId;
      } else if (event.eventType === 'refund_pending') {
        hasRefundPending = true;
      } else if (event.eventType === 'refunded') {
        hasRefunded = true;
      }
    }

    const latestEvent = userEvents.length > 0 ? userEvents[userEvents.length - 1] : null;
    let state: MemberFundingState = 'not_started';
    if (availableCents >= shareCents && shareCents > 0 && !hasRefundPending) {
      state = 'succeeded';
    } else if (hasRefundPending) {
      state = 'refund_pending';
    } else if (pendingContributionId) {
      state = 'pending';
    } else if (latestEvent?.eventType === 'failed') {
      state = 'failed';
    } else if (hasRefunded && availableCents === 0) {
      state = 'refunded';
    } else if (shareCents === 0) {
      state = 'succeeded';
    }

    return {
      userId,
      shareCents,
      isBuyer: false,
      requiredCents: shareCents,
      availableCents,
      pendingCents,
      refundedCents,
      state,
      activeContributionId: pendingContributionId,
      lastReason: latestEvent?.reason ?? null,
    };
  });

  const availableCents = members.reduce((sum, member) => sum + member.availableCents, 0);
  const pendingCents = members.reduce((sum, member) => sum + member.pendingCents, 0);
  const refundedCents = members.reduce((sum, member) => sum + member.refundedCents, 0);
  const remainingCents = Math.max(0, requiredCents - availableCents);

  let checkoutBlockReason: string | null = null;
  if (input.status === 'APPROVED') {
    checkoutBlockReason = 'Sandbox funding has not started yet.';
  } else if (input.status === 'AWAITING_FUNDING') {
    checkoutBlockReason = `Waiting for simulated contributions ($${(remainingCents / 100).toFixed(2)} remaining).`;
  } else if (input.status === 'REFUND_PENDING') {
    checkoutBlockReason = 'Simulated refunds are still pending.';
  } else if (input.status === 'CANCELLED') {
    checkoutBlockReason = 'Sandbox funding was cancelled.';
  } else if (input.status === 'EXPIRED') {
    checkoutBlockReason = 'Sandbox funding window expired.';
  } else if (input.status === 'REFUNDED') {
    checkoutBlockReason = 'Simulated contributions were refunded.';
  } else if (input.status !== 'READY_FOR_CHECKOUT') {
    checkoutBlockReason = `Proposal is not ready for sandbox checkout (${input.status}).`;
  } else if (members.some(m => m.state === 'refund_pending')) {
    checkoutBlockReason = 'Simulated refunds are still pending.';
  } else if (availableCents !== requiredCents) {
    checkoutBlockReason = 'Simulated available funds do not match the required amount.';
  }

  return {
    proposalId: input.proposalId,
    versionId: input.versionId,
    version: input.version,
    status: input.status,
    environment: SANDBOX_ENVIRONMENT,
    isSimulated: true,
    currency: FUNDING_CURRENCY,
    totalCents,
    buyerId: input.buyerId,
    buyerShareCents,
    requiredCents,
    availableCents,
    pendingCents,
    refundedCents,
    remainingCents,
    fundingStartedAt: input.fundingStartedAt,
    fundingExpiresAt: input.fundingExpiresAt,
    cancelledAt: input.cancelledAt,
    expiredAt: input.expiredAt,
    checkoutEligible: checkoutBlockReason === null,
    checkoutBlockReason,
    members,
    events: versionEvents,
    ledgerEntries: versionEntries,
  };
}
