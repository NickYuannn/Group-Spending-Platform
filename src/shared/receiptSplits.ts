import { z } from 'zod';
import { allocate, shareSchema, type Share } from './allocation.js';
import { summarizeReceiptClaims, type ReceiptClaim } from './receiptClaims.js';
import { reconcileReceipt, type ReceiptDraft } from './receiptExpenses.js';

const adjustmentKeys = ['discountCents', 'taxCents', 'feeCents', 'tipCents'] as const;
type Adjustment = (typeof adjustmentKeys)[number];
const customShares = z.array(shareSchema).min(1).max(100);
export const receiptSplitOverridesSchema = z.strictObject({
  discountCents: customShares.optional(),
  taxCents: customShares.optional(),
  feeCents: customShares.optional(),
  tipCents: customShares.optional(),
});
export type ReceiptSplitOverrides = z.infer<typeof receiptSplitOverridesSchema>;

type ReceiptParticipantSplit = Record<Adjustment, number> & {
  userId: string;
  itemCents: number;
  totalCents: number;
};
type SplitResult =
  | { ready: true; totalCents: number; participants: ReceiptParticipantSplit[] }
  | { ready: false; errors: string[] };

const labels: Record<Adjustment, string> = {
  discountCents: 'Receipt discount', taxCents: 'Tax', feeCents: 'Fees', tipCents: 'Tip',
};

function proportionalShares(amount: number, weights: readonly Share[]): Share[] | null {
  if (amount === 0) return weights.map(({ userId }) => ({ userId, amountCents: 0 }));
  const sum = BigInt(weights.reduce((total, entry) => total + entry.amountCents, 0));
  if (sum === 0n) return null;
  const parts = weights.map(({ userId, amountCents }, index) => {
    const scaled = BigInt(amount) * BigInt(amountCents);
    return { index, userId, amountCents: Number(scaled / sum), remainder: scaled % sum };
  });
  let remaining = amount - parts.reduce((total, part) => total + part.amountCents, 0);
  const priority = [...parts].sort((left, right) => {
    if (left.remainder === right.remainder) return left.index - right.index;
    return left.remainder > right.remainder ? -1 : 1;
  });
  for (const part of priority) {
    if (remaining === 0) break;
    part.amountCents++;
    remaining--;
  }
  return parts.map(({ userId, amountCents }) => ({ userId, amountCents }));
}

export function calculateReceiptSplit(
  receipt: ReceiptDraft,
  claims: readonly ReceiptClaim[],
  overrides: ReceiptSplitOverrides = {},
): SplitResult {
  const { errors } = reconcileReceipt(receipt);
  if (errors.length) return { ready: false, errors };
  const lines = summarizeReceiptClaims(receipt, claims);
  const missingClaims = lines.flatMap(line => line.claimedQuantity !== receipt.items[line.lineIndex].quantity
    ? ['Finish claiming all units on line ' + (line.lineIndex + 1)] : []);
  if (missingClaims.length) return { ready: false, errors: missingClaims };

  const participants = allocate(0, receipt.participantIds).map(({ userId }): ReceiptParticipantSplit => ({
    userId, itemCents: 0, discountCents: 0, taxCents: 0, feeCents: 0, tipCents: 0, totalCents: 0,
  }));
  const byUser = new Map(participants.map(row => [row.userId, row]));
  for (const line of lines) {
    for (const assignment of line.assignments) {
      for (const share of assignment.shares) {
        const participant = byUser.get(share.userId);
        if (!participant) return { ready: false, errors: ['A claim contains someone outside this receipt revision'] };
        participant.itemCents += share.amountCents;
      }
    }
  }

  for (const key of adjustmentKeys) {
    const amount = receipt[key];
    const explicit = overrides[key];
    const weights = participants.map(row => ({
      userId: row.userId, amountCents: row.itemCents - row.discountCents,
    }));
    let shares: Share[] | null;
    if (explicit) {
      try {
        shares = allocate(amount, receipt.participantIds, { mode: 'custom', shares: explicit });
      } catch {
        return { ready: false, errors: [labels[key] + ' allocation must include every participant and match the receipt'] };
      }
    } else {
      shares = proportionalShares(amount, weights);
    }
    if (!shares) return { ready: false, errors: [labels[key] + ' needs an explicit split when the item balance is zero'] };
    for (const share of shares) {
      const row = byUser.get(share.userId)!;
      if (key === 'discountCents' && share.amountCents > row.itemCents) {
        return { ready: false, errors: ['A receipt discount cannot exceed a participant?s item subtotal'] };
      }
      row[key] = share.amountCents;
    }
  }
  for (const row of participants) {
    row.totalCents = row.itemCents - row.discountCents + row.taxCents + row.feeCents + row.tipCents;
  }
  if (participants.reduce((sum, row) => sum + row.totalCents, 0) !== receipt.totalCents) {
    return { ready: false, errors: ['Split does not match the receipt total'] };
  }
  return { ready: true, totalCents: receipt.totalCents, participants };
}
