import { z } from 'zod';

/**
 * Privacy-conscious pilot analytics contracts and pure funnel aggregation.
 *
 * Strictly excludes PII (email, name, IP, user agent, passwords), free-text
 * notes/receipts, and financial credentials (card/bank data).
 * Sandbox events are always tracked separately and never count as pilot purchases.
 */

export const analyticsEventNameSchema = z.enum([
  'group_activated',
  'proposal_created',
  'proposal_approved',
  'checkout_opened',
  'purchase_reported',
  'sandbox_settled',
  'receipt_created',
  'receipt_claims_completed',
  'receipt_split_confirmed',
  'receipt_reimbursement_reported',
]);
export type AnalyticsEventName = z.infer<typeof analyticsEventNameSchema>;

export const analyticsModeSchema = z.enum(['none', 'sandbox', 'pilot']);
export type AnalyticsMode = z.infer<typeof analyticsModeSchema>;

const analyticsIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid analytics identifier');

export const analyticsEventKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9:_-]+$/, 'Invalid analytics event key');

function validateEventInvariants(
  event: {
    eventName: AnalyticsEventName;
    mode: AnalyticsMode;
    proposalId?: string | null;
    receiptId?: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (event.eventName === 'sandbox_settled' && event.mode !== 'sandbox') {
    ctx.addIssue({
      code: 'custom',
      path: ['mode'],
      message: 'sandbox_settled events must use sandbox mode',
    });
  }
  if (event.eventName === 'purchase_reported' && event.mode !== 'pilot') {
    ctx.addIssue({
      code: 'custom',
      path: ['mode'],
      message: 'purchase_reported events must use pilot mode',
    });
  }
  if (event.eventName === 'checkout_opened' && event.mode === 'none') {
    ctx.addIssue({
      code: 'custom',
      path: ['mode'],
      message: 'checkout_opened events must specify pilot or sandbox mode',
    });
  }
  const receiptEvent = event.eventName.startsWith('receipt_');
  if (receiptEvent && !event.receiptId) {
    ctx.addIssue({ code: 'custom', path: ['receiptId'], message: `${event.eventName} events require a receiptId` });
  }
  if (receiptEvent && event.proposalId) {
    ctx.addIssue({ code: 'custom', path: ['proposalId'], message: 'Receipt events cannot include a proposalId' });
  }
  if (!receiptEvent && event.receiptId) {
    ctx.addIssue({ code: 'custom', path: ['receiptId'], message: 'Proposal events cannot include a receiptId' });
  }
  if (!receiptEvent && event.eventName !== 'group_activated' && !event.proposalId) {
    ctx.addIssue({
      code: 'custom',
      path: ['proposalId'],
      message: `${event.eventName} events require a proposalId`,
    });
  }
}

export const analyticsEventInputSchema = z
  .object({
    eventKey: analyticsEventKeySchema,
    eventName: analyticsEventNameSchema,
    mode: analyticsModeSchema,
    groupId: analyticsIdSchema,
    proposalId: analyticsIdSchema.nullable().optional(),
    receiptId: analyticsIdSchema.nullable().optional(),
    versionId: analyticsIdSchema.nullable().optional(),
    occurredAt: z.iso.datetime().optional(),
  })
  .strict()
  .superRefine(validateEventInvariants);

export type AnalyticsEventInput = z.infer<typeof analyticsEventInputSchema>;

export const analyticsEventRowSchema = z
  .object({
    id: analyticsIdSchema.optional(),
    eventKey: analyticsEventKeySchema,
    eventName: analyticsEventNameSchema,
    mode: analyticsModeSchema,
    groupId: analyticsIdSchema,
    proposalId: analyticsIdSchema.nullable(),
    receiptId: analyticsIdSchema.nullable().optional(),
    versionId: analyticsIdSchema.nullable(),
    occurredAt: z.iso.datetime(),
  })
  .strict();

export type AnalyticsEventRow = z.infer<typeof analyticsEventRowSchema>;

/** Deterministic deduplication key scoped to event name, mode, and entity ID. */
export function makeAnalyticsEventKey(
  eventName: AnalyticsEventName,
  mode: AnalyticsMode,
  entityId: string,
): string {
  const validEventName = analyticsEventNameSchema.parse(eventName);
  const validMode = analyticsModeSchema.parse(mode);
  const validEntityId = analyticsIdSchema.parse(entityId);
  return `${validEventName}:${validMode}:${validEntityId}`;
}

export type FunnelRatio = {
  numerator: number;
  denominator: number;
  rate: number | null;
};

function makeFunnelRatio(numerator: number, denominator: number): FunnelRatio {
  if (denominator <= 0) {
    return { numerator, denominator: 0, rate: null };
  }
  return {
    numerator,
    denominator,
    rate: numerator / denominator,
  };
}

export type PilotFunnel = {
  totalUniqueEvents: number;
  duplicateEventsIgnored: number;
  /** Distinct groups that onboarded at least two members in addition to their owner. */
  groupsActivated: number;
  /** Distinct activated groups that created at least one proposal. */
  activatedGroupsWithProposal: number;
  /** Distinct proposals created. */
  proposalsCreated: number;
  proposalsSubmitted: number;
  /** Distinct proposals that received unanimous approval. */
  proposalsApproved: number;
  /** Distinct proposals with a pilot-mode checkout_opened event. */
  pilotCheckoutOpened: number;
  /** Distinct proposals with a pilot-mode purchase_reported event. */
  pilotPurchasesReported: number;
  /** Distinct proposals with a sandbox-mode sandbox_settled event (never counted as pilot purchase). */
  sandboxSettled: number;
  sandboxCheckoutOpened: number;
  receiptExpensesCreated: number;
  receiptClaimsCompleted: number;
  receiptSplitsConfirmed: number;
  receiptReimbursementsReported: number;
  groupsWithReceiptRepeatUse: number;
  cohort: {
    startAt: string | null;
    endAt: string | null;
  };
  metrics: {
    /** Denominator: groupsActivated */
    activatedGroupProposalRate: FunnelRatio;
    /** Denominator: observed proposals submitted for approval. */
    proposalApprovalRate: FunnelRatio;
    /** Denominator: proposalsApproved */
    approvedToPilotCheckoutRate: FunnelRatio;
    /** Denominator: proposalsApproved */
    approvedToPilotPurchaseRate: FunnelRatio;
    /** Denominator: groups with a reported pilot purchase. */
    repeatWithin30DaysRate: FunnelRatio;
    /** Denominator: groups with at least one recorded receipt expense. */
    receiptRepeatUseRate: FunnelRatio;
  };
};

/**
 * Computes PRD §8 pilot funnel metrics from raw analytics event rows.
 *
 * - Deduplicates strictly by `eventKey` so duplicate records never inflate counts or ratios.
 * - Counts sandbox settlements separately from pilot purchases.
 * - Returns `rate: null` whenever a denominator is 0 (never `NaN` or `Infinity`).
 */
export function computePilotFunnel(
  events: readonly AnalyticsEventRow[],
  submittedProposalIds: ReadonlySet<string>,
  activationTimes: ReadonlyMap<string, string> = new Map(),
): PilotFunnel {
  const seenKeys = new Set<string>();
  let duplicateEventsIgnored = 0;

  const activatedAt = new Map([...activationTimes].map(([id, date]) => [id, Date.parse(date)]));
  const createdProposalIds = new Set<string>();
  const approvedProposalIds = new Set<string>();
  const pilotCheckoutProposalIds = new Set<string>();
  const pilotPurchaseProposalIds = new Set<string>();
  const sandboxSettledProposalIds = new Set<string>();
  const sandboxCheckoutProposalIds = new Set<string>();
  const proposalDatesByGroup = new Map<string, number[]>();
  const firstPurchaseByGroup = new Map<string, number>();
  const receiptIds = new Set<string>();
  const receiptClaimVersions = new Set<string>();
  const receiptSplitVersions = new Set<string>();
  const receiptReportKeys = new Set<string>();
  const receiptIdsByGroup = new Map<string, Set<string>>();

  let minMs = Infinity;
  let maxMs = -Infinity;
  let startAt: string | null = null;
  let endAt: string | null = null;

  for (const event of events) {
    if (seenKeys.has(event.eventKey)) {
      duplicateEventsIgnored += 1;
      continue;
    }
    seenKeys.add(event.eventKey);

    const parsedMs = Date.parse(event.occurredAt);
    if (Number.isFinite(parsedMs)) {
      if (parsedMs < minMs) {
        minMs = parsedMs;
        startAt = event.occurredAt;
      }
      if (parsedMs > maxMs) {
        maxMs = parsedMs;
        endAt = event.occurredAt;
      }
    }

    const proposalKey = event.proposalId ?? event.eventKey;

    if (event.eventName.startsWith('receipt_')) {
      if (!event.receiptId) continue;
      if (event.eventName === 'receipt_created') {
        receiptIds.add(event.receiptId);
        const groupReceipts = receiptIdsByGroup.get(event.groupId) ?? new Set<string>();
        groupReceipts.add(event.receiptId);
        receiptIdsByGroup.set(event.groupId, groupReceipts);
      } else if (event.eventName === 'receipt_claims_completed') {
        receiptClaimVersions.add(event.eventKey);
      } else if (event.eventName === 'receipt_split_confirmed') {
        receiptSplitVersions.add(event.eventKey);
      } else if (event.eventName === 'receipt_reimbursement_reported') {
        receiptReportKeys.add(event.eventKey);
      }
      continue;
    }

    switch (event.eventName) {
      case 'group_activated':
        if (Number.isFinite(parsedMs) && parsedMs < (activatedAt.get(event.groupId) ?? Infinity)) {
          activatedAt.set(event.groupId, parsedMs);
        }
        break;
      case 'proposal_created':
        createdProposalIds.add(proposalKey);
        if (Number.isFinite(parsedMs)) {
          const dates = proposalDatesByGroup.get(event.groupId) ?? [];
          dates.push(parsedMs);
          proposalDatesByGroup.set(event.groupId, dates);
        }
        break;
      case 'proposal_approved':
        approvedProposalIds.add(proposalKey);
        break;
      case 'checkout_opened':
        if (event.mode === 'pilot') {
          pilotCheckoutProposalIds.add(proposalKey);
        } else if (event.mode === 'sandbox') {
          sandboxCheckoutProposalIds.add(proposalKey);
        }
        break;
      case 'purchase_reported':
        if (event.mode === 'pilot') {
          pilotPurchaseProposalIds.add(proposalKey);
          if (Number.isFinite(parsedMs) && parsedMs < (firstPurchaseByGroup.get(event.groupId) ?? Infinity)) {
            firstPurchaseByGroup.set(event.groupId, parsedMs);
          }
        }
        break;
      case 'sandbox_settled':
        if (event.mode === 'sandbox') {
          sandboxSettledProposalIds.add(proposalKey);
        }
        break;
    }
  }

  let activatedGroupsWithProposal = 0;
  for (const [groupId, activation] of activatedAt) {
    if (proposalDatesByGroup.get(groupId)?.some(date => date >= activation)) {
      activatedGroupsWithProposal += 1;
    }
  }

  const groupsActivated = activatedAt.size;
  const proposalsCreated = createdProposalIds.size;
  const submitted = new Set([...createdProposalIds].filter(id => submittedProposalIds.has(id)));
  const proposalsApproved = approvedProposalIds.size;
  const pilotCheckoutOpened = pilotCheckoutProposalIds.size;
  const pilotPurchasesReported = pilotPurchaseProposalIds.size;
  const sandboxSettled = sandboxSettledProposalIds.size;
  const receiptExpensesCreated = receiptIds.size;
  const receiptClaimsCompleted = receiptClaimVersions.size;
  const receiptSplitsConfirmed = receiptSplitVersions.size;
  const receiptReimbursementsReported = receiptReportKeys.size;
  const groupsWithReceiptRepeatUse = [...receiptIdsByGroup.values()].filter(ids => ids.size > 1).length;
  const groupsWithReceipts = receiptIdsByGroup.size;
  const repeatWindow = 30 * 24 * 60 * 60 * 1000;
  let groupsWithRepeat = 0;
  for (const [groupId, firstPurchase] of firstPurchaseByGroup) {
    if (proposalDatesByGroup.get(groupId)?.some(date => date > firstPurchase && date <= firstPurchase + repeatWindow)) {
      groupsWithRepeat += 1;
    }
  }

  const countMatching = (events: Set<string>, denominator: Set<string>) =>
    [...events].filter(id => denominator.has(id)).length;

  return {
    totalUniqueEvents: seenKeys.size,
    duplicateEventsIgnored,
    groupsActivated,
    activatedGroupsWithProposal,
    proposalsCreated,
    proposalsSubmitted: submitted.size,
    proposalsApproved,
    pilotCheckoutOpened,
    pilotPurchasesReported,
    sandboxSettled,
    sandboxCheckoutOpened: sandboxCheckoutProposalIds.size,
    receiptExpensesCreated,
    receiptClaimsCompleted,
    receiptSplitsConfirmed,
    receiptReimbursementsReported,
    groupsWithReceiptRepeatUse,
    cohort: {
      startAt,
      endAt,
    },
    metrics: {
      activatedGroupProposalRate: makeFunnelRatio(activatedGroupsWithProposal, groupsActivated),
      proposalApprovalRate: makeFunnelRatio(countMatching(approvedProposalIds, submitted), submitted.size),
      approvedToPilotCheckoutRate: makeFunnelRatio(countMatching(pilotCheckoutProposalIds, approvedProposalIds), proposalsApproved),
      approvedToPilotPurchaseRate: makeFunnelRatio(countMatching(pilotPurchaseProposalIds, approvedProposalIds), proposalsApproved),
      repeatWithin30DaysRate: makeFunnelRatio(groupsWithRepeat, firstPurchaseByGroup.size),
      receiptRepeatUseRate: makeFunnelRatio(groupsWithReceiptRepeatUse, groupsWithReceipts),
    },
  };
}
