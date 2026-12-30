import { z } from 'zod';
import { expectedVersionSchema, idempotencyKeySchema } from './sandbox.js';
import {
  deriveObligationState,
  deriveReimbursementTotals,
  type ObligationMetrics,
  type ObligationStatus,
  type ReimbursementEventType,
  type ReimbursementDirection,
  type ReimbursementTotals,
} from './settlement.js';

export const NOTIFICATION_TYPES = [
  'payment_reported',
  'payment_confirmed',
  'payment_disputed',
  'unreviewed_report_reminder',
  'refund_requested',
  'refunded',
  'proposal_join_requested',
  'proposal_join_accepted',
  'proposal_join_rejected',
  'proposal_join_stale',
  'proposal_cancelled',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export const notificationTypeSchema = z.enum(NOTIFICATION_TYPES);

export const DEFAULT_REMINDER_AFTER_HOURS = 24;
export const MIN_REMINDER_AFTER_HOURS = 1;
export const MAX_REMINDER_AFTER_HOURS = 168;
export const MAX_EARLY_ACK_REASON_LENGTH = 300;
export const READINESS_NOT_BANK_VERIFIED_NOTICE =
  'Not bank-verified — readiness reflects participant reports and manual buyer confirmations only.';
export const SANDBOX_ISOLATED_NOTICE =
  'Sandbox simulation — isolated from real manual purchase readiness and reminders.';

export const APPROVED_READINESS_STATUSES = [
  'APPROVED',
  'CHECKOUT_OPENED',
  'PURCHASE_REPORTED',
  'EXTERNAL_SETTLEMENT_REPORTED',
] as const;

export function isApprovedReadinessStatus(status: string): boolean {
  return (APPROVED_READINESS_STATUSES as readonly string[]).includes(status);
}

export const acknowledgeEarlyPurchaseSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
    reason: z
      .string()
      .trim()
      .max(MAX_EARLY_ACK_REASON_LENGTH)
      .transform(value => (value.length === 0 ? undefined : value))
      .optional(),
  })
  .strict();

export const updateNotificationPreferencesSchema = z
  .object({
    paymentActivityEnabled: z.boolean().optional(),
    reminderEnabled: z.boolean().optional(),
    reminderAfterHours: z
      .number()
      .int()
      .min(MIN_REMINDER_AFTER_HOURS)
      .max(MAX_REMINDER_AFTER_HOURS)
      .optional(),
  })
  .strict()
  .refine(
    value =>
      value.paymentActivityEnabled !== undefined
      || value.reminderEnabled !== undefined
      || value.reminderAfterHours !== undefined,
    'At least one preference field is required',
  );

export type NotificationPreferenceView = {
  paymentActivityEnabled: boolean;
  reminderEnabled: boolean;
  reminderAfterHours: number;
  updatedAt: string | null;
};

export type InAppNotificationView = {
  id: string;
  proposalId: string | null;
  versionId: string | null;
  type: NotificationType;
  dedupeKey: string;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
};

export type PurchaseEarlyAckView = {
  id: string;
  seq: number;
  proposalId: string;
  versionId: string;
  buyerUserId: string;
  outstandingCents: number;
  unpaidCount: number;
  disputedCount: number;
  partialCount: number;
  reportedUnconfirmedCount: number;
  reason: string | null;
  acknowledgedAt: string;
};

export type ReadinessParticipantInput = {
  participantId: string;
  userId: string | null;
  displayName: string;
  kind: 'registered' | 'guest';
  amountCents: number | null;
};

export type ReadinessEventInput = {
  id: string;
  seq: number;
  versionId: string | null;
  payerParticipantId: string;
  recipientSnapshotId: string | null;
  eventType: ReimbursementEventType;
  direction: ReimbursementDirection;
  amountCents: number;
  note: string | null;
  createdAt: string;
};

export type ReadinessObligationView = ObligationMetrics & {
  participantId: string;
  userId: string | null;
  displayName: string;
  kind: 'registered' | 'guest';
  status: ObligationStatus;
  disputeNote: string | null;
  refundRequestNote: string | null;
  lastEventAt: string | null;
  bankVerified: false;
  unreviewedReportEventId: string | null;
  unreviewedReportSince: string | null;
  isReminderEligible: boolean;
};

export type PriceOrDestinationChangeView = {
  hasChange: boolean;
  priceChanged: boolean;
  versionChanged: boolean;
  destinationChanged: boolean;
  previousTotalCents: number | null;
  currentTotalCents: number | null;
  deltaCents: number | null;
  priorVersionIds: string[];
  priorReportedCents: number;
  priorConfirmedCents: number;
  currentRecipientSnapshotId: string | null;
  eventRecipientSnapshotIds: string[];
  requiresReapproval: boolean;
  requiresReconciliation: boolean;
  notice: string | null;
};

export type ReadinessDerivation = {
  subjectType: 'proposal';
  mode: 'sandbox' | 'pilot' | null;
  sandboxIsolated: boolean;
  bankVerified: false;
  notice: string;
  buyerShareCents: number;
  totals: ReimbursementTotals;
  obligations: ReadinessObligationView[];
  unpaidCount: number;
  disputedCount: number;
  partialCount: number;
  reportedUnconfirmedCount: number;
  confirmedCount: number;
  refundRequestedCount: number;
  refundedCount: number;
  unreviewedReportCount: number;
  reminderEligibleCount: number;
  isReadyToPurchase: boolean;
  needsEarlyPurchaseAck: boolean;
  priceOrDestinationChange: PriceOrDestinationChangeView;
};

export type ProposalReadinessSummary = ReadinessDerivation & {
  proposalId: string;
  versionId: string;
  version: number;
  item: string;
  status: string;
  buyerId: string | null;
  totalCents: number | null;
  recipientSnapshotId: string | null;
  reminderAfterHours: number;
  earlyAck: PurchaseEarlyAckView | null;
  earlyAckHistory: PurchaseEarlyAckView[];
  canAcknowledgeEarly: boolean;
};

export type DeriveReadinessInput = {
  status: string;
  mode: 'sandbox' | 'pilot' | null;
  versionId: string;
  totalCents: number | null;
  buyerId: string | null;
  participants: readonly ReadinessParticipantInput[];
  /** Events for the current version, ordered by monotonic seq ASC. */
  events: readonly ReadinessEventInput[];
  /** Optional events from earlier versions on the same proposal (never erased!). */
  priorVersionEvents?: readonly ReadinessEventInput[];
  /** Optional previous version total if the proposal was revised/reopened. */
  previousTotalCents?: number | null;
  /** Optional purchase record finalTotalCents if different from approved totalCents. */
  purchaseFinalTotalCents?: number | null;
  currentRecipientSnapshotId?: string | null;
  nowMs: number;
  reminderAfterHours?: number;
};

function findOldestUnreviewedReport(
  events: readonly ReadinessEventInput[],
): { eventId: string; createdAt: string } | null {
  let pending: { eventId: string; createdAt: string } | null = null;
  for (const event of events) {
    if (event.eventType === 'reported') {
      if (pending === null) {
        pending = { eventId: event.id, createdAt: event.createdAt };
      }
    } else if (
      event.eventType === 'confirmed'
      || event.eventType === 'recipient_recorded'
      || event.eventType === 'disputed'
      || event.eventType === 'refunded'
      || event.eventType === 'refund_requested'
    ) {
      pending = null;
    }
  }
  return pending;
}

export function isReportReminderDue(
  unreviewedReportSince: string | null,
  nowMs: number,
  reminderAfterHours = DEFAULT_REMINDER_AFTER_HOURS,
): boolean {
  if (!unreviewedReportSince) return false;
  const reportedMs = Date.parse(unreviewedReportSince);
  if (Number.isNaN(reportedMs)) return false;
  const thresholdMs = reminderAfterHours * 3_600_000;
  return nowMs - reportedMs >= thresholdMs;
}

export function buildReminderDedupeKey(
  proposalId: string,
  versionId: string,
  payerParticipantId: string,
  unreviewedReportEventId: string,
): string {
  return `reminder:${proposalId}:${versionId}:${payerParticipantId}:${unreviewedReportEventId}`;
}

export function buildEventNotificationDedupeKey(
  eventId: string,
  type: Exclude<NotificationType, 'unreviewed_report_reminder'>,
  userId: string,
): string {
  return `event:${eventId}:${type}:${userId}`;
}

export function formatReadinessUsd(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}$${dollars}.${rem}`;
}

function derivePriceOrDestinationChange(input: {
  status: string;
  versionId: string;
  totalCents: number | null;
  previousTotalCents?: number | null;
  purchaseFinalTotalCents?: number | null;
  currentRecipientSnapshotId?: string | null;
  events: readonly ReadinessEventInput[];
  priorVersionEvents: readonly ReadinessEventInput[];
}): PriceOrDestinationChangeView {
  const currentSnapshotId = input.currentRecipientSnapshotId ?? null;
  const priorVersionIds = Array.from(
    new Set(
      input.priorVersionEvents
        .map(e => e.versionId)
        .filter((id): id is string => id !== null && id !== input.versionId),
    ),
  );
  const versionChanged = priorVersionIds.length > 0;

  let priorReportedCents = 0;
  let priorConfirmedCents = 0;
  for (const event of input.priorVersionEvents) {
    if (event.eventType === 'reported') {
      priorReportedCents += event.amountCents;
    } else if (event.eventType === 'confirmed' || event.eventType === 'recipient_recorded') {
      priorConfirmedCents += event.amountCents;
    } else if (event.eventType === 'corrected') {
      priorConfirmedCents += event.direction === 'credit' ? event.amountCents : -event.amountCents;
    } else if (event.eventType === 'refunded') {
      priorConfirmedCents -= event.amountCents;
    }
  }

  const allEvents = [...input.priorVersionEvents, ...input.events];
  const eventRecipientSnapshotIds = Array.from(
    new Set(
      allEvents
        .map(e => e.recipientSnapshotId)
        .filter((id): id is string => id !== null),
    ),
  );
  const destinationChanged = eventRecipientSnapshotIds.some(
    id => currentSnapshotId === null || id !== currentSnapshotId,
  );

  const baselinePreviousTotal = input.previousTotalCents ?? null;
  const purchaseFinalMismatch =
    input.purchaseFinalTotalCents !== undefined
    && input.purchaseFinalTotalCents !== null
    && input.totalCents !== null
    && input.purchaseFinalTotalCents !== input.totalCents;
  const previousTotalChanged =
    baselinePreviousTotal !== null
    && input.totalCents !== null
    && baselinePreviousTotal !== input.totalCents;
  const priceChanged = purchaseFinalMismatch || (previousTotalChanged && (versionChanged || priorReportedCents > 0 || priorConfirmedCents !== 0));
  const previousTotalCents = purchaseFinalMismatch
    ? input.totalCents
    : previousTotalChanged
      ? baselinePreviousTotal
      : null;
  const currentTotalCents = purchaseFinalMismatch
    ? input.purchaseFinalTotalCents ?? null
    : input.totalCents;
  const deltaCents =
    priceChanged && previousTotalCents !== null && currentTotalCents !== null
      ? currentTotalCents - previousTotalCents
      : null;

  const hasChange = priceChanged || versionChanged || destinationChanged;
  const requiresReapproval = hasChange && !isApprovedReadinessStatus(input.status);
  const requiresReconciliation = versionChanged || destinationChanged || purchaseFinalMismatch;

  const reasons: string[] = [];
  if (priceChanged) reasons.push('total price changed');
  if (versionChanged) reasons.push('proposal version changed after prior payment activity');
  if (destinationChanged) reasons.push('recipient destination snapshot changed');

  const notice = hasChange
    ? `Reconciliation needed: ${reasons.join('; ')}. Prior reported and confirmed events remain preserved — do not erase existing debt or contributions.`
    : null;

  return {
    hasChange,
    priceChanged,
    versionChanged,
    destinationChanged,
    previousTotalCents,
    currentTotalCents,
    deltaCents,
    priorVersionIds,
    priorReportedCents,
    priorConfirmedCents,
    currentRecipientSnapshotId: currentSnapshotId,
    eventRecipientSnapshotIds,
    requiresReapproval,
    requiresReconciliation,
    notice,
  };
}

/**
 * Pure integer-cent derivation of manual purchase readiness, outstanding
 * balances, unreviewed report reminders, and price/destination changes.
 * Strictly isolates sandbox proposals and never claims bank-verified funds.
 */
export function deriveReadinessState(input: DeriveReadinessInput): ReadinessDerivation {
  const reminderAfterHours = input.reminderAfterHours ?? DEFAULT_REMINDER_AFTER_HOURS;
  const emptyTotals = deriveReimbursementTotals([]);
  const buyerShareCents = input.buyerId
    ? (input.participants.find(p => p.userId === input.buyerId)?.amountCents ?? 0)
    : 0;

  if (input.mode === 'sandbox') {
    return {
      subjectType: 'proposal',
      mode: 'sandbox',
      sandboxIsolated: true,
      bankVerified: false,
      notice: SANDBOX_ISOLATED_NOTICE,
      buyerShareCents,
      totals: emptyTotals,
      obligations: [],
      unpaidCount: 0,
      disputedCount: 0,
      partialCount: 0,
      reportedUnconfirmedCount: 0,
      confirmedCount: 0,
      refundRequestedCount: 0,
      refundedCount: 0,
      unreviewedReportCount: 0,
      reminderEligibleCount: 0,
      isReadyToPurchase: false,
      needsEarlyPurchaseAck: false,
      priceOrDestinationChange: {
        hasChange: false,
        priceChanged: false,
        versionChanged: false,
        destinationChanged: false,
        previousTotalCents: null,
        currentTotalCents: input.totalCents,
        deltaCents: null,
        priorVersionIds: [],
        priorReportedCents: 0,
        priorConfirmedCents: 0,
        currentRecipientSnapshotId: input.currentRecipientSnapshotId ?? null,
        eventRecipientSnapshotIds: [],
        requiresReapproval: false,
        requiresReconciliation: false,
        notice: null,
      },
    };
  }

  const eventsByPayer = new Map<string, ReadinessEventInput[]>();
  for (const event of input.events) {
    const list = eventsByPayer.get(event.payerParticipantId) ?? [];
    list.push(event);
    eventsByPayer.set(event.payerParticipantId, list);
  }

  const obligations: ReadinessObligationView[] = [];
  for (const participant of input.participants) {
    // Buyer's own share is NEVER an external transfer obligation.
    if (input.buyerId && participant.userId === input.buyerId) continue;
    const owedCents = participant.amountCents !== null && participant.amountCents >= 0
      ? participant.amountCents
      : 0;
    const payerEvents = eventsByPayer.get(participant.participantId) ?? [];
    const state = deriveObligationState(owedCents, payerEvents);
    const unreviewed = state.status === 'REPORTED'
      ? findOldestUnreviewedReport(payerEvents)
      : null;
    const isReminderEligible = unreviewed !== null
      && isReportReminderDue(unreviewed.createdAt, input.nowMs, reminderAfterHours);

    obligations.push({
      participantId: participant.participantId,
      userId: participant.userId,
      displayName: participant.displayName,
      kind: participant.kind,
      bankVerified: false,
      ...state,
      unreviewedReportEventId: unreviewed?.eventId ?? null,
      unreviewedReportSince: unreviewed?.createdAt ?? null,
      isReminderEligible,
    });
  }

  const totals = deriveReimbursementTotals(obligations);
  let unpaidCount = 0;
  let disputedCount = 0;
  let partialCount = 0;
  let reportedUnconfirmedCount = 0;
  let confirmedCount = 0;
  let refundRequestedCount = 0;
  let refundedCount = 0;
  let unreviewedReportCount = 0;
  let reminderEligibleCount = 0;

  for (const o of obligations) {
    switch (o.status) {
      case 'UNPAID':
        unpaidCount += 1;
        break;
      case 'DISPUTED':
        disputedCount += 1;
        break;
      case 'PARTIAL':
        partialCount += 1;
        break;
      case 'REPORTED':
        reportedUnconfirmedCount += 1;
        unreviewedReportCount += 1;
        break;
      case 'CONFIRMED':
        confirmedCount += 1;
        break;
      case 'REFUND_REQUESTED':
        refundRequestedCount += 1;
        break;
      case 'REFUNDED':
        refundedCount += 1;
        break;
    }
    if (o.isReminderEligible) {
      reminderEligibleCount += 1;
    }
  }

  const approvedForPilot =
    isApprovedReadinessStatus(input.status)
    && input.buyerId !== null
    && input.totalCents !== null;

  const everyObligationConfirmed = obligations.every(
    o => o.status === 'CONFIRMED' && o.netConfirmedCents >= o.owedCents,
  );

  const isReadyToPurchase =
    approvedForPilot
    && everyObligationConfirmed
    && disputedCount === 0
    && partialCount === 0
    && unpaidCount === 0
    && reportedUnconfirmedCount === 0
    && refundRequestedCount === 0
    && refundedCount === 0;

  const needsEarlyPurchaseAck =
    approvedForPilot
    && !isReadyToPurchase
    && (
      totals.outstandingCents > 0
      || disputedCount > 0
      || partialCount > 0
      || unreviewedReportCount > 0
    );

  const priceOrDestinationChange = derivePriceOrDestinationChange({
    status: input.status,
    versionId: input.versionId,
    totalCents: input.totalCents,
    previousTotalCents: input.previousTotalCents,
    purchaseFinalTotalCents: input.purchaseFinalTotalCents,
    currentRecipientSnapshotId: input.currentRecipientSnapshotId,
    events: input.events,
    priorVersionEvents: input.priorVersionEvents ?? [],
  });

  return {
    subjectType: 'proposal',
    mode: input.mode,
    sandboxIsolated: false,
    bankVerified: false,
    notice: READINESS_NOT_BANK_VERIFIED_NOTICE,
    buyerShareCents,
    totals,
    obligations,
    unpaidCount,
    disputedCount,
    partialCount,
    reportedUnconfirmedCount,
    confirmedCount,
    refundRequestedCount,
    refundedCount,
    unreviewedReportCount,
    reminderEligibleCount,
    isReadyToPurchase,
    needsEarlyPurchaseAck,
    priceOrDestinationChange,
  };
}
