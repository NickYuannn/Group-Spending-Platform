import { z } from 'zod';
import { centsSchema } from './allocation.js';
import type { GuestRecipientSnapshotView, PaymentRecipientSnapshotView } from './payout.js';
import { expectedVersionSchema, idempotencyKeySchema } from './sandbox.js';

export const REIMBURSEMENT_METHODS = [
  'venmo',
  'paypal',
  'cashapp',
  'zelle',
  'paypal_pool',
  'cash',
  'other',
] as const;
export type ReimbursementMethod = (typeof REIMBURSEMENT_METHODS)[number];
export const reimbursementMethodSchema = z.enum(REIMBURSEMENT_METHODS);

export const REIMBURSEMENT_METHOD_LABELS: Record<ReimbursementMethod, string> = {
  venmo: 'Venmo',
  paypal: 'PayPal',
  cashapp: 'Cash App',
  zelle: 'Zelle',
  paypal_pool: 'PayPal Pool',
  cash: 'Cash',
  other: 'Other',
};

export const REIMBURSEMENT_EVENT_TYPES = [
  'reported',
  'confirmed',
  'disputed',
  'recipient_recorded',
  'corrected',
  'refund_requested',
  'refunded',
] as const;
export type ReimbursementEventType = (typeof REIMBURSEMENT_EVENT_TYPES)[number];

export const REIMBURSEMENT_ATTRIBUTIONS = [
  'participant_reported',
  'recipient_recorded',
  'recipient_confirmed',
  'recipient_disputed',
  'recipient_correction',
  'participant_refund_requested',
  'recipient_refund_requested',
  'recipient_refunded',
] as const;
export type ReimbursementAttribution = (typeof REIMBURSEMENT_ATTRIBUTIONS)[number];

export const REIMBURSEMENT_DIRECTIONS = ['credit', 'debit', 'memo'] as const;
export type ReimbursementDirection = (typeof REIMBURSEMENT_DIRECTIONS)[number];

export const OBLIGATION_STATUSES = [
  'UNPAID',
  'REPORTED',
  'DISPUTED',
  'PARTIAL',
  'CONFIRMED',
  'REFUND_REQUESTED',
  'REFUNDED',
] as const;
export type ObligationStatus = (typeof OBLIGATION_STATUSES)[number];

export const OVERALL_REIMBURSEMENT_STATUSES = [
  'UNPAID',
  'SELF_REPORTED',
  'PARTIALLY_CONFIRMED',
  'RECIPIENT_CONFIRMED',
  'DISPUTED',
  'REFUND_REQUESTED',
  'REFUNDED',
  'SIMULATED_SETTLED',
  'NOT_APPLICABLE',
] as const;
export type OverallReimbursementStatus = (typeof OVERALL_REIMBURSEMENT_STATUSES)[number];

export const MAX_REIMBURSEMENT_NOTE_LENGTH = 500;
export const MAX_REIMBURSEMENT_REFERENCE_LENGTH = 200;

const optionalOccurredAtSchema = z
  .string()
  .trim()
  .refine(value => !Number.isNaN(Date.parse(value)), 'Invalid payment timestamp')
  .transform(value => new Date(value).toISOString())
  .optional();

const optionalReferenceSchema = z
  .string()
  .trim()
  .max(MAX_REIMBURSEMENT_REFERENCE_LENGTH)
  .transform(value => (value.length === 0 ? undefined : value))
  .optional();

const optionalNoteSchema = z
  .string()
  .trim()
  .max(MAX_REIMBURSEMENT_NOTE_LENGTH)
  .transform(value => (value.length === 0 ? undefined : value))
  .optional();

const requiredNoteSchema = z
  .string()
  .trim()
  .min(1, 'A brief reason or note is required')
  .max(MAX_REIMBURSEMENT_NOTE_LENGTH);

const positiveCentsSchema = centsSchema.refine(value => value > 0, 'Amount must be greater than zero');
const participantIdSchema = z.string().trim().min(1).max(200);

export const sandboxSettleSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
    reference: z.string().trim().max(MAX_REIMBURSEMENT_REFERENCE_LENGTH).optional(),
  })
  .strict();

export const externalSettlementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    amountCents: positiveCentsSchema,
    reference: z.string().trim().min(1, 'External payment reference is required').max(MAX_REIMBURSEMENT_REFERENCE_LENGTH),
    method: reimbursementMethodSchema.optional(),
    occurredAt: optionalOccurredAtSchema,
    note: optionalNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const reportReimbursementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema.optional(),
    amountCents: positiveCentsSchema,
    method: reimbursementMethodSchema,
    reference: optionalReferenceSchema,
    occurredAt: optionalOccurredAtSchema,
    note: optionalNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const confirmReimbursementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema,
    settlementId: z.string().trim().min(1).max(200).optional(),
    confirmedAmountCents: positiveCentsSchema,
    method: reimbursementMethodSchema.optional(),
    reference: optionalReferenceSchema,
    occurredAt: optionalOccurredAtSchema,
    note: optionalNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const disputeReimbursementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema,
    settlementId: z.string().trim().min(1).max(200).optional(),
    amountCents: centsSchema.optional(),
    note: requiredNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const recordObservedReimbursementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema,
    amountCents: positiveCentsSchema,
    method: reimbursementMethodSchema,
    reference: optionalReferenceSchema,
    occurredAt: optionalOccurredAtSchema,
    note: optionalNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const correctReimbursementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema,
    direction: z.enum(['credit', 'debit']),
    amountCents: positiveCentsSchema,
    note: requiredNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const requestRefundSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema.optional(),
    amountCents: positiveCentsSchema,
    note: requiredNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const recordRefundSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    payerParticipantId: participantIdSchema,
    amountCents: positiveCentsSchema,
    method: reimbursementMethodSchema.optional(),
    reference: optionalReferenceSchema,
    occurredAt: optionalOccurredAtSchema,
    note: optionalNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type SettlementRecordView = {
  id: string;
  proposalId: string;
  versionId: string;
  purchaseRecordId: string;
  mode: 'sandbox' | 'pilot';
  recipientId: string;
  payerId: string | null;
  payerParticipantId: string | null;
  amountCents: number;
  currency: 'USD';
  status: 'settled' | 'self_reported_unverified';
  isSimulated: boolean;
  verified: boolean;
  reference: string | null;
  createdBy: string | null;
  createdByParticipantId: string | null;
  createdAt: string;
};

export type ReimbursementEventView = {
  id: string;
  seq: number;
  subjectType: 'proposal' | 'receipt';
  subjectId: string;
  proposalId: string | null;
  versionId: string | null;
  settlementId: string | null;
  recipientSnapshotId: string | null;
  payerParticipantId: string;
  recipientUserId: string;
  eventType: ReimbursementEventType;
  attribution: ReimbursementAttribution;
  direction: ReimbursementDirection;
  amountCents: number;
  currency: 'USD';
  mode: 'pilot';
  isSimulated: false;
  bankVerified: false;
  method: ReimbursementMethod | null;
  reference: string | null;
  note: string | null;
  occurredAt: string | null;
  actorUserId: string | null;
  actorParticipantId: string | null;
  createdAt: string;
  isLegacyBackfill: boolean;
};

export type GuestReimbursementEventView = {
  id: string;
  seq: number;
  eventType: ReimbursementEventType;
  attribution: ReimbursementAttribution;
  direction: ReimbursementDirection;
  amountCents: number;
  currency: 'USD';
  bankVerified: false;
  method: ReimbursementMethod | null;
  reference: string | null;
  note: string | null;
  occurredAt: string | null;
  createdAt: string;
};

export type ObligationMetrics = {
  owedCents: number;
  reportedCents: number;
  recipientRecordedCents: number;
  adjustmentCents: number;
  confirmedCents: number;
  refundedCents: number;
  netConfirmedCents: number;
  outstandingCents: number;
  overpaidCents: number;
  pendingRefundRequestedCents: number;
};

export type ReimbursementObligationView = ObligationMetrics & {
  participantId: string;
  userId: string | null;
  displayName: string;
  kind: 'registered' | 'guest';
  status: ObligationStatus;
  disputeNote: string | null;
  refundRequestNote: string | null;
  bankVerified: false;
  lastEventAt: string | null;
};

export type GuestObligationView = ObligationMetrics & {
  participantId: string;
  status: ObligationStatus;
  disputeNote: string | null;
  refundRequestNote: string | null;
  bankVerified: false;
  events: GuestReimbursementEventView[];
};

export type ReimbursementTotals = {
  owedCents: number;
  reportedCents: number;
  recipientRecordedCents: number;
  adjustmentCents: number;
  confirmedCents: number;
  refundedCents: number;
  netConfirmedCents: number;
  outstandingCents: number;
  overpaidCents: number;
  pendingRefundRequestedCents: number;
};

export type SettlementSummary = {
  proposalId: string;
  versionId: string;
  version: number;
  status: string;
  mode: 'sandbox' | 'pilot' | null;
  buyerId: string | null;
  nonBuyerRequiredCents: number;
  sandboxSettledCents: number;
  externalReportedCents: number;
  remainingExternalUnreportedCents: number;
  isSimulated: boolean;
  verified: boolean;
  warning: string;
  settlements: SettlementRecordView[];
  subjectType?: 'proposal' | 'receipt';
  bankVerified?: false;
  overallStatus?: OverallReimbursementStatus;
  confirmationLabel?: string;
  recipientSnapshot?: PaymentRecipientSnapshotView | null;
  totals?: ReimbursementTotals;
  obligations?: ReimbursementObligationView[];
  events?: ReimbursementEventView[];
};

export type GuestSettlementSnapshot = {
  mode: 'sandbox' | 'pilot' | null;
  statusLabel: string;
  overallConfirmationLabel: string;
  warning: string | null;
  bankVerified: false;
  nonBuyerRequiredCents: number;
  yourReportedCents: number;
  yourRemainingCents: number;
  yourReports: {
    id: string;
    amountCents: number;
    status: string;
    isSimulated: boolean;
    verified: boolean;
    reference: string | null;
    createdAt: string | null;
  }[];
  yourObligation: GuestObligationView | null;
  recipientSnapshot: GuestRecipientSnapshotView | null;
};

export function nonBuyerReimbursementCents(totalCents: number, buyerShareCents: number): number {
  const total = centsSchema.parse(totalCents);
  const buyer = centsSchema.parse(buyerShareCents);
  if (buyer > total) throw new Error('Buyer share cannot exceed total');
  return total - buyer;
}

export function settlementWarning(mode: 'sandbox' | 'pilot' | null): string {
  if (mode === 'sandbox') {
    return 'Simulated sandbox settlement — no real reimbursement or bank transfer occurs.';
  }
  if (mode === 'pilot') {
    return 'External reimbursements are self-reported or recipient-confirmed only (UNVERIFIED — NOT bank-verified). Opening a payment link never confirms a transfer.';
  }
  return 'Record purchase confirmation before settling.';
}

export function overallConfirmationLabel(status: OverallReimbursementStatus): string {
  switch (status) {
    case 'SIMULATED_SETTLED':
      return 'Simulated sandbox (no real funds)';
    case 'RECIPIENT_CONFIRMED':
      return 'Recipient-confirmed (not bank-verified)';
    case 'PARTIALLY_CONFIRMED':
      return 'Recipient-confirmed — partial (not bank-verified)';
    case 'SELF_REPORTED':
      return 'Self-reported (unverified — not bank-verified)';
    case 'DISPUTED':
      return 'Disputed (not bank-verified)';
    case 'REFUND_REQUESTED':
      return 'Refund requested (not bank-verified)';
    case 'REFUNDED':
      return 'Manually refunded (not bank-verified)';
    case 'UNPAID':
      return 'Awaiting reimbursement (not bank-verified)';
    case 'NOT_APPLICABLE':
      return 'Not yet ready for reimbursement';
  }
}

export function obligationStatusLabel(status: ObligationStatus): string {
  switch (status) {
    case 'UNPAID':
      return 'Unpaid';
    case 'REPORTED':
      return 'Self-reported (unverified)';
    case 'DISPUTED':
      return 'Disputed';
    case 'PARTIAL':
      return 'Partial (recipient-confirmed)';
    case 'CONFIRMED':
      return 'Recipient-confirmed';
    case 'REFUND_REQUESTED':
      return 'Refund requested';
    case 'REFUNDED':
      return 'Refunded (manual)';
  }
}

export type MinimalReimbursementEvent = {
  eventType: ReimbursementEventType;
  direction: ReimbursementDirection;
  amountCents: number;
  note: string | null;
  createdAt: string;
};

/**
 * Pure integer-cent derivation for a single non-buyer obligation.
 * Events MUST be ordered by monotonic `seq ASC`.
 */
export function deriveObligationState(
  owedCents: number,
  events: readonly MinimalReimbursementEvent[],
): ObligationMetrics & {
  status: ObligationStatus;
  disputeNote: string | null;
  refundRequestNote: string | null;
  lastEventAt: string | null;
} {
  const owed = centsSchema.parse(owedCents);
  let reportedCents = 0;
  let recipientRecordedCents = 0;
  let confirmedFromReportCents = 0;
  let adjustmentCents = 0;
  let refundedCents = 0;
  let openRefundRequestedCents = 0;

  let isDisputed = false;
  let hasOpenRefundRequest = false;
  let disputeNote: string | null = null;
  let refundRequestNote: string | null = null;
  let lastEventAt: string | null = null;
  let unreviewedReportAfterAction = false;

  for (const event of events) {
    lastEventAt = event.createdAt;
    switch (event.eventType) {
      case 'reported':
        reportedCents += event.amountCents;
        isDisputed = false;
        disputeNote = null;
        unreviewedReportAfterAction = true;
        break;
      case 'confirmed':
        confirmedFromReportCents += event.amountCents;
        isDisputed = false;
        disputeNote = null;
        unreviewedReportAfterAction = false;
        break;
      case 'recipient_recorded':
        recipientRecordedCents += event.amountCents;
        isDisputed = false;
        disputeNote = null;
        unreviewedReportAfterAction = false;
        break;
      case 'corrected':
        adjustmentCents += event.direction === 'credit' ? event.amountCents : -event.amountCents;
        break;
      case 'disputed':
        isDisputed = true;
        disputeNote = event.note;
        unreviewedReportAfterAction = false;
        break;
      case 'refund_requested':
        openRefundRequestedCents += event.amountCents;
        hasOpenRefundRequest = true;
        refundRequestNote = event.note;
        unreviewedReportAfterAction = false;
        break;
      case 'refunded':
        refundedCents += event.amountCents;
        openRefundRequestedCents = Math.max(0, openRefundRequestedCents - event.amountCents);
        if (openRefundRequestedCents === 0) {
          hasOpenRefundRequest = false;
          refundRequestNote = null;
        }
        unreviewedReportAfterAction = false;
        break;
    }
  }

  const confirmedCents = confirmedFromReportCents + recipientRecordedCents + adjustmentCents;
  const netConfirmedCents = confirmedCents - refundedCents;
  const outstandingCents = Math.max(0, owed - netConfirmedCents);
  const overpaidCents = Math.max(0, netConfirmedCents - owed);
  const effectiveOpenRefund = hasOpenRefundRequest && netConfirmedCents > 0;
  const pendingRefundRequestedCents = effectiveOpenRefund ? openRefundRequestedCents : 0;

  let status: ObligationStatus;
  if (isDisputed) {
    status = 'DISPUTED';
  } else if (effectiveOpenRefund) {
    status = 'REFUND_REQUESTED';
  } else if (owed === 0 && events.length === 0) {
    status = 'CONFIRMED';
  } else if (refundedCents > 0 && netConfirmedCents <= 0 && !unreviewedReportAfterAction) {
    status = 'REFUNDED';
  } else if (unreviewedReportAfterAction && netConfirmedCents < owed) {
    status = 'REPORTED';
  } else if (netConfirmedCents >= owed && (owed > 0 || netConfirmedCents > 0)) {
    status = 'CONFIRMED';
  } else if (netConfirmedCents > 0) {
    status = 'PARTIAL';
  } else if (reportedCents > 0) {
    status = 'REPORTED';
  } else {
    status = 'UNPAID';
  }

  return {
    owedCents: owed,
    reportedCents,
    recipientRecordedCents,
    adjustmentCents,
    confirmedCents,
    refundedCents,
    netConfirmedCents,
    outstandingCents,
    overpaidCents,
    pendingRefundRequestedCents,
    status,
    disputeNote,
    refundRequestNote,
    lastEventAt,
  };
}

/**
 * Pure integer-cent derivation of unreviewed self-reported pending and disputed
 * amounts for a single non-buyer obligation, sharing `deriveObligationState`.
 * Events MUST be ordered by monotonic `seq ASC`.
 */
export function derivePendingAndDisputedCents(
  owedCents: number,
  events: readonly MinimalReimbursementEvent[],
): {
  state: ReturnType<typeof deriveObligationState>;
  confirmedRemainingCents: number;
  selfReportedPendingCents: number;
  disputedCents: number;
} {
  const state = deriveObligationState(owedCents, events);
  let unreviewedCents = 0;
  let lastDisputedCents = 0;

  for (const event of events) {
    switch (event.eventType) {
      case 'reported':
        unreviewedCents += event.amountCents;
        lastDisputedCents = 0;
        break;
      case 'confirmed':
        unreviewedCents = Math.max(0, unreviewedCents - event.amountCents);
        break;
      case 'recipient_recorded':
        unreviewedCents = 0;
        lastDisputedCents = 0;
        break;
      case 'disputed':
        lastDisputedCents = event.amountCents > 0 ? event.amountCents : unreviewedCents;
        unreviewedCents = 0;
        break;
      case 'refunded':
        lastDisputedCents = 0;
        break;
      case 'corrected':
      case 'refund_requested':
        break;
    }
  }

  const confirmedRemainingCents = state.outstandingCents;
  const selfReportedPendingCents = state.status === 'DISPUTED'
    ? 0
    : Math.min(confirmedRemainingCents, Math.max(0, unreviewedCents));
  const disputedCents = state.status === 'DISPUTED'
    ? Math.min(confirmedRemainingCents, lastDisputedCents > 0 ? lastDisputedCents : confirmedRemainingCents)
    : 0;

  return {
    state,
    confirmedRemainingCents,
    selfReportedPendingCents,
    disputedCents,
  };
}

export function deriveReimbursementTotals(
  obligations: readonly ObligationMetrics[],
): ReimbursementTotals {
  return obligations.reduce<ReimbursementTotals>(
    (acc, o) => ({
      owedCents: acc.owedCents + o.owedCents,
      reportedCents: acc.reportedCents + o.reportedCents,
      recipientRecordedCents: acc.recipientRecordedCents + o.recipientRecordedCents,
      adjustmentCents: acc.adjustmentCents + o.adjustmentCents,
      confirmedCents: acc.confirmedCents + o.confirmedCents,
      refundedCents: acc.refundedCents + o.refundedCents,
      netConfirmedCents: acc.netConfirmedCents + o.netConfirmedCents,
      outstandingCents: acc.outstandingCents + o.outstandingCents,
      overpaidCents: acc.overpaidCents + o.overpaidCents,
      pendingRefundRequestedCents: acc.pendingRefundRequestedCents + o.pendingRefundRequestedCents,
    }),
    {
      owedCents: 0,
      reportedCents: 0,
      recipientRecordedCents: 0,
      adjustmentCents: 0,
      confirmedCents: 0,
      refundedCents: 0,
      netConfirmedCents: 0,
      outstandingCents: 0,
      overpaidCents: 0,
      pendingRefundRequestedCents: 0,
    },
  );
}

export function deriveOverallReimbursementStatus(
  mode: 'sandbox' | 'pilot' | null,
  proposalStatus: string,
  obligations: readonly ReimbursementObligationView[],
): OverallReimbursementStatus {
  if (mode === 'sandbox') {
    return proposalStatus === 'SETTLED' ? 'SIMULATED_SETTLED' : 'NOT_APPLICABLE';
  }
  if (mode !== 'pilot' || !['PURCHASE_REPORTED', 'EXTERNAL_SETTLEMENT_REPORTED'].includes(proposalStatus)) {
    return 'NOT_APPLICABLE';
  }
  if (obligations.some(o => o.status === 'DISPUTED')) {
    return 'DISPUTED';
  }
  if (obligations.some(o => o.status === 'REFUND_REQUESTED')) {
    return 'REFUND_REQUESTED';
  }
  if (obligations.length === 0 || obligations.every(o => o.status === 'CONFIRMED')) {
    return 'RECIPIENT_CONFIRMED';
  }
  if (obligations.some(o => o.status === 'REPORTED') && obligations.every(o => o.netConfirmedCents <= 0)) {
    return 'SELF_REPORTED';
  }
  if (obligations.some(o => o.netConfirmedCents > 0)) {
    return 'PARTIALLY_CONFIRMED';
  }
  if (obligations.some(o => o.status === 'REPORTED' || o.reportedCents > 0)) {
    return 'SELF_REPORTED';
  }
  if (obligations.some(o => o.status === 'REFUNDED')) {
    return 'REFUNDED';
  }
  return 'UNPAID';
}
