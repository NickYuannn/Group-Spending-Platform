import { z } from 'zod';
import { centsSchema } from './allocation.js';
import { expectedVersionSchema, idempotencyKeySchema } from './sandbox.js';

export const sandboxSettleSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
    reference: z.string().trim().max(200).optional(),
  })
  .strict();

export const externalSettlementSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    amountCents: centsSchema.refine(value => value > 0, 'Amount must be greater than zero'),
    reference: z.string().trim().min(1, 'External payment reference is required').max(200),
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
    return 'External reimbursements are self-reported and UNVERIFIED. The app cannot confirm real-world payments.';
  }
  return 'Record purchase confirmation before settling.';
}
