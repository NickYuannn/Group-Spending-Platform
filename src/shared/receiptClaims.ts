import { z } from 'zod';
import { allocate } from './allocation.js';
import type { ReceiptDraft } from './receiptExpenses.js';

export const MAX_RECEIPT_CLAIMS = 400;

const participantId = z.string().min(1).max(128);
const version = z.number().int().min(1).max(2_147_483_647);
export const receiptClaimSchema = z.strictObject({
  id: z.uuid(),
  lineIndex: z.number().int().min(0).max(199),
  quantity: z.number().int().min(1).max(10_000),
  extraCentUnits: z.number().int().min(0).max(10_000),
  ownerId: participantId,
  invitedIds: z.array(participantId).max(99),
  acceptedIds: z.array(participantId).max(99),
});

export const receiptClaimActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('claim'),
    expectedVersion: version,
    claimId: z.uuid(),
    lineIndex: receiptClaimSchema.shape.lineIndex,
    quantity: receiptClaimSchema.shape.quantity,
    shareWith: receiptClaimSchema.shape.invitedIds,
  }),
  z.strictObject({ action: z.literal('unclaim'), expectedVersion: version, claimId: z.uuid() }),
  z.strictObject({ action: z.literal('accept'), expectedVersion: version, claimId: z.uuid() }),
  z.strictObject({ action: z.literal('decline'), expectedVersion: version, claimId: z.uuid() }),
]);

export type ReceiptClaim = z.infer<typeof receiptClaimSchema>;

export function summarizeReceiptClaims(receipt: ReceiptDraft, claims: readonly ReceiptClaim[]) {
  const claimsByLine = new Map<number, ReceiptClaim[]>();
  for (const claim of claims) {
    const line = claimsByLine.get(claim.lineIndex) ?? [];
    line.push(claim);
    claimsByLine.set(claim.lineIndex, line);
  }
  return receipt.items.map((item, lineIndex) => {
    const lineClaims = claimsByLine.get(lineIndex) ?? [];
    const base = Math.floor(item.lineCents / item.quantity);
    const extra = item.lineCents % item.quantity;
    let reservedQuantity = 0;
    let reservedExtraCentUnits = 0;
    let claimedQuantity = 0;
    let claimedCents = 0;
    const assignments = lineClaims.map(claim => {
      reservedQuantity += claim.quantity;
      reservedExtraCentUnits += claim.extraCentUnits;
      if (reservedQuantity > item.quantity || claim.extraCentUnits > claim.quantity ||
        reservedExtraCentUnits > extra || reservedQuantity - reservedExtraCentUnits > item.quantity - extra) {
        throw new Error('Claim quantities exceed the available units');
      }
      const amountCents = claim.quantity * base + claim.extraCentUnits;
      const pendingIds = claim.invitedIds.filter(id => !claim.acceptedIds.includes(id));
      const proposedShares = allocate(amountCents, [claim.ownerId, ...claim.invitedIds]);
      const shares = pendingIds.length ? [] : proposedShares;
      if (!pendingIds.length) {
        claimedQuantity += claim.quantity;
        claimedCents += amountCents;
      }
      return { ...claim, amountCents, pendingIds, proposedShares, shares };
    });
    return {
      lineIndex,
      claimedQuantity,
      reservedQuantity,
      availableExtraCentUnits: extra - reservedExtraCentUnits,
      availableQuantity: item.quantity - reservedQuantity,
      remainingCents: item.lineCents - claimedCents,
      assignments,
    };
  });
}
