import { z } from 'zod';
import { allocate, allocationSchema, centsSchema } from './allocation.js';
import type { SnapshotPayoutMethod } from './payout.js';
import { isDatabaseText, receiptDraftSchema } from './receiptExpenses.js';
import { expectedVersionSchema } from './sandbox.js';
import type { ReimbursementEventView, ObligationStatus } from './settlement.js';

const participantKey = z.string().min(3).max(134).refine(isDatabaseText).regex(/^[ug]:[^:]+$/);
const registeredKey = participantKey.refine(value => value.startsWith('u:'), 'Select a registered payer');
const timeZone = z.string().trim().max(100).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/).refine(value => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Enter a valid IANA time zone');
const amount = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fixed'), cents: centsSchema.min(1) }),
  z.strictObject({ kind: z.literal('variable'), capCents: centsSchema.min(1).nullable() }),
]);

export const recurringTermsSchema = z.strictObject({
  title: receiptDraftSchema.shape.merchant,
  notes: z.string().trim().max(500).refine(isDatabaseText).optional(),
  timeZone,
  dayOfMonth: z.number().int().min(1).max(28),
  startsOn: receiptDraftSchema.shape.purchasedOn,
  endsOn: receiptDraftSchema.shape.purchasedOn.nullable(),
  payerKey: registeredKey,
  participantKeys: z.array(participantKey).min(1).max(100),
  amount,
  allocation: allocationSchema,
  payoutMethodId: z.uuid().nullable(),
}).superRefine((terms, context) => {
  if (new Set(terms.participantKeys).size !== terms.participantKeys.length || !terms.participantKeys.includes(terms.payerKey)) {
    context.addIssue({ code: 'custom', path: ['participantKeys'], message: 'Participants must be unique and include the payer' });
  }
  if (terms.endsOn && terms.endsOn < terms.startsOn) {
    context.addIssue({ code: 'custom', path: ['endsOn'], message: 'End date must be on or after the start date' });
  }
  if (terms.amount.kind === 'variable' && terms.allocation.mode !== 'equal') {
    context.addIssue({ code: 'custom', path: ['allocation'], message: 'Variable bills require equal shares' });
  }
  if (terms.amount.kind === 'fixed' && terms.allocation.mode === 'custom') {
    try {
      allocate(terms.amount.cents, terms.participantKeys, terms.allocation);
    } catch {
      context.addIssue({ code: 'custom', path: ['allocation'], message: 'Custom shares must match participants and sum to the fixed total' });
    }
  }
});

export type RecurringTerms = z.infer<typeof recurringTermsSchema>;
export const reviseRecurringSchema = z.strictObject({ expectedVersion: expectedVersionSchema, terms: recurringTermsSchema });
export const recurringDecisionSchema = z.strictObject({
  expectedVersion: expectedVersionSchema,
  decision: z.enum(['accept', 'decline', 'withdraw']),
});
export const recurringStateChangeSchema = z.strictObject({
  expectedVersion: expectedVersionSchema,
  action: z.enum(['pause', 'resume', 'end']),
});
export type RecurringTemplateState = 'pending' | 'active' | 'paused' | 'ended';
export type RecurringDecision = z.infer<typeof recurringDecisionSchema>['decision'];

export type RecurringTemplateView = {
  id: string;
  version: number;
  state: RecurringTemplateState;
  needsRevision: boolean;
  canManage: boolean;
  canDecide: boolean;
  canSetPayout: boolean;
  terms: Omit<RecurringTerms, 'payoutMethodId'>;
  payoutMethod: SnapshotPayoutMethod | null;
  participants: { key: string; name: string; decision: RecurringDecision | null; maximumShareCents: number | null }[];
};

export function recurringMaximumShares(terms: Pick<RecurringTerms, 'amount' | 'allocation' | 'participantKeys'>) {
  const cents = terms.amount.kind === 'fixed' ? terms.amount.cents : terms.amount.capCents;
  return cents === null ? null : allocate(cents, terms.participantKeys, terms.allocation);
}

export function recurringLocalDate(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date);
  const values = new Map(parts.map(part => [part.type, part.value]));
  return values.get('year') + '-' + values.get('month') + '-' + values.get('day');
}

export type RecurringInstanceStatus =
  | 'NEEDS_AMOUNT'
  | 'NEEDS_APPROVAL'
  | 'LOCKED'
  | 'DECLINED'
  | 'MISSED_REVIEW'
  | 'SKIPPED';

const MAX_RECURRING_IMAGE_BYTES = 1024 * 1024;
const MAX_RECURRING_IMAGE_BASE64_LEN = 4 * Math.ceil(MAX_RECURRING_IMAGE_BYTES / 3);

export const recordRecurringAmountSchema = z.strictObject({
  totalCents: centsSchema.min(1),
  billReference: z.string().trim().max(300).refine(isDatabaseText, 'Invalid bill reference').optional(),
  alreadyPaid: z.boolean().optional(),
  pngBase64: z.base64().min(1).max(MAX_RECURRING_IMAGE_BASE64_LEN).optional(),
  redacted: z.literal(true).optional(),
}).superRefine((data, ctx) => {
  if (data.pngBase64 !== undefined && data.redacted !== true) {
    ctx.addIssue({ code: 'custom', path: ['redacted'], message: 'Confirm that sensitive personal data has been redacted from the PNG' });
  }
});

export const recurringInstanceDecisionSchema = z.strictObject({
  decision: z.enum(['approve', 'decline']),
});

export type RecurringInstanceShare = {
  key: string;
  name: string;
  amountCents: number;
};

export type RecurringInstanceApproval = {
  key: string;
  name: string;
  decision: 'approve' | 'decline' | null;
};

export type RecurringInstanceObligation = {
  userId: string;
  userName: string;
  recipientUserId: string;
  owedCents: number;
  confirmedCents: number;
  refundedCents: number;
  netConfirmedCents: number;
  outstandingCents: number;
  overpaidCents: number;
  pendingReportCents: number;
  status: ObligationStatus;
  events: ReimbursementEventView[];
};

export type RecurringInstanceView = {
  id: string;
  templateId: string;
  templateVersion: number;
  billingPeriod: string;
  scheduledDate: string;
  status: RecurringInstanceStatus;
  title: string;
  amountKind: 'fixed' | 'variable';
  fixedCents: number | null;
  capCents: number | null;
  payerKey: string;
  payerName: string;
  recordedTotalCents: number | null;
  billReference: string | null;
  alreadyPaid: boolean;
  expenseId: string | null;
  hasAttachment: boolean;
  canRecordAmount: boolean;
  canApprove: boolean;
  canReviewMissed: boolean;
  shares: RecurringInstanceShare[] | null;
  approvals: RecurringInstanceApproval[];
  payoutMethod: SnapshotPayoutMethod | null;
  obligations: RecurringInstanceObligation[];
};
