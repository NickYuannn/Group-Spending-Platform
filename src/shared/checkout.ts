import { z } from 'zod';
import { centsSchema } from './allocation.js';
import { isDatabaseText, receiptDateSchema, receiptText } from './receiptExpenses.js';
import {
  FUNDING_LOCKED_STATUSES,
  expectedVersionSchema,
  idempotencyKeySchema,
} from './sandbox.js';

export const checkoutModeSchema = z.enum(['sandbox', 'pilot']);
export type CheckoutMode = z.infer<typeof checkoutModeSchema>;

export const CHECKOUT_STATUSES = [
  'CHECKOUT_OPENED',
  'PURCHASE_RECORDED',
  'PURCHASE_REPORTED',
  'SETTLED',
  'EXTERNAL_SETTLEMENT_REPORTED',
] as const;

export const PROPOSAL_LOCKED_STATUSES = [
  ...FUNDING_LOCKED_STATUSES,
  ...CHECKOUT_STATUSES,
] as const;

export function isProposalLockedStatus(status: string): boolean {
  return (PROPOSAL_LOCKED_STATUSES as readonly string[]).includes(status);
}

export const receiptReferenceSchema = z
  .string()
  .trim()
  .min(1, 'Receipt or order reference is required')
  .max(200)
  .refine(isDatabaseText, 'Invalid receipt reference');

export const checkoutNoteSchema = z.string().trim().max(1000).refine(isDatabaseText, 'Invalid checkout note').optional();

export const openCheckoutSchema = z
  .object({
    mode: checkoutModeSchema,
    expectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const confirmPurchaseSchema = z
  .object({
    mode: checkoutModeSchema,
    expectedVersion: expectedVersionSchema,
    finalTotalCents: centsSchema,
    receiptReference: receiptReferenceSchema,
    merchant: receiptText.optional(),
    purchasedOn: receiptDateSchema.optional(),
    note: checkoutNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const reopenPriceChangeSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    newTotalCents: centsSchema,
    bookingTotalConfirmed: z.literal(true).optional(),
    reason: z.string().trim().max(500).optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export type PurchaseRecordView = {
  id: string;
  proposalId: string;
  versionId: string;
  mode: CheckoutMode;
  buyerId: string;
  approvedTotalCents: number;
  finalTotalCents: number;
  currency: 'USD';
  merchantUrl: string | null;
  receiptReference: string;
  isSimulated: boolean;
  verifiedFunds: boolean;
  note: string | null;
  recordedBy: string;
  createdAt: string;
};

export type CheckoutSummary = {
  proposalId: string;
  versionId: string;
  version: number;
  status: string;
  mode: CheckoutMode | null;
  buyerId: string | null;
  approvedTotalCents: number | null;
  isBooking?: boolean;
  merchantUrl: string | null;
  affiliateLink?: { url: string; disclosure: string } | null;
  isSimulated: boolean;
  verifiedFunds: boolean;
  checkoutOpenedAt: string | null;
  purchaseRecordedAt: string | null;
  settledAt: string | null;
  canOpenSandbox: boolean;
  canOpenPilot: boolean;
  warning: string;
  purchaseRecord: PurchaseRecordView | null;
  purchaseSummary?: PurchaseSummaryView;
};

export type PurchaseActivityEntry = {
  id: string;
  version: number;
  actorRole: 'organizer' | 'buyer' | 'participant' | 'guest' | 'system';
  byViewer: boolean;
  action: string;
  mode: CheckoutMode | null;
  previousStatus: string | null;
  nextStatus: string | null;
  createdAt: string;
};

export type PurchaseSummaryView = {
  item: string;
  merchant: string;
  buyerName: string;
  purchasedOn: string | null;
  recordedAt: string;
  totalCents: number;
  mode: CheckoutMode;
  contributionsCents: number;
  ownShareCents: number;
  hasAttachment: boolean;
  offerEstimate: { priceCents: number; shippingCents: number | null; taxCents: number | null } | null;
};

export type PriceChangeCheck =
  | { changed: false; approvedTotalCents: number; finalTotalCents: number; deltaCents: 0 }
  | { changed: true; approvedTotalCents: number; finalTotalCents: number; deltaCents: number; direction: 'higher' | 'lower' };

export function evaluatePriceChange(approvedTotalCents: number, finalTotalCents: number): PriceChangeCheck {
  const approved = centsSchema.parse(approvedTotalCents);
  const finalAmount = centsSchema.parse(finalTotalCents);
  const deltaCents = finalAmount - approved;
  if (deltaCents === 0) {
    return { changed: false, approvedTotalCents: approved, finalTotalCents: finalAmount, deltaCents: 0 };
  }
  return {
    changed: true,
    approvedTotalCents: approved,
    finalTotalCents: finalAmount,
    deltaCents,
    direction: deltaCents > 0 ? 'higher' : 'lower',
  };
}

export function isValidMerchantUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function checkoutModeWarning(mode: CheckoutMode | null, sandboxEnabled = true): string {
  if (mode === 'sandbox') {
    return 'Sandbox simulation — no real money, cards, or merchant purchases occur.';
  }
  if (mode === 'pilot' || !sandboxEnabled) {
    return 'Real shopping pilot — funds are NOT verified or guaranteed by the app. Open the merchant link manually and arrange payment outside the app.';
  }
  return 'Choose sandbox mode (simulated ledger) or real-shopping pilot mode (manual, unverified funds).';
}
